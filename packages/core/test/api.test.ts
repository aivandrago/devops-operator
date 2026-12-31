import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, Operator, ScriptedModel, type LicenceState, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

const script: Script = {
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'node group resized (dry run)', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
  costUsd: 0.01,
};

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world(o: { build?: string; licence?: () => LicenceState } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-api-'));
  const store = memState();
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(EXAMPLES);
  const op = new Operator({ store, catalogue, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'api-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const lead = tokens.add('platform-lead');
  const mallory = tokens.add('mallory');
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, pollMs: 20, ...(o.build ? { build: o.build } : {}), ...(o.licence ? { licence: o.licence } : {}), ui: (p) => (p === '/index.html' ? { type: 'text/html', body: Buffer.from('<meta name="dop-build" content="%DOP_BUILD%"><h1>dashboard</h1>') } : p === '/part.0123456789.js' ? { type: 'text/javascript', body: Buffer.from("'use strict';"), immutable: true } : undefined) });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, o: { token?: string; body?: unknown; cookie?: string; xdop?: boolean } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.cookie ? { Cookie: o.cookie } : {}), ...(o.xdop ? { 'X-DOP': '1' } : {}), ...(o.body ? { 'Content-Type': 'application/json' } : {}) },
      ...(o.body ? { body: JSON.stringify(o.body) } : {}),
    });
    const text = await r.text();
    return { status: r.status, json: text && r.headers.get('content-type')?.includes('json') ? JSON.parse(text) as Record<string, unknown> : null, headers: r.headers, text };
  };
  return { dir, store, op, tokens, lead, mallory, port, call };
}

describe('API tokens', () => {
  it('stored hashed in a 600 file, verified, replaced and removed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-tok-'));
    const t = new ApiTokens(join(dir, 'tokens.json'));
    const a = t.add('dana', ['sre']);
    expect(a).toMatch(/^dop_[A-Za-z0-9_-]{32}$/);
    expect(statSync(join(dir, 'tokens.json')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'tokens.json'), 'utf8')).not.toContain(a);
    expect(t.verify(a)).toEqual({ name: 'dana', roles: ['sre'] });
    expect(t.verify('dop_wrong')).toBeUndefined();
    const b = t.add('dana');
    expect(t.verify(a)).toBeUndefined();
    expect(t.verify(b)!.name).toBe('dana');
    expect(t.remove('dana')).toBe(true);
    expect(t.verify(b)).toBeUndefined();
    expect(() => t.add('bad name')).toThrow();
  });
});

