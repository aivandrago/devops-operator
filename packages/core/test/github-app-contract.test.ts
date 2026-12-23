/**
 * Contract with the GitHub REST API for GitHub Apps (docs.github.com): the App JWT, POST
 * /app/installations/{id}/access_tokens with repository names, the installation's repository list (paged), DELETE
 * /installation/token. Exact URLs, methods, headers and bodies; answers in the documented shape. The service itself is
 * only reached by the scripts in docs/integration-tests.md.
 */
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appJwt, githubApp, type MintContext } from '../src/index.js';

const API = 'https://api.github.com';
const T0 = Date.UTC(2026, 11, 4, 9);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const TASK_TOKEN = 'ghs\x5f16C7e42F292c6912E7710c838347Ae178B4a';
const LIST_TOKEN = 'ghs\x5flisting0000000000000000000000000000';

interface Call { method: string; url: string; headers: Record<string, string>; body?: unknown }
type Answer = { status: number; json?: unknown };

function github(answers: Answer[]) {
  const calls: Call[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({ method: init!.method!, url, headers: init!.headers as Record<string, string>, ...(init!.body ? { body: JSON.parse(String(init!.body)) } : {}) });
    const a = answers.shift() ?? { status: 599, json: { message: 'no answer scripted' } };
    return new Response(a.json === undefined ? null : JSON.stringify(a.json), { status: a.status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  };
  return { f, calls };
}
const ctx = (spec: Record<string, unknown>): MintContext => ({
  task: 'PLAT-1', workspace: 'acme', name: 'gh-app', spec: { type: 'github-app', appId: 123456, source: { keychain: 'gh-app-key' }, ...spec } as never,
  root: async () => privateKey, now: () => T0, dependency: async () => { throw new Error('none'); },
});
const tokenAnswer = (token: string, repos: string[]) => ({ status: 201, json: {
  token, expires_at: '2026-12-04T10:00:00Z', permissions: { contents: 'write', metadata: 'read', pull_requests: 'write' }, repository_selection: 'selected',
  repositories: repos.map((name, i) => ({ id: 1000 + i, name, full_name: `acme/${name}`, private: true })),
} });
const appHeaders = (h: Record<string, string>) => ({ ...h, Authorization: h.Authorization!.startsWith('Bearer ') ? 'Bearer <jwt>' : h.Authorization });
const JSON_HEADERS = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };

describe('the App JWT', () => {
  it('RS256, iat 60 s back for clock drift, exp under GitHub\'s 10 minutes, iss the App ID', () => {
    const [h, b, s] = appJwt(123456, privateKey, T0).split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(b!, 'base64url').toString()) as { iat: number; exp: number; iss: string };
    expect(claims).toEqual({ iat: T0 / 1000 - 60, exp: T0 / 1000 + 540, iss: '123456' });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true);
  });
});

