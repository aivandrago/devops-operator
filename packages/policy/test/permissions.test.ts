/**
 * Permission rules for server commands (SPEC §5.10.17) and the production rule under the two-person setting (§5.17):
 * code, not a model, decides. Sample hosts only.
 */
import { describe, expect, it } from 'vitest';
import type { Agent, PermissionRule, Policy, SshSpec, ToolServer } from '@devops-operator/resources';
import { decide, permissionCovers, permissionExpired, permissionFor, permissionMatch, permissionProblems, sshMatch, sshReadOnly, STARTER_PERMISSIONS } from '../src/index.js';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const ssh: SshSpec = {
  hosts: [
    { name: 'web-1', address: 'web-1.example.com', user: 'dop', environment: 'sandbox', hostKeys: [KEY] },
    { name: 'db-1', address: '192.0.2.20', user: 'dop', environment: 'sandbox', production: true, hostKeys: [KEY] },
  ],
};
const servers: Record<string, ToolServer['spec']> = { servers: { type: 'ssh', credential: 'k', tools: [{ name: 'run', tier: 'W1' }], ssh } as ToolServer['spec'] };
const agent = { role: 'chat', model: 'm', instructions: 'x', tools: [{ server: 'servers', allow: ['run'] }] } as unknown as Agent['spec'];
const policy = (permissions?: PermissionRule[]): Policy['spec'] => ({ autonomy: 'assisted', environments: { sandbox: { W0: 'approve', W1: 'approve' } }, approvers: { W1: ['platform-lead'] }, ...(permissions ? { permissions } : {}) });
const run = (host: string, argv: string[], o: { twoPerson?: boolean; rules?: PermissionRule[]; granted?: (r: string) => boolean } = {}) =>
  decide({ policy: policy(o.rules), agent, servers, call: { server: 'servers', kind: 'ssh', host, argv }, ...(o.twoPerson !== undefined ? { twoPerson: o.twoPerson } : {}), ...(o.granted ? { granted: o.granted } : {}) });
const host = ssh.hosts[1]!;
const OPS1 = ['du', '-xh', '--max-depth=1', '/var', '/home', '/opt'];

describe('production and the two-person rule', () => {
  it.each([
    // [two-person rule, host, fourEyes, confirm]
    [true, 'db-1', true, undefined],
    [false, 'db-1', false, 'db-1'],
    [true, 'web-1', false, undefined],
    [false, 'web-1', false, undefined],
  ] as const)('two-person %s on %s: four eyes %s, confirm %s', (tp, h, four, confirm) => {
    const d = run(h, OPS1, { twoPerson: tp });
    expect(d).toMatchObject({ verdict: 'ask', tier: 'W1', fourEyes: four });
    expect(d.confirm).toBe(confirm);
    if (h === 'db-1') expect(d.reason).toContain(tp ? 'a second person approves (two-person rule on)' : 'one person approves and types db-1 to confirm (two-person rule off)');
  });

  it('unset is on (the product default)', () => {
    expect(run('db-1', OPS1)).toMatchObject({ fourEyes: true });
    expect(run('db-1', OPS1).confirm).toBeUndefined();
  });

  it('a read-only command runs on production whatever the rule', () => {
    expect(run('db-1', ['df', '-h'], { twoPerson: true })).toMatchObject({ verdict: 'allow', tier: 'R' });
    expect(run('db-1', ['df', '-h'], { twoPerson: false })).toMatchObject({ verdict: 'allow', tier: 'R' });
  });
});

