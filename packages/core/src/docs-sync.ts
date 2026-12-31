/**
 * The docs import (SPEC §5.6.3): the Markdown files of each Service repository's docs folder become chunks on the
 * service's node of the knowledge tree. Code, no model:
 *
 * - On a schedule (Service spec.docs.every, default 1 h), like the pollers. One look at the branch head per repository;
 *   nothing more when the commit did not change. Otherwise the file list, and only the files whose blob changed.
 * - Size caps (files per repository, KiB per file), binary and credential-looking files skipped, every text redacted
 *   before it is stored. What was skipped and why is shown per repository.
 * - Read through the profile's own connections (Gitea, GitHub, Bitbucket); the token stays in core.
 */
import type { Catalogue, Service } from '@devops-operator/resources';
import { sha256, type KnowledgeStore, type RepoSync } from '@devops-operator/state';
import { makeRedactor } from './redact.js';
import { SECRET_FILE } from './outputs.js';
import { repoAllowed } from './gitea.js';
import { parseBitbucketRoot } from './minters.js';
import { KnowledgeTree, repoKey } from './knowledge.js';
import type { PollerSink } from './pollers.js';
import { teamChunks, teamPrefixes, teamRepos } from './team-repos.js';
import { githubCache, githubKbHost } from './github-kb.js';

export type RepoSpec = NonNullable<Service['spec']['repos']>[number];
export type DocsFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** One file of a repository listing. `sha` is the blob id when the host has one (Gitea, GitHub). */
export interface DocsFile {
  path: string; sha?: string; size: number;
  /** The old path, when the host itself reported the file as renamed (GitHub's compare API). */
  from?: string;
}

/** What the import needs from a code host. Read only. */
export interface DocsHost {
  /** The commit the docs are read at (the ref, or the default branch). */
  head(repo: string, ref?: string): Promise<string>;
  /** Every file under the folder at that commit. */
  list(repo: string, commit: string, prefix: string): Promise<DocsFile[]>;
  read(repo: string, commit: string, f: DocsFile): Promise<Buffer>;
}

export const DOCS_DEFAULTS = { everyMs: 3_600_000, maxFiles: 300, maxFileKb: 256 };
const MAX_ANSWER = 16 * 1024 * 1024;

async function answer(f: DocsFetch, url: string, headers: Record<string, string>, what: string): Promise<Response> {
  let r: Response;
  // a redirect is refused: it would carry the token elsewhere
  try { r = await f(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) }); } catch { throw new Error(`${what} does not answer`); }
  if (r.ok) return r;
  await r.body?.cancel();
  if (r.status === 401) throw new Error(`${what} refused the token`);
  if (r.status === 403) throw new Error(`${what} refused this: the token cannot read the repository`);
  if (r.status === 404) throw new Error('not found (or the token may not see it)');
  throw new Error(`${what} answered ${r.status}`);
}
async function bytes(r: Response): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of (r.body ?? []) as AsyncIterable<Uint8Array>) { n += c.length; if (n > MAX_ANSWER) throw new Error('the answer is larger than 16 MiB'); parts.push(Buffer.from(c)); }
  return Buffer.concat(parts);
}
const json = async (r: Response): Promise<any> => JSON.parse((await bytes(r)).toString('utf8'));
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');

