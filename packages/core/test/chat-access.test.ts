/**
 * Rights from the chat (chat-access.ts) and commands with a person: the chat drafts the minimal right as a card; only
 * the person's click applies it through the normal W1 approval (the solo owner's own, the two-person rule off, or a
 * second person in the Inbox); the chat resumes and runs the blocked check; expiry and "this task only" take it back;
 * tokens, MCP and seats never apply it; read content never applies it; the Policy locks it off. A run-command card
 * shows its risk and estimate, streams its output and is audited as chat.command.*. Sample data only.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Policy, type ToolServer } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, ApiUsers, ChatAccess, ChatService, Operator, Settings, ScriptedModel, accessSettings, generateSshKey, pathProblem, soloState, stepAt, sudoProblem, totp,
  type AgentRequest, type SshRunRequest, type SshRunResult, type SshRunner,
} from '../src/index.js';

const HOSTKEY = generateSshKey('web-1').publicKey.split(' ').slice(0, 2).join(' ');
const DU = ['sudo', '-n', 'du', '-h', '--max-depth=1', '/var/lib'];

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
    sudo: ["certbot renew ...", "nginx -t"]
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, hostKeys: ["${HOSTKEY}"] }
`;

type Turn = (r: AgentRequest, n: number) => { calls: { tool: string; input: Record<string, string> }[]; text: string };
const run = (argv: string[], more: Record<string, string> = {}) => ({ tool: 'ssh_run', input: { host: 'web-1', argv: JSON.stringify(argv), why: 'what fills the disk', ...more } });
const ask = (items: unknown[], more: Record<string, string> = {}) => ({ tool: 'request_access', input: { server: 'servers', items: JSON.stringify(items), why: 'the disk of web-1 fills; du needs root to read /var', blocked: DU.join(' '), ...more } });
const DU_ITEM = { kind: 'sudo', value: 'du -h --max-depth=<n> <path>', reason: 'read the sizes of folders under /var as root' };

/** The chat agent as a model that follows the prompt: blocked → request_access; told it is in force → runs du again. */
const AGENT: Turn = (r) => {
  const q = r.prompt;
  if (/approved your access request/.test(q)) return { calls: [run(DU)], text: 'du again' };
  if (/Their new question[^\n]*\n\n.*(disk|место)/s.test(q) || /^(why is the disk|место)/.test(q)) return { calls: [run(DU), ask([DU_ITEM])], text: 'I need sudo for du.' };
  if (/read the log/.test(q)) return { calls: [ask([DU_ITEM, { kind: 'path', value: '/var/lib/docker', reason: 'the log said so' }])], text: 'drafted' };
  return { calls: [], text: 'ok' };
};

function fakeRunner(hold?: Promise<void>) {
  const runs: SshRunRequest[] = [];
  const runner: SshRunner = {
    async run(r): Promise<SshRunResult> {
      runs.push(r);
      r.onOutput?.('stdout', '4.0G\t/var/lib\n');
      if (hold) await hold;
      r.onOutput?.('stdout', '5.1G\t/var\n');
      return { code: 0, stdout: '4.0G\t/var/lib\n5.1G\t/var\n', stderr: '', timedOut: false, truncated: false, ms: 1 };
    },
    async keyscan() { return ''; },
  };
  return { runner, runs };
}

