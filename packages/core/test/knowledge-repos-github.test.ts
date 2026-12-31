/**
 * Knowledge bases on GitHub (docs/knowledge-repos.md): the GitHub adapter against a mocked GitHub API (ETags and 304,
 * the compare API with renames and deletes, a tree GitHub cuts, a rate limit), a GitHub App's read-only token, the
 * repositories a sign-in sees, a github Intake end to end through the same sync as Gitea, and the signed push webhook.
 */
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memConnections, memState } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, ApiUsers, ConnectionService, GithubRateLimit, KbSync, KnowledgeTree, KnowledgeView, Operator, ScriptedModel,
  appListed, docsHostFor, githubAppReadToken, githubAvailable, githubCache, githubKbHost, kbSources, repositoriesView, type KbChange,
} from '../src/index.js';

// ---------------------------------------------------------------- a small GitHub: commits of files, the REST calls dop makes
const blob = (t: string) => createHash('sha1').update(`blob ${Buffer.byteLength(t)}\0${t}`).digest('hex');
const commitSha = (n: number) => createHash('sha1').update(`commit ${n}`).digest('hex');
interface Commit { sha: string; parent?: string; files: Record<string, string>; renames?: Record<string, string> }
function fakeGithub(repo = 'acme/handbook') {
  const commits = new Map<string, Commit>();
  const state = { head: '', truncated: false, limited: 0 as number, calls: [] as { path: string; status: number; inm?: string; auth: string; accept: string }[] };
  let n = 0;
  const push = (files: Record<string, string>, renames?: Record<string, string>, o: { parent?: string } = {}) => {
    const sha = commitSha(++n);
    commits.set(sha, { sha, ...(o.parent ?? state.head ? { parent: o.parent ?? state.head } : {}), files: { ...files }, ...(renames ? { renames } : {}) });
    state.head = sha;
    return sha;
  };
  const ancestors = (sha: string) => { const out = new Set<string>(); for (let c = commits.get(sha); c; c = c.parent ? commits.get(c.parent) : undefined) out.add(c.sha); return out; };
  const json = (b: unknown, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...h } });
  const base = `/repos/${repo}`;
  const handle = (path: string, h: Record<string, string>): Response => {
    if (state.limited) return new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(state.limited / 1000)) } });
    const u = new URL(`https://api.github.com${path}`);
    const p = decodeURIComponent(u.pathname);
    if (!p.startsWith(base)) return json({ message: 'Not Found' }, 404);
    const rest = p.slice(base.length);
    let m: RegExpExecArray | null;
    if ((m = /^\/commits\/(.+)$/.exec(rest))) {
      const sha = m[1] === 'HEAD' || m[1] === 'main' ? state.head : m[1]!;
      const etag = `"h-${sha}"`;
      if (h['If-None-Match'] === etag) return new Response(null, { status: 304, headers: { etag } });
      return new Response(sha, { status: 200, headers: { etag } });
    }
    if ((m = /^\/git\/trees\/([^?]+)$/.exec(rest))) {
      const id = m[1]!;
      const c = commits.get(id.split(':')[0]!);
      if (!c) return json({ message: 'Not Found' }, 404);
      const prefix = id.includes(':') ? id.split(':').slice(1).join(':') : '';
      if (u.searchParams.get('recursive') && !state.truncated) return json({ sha: id, tree: Object.entries(c.files).map(([path, t]) => ({ path, type: 'blob', sha: blob(t), size: Buffer.byteLength(t) })), truncated: false });
      if (u.searchParams.get('recursive')) return json({ sha: id, tree: [], truncated: true });
      // one folder: its files and its folders (a folder's id is <commit>:<prefix>)
      const kids = new Map<string, { path: string; type: string; sha: string; size?: number }>();
      for (const [path, t] of Object.entries(c.files)) {
        if (!path.startsWith(prefix)) continue;
        const r = path.slice(prefix.length);
        const i = r.indexOf('/');
        if (i < 0) kids.set(r, { path: r, type: 'blob', sha: blob(t), size: Buffer.byteLength(t) });
        else kids.set(r.slice(0, i), { path: r.slice(0, i), type: 'tree', sha: `${c.sha}:${prefix}${r.slice(0, i)}/` });
      }
      return json({ sha: id, tree: [...kids.values()] });
    }
    if ((m = /^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(rest))) {
      const a = commits.get(m[1]!), b = commits.get(m[2]!);
      if (!a || !b) return json({ message: 'Not Found' }, 404);
      if (!ancestors(b.sha).has(a.sha)) return json({ status: 'diverged', files: [] });
      if (a.sha === b.sha) return json({ status: 'identical', files: [] });
      const files: { filename: string; status: string; sha?: string; previous_filename?: string }[] = [];
      const renamed = b.renames ?? {};
      const from = new Set(Object.values(renamed));
      for (const [path, t] of Object.entries(b.files)) {
        if (renamed[path]) files.push({ filename: path, status: 'renamed', previous_filename: renamed[path], sha: blob(t) });
        else if (!(path in a.files)) files.push({ filename: path, status: 'added', sha: blob(t) });
        else if (a.files[path] !== t) files.push({ filename: path, status: 'modified', sha: blob(t) });
      }
      for (const path of Object.keys(a.files)) if (!(path in b.files) && !from.has(path)) files.push({ filename: path, status: 'removed', sha: blob(a.files[path]!) });
      return json({ status: 'ahead', files });
    }
    if ((m = /^\/git\/blobs\/([0-9a-f]+)$/.exec(rest))) {
      for (const c of commits.values()) for (const t of Object.values(c.files)) if (blob(t) === m[1]) return new Response(t, { status: 200 });
      return json({ message: 'Not Found' }, 404);
    }
    return json({ message: 'Not Found' }, 404);
  };
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    const path = String(url).replace('https://api.github.com', '');
    const r = handle(path, h);
    state.calls.push({ path, status: r.status, ...(h['If-None-Match'] ? { inm: h['If-None-Match'] } : {}), auth: h.Authorization ?? '', accept: h.Accept ?? '' });
    return r;
  };
  return { fetch, push, state, kinds: () => state.calls.map((c) => `${c.status} ${c.path.split('?')[0]!.replace(/[0-9a-f]{40}/g, '<sha>').replace(base, '')}`) };
}

