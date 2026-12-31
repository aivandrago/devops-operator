/**
 * Credentials from local CLIs in a real serve (docs/cli-credentials.md): the host helper in this process over a FAKE
 * home folder and FAKE gh, glab and git (core/test/cli-creds-fixture.ts), never a real CLI or config. The scan at
 * start makes one card in the Inbox; an API token cannot connect, a person signed in with a code can; connected
 * credentials refer to the sign-in (nothing copied) and are read-only until write is allowed per repository; Not
 * now, Never and Undo; a later finding makes a new card; a removed sign-in is "source gone" on the credential and in
 * the credential checks; Store a copy moves the value into the stored connections, on purpose. No token or password
 * of the fixture is in any answer, log line or file of the data folder.
 */
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { stepAt, totp, type ReachFetch } from '@devops-operator/core';
import { serve } from '../src/serve.js';
import { run } from '../src/main.js';
import { HOME, SECRET_VALUES, TREE } from '../../core/test/discover-fixture.js';
import { CLI_SECRET_VALUES, CLI_SECRETS, fakeCliHome } from '../../core/test/cli-creds-fixture.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const ALL = [...CLI_SECRET_VALUES, ...SECRET_VALUES];
const noSecret = (what: string, t: string) => { for (const s of ALL) expect(t.includes(s), `${what}: a secret leaked (${s.slice(0, 8)}…)`).toBe(false); };
const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); const s = statSync(p); return s.isDirectory() ? filesUnder(p) : s.isFile() ? [p] : []; });

