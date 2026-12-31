/**
 * "Allow all for this task" (SPEC §5.10.17, Allow all for this task): a person's task allowance lets the next W1
 * commands of the task run without a card, on the hosts approved under it only, never what always asks, never with the
 * two-person rule on; it ends with the task, after its hours, or with End; only a person with a code makes one.
 * Also the card text of a write rule that did not run the command (owner's card of 2026-12-31). Sample data only.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memConfig, memState } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, ApiUsers, ChatService, Settings, ScriptedModel, activeAllowance, allowanceCovers, allowanceHours, endAllowance, generateSshKey, grantAllowance, stepAt, totp,
  type AgentRequest, type SshRunRequest, type SshRunResult, type SshRunner,
} from '../src/index.js';

const HOSTKEY = generateSshKey('web-1').publicKey.split(' ').slice(0, 2).join(' ');
const RESTART = (u: string) => ['systemctl', 'restart', u];

function fakeRunner() {
  const runs: SshRunRequest[] = [];
  const runner: SshRunner = {
    async run(r): Promise<SshRunResult> { runs.push(r); return { code: 0, stdout: `ran: ${r.argv.join(' ')}\n`, stderr: '', timedOut: false, truncated: false, ms: 1 }; },
    async keyscan() { return ''; },
  };
  return { runner, runs };
}

const SSH_YAML = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: servers, workspace: acme }
spec:
  type: ssh
  credential: ssh-ops
  tools: [{ name: run, tier: W1 }]
  ssh:
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, hostKeys: ["${HOSTKEY}"] }
      - { name: db-1, address: 192.0.2.20, user: dop, production: true, hostKeys: ["${HOSTKEY}"] }
      - { name: db-2, address: 192.0.2.21, user: dop, production: true, hostKeys: ["${HOSTKEY}"] }
`;

type Turn = (r: AgentRequest, n: number) => { calls: { tool: string; input: Record<string, string> }[]; text: string };
const runCall = (host: string, argv: string[], why = 'look') => ({ tool: 'ssh_run', input: { host, argv: JSON.stringify(argv), why } });

function world(turn: Turn, o: { twoPerson?: boolean; policy?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-allow-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'ssh.yaml'), SSH_YAML);
  writeFileSync(join(dir, 'agents/cluster-chat.yaml'), readFileSync(join(dir, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', `spec:\n  autonomy: assisted\n${o.policy ?? ''}  environments:\n    dev:`));
  const store = memState();
  const settings = new Settings({ config: memConfig(), store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let n = 0;
  const model = new ScriptedModel({ structured: {}, agent: (r) => turn(r, n++) });
  const fake = fakeRunner();
  const key = generateSshKey().privateKey;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, ssh: { runner: fake.runner, key: () => key }, twoPerson: o.twoPerson ?? false });
  store.upsertTask({ key: 'OPS-7', workspace: 'acme', title: 'units on db-1', state: 'Executing', requester: 'lee' });
  return { dir, store, settings, chat, model, ...fake, turns: () => n };
}

const person = { by: 'lee', roles: [] as string[], anyone: true, click: true };
const ran = (w: { runs: SshRunRequest[] }) => w.runs.map((r) => `${r.host.name}: ${r.argv.join(' ')}`);

describe('Allow all for this task: the chat', () => {
  it('covers the next W1 command on the same host without a card; what always asks and a new production host ask; the host can be added', async () => {
    const w = world((_r, n) => (n === 0 ? { calls: [runCall('db-1', RESTART('nginx'), 'nginx is stuck')], text: 'proposed' }
      : n === 1 ? { calls: [runCall('db-1', RESTART('php-fpm'), 'php too'), runCall('db-1', ['systemctl', 'stop', 'nginx'], 'stop it')], text: 'asked' }
        : n === 2 ? { calls: [runCall('db-2', RESTART('nginx'), 'the replica too')], text: 'asked' }
          : n === 3 ? { calls: [runCall('db-2', RESTART('php-fpm'), 'and php')], text: 'done' } : { calls: [], text: 'ok' }));
    const { id } = w.chat.ask('lee', 'nginx hangs on db-1', undefined, 'task:OPS-7');
    await w.chat.idle();
    const c1 = w.chat.cards(id)[0]!.card;
    // the card offers it, naming the production host
    const v1 = w.chat.get(id, 'lee', true, person).messages.find((m) => (m.data as { ssh?: { id: string } })?.ssh?.id === c1.id)!.data;
    expect(v1).toMatchObject({ sshAllowance: { offer: { host: 'db-1', production: true, adds: false, task: true, hours: 4 }, active: null } });
    const r = w.chat.decideCard(id, c1.id, 'lee', ['lee'], 'approved', undefined, undefined, true, { click: true, allowance: true });
    expect(r.allowance).toMatchObject({ hosts: ['db-1'], production: ['db-1'], tier: 'W1', by: 'lee', task: 'OPS-7' });
    await w.chat.idle();
    // the approved one, then php-fpm without a card; "stop" always asks: a card
    expect(ran(w)).toEqual(['db-1: systemctl restart nginx', 'db-1: systemctl restart php-fpm']);
    const cards = w.chat.cards(id);
    expect(cards.map((c) => [c.card.argv.join(' '), c.state])).toEqual([['systemctl restart nginx', 'approved'], ['systemctl stop nginx', 'waiting']]);
    // the stop card offers no allowance (it always asks) and shows the one in force
    const v2 = w.chat.get(id, 'lee', true, person).messages.find((m) => (m.data as { ssh?: { id: string } })?.ssh?.id === cards[1]!.card.id)!.data as Record<string, { offer: unknown; active: unknown; why: string }>;
    expect(v2.sshAllowance).toMatchObject({ offer: null, active: { hosts: ['db-1'] }, why: expect.stringContaining('always asks') });
    // audited per command, with the allowance id, and a line in the conversation
    const used = w.store.auditOf(['approval.granted_by_task']);
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ task: 'OPS-7', data: { allowance: r.allowance!.id, host: 'db-1', argv: RESTART('php-fpm'), by: 'lee' } });
    expect(w.store.auditOf(['ssh.ran']).map((x) => (x.data as { allowance?: string }).allowance)).toEqual([undefined, r.allowance!.id]);
    expect(w.chat.get(id, 'lee').messages.some((m) => (m.data as { allowanceRan?: { id: string } })?.allowanceRan?.id === r.allowance!.id)).toBe(true);
    expect(w.store.auditOf(['approval.task_grant'])[0]).toMatchObject({ actor: 'lee', task: 'OPS-7', data: { id: r.allowance!.id, target: { server: 'servers', host: 'db-1', production: true } } });

    // a new production host asks once; its card adds it
    w.chat.decideCard(id, cards[1]!.card.id, 'lee', ['lee'], 'rejected', 'not now', undefined, true);
    w.chat.ask('lee', 'and the replica?', id);
    await w.chat.idle();
    const c3 = w.chat.cards(id).at(-1)!;
    expect([c3.card.host, c3.state]).toEqual(['db-2', 'waiting']);
    const v3 = w.chat.get(id, 'lee', true, person).messages.find((m) => (m.data as { ssh?: { id: string } })?.ssh?.id === c3.card.id)!.data;
    expect(v3).toMatchObject({ sshAllowance: { offer: { host: 'db-2', production: true, adds: true } } });
    const r3 = w.chat.decideCard(id, c3.card.id, 'lee', ['lee'], 'approved', undefined, undefined, true, { click: true, allowance: true });
    expect(r3.allowance).toMatchObject({ id: r.allowance!.id, hosts: ['db-1', 'db-2'] });
    await w.chat.idle();
    expect(ran(w).slice(2)).toEqual(['db-2: systemctl restart nginx', 'db-2: systemctl restart php-fpm']);
    expect(w.store.auditOf(['approval.task_grant_extended'])[0]).toMatchObject({ data: { id: r.allowance!.id, target: { host: 'db-2' } } });
  });

  it('ends with the task, and End ends it at once: the next command asks again', async () => {
    const w = world((_r, n) => (n === 0 ? { calls: [runCall('db-1', RESTART('nginx'))], text: 'p' } : n === 1 ? { calls: [], text: 'ok' } : { calls: [runCall('db-1', RESTART('php-fpm'))], text: 'p' }));
    const { id } = w.chat.ask('lee', 'x', undefined, 'task:OPS-7');
    await w.chat.idle();
    const r = w.chat.decideCard(id, w.chat.cards(id)[0]!.card.id, 'lee', ['lee'], 'approved', undefined, undefined, true, { click: true, allowance: true });
    await w.chat.idle();
    expect(activeAllowance(w.store, 'acme', 'task:OPS-7')?.id).toBe(r.allowance!.id);
    endAllowance(w.store, 'acme', r.allowance!.id, 'anna');
    expect(activeAllowance(w.store, 'acme', 'task:OPS-7')).toBeUndefined();
    expect(() => endAllowance(w.store, 'acme', r.allowance!.id, 'anna')).toThrow(/holds no more/);
    w.chat.ask('lee', 'php too', id);
    await w.chat.idle();
    expect(w.chat.cards(id).at(-1)).toMatchObject({ state: 'waiting', card: { argv: RESTART('php-fpm') } });
    expect(ran(w)).toEqual(['db-1: systemctl restart nginx']);
    expect(w.store.auditOf(['approval.task_grant_ended'])[0]).toMatchObject({ actor: 'anna', data: { id: r.allowance!.id } });

    // a fresh one on the same task: gone once the task is Done
    const a = grantAllowance(w.store, { workspace: 'acme', scope: 'task:OPS-7', task: 'OPS-7', by: 'lee', hours: 4, target: { server: 'servers', host: 'db-1', production: true } });
    expect(activeAllowance(w.store, 'acme', 'task:OPS-7')?.id).toBe(a.id);
    w.store.upsertTask({ key: 'OPS-7', workspace: 'acme', title: 'units on db-1', state: 'Done' });
    expect(activeAllowance(w.store, 'acme', 'task:OPS-7')).toBeUndefined();
  });

  it('the two-person rule on: no button, and the API refuses one', async () => {
    const w = world(() => ({ calls: [runCall('web-1', RESTART('nginx'))], text: 'p' }), { twoPerson: true });
    const { id } = w.chat.ask('lee', 'x', undefined, 'task:OPS-7');
    await w.chat.idle();
    const c = w.chat.cards(id)[0]!.card;
    const v = w.chat.get(id, 'lee', true, { by: 'platform-lead', roles: ['platform-lead'], anyone: false }).messages.find((m) => (m.data as { ssh?: unknown })?.ssh)!.data;
    expect(v).toMatchObject({ sshAllowance: { offer: null, why: expect.stringContaining('two-person rule is on') } });
    expect(() => w.chat.decideCard(id, c.id, 'platform-lead', ['platform-lead'], 'approved', undefined, undefined, false, { allowance: true })).toThrow(/two-person rule is on/);
    // nothing was recorded: the card still waits
    expect(w.chat.cards(id)[0]!.state).toBe('waiting');
    expect(w.store.auditOf(['approval.task_grant'])).toEqual([]);
  });

  it('a token (not a person with a code) approving with the allowance gets 403, and nothing is recorded', async () => {
    const w = world(() => ({ calls: [runCall('web-1', RESTART('nginx'))], text: 'p' }));
    const { id } = w.chat.ask('anna', 'x', undefined, 'task:OPS-7');
    await w.chat.idle();
    const c = w.chat.cards(id)[0]!.card;
    expect(w.chat.get(id, 'anna', true, { by: 'bob', roles: ['platform-lead'], anyone: false }).messages.find((m) => (m.data as { ssh?: unknown })?.ssh)!.data).toMatchObject({ sshAllowance: { offer: null } });
    try { w.chat.decideCard(id, c.id, 'bob', ['bob', 'platform-lead'], 'approved', undefined, undefined, false, { allowance: true }); expect.unreachable(); } catch (e) { expect((e as { status: number }).status).toBe(403); }
    expect(w.chat.cards(id)[0]!.state).toBe('waiting');
    expect(w.store.auditOf(['approval.task_grant', 'ssh.decided'])).toEqual([]);
  });

  it('a write rule that did not run it says so; it no longer says "runs it at once" on a card that asks', async () => {
    const w = world(() => ({ calls: [runCall('db-1', ['systemctl', 'cat', 'qa-pool-trim.timer', '--no-pager'], 'see the unit')], text: 'p' }),
      { policy: '  permissions:\n    - { id: systemctl-cat, effect: allow, run: auto, writes: true, command: "systemctl cat *" }\n' });
    const { id } = w.chat.ask('lee', 'what does the timer do', undefined, 'task:OPS-7');
    await w.chat.idle();
    const c = w.chat.cards(id)[0]!.card;
    expect(c.reason).toContain('W1: matches "systemctl (cat|show) ..."');
    expect(c.reason).toContain('permission rule systemctl-cat (systemctl cat *) allows this write, but never by itself on production (db-1): a person approves it');
    expect(c.reason).not.toContain('runs it at once');
    expect(w.runs).toEqual([]);
  });
});

describe('Allow all for this task: the limits', () => {
  const w = () => world(() => ({ calls: [], text: '' }));
  const a = { id: 'ta-1', scope: 'task:OPS-7', task: 'OPS-7', by: 'lee', at: 0, until: Date.now() + 3_600_000, tier: 'W1' as const, targets: [{ server: 'servers', host: 'db-1', production: true }] };
  const d = (more: Record<string, unknown> = {}) => ({ verdict: 'ask' as const, reason: 'W1', server: 'servers', tier: 'W1' as const, host: 'db-1', ...more });
  const call = (argv: string[], host = 'db-1') => ({ kind: 'ssh', server: 'servers', host, argv });
  it('W1 on a covered host only; above W1, always-ask, an "ask" rule, four eyes and other hosts still ask', () => {
    w();
    const ok = (argv: string[], dd = d(), host = 'db-1', twoPerson = false) => allowanceCovers(a, { call: call(argv, host), decision: dd, spec: undefined, twoPerson });
    expect(ok(RESTART('nginx')).ok).toBe(true);
    expect(ok(['systemctl', 'cat', 'nginx.service']).ok).toBe(true);
    expect(ok(RESTART('nginx'), d({ tier: 'X' }))).toMatchObject({ ok: false, why: expect.stringContaining('above W1') });
    expect(ok(RESTART('nginx'), d({ verdict: 'deny' }))).toMatchObject({ ok: false });
    expect(ok(RESTART('nginx'), d({ permission: { id: 'ask-restart', effect: 'ask', command: 'systemctl restart *' } }))).toMatchObject({ ok: false, why: expect.stringContaining('always asks') });
    expect(ok(RESTART('nginx'), d({ fourEyes: true }))).toMatchObject({ ok: false, why: expect.stringContaining('two-person') });
    expect(ok(RESTART('nginx'), d(), 'db-1', true)).toMatchObject({ ok: false, why: expect.stringContaining('two-person') });
    expect(ok(RESTART('nginx'), d(), 'db-2')).toMatchObject({ ok: false, why: expect.stringContaining('db-2 is not in the allowance') });
    for (const argv of [['rm', '-f', '/var/log/x.log'], ['systemctl', 'stop', 'nginx'], ['docker', 'system', 'prune', '-f'], ['cat', '/etc/shadow'], ['sudo', '-n', 'cat', '/var/log/syslog'], ['kubectl', 'get', 'secrets', '-A'], ['find', '/var/log', '-name', '*.gz', '-delete']]) {
      expect(ok(argv), argv.join(' ')).toMatchObject({ ok: false, why: expect.stringContaining('always asks') });
    }
  });

  it('holds its hours (Policy approvals.taskGrantHours, default 4, at most 24)', () => {
    const { store } = w();
    expect(allowanceHours(undefined)).toBe(4);
    expect(allowanceHours({ environments: {}, approvals: { taskGrantHours: 2 } })).toBe(2);
    expect(allowanceHours({ environments: {}, approvals: { taskGrantHours: 100 } })).toBe(24);
    const now = Date.now();
    const g = grantAllowance(store, { workspace: 'acme', scope: 'chat:c-1', by: 'lee', hours: 4, target: { server: 'servers', host: 'web-1', production: false }, now });
    expect(g.until).toBe(now + 4 * 3_600_000);
    expect(activeAllowance(store, 'acme', 'chat:c-1', now + 3 * 3_600_000)?.id).toBe(g.id);
    expect(activeAllowance(store, 'acme', 'chat:c-1', now + 4 * 3_600_000 + 1)).toBeUndefined();
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('Allow all for this task: the API', () => {
  it('only a person signed in with a code makes one: a token and a token\'s browser get 403; End over the API; the task shows it', async () => {
    const w = world((_r, n) => (n === 0 ? { calls: [runCall('db-1', RESTART('nginx'))], text: 'p' } : { calls: [], text: 'ok' }));
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const users = new ApiUsers(join(w.dir, 'api-users.json'));
    const seed = users.add('lee', ['platform-lead']).secret;
    const token = tokens.add('lee', ['platform-lead']);
    const { Operator } = await import('../src/index.js');
    const op = new Operator({ store: w.store, catalogue: w.settings.catalogue, model: w.model, workspace: 'acme' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.settings.catalogue, settings: w.settings, workspace: 'acme', tokens, users, chat: w.chat, twoPerson: false, pollMs: 20 });
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
      const text = await r.text();
      return { status: r.status, json: text ? JSON.parse(text) as Record<string, unknown> : null };
    };
    const session = async (body: Record<string, string>) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(r.status).toBe(200);
      return r.headers.get('set-cookie')!.split(';')[0]!;
    };
    const { id } = w.chat.ask('lee', 'nginx', undefined, 'task:OPS-7');
    await w.chat.idle();
    const card = w.chat.cards(id)[0]!.card.id;
    const body = { chat: id, id: card, click: true, allowance: true };
    expect((await call('POST', '/api/chat/ssh/approve', { token, body })).status).toBe(403);
    const tc = await session({ token });
    expect((await call('POST', '/api/chat/ssh/approve', { cookie: tc, body })).status).toBe(403);
    expect(w.store.auditOf(['approval.task_grant'])).toEqual([]);
    const pc = await session({ name: 'lee', code: totp(seed, stepAt(Date.now())) });
    const ok = await call('POST', '/api/chat/ssh/approve', { cookie: pc, body });
    expect(ok.status).toBe(202);
    expect(ok.json).toMatchObject({ allowance: { hosts: ['db-1'], tier: 'W1' } });
    await w.chat.idle();
    const t = (await call('GET', '/api/tasks/OPS-7', { cookie: pc })).json as { allowance: { id: string; label: string } };
    expect(t.allowance).toMatchObject({ hosts: ['db-1'], label: expect.stringMatching(/^W1 on db-1 until \d\d:\d\d UTC$/) });
    expect((await call('POST', '/api/chat/allowance/end', { cookie: pc, body: { id: t.allowance.id } })).status).toBe(200);
    expect(((await call('GET', '/api/tasks/OPS-7', { cookie: pc })).json as { allowance: unknown }).allowance).toBeNull();
    expect((await call('POST', '/api/chat/allowance/end', { cookie: pc, body: { id: t.allowance.id } })).status).toBe(409);
  });
});