const HANDBOOK: Record<string, string> = {
  'README.md': '# Acme handbook\n\nStart with [[Onboarding]].\n',
  'onboarding.md': '# Onboarding\n\nNew engineers get access on day one.\n',
  'notes/payments.md': '# Payments notes\n\nThe payments team owns invoices and the nightly export.\n',
  'runbooks/deploy.md': '---\nteam: platform\n---\n# Deploy\n\nDeploys roll out on Tuesdays.\n',
  'old/legacy.md': '# Legacy\n\nTo be removed.\n',
};

describe('the GitHub adapter (a mocked GitHub API)', () => {
  it('the head with an ETag: a branch that did not move is a 304 from the cache; the tree once, blobs raw', async () => {
    const g = fakeGithub();
    const c1 = g.push(HANDBOOK);
    const cache = githubCache();
    const host = githubKbHost({ token: async () => 'ghs_test', key: 'gh-read', cache, fetch: g.fetch });
    expect(await host.head('acme/handbook')).toBe(c1);
    expect(await host.head('acme/handbook')).toBe(c1);
    expect(g.state.calls.map((c) => [c.status, c.inm ?? ''])).toEqual([[200, ''], [304, `"h-${c1}"`]]);
    expect(g.state.calls[0]).toMatchObject({ auth: 'Bearer ghs_test', accept: 'application/vnd.github.sha' });
    const files = await host.list('acme/handbook', c1, '');
    expect(files.map((f) => f.path).sort()).toEqual(Object.keys(HANDBOOK).sort());
    expect(files.find((f) => f.path === 'README.md')!.sha).toBe(blob(HANDBOOK['README.md']!));
    expect((await host.read('acme/handbook', c1, files.find((f) => f.path === 'README.md')!)).toString()).toBe(HANDBOOK['README.md']);
    expect(g.state.calls.at(-1)!.accept).toBe('application/vnd.github.raw');
    // the same commit again: from memory, no call
    const before = g.state.calls.length;
    await host.list('acme/handbook', c1, '');
    expect(g.state.calls.length).toBe(before);
  });

  it('a moved branch: the compare API, with a rename (also with an edit), a delete and an edit; a force push lists the tree', async () => {
    const g = fakeGithub();
    const c1 = g.push(HANDBOOK);
    const host = githubKbHost({ token: async () => 't', key: 'k', cache: githubCache(), fetch: g.fetch });
    await host.list('acme/handbook', c1, '');
    const { 'old/legacy.md': _gone, 'notes/payments.md': moved, ...rest } = HANDBOOK;
    const c2 = g.push({ ...rest, 'onboarding.md': '# Onboarding\n\nAccess on day one, a laptop on day two.\n', 'teams/payments/notes.md': `${moved}\nEdited when it moved.\n` }, { 'teams/payments/notes.md': 'notes/payments.md' });
    g.state.calls.length = 0;
    const files = await host.list('acme/handbook', c2, '');
    expect(g.kinds()).toEqual(['200 /compare/<sha>...<sha>']);
    const by = new Map(files.map((f) => [f.path, f]));
    expect([...by.keys()].sort()).toEqual(['README.md', 'onboarding.md', 'runbooks/deploy.md', 'teams/payments/notes.md']);
    expect(by.get('teams/payments/notes.md')).toMatchObject({ from: 'notes/payments.md', sha: blob(`${moved}\nEdited when it moved.\n`) });
    expect(by.get('onboarding.md')!.sha).toBe(blob('# Onboarding\n\nAccess on day one, a laptop on day two.\n'));
    expect(by.get('README.md')!.sha).toBe(blob(HANDBOOK['README.md']!)); // unchanged: kept from the last listing
    // a force push: a commit that does not descend from the last one
    const c3 = g.push({ 'README.md': '# Rewritten\n' }, undefined, { parent: c1 });
    g.state.calls.length = 0;
    expect((await host.list('acme/handbook', c3, '')).map((f) => f.path)).toEqual(['README.md']);
    expect(g.kinds()).toEqual(['200 /compare/<sha>...<sha>', '200 /git/trees/<sha>']);
  });

  it('a tree GitHub cuts (truncated) is walked folder by folder; dot folders are not walked', async () => {
    const g = fakeGithub();
    const c1 = g.push({ ...HANDBOOK, '.obsidian/app.md': 'x' });
    g.state.truncated = true;
    const host = githubKbHost({ token: async () => 't', key: 'k', cache: githubCache(), fetch: g.fetch });
    const files = await host.list('acme/handbook', c1, '');
    expect(files.map((f) => f.path).sort()).toEqual(Object.keys(HANDBOOK).sort());
    expect(g.kinds().filter((k) => k.includes('trees')).length).toBe(5); // the cut answer, the root, notes/, runbooks/, old/
  });

  it('a rate limit stops every call of that sign-in until the time GitHub names; another sign-in goes on', async () => {
    const g = fakeGithub();
    const c1 = g.push(HANDBOOK);
    const cache = githubCache();
    let now = 1_000_000_000_000;
    const host = githubKbHost({ token: async () => 't', key: 'a', cache, fetch: g.fetch, now: () => now });
    g.state.limited = now + 600_000;
    const e = await host.head('acme/handbook').catch((x: Error) => x);
    expect(e).toBeInstanceOf(GithubRateLimit);
    expect((e as Error).message).toMatch(/GitHub rate limit reached: dop reads again after \d\d:\d\d UTC/);
    g.state.limited = 0;
    const calls = g.state.calls.length;
    await expect(host.head('acme/handbook')).rejects.toThrow(/rate limit/);
    expect(g.state.calls.length).toBe(calls); // not asked again
    expect(await githubKbHost({ token: async () => 't', key: 'b', cache, fetch: g.fetch, now: () => now }).head('acme/handbook')).toBe(c1);
    now += 601_000;
    expect(await host.head('acme/handbook')).toBe(c1);
    // retry-after (a secondary limit) counts too
    const r429 = async () => new Response('', { status: 429, headers: { 'retry-after': '30' } });
    await expect(githubKbHost({ token: async () => 't', key: 'c', cache, fetch: r429, now: () => now }).head('acme/handbook')).rejects.toBeInstanceOf(GithubRateLimit);
    expect(cache.blocked.get('c')).toBe(now + 30_000);
  });

  it('refusals say what to grant; a redirect is never followed', async () => {
    const answer = (status: number) => async () => new Response('', { status });
    const h = (status: number) => githubKbHost({ token: async () => 't', key: `k${status}`, cache: githubCache(), fetch: answer(status) });
    await expect(h(401).head('a/b')).rejects.toThrow('GitHub refused the token');
    await expect(h(403).head('a/b')).rejects.toThrow(/Contents: read/);
    await expect(h(404).head('a/b')).rejects.toThrow(/not found/);
    await expect(h(409).list('a/b', 'c'.repeat(40), '')).rejects.toThrow(/empty/);
    let init: RequestInit | undefined;
    await githubKbHost({ token: async () => 't', key: 'r', cache: githubCache(), fetch: async (_u, i) => { init = i; return new Response('f'.repeat(40)); } }).head('a/b');
    expect(init!.redirect).toBe('manual');
  });
});

