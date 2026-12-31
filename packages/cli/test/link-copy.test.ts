/**
 * dop link, the laptop's side of slice 3 (link.ts): a short-lived copy for one step (AWS STS, a kube exec-plugin or
 * TokenRequest token, an SSH certificate of the person's CA), never a long-lived secret; every copy and every use by a
 * colleague asks the person in the terminal first.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LinkJob } from '@devops-operator/core/link-kit';
import { linkAsks, mintCopy, runJob, type LinkExec } from '../src/link.js';

const job = (x: Partial<LinkJob>): LinkJob => ({ id: 'l_1:aa', credential: 'aws:dev', argv: [], timeoutMs: 10_000, task: 'T-1', step: 'deploy', ...x });
const iso = (ms: number) => new Date(ms).toISOString();

/** A fake laptop: answers by the command's words. */
function laptopExec(answers: Record<string, (argv: string[], env: Record<string, string>) => { code: number; stdout?: string; stderr?: string }>): { exec: LinkExec; ran: string[][] } {
  const ran: string[][] = [];
  const exec: LinkExec = async (argv, o) => {
    ran.push(argv);
    const k = Object.keys(answers).find((p) => argv.join(' ').startsWith(p));
    const a = k ? answers[k]!(argv, o.env) : { code: 127, stderr: `${argv[0]}: not here` };
    return { code: a.code, stdout: a.stdout ?? '', stderr: a.stderr ?? '', timedOut: false };
  };
  return { exec, ran };
}