/** Gitea: commits, git/trees (paged), git/blobs. */
export function giteaDocs(l: { url: string; token: string; repositories: string[] }, f: DocsFetch = (u, i) => fetch(u, i)): DocsHost {
  const h = { Authorization: `token ${l.token}`, Accept: 'application/json' };
  const at = (repo: string) => { if (!repoAllowed(l.repositories, repo)) throw new Error(`${repo} is not in the repositories of the credential`); return `${l.url}/api/v1/repos/${enc(repo)}`; };
  return {
    async head(repo, ref) {
      const q = new URLSearchParams({ limit: '1', stat: 'false', files: 'false', verification: 'false', ...(ref ? { sha: ref } : {}) });
      const list = (await json(await answer(f, `${at(repo)}/commits?${q.toString()}`, h, 'Gitea'))) as { sha?: string }[];
      if (!list[0]?.sha) throw new Error(`${repo} has no commit${ref ? ` at ${ref}` : ''}`);
      return list[0].sha;
    },
    async list(repo, commit) {
      const out: DocsFile[] = [];
      for (let page = 1; page <= 50; page++) {
        const b = (await json(await answer(f, `${at(repo)}/git/trees/${encodeURIComponent(commit)}?recursive=true&per_page=1000&page=${page}`, h, 'Gitea'))) as { tree?: { path: string; type: string; sha: string; size?: number }[]; truncated?: boolean };
        for (const x of b.tree ?? []) if (x.type === 'blob') out.push({ path: x.path, sha: x.sha, size: x.size ?? 0 });
        if (!b.truncated) break;
      }
      return out;
    },
    async read(repo, _commit, file) {
      const b = (await json(await answer(f, `${at(repo)}/git/blobs/${encodeURIComponent(file.sha!)}`, h, 'Gitea'))) as { content?: string };
      return Buffer.from(String(b.content ?? ''), 'base64');
    },
  };
}

/** GitHub: commits/{ref}, git/trees?recursive=1, git/blobs. */
export function githubDocs(token: string, f: DocsFetch = (u, i) => fetch(u, i), api = 'https://api.github.com'): DocsHost {
  const h = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const at = (repo: string) => `${api}/repos/${enc(repo)}`;
  return {
    async head(repo, ref) { return String(((await json(await answer(f, `${at(repo)}/commits/${encodeURIComponent(ref ?? 'HEAD')}`, h, 'GitHub'))) as { sha: string }).sha); },
    async list(repo, commit) {
      const b = (await json(await answer(f, `${at(repo)}/git/trees/${encodeURIComponent(commit)}?recursive=1`, h, 'GitHub'))) as { tree?: { path: string; type: string; sha: string; size?: number }[] };
      return (b.tree ?? []).filter((x) => x.type === 'blob').map((x) => ({ path: x.path, sha: x.sha, size: x.size ?? 0 }));
    },
    async read(repo, _commit, file) {
      const b = (await json(await answer(f, `${at(repo)}/git/blobs/${encodeURIComponent(file.sha!)}`, h, 'GitHub'))) as { content?: string };
      return Buffer.from(String(b.content ?? ''), 'base64');
    },
  };
}