/** GitHub and Bitbucket as the reach calls see them: GET only, anything else is a failure of the test. */
const reachFetch = (seen: string[]): ReachFetch => async (url, init) => {
  seen.push(url);
  const ok = (body: unknown, headers: Record<string, string> = {}) => ({ ok: true, status: 200, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => body });
  if (url.startsWith('https://api.github.com/user/repos')) return ok([{ full_name: 'acme/infra', permissions: { push: true } }, { full_name: 'acme/docs', permissions: { push: false } }]);
  if (url.startsWith('https://api.github.com/user/orgs')) return ok([{ login: 'acme' }]);
  if (url.startsWith('https://api.github.com/user')) return ok({ login: 'anna-dev' }, { 'x-oauth-scopes': 'repo, workflow' });
  expect(init.headers.Authorization).toBeTruthy();
  return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
};

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cli-creds-api-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'tree.yaml'), TREE);
  const root = join(dir, 'host');
  const fx = fakeCliHome(root);
  const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme'];
  const out: string[] = [];
  expect(await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined })).toBe(0);
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const token = 'd'.repeat(40);
  const vars = { DOP_CLOUD_POLLER: 'off', DOP_TOKEN: token, DOP_TOKEN_NAME: 'ops', DOP_TOKEN_ROLES: 'platform-lead', DOP_HOST_HELPER: 'local', DOP_HOST_ROOT: root, DOP_HOST_HOME: HOME, DOP_HOST_PATH: fx.path };
  Object.assign(process.env, vars);
  const ac = new AbortController();
  let done!: Promise<number>;
  const logs: string[] = [];
  const seen: string[] = [];
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common, '--store-key', join(dir, 'k'), '--model', 'none'], { out: (s) => logs.push(s), err: (s) => logs.push(s) }, { signal: ac.signal, onListen: r, cloudFetch: offline, cliFetch: reachFetch(seen) }); });
  for (const k of Object.keys(vars)) delete process.env[k];
  const url = `http://127.0.0.1:${port}`;
  const bodies: string[] = [];
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, as: 'token' | 'person' = 'person') => {
    const headers: Record<string, string> = { 'X-DOP': '1', 'Content-Type': 'application/json', ...(as === 'token' ? { Authorization: `Bearer ${token}` } : { Cookie: cookie }) };
    const r = await fetch(`${url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const t = await r.text();
    bodies.push(t);
    return { status: r.status, j: JSON.parse(t) as any };
  };
  const signIn = async () => {
    const r = await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(secret, stepAt(Date.now())) }) });
    expect(r.status).toBe(200);
    cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
  };
  return { dir, fx, logs, seen, call, signIn, bodies, stop: async () => { ac.abort(); await done; } };
}

describe('credentials from local CLIs, the API', () => {
  it('found at start, one card; only a person connects; by reference, read-only; not now, never, undo; gone; a copy', async () => {
    const w = await world();
    try {
      // the scan at start runs in the background: wait for it
      let v: any;
      for (let i = 0; i < 100; i++) { v = (await w.call('GET', '/api/cli-creds', undefined, 'token')).j; if (v.at) break; await new Promise((r) => setTimeout(r, 100)); }
      expect(v.helper).toBe(true);
      expect(v.canConnect).toBe(false);
      expect(v.cards).toHaveLength(1);
      const ids = v.items.map((x: any) => x.id);
      expect(ids).toEqual(expect.arrayContaining(['gh:github.com:anna-dev', 'glab:gitlab.com:anna', 'git-credential:bitbucket.org:anna-bb', 'netrc:git.internal.example:ci-bot', 'kubeconfig:staging']));
      expect(v.denied).toEqual(['git-credential:git.acme.example']);
      // the Inbox: the card, shown to an API token too, but it cannot connect
      const ib = (await w.call('GET', '/api/inbox', undefined, 'token')).j;
      expect(ib.cliCreds).toHaveLength(1);
      expect(ib.cliCreds[0].canConnect).toBe(false);
      expect((await w.call('POST', '/api/cli-creds/connect', { ids: ['gh:github.com:anna-dev'] }, 'token')).status).toBe(403);
      expect((await w.call('POST', '/api/cli-creds/dismiss', { ids: ['gh:github.com:anna-dev'], how: 'never' }, 'token')).status).toBe(403);

      await w.signIn();
      expect((await w.call('GET', '/api/inbox')).j.cliCreds[0].canConnect).toBe(true);
      const c = await w.call('POST', '/api/cli-creds/connect', { ids: ['gh:github.com:anna-dev', 'git-credential:bitbucket.org:anna-bb', 'kubeconfig:staging'] });
      expect(c.status).toBe(200);
      expect(c.j.failed).toEqual([]);
      expect(c.j.connected.map((x: any) => [x.credential, x.status])).toEqual([['github-anna-dev', 'running'], ['bitbucket-anna-bb', 'running'], ['kube-staging', 'running']]);
      const cat = (await w.call('GET', '/api/catalogue')).j as any[];
      expect(cat.find((x) => x.kind === 'Credential' && x.name === 'github-anna-dev').spec).toEqual({ type: 'github-token', source: { cli: 'gh', host: 'github.com', account: 'anna-dev' } });
      expect(cat.find((x) => x.kind === 'Credential' && x.name === 'kube-staging').spec).toMatchObject({ type: 'host-config', fromHostConfig: { tool: 'kubectl', context: 'staging' } });
      let st = (await w.call('GET', '/api/cli-creds/states')).j;
      expect(st['github-anna-dev']).toEqual({ source: 'gh · github.com · anna-dev', reference: true, write: 0 });
      expect(st['bitbucket-anna-bb']).toMatchObject({ source: 'git credential · bitbucket.org', reference: true, write: 0 });
      // the card keeps the rest; Not now takes them out of the Inbox; Never hides one; Undo offers it again
      let card = (await w.call('GET', '/api/inbox')).j.cliCreds[0];
      expect(card.items.map((x: any) => x.id)).not.toContain('gh:github.com:anna-dev');
      expect((await w.call('POST', '/api/cli-creds/dismiss', { ids: ['docker-config:ghcr.io'], how: 'never' })).j.dismissed).toEqual(['docker-config:ghcr.io']);
      card = (await w.call('GET', '/api/inbox')).j.cliCreds[0];
      expect((await w.call('POST', '/api/cli-creds/dismiss', { ids: card.items.map((x: any) => x.id), how: 'later' })).status).toBe(200);
      expect((await w.call('GET', '/api/inbox')).j.cliCreds).toEqual([]);
      v = (await w.call('GET', '/api/cli-creds')).j;
      expect(v.items.find((x: any) => x.id === 'docker-config:ghcr.io').state).toBe('never');
      expect(v.items.find((x: any) => x.id === 'glab:gitlab.com:anna').state).toBe('later');
      expect((await w.call('POST', '/api/cli-creds/undo', { ids: ['docker-config:ghcr.io'] })).j.undone).toEqual(['docker-config:ghcr.io']);
      expect((await w.call('GET', '/api/inbox')).j.cliCreds.map((x: any) => x.items.map((y: any) => y.id))).toEqual([['docker-config:ghcr.io']]);
      await w.call('POST', '/api/cli-creds/dismiss', { ids: ['docker-config:ghcr.io'], how: 'never' });

      // what it reaches (GET calls only), and git may push to one repository
      const r = await w.call('GET', '/api/cli-creds/reach?credential=github-anna-dev');
      expect(r.j).toMatchObject({ service: 'GitHub', account: 'anna-dev', scopes: ['repo', 'workflow'], orgs: ['acme'], write: [], repos: [{ name: 'acme/docs', access: 'read' }, { name: 'acme/infra', access: 'write' }] });
      expect(w.seen.every((u) => u.startsWith('https://api.github.com/'))).toBe(true);
      expect((await w.call('POST', '/api/cli-creds/write', { credential: 'github-anna-dev', repos: ['acme/infra'] })).j).toMatchObject({ write: ['acme/infra'], status: 'running' });
      st = (await w.call('GET', '/api/cli-creds/states')).j;
      expect(st['github-anna-dev'].write).toBe(1);
      expect(st['github-anna-dev'].reach).toMatchObject({ repos: 2, orgs: 1, service: 'GitHub' });
      expect((await w.call('POST', '/api/cli-creds/write', { credential: 'github-anna-dev', repos: ['acme/infra'] }, 'token')).status).toBe(403);

      // a later scan: a new sign-in makes a new card with only it; one signed out is source gone
      appendFileSync(join(w.fx.home, '.netrc'), `\nmachine git.new.example login bot password ${CLI_SECRETS.netrcPassword}\n`);
      writeFileSync(join(w.fx.home, '.fake/gh-gone'), '');
      const again = await w.call('POST', '/api/cli-creds/scan', {});
      expect(again.status).toBe(200);
      expect(again.j.cards.map((x: any) => x.items.map((y: any) => y.id))).toEqual([['netrc:git.new.example:bot']]);
      st = (await w.call('GET', '/api/cli-creds/states')).j;
      expect(st['github-anna-dev'].gone.why).toMatch(/gh · github\.com · anna-dev was not found on this machine/);
      const checks = (await w.call('GET', '/api/credentials')).j as any[];
      expect(checks.find((x) => x.credential === 'github-anna-dev')).toMatchObject({ ok: false, error: expect.stringMatching(/^source gone: /) });
      // the keychain that said no at start was asked again by Scan again (and said no again)
      expect(readFileSync(join(w.fx.home, '.calls'), 'utf8').match(/git credential fill git\.acme\.example/g)).toHaveLength(2);

      // Store a copy, on purpose: the value goes into the stored connections, the credential uses it from now on
      const cp = await w.call('POST', '/api/cli-creds/copy', { credential: 'bitbucket-anna-bb' });
      expect(cp.j).toMatchObject({ credential: 'bitbucket-anna-bb', connection: 'bitbucket-anna-bb', status: 'running' });
      st = (await w.call('GET', '/api/cli-creds/states')).j;
      expect(st['bitbucket-anna-bb']).toMatchObject({ reference: false, copiedFrom: 'git credential · bitbucket.org' });
      const conns = (await w.call('GET', '/api/connections')).j.connections as any[];
      expect(conns.find((x) => x.name === 'bitbucket-anna-bb')).toMatchObject({ provider: 'bitbucket' });

      for (const b of w.bodies) noSecret('an answer', b);
      noSecret('the log', w.logs.join('\n'));
      for (const f of filesUnder(join(w.dir, 'data'))) noSecret(f, readFileSync(f).toString('latin1'));
    } finally { await w.stop(); }
  }, 60_000);
});
