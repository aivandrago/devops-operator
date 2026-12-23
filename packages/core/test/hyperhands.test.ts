import { createHash, createPrivateKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConnectionStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ConnectionService, HyperhandsLink, Operator, ScriptedModel, SeatError, kidOf, publicKeyOf, signedString, taskEventId, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const script: Script = {
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'done (dry run)', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
  costUsd: 0.01,
};

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const rawPub = (k: KeyObject) => (k.export({ format: 'jwk' }) as { x: string }).x;

/** A small Hyperhands service: redeem, signed report/poll/ack/unlink, and its own signing key. */
class FakeHH {
  server!: http.Server;
  url = '';
  readonly key = generateKeyPairSync('ed25519');
  readonly kid = kidOf(Buffer.from(rawPub(this.key.publicKey), 'base64url'));
  linkKey?: KeyObject;
  linkId = 'lnk_test0001';
  instance = '';
  events: Record<string, unknown>[] = [];
  acks: Record<string, unknown>[] = [];
  queue: { payload: string; sig: string; kid: string }[] = [];
  seq = 0;
  calls: string[] = [];
  badSig = 0;
  answer410 = false;
  unlinked = 0;
  seatMay = ['message', 'propose_task', 'propose_plan', 'request_report'];
  seatExp = Math.floor(Date.now() / 1000) + 86_400;

  envelope(p: Record<string, unknown>, key: KeyObject = this.key.privateKey, kid = this.kid) {
    const payload = b64u(JSON.stringify(p));
    return { payload, sig: b64u(sign(null, Buffer.from(payload, 'ascii'), key)), kid };
  }
  seat() { return this.envelope({ typ: 'hh-seat', v: 1, linkId: this.linkId, company: { id: 'c_1', name: 'Acme' }, instance: this.instance, linkKey: this.linkKey ? rawPub(this.linkKey) : '', solutions: ['ci-green'], may: this.seatMay, iat: 0, exp: this.seatExp }); }
  command(kind: string, body: Record<string, unknown>, o: { key?: KeyObject; kid?: string; at?: string } = {}) {
    const seq = ++this.seq;
    const id = `cmd_${seq}`;
    this.queue.push(this.envelope({ typ: 'hh-cmd', v: 1, id, seq, linkId: this.linkId, kind, at: o.at ?? new Date().toISOString(), by: { name: 'Ops Team' }, body }, o.key, o.kid));
    return id;
  }

  async start() {
    this.server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const send = (status: number, j: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
      const path = req.url ?? '';
      this.calls.push(`${req.method} ${path.split('?')[0]}`);
      if (path === '/api/link/v1/redeem') {
        if (body.code !== 'HHL-7K3Q-9XWM-D2PA') return send(400, { error: 'code_invalid' });
        this.linkKey = publicKeyOf(String(body.publicKey));
        this.instance = String((body.instance as { id: string }).id);
        return send(200, { protocol: 1, linkId: this.linkId, company: { id: 'c_1', name: 'Acme' }, solutions: [{ id: 'ci-green', title: 'CI kept green' }], scopes: body.scopes, hyperhandsKey: { kid: this.kid, alg: 'Ed25519', publicKey: rawPub(this.key.publicKey) }, seat: this.seat(), pollWaitSec: 0, reportEverySec: 15 });
      }
      // every other call is signed with the link key
      const h = (n: string) => String(req.headers[n] ?? '');
      const ok = this.linkKey && h('x-hh-link') === this.linkId && verify(null, Buffer.from(signedString(req.method!, path, h('x-hh-link'), Number(h('x-hh-time')), h('x-hh-nonce'), raw)), this.linkKey, Buffer.from(h('x-hh-signature'), 'base64url'));
      if (!ok) { this.badSig++; return send(401, { error: 'bad_signature' }); }
      if (this.answer410) return send(410, { error: 'link_revoked', message: 'revoked by an admin' });
      if (path === '/api/link/v1/report') { this.events.push(...(body.events as Record<string, unknown>[])); return send(200, { accepted: (body.events as unknown[]).length, dropped: [] }); }
      if (path.startsWith('/api/link/v1/poll')) {
        const cursor = Number(new URL(path, 'http://x').searchParams.get('cursor'));
        const commands = this.queue.filter((e) => (JSON.parse(Buffer.from(e.payload, 'base64url').toString()) as { seq: number }).seq > cursor && !this.acks.some((a) => a.id === (JSON.parse(Buffer.from(e.payload, 'base64url').toString()) as { id: string }).id));
        if (!commands.length) await new Promise((r) => setTimeout(r, 30));
        return send(200, { state: 'active', cursor: this.seq, commands });
      }
      if (path === '/api/link/v1/ack') { this.acks.push(...(body.acks as Record<string, unknown>[])); return send(200, { acked: (body.acks as unknown[]).length }); }
      if (path === '/api/link/v1/unlink') { this.unlinked++; return send(200, { state: 'revoked' }); }
      return send(404, { error: 'not_found' });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }
  close() { return new Promise<void>((r) => { this.server.closeAllConnections(); this.server.close(() => r()); }); }
}

const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
};

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.reverse()) await c(); cleanup = []; });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-hh-'));
  const store = new SqliteStateStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(EXAMPLES);
  const op = new Operator({ store, catalogue, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'hh-test' });
  const key = Buffer.alloc(32, 9);
  const conns = new ConnectionStore(new DatabaseSync(':memory:'), 'acme', () => key);
  const service = new ConnectionService({ connections: conns, store, workspace: 'acme', catalogue: () => catalogue });
  const hh = new FakeHH();
  await hh.start();
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const lead = tokens.add('platform-lead');
  let api: ApiServer | undefined;
  const link = new HyperhandsLink({ store, workspace: 'acme', connections: service.rawStore, statePath: join(dir, 'hyperhands.json'), backend: () => api!.mcpBackend(), version: '1.0.1-test', defaultUrl: hh.url, backoffMs: 20 });
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, connections: service, hyperhands: link, pollMs: 20 });
  const { port } = await api.listen(0);
  const ac = new AbortController();
  link.start(ac.signal);
  cleanup.push(async () => { ac.abort(); await link.stopped(); await api!.close(); await hh.close(); });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${lead}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json() as Record<string, unknown> };
  };
  return { dir, store, op, hh, link, api: api!, call, service };
}