/** Bitbucket Cloud: commits, src listing (paged), raw files. It has no blob id: files are compared by content. */
export function bitbucketDocs(root: string, f: DocsFetch = (u, i) => fetch(u, i), api = 'https://api.bitbucket.org/2.0'): DocsHost {
  const { email, token } = parseBitbucketRoot(root);
  const h = { Authorization: email ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}`, Accept: 'application/json' };
  const at = (repo: string) => `${api}/repositories/${enc(repo)}`;
  return {
    async head(repo, ref) {
      let r = ref;
      if (!r) r = String(((await json(await answer(f, at(repo), h, 'Bitbucket'))) as { mainbranch?: { name?: string } }).mainbranch?.name ?? 'main');
      const b = (await json(await answer(f, `${at(repo)}/commits/${encodeURIComponent(r)}?pagelen=1`, h, 'Bitbucket'))) as { values?: { hash: string }[] };
      if (!b.values?.[0]?.hash) throw new Error(`${repo} has no commit at ${r}`);
      return b.values[0].hash;
    },
    async list(repo, commit, prefix) {
      const out: DocsFile[] = [];
      let url: string | undefined = `${at(repo)}/src/${encodeURIComponent(commit)}/${enc(prefix.replace(/\/$/, ''))}${prefix ? '/' : ''}?max_depth=10&pagelen=100`;
      for (let i = 0; url && i < 50; i++) {
        if (!url.startsWith(api)) throw new Error('Bitbucket sent a next page on another address');
        const b = (await json(await answer(f, url, h, 'Bitbucket'))) as { values?: { type: string; path: string; size?: number }[]; next?: string };
        for (const x of b.values ?? []) if (x.type === 'commit_file') out.push({ path: x.path, size: x.size ?? 0 });
        url = b.next;
      }
      return out;
    },
    async read(repo, commit, file) { return bytes(await answer(f, `${at(repo)}/src/${encodeURIComponent(commit)}/${enc(file.path)}`, { ...h, Accept: 'text/plain' }, 'Bitbucket')); },
  };
}

// ---------------------------------------------------------------- chunking
export interface Chunk { heading: string; text: string }

/**
 * Markdown cut by its headings into chunks of about 300 to 800 tokens (1200 to 3200 characters). A small section is
 * joined to the next, a large one is cut at paragraphs. Headings inside code blocks are text; front matter is dropped.
 */
export function chunkMarkdown(md: string, o: { min?: number; max?: number } = {}): Chunk[] {
  const min = o.min ?? 1200;
  const max = o.max ?? 3200;
  const lines = md.replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '').split('\n');
  const sections: { path: string[]; head?: string; body: string[] }[] = [{ path: [], body: [] }];
  const stack: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const fm = /^\s*(```|~~~)/.exec(line);
    if (fm) fence = fence ? (line.trim().startsWith(fence) ? undefined : fence) : fm[1];
    const hm = fence || fm ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      const level = hm[1]!.length;
      stack.length = Math.min(stack.length, level - 1);
      while (stack.length < level - 1) stack.push('');
      stack.push(hm[2]!.trim());
      sections.push({ path: stack.filter(Boolean), head: line.trim(), body: [] });
    } else sections.at(-1)!.body.push(line);
  }
  const pieces: Chunk[] = [];
  const cut = (heading: string, text: string) => {
    if (text.length <= max) { pieces.push({ heading, text }); return; }
    let cur = '';
    for (const para of text.split(/\n{2,}/)) {
      if (cur && cur.length + para.length + 2 > max) { pieces.push({ heading, text: cur }); cur = ''; }
      if (para.length > max) { for (let i = 0; i < para.length; i += max) pieces.push({ heading, text: para.slice(i, i + max) }); continue; }
      cur = cur ? `${cur}\n\n${para}` : para;
    }
    if (cur) pieces.push({ heading, text: cur });
  };
  let acc: { heading: string; text: string } | undefined;
  for (const s of sections) {
    const body = s.body.join('\n').trim();
    if (!body) continue;
    const heading = s.path.join(' > ');
    if (!acc) { acc = { heading, text: body }; continue; }
    // join a small piece with the next section (keeping that section's heading line in the text)
    const next = `${s.head ?? ''}\n${body}`.trim();
    if (acc.text.length < min && acc.text.length + next.length + 2 <= max) { acc.text = `${acc.text}\n\n${next}`; continue; }
    cut(acc.heading, acc.text);
    acc = { heading, text: body };
  }
  if (acc) cut(acc.heading, acc.text);
  return pieces.filter((p) => p.text.trim());
}

// ---------------------------------------------------------------- sync
export interface SyncLimits { maxFiles: number; maxFileKb: number }