describe('GitHub sign-ins', () => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('a GitHub App token for one repository with contents: read and metadata: read only; more is deleted and refused', async () => {
    const asked: { method: string; path: string; body?: unknown }[] = [];
    const app = (perms: Record<string, string>) => async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).replace('https://api.github.com', '');
      asked.push({ method: init?.method ?? 'GET', path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (path === '/repos/acme/handbook/installation') return new Response(JSON.stringify({ id: 77 }));
      if (path === '/app/installations/77/access_tokens') return new Response(JSON.stringify({ token: 'ghs_inst', expires_at: '2030-01-01T00:00:00Z', permissions: perms }), { status: 201 });
      return new Response(null, { status: 204 });
    };
    const t = await githubAppReadToken({ appId: 5, pem, repo: 'acme/handbook', fetch: app({ contents: 'read', metadata: 'read' }), now: Date.now });
    expect(t).toEqual({ token: 'ghs_inst', expiresAt: Date.parse('2030-01-01T00:00:00Z') });
    expect(asked[1]).toEqual({ method: 'POST', path: '/app/installations/77/access_tokens', body: { repositories: ['handbook'], permissions: { contents: 'read', metadata: 'read' } } });
    asked.length = 0;
    await expect(githubAppReadToken({ appId: 5, pem, repo: 'acme/handbook', fetch: app({ contents: 'write', metadata: 'read' }), now: Date.now })).rejects.toThrow(/more than read \(contents: write\): refused/);
    expect(asked.at(-1)).toMatchObject({ method: 'DELETE', path: '/installation/token' });
  });

  it('the repositories a token or an App sees, marked by the credential\'s list; the App\'s listing token is deleted', async () => {
    const user = async (url: string | URL | Request) => new Response(JSON.stringify(String(url).includes('page=1') ? [{ full_name: 'acme/handbook', private: true }, { full_name: 'acme/app' }, { full_name: 'x/../y' }] : []));
    expect(await githubAvailable({ kind: 'token', token: 't', repositories: ['acme/handbook'], fetch: user })).toEqual({ more: false, repos: [{ repo: 'acme/app', private: false, allowed: false }, { repo: 'acme/handbook', private: true, allowed: true }] });
    const asked: string[] = [];
    const inst = async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).replace('https://api.github.com', '');
      asked.push(`${init?.method ?? 'GET'} ${path}`);
      if (path === '/app/installations') return new Response(JSON.stringify([{ id: 9 }]));
      if (path.endsWith('/access_tokens')) return new Response(JSON.stringify({ token: 'ghs_list' }), { status: 201 });
      if (path.startsWith('/installation/repositories')) return new Response(JSON.stringify({ total_count: 2, repositories: [{ full_name: 'acme/wiki' }, { full_name: 'acme/handbook', private: true }] }));
      return new Response(null, { status: 204 });
    };
    expect((await githubAvailable({ kind: 'app', appId: 1, pem, repositories: ['hand*'], fetch: inst, now: Date.now })).repos.map((r) => [r.repo, r.allowed])).toEqual([['acme/handbook', true], ['acme/wiki', false]]);
    expect(asked).toEqual(['GET /app/installations', 'POST /app/installations/9/access_tokens', 'GET /installation/repositories?per_page=100&page=1', 'DELETE /installation/token']);
    expect([appListed(undefined, 'a/b'), appListed(['a/*'], 'a/b'), appListed(['b'], 'a/b'), appListed(['c'], 'a/b')]).toEqual([true, true, true, false]);
  });
});