describe('dop link: a short-lived copy for one step', () => {
  const base = (exec: LinkExec, now = Date.now()) => ({ exec, env: { PATH: '/usr/bin' }, cwd: mkdtempSync(join(tmpdir(), 'dl-copy-')), now: () => now });

  it('aws, static keys: a 15-minute session from them; the keys themselves never leave', async () => {
    const now = Date.now();
    const { exec, ran } = laptopExec({
      'aws configure export-credentials': () => ({ code: 0, stdout: JSON.stringify({ Version: 1, AccessKeyId: 'AKIASTATIC', SecretAccessKey: 'static-secret-key-value' }) }),
      'aws sts get-session-token': () => ({ code: 0, stdout: JSON.stringify({ Credentials: { AccessKeyId: 'ASIASESSION', SecretAccessKey: 'session-secret', SessionToken: 'session-token', Expiration: iso(now + 900_000) } }) }),
    });
    const c = await mintCopy(job({}), 'dev', base(exec, now));
    expect(c).toMatchObject({ kind: 'aws-sts', env: { AWS_ACCESS_KEY_ID: 'ASIASESSION', AWS_SECRET_ACCESS_KEY: 'session-secret', AWS_SESSION_TOKEN: 'session-token' }, expiresAt: now + 900_000 });
    expect(JSON.stringify(c)).not.toMatch(/static-secret|AKIASTATIC/);
    expect(ran[1]).toEqual(['aws', 'sts', 'get-session-token', '--duration-seconds', '900', '--profile', 'dev', '--output', 'json']);
  });

  it('aws, a session (SSO, role): copied only when it ends within 15 minutes', async () => {
    const now = Date.now();
    const sso = (ends: number) => laptopExec({ 'aws configure export-credentials': () => ({ code: 0, stdout: JSON.stringify({ AccessKeyId: 'ASIA1', SecretAccessKey: 's1', SessionToken: 't1', Expiration: iso(ends) }) }) }).exec;
    expect(await mintCopy(job({}), 'dev', base(sso(now + 10 * 60_000), now))).toMatchObject({ kind: 'aws-sts', expiresAt: now + 10 * 60_000 });
    expect(await mintCopy(job({}), 'dev', base(sso(now + 8 * 3_600_000), now))).toMatch(/lives 480 min, a copy at most 15: set duration_seconds = 900/);
  });

  it('kubectl: the exec plugin\'s token in a kubeconfig of its own; a static user is refused; a TokenRequest for a named service account', async () => {
    const now = Date.now();
    const view = (user: Record<string, unknown>) => () => ({ code: 0, stdout: JSON.stringify({ clusters: [{ name: 'p', cluster: { server: 'https://k8s.example.com', 'certificate-authority-data': 'Q0E=' } }], users: [{ name: 'u', user }], contexts: [{ name: 'prod', context: { cluster: 'p', user: 'u', namespace: 'web' } }] }) });
    const plug = laptopExec({
      'kubectl config view': view({ exec: { command: 'aws', args: ['eks', 'get-token', '--cluster-name', 'prod'], apiVersion: 'client.authentication.k8s.io/v1beta1', env: [{ name: 'AWS_PROFILE', value: 'dev' }] } }),
      'aws eks get-token': (_a, env) => ({ code: 0, stdout: JSON.stringify({ kind: 'ExecCredential', status: { token: `k8s-aws-v1.token-${env.AWS_PROFILE}`, expirationTimestamp: iso(now + 14 * 60_000) } }) }),
    });
    const c = await mintCopy(job({ credential: 'kubectl:prod' }), 'prod', base(plug.exec, now));
    expect(c).toMatchObject({ kind: 'kube-exec', env: { KUBECONFIG: '~/.dop/kube/config' }, expiresAt: now + 14 * 60_000 });
    if (typeof c === 'string') throw new Error(c);
    const kc = JSON.parse(c.files['kube/config']!);
    expect(kc).toMatchObject({ clusters: [{ cluster: { server: 'https://k8s.example.com', 'certificate-authority-data': 'Q0E=' } }], users: [{ user: { token: 'k8s-aws-v1.token-dev' } }], contexts: [{ context: { namespace: 'web' } }] });
    expect(c.secrets).toContain('k8s-aws-v1.token-dev');
    // a static token or client certificate: a long-lived secret, not copied
    const stat = laptopExec({ 'kubectl config view': view({ token: 'static-kube-token' }) });
    expect(await mintCopy(job({ credential: 'kubectl:prod' }), 'prod', base(stat.exec, now))).toMatch(/static token or client certificate, a long-lived secret: not copied/);
    // a TokenRequest of 15 minutes for the service account dop names
    const tr = laptopExec({ 'kubectl config view': view({ token: 'static-kube-token' }), 'kubectl --context prod create token': () => ({ code: 0, stdout: 'eyJhbGciOi.short.token\n' }) });
    const t = await mintCopy(job({ credential: 'kubectl:prod', copy: { serviceAccount: 'web/deployer' } }), 'prod', base(tr.exec, now));
    expect(t).toMatchObject({ kind: 'kube-exec', expiresAt: now + 900_000 });
    expect(tr.ran[1]).toEqual(['kubectl', '--context', 'prod', 'create', 'token', 'deployer', '-n', 'web', '--duration', '900s']);
    expect(JSON.stringify(t)).not.toContain('static-kube-token');
  });

  it('ssh: a fresh key and a 15-minute certificate of the person\'s CA; without a CA nothing is copied', async () => {
    const now = Date.now();
    const cwd = mkdtempSync(join(tmpdir(), 'dl-ssh-'));
    const { exec, ran } = laptopExec({
      'ssh -G web-1': () => ({ code: 0, stdout: 'user ops\nhostname 10.0.0.5\nport 22\n' }),
      'ssh-keygen -q -t ed25519': (argv) => { const f = argv[argv.indexOf('-f') + 1]!; writeFileSync(f, 'PRIVATE KEY'); writeFileSync(`${f}.pub`, 'ssh-ed25519 AAAA'); return { code: 0 }; },
      'ssh-keygen -q -s': (argv) => { writeFileSync(argv[argv.length - 1]!.replace(/\.pub$/, '-cert.pub'), 'ssh-ed25519-cert-v01 AAAA'); return { code: 0 }; },
    });
    expect(await mintCopy(job({ credential: 'ssh:web-1' }), 'web-1', { ...base(exec, now), cwd })).toMatch(/no SSH CA on this laptop/);
    const c = await mintCopy(job({ credential: 'ssh:web-1' }), 'web-1', { ...base(exec, now), cwd, sshCa: '/home/dana/.ssh/ca' });
    expect(c).toMatchObject({ kind: 'ssh-cert', files: { 'ssh/id': 'PRIVATE KEY', 'ssh/id-cert.pub': 'ssh-ed25519-cert-v01 AAAA' }, env: { DOP_SSH_USER: 'ops' }, expiresAt: now + 900_000 });
    const sign = ran.find((a) => a[2] === '-s')!;
    expect(sign).toEqual(expect.arrayContaining(['-s', '/home/dana/.ssh/ca', '-n', 'ops', '-V', '+15m', 'no-agent-forwarding']));
  });

  it('runJob: a copy asks first (no terminal: refused); a gh credential has no copy; a colleague\'s use asks even at R', async () => {
    const { exec, ran } = laptopExec({ 'aws configure export-credentials': () => ({ code: 0, stdout: JSON.stringify({ AccessKeyId: 'ASIA1', SecretAccessKey: 's1', SessionToken: 't1', Expiration: iso(Date.now() + 600_000) }) }), kubectl: () => ({ code: 0, stdout: 'pods' }) });
    const offered = new Set(['aws:dev', 'gh:github.com', 'kubectl:prod']);
    const noTerm = await runJob(job({ copy: {} }), offered, { exec, env: {} });
    expect(noTerm).toMatchObject({ code: null, refused: expect.stringMatching(/a copy for a step waits for a yes in the terminal/) });
    expect(ran).toEqual([]);
    const asked: LinkJob[] = [];
    const yes = await runJob(job({ copy: {} }), offered, { exec, env: {}, approve: async (j) => { asked.push(j); return 'yes'; } });
    expect(yes).toMatchObject({ code: 0, copy: { kind: 'aws-sts' }, approval: { answer: 'yes' } });
    expect(asked).toHaveLength(1);
    expect(await runJob(job({ credential: 'gh:github.com', copy: {} }), offered, { exec, env: {}, approve: async () => 'yes' })).toMatchObject({ refused: expect.stringMatching(/no short-lived form/) });
    // a delegated use asks the owner even for a read
    expect(linkAsks(job({ credential: 'kubectl:prod', argv: ['kubectl', 'get', 'pods'], tier: 'R', for: 'bob' }))).toBe(true);
    expect(linkAsks(job({ credential: 'kubectl:prod', argv: ['kubectl', 'get', 'pods'], tier: 'R' }))).toBe(false);
    const said = await runJob(job({ credential: 'kubectl:prod', argv: ['kubectl', 'get', 'pods'], tier: 'R', for: 'bob' }), offered, { exec, env: {}, approve: async () => 'no' });
    expect(said).toMatchObject({ code: null, refused: 'the person said no in the terminal' });
  });
});
