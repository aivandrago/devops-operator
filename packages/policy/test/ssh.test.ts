import { describe, expect, it } from 'vitest';
import type { Agent, Policy, SshSpec, ToolServer } from '@devops-operator/resources';
import { classifySsh, decide, shellQuote, sshHostKey, sshMatch, type Call } from '../src/index.js';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const ssh: SshSpec = {
  hosts: [
    { name: 'web-1', address: 'web-1.example.com', user: 'dop', environment: 'staging', hostKeys: [KEY] },
    { name: 'db-1', address: '192.0.2.20', user: 'dop', production: true, hostKeys: [KEY] },
    { name: 'new-1', address: '192.0.2.30', user: 'dop' },
  ],
  rules: { R: ['myapp health'], W0: ['myapp reload'], never: ['myapp wipe'] },
};
const R = (argv: string[], spec: SshSpec = ssh) => classifySsh(spec, argv);

describe('ssh: argv classification', () => {
  it.each([
    [['uptime']], [['df', '-h']], [['free', '-m']], [['uname', '-a']], [['systemctl', 'status', 'nginx', '--no-pager']],
    [['journalctl', '-u', 'nginx', '--since', '1 hour ago', '-n', '200', '--no-pager']], [['ps', 'aux']], [['ss', '-tlnp']], [['ip', 'addr']],
    [['cat', '/var/log/syslog']], [['tail', '-n', '100', '/var/log/nginx/error.log']], [['ls', '-la', '/etc/nginx']], [['docker', 'ps', '-a']],
    [['docker', 'logs', '--tail', '50', 'web']], [['kubectl', 'get', 'pods', '-A']], [['du', '-sh', '/var/lib/docker']], [['myapp', 'health']],
    [['curl', '-fsS', 'http://localhost:8080/health']], [['df', '-h', '/']], [['df', '-hT', '/', '/home']], [['findmnt', '/srv']],
  ])('R: %j', (argv) => expect(R(argv)).toMatchObject({ ok: true, tier: 'R' }));

  it('security review 0.1 (H4, M9): folded slashes, /proc views, root reads and secret-revealing reads are not R', () => {
    const sudo: SshSpec = { ...ssh, sudo: ['cat <path>', 'journalctl ...'] };
    expect(R(['cat', '/etc//shadow'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/etc/ssh//ssh_host_ed25519_key'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/proc/1/root/etc/hostname'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/proc/self/cwd/app.conf'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/etc/rancher/k3s/k3s.yaml'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/etc/mysql/debian.cnf'])).toMatchObject({ tier: 'W1' });
    expect(R(['sudo', '-n', 'cat', '/var/log/syslog'], sudo)).toMatchObject({ tier: 'W1', reason: expect.stringContaining('as root') });
    expect(R(['sudo', '-n', 'journalctl', '-u', 'nginx', '-n', '50'], sudo)).toMatchObject({ tier: 'R' });
    for (const a of [['docker', 'inspect', 'web'], ['systemctl', 'show', 'nginx'], ['systemctl', 'cat', 'nginx'], ['nginx', '-T'],
      ['kubectl', 'get', 'Secret', 'x'], ['kubectl', 'get', 'pod', 'x', '--output=yaml']]) expect(R(a), a.join(' ')).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/var/log/syslog'])).toMatchObject({ tier: 'R' });
  });

  it('changes are W0 or W1; anything no rule matches is W1', () => {
    expect(R(['systemctl', 'reload', 'nginx'])).toMatchObject({ tier: 'W0' });
    expect(R(['myapp', 'reload'])).toMatchObject({ tier: 'W0' });
    expect(R(['systemctl', 'restart', 'nginx'])).toMatchObject({ tier: 'W1', rule: 'systemctl (restart|start|stop|enable|disable|try-restart|reload-or-restart) ...' });
    expect(R(['apt-get', 'install', '-y', 'htop'])).toMatchObject({ tier: 'W1' });
    expect(R(['sed', '-i', 's/a/b/', '/etc/app.conf'])).toMatchObject({ tier: 'W1', reason: expect.stringContaining('no rule matches') });
    expect(R(['tee', '/etc/app.conf'])).toMatchObject({ tier: 'W1' });
  });

  it('a W1 rule wins over an R rule that also matches (find -delete, journalctl --vacuum, kubectl secrets, ss -K)', () => {
    expect(R(['find', '/var/log', '-name', '*.gz'])).toMatchObject({ tier: 'R' });
    expect(R(['find', '/var/log', '-name', '*.gz', '-delete'])).toMatchObject({ tier: 'W1' });
    expect(R(['find', '/tmp', '-exec', 'rm', '{}', '+'])).toMatchObject({ ok: false }); // { } is shell syntax
    expect(R(['journalctl', '-u', 'x', '--vacuum-size=100M'])).toMatchObject({ tier: 'W1' });
    expect(R(['kubectl', 'get', 'secrets', '-n', 'shop'])).toMatchObject({ tier: 'W1' });
    expect(R(['ss', '-tK', 'dst', '192.0.2.1'])).toMatchObject({ tier: 'W1' });
    expect(R(['ip', 'addr', 'add', '192.0.2.5/24', 'dev', 'eth0'])).toMatchObject({ tier: 'W1' });
  });

  it('paths: only under the allowed folders, no .., and secret files need a person', () => {
    expect(R(['cat', '/root/notes'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/var/log/../../root/x'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/etc/shadow'])).toMatchObject({ tier: 'W1', reason: expect.stringContaining('secret') });
    expect(R(['cat', '/home/anna/.ssh/id_ed25519'])).toMatchObject({ tier: 'W1' });
    expect(R(['tail', '-n', '5', '/srv/app/.env'])).toMatchObject({ tier: 'W1' });
    expect(R(['cat', '/etc/hostname'])).toMatchObject({ tier: 'R' });
    expect(R(['cat', '/etc/ssh/sshd_config'])).toMatchObject({ tier: 'R' });
    expect(R(['cat', '/opt/x'], { ...ssh, paths: ['/var/log'] })).toMatchObject({ tier: 'W1' });
  });

  it.each([
    'ls -la /tmp; rm -rf /', 'cat /etc/hostname && reboot', 'ps aux | grep x', 'echo x > /etc/motd', 'echo `id`', 'echo $(id)', 'echo ${HOME}', 'a\nb', 'cat <(ls)',
  ])('refuses shell syntax in any element: %j', (bad) => {
    expect(R(['sh', '-c', bad])).toMatchObject({ ok: false, tier: 'X' });
    expect(R(bad.split(' '))).toMatchObject({ ok: false });
  });

  it('never: built-in rules, the server\'s own, and options in front do not hide them', () => {
    for (const argv of [['rm', '-rf', '/'], ['rm', '-fr', '/etc'], ['rm', '--recursive', '--force', '/usr/'], ['rm', '--no-preserve-root', '-rf', '/x'], ['mkfs.ext4', '/dev/sdb1'],
      ['dd', 'if=/dev/zero', 'of=/dev/sda', 'bs=1M'], ['shutdown', '-h', 'now'], ['reboot'], ['systemctl', 'reboot'], ['init', '0'], ['iptables', '-F'], ['iptables', '-P', 'INPUT', 'DROP'],
      ['nft', 'flush', 'ruleset'], ['ufw', 'disable'], ['chmod', '-R', '777', '/'], ['kill', '-9', '1'], ['tee', '-a', '/root/.ssh/authorized_keys'], ['sed', '-i', 's/no/yes/', '/etc/ssh/sshd_config'],
      ['passwd', 'root'], ['usermod', '-aG', 'sudo', 'x'], ['systemctl', 'stop', 'sshd'], ['systemctl', '--now', 'disable', 'ssh.service'], ['myapp', '--force', 'wipe']]) {
      expect(R(argv), argv.join(' ')).toMatchObject({ ok: false, tier: 'X' });
    }
    // rm of a named file is an ordinary W1
    expect(R(['rm', '/var/log/app/old.log.1'])).toMatchObject({ ok: true, tier: 'W1' });
    expect(R(['rm', '-rf', '/var/tmp/build-123'])).toMatchObject({ ok: true, tier: 'W1' });
  });

  it('power can be lifted to W1; access rules cannot', () => {
    const lifted = { ...ssh, lift: ['power' as const] };
    expect(R(['reboot'], lifted)).toMatchObject({ ok: true, tier: 'W1' });
    expect(R(['systemctl', 'reboot'], lifted)).toMatchObject({ ok: true, tier: 'W1' });
    expect(R(['passwd', 'root'], lifted)).toMatchObject({ ok: false });
  });

  it('sudo: only "sudo -n" and only where listed; it runs as sudo -n', () => {
    expect(R(['sudo', 'systemctl', 'restart', 'nginx'])).toMatchObject({ ok: true, tier: 'W1', sudo: true, argv: ['sudo', '-n', 'systemctl', 'restart', 'nginx'] });
    expect(R(['sudo', '-n', 'journalctl', '-u', 'nginx', '-n', '50'])).toMatchObject({ ok: true, tier: 'R', argv: ['sudo', '-n', 'journalctl', '-u', 'nginx', '-n', '50'] });
    expect(R(['sudo', 'bash'])).toMatchObject({ ok: false, reason: expect.stringContaining('spec.ssh.sudo') });
    expect(R(['sudo', '-i'])).toMatchObject({ ok: false });
    expect(R(['sudo', '-u', 'postgres', 'psql'])).toMatchObject({ ok: false });
    expect(R(['sudo', 'rm', '-rf', '/'])).toMatchObject({ ok: false, tier: 'X', rule: 'rm-root' });
    expect(R(['sudo', 'systemctl', 'status', 'x'], { ...ssh, sudo: ['journalctl ...'] })).toMatchObject({ ok: false });
  });

  it('defaults: false keeps only the own lists; the run tier caps everything', () => {
    expect(R(['uptime'], { ...ssh, defaults: false })).toMatchObject({ tier: 'W1' });
    expect(R(['myapp', 'health'], { ...ssh, defaults: false })).toMatchObject({ tier: 'R' });
    expect(classifySsh(ssh, ['systemctl', 'restart', 'nginx'], 'R')).toMatchObject({ ok: false, reason: expect.stringContaining('up to R') });
    expect(classifySsh(ssh, ['uptime'], 'R')).toMatchObject({ ok: true, tier: 'R' });
  });

  it('patterns: whole argv, optional tokens, ... anywhere, placeholders', () => {
    expect(sshMatch('uname [-a]', ['uname'])).toBe(true);
    expect(sshMatch('uname [-a]', ['uname', '-a'])).toBe(true);
    expect(sshMatch('uname [-a]', ['uname', '-a', 'x'])).toBe(false);
    expect(sshMatch('systemctl status <unit>', ['systemctl', 'status', '-x'])).toBe(false);
    expect(sshMatch('find ... -delete ...', ['find', '/a', '-mtime', '+7', '-delete'])).toBe(true);
    expect(sshMatch('tail -n <n> <path>', ['tail', '-n', '1e9', '/var/log/x'])).toBe(false);
  });

  it('quotes argv for the remote shell', () => {
    expect(shellQuote(['echo', 'a b', "it's", '$HOME', '-n', 'x=1'])).toBe(`echo 'a b' 'it'\\''s' '$HOME' -n x=1`);
  });
});

it('df takes any mount point but not a relative or dotted path', () => {
  expect(R(['df', '-h', '../x'])).toMatchObject({ tier: 'W1' });
  expect(R(['df', '-h', '/a/../b'])).toMatchObject({ tier: 'W1' });
  expect(R(['df', '-h', '/'])).toMatchObject({ tier: 'R' });
});

describe('ssh: the decision', () => {
  const policy: Policy['spec'] = { autonomy: 'auto', environments: { staging: { W0: 'auto', W1: 'approve' }, prod: { W0: 'approve', W1: 'approve', fourEyes: true } }, approvers: { W1: ['platform-lead'] } };
  const agent: Agent['spec'] = { role: 'chat', model: 'm', instructions: 'x', tools: [{ server: 'servers', allow: ['run'] }] };
  const servers: Record<string, ToolServer['spec']> = { servers: { type: 'ssh', credential: 'ssh-ops', tools: [{ name: 'run', tier: 'W1' }], ssh }, cluster: { type: 'kubernetes', tools: [{ name: 'list', tier: 'R' }] } };
  const d = (host: string, argv: string[], o: { policy?: Policy['spec']; agent?: Agent['spec']; denied?: string[] } = {}) => decide({
    policy: o.policy ?? policy, agent: o.agent ?? agent, servers, call: { server: 'servers', kind: 'ssh', host, argv } as Call,
    isDenied: (keys) => { const k = keys.find((x) => (o.denied ?? []).includes(x)); return k ? { key: k, reason: 'stopped' } : undefined; },
  });

  it('R runs; W0 as the environment says; W1 asks; production raises W0 to W1 and asks for four eyes', () => {
    expect(d('web-1', ['uptime'])).toMatchObject({ verdict: 'allow', tier: 'R', host: 'web-1', user: 'dop' });
    expect(d('web-1', ['systemctl', 'reload', 'nginx'])).toMatchObject({ verdict: 'allow', tier: 'W0' });
    expect(d('web-1', ['systemctl', 'restart', 'nginx'])).toMatchObject({ verdict: 'ask', tier: 'W1', approvers: ['platform-lead'], fourEyes: false });
    expect(d('db-1', ['systemctl', 'reload', 'pg'])).toMatchObject({ verdict: 'ask', tier: 'W1', fourEyes: true, production: true, reason: expect.stringContaining('production') });
    expect(d('db-1', ['uptime'])).toMatchObject({ verdict: 'allow', tier: 'R' });
    expect(d('web-1', ['systemctl', 'restart', 'nginx'], { policy: { ...policy, autonomy: 'dry-run' } })).toMatchObject({ verdict: 'deny', wouldBe: 'ask' });
  });

  it('refuses unknown or unpinned hosts, an agent without the grant, never rules, and a stopped host', () => {
    expect(d('nope', ['uptime'])).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('not a host') });
    expect(d('new-1', ['uptime'])).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('no pinned host key') });
    expect(d('web-1', ['uptime'], { agent: { ...agent, tools: [] } })).toMatchObject({ verdict: 'deny' });
    expect(d('web-1', ['uptime'], { agent: { ...agent, tools: [{ server: 'servers', allow: ['other'] }] } })).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('allow list') });
    expect(d('web-1', ['rm', '-rf', '/'])).toMatchObject({ verdict: 'deny', tier: 'X' });
    const stop = sshHostKey('servers', ssh.hosts[0]!);
    expect(d('web-1', ['uptime'], { denied: [stop] })).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('stopped') });
    // pinning another key makes another deny key: the stop is lifted by the person's new pin
    expect(sshHostKey('servers', { ...ssh.hosts[0]!, hostKeys: [KEY.replace('Jl', 'Jm')] })).not.toBe(stop);
  });

  it('an ssh server takes only ssh calls, and an ssh call only goes to an ssh server', () => {
    expect(decide({ policy, agent, servers, call: { server: 'servers', kind: 'mcp', tool: 'run' } })).toMatchObject({ verdict: 'deny' });
    expect(decide({ policy, agent: { ...agent, tools: [{ server: 'cluster', allow: ['*'] }] }, servers, call: { server: 'cluster', kind: 'ssh', host: 'web-1', argv: ['uptime'] } })).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('not ssh') });
  });
});
