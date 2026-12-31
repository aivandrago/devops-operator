/**
 * GitHub as the host of a knowledge base in git (docs/knowledge-repos.md): the same DocsHost the Gitea adapter is, so
 * the knowledge-base sync (knowledge-repos.ts) has one code path for both. Read only, and frugal with the API:
 *
 * - The branch head with `If-None-Match`: when the branch did not move GitHub answers 304, which does not count
 *   against the rate limit. One request per interval.
 * - When it moved: the compare API from the commit listed last (only the files that changed, with renames and
 *   deletes), else the tree of the new commit (`git/trees?recursive=1`, walked folder by folder when GitHub cuts it).
 * - A file by its blob id (`git/blobs/{sha}`, raw), or by path at the commit (`contents/{path}?ref=`).
 * - A rate limit (403/429 with `x-ratelimit-remaining: 0` or `retry-after`) stops every call of that sign-in until
 *   the time GitHub names: the read fails with that time, nothing is retried in a loop.
 * - A GitHub App signs in with an installation token made for the one repository with `contents: read` and
 *   `metadata: read` only; a token that comes back with more is deleted and refused.
 */
import { appJwt } from './minters.js';
import type { DocsFetch, DocsFile, DocsHost } from './docs-sync.js';

const MAX_ANSWER = 16 * 1024 * 1024;
const API = 'https://api.github.com';
const VERSION = '2022-11-28';
/** The compare API lists at most this many files: at the limit the whole tree is listed instead. */
export const GH_COMPARE_MAX = 300;
/** A tree GitHub cuts (truncated) is walked folder by folder, at most this many requests. */
export const GH_TREE_WALK_MAX = 400;
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');

/** What the adapter keeps between reads (one per profile): ETags with their answers, the last listing per repository, rate limits. */
export interface GithubCache {
  etags: Map<string, { etag: string; body: Buffer }>;
  lists: Map<string, { commit: string; files: DocsFile[] }>;
  blocked: Map<string, number>;
  /** Installation tokens of GitHub Apps, by credential and repository (core only, never shown). */
  tokens: Map<string, { token: string; expiresAt: number }>;
}
export function githubCache(): GithubCache { return { etags: new Map(), lists: new Map(), blocked: new Map(), tokens: new Map() }; }
const bounded = <K, V>(m: Map<K, V>, k: K, v: V, max: number) => { m.delete(k); m.set(k, v); while (m.size > max) m.delete(m.keys().next().value as K); };

export class GithubRateLimit extends Error { constructor(readonly until: number) { super(`GitHub rate limit reached: dop reads again after ${new Date(until).toISOString().slice(11, 16)} UTC`); } }

async function bytes(r: Response): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of (r.body ?? []) as AsyncIterable<Uint8Array>) { n += c.length; if (n > MAX_ANSWER) throw new Error('the answer is larger than 16 MiB'); parts.push(Buffer.from(c)); }
  return Buffer.concat(parts);
}

/** The time a rate-limited answer names, or undefined when the answer is not a rate limit. */
export function rateLimitUntil(r: Pick<Response, 'status' | 'headers'>, now: number): number | undefined {
  if (r.status !== 403 && r.status !== 429) return undefined;
  const after = Number(r.headers.get('retry-after'));
  if (Number.isFinite(after) && after > 0) return now + Math.min(after, 3600) * 1000;
  if (r.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(r.headers.get('x-ratelimit-reset')) * 1000;
    return Number.isFinite(reset) && reset > now ? Math.min(reset, now + 3_600_000) : now + 60_000;
  }
  return r.status === 429 ? now + 60_000 : undefined;
}

export interface GithubCall {
  /** GET a path of the API: the bytes, from the ETag cache when GitHub answers 304. */
  get(path: string, accept: string, o?: { conditional?: boolean }): Promise<Buffer>;
}

