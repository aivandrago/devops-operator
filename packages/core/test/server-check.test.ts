/**
 * "Run check" on a server (server-check.ts): only the fixed read-only commands a permission rule runs at once, never an
 * ask; refused without SSH access or rules; audited as the person; one a minute a host; a person only. Sample data only.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue, type PermissionRule, type Policy, type ToolServer } from '@devops-operator/resources';
import { STARTER_PERMISSIONS } from '@devops-operator/policy';
import { SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, ApiUsers, Operator, ScriptedModel, checkPlan, generateSshKey, parseDf, parseDfInodes, parseDockerDf, parseFree, parseUptime, stepAt, totp,
  type SshRunRequest, type SshRunResult, type SshRunner,
} from '../src/index.js';

const HOSTKEY = generateSshKey('web-1').publicKey.split(' ').slice(0, 2).join(' ');

const UPTIME = ' 10:00:01 up 12 days,  3:04,  2 users,  load average: 0.52, 0.40, 0.31\n';
const FREE = `               total        used        free      shared  buff/cache   available
Mem:           15890        4321        1234         123       10335       11234
Swap:           2047          12        2035
`;
const DF = `Filesystem                                   Type      Size  Used Avail Use% Mounted on
/dev/sda1                                    ext4       98G   45G   49G  48% /
tmpfs                                        tmpfs     7.8G     0  7.8G   0% /dev/shm
/dev/mapper/a-very-long-volume-group-name-data
                                             xfs       500G  455G   45G  92% /srv/data dir
overlay                                      overlay    98G   45G   49G  48% /var/lib/docker/overlay2/x/merged
`;
const DFI = `Filesystem      Inodes  IUsed   IFree IUse% Mounted on
/dev/sda1      6553600 312000 6241600    5% /
tmpfs          2033000      1 2032999    1% /dev/shm
/dev/mapper/a-very-long-volume-group-name-data
               2621440 2500000  121440   96% /srv/data dir
`;
const DOCKER = `TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE
Images          12        3         4.2GB     3.1GB (73%)
Containers      3         3         12kB      0B (0%)
Local Volumes   4         2         1.1GB     500MB (45%)
Build Cache     0         0         0B        0B
`;

function fakeRunner(o: { noDocker?: boolean } = {}) {
  const runs: SshRunRequest[] = [];
  const runner: SshRunner = {
    async run(r): Promise<SshRunResult> {
      runs.push(r);
      const line = r.argv.join(' ');
      if (line === 'docker system df' && o.noDocker) return { code: 127, stdout: '', stderr: 'sh: docker: not found', timedOut: false, truncated: false, ms: 1 };
      const out = { uptime: UPTIME, 'free -m': FREE, 'df -hT': DF, 'df -i': DFI, 'docker system df': DOCKER }[line] ?? `ran: ${line}\n`;
      return { code: 0, stdout: out, stderr: '', timedOut: false, truncated: false, ms: 1 };
    },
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
      - { name: new-1, address: 192.0.2.30, user: dop }
`;

function catalogue(rules: readonly PermissionRule[] | undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-check-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'ssh.yaml'), SSH_YAML);
  const perm = rules ? `  permissions: ${JSON.stringify(rules)}\n` : '';
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', `spec:\n${perm}  environments:\n    dev:`));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  return { dir, cat };
}
const specs = (cat: ReturnType<typeof loadCatalogue>) => ({
  policy: (cat.find('Policy', 'default', 'acme')!.resource as Policy).spec,
  servers: { servers: (cat.find('ToolServer', 'servers', 'acme')!.resource as ToolServer).spec },
});

describe('what a check reads', () => {
  it('uptime, free -m, df -hT (wrapped device names, mounts with spaces, no pseudo filesystems), df -i, docker system df', () => {
    expect(parseUptime(UPTIME)).toEqual({ text: UPTIME.trim(), up: '12 days,  3:04', users: 2, load: [0.52, 0.4, 0.31] });
    expect(parseUptime(' 10:00  up 3 mins, load averages: 1.20 0.90 0.50')).toMatchObject({ up: '3 mins', users: null, load: [1.2, 0.9, 0.5] });
    expect(parseFree(FREE)).toEqual({ totalMb: 15890, usedMb: 4321, availableMb: 11234, swapTotalMb: 2047, swapUsedMb: 12 });
    expect(parseFree('nothing')).toBeNull();
    expect(parseDf(DF)).toEqual([
      { fs: '/dev/sda1', type: 'ext4', size: '98G', used: '45G', avail: '49G', pct: 48, mount: '/' },
      { fs: '/dev/mapper/a-very-long-volume-group-name-data', type: 'xfs', size: '500G', used: '455G', avail: '45G', pct: 92, mount: '/srv/data dir' },
    ]);
    expect(parseDfInodes(DFI).map((x) => [x.mount, x.pct])).toEqual([['/', 5], ['/srv/data dir', 96]]);
    expect(parseDockerDf(DOCKER).map((x) => [x.type, x.size, x.reclaimable])).toEqual([['Images', '4.2GB', '3.1GB (73%)'], ['Containers', '12kB', '0B (0%)'], ['Local Volumes', '1.1GB', '500MB (45%)'], ['Build Cache', '0B', '0B']]);
  });
});

describe('what a check may run', () => {
  it('the starter rules: exactly the fixed set, each by the rule that runs it at once; production too (read-only)', () => {
    const { cat } = catalogue(STARTER_PERMISSIONS);
    for (const host of ['web-1', 'db-1', '192.0.2.20']) {
      const p = checkPlan({ ...specs(cat), names: [host], workspace: 'acme' });
      expect(p.can).toBe(true);
      expect(p.commands.map((c) => [c.argv.join(' '), c.run, c.rule])).toEqual([['uptime', true, 'uptime'], ['free -m', true, 'free'], ['df -hT', true, 'df'], ['df -i', true, 'df'], ['docker system df', true, 'docker-df']]);
    }
    expect(checkPlan({ ...specs(cat), names: ['web-1.example.com'], workspace: 'acme' })).toMatchObject({ server: 'servers', host: 'web-1' });
  });
  it('a rule that asks, runs once per task, or denies: that command is not run and nothing is asked', () => {
    const rules: PermissionRule[] = [
      ...STARTER_PERMISSIONS.filter((r) => !['df', 'free'].includes(r.id)),
      { id: 'free-once', effect: 'allow', run: 'once', command: 'free [(-h|-m)]' },
      { id: 'no-df', effect: 'deny', command: 'df ...' },
    ];
    const { cat } = catalogue(rules);
    const p = checkPlan({ ...specs(cat), names: ['web-1'], workspace: 'acme' });
    expect(p.can).toBe(true);
    expect(p.commands.filter((c) => c.run).map((c) => c.argv.join(' '))).toEqual(['uptime', 'docker system df']);
    expect(p.commands.find((c) => c.id === 'disk')!.why).toMatch(/never: permission rule no-df/);
    expect(p.commands.find((c) => c.id === 'memory')!.why).toBe('rule free-once does not run it at once');
    // only the optional docker allowed: no check
    const d = catalogue([STARTER_PERMISSIONS.find((r) => r.id === 'docker-df')!]);
    expect(checkPlan({ ...specs(d.cat), names: ['web-1'], workspace: 'acme' })).toMatchObject({ can: false, reason: 'no-rules', why: expect.stringContaining("the rules don't let dop run read-only checks here") });
  });
  it('no rules, no ssh host, a host key not pinned, a stopped host: refused with the reason', () => {
    const none = catalogue(undefined);
    expect(checkPlan({ ...specs(none.cat), names: ['web-1'], workspace: 'acme' })).toMatchObject({ can: false, reason: 'no-rules', why: expect.stringContaining('Settings → Access → Rules & approvals') });
    const { cat } = catalogue(STARTER_PERMISSIONS);
    expect(checkPlan({ ...specs(cat), names: ['mail-9'], workspace: 'acme' })).toMatchObject({ can: false, reason: 'no-ssh', why: expect.stringMatching(/^no SSH access to this server/) });
    expect(checkPlan({ ...specs(cat), names: ['new-1'], workspace: 'acme' })).toMatchObject({ can: false, reason: 'no-ssh', why: expect.stringContaining('not pinned') });
    const store = new SqliteStateStore(':memory:');
    store.addDeny('workspace:acme', 'the kill switch');
    expect(checkPlan({ ...specs(cat), names: ['web-1'], workspace: 'acme', isDenied: (k) => store.isDenied(k) })).toMatchObject({ can: false, reason: 'stopped', why: expect.stringContaining('the kill switch') });
  });
});

// ---------------------------------------------------------------- over the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(rules: readonly PermissionRule[] | undefined = STARTER_PERMISSIONS, o: { noDocker?: boolean } = {}) {
  const { dir, cat } = catalogue(rules);
  const store = new SqliteStateStore(':memory:');
  const fake = fakeRunner(o);
  const key = generateSshKey().privateKey;
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const users = new ApiUsers(join(dir, 'api-users.json'));
  const seed = users.add('lee', ['platform-lead']).secret;
  const token = tokens.add('lee', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme' });
  let now = Date.now();
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, users, sshRunner: fake.runner, sshKey: () => key, now: () => now });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, x: { token?: string; cookie?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as Record<string, any> : null };
  };
  const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'lee', code: totp(seed, stepAt(Date.now())) }) });
  expect(r.status).toBe(200);
  const cookie = r.headers.get('set-cookie')!.split(';')[0]!;
  return { store, ...fake, call, token, cookie, tick: (ms: number) => { now += ms; } };
}

describe('Run check over the API', () => {
  it('a person runs it: the allowed commands only, parsed, audited as the person, kept as the last check; once a minute', async () => {
    const w = await served(STARTER_PERMISSIONS, { noDocker: true });
    const before = await w.call('GET', '/api/fleet/servers/web-1/check', { cookie: w.cookie });
    expect(before.json).toMatchObject({ can: true, person: true, server: 'servers', host: 'web-1', last: null });
    const r = await w.call('POST', '/api/fleet/servers/web-1/check', { cookie: w.cookie });
    expect(r.status).toBe(200);
    expect(w.runs.map((x) => x.argv.join(' '))).toEqual(['uptime', 'free -m', 'df -hT', 'df -i', 'docker system df']);
    expect(r.json!.check).toMatchObject({ by: 'lee', server: 'servers', host: 'web-1', uptime: { up: '12 days,  3:04', load: [0.52, 0.4, 0.31] }, memory: { totalMb: 15890, availableMb: 11234 },
      disks: [{ mount: '/', pct: 48 }, { mount: '/srv/data dir', pct: 92 }], inodes: [{ mount: '/', pct: 5 }, { mount: '/srv/data dir', pct: 96 }], docker: null, notes: ['docker: not installed'] });
    expect(r.json!.check.commands.map((c: { argv: string[]; code: number }) => `${c.argv.join(' ')}=${c.code}`)).toEqual(['uptime=0', 'free -m=0', 'df -hT=0', 'df -i=0', 'docker system df=127']);
    // audited like every ssh read (who, the command, its exit code), and one row of the check itself
    const ran = w.store.auditOf(['ssh.ran']);
    expect(ran.map((x) => [x.actor, (x.data as { argv: string[] }).argv.join(' '), (x.data as { code: number }).code, (x.data as { permission: string }).permission])).toEqual([
      ['lee', 'uptime', 0, 'uptime'], ['lee', 'free -m', 0, 'free'], ['lee', 'df -hT', 0, 'df'], ['lee', 'df -i', 0, 'df'], ['lee', 'docker system df', 127, 'docker-df']]);
    expect(w.store.auditOf(['server.check'])).toEqual([expect.objectContaining({ actor: 'lee', data: expect.objectContaining({ workspace: 'acme', host: 'web-1', commands: expect.any(Array) }) })]);
    // the last check on the Status tab; a second one within the minute: refused, nothing run
    expect((await w.call('GET', '/api/fleet/servers/web-1/check', { cookie: w.cookie })).json).toMatchObject({ last: { by: 'lee', disks: [{ mount: '/' }, { mount: '/srv/data dir' }] }, wait: expect.any(Number) });
    const again = await w.call('POST', '/api/fleet/servers/web-1/check', { cookie: w.cookie });
    expect(again.status).toBe(429);
    expect(again.json!.error).toMatch(/one check a minute on web-1: again in \d+ s/);
    expect(w.runs).toHaveLength(5);
    // another host has its own minute
    expect((await w.call('POST', '/api/fleet/servers/db-1/check', { cookie: w.cookie })).status).toBe(200);
    w.tick(61_000);
    expect((await w.call('POST', '/api/fleet/servers/web-1/check', { cookie: w.cookie })).status).toBe(200);
  });

  it('a token may read whether a check can run, never run one (403); no access and no rules: 409 with the reason, nothing run', async () => {
    const w = await served();
    expect((await w.call('GET', '/api/fleet/servers/web-1/check', { token: w.token })).json).toMatchObject({ can: true, person: false });
    expect((await w.call('POST', '/api/fleet/servers/web-1/check', { token: w.token })).status).toBe(403);
    const no = await w.call('POST', '/api/fleet/servers/mail-9/check', { cookie: w.cookie });
    expect(no.status).toBe(409);
    expect(no.json!.error).toMatch(/^no SSH access to this server/);
    expect(w.runs).toHaveLength(0);
    expect(w.store.auditOf(['ssh.ran', 'server.check'])).toEqual([]);
    const bare = await served([]);
    expect((await bare.call('GET', '/api/fleet/servers/web-1/check', { cookie: bare.cookie })).json).toMatchObject({ can: false, reason: 'no-rules' });
    expect((await bare.call('POST', '/api/fleet/servers/web-1/check', { cookie: bare.cookie })).status).toBe(409);
    expect(bare.runs).toHaveLength(0);
  });

  it('a denied rule: the check runs what is left and never the denied command', async () => {
    const w = await served([...STARTER_PERMISSIONS, { id: 'no-docker', effect: 'deny', command: 'docker ...' }]);
    const r = await w.call('POST', '/api/fleet/servers/web-1/check', { cookie: w.cookie });
    expect(r.status).toBe(200);
    expect(w.runs.map((x) => x.argv.join(' '))).toEqual(['uptime', 'free -m', 'df -hT', 'df -i']);
    expect(r.json!.check.notes).toEqual([expect.stringMatching(/^docker system df: not run, never: permission rule no-docker/)]);
  });
});