describe('rule patterns', () => {
  const r = (command: string, more: Partial<PermissionRule> = {}): PermissionRule => ({ id: 'x', effect: 'allow', command, ...more });

  it('exact, prefix ("cmd args *") and pattern', () => {
    expect(permissionMatch(r('du -xh *'))).toBe('prefix');
    expect(permissionMatch(r('df -h'))).toBe('pattern');
    expect(permissionMatch(r('du <mount> *'))).toBe('pattern');
    expect(permissionCovers(r('du -xh --max-depth=1 /var /home /opt', { match: 'exact' }), OPS1)).toBe(true);
    expect(permissionCovers(r('du -xh --max-depth=1 /var', { match: 'exact' }), OPS1)).toBe(false);
    expect(permissionCovers(r('du -xh *'), OPS1)).toBe(true);
    expect(permissionCovers(r('du -xh *'), ['du', '-sh', '/var'])).toBe(false);
    expect(permissionCovers(r('df -h'), ['df', '-h'])).toBe(true);
    expect(permissionCovers(r('df -h'), ['df', '-h', '/'])).toBe(false);
    expect(permissionCovers(r('journalctl --disk-usage'), ['journalctl', '--disk-usage'])).toBe(true);
    expect(permissionCovers(r('docker system df'), ['docker', 'system', 'df'])).toBe(true);
    expect(permissionCovers(r('systemctl status <unit> *'), ['systemctl', 'status', 'nginx', '--no-pager'])).toBe(true);
    expect(permissionCovers(r('systemctl status <unit> *'), ['systemctl', 'status', '-l'])).toBe(false);
  });

  it('an option with a placeholder value matches its value: --max-depth=<n>', () => {
    expect(sshMatch('du -h --max-depth=<n> <mount>', ['du', '-h', '--max-depth=2', '/var'])).toBe(true);
    expect(sshMatch('du -h --max-depth=<n> <mount>', ['du', '-h', '--max-depth=x', '/var'])).toBe(false);
    expect(sshMatch('du -h --max-depth=<n> <mount>', ['du', '-h', '--max-depth=1', '/var/../etc'])).toBe(false);
  });

  it('shell syntax, sudo and unknown placeholders are refused in a rule', () => {
    for (const c of ['du -xh * ; rm -rf /', 'df -h | tee x', 'ls > /tmp/x', 'ls && reboot', 'echo $(id)', 'echo `id`', 'ls & x', 'cat ${HOME}'])
      expect(permissionProblems(r(c)).length, c).toBeGreaterThan(0);
    for (const c of ['ls;reboot', 'df|x', 'ls>x', 'a&&b', '$(x)']) expect(permissionProblems(r(c, { match: 'exact' })).length, c).toBeGreaterThan(0);
    expect(permissionProblems(r('sudo du -sh *'))).toEqual([expect.stringContaining('never covers sudo')]);
    expect(permissionProblems(r('du <dir> *'))).toEqual([expect.stringContaining('<dir> is not a placeholder')]);
    expect(permissionProblems(r('* --help'))).toEqual([expect.stringContaining('starts with the program')]);
    expect(permissionProblems(r('du -xh *', { match: 'exact' }))).toEqual([expect.stringContaining('no wildcards')]);
    expect(permissionProblems({ id: 'x', effect: 'deny', command: 'dd ...', run: 'auto' })).toEqual([expect.stringContaining('allow rules only')]);
    expect(permissionProblems(r('du -xh *'))).toEqual([]);
  });

  it('a command with shell syntax never reaches the rules: it is refused first', () => {
    const rules = [r('ls *', { run: 'auto' })];
    expect(run('web-1', ['ls', '/tmp;reboot'], { rules })).toMatchObject({ verdict: 'deny', tier: 'X' });
    expect(run('web-1', ['ls', '$(id)'], { rules })).toMatchObject({ verdict: 'deny', tier: 'X' });
    expect(run('web-1', ['ls', '>/etc/x'], { rules })).toMatchObject({ verdict: 'deny', tier: 'X' });
  });

  it('scope: hosts, environment, account', () => {
    expect(permissionFor([r('du -xh *', { hosts: ['web-1'], run: 'auto' })], ssh, host, OPS1)).toBeUndefined();
    expect(permissionFor([r('du -xh *', { hosts: ['db-1'], run: 'auto' })], ssh, host, OPS1)).toMatchObject({ effect: 'auto' });
    expect(permissionFor([r('du -xh *', { env: 'sandbox', run: 'auto' })], ssh, host, OPS1)).toMatchObject({ effect: 'auto' });
    expect(permissionFor([r('du -xh *', { env: 'prod', run: 'auto' })], ssh, host, OPS1)).toBeUndefined();
    expect(permissionFor([r('du -xh *', { user: 'root', run: 'auto' })], ssh, host, OPS1)).toBeUndefined();
  });

  it('deny, then ask, then allow', () => {
    const rules: PermissionRule[] = [r('du -xh *', { id: 'a', run: 'auto' }), { id: 'q', effect: 'ask', command: 'du -xh *' }, { id: 'n', effect: 'deny', command: 'du ...' }];
    expect(permissionFor(rules, ssh, host, OPS1)).toMatchObject({ effect: 'deny', rule: { id: 'n' } });
    expect(permissionFor(rules.slice(0, 2), ssh, host, OPS1)).toMatchObject({ effect: 'ask', rule: { id: 'q' } });
    expect(permissionFor(rules.slice(0, 1), ssh, host, OPS1)).toMatchObject({ effect: 'auto', rule: { id: 'a' } });
    // and in the decision: deny is X, ask asks even for an R command
    expect(run('web-1', OPS1, { rules })).toMatchObject({ verdict: 'deny', tier: 'X', permission: { id: 'n' } });
    expect(run('web-1', ['df', '-h'], { rules: [{ id: 'q', effect: 'ask', command: 'df -h' }] })).toMatchObject({ verdict: 'ask', permission: { id: 'q', effect: 'ask' } });
  });

  it('auto runs only what reads; a write gets "once" unless writes: true, and never by itself on production', () => {
    expect(sshReadOnly(ssh, OPS1)).toMatchObject({ readOnly: true });
    expect(sshReadOnly(ssh, ['systemctl', 'restart', 'nginx'])).toMatchObject({ readOnly: false });
    expect(sshReadOnly(ssh, ['cat', '/root/.ssh/id_ed25519'])).toMatchObject({ readOnly: false, why: expect.stringContaining('secret') });
    expect(sshReadOnly(ssh, ['kubectl', 'get', 'secret', 'x'])).toMatchObject({ readOnly: false });
    expect(sshReadOnly(ssh, ['hostname', 'evil'])).toMatchObject({ readOnly: false });
    // the OPS-1 command, allowed always: runs at once on production too
    expect(run('db-1', OPS1, { rules: [r('du -xh *', { run: 'auto' })] })).toMatchObject({ verdict: 'allow', tier: 'R', permission: { id: 'x', effect: 'auto' } });
    const restart = r('systemctl restart *', { run: 'auto' });
    expect(permissionFor([restart], ssh, host, ['systemctl', 'restart', 'nginx'])).toMatchObject({ effect: 'once' });
    expect(run('web-1', ['systemctl', 'restart', 'nginx'], { rules: [restart] })).toMatchObject({ verdict: 'ask', permission: { effect: 'once' } });
    // once granted in this task: runs without asking
    expect(run('web-1', ['systemctl', 'restart', 'nginx'], { rules: [restart], granted: (id) => id === 'x' })).toMatchObject({ verdict: 'allow', tier: 'W1' });
    // writes: true runs at once, but not on production
    const w = r('systemctl restart *', { run: 'auto', writes: true });
    expect(run('web-1', ['systemctl', 'restart', 'nginx'], { rules: [w] })).toMatchObject({ verdict: 'allow', permission: { effect: 'auto' } });
    expect(run('db-1', ['systemctl', 'restart', 'nginx'], { rules: [w], twoPerson: false })).toMatchObject({ verdict: 'ask', confirm: 'db-1' });
  });

  it('a rule never lifts the built-in never rules', () => {
    expect(run('web-1', ['rm', '-rf', '/'], { rules: [r('rm *', { run: 'auto', writes: true })] })).toMatchObject({ verdict: 'deny', tier: 'X', reason: expect.stringContaining('never') });
  });
});

