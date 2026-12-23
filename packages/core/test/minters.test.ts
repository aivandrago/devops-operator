import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { join } from 'node:path';
import { Broker, appJwt, awsSts, githubApp, makeRedactor, parseAwsRoot, type ExecFn, type KeyringPort } from '../src/index.js';

const T0 = Date.UTC(2026, 11, 4, 9);
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const ROOT_ID = 'AKI\x41ROOTSOURCEKEY0001';
const ROOT_SECRET = 'rootSecretAccessKey0000000000000000000000';

function world(root: string, minters: Parameters<typeof Broker>[0]['minters']) {
  const store = new SqliteStateStore(':memory:', { now: () => T0 });
  const keyring: KeyringPort = { get: async () => root };
  const redact = makeRedactor();
  const broker = new Broker({ store, catalogue: loadCatalogue(EXAMPLES), workspace: 'acme', keyring, minters, redact, now: () => T0 });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing', playbook: 'p6-terraform-change' });
  return { store, broker, redact };
}

describe('aws-sts', () => {
  it('parses both root formats', () => {
    expect(parseAwsRoot(`${ROOT_ID}:${ROOT_SECRET}`)).toEqual({ id: ROOT_ID, secret: ROOT_SECRET });
    expect(parseAwsRoot(JSON.stringify({ accessKeyId: ROOT_ID, secretAccessKey: ROOT_SECRET }))).toEqual({ id: ROOT_ID, secret: ROOT_SECRET });
    expect(() => parseAwsRoot('nope')).toThrow(/ACCESS_KEY_ID:SECRET/);
  });

  it('M3 acceptance: the STS session is named after the task, revoked at the end, and no root secret is in logs or audit', async () => {
    const calls: { argv: string[]; env: Record<string, string> }[] = [];
    const exec: ExecFn = async (argv, env) => {
      calls.push({ argv, env });
      if (argv[1] === 'sts') {
        return { code: 0, stderr: '', stdout: JSON.stringify({ Credentials: { AccessKeyId: 'ASI\x41TASKSESSION00001', SecretAccessKey: 'sessionSecretValue000000000000000000000000', SessionToken: 'FwoGZXIvYXdzE'.padEnd(120, 'x'), Expiration: new Date(T0 + 3_600_000).toISOString() } }) };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const { store, broker, redact } = world(`${ROOT_ID}:${ROOT_SECRET}`, [awsSts(exec)]);
    const m = await broker.mint('PLAT-1', 'aws-nonprod', 'plan');

    const sts = calls[0]!;
    expect(sts.argv).toEqual(['aws', 'sts', 'assume-role', '--role-arn', 'arn:aws:iam::111111111111:role/devops-operator-nonprod', '--role-session-name', 'PLAT-1', '--duration-seconds', '3600', '--output', 'json']);
    expect(sts.env).toMatchObject({ AWS_ACCESS_KEY_ID: ROOT_ID, AWS_SECRET_ACCESS_KEY: ROOT_SECRET, AWS_EC2_METADATA_DISABLED: 'true' });
    expect(m.env).toMatchObject({ AWS_ACCESS_KEY_ID: 'ASI\x41TASKSESSION00001' });
    expect(m.env!.AWS_SECRET_ACCESS_KEY).not.toBe(ROOT_SECRET); // the worker never gets the root key
    expect(JSON.parse(m.files!['aws/credential_process.json']!)).toMatchObject({ Version: 1, AccessKeyId: 'ASI\x41TASKSESSION00001' });

    const [lease] = await broker.revokeTask('PLAT-1');
    expect(lease).toMatchObject({ status: 'revoked', note: expect.stringContaining('for session PLAT-1') });
    const put = calls[1]!;
    expect(put.argv.slice(0, 7)).toEqual(['aws', 'iam', 'put-role-policy', '--role-name', 'devops-operator-nonprod', '--policy-name', 'devops-operator-revoke-PLAT-1']);
    expect(JSON.parse(put.argv[8]!).Statement[0]).toEqual({ Effect: 'Deny', Action: '*', Resource: '*', Condition: { StringLike: { 'aws:userid': '*:PLAT-1' } } });

    const everything = store.exportAudit() + JSON.stringify(store.listLeases());
    for (const v of [ROOT_ID, ROOT_SECRET, 'sessionSecretValue000000000000000000000000']) expect(everything).not.toContain(v);
    expect(redact(`${ROOT_SECRET} ${m.env!.AWS_SESSION_TOKEN}`)).toBe('[REDACTED] [REDACTED]');
  });

  it('a failed assume-role is recorded without the secret and leaves no lease', async () => {
    const exec: ExecFn = async () => ({ code: 254, stdout: '', stderr: `AccessDenied: ${ROOT_ID} is not authorized` });
    const { store, broker } = world(`${ROOT_ID}:${ROOT_SECRET}`, [awsSts(exec)]);
    await expect(broker.mint('PLAT-1', 'aws-nonprod', 'plan')).rejects.toThrow(/assume-role failed/);
    expect(store.listLeases().length).toBe(0);
    expect(store.exportAudit()).not.toContain(ROOT_ID);
  });
});

describe('github-app', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

  it('signs a valid RS256 App JWT', () => {
    const jwt = appJwt(123456, privateKey, T0);
    const [h, b, s] = jwt.split('.');
    expect(JSON.parse(Buffer.from(b!, 'base64url').toString())).toEqual({ iat: T0 / 1000 - 60, exp: T0 / 1000 + 540, iss: '123456' });
    expect(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true);
  });

  it('mints a token for exactly the matching repositories and deletes it at the end', async () => {
    const log: string[] = [];
    let finalBody: unknown;
    const fetchFn = async (url: string, init?: RequestInit) => {
      const path = url.replace('https://api.github.com', '');
      log.push(`${init?.method} ${path} ${String((init?.headers as Record<string, string>).Authorization).split(' ')[0]}`);
      const ok = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
      if (path === '/app/installations') return ok([{ id: 77 }]);
      if (path === '/app/installations/77/access_tokens') {
        const body = JSON.parse(String(init!.body));
        if (body.permissions) return ok({ token: 'ghs\x5flistingtoken0000000000000000000000000', expires_at: new Date(T0 + 3_600_000).toISOString() }, 201);
        finalBody = body;
        return ok({ token: 'ghs\x5ftasktoken00000000000000000000000000000', expires_at: new Date(T0 + 3_600_000).toISOString() }, 201);
      }
      if (path.startsWith('/installation/repositories')) return ok({ repositories: [{ name: 'platform-api' }, { name: 'infra-live' }, { name: 'web' }] });
      if (path === '/installation/token') return ok(undefined, 204);
      return new Response('', { status: 404 });
    };
    const { store, broker, redact } = world(privateKey, [githubApp(fetchFn)]);
    const m = await broker.mint('PLAT-1', 'gh-app', 'pr');
    expect(finalBody).toEqual({ repositories: ['infra-live', 'platform-api'] });
    expect(m.env).toEqual({ GH_TOKEN: 'ghs\x5ftasktoken00000000000000000000000000000', GITHUB_TOKEN: 'ghs\x5ftasktoken00000000000000000000000000000', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: 'store --file=~/.dop/git/credentials' });
    expect(log).toEqual([
      'GET /app/installations Bearer',
      'POST /app/installations/77/access_tokens Bearer',
      'GET /installation/repositories?per_page=100 token',
      'DELETE /installation/token token',
      'POST /app/installations/77/access_tokens Bearer',
    ]);
    const [lease] = await broker.revokeTask('PLAT-1');
    expect(lease).toMatchObject({ status: 'revoked', revoke: { installation: 77, repositories: ['infra-live', 'platform-api'] } });
    expect(log.at(-1)).toBe('DELETE /installation/token token');
    expect(store.exportAudit()).not.toContain('ghs_tasktoken');
    expect(store.exportAudit()).not.toContain('PRIVATE KEY');
    expect(redact(privateKey)).toBe('[REDACTED]');
  });
});