/** Import the docs of one repository of a service: only what changed since the last import. */
export async function syncRepo(o: {
  know: KnowledgeStore; service: string; spec: RepoSpec; host: DocsHost; limits: SyncLimits; now: () => number; force?: boolean; redact?: (s: string) => string;
  /** Only files under these folders (a team repository's .dop/memory/ and .dop/skills/); default the docs folder. */
  prefixes?: string[];
  /** How a file becomes chunks; default cut by its headings. A note is shown with the file, as a skip is. */
  chunker?: (path: string, text: string) => { chunks: { heading: string; text: string; node?: string }[]; note?: string };
}): Promise<RepoSync> {
  const repo = repoKey(o.spec.host, o.spec.repo);
  const prev = o.know.repos(o.service).find((r) => r.repo === repo);
  const redact = o.redact ?? makeRedactor();
  const base: RepoSync = { service: o.service, repo, at: o.now(), ok: true, files: 0, chunks: 0, skipped: [], errors: [] };
  let commit: string;
  try { commit = await o.host.head(o.spec.repo, o.spec.ref); } catch (e) {
    const s = { ...base, ...(prev?.commit ? { commit: prev.commit } : {}), ok: false, files: prev?.files ?? 0, chunks: prev?.chunks ?? 0, skipped: prev?.skipped ?? [], errors: [redact((e as Error).message)] };
    o.know.setRepo(s);
    return s;
  }
  if (prev?.ok && prev.commit === commit && !o.force) {
    const s = { ...prev, at: o.now() };
    o.know.setRepo(s);
    return s;
  }
  const prefix = o.spec.docsPath;
  let listed: DocsFile[];
  try { listed = await o.host.list(o.spec.repo, commit, prefix); } catch (e) {
    const s = { ...base, ...(prev?.commit ? { commit: prev.commit } : {}), ok: false, files: prev?.files ?? 0, chunks: prev?.chunks ?? 0, skipped: [], errors: [redact((e as Error).message)] };
    o.know.setRepo(s);
    return s;
  }
  const skipped: RepoSync['skipped'] = [];
  const under = o.prefixes ?? [prefix];
  const md = listed.filter((x) => under.some((p) => x.path.startsWith(p)) && /\.(md|markdown)$/i.test(x.path)).sort((a, b) => a.path.localeCompare(b.path));
  const keep: DocsFile[] = [];
  for (const x of md) {
    if (SECRET_FILE.test(x.path)) skipped.push({ path: x.path, why: 'looks like a file with credentials' });
    else if (x.size > o.limits.maxFileKb * 1024) skipped.push({ path: x.path, why: `larger than ${o.limits.maxFileKb} KiB` });
    else if (keep.length >= o.limits.maxFiles) skipped.push({ path: x.path, why: `over the limit of ${o.limits.maxFiles} files` });
    else keep.push(x);
  }
  const have = o.know.files(o.service, repo);
  const errors: string[] = [];
  for (const f of keep) {
    const old = have.get(f.path);
    if (f.sha && old?.sha === f.sha) continue;
    try {
      const raw = await o.host.read(o.spec.repo, commit, f);
      if (raw.length > o.limits.maxFileKb * 1024) { skipped.push({ path: f.path, why: `larger than ${o.limits.maxFileKb} KiB` }); o.know.removeFile(o.service, repo, f.path); continue; }
      if (raw.subarray(0, 8000).includes(0)) { skipped.push({ path: f.path, why: 'binary' }); o.know.removeFile(o.service, repo, f.path); continue; }
      const text = redact(raw.toString('utf8'));
      const sha = f.sha ?? sha256(text);
      if (!f.sha && old?.sha === sha) continue;
      const cut: { chunks: { heading: string; text: string; node?: string }[]; note?: string } = o.chunker ? o.chunker(f.path, text) : { chunks: chunkMarkdown(text) };
      if (cut.note) skipped.push({ path: f.path, why: cut.note });
      o.know.putFile({ service: o.service, repo, path: f.path, sha, commit, bytes: raw.length, chunks: cut.chunks });
    } catch (e) { errors.push(`${f.path}: ${redact((e as Error).message)}`); }
  }
  const kept = new Set(keep.map((f) => f.path));
  for (const p of have.keys()) if (!kept.has(p)) o.know.removeFile(o.service, repo, p);
  o.know.touchFiles(o.service, repo, commit);
  const files = o.know.files(o.service, repo);
  const s: RepoSync = { ...base, commit, ok: !errors.length, files: files.size, chunks: [...files.values()].reduce((n, x) => n + x.chunks, 0), skipped, errors };
  o.know.setRepo(s);
  return s;
}

const DUR = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const ms = (d: string | undefined, dflt: number) => { const m = /^(\d+)(s|m|h|d)$/.exec(d ?? ''); return m ? Number(m[1]) * DUR[m[2] as keyof typeof DUR] : dflt; };