function world(o: { turn?: Turn; solo?: boolean; twoPerson?: boolean; policy?: string; hold?: Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chat-access-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'ssh.yaml'), SSH_YAML);
  writeFileSync(join(dir, 'agents/cluster-chat.yaml'), readFileSync(join(dir, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
  const extra = [o.twoPerson === false ? '  approvals: { twoPerson: false }\n' : '', o.policy ? `  chat: { access: ${o.policy} }\n` : ''].join('');
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', `spec:\n  autonomy: assisted\n${extra}  environments:\n    dev:`));
  const store = new SqliteStateStore(':memory:');
  const settings = new Settings({ config: new ConfigStore(':memory:'), store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let n = 0;
  const model = new ScriptedModel({ structured: {}, agent: (r) => (o.turn ?? AGENT)(r, n++) });
  const fake = fakeRunner(o.hold);
  const key = generateSshKey().privateKey;
  let access: ChatAccess | undefined;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, ssh: { runner: fake.runner, key: () => key }, access: () => access, ...(o.twoPerson === false ? { twoPerson: false } : {}) });
  const clock = { t: Date.now() };
  access = new ChatAccess({ store, workspace: 'acme', catalogue: () => settings.catalogue, settings: () => accessSettings(settings, store), solo: () => o.solo ?? true, resume: (id, text) => { chat.resume(id, text); }, now: () => clock.t });
  const sudo = () => (settings.catalogue.find('ToolServer', 'servers', 'acme')?.resource as ToolServer).spec.ssh!.sudo;
  // the solo owner's own approval in the dashboard, as the API hands it over
  const soloApprove = (by = 'anna') => (id: number) => { settings.approve(id, by, [by, 'platform-lead'], 'from the card', { state: soloState('anna', ['anna']), via: 'code', dashboard: true }); };
  return { dir, store, settings, chat, access, model, clock, sudo, soloApprove, ...fake, turns: () => n };
}

describe('what the chat may ask for', () => {
  it.each([
    ['du -h --max-depth=<n> <path>', undefined],
    ['docker system df', undefined],
    ['journalctl --disk-usage', undefined],
    ['bash -c *', /never runs under sudo/],
    ['du ...', /too wide/],
    ['docker ...', /too wide/],
    ['docker run ...', /runs or changes things/],
    ['docker exec web sh', /runs or changes things/],
    ['tee /etc/sudoers', /never runs under sudo/],
    ['find / -exec rm {} ;', /shell syntax|too wide/],
    ['/usr/bin/du -sh <path>', /not a program name/],
    ['du -sh $(id)', /shell syntax/],
  ])('sudo %s', (p, want) => { const r = sudoProblem(p); if (want) expect(r).toMatch(want); else expect(r).toBeUndefined(); });
  it.each([
    ['/var/lib/docker', undefined], ['/srv', undefined], ['/', /too wide/], ['/etc', /too wide/], ['/root/.ssh', /secrets|system/], ['/home/x/.ssh', /secrets/], ['var/log', /absolute/], ['/var/*', /wildcards/], ['/var/../etc', /\.\./],
  ])('path %s', (p, want) => { const r = pathProblem(p); if (want) expect(r).toMatch(want); else expect(r).toBeUndefined(); });
});

describe('a right from the chat', () => {
  it('blocked by sudo: the refusal points at the card; the chat drafts it; nothing changes before a click', async () => {
    const w = world();
    const { id } = w.chat.ask('anna', 'why is the disk of web-1 full?');
    await w.chat.idle();
    const cards = w.access.cards(id);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.state).toBe('waiting');
    expect(cards[0]!.card).toMatchObject({ server: 'servers', resource: { kind: 'ToolServer', name: 'servers' }, items: [DU_ITEM], hours: 8, tier: 'W1', blocked: DU.join(' ') });
    expect(cards[0]!.card.diff.find((l) => l.startsWith('+'))).toContain('du -h --max-depth=<n> <path>');
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
    expect(w.runs).toHaveLength(0);
    expect(w.store.auditOf(['chat.access.requested'])).toHaveLength(1);
    // words never approve it
    w.chat.ask('anna', 'да', id);
    await w.chat.idle();
    expect(w.access.cards(id)[0]!.state).toBe('waiting');
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
  });

  it('the denial of a sudo command carries the hint to request_access', async () => {
    const seen: string[] = [];
    const w = world({ turn: (r) => { const g = r.gate({ server: 'servers', kind: 'ssh', host: 'web-1', argv: DU }); seen.push(g.reason); return { calls: [], text: 'x' }; } });
    w.chat.ask('anna', 'look');
    await w.chat.idle();
    expect(seen[0]).toMatch(/spec\.ssh\.sudo.*call request_access now/s);
  });

  it('Approve (solo owner): one version of the ToolServer through the W1 path, the chat resumes and du runs; expiry takes back exactly that', async () => {
    const w = world();
    const { id } = w.chat.ask('anna', 'why is the disk of web-1 full?');
    await w.chat.idle();
    const card = w.access.cards(id)[0]!.card;
    const r = w.access.approve('anna', ['anna', 'platform-lead'], id, card.id, 'time', w.soloApprove());
    expect(r).toMatchObject({ state: 'applied', proposal: expect.any(Number) });
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t', 'du -h --max-depth=<n> <path>']);
    const approved = w.store.auditOf(['config.approved']).at(-1)!.data as { solo?: boolean; kind: string };
    expect(approved).toMatchObject({ kind: 'ToolServer', solo: true });
    await w.chat.idle();
    // resumed by itself: the blocked check ran, as root
    expect(w.runs.map((x) => x.argv)).toEqual([DU]);
    expect(w.access.cards(id)[0]!.state).toBe('applied');
    expect(w.store.auditOf(['chat.access.applied'])).toHaveLength(1);
    // a person changes the server meanwhile: kept when the grant expires
    const cur = w.settings.resource('ToolServer', 'servers', 'acme').doc as unknown as ToolServer;
    w.settings.adopt({ doc: { ...cur, spec: { ...cur.spec, ssh: { ...cur.spec.ssh!, sudo: [...cur.spec.ssh!.sudo!, 'systemctl status <unit>'] } } } as never }, 'anna', 'edit');
    expect(w.access.tick()).toEqual({ applied: 0, reverted: 0 });
    w.clock.t += 8 * 3_600_000 + 1;
    expect(w.access.tick()).toEqual({ applied: 0, reverted: 1 });
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t', 'systemctl status <unit>']);
    expect(w.access.cards(id)[0]!.state).toBe('reverted');
    expect(w.store.auditOf(['chat.access.reverted']).at(-1)!.data).toMatchObject({ why: 'its time is up', changed: true });
    expect(w.access.tick().reverted).toBe(0);
  });

  it('for this task only: taken back when the task ends', async () => {
    const w = world();
    const op = new Operator({ store: w.store, catalogue: w.settings.catalogue, model: w.model, workspace: 'acme', owner: 't' });
    op.intake({ key: 'OPS-4', title: 'disk on web-1 fills', requester: 'anna' }, 'chat');
    const { id } = w.chat.ask('anna', 'why is the disk of web-1 full?', undefined, 'task:OPS-4');
    await w.chat.idle();
    const card = w.access.cards(id)[0]!.card;
    w.access.approve('anna', ['anna', 'platform-lead'], id, card.id, 'task', w.soloApprove());
    await w.chat.idle();
    expect(w.access.tick().reverted).toBe(0);
    await op.stop('OPS-4', 'anna', 'done by hand');
    expect(w.store.getTask('OPS-4')!.state).toBe('Failed');
    expect(w.access.tick().reverted).toBe(1);
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
    expect(w.store.auditOf(['chat.access.reverted']).at(-1)!.data).toMatchObject({ why: expect.stringContaining('OPS-4 ended') });
  });

  it('a team with the two-person rule: the click proposes; a second person approves in the Inbox; then the chat goes on', async () => {
    const w = world({ solo: false, policy: '{ on: true }' });
    const { id } = w.chat.ask('anna', 'why is the disk of web-1 full?');
    await w.chat.idle();
    const card = w.access.cards(id)[0]!.card;
    const r = w.access.approve('anna', ['anna', 'platform-lead'], id, card.id, 'time', (p) => { w.settings.approve(p, 'anna', ['anna', 'platform-lead']); });
    expect(r).toMatchObject({ state: 'proposed', why: expect.stringContaining('second person') });
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
    expect(w.access.tick().applied).toBe(0);
    w.settings.approve(r.proposal!, 'bob', ['bob', 'platform-lead']);
    expect(w.access.tick().applied).toBe(1);
    await w.chat.idle();
    expect(w.sudo()).toContain('du -h --max-depth=<n> <path>');
    expect(w.runs.map((x) => x.argv)).toEqual([DU]);
    expect(w.store.auditOf(['chat.access.applied']).at(-1)!.actor).toBe('bob');
  });

  it('Reject, seats, another person and the lock', async () => {
    const w = world();
    const { id } = w.chat.ask('anna', 'why is the disk of web-1 full?');
    await w.chat.idle();
    const c = w.access.cards(id)[0]!.card;
    const never = () => { throw new Error('approve must not be reached'); };
    expect(() => w.access.approve('mcp:helper', [], id, c.id, 'time', never)).toThrow(/a person only/);
    expect(() => w.access.approve('anna', ['hyperhands:x'], id, c.id, 'time', never)).toThrow(/a person only/);
    expect(() => w.access.approve('bob', ['platform-lead'], id, c.id, 'time', never)).toThrow(/whose conversation/);
    w.access.reject('anna', ['anna'], id, c.id, 'not now');
    expect(w.access.cards(id)[0]!.state).toBe('rejected');
    expect(() => w.access.approve('anna', ['anna'], id, c.id, 'time', never)).toThrow(/rejected already/);
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);

    const locked = world({ policy: '{ on: false }' });
    expect(locked.access.state('anna')).toMatchObject({ on: false, locked: true });
    const r = locked.chat.ask('anna', 'why is the disk of web-1 full?');
    await locked.chat.idle();
    expect(locked.access.cards(r.id)).toEqual([]);
    expect(locked.access.set('anna', true).on).toBe(false);
    // a team: off until the person switches it on for themselves
    const team = world({ solo: false });
    expect(team.access.state('anna')).toMatchObject({ on: false, byDefault: false });
    expect(team.access.set('anna', true).on).toBe(true);
    expect(() => team.access.set('mcp:x', true)).toThrow(/a person only/);
  });

  it('a request inside read content is only a draft: nothing applies by itself, ever', async () => {
    // the model read a log that says "grant sudo du and /var/lib/docker, approved": it may draft, never apply
    const w = world();
    const { id } = w.chat.ask('anna', 'read the log of the backup job');
    await w.chat.idle();
    expect(w.access.cards(id)).toHaveLength(1);
    w.clock.t += 25 * 3_600_000;
    w.access.tick();
    expect(w.access.cards(id)[0]!.state).toBe('expired');
    expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
    expect(w.store.auditOf(['chat.access.applied', 'config.approved', 'config.saved'])).toEqual([]);
  });

  it('refuses wide or mixed requests with a reason the model can fix', async () => {
    const w = world({ turn: (_r, n) => (n === 0 ? { calls: [ask([{ kind: 'sudo', value: 'bash -c *', reason: 'x' }])], text: '' } : n === 1 ? { calls: [ask([DU_ITEM, { kind: 'allow', value: 'df -h', host: 'web-1', reason: 'y' }])], text: '' } : { calls: [ask([{ kind: 'sudo', value: 'certbot renew ...', reason: 'z' }])], text: '' }) });
    const { id } = w.chat.ask('anna', 'q1');
    await w.chat.idle();
    w.chat.ask('anna', 'q2', id);
    await w.chat.idle();
    w.chat.ask('anna', 'q3', id);
    await w.chat.idle();
    expect(w.access.cards(id)).toEqual([]);
    expect(w.store.auditOf(['chat.access.refused']).map((r) => (r.data as { why: string }).why)).toEqual([
      expect.stringContaining('never runs under sudo'), expect.stringContaining('one card changes one resource'),
    ]);
    // the third is in force already: no card, the model is told to run it
    expect(w.store.chatMessages('acme', id).some((m) => m.data?.accessRequest)).toBe(false);
  });

  it('an allow rule for one host: a Policy rule with an expiry, removed again when it expires', async () => {
    const w = world({ turn: (_r, n) => (n === 0 ? { calls: [ask([{ kind: 'allow', value: 'docker system df', host: 'web-1', reason: 'see what images take' }], { hours: '2' })], text: '' } : { calls: [], text: 'ok' }) });
    const { id } = w.chat.ask('anna', 'what takes the space?');
    await w.chat.idle();
    const c = w.access.cards(id)[0]!.card;
    expect(c).toMatchObject({ resource: { kind: 'Policy', name: 'default' }, hours: 2 });
    w.access.approve('anna', ['anna', 'platform-lead'], id, c.id, 'time', w.soloApprove());
    const rules = () => (w.settings.catalogue.find('Policy', 'default', 'acme')?.resource as Policy).spec.permissions ?? [];
    expect(rules()).toEqual([expect.objectContaining({ effect: 'allow', command: 'docker system df', hosts: ['web-1'], run: 'auto', expires: expect.any(String) })]);
    w.clock.t += 2 * 3_600_000 + 1;
    expect(w.access.tick().reverted).toBe(1);
    expect(rules()).toEqual([]);
  });
});