/** The calls of one sign-in (`key`: the credential), with its ETags and its rate limit. */
export function githubCall(o: { token: () => Promise<string>; key: string; cache: GithubCache; fetch?: DocsFetch; api?: string; now?: () => number }): GithubCall {
  const f = o.fetch ?? ((u, i) => fetch(u, i));
  const api = o.api ?? API;
  const now = o.now ?? Date.now;
  return {
    async get(path, accept, c = {}) {
      const until = o.cache.blocked.get(o.key) ?? 0;
      if (until > now()) throw new GithubRateLimit(until);
      const url = `${api}${path}`;
      const ck = `${o.key}\n${accept}\n${url}`;
      const had = c.conditional ? o.cache.etags.get(ck) : undefined;
      const headers: Record<string, string> = { Authorization: `Bearer ${await o.token()}`, Accept: accept, 'X-GitHub-Api-Version': VERSION, 'User-Agent': 'devops-operator', ...(had ? { 'If-None-Match': had.etag } : {}) };
      let r: Response;
      // a redirect is refused: it would carry the token elsewhere
      try { r = await f(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) }); } catch { throw new Error('GitHub does not answer'); }
      if (r.status === 304 && had) { await r.body?.cancel(); bounded(o.cache.etags, ck, had, 500); return had.body; }
      if (r.ok) {
        const body = await bytes(r);
        const etag = r.headers.get('etag');
        if (c.conditional && etag) bounded(o.cache.etags, ck, { etag, body }, 500);
        return body;
      }
      await r.body?.cancel();
      const limit = rateLimitUntil(r, now());
      if (limit) { o.cache.blocked.set(o.key, limit); throw new GithubRateLimit(limit); }
      if (r.status === 401) throw new Error('GitHub refused the token');
      if (r.status === 403) throw new Error('GitHub refused this: the token cannot read the repository (it needs Contents: read)');
      if (r.status === 404) throw new Error('not found (or the token may not see it)');
      if (r.status === 409) throw new Error('the repository is empty');
      throw new Error(`GitHub answered ${r.status}`);
    },
  };
}

interface TreeEntry { path: string; type: string; sha: string; size?: number }
interface CompareFile { filename: string; status: string; sha?: string; previous_filename?: string }

