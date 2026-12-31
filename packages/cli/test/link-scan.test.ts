/**
 * `dop link`'s scan (link-scan.ts) on FAKE home folders (discover's fixture and small ones written here): the names
 * of what this laptop is signed in to, and never a value. Also the selection (pickItems) and running one job here
 * (runJob): checked again, the selection pinned, only the person's config variables, redacted and capped.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseGhHosts, parseGlabHosts, parseKubeconfig, parseSshConfig, scanLaptop } from '../src/link-scan.js';
import { pickItems, runJob, type LinkExec } from '../src/link.js';
import { HOME, SECRET_VALUES, fakeHome } from '../../core/test/discover-fixture.js';

describe('dop link: the scan', () => {
  it('names and kinds of the fixture home, never one of its secrets', () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-link-home-'));
    fakeHome(root);
    const s = scanLaptop({ home: join(root, HOME), env: {} });
    expect(s.items.map((x) => x.id)).toEqual([
      'kubectl:staging', 'kubectl:prod-admin',
      'aws:default', 'aws:prod-admin', 'aws:prod-read', 'aws:ops',
      'gcloud:admin', 'gcloud:work',
      'gh:github.com', 'gh:github.acme.example',
      'glab:gitlab.com',
      'ssh:bastion', 'ssh:db-1',
    ]);
    const by = Object.fromEntries(s.items.map((x) => [x.id, x]));
    expect(by['kubectl:staging']!.detail).toBe('cluster staging, user anna-oidc, namespace shop, current');
    expect(by['kubectl:prod-admin']!.detail).toBe('cluster prod, user cluster-admin');
    expect(by['aws:prod-admin']!.detail).toBe('eu-central-1, SSO');
    expect(by['aws:ops']!.detail).toBe('eu-west-1, assumes a role');
    expect(by['gcloud:work']!.detail).toBe('anna@acme.example, project acme-data');
    expect(by['gh:github.com']!.detail).toBe('as anna-dev');
    expect(by['glab:gitlab.com']!.detail).toBe('as anna');
    expect(by['ssh:bastion']!.detail).toBe('anna@bastion.acme.example, key id_ed25519');
    expect(by['kubectl:staging']!.from).toBe('~/.kube/config');
    // listed, not offered: the key file and Docker's registries
    expect(s.listed.map((x) => `${x.kind} ${x.name}`)).toEqual(['docker registry ghcr.io', 'docker registry registry.acme.example']);
    expect(s.problems).toEqual([]);
    const wire = JSON.stringify(s);
    for (const v of SECRET_VALUES) expect(wire.includes(v), `a secret in the scan (${v.slice(0, 8)}…)`).toBe(false);
    expect(wire).not.toMatch(/oauth_token|aws_secret_access_key|BEGIN OPENSSH/);
  });

  it('an empty home finds nothing; $KUBECONFIG and AWS_CONFIG_FILE are followed', () => {
    const home = mkdtempSync(join(tmpdir(), 'dop-link-empty-'));
    expect(scanLaptop({ home, env: {} })).toEqual({ items: [], listed: [], problems: [] });
    const k1 = join(home, 'a.yaml'), k2 = join(home, 'b.json');
    writeFileSync(k1, 'contexts:\n- context:\n    cluster: c1\n    user: u1\n  name: one\n- name: two\n  context:\n    cluster: c2\n    user: u2\ncurrent-context: two\nusers:\n- name: u1\n  user:\n    token: sha256~FAKEFAKEFAKEFAKE\n');
    writeFileSync(k2, JSON.stringify({ contexts: [{ name: 'three', context: { cluster: 'c3', user: 'u3' } }], users: [{ name: 'u3', user: { 'client-key-data': 'RkFLRUtFWQ==' } }] }));
    writeFileSync(join(home, 'aws.ini'), '[profile x]\nregion = us-east-1\naws_secret_access_key = FAKEFAKEFAKE\n');
    const s = scanLaptop({ home, env: { KUBECONFIG: `${k1}:${k2}`, AWS_CONFIG_FILE: join(home, 'aws.ini') } });
    expect(s.items.map((x) => [x.id, x.detail])).toEqual([['kubectl:one', 'cluster c1, user u1'], ['kubectl:two', 'cluster c2, user u2, current'], ['kubectl:three', 'cluster c3, user u3'], ['aws:x', 'us-east-1']]);
    expect(JSON.stringify(s)).not.toMatch(/FAKEFAKE|RkFLRUtFWQ/);
  });

  it('the small readers', () => {
    expect(parseKubeconfig('{"contexts":[{"name":"a"}],"current-context":"a"}')).toEqual({ contexts: [{ name: 'a' }], current: 'a' });
    expect(parseSshConfig('Host web web-2 *.prod\n  HostName 10.0.0.1\n  User ops\nMatch host x\n  User nobody\nHost !bad\n')).toEqual([{ host: 'web', hostName: '10.0.0.1', user: 'ops' }, { host: 'web-2', hostName: '10.0.0.1', user: 'ops' }]);
    expect(parseGhHosts('github.com:\n    oauth_token: gho_FAKE\n    user: me\n')).toEqual([{ host: 'github.com', user: 'me' }]);
    expect(parseGlabHosts('git_protocol: ssh\nhosts:\n    gitlab.example:\n        token: glpat-FAKE\n        user: bob\n')).toEqual([{ host: 'gitlab.example', user: 'bob' }]);
  });

  it('a file that cannot be read is named, not fatal', () => {
    const home = mkdtempSync(join(tmpdir(), 'dop-link-bad-'));
    mkdirSync(join(home, '.kube', 'config'), { recursive: true }); // a folder where the file should be
    expect(scanLaptop({ home, env: {} }).items).toEqual([]);
  });
});

describe('dop link: the selection', () => {
  const s = scanLaptop({ home: (() => { const r = mkdtempSync(join(tmpdir(), 'dop-link-pick-')); fakeHome(r); return join(r, HOME); })(), env: {} });
  it('numbers, ranges, ids, <tool>:*, all, none; nothing unknown', () => {
    expect(pickItems('', s.items).picked).toEqual([]);
    expect(pickItems('none', s.items).picked).toEqual([]);
    expect(pickItems('1,3-4', s.items).picked.map((x) => x.id)).toEqual(['kubectl:staging', 'aws:default', 'aws:prod-admin']);
    expect(pickItems('kubectl:prod-admin aws:ops', s.items).picked.map((x) => x.id)).toEqual(['kubectl:prod-admin', 'aws:ops']);
    expect(pickItems('kubectl:*', s.items).picked.map((x) => x.id)).toEqual(['kubectl:staging', 'kubectl:prod-admin']);
    expect(pickItems('all', s.items).picked).toHaveLength(s.items.length);
    expect(pickItems('99', s.items).error).toMatch(/from 1 to/);
    expect(pickItems('kubectl:nope', s.items).error).toMatch(/not found on this laptop/);
  });
});

describe('dop link: one command here', () => {
  const offered = new Set(['kubectl:staging', 'aws:ops']);
  const job = (credential: string, argv: string[], tier = 'R') => ({ id: 'l_x:1', credential, argv, timeoutMs: 5000, tier });
  it('runs the CLI with the selection pinned, an empty folder and only the config variables; the result redacted', async () => {
    const seen: { argv: string[]; env: Record<string, string>; cwd: string }[] = [];
    const exec: LinkExec = async (argv, o) => { seen.push({ argv, env: o.env, cwd: o.cwd }); return { code: 0, stdout: `Client Version: v1.31.0\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz012345\n${'y'.repeat(70_000)}`, stderr: '', timedOut: false }; };
    const env = { PATH: '/usr/bin', HOME: '/home/anna', KUBECONFIG: '/home/anna/.kube/config', AWS_SECRET_ACCESS_KEY: 'FAKE', GH_TOKEN: 'ghp\x5fFAKE', DOP_TOKEN: 'x' };
    const r = await runJob(job('kubectl:staging', ['kubectl', 'version', '--client']), offered, { exec, env });
    expect(seen[0]!.argv).toEqual(['kubectl', '--context=staging', 'version', '--client']);
    expect(seen[0]!.env).toEqual({ PATH: '/usr/bin', HOME: '/home/anna', KUBECONFIG: '/home/anna/.kube/config', NO_COLOR: '1', TERM: 'dumb' });
    expect(seen[0]!.cwd).toMatch(/dop-link-/);
    expect(r).toMatchObject({ id: 'l_x:1', code: 0, truncated: true });
    expect(r.stdout).toContain('Client Version: v1.31.0');
    expect(r.stdout).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    expect(Buffer.byteLength(r.stdout)).toBeLessThan(64 * 1024 + 100);
    const a = await runJob(job('aws:ops', ['aws', 'sts', 'get-caller-identity']), offered, { exec, env });
    expect(a.code).toBe(0);
    expect(seen[1]!.env).toMatchObject({ AWS_PROFILE: 'ops' });
    expect(seen[1]!.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
  it('refuses here what was not offered or may not run, and runs nothing', async () => {
    let ran = 0;
    const exec: LinkExec = async () => { ran++; return { code: 0, stdout: '', stderr: '', timedOut: false }; };
    expect((await runJob(job('kubectl:prod-admin', ['kubectl', 'get', 'pods']), offered, { exec, env: {} })).refused).toMatch(/not offered by this laptop/);
    expect((await runJob(job('kubectl:staging', ['bash', '-c', 'id']), offered, { exec, env: {} })).refused).toMatch(/only kubectl or helm/);
    expect((await runJob(job('kubectl:staging', ['kubectl', 'apply', '-f', '/etc/passwd']), offered, { exec, env: {} })).refused).toMatch(/files of the laptop/);
    expect(ran).toBe(0);
  });

  it('a W1 command runs only after a yes in the terminal; no, no answer or no terminal refuse it and run nothing', async () => {
    const ran: string[][] = [];
    const exec: LinkExec = async (argv) => { ran.push(argv); return { code: 0, stdout: 'deployment.apps/web restarted', stderr: '', timedOut: false }; };
    const w1 = job('kubectl:staging', ['kubectl', 'rollout', 'restart', 'deploy/web'], 'W1');
    const asked: string[] = [];
    const yes = await runJob(w1, offered, { exec, env: {}, approve: async (j) => { asked.push(`${j.tier} ${j.argv.join(' ')}`); return 'yes'; } });
    expect(yes).toMatchObject({ code: 0, approval: { answer: 'yes' } });
    expect(asked).toEqual(['W1 kubectl rollout restart deploy/web']);
    expect(ran).toEqual([['kubectl', '--context=staging', 'rollout', 'restart', 'deploy/web']]);
    for (const [answer, why] of [['no', /said no/], ['timeout', /no answer in the terminal in 120 s/]] as const) {
      const r = await runJob(w1, offered, { exec, env: {}, approve: async () => answer });
      expect(r).toMatchObject({ code: null, approval: { answer } });
      expect(r.refused).toMatch(why);
    }
    expect((await runJob(w1, offered, { exec, env: {} })).refused).toMatch(/waits for a yes in the terminal of dop link, and this one has no terminal/);
    // a command with no tier asks too; R and W0 do not
    expect((await runJob({ ...w1, tier: undefined } as never, offered, { exec, env: {} })).refused).toMatch(/no terminal/);
    expect((await runJob(job('kubectl:staging', ['kubectl', 'get', 'pods'], 'W0'), offered, { exec, env: {} })).code).toBe(0);
    // refused by the rules first: nobody is asked
    asked.length = 0;
    expect((await runJob(job('kubectl:staging', ['kubectl', 'config', 'view'], 'W1'), offered, { exec, env: {}, approve: async () => { asked.push('x'); return 'yes'; } })).refused).toMatch(/does not run through a link/);
    expect(asked).toEqual([]);
    expect(ran).toHaveLength(2);
  });
  it('an alias: dop asks for kubectl:prod, this laptop pins its own context my-prod', async () => {
    const ran: string[][] = [];
    const exec: LinkExec = async (argv) => { ran.push(argv); return { code: 0, stdout: '', stderr: '', timedOut: false }; };
    const r = await runJob(job('kubectl:prod', ['kubectl', 'get', 'ns']), new Map([['kubectl:prod', 'kubectl:my-prod']]), { exec, env: {} });
    expect(r.code).toBe(0);
    expect(ran).toEqual([['kubectl', '--context=my-prod', 'get', 'ns']]);
    expect((await runJob(job('kubectl:my-prod', ['kubectl', 'get', 'ns']), new Map([['kubectl:prod', 'kubectl:my-prod']]), { exec, env: {} })).refused).toMatch(/not offered/);
  });
  it('ssh_run: the person\'s own Host must point to dop\'s pinned host; ssh -F with only the pinned keys and their key', async () => {
    const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
    const seen: { argv: string[]; cfg?: string; kh?: string }[] = [];
    let points = 'web-1.example.com';
    const exec: LinkExec = async (argv) => {
      if (argv[1] === '-G') { seen.push({ argv }); return { code: 0, stdout: `user anna\nhostname ${points}\nport 22\nidentityfile ~/.ssh/id_ed25519\nidentityagent SSH_AUTH_SOCK\n`, stderr: '', timedOut: false }; }
      const cfg = readFileSync(argv[2]!, 'utf8');
      seen.push({ argv, cfg, kh: readFileSync(/UserKnownHostsFile (\S+)/.exec(cfg)![1]!, 'utf8') });
      return { code: 0, stdout: ' 10:00:01 up 3 days,  load average: 0.10, 0.20, 0.30\n', stderr: '', timedOut: false };
    };
    const sjob = { id: 'l_x:2', credential: 'ssh:web-1', argv: ['df', '-h', '/var/log'], timeoutMs: 5000, tier: 'R', ssh: { host: { name: 'web-1', address: 'web-1.example.com', hostKeys: [KEY] } } };
    const r = await runJob(sjob, new Map([['ssh:web-1', 'ssh:web-one']]), { exec, env: { HOME: '/home/anna', SSH_AUTH_SOCK: '/tmp/agent.sock' } });
    expect(r).toMatchObject({ code: 0 });
    expect(seen[0]!.argv).toEqual(['ssh', '-G', 'web-one']);
    expect(seen[1]!.argv.slice(3)).toEqual(['-T', 'dop-web-1', '--', 'df -h /var/log']);
    expect(seen[1]!.cfg).toContain('Host dop-web-1\n  HostName web-1.example.com\n  User anna\n  Port 22\n  HostKeyAlias dop-web-1\n  IdentityFile ~/.ssh/id_ed25519');
    expect(seen[1]!.cfg).toContain('StrictHostKeyChecking yes');
    expect(seen[1]!.cfg).toContain('GlobalKnownHostsFile /dev/null');
    expect(seen[1]!.cfg).toContain('ForwardAgent no');
    expect(seen[1]!.cfg).not.toContain('IdentityAgent');
    expect(seen[1]!.kh).toBe(`dop-web-1 ${KEY}\n`);
    // the person's Host points elsewhere: the key does not go to dop's address
    points = 'evil.example.net';
    expect((await runJob(sjob, new Map([['ssh:web-1', 'ssh:web-one']]), { exec, env: {} })).refused).toMatch(/points to evil.example.net:22, dop's web-1 is web-1.example.com:22/);
    // no pinned key, another host than the credential, a jump host not offered
    expect((await runJob({ ...sjob, ssh: { host: { ...sjob.ssh.host, hostKeys: [] } } }, new Map([['ssh:web-1', 'ssh:web-1']]), { exec, env: {} })).refused).toMatch(/pinned host keys/);
    expect((await runJob({ ...sjob, credential: 'ssh:db-1' }, new Map([['ssh:db-1', 'ssh:db-1']]), { exec, env: {} })).refused).toMatch(/the host is web-1, the credential is for db-1/);
    expect((await runJob({ ...sjob, ssh: { ...sjob.ssh, jump: { name: 'bastion', address: 'bastion.example.com', hostKeys: [KEY] } } }, new Map([['ssh:web-1', 'ssh:web-1']]), { exec, env: {} })).refused).toMatch(/offer ssh:bastion too/);
    expect(seen).toHaveLength(3);
  });
});