describe('the starter set', () => {
  const rules = [...STARTER_PERMISSIONS];
  it('every rule is sound', () => {
    for (const r of rules) expect(permissionProblems(r), r.id).toEqual([]);
  });
  it.each([
    [OPS1, 'du-depth'], [['df', '-h'], 'df'], [['df', '-h', '/var'], 'df'], [['free', '-m'], 'free'], [['uptime'], 'uptime'], [['ls', '-la', '/var/lib'], 'ls-la'],
    [['journalctl', '--disk-usage'], 'journal-disk'], [['docker', 'system', 'df'], 'docker-df'], [['crictl', 'images'], 'crictl-images'],
    [['systemctl', 'status', 'nginx', '--no-pager'], 'systemctl-status'], [['kubectl', 'get', 'pods', '-A'], 'kubectl-get'], [['kubectl', 'describe', 'node', 'n1'], 'kubectl-describe'],
    [['du', '-xsh', '/var/lib/docker'], 'du-sh'],
  ])('runs at once: %j', (argv, id) => {
    expect(run('db-1', argv, { rules })).toMatchObject({ verdict: 'allow', tier: 'R', permission: { id, effect: 'auto' } });
  });
  it.each([
    [['du', '-h', '/']], [['du', '-xh', '/']], [['ls', '-laR', '/']], [['ls', '-la', '/', '/etc', '/var']], [['kubectl', 'get', 'pods', '-o', 'yaml']], [['systemctl', 'restart', 'nginx']],
  ])('is not run at once: %j', (argv) => {
    expect(run('db-1', argv, { rules }).verdict).not.toBe('allow');
  });
  it('kubectl get of a secret is not read-only: a person approves it', () => {
    expect(run('web-1', ['kubectl', 'get', 'secret', 'db'], { rules })).toMatchObject({ verdict: 'ask', permission: { id: 'kubectl-get', effect: 'once' } });
  });
  it.each([[['rm', '-rf', '/tmp/x']], [['dd', 'if=/dev/zero', 'of=/tmp/x']], [['docker', 'system', 'prune', '-a']], [['kubectl', 'delete', 'pod', 'x']], [['truncate', '-s', '0', '/var/log/x']], [['mkfs.ext4', '/dev/sdb']]])('never: %j', (argv) => {
    expect(run('web-1', argv, { rules })).toMatchObject({ verdict: 'deny', tier: 'X' });
  });
});

describe('a rule that expires', () => {
  const rule = (expires?: string): PermissionRule => ({ id: 'du', effect: 'allow', run: 'auto', command: 'du -xh *', ...(expires ? { expires } : {}) });
  it('is in force until its time, then not; a time that does not parse is a problem', () => {
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    expect(run('db-1', OPS1, { rules: [rule(later)] })).toMatchObject({ verdict: 'allow', permission: { id: 'du' } });
    expect(run('db-1', OPS1, { rules: [rule(past)] }).permission).toBeUndefined();
    expect(permissionExpired(rule(past))).toBe(true);
    expect(permissionExpired(rule())).toBe(false);
    expect(permissionProblems(rule('soon'))).toEqual([expect.stringContaining('is not a time')]);
  });
});