/** A knowledge base's repository on GitHub: head, list and read by commit; read only. */
export function githubKbHost(o: { token: () => Promise<string>; key: string; cache: GithubCache; fetch?: DocsFetch; api?: string; now?: () => number }): DocsHost {
  const gh = githubCall(o);
  const json = async (path: string, conditional = false): Promise<any> => JSON.parse((await gh.get(path, 'application/vnd.github+json', { conditional })).toString('utf8'));
  const at = (repo: string) => `/repos/${enc(repo)}`;
  const tree = async (repo: string, commit: string): Promise<DocsFile[]> => {
    const b = (await json(`${at(repo)}/git/trees/${encodeURIComponent(commit)}?recursive=1`)) as { tree?: TreeEntry[]; truncated?: boolean };
    if (!b.truncated) return (b.tree ?? []).filter((x) => x.type === 'blob').map((x) => ({ path: x.path, sha: x.sha, size: x.size ?? 0 }));
    // too large for one answer: folder by folder
    const out: DocsFile[] = [];
    const todo: { sha: string; prefix: string }[] = [{ sha: commit, prefix: '' }];
    for (let n = 0; todo.length; n++) {
      if (n >= GH_TREE_WALK_MAX) throw new Error(`the tree of ${repo} is too large to list (more than ${GH_TREE_WALK_MAX} folders): narrow it with a folder`);
      const t = todo.shift()!;
      const x = (await json(`${at(repo)}/git/trees/${encodeURIComponent(t.sha)}`)) as { tree?: TreeEntry[] };
      for (const e of x.tree ?? []) {
        const p = `${t.prefix}${e.path}`;
        if (e.type === 'blob') out.push({ path: p, sha: e.sha, size: e.size ?? 0 });
        else if (e.type === 'tree' && !e.path.startsWith('.')) todo.push({ sha: e.sha, prefix: `${p}/` });
      }
    }
    return out;
  };
  /** The listing of the new commit from the last one and what the compare API says changed; undefined: list the tree. */
  const patched = async (repo: string, prev: { commit: string; files: DocsFile[] }, commit: string): Promise<DocsFile[] | undefined> => {
    let b: { status?: string; files?: CompareFile[] };
    try { b = (await json(`${at(repo)}/compare/${encodeURIComponent(prev.commit)}...${encodeURIComponent(commit)}?per_page=100`)) as typeof b; } catch (e) {
      if (e instanceof GithubRateLimit) throw e;
      return undefined; // the old commit is gone (a force push): the tree
    }
    // not a fast-forward (a force push, a branch moved back), or more files than the API lists: the tree
    if (b.status !== 'ahead' && b.status !== 'identical') return undefined;
    const files = b.files ?? [];
    if (files.length >= GH_COMPARE_MAX) return undefined;
    const m = new Map(prev.files.map((x) => [x.path, { path: x.path, ...(x.sha ? { sha: x.sha } : {}), size: x.size }]));
    for (const x of files) {
      if (x.status === 'removed') { m.delete(x.filename); continue; }
      if (x.status === 'unchanged') continue;
      if (!x.sha || !/^[0-9a-f]{40,64}$/.test(x.sha)) return undefined; // a submodule or an odd entry: the tree says it right
      if (x.status === 'renamed' && x.previous_filename) m.delete(x.previous_filename);
      // the compare API gives no size: the sync checks the size of what it reads
      m.set(x.filename, { path: x.filename, sha: x.sha, size: 0, ...(x.status === 'renamed' && x.previous_filename ? { from: x.previous_filename } : {}) });
    }
    return [...m.values()];
  };
  return {
    async head(repo, ref) {
      const sha = (await gh.get(`${at(repo)}/commits/${encodeURIComponent(ref ?? 'HEAD')}`, 'application/vnd.github.sha', { conditional: true })).toString('utf8').trim();
      if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`${repo} has no commit${ref ? ` at ${ref}` : ''}`);
      return sha;
    },
    async list(repo, commit) {
      const lk = `${o.key}\n${repo.toLowerCase()}`;
      const prev = o.cache.lists.get(lk);
      if (prev?.commit === commit) return prev.files.map((x) => ({ ...x }));
      const files = (prev ? await patched(repo, prev, commit) : undefined) ?? await tree(repo, commit);
      // what the next read compares from (without the rename marks: they are of this change only)
      bounded(o.cache.lists, lk, { commit, files: files.map(({ from: _f, ...x }) => x) }, 50);
      return files;
    },
    async read(repo, commit, file) {
      if (file.sha) return gh.get(`${at(repo)}/git/blobs/${encodeURIComponent(file.sha)}`, 'application/vnd.github.raw');
      return gh.get(`${at(repo)}/contents/${enc(file.path)}?ref=${encodeURIComponent(commit)}`, 'application/vnd.github.raw');
    },
  };
}

// ---------------------------------------------------------------- sign-ins
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
/** A GitHub App credential's repository entry (`name`, `owner/name`, a `*` glob) against an `owner/name`. */
export function appListed(list: string[] | undefined, repo: string): boolean {
  if (!list?.length) return true;
  const r = repo.toLowerCase();
  const re = (x: string) => new RegExp(`^${x.split('*').map((y) => y.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return list.some((p) => { const l = p.toLowerCase(); return l.includes('/') ? re(l).test(r) : re(l).test(r.split('/')[1] ?? r); });
}

async function appCall(f: Fetch, api: string, method: string, path: string, auth: string, body?: unknown): Promise<any> {
  const r = await f(`${api}${path}`, {
    method, redirect: 'manual', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: auth, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': VERSION, 'User-Agent': 'devops-operator', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!r.ok) {
    await r.body?.cancel();
    if (r.status === 404 && /\/installation$/.test(path)) throw new Error(`the GitHub App is not installed on ${path.split('/').slice(2, 4).join('/')}`);
    if (r.status === 422 && /access_tokens$/.test(path)) throw new Error('the GitHub App may not read contents there: give it the permission Contents: read (and Metadata: read)');
    throw new Error(`GitHub ${method} ${path.replace(/\?.*$/, '')}: HTTP ${r.status}`);
  }
  return r.status === 204 ? undefined : r.json();
}

/**
 * An installation token of a GitHub App for one repository, read only (`contents: read`, `metadata: read`): the one
 * a knowledge base is read with. A token that comes back with any other permission is deleted at once and refused.
 */
export async function githubAppReadToken(o: { appId: number; pem: string; installationId?: number; repo: string; fetch: Fetch; api?: string; now: () => number }): Promise<{ token: string; expiresAt: number }> {
  const api = o.api ?? API;
  const jwt = `Bearer ${appJwt(o.appId, o.pem, o.now())}`;
  const [owner, name] = o.repo.split('/') as [string, string];
  const inst = o.installationId ?? Number(((await appCall(o.fetch, api, 'GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`, jwt)) as { id?: number }).id);
  if (!inst) throw new Error(`the GitHub App is not installed on ${o.repo}`);
  const t = (await appCall(o.fetch, api, 'POST', `/app/installations/${inst}/access_tokens`, jwt, { repositories: [name], permissions: { contents: 'read', metadata: 'read' } })) as { token: string; expires_at: string; permissions?: Record<string, string> };
  const more = Object.entries(t.permissions ?? {}).filter(([, v]) => v !== 'read');
  if (more.length) {
    await appCall(o.fetch, api, 'DELETE', '/installation/token', `token ${t.token}`).catch(() => undefined);
    throw new Error(`GitHub gave the App token more than read (${more.map(([k, v]) => `${k}: ${v}`).join(', ')}): refused; dop reads a knowledge base with Contents: read only`);
  }
  return { token: t.token, expiresAt: Date.parse(t.expires_at) || o.now() + 3_000_000 };
}