// ---------------------------------------------------------------- a github Intake end to end
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const BASE = `${M} Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: p }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { environments: {}, approvers: { W1: [lead] } }
---
${M} ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
${M} Agent
metadata: { name: coordinator }
spec: { role: coordinator, model: m, instructions: c.md }
---
${M} Credential
metadata: { name: gh-read, workspace: acme }
spec: { type: github-token, source: { store: github } }
---
${M} Credential
metadata: { name: gitea-ro, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }
---
${M} OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company, title: Acme }
---
${M} OrgUnit
metadata: { name: platform, workspace: acme }
spec: { level: team, parent: acme-co, title: Platform }
---
${M} OrgUnit
metadata: { name: payments, workspace: acme }
spec: { level: team, parent: acme-co, title: Payments }
`;
const GH_INTAKE = (extra = '') => `${M} Intake
metadata: { name: github, workspace: acme }
spec:
  type: github
  credential: gh-read
  coordinator: coordinator
  repositories:
    - repository: acme/handbook
      as: handbook
      roles: [knowledge-base]${extra}
`;
function catalogueOf(intake: string) {
  const d = mkdtempSync(join(tmpdir(), 'dop-kbgh-'));
  writeFileSync(join(d, 'all.yaml'), `${BASE}---\n${intake}`);
  writeFileSync(join(d, 'c.md'), 'coordinate');
  return loadCatalogue(d);
}