describe('core API', () => {
  it('approving through the API resumes the task to Done (M6 acceptance)', async () => {
    const w = await world();
    w.op.intake({ key: 'PLAT-7', title: 'Resize staging node group', requester: 'dana' });
    expect((await w.op.run('PLAT-7')).state).toBe('AwaitingApproval');

    const inbox = await w.call('GET', '/api/inbox', { token: w.lead });
    expect((inbox.json!.approvals as unknown[])[0]).toMatchObject({ task: 'PLAT-7', step: 'apply', tier: 'W1' });

    const no = await w.call('POST', '/api/tasks/PLAT-7/approve', { token: w.mallory, body: {} });
    expect(no.status).toBe(403);
    expect(no.json!.error).toContain('not an approver');

    const ok = await w.call('POST', '/api/tasks/PLAT-7/approve', { token: w.lead, body: { comment: 'go' } });
    expect(ok.status).toBe(202);
    expect(ok.json).toEqual({ task: 'PLAT-7', step: 'apply', decision: 'approved' });
    await api!.idle();
    const v = await w.call('GET', '/api/tasks/PLAT-7', { token: w.lead });
    expect((v.json!.task as { state: string }).state).toBe('Done');
    expect(w.store.auditRows(0, 10_000).find((r) => r.kind === 'approval.approved')).toMatchObject({ actor: 'platform-lead' });
  });

  it('a git host key (owner/repo#12) is approved and shown through its encoded path; no other key gets in', async () => {
    const w = await world();
    const key = 'acme/shop#12';
    w.op.intake({ key, title: 'Resize staging node group', requester: 'dana' });
    expect((await w.op.run(key)).state).toBe('AwaitingApproval');
    const path = `/api/tasks/${encodeURIComponent(key)}`;
    expect((await w.call('GET', path, { token: w.lead })).status).toBe(200);
    const ok = await w.call('POST', `${path}/approve`, { token: w.lead, body: { comment: 'go' } });
    expect(ok.status).toBe(202);
    expect(ok.json).toEqual({ task: key, step: 'apply', decision: 'approved' });
    await api!.idle();
    expect(((await w.call('GET', path, { token: w.lead })).json!.task as { state: string }).state).toBe('Done');
    for (const bad of ['acme%2F..%2Fx%231', '%E0%A4%A', 'a%20b'])
      expect((await w.call('POST', `/api/tasks/${bad}/approve`, { token: w.lead, body: {} })).status).toBe(404);
  });

  it('needs a token; a browser session needs the X-DOP header to write; noindex everywhere', async () => {
    const w = await world();
    expect((await w.call('GET', '/api/tasks')).status).toBe(401);
    expect((await w.call('GET', '/api/tasks', { token: 'dop_nope' })).status).toBe(401);
    expect((await w.call('POST', '/api/session', { body: { token: 'dop_nope' } })).status).toBe(401);
    const s = await w.call('POST', '/api/session', { body: { token: w.lead } });
    const cookie = s.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const c = cookie.split(';')[0]!;
    expect((await w.call('GET', '/api/me', { cookie: c })).json).toMatchObject({ name: 'platform-lead', workspace: 'acme' });
    expect((await w.call('GET', '/api/me', { cookie: c })).json!.build).toMatchObject({ version: expect.stringMatching(/^\d+\.\d+\.\d+/), commit: expect.any(String), date: expect.any(String) });
    expect((await w.call('POST', '/api/kill', { cookie: c, body: { on: false } })).status).toBe(403);
    expect((await w.call('POST', '/api/kill', { cookie: c, xdop: true, body: { on: false } })).status).toBe(200);
    const page = await w.call('GET', '/');
    expect(page.text).toContain('<h1>dashboard</h1>');
    expect(page.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    // the page is asked for again every time; a content-hashed part of it is kept by the browser
    expect(page.headers.get('cache-control')).toBe('no-cache');
    expect((await w.call('GET', '/part.0123456789.js')).headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await w.call('GET', '/robots.txt')).text).toContain('Disallow: /');
    expect((await w.call('GET', '/api/tasks/NOPE-1', { token: w.lead })).status).toBe(404);
  });

  it('licence: read-only after expiry refuses changes with 402 but keeps reads and the stop buttons; me shows it', async () => {
    let state: LicenceState = { mode: 'trial', daysLeft: 3, started: '2027-01-01' };
    const { call, lead } = await world({ licence: () => state });
    expect((await call('GET', '/api/me', { token: lead })).json!.licence).toEqual({ mode: 'trial', daysLeft: 3, started: '2027-01-01' });
    expect((await call('POST', '/api/tasks', { token: lead, body: { key: 'PLAT-1', title: 'x' } })).status).not.toBe(402);
    state = { mode: 'expired', why: 'the trial ended on 2027-01-31' };
    expect((await call('GET', '/api/me', { token: lead })).json!.licence).toEqual({ mode: 'expired', why: 'the trial ended on 2027-01-31' });
    const refused = await call('POST', '/api/tasks', { token: lead, body: { key: 'PLAT-2', title: 'y' } });
    expect(refused.status).toBe(402);
    expect(JSON.stringify(refused.json)).toContain('read-only');
    expect((await call('GET', '/api/tasks', { token: lead })).status).toBe(200);
    expect((await call('POST', '/api/kill', { token: lead, body: { on: true, reason: 'stop' } })).status).not.toBe(402);
  });

  it('security review 0.1: a session ends with its token and on sign-out; only approvers restart after the kill switch; refused reports are throttled', async () => {
    const w = await world();
    const signIn = async (token: string) => (await fetch(`http://127.0.0.1:${w.port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })).headers.get('set-cookie')!.split(';')[0]!;
    // M2: mallory may pull the kill switch, not release it
    const m = await signIn(w.mallory);
    expect((await w.call('POST', '/api/kill', { cookie: m, xdop: true, body: { on: true, reason: 'test' } })).status).toBe(200);
    expect((await w.call('POST', '/api/kill', { cookie: m, xdop: true, body: { on: false } })).status).toBe(403);
    expect((await w.call('POST', '/api/kill', { token: w.lead, body: { on: false } })).status).toBe(200);
    // M3: removing the token ends the session made with it
    expect((await w.call('GET', '/api/me', { cookie: m })).status).toBe(200);
    w.tokens.remove('mallory');
    expect((await w.call('GET', '/api/me', { cookie: m })).status).toBe(401);
    // sign-out
    const c = await signIn(w.lead);
    expect((await w.call('GET', '/api/me', { cookie: c })).status).toBe(200);
    expect((await w.call('DELETE', '/api/session', { cookie: c })).json).toEqual({ signedOut: true });
    expect((await w.call('GET', '/api/me', { cookie: c })).status).toBe(401);
    // M6: an unknown machine token writes one audit row, not one per call
    for (let i = 0; i < 5; i++) expect((await w.call('POST', '/api/skt/report', { token: 'dop_nope', body: {} })).status).toBe(401);
    expect(w.store.auditRows(0, 10_000).filter((r) => r.kind === 'machine.report.refused').length).toBe(1);
    // H3: a broken escape is an answer, never the end of core; headers
    expect((await w.call('GET', '/%ff')).status).toBeLessThan(500);
    const page = await w.call('GET', '/');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
  });

  it('SSE streams audit rows and resumes after Last-Event-ID', async () => {
    const w = await world();
    const events: { id: string; data: { kind: string; seq: number } }[] = [];
    const first = w.store.auditRows(1, 10).length;
    const req = http.get({ host: '127.0.0.1', port: w.port, path: '/api/events', headers: { Authorization: `Bearer ${w.lead}` } });
    await new Promise<void>((resolve) => {
      req.on('response', (res) => {
        let buf = '';
        res.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const id = /^id: (.+)$/m.exec(chunk)?.[1];
            const data = /^data: (.+)$/m.exec(chunk)?.[1];
            if (id && data) events.push({ id, data: JSON.parse(data) });
            if (events.some((e) => e.data.kind === 'ticket')) resolve();
          }
        });
        w.op.intake({ key: 'PLAT-8', title: 'Something' });
      });
    });
    req.destroy();
    expect(events.length).toBeGreaterThan(0);
    expect(Number(events[0]!.id)).toBeGreaterThan(first); // only rows written after it opened
    // resume
    const last = Number(events[0]!.id);
    const r2 = await new Promise<string>((resolve) => {
      const q = http.get({ host: '127.0.0.1', port: w.port, path: '/api/events', headers: { Authorization: `Bearer ${w.lead}`, 'Last-Event-ID': String(last - 1) } }, (res) => {
        res.once('data', () => undefined);
        let b = '';
        res.on('data', (c: Buffer) => { b += c; if (b.includes(`id: ${last}\n`)) { q.destroy(); resolve(b); } });
      });
    });
    expect(r2).toContain(`id: ${last}\n`);
  });

  it('new version: the page carries its build, and every event-stream connect names the running build', async () => {
    const w = await world({ build: 'abc123' });
    expect((await w.call('GET', '/')).text).toContain('content="abc123"');
    const first = await new Promise<string>((resolve) => {
      const q = http.get({ host: '127.0.0.1', port: w.port, path: '/api/events', headers: { Authorization: `Bearer ${w.lead}` } }, (res) => {
        let b = '';
        res.on('data', (c: Buffer) => { b += c; if (b.includes('event: hello')) { q.destroy(); resolve(b); } });
      });
    });
    expect(first).toMatch(/event: hello\ndata: \{"build":"abc123"\}\n\n/);
  });

  it('kill switch: on with a reason stops the workspace, off again; asks can be closed as not ours', async () => {
    const w = await world();
    expect((await w.call('POST', '/api/kill', { token: w.lead, body: { on: true } })).status).toBe(400);
    const on = await w.call('POST', '/api/kill', { token: w.lead, body: { on: true, reason: 'incident' } });
    expect((on.json!.killed as { reason: string }).reason).toBe('incident (platform-lead)');
    expect(((await w.call('GET', '/api/inbox', { token: w.lead })).json!.killed as { reason: string }).reason).toContain('incident');
    expect((await w.call('POST', '/api/kill', { token: w.lead, body: { on: false } })).json!.killed).toBeNull();

    const { ask } = w.store.addAsk({ workspace: 'acme', channel: 'C1', thread: '1.1', ts: '1.1', user: 'U1', groups: [], text: 'payroll question' });
    expect(((await w.call('GET', '/api/inbox', { token: w.lead })).json!.asks as unknown[])).toHaveLength(1);
    expect((await w.call('POST', `/api/asks/${ask.id}/send`, { token: w.lead, body: {} })).status).toBe(409); // Slack not connected
    expect((await w.call('POST', `/api/asks/${ask.id}/not-ours`, { token: w.lead, body: {} })).json!.status).toBe('not-ours');
    expect((await w.call('POST', `/api/asks/${ask.id}/not-ours`, { token: w.lead, body: {} })).status).toBe(409);
  });

  it('retry from the API: refused unless blocked; catalogue without secrets', async () => {
    const w = await world();
    w.op.intake({ key: 'PLAT-9', title: 'x' });
    expect((await w.call('POST', '/api/tasks/PLAT-9/retry', { token: w.lead, body: {} })).status).toBe(409);
    const cat = await w.call('GET', '/api/catalogue', { token: w.lead });
    const cred = (cat.json as unknown as { kind: string; name: string; spec: { source?: { keychain?: string } } }[]).find((e) => e.kind === 'Credential' && e.name === 'aws-nonprod')!;
    expect(cred.spec.source!.keychain).toBe('aws-source'); // an item name, never a value
  });
});