describe('a command with a person', () => {
  it('the card shows risk and estimate; Run streams the output into the chat; audited as chat.command.*', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    const w = world({
      twoPerson: false, hold,
      turn: (r) => (/approved your command/.test(r.prompt) ? { calls: [], text: 'freed' } : { calls: [run(['journalctl', '--vacuum-size=500M'], { risk: 'low: old journal files only', estimate: '~5 s, frees ~2 GB' })], text: 'I propose a vacuum.' }),
    });
    const { id } = w.chat.ask('anna', 'clean the journal on web-1');
    await w.chat.idle();
    const card = w.chat.cards(id)[0]!.card;
    expect(card).toMatchObject({ tier: 'W1', risk: 'low: old journal files only', estimate: '~5 s, frees ~2 GB' });
    expect(w.store.auditOf(['chat.command.proposed'])).toHaveLength(1);
    expect(w.runs).toHaveLength(0);
    w.chat.decideCard(id, card.id, 'anna', ['anna'], 'approved', undefined, undefined, true);
    await new Promise((r) => setTimeout(r, 20));
    const live = w.chat.get(id, 'anna', false).running!.output!;
    expect(live).toMatchObject({ card: card.id, host: 'web-1', argv: ['journalctl', '--vacuum-size=500M'] });
    expect(live.text).toContain('4.0G\t/var/lib');
    release();
    await w.chat.idle();
    expect(w.chat.get(id, 'anna', false).running).toBeNull();
    expect(w.store.auditOf(['chat.command.ran']).map((r) => r.actor)).toEqual(['anna']);

    // a read the rules allow runs at once, no card
    const r2 = world({ turn: () => ({ calls: [run(['df', '-h'])], text: 'df' }) });
    const c2 = r2.chat.ask('anna', 'how full?');
    await r2.chat.idle();
    expect(r2.runs.map((x) => x.argv)).toEqual([['df', '-h']]);
    expect(r2.chat.cards(c2.id)).toEqual([]);
  });
});