describe('POST /app/installations/{id}/access_tokens', () => {
  it('with installationId and plain names: one call, the JWT as Bearer, the API version header, repository names only', async () => {
    const g = github([tokenAnswer(TASK_TOKEN, ['infra-live', 'platform-api'])]);
    const m = await githubApp(g.f).mint(ctx({ installationId: 77, repositories: ['acme/platform-api', 'acme/infra-live'] }));
    expect(g.calls.map((c) => ({ ...c, headers: appHeaders(c.headers) }))).toEqual([{
      method: 'POST', url: `${API}/app/installations/77/access_tokens`,
      headers: { ...JSON_HEADERS, Authorization: 'Bearer <jwt>', 'Content-Type': 'application/json' },
      body: { repositories: ['infra-live', 'platform-api'] },
    }]);
    const jwt = g.calls[0]!.headers.Authorization!.slice('Bearer '.length);
    const [h, b, s] = jwt.split('.');
    expect(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true);
    expect(m).toMatchObject({ env: { GH_TOKEN: TASK_TOKEN, GITHUB_TOKEN: TASK_TOKEN }, secrets: [TASK_TOKEN], expiresAt: Date.parse('2026-12-04T10:00:00Z'), revoke: { installation: 77, repositories: ['infra-live', 'platform-api'] }, revokeSecret: TASK_TOKEN });
    expect(m.files!['git/credentials']).toBe(`https://x-access-token:${TASK_TOKEN}@github.com\n`);
  });

  it('without installationId: GET /app/installations; one installation is used, none or several is an error', async () => {
    const inst = (id: number) => ({ id, account: { login: 'acme', type: 'Organization' }, app_id: 123456, target_type: 'Organization', repository_selection: 'selected', permissions: { contents: 'write' } });
    let g = github([{ status: 200, json: [inst(77)] }, tokenAnswer(TASK_TOKEN, ['web'])]);
    await githubApp(g.f).mint(ctx({ repositories: ['acme/web'] }));
    expect(g.calls.map((c) => [c.method, c.url, appHeaders(c.headers)])).toEqual([
      ['GET', `${API}/app/installations`, { ...JSON_HEADERS, Authorization: 'Bearer <jwt>' }],
      ['POST', `${API}/app/installations/77/access_tokens`, { ...JSON_HEADERS, Authorization: 'Bearer <jwt>', 'Content-Type': 'application/json' }],
    ]);
    for (const list of [[], [inst(1), inst(2)]]) {
      g = github([{ status: 200, json: list }]);
      await expect(githubApp(g.f).mint(ctx({ repositories: ['acme/web'] }))).rejects.toThrow(`gh-app: the App has ${list.length} installations; set installationId`);
    }
  });

  it('globs: a metadata-only listing token, every page of /installation/repositories, the listing token deleted, then the task token', async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: from + i, name: `svc-${String(from + i).padStart(3, '0')}`, full_name: `acme/svc-${from + i}` }));
    const repos = [...page(0, 100), ...page(100, 100), ...page(200, 29), { id: 999, name: 'platform-late', full_name: 'acme/platform-late' }];
    const g = github([
      { status: 201, json: { token: LIST_TOKEN, expires_at: '2026-12-04T10:00:00Z', permissions: { metadata: 'read' }, repository_selection: 'all' } },
      { status: 200, json: { total_count: 230, repository_selection: 'all', repositories: repos.slice(0, 100) } },
      { status: 200, json: { total_count: 230, repository_selection: 'all', repositories: repos.slice(100, 200) } },
      { status: 200, json: { total_count: 230, repository_selection: 'all', repositories: repos.slice(200) } },
      { status: 204 },
      tokenAnswer(TASK_TOKEN, ['platform-api', 'platform-late']),
    ]);
    await githubApp(g.f).mint(ctx({ installationId: 77, repositories: ['acme/platform-*', 'acme/platform-api'] }));
    expect(g.calls.map((c) => [c.method, c.url, appHeaders(c.headers), c.body])).toEqual([
      ['POST', `${API}/app/installations/77/access_tokens`, { ...JSON_HEADERS, Authorization: 'Bearer <jwt>', 'Content-Type': 'application/json' }, { permissions: { metadata: 'read' } }],
      ['GET', `${API}/installation/repositories?per_page=100`, { ...JSON_HEADERS, Authorization: `token ${LIST_TOKEN}` }, undefined],
      ['GET', `${API}/installation/repositories?per_page=100&page=2`, { ...JSON_HEADERS, Authorization: `token ${LIST_TOKEN}` }, undefined],
      ['GET', `${API}/installation/repositories?per_page=100&page=3`, { ...JSON_HEADERS, Authorization: `token ${LIST_TOKEN}` }, undefined],
      ['DELETE', `${API}/installation/token`, { ...JSON_HEADERS, Authorization: `token ${LIST_TOKEN}` }, undefined],
      ['POST', `${API}/app/installations/77/access_tokens`, { ...JSON_HEADERS, Authorization: 'Bearer <jwt>', 'Content-Type': 'application/json' }, { repositories: ['platform-api', 'platform-late'] }],
    ]);
  });

  it('a glob that matches nothing is an error, and the listing token is still deleted', async () => {
    const g = github([
      { status: 201, json: { token: LIST_TOKEN, expires_at: '2026-12-04T10:00:00Z' } },
      { status: 200, json: { total_count: 1, repositories: [{ id: 1, name: 'web' }] } },
      { status: 204 },
    ]);
    await expect(githubApp(g.f).mint(ctx({ installationId: 77, repositories: ['acme/infra-*'] }))).rejects.toThrow('gh-app: no installation repository matches acme/infra-*');
    expect(g.calls.at(-1)).toMatchObject({ method: 'DELETE', url: `${API}/installation/token` });
  });

  it('no repositories: refused before any call (a token is never for the whole installation)', async () => {
    const g = github([]);
    await expect(githubApp(g.f).mint(ctx({ installationId: 77, repositories: [] }))).rejects.toThrow(/needs repositories/);
    expect(g.calls).toHaveLength(0);
  });
});

describe('errors', () => {
  it('401 (bad JWT), 403, 404 (no such installation), 422 (a repository not on the installation): method, path, status; no secret', async () => {
    for (const [status, message] of [[401, 'A JSON web token could not be decoded'], [403, 'Resource not accessible by integration'], [404, 'Not Found'], [422, 'There is at least one repository that does not exist or is not accessible to the parent installation.']] as const) {
      const g = github([{ status, json: { message, documentation_url: 'https://docs.github.com/rest/apps/apps#create-an-installation-access-token-for-an-app', status: String(status) } }]);
      const e = await githubApp(g.f).mint(ctx({ installationId: 77, repositories: ['acme/web'] })).catch((x: unknown) => x as Error);
      expect((e as Error).message).toBe(`GitHub POST /app/installations/77/access_tokens: HTTP ${status}`);
      expect((e as Error).message).not.toMatch(/PRIVATE KEY|eyJ/);
      expect(g.calls).toHaveLength(1);
    }
  });
});

describe('DELETE /installation/token', () => {
  it('revokes the task token with the token itself; 204', async () => {
    const g = github([{ status: 204 }]);
    expect(await githubApp(g.f).revoke!({} as never, TASK_TOKEN, async () => privateKey)).toBe('installation token deleted');
    expect(g.calls).toEqual([{ method: 'DELETE', url: `${API}/installation/token`, headers: { ...JSON_HEADERS, Authorization: `token ${TASK_TOKEN}` } }]);
  });

  it('an already expired or revoked token (401) is an error the broker records', async () => {
    const g = github([{ status: 401, json: { message: 'Bad credentials' } }]);
    await expect(githubApp(g.f).revoke!({} as never, TASK_TOKEN, async () => privateKey)).rejects.toThrow('GitHub DELETE /installation/token: HTTP 401');
  });
});
