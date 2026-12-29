/**
 * Approve where you are, and permission rules (SPEC §5.10.12, §5.10.17, §5.17): who may approve a command card and
 * how (two-person rule on or off, production, tokens, the solo owner), words in the chat never approve, /permissions,
 * "ask once per task", "Allow always…" as a Policy proposal, Settings → Permissions over the API. Sample data only.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue, type PermissionRule } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, ApiUsers, ChatService, Settings, ScriptedModel, cardApproval, cleanupChange, cleanupSuggestions, ruleView, generateSshKey, isApprovalWords, prefixOf, ruleFromCard, ruleId, stepAt, totp, withRules,
  type AgentRequest, type SshCard, type SshRunRequest, type SshRunResult, type SshRunner,
} from '../src/index.js';

const HOSTKEY = generateSshKey('web-1').publicKey.split(' ').slice(0, 2).join(' ');
const OPS1 = ['du', '-xh', '--max-depth=1', '/var', '/home', '/opt'];

function fakeRunner() {
  const runs: SshRunRequest[] = [];
  const runner: SshRunner = {
    async run(r): Promise<SshRunResult> { runs.push(r); const out = `ran: ${r.argv.join(' ')}\n`; return { code: 0, stdout: out, stderr: '', timedOut: false, truncated: false, ms: 1 }; },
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
`;

type Turn = (r: AgentRequest, n: number) => { calls: { tool: string; input: Record<string, string> }[]; text: string };
const runCall = (host: string, argv: string[], why = 'look') => ({ tool: 'ssh_run', input: { host, argv: JSON.stringify(argv), why } });

function world(turn: Turn, o: { twoPerson?: boolean; permissions?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-perm-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'ssh.yaml'), SSH_YAML);
  writeFileSync(join(dir, 'agents/cluster-chat.yaml'), readFileSync(join(dir, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', `spec:\n  autonomy: assisted\n${o.permissions ?? ''}  environments:\n    dev:`));
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let n = 0;
  const model = new ScriptedModel({ structured: {}, agent: (r) => turn(r, n++) });
  const fake = fakeRunner();
  const key = generateSshKey().privateKey;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, ssh: { runner: fake.runner, key: () => key }, ...(o.twoPerson !== undefined ? { twoPerson: o.twoPerson } : {}) });
  return { dir, store, config, settings, chat, model, ...fake, turns: () => n };
}

const card = (more: Partial<SshCard> = {}): SshCard => ({ id: 'c1', server: 'servers', host: 'db-1', user: 'dop', address: '192.0.2.20', argv: OPS1, why: 'disk', tier: 'W1', env: 'prod', production: true, fourEyes: true, approvers: ['platform-lead'], requester: 'lee', reason: 'W1', at: Date.now(), ...more });

describe('who approves a command card, and how', () => {
  it('two-person rule off: the one person signed in with a code approves a production command after typing the host', () => {
    // a person in the dashboard: one button that names the host, nothing typed (owner 2026-12-25); a token still types
    expect(cardApproval(card(), { by: 'lee', roles: [], twoPerson: false, anyone: true, click: true })).toMatchObject({ may: true, confirm: null, click: true, target: 'db-1', rule: expect.stringContaining('db-1 is production: the button names it') });
    expect(cardApproval(card(), { by: 'lee', roles: ['platform-lead'], twoPerson: false, anyone: false, click: true })).toMatchObject({ confirm: 'db-1' });
    expect(cardApproval(card({ production: false, env: 'staging', host: 'web-1' }), { by: 'lee', roles: [], twoPerson: false, anyone: true, click: true })).toMatchObject({ may: true, confirm: null });
    expect(cardApproval(card(), { by: 'lee', roles: [], twoPerson: false, anyone: true })).toMatchObject({ may: true, confirm: 'db-1', rule: expect.stringContaining('one person approves. db-1 is production: type db-1 to confirm') });
    expect(cardApproval(card({ production: false, env: 'staging', host: 'web-1' }), { by: 'lee', roles: [], twoPerson: false, anyone: true })).toMatchObject({ may: true, confirm: null });
  });
  it('two-person rule off, signed in with a token: not their own production command; a code makes them the person (step up)', () => {
    const tok = { by: 'lee', roles: ['platform-lead'], twoPerson: false, anyone: false };
    expect(cardApproval(card(), tok)).toMatchObject({ may: false });
    expect(cardApproval(card(), tok).stepUp).toBeUndefined();
    expect(cardApproval(card(), { ...tok, stepUp: true })).toMatchObject({ may: false, stepUp: true, confirm: null, click: true, target: 'db-1', why: expect.stringContaining('one-time code') });
    expect(cardApproval(card(), { ...tok, by: 'bob' })).toMatchObject({ may: true, confirm: 'db-1' });
    expect(cardApproval(card(), { ...tok, by: 'bob', roles: [] })).toMatchObject({ may: false });
  });
  it('two-person rule on: production needs a second person; the solo owner types the host; seats never', () => {
    const on = { by: 'lee', roles: ['platform-lead'], twoPerson: true, anyone: false };
    expect(cardApproval(card(), on)).toMatchObject({ may: false, why: expect.stringContaining('second person'), rule: expect.stringContaining('Two-person rule is on: db-1 is production') });
    expect(cardApproval(card(), { ...on, soloYou: true })).toMatchObject({ may: true, solo: true, confirm: 'db-1' });
    // in the dashboard (signed in with the code) one button, nothing typed; a terminal still types the host
    expect(cardApproval(card(), { ...on, soloYou: true, soloClick: true })).toMatchObject({ may: true, solo: true, confirm: null, rule: expect.stringContaining('the audit records a self-approval') });
    expect(cardApproval(card({ requester: 'bob' }), { ...on, soloYou: true, soloClick: true })).toMatchObject({ may: true, confirm: null });
    expect(cardApproval(card(), { ...on, soloClick: true })).toMatchObject({ may: false });
    expect(cardApproval(card(), { ...on, by: 'bob' })).toMatchObject({ may: true, confirm: null });
    expect(cardApproval(card({ production: false, fourEyes: true, env: 'prod' }), on)).toMatchObject({ may: false });
    expect(cardApproval(card(), { by: 'mcp:helper', roles: [], twoPerson: false, anyone: true })).toMatchObject({ may: false });
  });
  it('words that sound like an approval', () => {
    for (const w of ['да', 'Да!', 'ok', 'OK', 'yes', 'approve', 'approved', 'давай', 'да, запускай', 'go ahead', 'lgtm', 'ок']) expect(isApprovalWords(w), w).toBe(true);
    for (const w of ['why is the disk full?', 'да, но сначала покажи df', 'no', 'approve only after the backup']) expect(isApprovalWords(w), w).toBe(false);
  });
});

describe('the chat: approve where you are', () => {
  it('a production command with the two-person rule off: one card, words never approve it, the person approves with the host name', async () => {
    const w = world((_r, n) => (n === 0 ? { calls: [runCall('db-1', OPS1, 'find the biggest folders')], text: 'I propose du.' } : { calls: [], text: 'done' }), { twoPerson: false });
    const { id } = w.chat.ask('lee', 'the disk of db-1 is full, look');
    await w.chat.idle();
    const c = w.chat.cards(id)[0]!.card;
    expect(c).toMatchObject({ host: 'db-1', production: true, fourEyes: false, confirm: 'db-1', requester: 'lee', agent: 'cluster-chat' });
    expect(w.chat.get(id, 'lee').messages.find((m) => m.data?.ssh)!.text).toContain('Words in the chat do not approve it');
    // "да": core answers with the card again, the model is not asked, nothing runs
    const before = w.turns();
    w.chat.ask('lee', 'да', id);
    await w.chat.idle();
    expect(w.turns()).toBe(before);
    const msgs = w.chat.get(id, 'lee', true, { by: 'lee', roles: [], anyone: true }).messages;
    const again = msgs.at(-1)!;
    expect(again.text).toContain('Words in the chat do not approve a command');
    expect(again.data).toMatchObject({ again: true, ssh: { id: c.id }, sshState: 'waiting', sshApproval: { may: true, confirm: 'db-1' }, sshAllow: { readOnly: true, prefix: 'du -xh *' } });
    expect(w.chat.cards(id)).toHaveLength(1);
    expect(w.runs).toEqual([]);
    // the one person: the host name, then it runs
    expect(() => w.chat.decideCard(id, c.id, 'lee', ['lee'], 'approved', undefined, undefined, true)).toThrow(/type db-1 to confirm/);
    // the click counts only for a person signed in with a code (anyone): a token with the role still types the host
    expect(() => w.chat.decideCard(id, c.id, 'bob', ['bob', 'platform-lead'], 'approved', undefined, undefined, false, { click: true })).toThrow(/type db-1 to confirm/);
    w.chat.decideCard(id, c.id, 'lee', ['lee'], 'approved', undefined, undefined, true, { confirm: 'db-1' });
    await w.chat.idle();
    expect(w.runs.map((r) => r.argv.join(' '))).toEqual([OPS1.join(' ')]);
    expect(w.store.auditOf(['ssh.decided']).at(-1)!.data).toMatchObject({ confirmed: 'db-1', twoPerson: false, self: true });
  });

  it('the two-person rule on: the person who asked cannot approve a production command', async () => {
    const w = world(() => ({ calls: [runCall('db-1', OPS1)], text: 'x' }));
    const { id } = w.chat.ask('lee', 'disk');
    await w.chat.idle();
    const c = w.chat.cards(id)[0]!.card;
    expect(c).toMatchObject({ fourEyes: true });
    expect(c.confirm).toBeUndefined();
    expect(() => w.chat.decideCard(id, c.id, 'lee', ['lee', 'platform-lead'], 'approved')).toThrow(/second person/);
    w.chat.decideCard(id, c.id, 'platform-lead', ['platform-lead'], 'approved');
    await w.chat.idle();
    expect(w.runs).toHaveLength(1);
  });

  it('/permissions lists the rules from core, without a model', async () => {
    const w = world(() => ({ calls: [], text: 'never' }), { permissions: '  permissions:\n    - { id: du-xh, effect: allow, run: auto, command: "du -xh *", hosts: [db-1], user: dop }\n    - { id: no-dd, effect: deny, command: "dd ..." }\n' });
    const { id } = w.chat.ask('lee', '/permissions');
    await w.chat.idle();
    expect(w.turns()).toBe(0);
    const m = w.chat.get(id, 'lee').messages.at(-1)!;
    expect(m.data).toMatchObject({ permissions: true });
    expect(m.text).toContain('Permission rules (2, in the Policy)');
    expect(m.text).toContain('allow, runs at once: `du -xh *` on db-1 as dop (du-xh)');
    expect(m.text).toContain('never: `dd ...` on all hosts (no-dd)');
    expect(m.text).toContain('Settings → Access → Rules & approvals → Permissions');
    // an allowed command runs at once, also on production, and counts as a use of its rule
    const v = world((_r, n) => (n === 0 ? { calls: [runCall('db-1', OPS1)], text: 'looked' } : { calls: [], text: '' }), { permissions: '  permissions:\n    - { id: du-xh, effect: allow, run: auto, command: "du -xh *" }\n' });
    v.chat.ask('lee', 'disk');
    await v.chat.idle();
    expect(v.runs).toHaveLength(1);
    expect(v.store.auditOf(['ssh.ran'])[0]!.data).toMatchObject({ permission: 'du-xh' });
  });

  it('ask once per task: after one approval the rule runs its commands in the same conversation without a card', async () => {
    const w = world((_r, n) => (n === 0 ? { calls: [runCall('web-1', ['systemctl', 'restart', 'nginx'], 'nginx is stuck')], text: 'proposed' }
      : n === 1 ? { calls: [runCall('web-1', ['systemctl', 'restart', 'php-fpm'], 'php too')], text: 'restarted php too' } : { calls: [], text: '' }),
    { permissions: '  permissions:\n    - { id: restart, effect: allow, run: once, command: "systemctl restart *" }\n' });
    const { id } = w.chat.ask('anna', 'site down');
    await w.chat.idle();
    const c = w.chat.cards(id)[0]!.card;
    expect(c.permission).toMatchObject({ id: 'restart', effect: 'once' });
    w.chat.decideCard(id, c.id, 'platform-lead', ['platform-lead'], 'approved');
    await w.chat.idle();
    expect(w.runs.map((r) => r.argv.join(' '))).toEqual(['systemctl restart nginx', 'systemctl restart php-fpm']);
    expect(w.chat.cards(id)).toHaveLength(1);
    expect(w.store.auditOf(['permission.granted'])[0]!.data).toMatchObject({ rule: 'restart', scope: `chat:${id}` });
  });
});

describe('Allow always: rules made from a card', () => {
  const ssh = { hosts: [{ name: 'db-1', address: '192.0.2.20', user: 'dop', production: true }] };
  it('exact or prefix, this host, its environment or all, the account; auto only for read-only unless writes is picked', () => {
    const c = { argv: OPS1, host: 'db-1', env: 'prod', user: 'dop' };
    expect(prefixOf(OPS1)).toEqual(['du', '-xh']);
    expect(prefixOf(['df', '-h'])).toEqual(['df']);
    expect(prefixOf(['journalctl', '--disk-usage'])).toEqual(['journalctl']);
    expect(prefixOf(['systemctl', 'status', 'nginx'])).toEqual(['systemctl', 'status']);
    const now = new Date('2026-12-22T10:00:00Z');
    expect(ruleFromCard(ssh, c, { match: 'prefix', scope: 'host', run: 'auto' }, 'lee', [], now)).toEqual({ id: 'du-xh', effect: 'allow', command: 'du -xh *', match: 'prefix', run: 'auto', hosts: ['db-1'], user: 'dop', by: 'lee', at: '2026-12-22T10:00:00.000Z' });
    expect(ruleFromCard(ssh, c, { match: 'exact', scope: 'env', run: 'once', sameUser: false }, 'lee', [], now)).toMatchObject({ command: 'du -xh --max-depth=1 /var /home /opt', match: 'exact', env: 'prod', run: 'once' });
    expect(ruleFromCard(ssh, c, { match: 'prefix', scope: 'all', run: 'auto' }, 'lee', ['du-xh'], now).id).toBe('du-xh-2');
    const restart = { argv: ['systemctl', 'restart', 'nginx'], host: 'db-1', env: 'prod', user: 'dop' };
    expect(() => ruleFromCard(ssh, restart, { match: 'exact', scope: 'host', run: 'auto' }, 'lee', [], now)).toThrow(/changes something/);
    expect(ruleFromCard(ssh, restart, { match: 'exact', scope: 'host', run: 'auto', writes: true }, 'lee', [], now)).toMatchObject({ writes: true });
    expect(ruleFromCard(ssh, restart, { match: 'exact', scope: 'host', run: 'once' }, 'lee', [], now)).toMatchObject({ run: 'once' });
    expect(() => ruleFromCard(ssh, { ...c, env: null }, { match: 'prefix', scope: 'env', run: 'auto' }, 'lee', [], now)).toThrow(/no environment/);
    expect(ruleId('journalctl --disk-usage', [])).toBe('journalctl-disk-usage');
  });
  it('withRules adds, replaces in place and removes', () => {
    const spec = { environments: {}, permissions: [{ id: 'a', effect: 'allow' as const, command: 'df -h' }, { id: 'b', effect: 'deny' as const, command: 'dd ...' }] };
    expect(withRules(spec, { add: [{ id: 'a', effect: 'ask', command: 'df -h' }, { id: 'c', effect: 'allow', command: 'free' }] }).permissions!.map((r) => `${r.id}:${r.effect}`)).toEqual(['a:ask', 'b:deny', 'c:allow']);
    expect(withRules(spec, { remove: ['a', 'b'] }).permissions).toBeUndefined();
  });
});

describe('rules that pile up: clean-up suggestions', () => {
  const DAY = 86_400_000;
  const now = Date.parse('2027-03-01T00:00:00Z');
  const ago = (d: number) => new Date(now - d * DAY).toISOString();
  const R = (id: string, command: string, more: Partial<PermissionRule> = {}): PermissionRule => ({ id, effect: 'allow', run: 'auto', command, at: ago(5), ...more });
  it('merges exact rules with the same first words, effect and scope into one prefix rule', () => {
    const rules = [R('st-nginx', 'systemctl status nginx', { match: 'exact', hosts: ['db-1'] }), R('st-php', 'systemctl status php-fpm', { match: 'exact', hosts: ['db-1'] }),
      R('st-web', 'systemctl status nginx', { match: 'exact', hosts: ['web-1'] }), R('rs-a', 'systemctl restart a', { match: 'exact', run: 'auto', writes: true }), R('rs-b', 'systemctl restart b', { match: 'exact', run: 'auto', writes: true })];
    const s = cleanupSuggestions(rules, new Map(), now);
    expect(s).toEqual([expect.objectContaining({ id: 'merge:st-nginx,st-php', kind: 'merge', remove: ['st-nginx', 'st-php'], add: expect.objectContaining({ command: 'systemctl status *', match: 'prefix', run: 'auto', hosts: ['db-1'], note: 'replaces st-nginx, st-php' }) })]);
  });
  it('a narrower rule a broader one covers, and duplicates: remove the narrower (the later duplicate)', () => {
    const rules = [R('du-all', 'du -xh *'), R('du-var', 'du -xh /var', { match: 'exact', hosts: ['db-1'] }), R('du-dup', 'du -xh *'), R('du-once', 'du -xh /home', { match: 'exact', run: 'once' }),
      R('ask-apt', 'apt-get *', { effect: 'ask', run: undefined }), R('ask-apt-up', 'apt-get update', { effect: 'ask', run: undefined, match: 'exact', env: 'prod' })];
    const s = cleanupSuggestions(rules, new Map(), now);
    expect(s.map((x) => x.id).sort()).toEqual(['covered:ask-apt-up', 'covered:du-dup', 'covered:du-var']);
    expect(s.find((x) => x.id === 'covered:du-dup')!.why).toBe('du-dup repeats du-all (du -xh *, all hosts)');
    expect(s.find((x) => x.id === 'covered:du-var')!.why).toContain('du-all (du -xh *, all hosts) already covers du-var');
  });
  it('unused for 60 days (since added when it never ran) or expired: remove; deny rules and rules without a date stay', () => {
    const hits = new Map([['used-late', { hits: 4, last: now - 61 * DAY }], ['used', { hits: 1, last: now - 2 * DAY }]]);
    const rules = [R('used-late', 'free', { at: ago(200) }), R('used', 'uptime', { at: ago(200) }), R('never-ran', 'df -h', { match: 'exact', at: ago(61) }), R('young', 'ls -la /var', { match: 'exact', at: ago(10) }),
      R('no-date', 'crictl images', { at: undefined }), R('no-dd', 'dd ...', { effect: 'deny', run: undefined, at: ago(400) }), R('gone', 'docker system df', { expires: ago(1) })];
    const s = cleanupSuggestions(rules, hits, now);
    expect(s.map((x) => `${x.kind}:${x.remove.join(',')}`).sort()).toEqual(['expired:gone', 'unused:never-ran', 'unused:used-late']);
    expect(s.find((x) => x.id === 'unused:used-late')!.why).toBe('used-late (free) was last used 61 days ago');
    expect(s.find((x) => x.id === 'unused:never-ran')!.why).toBe('never-ran (df -h) has not been used since it was added 61 days ago');
    // the list: the unused badge after 30 days (never on a deny rule), the expiry, the Policy
    expect(ruleView(rules[0]!, hits, 'default', now)).toMatchObject({ policy: 'default', kind: 'auto', unused: true, expired: false, hits: 4 });
    expect(ruleView(rules[1]!, hits, 'default', now)).toMatchObject({ unused: false });
    expect(ruleView(rules[5]!, hits, 'default', now)).toMatchObject({ kind: 'deny', unused: false });
    expect(ruleView(rules[6]!, hits, 'default', now)).toMatchObject({ expired: true });
    // the picked ones: one change
    const c = cleanupChange(s, ['expired:gone', 'unused:never-ran']);
    expect(c).toMatchObject({ add: [], remove: ['gone', 'never-ran'], why: 'clean up permission rules: remove gone (expired); remove never-ran (unused)' });
    expect(() => cleanupChange(s, ['nope'])).toThrow(/pick at least one/);
  });
});

// ---------------------------------------------------------------- over the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(o: { solo?: boolean } = {}) {
  const twoPerson = !!o.solo;
  const w = world((_r, n) => (n === 0 ? { calls: [runCall('db-1', OPS1, 'find the biggest folders')], text: 'proposed' } : n === 1 ? { calls: [runCall('web-1', ['systemctl', 'restart', 'nginx'], 'stuck')], text: 'x' } : { calls: [], text: '' }), { twoPerson });
  const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
  const users = new ApiUsers(join(w.dir, 'api-users.json'));
  const seed = users.add('lee', ['platform-lead']).secret;
  // the owner's dashboard token, with the same name: a token is never a person
  const token = tokens.add('lee', ['platform-lead']);
  const { Operator } = await import('../src/index.js');
  const op = new Operator({ store: w.store, catalogue: w.settings.catalogue, model: w.model, workspace: 'acme' });
  api = new ApiServer({ store: w.store, operator: op, catalogue: w.settings.catalogue, settings: w.settings, workspace: 'acme', tokens, users, chat: w.chat, twoPerson, ...(o.solo ? { soloOwner: 'lee' } : {}), pollMs: 20 });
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
  return { ...w, call, token, code: () => session({ name: 'lee', code: totp(seed, stepAt(Date.now())) }), tokenCookie: () => session({ token }) };
}

describe('the API', () => {
  it('the solo owner signed in with the code approves their own production command with one button; a token\'s browser does not', async () => {
    const w = await served({ solo: true });
    const { id } = w.chat.ask('lee', 'disk');
    await w.chat.idle();
    const pc = await w.code();
    const ib = (await w.call('GET', '/api/inbox', { cookie: pc })).json as { sshCommands: (SshCard & { sshApproval: Record<string, unknown> })[] };
    expect(ib.sshCommands[0]!.sshApproval).toMatchObject({ may: true, solo: true, confirm: null });
    const card = ib.sshCommands[0]!.id;
    const tc = await w.tokenCookie();
    expect(((await w.call('GET', '/api/inbox', { cookie: tc })).json as typeof ib).sshCommands[0]!.sshApproval).toMatchObject({ may: false });
    expect((await w.call('POST', '/api/chat/ssh/approve', { cookie: tc, body: { chat: id, id: card, solo: true } })).status).toBe(403);
    expect((await w.call('POST', '/api/chat/ssh/approve', { cookie: pc, body: { chat: id, id: card } })).status).toBe(403);
    expect((await w.call('POST', '/api/chat/ssh/approve', { cookie: pc, body: { chat: id, id: card, solo: true } })).status).toBe(202);
    await w.chat.idle();
    expect(w.runs.map((r) => r.argv[0])).toEqual(['du']);
    // the audit of a self-approval as before (the host as confirmed, solo and self)
    expect(w.store.auditOf(['ssh.decided']).at(-1)).toMatchObject({ actor: 'lee', data: { decision: 'approved', confirmed: 'db-1', solo: true, self: true } });
  });

  it('a token session sees why and steps up with the code; the person approves the production command with the host name', async () => {
    const w = await served();
    const { id } = w.chat.ask('lee', 'disk');
    await w.chat.idle();
    const tc = await w.tokenCookie();
    expect((await w.call('GET', '/api/me', { cookie: tc })).json).toMatchObject({ approvals: { twoPerson: false, you: false, stepUp: true } });
    const ib = (await w.call('GET', '/api/inbox', { cookie: tc })).json as { sshCommands: (SshCard & { chat: string; sshApproval: Record<string, unknown> })[] };
    expect(ib.sshCommands[0]!.sshApproval).toMatchObject({ may: false, stepUp: true, confirm: null, click: true, target: 'db-1' });
    expect((await w.call('POST', '/api/chat/ssh/approve', { cookie: tc, body: { chat: id, id: ib.sshCommands[0]!.id, confirm: 'db-1' } })).status).toBe(403);
    // the button's click from a token's browser or the token itself: refused (a token is never a person)
    expect((await w.call('POST', '/api/chat/ssh/approve', { cookie: tc, body: { chat: id, id: ib.sshCommands[0]!.id, click: true } })).status).toBe(403);
    expect((await w.call('POST', '/api/chat/ssh/approve', { token: w.token, body: { chat: id, id: ib.sshCommands[0]!.id, click: true } })).status).toBe(403);
    // the same browser with the code: a person, who approves
    const pc = await w.code();
    expect((await w.call('GET', '/api/me', { cookie: pc })).json).toMatchObject({ approvals: { you: true, stepUp: false } });
    const chat = (await w.call('GET', `/api/chat/${id}`, { cookie: pc })).json as { messages: { data?: Record<string, unknown> }[] };
    expect(chat.messages.find((m) => m.data?.ssh)!.data).toMatchObject({ sshApproval: { may: true, confirm: null, click: true, target: 'db-1', rule: expect.stringContaining('Two-person rule is off') }, sshAllow: { readOnly: true } });
    // neither the click nor the name: refused
    expect((await w.call('POST', '/api/chat/ssh/approve', { cookie: pc, body: { chat: id, id: ib.sshCommands[0]!.id } })).status).toBe(400);
    expect((await w.call('POST', '/api/chat/ssh/approve', { cookie: pc, body: { chat: id, id: ib.sshCommands[0]!.id, click: true } })).status).toBe(202);
    await w.chat.idle();
    expect(w.runs.map((r) => r.argv[0])).toEqual(['du']);
    expect(w.store.auditOf(['ssh.decided']).at(-1)).toMatchObject({ actor: 'lee', data: { decision: 'approved', confirmed: 'db-1', via: 'click', twoPerson: false } });
  });

  it('Allow always: a Policy proposal the same person approves right there; Settings → Permissions lists, tests and removes', async () => {
    const w = await served();
    const { id } = w.chat.ask('lee', 'disk');
    await w.chat.idle();
    const pc = await w.code();
    const cardId = w.chat.cards(id)[0]!.card.id;
    const empty = (await w.call('GET', '/api/permissions', { cookie: pc })).json as Record<string, unknown>;
    expect(empty).toMatchObject({ policy: { name: 'default', workspace: null }, twoPerson: false, rules: [], pending: null });
    expect((empty.hosts as unknown[]).length).toBe(2);
    expect((empty.starter as unknown[]).length).toBeGreaterThan(10);
    const p = await w.call('POST', '/api/permissions/from-card', { cookie: pc, body: { chat: id, id: cardId, match: 'prefix', scope: 'host', run: 'auto' } });
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ status: 'proposed', rule: { id: 'du-xh', command: 'du -xh *', hosts: ['db-1'], by: 'lee' } });
    // not in force before it is approved
    expect((await w.call('POST', '/api/permissions/test', { cookie: pc, body: { server: 'servers', host: 'db-1', command: OPS1.join(' ') } })).json).toMatchObject({ outcome: 'ask', confirm: 'db-1' });
    const listed = (await w.call('GET', '/api/permissions', { cookie: pc })).json as { pending: { id: number; mayApprove: boolean } };
    expect(listed.pending).toMatchObject({ id: p.json!.id, mayApprove: true });
    // a second proposal while one waits: the waiting one comes back to decide
    const again = await w.call('POST', '/api/permissions/propose', { cookie: pc, body: { add: [{ effect: 'deny', command: 'dd ...' }] } });
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ pending: { id: p.json!.id } });
    expect((await w.call('POST', `/api/settings/proposals/${p.json!.id}/approve`, { cookie: pc, body: {} })).status).toBe(200);
    expect((await w.call('POST', '/api/permissions/test', { cookie: pc, body: { server: 'servers', host: 'db-1', command: OPS1.join(' ') } })).json).toMatchObject({ outcome: 'run', rule: { id: 'du-xh' } });
    expect((await w.call('POST', '/api/permissions/test', { cookie: pc, body: { server: 'servers', host: 'db-1', command: 'du -xh / ; reboot' } })).json).toMatchObject({ outcome: 'denied' });
    const after = (await w.call('GET', '/api/permissions', { cookie: pc })).json as { rules: Record<string, unknown>[] };
    expect(after.rules).toEqual([expect.objectContaining({ id: 'du-xh', effect: 'allow', scope: 'hosts db-1', hits: 0, lastUsed: null, by: 'lee' })]);
    // remove: a proposal too
    const rm = await w.call('POST', '/api/permissions/propose', { cookie: pc, body: { remove: ['du-xh'] } });
    expect(rm.json).toMatchObject({ status: 'proposed', removed: ['du-xh'] });
    expect((await w.call('POST', '/api/permissions/propose', { cookie: pc, body: { remove: ['nope'] } })).status).toBe(404);
    // a rule with shell syntax is refused
    expect((await w.call('POST', `/api/settings/proposals/${rm.json!.id}/approve`, { cookie: pc, body: {} })).status).toBe(200);
    expect((await w.call('POST', '/api/permissions/propose', { cookie: pc, body: { add: [{ effect: 'allow', command: 'ls; reboot', match: 'exact' }] } })).status).toBe(400);
  });

  it('the rules of a named Policy; a clean-up is one proposal; an expiry from the card', async () => {
    const w = await served();
    const { id } = w.chat.ask('lee', 'disk');
    await w.chat.idle();
    const pc = await w.code();
    expect((await w.call('GET', '/api/permissions?policy=nope', { cookie: pc })).status).toBe(404);
    const exact = (cmd: string) => ({ effect: 'allow', run: 'auto', match: 'exact', command: cmd, hosts: ['db-1'] });
    const p1 = await w.call('POST', '/api/permissions/propose', { cookie: pc, body: { policy: 'default', add: [exact('systemctl status nginx'), exact('systemctl status php-fpm')] } });
    expect(p1.json).toMatchObject({ status: 'proposed', rules: ['systemctl-status-nginx', 'systemctl-status-php-fpm'] });
    expect((await w.call('POST', `/api/settings/proposals/${p1.json!.id}/approve`, { cookie: pc, body: {} })).status).toBe(200);
    const v = (await w.call('GET', '/api/permissions?policy=default', { cookie: pc })).json as { policy: Record<string, unknown>; rules: Record<string, unknown>[]; suggestions: { id: string; kind: string }[] };
    expect(v.policy).toMatchObject({ name: 'default', active: true });
    expect(v.rules.map((r) => r.policy)).toEqual(['default', 'default']);
    expect(v.suggestions).toEqual([expect.objectContaining({ kind: 'merge', id: 'merge:systemctl-status-nginx,systemctl-status-php-fpm' })]);
    expect((await w.call('POST', '/api/permissions/cleanup', { cookie: pc, body: { ids: ['merge:old'] } })).status).toBe(400);
    const c = await w.call('POST', '/api/permissions/cleanup', { cookie: pc, body: { ids: [v.suggestions[0]!.id] } });
    expect(c.json).toMatchObject({ status: 'proposed', rules: ['systemctl-status'], removed: ['systemctl-status-nginx', 'systemctl-status-php-fpm'] });
    expect((await w.call('POST', `/api/settings/proposals/${c.json!.id}/approve`, { cookie: pc, body: {} })).status).toBe(200);
    const after = (await w.call('GET', '/api/permissions', { cookie: pc })).json as { rules: Record<string, unknown>[]; suggestions: unknown[] };
    expect(after.rules).toEqual([expect.objectContaining({ id: 'systemctl-status', command: 'systemctl status *', by: 'lee', hosts: ['db-1'] })]);
    expect(after.suggestions).toEqual([]);
    // "Allow always…" with an expiry
    const card = w.chat.cards(id)[0]!.card;
    const f = await w.call('POST', '/api/permissions/from-card', { cookie: pc, body: { chat: id, id: card.id, match: 'prefix', scope: 'host', run: 'auto', expiresDays: 30 } });
    const exp = Date.parse((f.json!.rule as { expires: string }).expires);
    expect(Math.round((exp - Date.now()) / 86_400_000)).toBe(30);
  });
});