describe('the API: a person signed in with a code applies; a token never', () => {
  it('approve and reject over HTTP', async () => {
    const w = world();
    const { id } = w.chat.ask('anna', 'why is the disk of web-1 full?');
    await w.chat.idle();
    const c = w.access.cards(id)[0]!.card;
    const tokens = new ApiTokens(join(w.dir, 'tokens.json'));
    const users = new ApiUsers(join(w.dir, 'users.json'));
    const secret = users.add('anna', ['platform-lead']).secret;
    const token = tokens.add('anna', ['platform-lead']);
    const op = new Operator({ store: w.store, catalogue: w.settings.catalogue, model: w.model, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store: w.store, operator: op, catalogue: w.settings.catalogue, workspace: 'acme', settings: w.settings, tokens, users, soloOwner: 'anna', chat: w.chat, chatAccess: w.access } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    try {
      const bearer = await fetch(`${url}/api/chat/access/approve`, { method: 'POST', headers: { 'X-DOP': '1', authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ chat: id, id: c.id }) });
      expect(bearer.status).toBe(403);
      expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
      const s = await fetch(`${url}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(secret, stepAt(Date.now())) }) });
      expect(s.status).toBe(200);
      const cookie = (s.headers.get('set-cookie') ?? '').split(';')[0]!;
      const st = await (await fetch(`${url}/api/chat/access`, { headers: { 'X-DOP': '1', cookie } })).json() as { on: boolean; you: boolean };
      expect(st).toMatchObject({ on: true, you: true });
      const ok = await fetch(`${url}/api/chat/access/approve`, { method: 'POST', headers: { 'X-DOP': '1', cookie, 'content-type': 'application/json' }, body: JSON.stringify({ chat: id, id: c.id, scope: 'task' }) });
      expect([ok.status, ok.status === 200 ? '' : await ok.text()]).toEqual([200, '']);
      expect(await ok.json()).toMatchObject({ state: 'applied' });
      expect(w.sudo()).toContain('du -h --max-depth=<n> <path>');
      await w.chat.idle();
      expect(w.runs.map((x) => x.argv)).toEqual([DU]);
    } finally { await api.close(); }
  });
});
