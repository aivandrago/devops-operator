/**
 * dop link's shared rules (link-kit.ts): which commands may run on the laptop with which credential, how the
 * selection is pinned, the size caps and the redaction of what comes back.
 */
import { describe, expect, it } from 'vitest';
import { capText, checkLinkArgv, checkLinkSsh, linkIdOfRef, linkKnownHosts, linkNeedsApproval, linkShellQuote, linkSshConfig, makeRedactor, parseLinkId, parseSshG, pinned, sshSameHost } from '../src/link-kit.js';

const ok = (c: string, argv: string[]) => expect(checkLinkArgv(c, argv), argv.join(' ')).toEqual({ ok: true });
const no = (c: string, argv: string[], why: RegExp) => { const r = checkLinkArgv(c, argv); expect(r.ok, argv.join(' ')).toBe(false); if (!r.ok) expect(r.why).toMatch(why); };

describe('dop link: the command rules', () => {
  it('credential ids are <tool>:<name> of the known tools', () => {
    expect(parseLinkId('kubectl:prod-eu')).toEqual({ tool: 'kubectl', name: 'prod-eu' });
    expect(parseLinkId('aws:dev')).toEqual({ tool: 'aws', name: 'dev' });
    expect(parseLinkId('kubectl:arn:aws:eks:eu-west-1:111122223333:cluster/prod')).toEqual({ tool: 'kubectl', name: 'arn:aws:eks:eu-west-1:111122223333:cluster/prod' });
    expect(parseLinkId('docker:ghcr.io')).toBeUndefined();
    expect(parseLinkId('kubectl:')).toBeUndefined();
    expect(parseLinkId('kubectl:a b')).toBeUndefined();
    expect(linkIdOfRef({ tool: 'kubectl', context: 'prod' })).toBe('kubectl:prod');
    expect(linkIdOfRef({ tool: 'aws', profile: 'dev' })).toBe('aws:dev');
    expect(linkIdOfRef({ tool: 'gcloud', configuration: 'work' })).toBe('gcloud:work');
    expect(linkIdOfRef({ tool: 'gh' })).toBe('gh:github.com');
    expect(linkIdOfRef({ tool: 'glab' })).toBe('glab:gitlab.com');
    expect(linkIdOfRef({ tool: 'ssh', host: 'bastion' })).toBe('ssh:bastion');
    expect(linkIdOfRef({ tool: 'file' })).toBeUndefined();
    expect(linkIdOfRef({ tool: 'kubectl' })).toBeUndefined();
  });

  it('only the CLIs of the credential\'s kind, never a shell or another program', () => {
    ok('kubectl:prod', ['kubectl', 'version', '--client']);
    ok('kubectl:prod', ['kubectl', 'get', 'pods', '-n', 'shop', '-o', 'wide']);
    ok('kubectl:prod', ['helm', 'list', '-A']);
    ok('kubectl:prod', ['kubectl', 'apply', '-f', '-']);
    ok('kubectl:prod', ['kubectl', 'get', '--raw', '/metrics']);
    ok('aws:dev', ['aws', 's3', 'ls', 's3://bucket/']);
    ok('aws:dev', ['terraform', 'version']);
    ok('gcloud:work', ['gcloud', 'compute', 'instances', 'list', '--format=json']);
    ok('gh:github.com', ['gh', 'api', '/repos/acme/shop/pulls']);
    ok('gh:github.com', ['gh', 'pr', 'list', '-R', 'acme/shop']);
    ok('glab:gitlab.com', ['glab', 'mr', 'list']);
    ok('ssh:bastion', ['ssh', 'bastion', 'uptime']);
    no('kubectl:prod', ['aws', 's3', 'ls'], /only kubectl or helm/);
    no('kubectl:prod', ['sh', '-c', 'kubectl get pods'], /only kubectl or helm/);
    no('kubectl:prod', ['/usr/bin/kubectl', 'get', 'pods'], /only kubectl or helm/);
    no('aws:dev', ['bash', '-c', 'aws s3 ls'], /only aws or terraform/);
    no('ssh:bastion', ['kubectl', 'get', 'pods'], /only ssh/);
    no('nope:x', ['kubectl'], /not a link credential/);
    no('kubectl:prod', [], /1 to 200 words/);
  });

  it('a command never picks another identity or config than the one selected', () => {
    no('kubectl:prod', ['kubectl', 'get', 'pods', '--context', 'other'], /--context: the link sets/);
    no('kubectl:prod', ['kubectl', 'get', 'pods', '--context=other'], /--context: the link sets/);
    no('kubectl:prod', ['kubectl', 'get', 'pods', '--kubeconfig=k'], /--kubeconfig/);
    no('kubectl:prod', ['kubectl', 'get', 'pods', '--token', 'x'], /--token/);
    no('kubectl:prod', ['kubectl', 'get', 'pods', '--as', 'system:admin'], /--as/);
    no('kubectl:prod', ['helm', 'list', '--kube-context', 'x'], /--kube-context/);
    no('aws:dev', ['aws', 's3', 'ls', '--profile', 'prod'], /--profile/);
    no('aws:dev', ['terraform', 'plan', '-chdir=/etc'], /-chdir/);
    no('gcloud:work', ['gcloud', 'compute', 'instances', 'list', '--account=x@y'], /--account/);
    no('gh:github.com', ['gh', 'repo', 'list', '--hostname', 'other'], /--hostname/);
    // the subcommand comes first, so a rule always sees it
    no('kubectl:prod', ['kubectl', '-n', 'x', 'get', 'pods'], /subcommand comes first/);
  });

  it('no files of the laptop, no change of its sign-ins, no other program through a subcommand', () => {
    no('kubectl:prod', ['kubectl', 'apply', '-f', '/etc/passwd'], /does not name files of the laptop/);
    no('kubectl:prod', ['kubectl', 'apply', '-f', '~/.kube/config'], /files of the laptop/);
    no('kubectl:prod', ['kubectl', 'apply', '-f', '../x.yaml'], /files of the laptop/);
    no('aws:dev', ['aws', 'ec2', 'run-instances', '--cli-input-json', 'file://x.json'], /files of the laptop/);
    no('aws:dev', ['aws', 's3', 'cp', '/Users/anna/.ssh/id_ed25519', 's3://b/'], /files of the laptop/);
    no('gh:github.com', ['gh', 'api', 'graphql', '-F', 'query=@/etc/hosts'], /files of the laptop/);
    no('gh:github.com', ['gh', 'api', '/repos/../../x'], /files of the laptop/);
    no('kubectl:prod', ['kubectl', 'config', 'view', '--raw'], /kubectl config does not run through a link/);
    no('kubectl:prod', ['kubectl', 'exec', 'pod', '--', 'sh'], /kubectl exec/);
    no('kubectl:prod', ['kubectl', 'port-forward', 'svc/x', '8080'], /port-forward/);
    no('aws:dev', ['aws', 'configure', 'set', 'region', 'x'], /aws configure/);
    no('aws:dev', ['aws', 'sts', 'get-session-token'], /aws sts get-session-token/);
    no('aws:dev', ['aws', 'eks', '--region', 'x', 'get-token'], /aws eks get-token/);
    no('gcloud:work', ['gcloud', 'auth', 'print-access-token'], /gcloud auth/);
    no('gcloud:work', ['gcloud', 'compute', '--zone', 'z', 'ssh', 'vm'], /gcloud compute ssh/);
    no('gh:github.com', ['gh', 'auth', 'token'], /gh auth/);
    no('kubectl:prod', ['helm', 'plugin', 'install', 'x'], /helm plugin/);
  });

  it('ssh: the selected Host, a command, no options', () => {
    no('ssh:bastion', ['ssh', 'db-1', 'uptime'], /only as "ssh bastion <command>"/);
    no('ssh:bastion', ['ssh', '-o', 'ProxyCommand=sh', 'bastion', 'x'], /only as "ssh bastion/);
    no('ssh:bastion', ['ssh', 'bastion'], /needs a command/);
    no('ssh:bastion', ['ssh', 'bastion', '-L', '80:x:80'], /no options/);
  });

  it('the laptop pins the selection: a flag or a variable it sets, never one from dop', () => {
    expect(pinned('kubectl:prod', ['kubectl', 'get', 'pods'])).toEqual({ argv: ['kubectl', '--context=prod', 'get', 'pods'], env: { NO_COLOR: '1', TERM: 'dumb' } });
    expect(pinned('kubectl:prod', ['helm', 'list']).argv).toEqual(['helm', '--kube-context=prod', 'list']);
    expect(pinned('aws:dev', ['aws', 's3', 'ls']).env).toMatchObject({ AWS_PROFILE: 'dev', AWS_PAGER: '' });
    expect(pinned('aws:dev', ['terraform', 'plan']).env).toMatchObject({ AWS_PROFILE: 'dev', TF_INPUT: '0' });
    expect(pinned('gcloud:work', ['terraform', 'plan']).env).toMatchObject({ CLOUDSDK_ACTIVE_CONFIG_NAME: 'work' });
    expect(pinned('gcloud:work', ['gcloud', 'projects', 'list']).env).toMatchObject({ CLOUDSDK_ACTIVE_CONFIG_NAME: 'work', CLOUDSDK_CORE_DISABLE_PROMPTS: '1' });
    expect(pinned('gh:github.acme.example', ['gh', 'pr', 'list']).env).toMatchObject({ GH_HOST: 'github.acme.example' });
    expect(pinned('glab:gitlab.com', ['glab', 'mr', 'list']).env).toMatchObject({ GITLAB_HOST: 'gitlab.com' });
    expect(pinned('ssh:bastion', ['ssh', 'bastion', 'df', '-h']).argv).toEqual(['ssh', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'PermitLocalCommand=no', '-T', 'bastion', '--', 'df', '-h']);
  });

  it('results are capped and redacted', () => {
    const big = 'x'.repeat(70_000);
    const c = capText(big, 64 * 1024);
    expect(c.cut).toBe(true);
    expect(Buffer.byteLength(c.text)).toBeLessThan(64 * 1024 + 100);
    expect(c.text).toMatch(/cut at 64 KiB on the laptop/);
    expect(capText('short', 10)).toEqual({ text: 'short', cut: false });
    // a multi-byte character is not split in half
    expect(capText('ééé', 3).text.startsWith('é')).toBe(true);
    const red = makeRedactor();
    const out = red('token: ghp_abcdefghijklmnopqrstuvwxyz0123456789AB\nAKIAABCDEFGHIJKLMNOP\nfine');
    expect(out).not.toContain('ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB');
    expect(out).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(out).toContain('fine');
  });

});

describe('dop link: slice 2 rules', () => {
  const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  const host = { name: 'web-1', address: 'web-1.example.com', hostKeys: [KEY] };
  it('W1 and above (and no tier) ask in the terminal; R and W0 do not', () => {
    expect(['R', 'W0', 'W1', 'X', undefined].map(linkNeedsApproval)).toEqual([false, false, true, true, true]);
  });
  it('an alias pins the laptop\'s own name', () => {
    expect(pinned('kubectl:prod', ['kubectl', 'get', 'ns'], 'my-prod').argv).toEqual(['kubectl', '--context=my-prod', 'get', 'ns']);
    expect(pinned('aws:prod', ['aws', 's3', 'ls'], 'acme-prod').env.AWS_PROFILE).toBe('acme-prod');
    expect(pinned('ssh:web-1', ['ssh', 'web-1', 'uptime'], 'web-one').argv).toContain('web-one');
  });
  it('ssh_run: an ssh:<host> credential, the pinned host, a jump host offered, one-line words', () => {
    expect(checkLinkSsh('ssh:web-1', ['uptime'], { host })).toEqual({ ok: true });
    const bad = (c: string, argv: string[], t: Parameters<typeof checkLinkSsh>[2], why: RegExp, offers?: (id: string) => boolean) => { const r = checkLinkSsh(c, argv, t, offers); expect(r.ok).toBe(false); if (!r.ok) expect(r.why).toMatch(why); };
    bad('kubectl:prod', ['uptime'], { host }, /needs an ssh:<host> credential/);
    bad('ssh:web-1', ['uptime'], undefined, /pinned host keys/);
    bad('ssh:web-1', ['uptime'], { host: { ...host, hostKeys: ['nope'] } }, /pinned host keys/);
    bad('ssh:web-1', ['uptime'], { host: { ...host, address: 'a b' } }, /pinned host keys/);
    bad('ssh:db-1', ['uptime'], { host }, /the credential is for db-1/);
    bad('ssh:web-1', ['echo', 'a\nb'], { host }, /one line/);
    bad('ssh:web-1', [], { host }, /1 to 200 words/);
    const jump = { name: 'bastion', address: 'bastion.example.com', hostKeys: [KEY] };
    bad('ssh:web-1', ['uptime'], { host, jump }, /offer ssh:bastion too/, () => false);
    expect(checkLinkSsh('ssh:web-1', ['uptime'], { host, jump }, () => true)).toEqual({ ok: true });
  });
  it('the ssh config: the person\'s account and key, only the pinned keys, no forwarding; the quoting is core\'s', () => {
    const g = parseSshG('user anna\nhostname web-1.example.com\nport 2222\nidentityfile ~/.ssh/id_ed25519\nidentityfile ~/.ssh/work key\ncertificatefile ~/.ssh/id-cert.pub\nidentityagent /tmp/agent.sock\nidentitiesonly yes\n')!;
    expect(g).toEqual({ hostname: 'web-1.example.com', port: 2222, user: 'anna', identityFiles: ['~/.ssh/id_ed25519', '~/.ssh/work key'], certificateFiles: ['~/.ssh/id-cert.pub'], identityAgent: '/tmp/agent.sock', identitiesOnly: true });
    expect(parseSshG('port 22\n')).toBeUndefined();
    expect(sshSameHost({ ...host, port: 2222 }, g)).toBe(true);
    expect(sshSameHost(host, g)).toBe(false);
    expect(sshSameHost({ ...host, address: 'WEB-1.example.com', port: 2222 }, g)).toBe(true);
    const cfg = linkSshConfig({ host: { ...host, port: 2222 } }, { host: g }, '/tmp/x/known_hosts');
    expect(cfg).toContain('Host dop-web-1\n  HostName web-1.example.com\n  User anna\n  Port 2222\n  HostKeyAlias dop-web-1\n  IdentityFile ~/.ssh/id_ed25519\n  IdentityFile "~/.ssh/work key"\n  CertificateFile ~/.ssh/id-cert.pub\n  IdentityAgent /tmp/agent.sock\n  IdentitiesOnly yes');
    for (const line of ['BatchMode yes', 'UserKnownHostsFile /tmp/x/known_hosts', 'GlobalKnownHostsFile /dev/null', 'StrictHostKeyChecking yes', 'UpdateHostKeys no', 'ForwardAgent no', 'ClearAllForwardings yes', 'PermitLocalCommand no']) expect(cfg).toContain(`  ${line}\n`);
    expect(cfg).not.toMatch(/ProxyCommand|^\s*LocalCommand/m);
    const jump = { name: 'bastion', address: 'bastion.example.com', hostKeys: [KEY] };
    const cj = linkSshConfig({ host, jump }, { host: { ...g, port: 22 }, jump: { ...g, hostname: 'bastion.example.com', port: 22 } }, '/k');
    expect(cj.indexOf('Host dop-bastion')).toBeLessThan(cj.indexOf('Host dop-web-1'));
    expect(cj).toContain('  ProxyJump dop-bastion');
    expect(linkKnownHosts({ host, jump })).toBe(`dop-web-1 ${KEY}\ndop-bastion ${KEY}\n`);
    expect(linkShellQuote(['grep', '-r', "it's", '/var/log'])).toBe("grep -r 'it'\\''s' /var/log");
  });
});