/** Reads a repository's code host with the profile's connection; throws when it has none. */
export type DocsHostFor = (spec: RepoSpec) => DocsHost;

/**
 * The docs import of one profile, run by the core loop on every tick: each repository when its interval is up. A
 * repository that left its Service is forgotten (its chunks go).
 */
export class DocsSync {
  private running = false;
  /** Run now (SPEC §11.1.2): the next tick looks at every repository. */
  private forceNext = false;
  constructor(private readonly o: { know: KnowledgeStore; catalogue: () => Catalogue; workspace: string; hostFor: DocsHostFor; pollers?: PollerSink; now?: () => number; log?: (s: string) => void }) {}

  private get now(): number { return (this.o.now ?? Date.now)(); }

  /** The code host of a Service repository, signed in with this profile's credential: read only (also for Suggest with AI). */
  host(spec: RepoSpec): DocsHost { return this.o.hostFor(spec); }

  /** The repositories of this profile's services, and its teams' knowledge and skills repositories (SPEC §5.20.4). */
  repos(): { service: string; spec: RepoSpec; limits: SyncLimits; everyMs: number; team?: { owner?: string; roles: string[] } }[] {
    const tree = new KnowledgeTree(this.o.catalogue(), this.o.workspace);
    const out: { service: string; spec: RepoSpec; limits: SyncLimits; everyMs: number; team?: { owner?: string; roles: string[] } }[] = [];
    for (const t of teamRepos(this.o.catalogue(), this.o.workspace, tree, { maxFiles: DOCS_DEFAULTS.maxFiles, maxFileKb: DOCS_DEFAULTS.maxFileKb })) {
      out.push({ service: t.key, spec: t.spec, limits: t.limits, everyMs: DOCS_DEFAULTS.everyMs, team: { ...(t.owner ? { owner: t.owner } : {}), roles: t.roles } });
    }
    for (const [service, s] of tree.services) {
      for (const spec of s.repos ?? []) {
        if (spec.sync === false) continue;
        out.push({ service, spec, everyMs: ms(s.docs?.every, DOCS_DEFAULTS.everyMs), limits: { maxFiles: s.docs?.maxFiles ?? DOCS_DEFAULTS.maxFiles, maxFileKb: s.docs?.maxFileKb ?? DOCS_DEFAULTS.maxFileKb } });
      }
    }
    return out;
  }

  private register(n: number): void {
    // shown on the Pollers page only once a Service lists a repository
    if (!n) return;
    this.o.pollers?.register({
      id: 'sync:docs', name: 'Docs import', service: 'code hosts', kind: 'sync', unit: 'file', everyMs: DOCS_DEFAULTS.everyMs, every: 'per service (spec.docs.every, 1 h by default); one look at the branch when nothing changed',
      link: { href: '#knowledge', label: 'Knowledge' }, perItem: 'none', perRun: 'look',
      // Run now: every repository is looked at in the next tick, whatever its interval
      runNow: () => { this.forceNext = true; },
      state: () => (n ? { on: true } : { on: false, why: 'no Service lists a repository, and no repository has the role knowledge or skills' }),
      does: "Reads the Markdown files of each Service repository's docs folder and cuts them into chunks on the service's node of the knowledge tree. Only files whose content changed are read again.",
      saves: 'An agent would read the docs folder with tools in every task; here a step gets only the chunks that fit its ticket.',
      calls: [{ method: 'GET', path: '/repos/{owner}/{repo}/commits?sha={ref}', note: 'the head commit, every interval' }, { method: 'GET', path: '/repos/{owner}/{repo}/git/trees/{commit}?recursive', note: 'only when the commit changed' }, { method: 'GET', path: '/repos/{owner}/{repo}/git/blobs/{sha}', note: 'only the files that changed' }],
    });
  }