describe('the request signature (link protocol §4 test vector)', () => {
  it('signs the published vector exactly', () => {
    const d = b64u(Buffer.alloc(32, 7));
    const priv = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d, x: '6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw' }, format: 'jwk' });
    const body = '{"events":[{"type":"health","at":"2026-12-18T12:00:00.000Z","status":"ok"}]}';
    expect(createHash('sha256').update(body).digest('hex')).toBe('30590d40c7a3cc2e81b391cbb57e1e865205d91aabb98c0b075092bbcaac74b5');
    const s = signedString('POST', '/api/link/v1/report', 'lnk_test', 1797595200, 'bm9uY2Utbm9uY2UtMDE', body);
    expect(b64u(sign(null, Buffer.from(s), priv))).toBe('sv2baQlvSkqFEwgvv1rsrWQe--dAHOf1vX7i82DtPQsBemYBma7hb1ZNcwcgCAAK60A9BWJCZm3U-jwgz9IKAA');
  });
});

describe('Hyperhands service link (SPEC §5.14)', { timeout: 20_000 }, () => {
  it('off until linked: nothing calls out; a link needs consent and a code', async () => {
    const w = await world();
    await new Promise((r) => setTimeout(r, 100));
    expect(w.hh.calls).toEqual([]);
    expect((await w.call('GET', '/api/hyperhands')).json).toMatchObject({ enabled: true, linked: null });
    expect((await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: ['tasks'] })).status).toBe(400);
    expect((await w.call('POST', '/api/hyperhands/link', { code: 'nope', scopes: [], consent: true })).status).toBe(400);
    const bad = await w.call('POST', '/api/hyperhands/link', { code: 'HHL-0000-0000-0000', scopes: [], consent: true });
    expect(bad.status).toBe(400);
    expect(String(bad.json.error)).toContain('unknown, used or older');
    expect((await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: ['secrets'], consent: true })).status).toBe(400);
  });

  it('links, pins the key, reports only what is ticked, redacted; the private key stays in the encrypted store', async () => {
    const w = await world();
    w.op.intake({ key: 'PLAT-7', title: 'Rotate token ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB', requester: 'dana' });
    const r = await w.call('POST', '/api/hyperhands/link', { code: 'hhl-7k3q-9xwm-d2pa', scopes: ['tasks'], accepts: ['message', 'propose_task', 'propose_plan'], consent: true });
    expect(r.status).toBe(200);
    expect(r.json.linked).toMatchObject({ linkId: 'lnk_test0001', company: { name: 'Acme' }, scopes: ['health', 'tasks'], keys: [w.hh.kid] });
    await until(() => w.hh.events.some((e) => e.type === 'task'));
    const types = new Set(w.hh.events.map((e) => e.type));
    expect(types).toEqual(new Set(['hello', 'health', 'task']));
    const task = w.hh.events.find((e) => e.type === 'task')!;
    expect(task).toMatchObject({ id: taskEventId('PLAT-7'), key: 'PLAT-7', state: 'new', source: 'jira' });
    expect(String(task.title)).toContain('[REDACTED');
    expect(JSON.stringify(w.hh.events)).not.toContain('ghp\x5fabcdefghijklmnopqrstuvwxyz');
    expect(w.hh.badSig).toBe(0);
    // the connections page does not list it, and the generic delete cannot remove it
    expect(w.service.list().map((c) => c.name)).not.toContain('hyperhands');
    expect(() => w.service.remove('hyperhands', 'platform-lead')).toThrow(/own page/);
    expect(JSON.stringify(w.store.auditRows(1, 100000))).not.toContain('PRIVATE KEY');
    expect(w.store.auditOf(['hyperhands.linked'])[0]).toMatchObject({ actor: 'platform-lead' });
  });

  it('commands: a proposed task enters the intake as hyperhands:service and its W1 step waits for the client', async () => {
    const w = await world();
    await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: ['tasks', 'approvals', 'messages'], accepts: ['message', 'propose_task', 'propose_plan', 'request_report'], consent: true });
    const c1 = w.hh.command('propose_task', { title: 'Resize staging node group', description: 'to 5 nodes', playbook: 'p6-terraform-change', environment: 'staging', inputs: { repo: 'acme/infra' } });
    await until(() => w.hh.acks.some((a) => a.id === c1));
    expect(w.hh.acks.find((a) => a.id === c1)).toMatchObject({ result: 'accepted', taskId: taskEventId('HH-1') });
    await w.api.idle();
    await until(() => w.store.getTask('HH-1')?.state === 'AwaitingApproval');
    expect(w.store.getTask('HH-1')!.requester).toBe('hyperhands:service');
    // the approval shows on the service side as waiting (on the next report, or when it asks); the service cannot decide it
    const cr = w.hh.command('request_report', { what: ['approvals'] });
    await until(() => w.hh.acks.some((a) => a.id === cr) && w.hh.events.some((e) => e.type === 'approval' && e.state === 'waiting'));
    expect(() => w.op.approve('HH-1', 'apply', 'hyperhands:service', 'approved', 'go', ['platform-lead'])).toThrow(SeatError);
    const c2 = w.hh.command('propose_plan', { taskId: taskEventId('HH-1'), note: 'small', steps: [{ title: 'plan', tier: 'R' }, { title: 'apply', tier: 'W1' }] });
    const c3 = w.hh.command('message', { text: 'Hello from the team' });
    await until(() => [c2, c3].every((id) => w.hh.acks.some((a) => a.id === id)));
    const comments = w.store.auditOf(['ticket.comment'], { task: 'HH-1' });
    expect(comments[0]).toMatchObject({ actor: 'hyperhands:service' });
    expect(String((comments[0]!.data as { text: string }).text)).toContain('It approves nothing');
    const v = (await w.call('GET', '/api/hyperhands')).json as { conversation: { text: string; out: boolean }[] };
    expect(v.conversation).toEqual([expect.objectContaining({ text: 'Hello from the team', out: false })]);
    // the client answers; the client approves, and the service sees it decided by the client
    expect((await w.call('POST', '/api/hyperhands/message', { text: 'thanks' })).status).toBe(200);
    await until(() => w.hh.events.some((e) => e.type === 'message' && e.text === 'thanks'));
    w.op.approve('HH-1', 'apply', 'platform-lead', 'approved', 'go', ['platform-lead']);
    void w.api.kick('HH-1');
    await w.api.idle();
    const c4 = w.hh.command('request_report', { what: ['approvals'] });
    await until(() => w.hh.acks.some((a) => a.id === c4) && w.hh.events.some((e) => e.type === 'approval' && e.state === 'approved'));
    expect(w.hh.events.find((e) => e.type === 'approval' && e.state === 'approved')).toMatchObject({ decidedBy: 'client' });
  });

  it('refuses commands that are unsigned by a pinned key, outside the seat, switched off by the client, or too old', async () => {
    const w = await world();
    await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: ['tasks'], accepts: ['message'], consent: true });
    const stranger = generateKeyPairSync('ed25519');
    const a = w.hh.command('propose_task', { title: 'forged' }, { key: stranger.privateKey });
    const b = w.hh.command('propose_task', { title: 'not accepted by the client' });
    const c = w.hh.command('message', { text: 'old' }, { at: '2020-01-01T00:00:00.000Z' });
    const d = w.hh.command('approve_step', { taskId: 'x' });
    await until(() => [a, b, c, d].every((id) => w.hh.acks.some((x) => x.id === id)));
    const why = (id: string) => w.hh.acks.find((x) => x.id === id)!;
    expect(why(a)).toMatchObject({ result: 'rejected', reason: expect.stringContaining('signature') });
    expect(why(b)).toMatchObject({ result: 'rejected', reason: expect.stringContaining('switched off') });
    expect(why(c)).toMatchObject({ result: 'rejected', reason: 'older than 7 days' });
    expect(why(d)).toMatchObject({ result: 'rejected', reason: 'unknown_kind' });
    expect(w.store.listTasks()).toEqual([]);
  });

  it('a seat that expired or does not allow the kind: nothing is taken', async () => {
    const w = await world();
    w.hh.seatMay = ['message'];
    await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: ['tasks'], accepts: ['message', 'propose_task'], consent: true });
    const a = w.hh.command('propose_task', { title: 'x' });
    await until(() => w.hh.acks.some((x) => x.id === a));
    expect(w.hh.acks.find((x) => x.id === a)!.reason).toContain('seat does not allow');
    expect(w.store.listTasks()).toEqual([]);
  });

  it('scopes change at once (a hello replaces them); the client disconnects and the key is forgotten', async () => {
    const w = await world();
    await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: ['tasks', 'findings'], accepts: [], consent: true });
    await until(() => w.hh.events.some((e) => e.type === 'hello'));
    const s = await w.call('POST', '/api/hyperhands/scopes', { scopes: ['messages'], accepts: ['message'] });
    expect(s.json.linked).toMatchObject({ scopes: ['health', 'messages'], accepts: ['message'] });
    await until(() => w.hh.events.filter((e) => e.type === 'hello').some((e) => JSON.stringify(e.scopes) === '["health","messages"]'));
    const off = await w.call('POST', '/api/hyperhands/revoke', {});
    expect(off.json).toMatchObject({ linked: null, ended: { by: 'platform-lead' } });
    expect(w.hh.unlinked).toBe(1);
    expect(w.link.linked()).toBe(false);
    const n = w.hh.calls.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(w.hh.calls.length).toBe(n);
    expect(w.store.auditOf(['hyperhands.unlinked'])[0]).toMatchObject({ actor: 'platform-lead', data: expect.objectContaining({ told: true }) });
  });

  it('a 410 or a revoke command from the service ends the link on this side too', async () => {
    const w = await world();
    await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: [], accepts: [], consent: true });
    w.hh.command('revoke', { reason: 'the subscription ended' });
    await until(() => !w.link.linked());
    expect((await w.call('GET', '/api/hyperhands')).json).toMatchObject({ linked: null, ended: { reason: 'the subscription ended' } });
    const again = await w.call('POST', '/api/hyperhands/link', { code: 'HHL-7K3Q-9XWM-D2PA', scopes: [], accepts: [], consent: true });
    expect(again.status).toBe(200);
    w.hh.answer410 = true;
    await until(() => !w.link.linked());
    expect(w.store.auditOf(['hyperhands.revoked']).length).toBe(2);
  });
});