export interface GithubRepoChoice { repo: string; private: boolean; allowed: boolean }

/**
 * The repositories a GitHub sign-in can see, names only, to pick from: a token's (`/user/repos`), or a GitHub App's
 * installation (`/installation/repositories` with a metadata-only token deleted right after). At most 1 000.
 */
export async function githubAvailable(o: { kind: 'token'; token: string; repositories?: string[]; fetch: Fetch; api?: string } | { kind: 'app'; appId: number; pem: string; installationId?: number; repositories?: string[]; fetch: Fetch; api?: string; now: () => number }): Promise<{ repos: GithubRepoChoice[]; more: boolean }> {
  const api = o.api ?? API;
  const out: GithubRepoChoice[] = [];
  let more = false;
  const take = (xs: { full_name?: unknown; private?: unknown }[]) => {
    for (const x of xs) {
      const n = typeof x.full_name === 'string' ? x.full_name : '';
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(n) || n.split('/').some((p) => /^\.+$/.test(p))) continue;
      out.push({ repo: n, private: x.private === true, allowed: appListed(o.repositories, n) });
    }
  };
  if (o.kind === 'token') {
    for (let page = 1; page <= 10; page++) {
      const got = (await appCall(o.fetch, api, 'GET', `/user/repos?per_page=100&sort=full_name&page=${page}`, `Bearer ${o.token}`)) as { full_name?: unknown; private?: unknown }[];
      take(Array.isArray(got) ? got : []);
      if (!Array.isArray(got) || got.length < 100) break;
      if (page === 10) more = true;
    }
  } else {
    const jwt = `Bearer ${appJwt(o.appId, o.pem, o.now())}`;
    let inst = o.installationId;
    if (!inst) {
      const all = (await appCall(o.fetch, api, 'GET', '/app/installations', jwt)) as { id: number }[];
      if (all.length !== 1) throw new Error(`the App has ${all.length} installations: set installationId on the credential`);
      inst = all[0]!.id;
    }
    const tmp = (await appCall(o.fetch, api, 'POST', `/app/installations/${inst}/access_tokens`, jwt, { permissions: { metadata: 'read' } })) as { token: string };
    try {
      for (let page = 1; page <= 10; page++) {
        const r = (await appCall(o.fetch, api, 'GET', `/installation/repositories?per_page=100&page=${page}`, `token ${tmp.token}`)) as { total_count?: number; repositories?: { full_name?: unknown; private?: unknown }[] };
        const xs = r.repositories ?? [];
        take(xs);
        if (xs.length < 100 || out.length >= (r.total_count ?? 0)) break;
        if (page === 10) more = true;
      }
    } finally { await appCall(o.fetch, api, 'DELETE', '/installation/token', `token ${tmp.token}`).catch(() => undefined); }
  }
  return { repos: out.sort((a, b) => a.repo.localeCompare(b.repo)), more };
}