describe('a github Intake: knowledge bases only, through the same sync as Gitea', () => {
  it('config: roles other than knowledge-base, a gitea credential, no repositories are refused; the row is GitHub, read only', () => {
    const ok = catalogueOf(GH_INTAKE());
    expect(ok.invalid.map((e) => e.errors.join())).toEqual([]);
    const bad = (x: string) => catalogueOf(x).invalid.flatMap((e) => e.errors);
    expect(bad(GH_INTAKE().replace('roles: [knowledge-base]', 'roles: [tickets, knowledge-base]'))).toEqual(['spec.repositories[0].roles: a github repository is read as a knowledge base only: roles [knowledge-base]']);
    expect(bad(GH_INTAKE().replace('credential: gh-read', 'credential: gitea-ro'))).toEqual(['spec.credential: "gitea-ro" is not a github-token or github-app credential']);
    expect(bad(`${M} Intake\nmetadata: { name: github, workspace: acme }\nspec: { type: github, credential: gh-read, coordinator: coordinator, repository: acme/x }`)).toEqual(['spec.repositories: a github intake lists the repositories it reads as knowledge bases']);
    // nothing of it runs as a ticket intake
    expect(ok.ofKind('Intake')).toEqual([]);
    const tree = new KnowledgeTree(ok, 'acme');
    expect(kbSources(ok, 'acme', tree)[0]).toMatchObject({ name: 'handbook', host: 'github', repo: 'github:acme/handbook', spec: { host: 'github', credential: 'gh-read' } });
    const v = repositoriesView({ catalogue: ok, workspace: 'acme', tree });
    expect(v.repos).toMatchObject([{ repo: 'acme/handbook', host: 'github', roles: ['knowledge-base'], access: 'read', accessWhy: 'read only (contents: read)', credential: 'gh-read', intake: { doc: 'github', as: 'handbook' } }]);
    expect(v.connections).toEqual([{ name: 'github', host: 'github', shared: false, credential: 'gh-read', repos: 1, single: false }]);
  });

  it('import, then a push: only the changed files through compare; a rename with an edit keeps a person\'s pick; deletes go; 304 when nothing moved', async () => {
    const cat = catalogueOf(GH_INTAKE());
    const store = memState();
    const know = store.knowledge('acme');
    const g = fakeGithub();
    g.push(HANDBOOK);
    const tokens: string[] = [];
    // the real wiring: docsHostFor with the connections' githubToken
    const hostFor = docsHostFor({ gitea: () => { throw new Error('no gitea'); }, forAgent: () => { throw new Error('not for GitHub'); }, githubToken: async (cred, repo) => { tokens.push(`${cred} ${repo}`); return 'ghp\x5ffixture'; } }, g.fetch);
    let now = 1_700_000_000_000;
    const kb = new KbSync({ know, store, catalogue: () => cat, workspace: 'acme', hostFor, now: () => now });
    const events: KbChange[] = [];
    kb.onChange((c) => events.push(c));
    const r1 = await kb.readNow('anna', 'handbook');
    expect(r1).toMatchObject({ ok: true, read: 5, files: 5, removed: 0 });
    expect(tokens[0]).toBe('gh-read acme/handbook');
    expect(g.kinds()).toEqual(['200 /commits/HEAD', '200 /git/trees/<sha>', ...Array(5).fill('200 /git/blobs/<sha>')]);
    expect(events[0]!.files.map((f) => [f.path, f.change])).toContainEqual(['notes/payments.md', 'added']);
    expect(kb.cards({ internal: true })[0]).toMatchObject({ name: 'handbook', host: 'github', repo: 'github:acme/handbook', files: 5, signed: false });
    // a person places the payments note
    kb.place('anna', { source: 'handbook', path: 'notes/payments.md', node: 'org:payments' }, { internal: true });

    // nothing moved: one conditional request, answered 304
    g.state.calls.length = 0;
    now += 16 * 60_000;
    const [r2] = await kb.tick();
    expect(r2).toMatchObject({ ok: true, read: 0 });
    expect(g.state.calls.map((c) => c.status)).toEqual([304]);

    // a push: an edit, a rename with an edit, a delete
    const { 'old/legacy.md': _gone, 'notes/payments.md': moved, ...rest } = HANDBOOK;
    g.push({ ...rest, 'onboarding.md': '# Onboarding\n\nAccess on day one, a laptop on day two.\n', 'teams/payments/notes.md': `${moved}\nEdited when it moved.\n` }, { 'teams/payments/notes.md': 'notes/payments.md' });
    g.state.calls.length = 0;
    events.length = 0;
    now += 16 * 60_000;
    const [r3] = await kb.tick();
    expect(r3).toMatchObject({ ok: true, read: 2, removed: 2, files: 4, renamed: [{ from: 'notes/payments.md', to: 'teams/payments/notes.md' }] });
    expect(g.kinds()).toEqual(['200 /commits/HEAD', '200 /compare/<sha>...<sha>', '200 /git/blobs/<sha>', '200 /git/blobs/<sha>']);
    expect(events[0]!.files.map((f) => [f.path, f.change, f.from ?? ''])).toEqual([['old/legacy.md', 'removed', ''], ['onboarding.md', 'changed', ''], ['teams/payments/notes.md', 'renamed', 'notes/payments.md']]);
    // the pick followed the rename
    expect(kb.files('handbook', { internal: true }).find((f) => f.path === 'teams/payments/notes.md')!.node).toBe('org:payments');
    expect(know.chunks({ service: '.kb:handbook', repo: 'github:acme/handbook', path: 'old/legacy.md', limit: 10 })).toEqual([]);
  });

  it('a secret in a GitHub file is flagged, not stored; a rate limit fails the read with the time and asks nothing more', async () => {
    const cat = catalogueOf(GH_INTAKE());
    const store = memState();
    const g = fakeGithub();
    const key = ['AKIA', 'Q3EXAMPLE7KEY9ZZ'].join('');
    g.push({ ...HANDBOOK, 'notes/aws.md': `# Old notes\n\nThe key was ${key}.\n` });
    let now = 1_700_000_000_000;
    const kb = new KbSync({ know: store.knowledge('acme'), store, catalogue: () => cat, workspace: 'acme', now: () => now,
      hostFor: docsHostFor({ gitea: () => { throw new Error(''); }, forAgent: () => { throw new Error(''); }, githubToken: async () => 't' }, g.fetch) });
    const r = await kb.readNow('anna', 'handbook');
    expect(r.flagged).toEqual([{ path: 'notes/aws.md', kinds: ['aws-access-key'], lines: [3] }]);
    expect(JSON.stringify(kb.cards({ internal: true }))).not.toContain(key);
    g.state.limited = Date.now() + 600_000;
    now += 16 * 60_000;
    const [bad] = await kb.tick();
    expect(bad).toMatchObject({ ok: false });
    expect(bad!.errors[0]).toMatch(/GitHub rate limit reached/);
    const n = g.state.calls.length;
    await kb.readNow('anna', 'handbook');
    expect(g.state.calls.length).toBe(n);
  });
});