  /** Import what is due (or everything of one service, `force`). */
  async tick(o: { service?: string; force?: boolean } = {}): Promise<{ synced: RepoSync[]; errors: string[] }> {
    const all = this.repos();
    this.register(all.length);
    if (this.running) return { synced: [], errors: [] };
    this.running = true;
    if (this.forceNext) { this.forceNext = false; o = { ...o, force: true }; }
    const out = { synced: [] as RepoSync[], errors: [] as string[] };
    try {
      // forget the repositories no Service lists any more
      const live = new Set(all.map((r) => `${r.service}\n${repoKey(r.spec.host, r.spec.repo)}`));
      // (a knowledge base's files are its own sync's: knowledge-repos.ts forgets them)
      for (const r of this.o.know.repos()) if (!r.service.startsWith('.kb:') && !live.has(`${r.service}\n${r.repo}`)) this.o.know.dropRepo(r.service, r.repo);
      const last = new Map(this.o.know.repos().map((r) => [`${r.service}\n${r.repo}`, r.at]));
      for (const r of all) {
        if (o.service && r.service !== o.service) continue;
        const k = `${r.service}\n${repoKey(r.spec.host, r.spec.repo)}`;
        if (!o.force && this.now < (last.get(k) ?? 0) + r.everyMs) continue;
        const t0 = this.now;
        let host: DocsHost;
        try { host = this.o.hostFor(r.spec); } catch (e) {
          const s: RepoSync = { service: r.service, repo: repoKey(r.spec.host, r.spec.repo), at: this.now, ok: false, files: 0, chunks: 0, skipped: [], errors: [(e as Error).message] };
          this.o.know.setRepo(s);
          out.synced.push(s); out.errors.push(`${r.service} ${r.spec.repo}: ${s.errors[0]}`);
          this.o.pollers?.report('sync:docs', { ok: false, error: `${r.spec.repo}: ${s.errors[0]}` });
          continue;
        }
        const team = r.team;
        const tree = team ? new KnowledgeTree(this.o.catalogue(), this.o.workspace) : undefined;
        const s = await syncRepo({
          know: this.o.know, service: r.service, spec: r.spec, host, limits: r.limits, now: () => this.now, ...(o.force ? { force: true } : {}),
          ...(team ? { prefixes: teamPrefixes(team.roles), chunker: (path: string, text: string) => teamChunks(path, text, team.owner, (n) => tree!.has(n)) } : {}),
        });
        out.synced.push(s);
        if (!s.ok) out.errors.push(`${r.service} ${r.spec.repo}: ${s.errors[0]}`);
        this.o.pollers?.report('sync:docs', { ok: s.ok, read: s.files, byCode: s.files, ms: this.now - t0, ...(s.ok ? {} : { error: `${r.spec.repo}: ${s.errors[0]}` }) });
      }
    } finally { this.running = false; }
    return out;
  }
}

/**
 * The code host of a Service repository or a knowledge base, signed in with the profile's connection of its
 * Credential. GitHub, when the connections can sign in for one repository (`githubToken`: a token, or a GitHub App's
 * read-only installation token), is read with ETags and the compare API (github-kb.ts); the cache lives as long as
 * this function.
 */
export function docsHostFor(c: { gitea(credential: string, usedFor: string): { url: string; token: string; repositories: string[] }; forAgent(credential: string, usedFor: string): { value: string }; githubToken?(credential: string, repo: string, usedFor: string): Promise<string> }, fetchLike?: DocsFetch): DocsHostFor {
  const cache = githubCache();
  return (spec) => {
    const usedFor = `docs import of ${spec.repo}`;
    if (spec.host === 'gitea') return giteaDocs(c.gitea(spec.credential, usedFor), fetchLike);
    if (spec.host === 'github' && c.githubToken) {
      const token = c.githubToken.bind(c);
      return githubKbHost({ token: () => token(spec.credential, spec.repo, usedFor), key: spec.credential, cache, ...(fetchLike ? { fetch: fetchLike } : {}) });
    }
    if (spec.host === 'github') return githubDocs(c.forAgent(spec.credential, usedFor).value, fetchLike);
    return bitbucketDocs(c.forAgent(spec.credential, usedFor).value, fetchLike);
  };
}