// ---------------------------------------------------------------- the signed push webhook
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('the push webhook of a GitHub knowledge base with a webhook secret', () => {
  it('only a webhook signed with the secret (X-Hub-Signature-256, X-Gitea-Signature) rings; others are 401, another repository 404, a burst 429', async () => {
    const cat = catalogueOf(GH_INTAKE('\n      knowledge: { webhookSecret: handbook-hook }'));
    expect(cat.invalid.map((e) => e.errors.join())).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), 'dop-kbgh-api-'));
    const store = memState();
    const know = store.knowledge('acme');
    const conns = new ConnectionService({ connections: memConnections('acme', () => KEY), store, workspace: 'acme', catalogue: () => cat });
    const secret = 'a-very-long-webhook-secret-0123456789';
    conns.save({ name: 'handbook-hook', provider: 'webhook-secret', fields: { secret } }, 'anna', ['lead']);
    expect(() => conns.save({ name: 'short', provider: 'webhook-secret', fields: { secret: 'short' } }, 'anna', ['lead'])).toThrow(/16 characters/);
    const commit = { v: 'c'.repeat(40) };
    const kb = new KbSync({ know, store, catalogue: () => cat, workspace: 'acme', hostFor: () => ({ async head() { return commit.v; }, async list() { return [{ path: 'a.md', sha: 's1', size: 3 }]; }, async read() { return Buffer.from('# A'); } }) });
    await kb.readNow('anna', 'handbook');
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test' });
    api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens: new ApiTokens(join(dir, 't.json')), users: new ApiUsers(join(dir, 'u.json')), knowledge: new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme' }), kb, connections: conns } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const hook = async (body: unknown, h: Record<string, string> = {}) => {
      const raw = JSON.stringify(body);
      const r = await fetch(`http://127.0.0.1:${port}/api/hooks/knowledge/handbook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push', ...h }, body: raw });
      const t = await r.text();
      return { status: r.status, json: t ? JSON.parse(t) : null };
    };
    const sig = (body: unknown, s = secret) => createHmac('sha256', s).update(JSON.stringify(body)).digest('hex');
    const push = { ref: 'refs/heads/main', after: 'd'.repeat(40), repository: { full_name: 'acme/handbook' } };
    expect((await hook(push)).status).toBe(401);
    expect(kb.cards({ internal: true })[0]!.hook).toMatchObject({ ok: false, why: 'an unsigned webhook was refused: this knowledge base has a webhook secret' });
    expect((await hook(push, { 'X-Hub-Signature-256': `sha256=${sig(push, 'another-secret-of-some-length')}` })).status).toBe(401);
    expect((await hook(push, { 'X-Hub-Signature-256': 'sha256=zz' })).status).toBe(401);
    commit.v = 'd'.repeat(40);
    expect(await hook(push, { 'X-Hub-Signature-256': `sha256=${sig(push)}` })).toEqual({ status: 200, json: { ok: true, queued: true } });
    expect(kb.cards({ internal: true })[0]).toMatchObject({ signed: true, hook: { ok: true } });
    // Gitea's header, the bare hex
    expect((await hook(push, { 'X-Gitea-Signature': sig(push) })).status).toBe(200);
    // signed, but the payload of another repository: not found
    const other = { ...push, repository: { full_name: 'acme/other' } };
    expect((await hook(other, { 'X-Hub-Signature-256': `sha256=${sig(other)}` })).status).toBe(404);
    // a burst: 429
    let last = 0;
    for (let i = 0; i < 70 && last !== 429; i++) last = (await hook(push, { 'X-Hub-Signature-256': `sha256=${sig(push)}` })).status;
    expect(last).toBe(429);
    expect(store.auditOf(['knowledge.kb.hook'], { sinceMs: 0 }).some((r) => (r.data as { refused?: string }).refused)).toBe(true);
  });
});
const KEY = randomBytes(32);
