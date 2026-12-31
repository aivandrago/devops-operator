/**
 * Knowledge bases in git (docs/knowledge-repos.md, SPEC §5.20.6): a repository of a gitea Intake's list with the role
 * `knowledge-base` is the company's handbook, wiki in git, Obsidian vault, runbooks or ADRs. Its Markdown files become
 * document chunks on the nodes of the knowledge tree, read again when the branch moves. Code, no model:
 *
 * - One look at the branch head per interval (Policy knowledge.repoEvery, 15 min) or when a push webhook rings; when
 *   the commit moved, one tree listing, compared blob by blob with what is stored: only changed files are read. A file
 *   that went is dropped, a file that moved (the same blob under another path) is a rename: what a person decided for
 *   it follows it. Each file is put in one transaction: its chunks, its links and its blob id swap together.
 * - Where a file goes: its front matter (node, service, team, department, owner), else the longest folder rule of
 *   `knowledge.folders`, else what a person picked for it, else the default node, and then it waits in "Needs a
 *   place" with a suggestion from its words, folders and links; a person confirms.
 * - [[wiki links]] and relative Markdown links are kept with their file and resolved against the files there are.
 * - Safety: include/exclude paths, dot folders never, size and count caps, credential-looking file names skipped; a
 *   file that holds a secret-looking string is not stored at all (flagged with its kind and line, never the value).
 *   Files labelled internal go under a key of their own: the store leaves them out of every search and read unless
 *   core asks for them for a reader the Policy allows (`readsInternal`).
 */
import { createHash } from 'node:crypto';
import type { Catalogue, Credential, Intake, Policy, Workspace } from '@devops-operator/resources';
import { intakeRepositories } from '@devops-operator/resources';
import { INTERNAL_KEY, isInternalKey, type DocChunk, type DocLink, type KnowledgeStore, type RepoSync, type StateStore } from '@devops-operator/state';
import { chunkMarkdown, type DocsFile, type DocsHost, type DocsHostFor, type RepoSpec } from './docs-sync.js';
import { decodeText } from './knowledge-doc-import.js';
import { KnowledgeTree, repoKey } from './knowledge.js';
import { SECRET_FILE } from './outputs.js';
import { secretKinds } from './redact.js';
import { intakeDocuments, inRepoList, repoOwner } from './repositories.js';
import { isSeat } from './seats.js';
import { sameWorkspace } from './profile-rename.js';
import type { PollerSink } from './pollers.js';

/** The store's key of a knowledge base's files: never a Service's name (those have no dot). */
export const KB_KEY = '.kb:';
export const KB_DEFAULTS = { include: ['**/*.md', '**/*.markdown'], maxFiles: 2000, maxFileKb: 256, everyMs: 15 * 60_000 };
/** A file has at most this many links kept. */
export const KB_LINKS_MAX = 200;
/** A push webhook makes a source read at most this often. */
export const KB_NUDGE_MS = 30_000;

export type KbSettings = Required<Pick<NonNullable<Intake['spec']['repositories']>[number], 'repository'>> & {
  include: string[]; exclude: string[]; node?: string; folders: { path: string; node: string }[]; label: 'team' | 'internal'; internal: string[];
  maxFiles: number; maxFileKb: number; ref?: string;
};
export interface KbSource {
  /** The name it is read as (the intake repository's `as`). */
  name: string;
  /** The store's key of its files, and of its internal files. */
  key: string; internalKey: string;
  /** `gitea:owner/name`, `github:owner/name` */
  repo: string;
  /** The code host: a gitea Intake's repository, or a github Intake's (read with a github-token or github-app). */
  host: 'gitea' | 'github';
  repository: string;
  spec: RepoSpec;
  kb: KbSettings;
  owner?: string; ownerLabel: string;
  /** The Intake document it is listed in. */
  intake: string;
  /** The credential may write there (a read-only one is enough). */
  writable?: string;
  /** The stored connection whose secret signs the push webhook (knowledge.webhookSecret): an unsigned one is refused. */
  webhookSecret?: string;
}

// ---------------------------------------------------------------- config
const DUR = { m: 60_000, h: 3_600_000 } as const;
function policyOf(cat: Catalogue, ws: string): Policy['spec'] | undefined {
  const w = cat.find('Workspace', ws, ws)?.resource as Workspace | undefined;
  return (cat.find('Policy', w?.spec.policy ?? 'default', ws)?.resource as Policy | undefined)?.spec;
}
/** How often a knowledge base is looked at without a webhook (Policy knowledge.repoEvery). */
export function kbEvery(cat: Catalogue, ws: string): number {
  const m = /^(\d+)(m|h)$/.exec(policyOf(cat, ws)?.knowledge?.repoEvery ?? '');
  return m ? Math.max(60_000, Number(m[1]) * DUR[m[2] as 'm' | 'h']) : KB_DEFAULTS.everyMs;
}

/** The knowledge-base repositories of this profile's gitea and github intakes. */
export function kbSources(cat: Catalogue, ws: string, tree: KnowledgeTree): KbSource[] {
  const out: KbSource[] = [];
  const creds = cat.entries.filter((e) => e.kind === 'Credential' && e.resource && (e.workspace === ws || !e.workspace));
  for (const e of intakeDocuments(cat, ws)) {
    const i = e.resource as Intake;
    if (i.spec.enabled === false) continue;
    for (const r of intakeRepositories(i)) {
      if (!r.enabled || !r.roles.includes('knowledge-base')) continue;
      const credential = r.credential ?? i.spec.credential;
      if (!credential || out.some((x) => x.name === r.name)) continue;
      const k = r.knowledge ?? {};
      const o = repoOwner(tree, r.repository, r.owner);
      const cred = (creds.find((c) => c.name === credential && c.workspace === ws) ?? creds.find((c) => c.name === credential))?.resource as Credential | undefined;
      const host = i.spec.type === 'github' ? 'github' as const : 'gitea' as const;
      out.push({
        name: r.name, key: `${KB_KEY}${r.name}`, internalKey: `${KB_KEY}${r.name}${INTERNAL_KEY}`, repo: repoKey(host, r.repository), host, repository: r.repository,
        spec: { host, credential, repo: r.repository, docsPath: '', ...(k.ref ? { ref: k.ref } : {}) },
        kb: {
          repository: r.repository, include: k.include ?? KB_DEFAULTS.include, exclude: k.exclude ?? [], ...(k.node ? { node: k.node } : {}), folders: k.folders ?? [],
          label: k.label ?? 'team', internal: k.internal ?? [], maxFiles: k.maxFiles ?? KB_DEFAULTS.maxFiles, maxFileKb: k.maxFileKb ?? KB_DEFAULTS.maxFileKb, ...(k.ref ? { ref: k.ref } : {}),
        },
        ...(o.node ? { owner: o.node } : {}), ownerLabel: o.label, intake: e.name,
        ...(cred && inRepoList(cred.spec.writeRepositories, r.repository) ? { writable: credential } : {}),
        ...(k.webhookSecret ? { webhookSecret: k.webhookSecret } : {}),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- access to internal files
/**
 * May this person read the files labelled internal? Policy knowledge.internal.readers (names or roles), by default the
 * admins (approvers.W1). An MCP token or the Hyperhands service never does, whatever the Policy says.
 */
export function personReadsInternal(cat: Catalogue, ws: string, who: { name: string; roles: string[] }): boolean {
  if (isSeat(who.name) || who.roles.some(isSeat)) return false;
  const p = policyOf(cat, ws);
  const readers = p?.knowledge?.internal?.readers ?? p?.approvers?.W1 ?? [];
  return readers.includes(who.name) || who.roles.some((r) => readers.includes(r));
}
/** May the tasks of this Agent be given (and search, and read) internal files? Only the ones the Policy lists. */
export function agentReadsInternal(cat: Catalogue, ws: string, agent: string | undefined): boolean {
  return !!agent && (policyOf(cat, ws)?.knowledge?.internal?.agents ?? []).includes(agent);
}

// ---------------------------------------------------------------- paths
const globs = new Map<string, RegExp>();
/** A path pattern: `**` any folders (also none), `*` within one folder, `?` one character. */
export function pathGlob(g: string): RegExp {
  let re = globs.get(g);
  if (re) return re;
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; out += '(?:.*/)?'; } else out += '.*';
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  re = new RegExp(`^${out}$`);
  globs.set(g, re);
  return re;
}
const anyGlob = (list: string[], path: string) => list.some((g) => pathGlob(g).test(path) || (g.endsWith('/') && path.startsWith(g)));
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1).replace(/\.(md|markdown)$/i, '');
function normPath(p: string): string | undefined {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') { if (!out.length) return undefined; out.pop(); } else out.push(s);
  }
  return out.join('/');
}

// ---------------------------------------------------------------- front matter, links, chunks
export type FrontMatter = Record<string, string | string[]>;
/**
 * The front matter of a Markdown file: flat `key: value` lines between two `---` lines; a list as `[a, b]` or as
 * `- a` lines under the key. Nested maps are ignored. The body is the text after it.
 */
export function frontMatter(md: string): { data: FrontMatter; body: string } {
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(md);
  if (!m) return { data: {}, body: md };
  const data: FrontMatter = {};
  let list: string | undefined;
  const unq = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  for (const line of m[1]!.split('\n')) {
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    if (item && list) { (data[list] as string[]).push(unq(item[1]!)); continue; }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) { if (!/^\s/.test(line)) list = undefined; continue; }
    const key = kv[1]!.toLowerCase(), v = kv[2]!.trim();
    list = undefined;
    if (!v) { data[key] = []; list = key; continue; }
    if (/^\[.*\]$/.test(v)) data[key] = v.slice(1, -1).split(',').map(unq).filter(Boolean);
    else data[key] = unq(v);
  }
  return { data, body: md.slice(m[0].length) };
}
const fmOne = (d: FrontMatter, k: string): string | undefined => { const v = d[k]; return typeof v === 'string' ? v : v?.[0]; };
const fmList = (d: FrontMatter, k: string): string[] => { const v = d[k]; return (typeof v === 'string' ? v.split(/[,\s]+/) : v ?? []).map((x) => x.replace(/^#/, '').trim()).filter(Boolean); };

/** The text with fenced code blocks and inline code blanked (links inside code are not links). */
function proseOf(md: string): string {
  let fence: string | undefined;
  return md.split('\n').map((line) => {
    const f = /^\s*(```|~~~)/.exec(line);
    if (f) { fence = fence ? (line.trim().startsWith(fence) ? undefined : fence) : f[1]; return ''; }
    return fence ? '' : line.replace(/`[^`\n]*`/g, '');
  }).join('\n');
}

export interface RawLink { target: string; kind: 'wiki' | 'md' }
/** The [[wiki links]] (also ![[embeds]] and [[a|alias]], [[a#heading]]) and relative Markdown links of a file, each once. */
export function linksOf(md: string): RawLink[] {
  const text = proseOf(md);
  const out: RawLink[] = [];
  const seen = new Set<string>();
  const add = (target: string, kind: 'wiki' | 'md') => { const k = `${kind}\n${target}`; if (target && !seen.has(k) && out.length < KB_LINKS_MAX) { seen.add(k); out.push({ target, kind }); } };
  for (const m of text.matchAll(/!?\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g)) add(m[1]!.trim(), 'wiki');
  for (const m of text.matchAll(/\[[^\]\n]*\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)) {
    const t = m[1]!.trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('#') || t.startsWith('//')) continue;
    const p = t.replace(/[#?].*$/, '');
    if (!p || (/\.[A-Za-z0-9]{1,8}$/.test(p) && !/\.(md|markdown)$/i.test(p))) continue;
    add(p, 'md');
  }
  return out;
}

/** The paths of a knowledge base, to resolve links: by path, and by file name (lower case, spaces as dashes). */
export interface PathIndex { paths: Set<string>; byName: Map<string, string[]> }
const nameKey = (s: string) => s.toLowerCase().replace(/[\s_]+/g, '-');
export function pathIndex(paths: Iterable<string>): PathIndex {
  const set = new Set(paths);
  const byName = new Map<string, string[]>();
  for (const p of set) { const k = nameKey(baseOf(p)); byName.set(k, [...(byName.get(k) ?? []), p]); }
  return { paths: set, byName };
}
/** Where a link of the file `from` points: a path of the index, or '' (nothing there). Obsidian's rule for a bare name. */
export function resolveLink(l: RawLink, from: string, ix: PathIndex): string {
  const withExt = (p: string) => (ix.paths.has(p) ? p : ix.paths.has(`${p}.md`) ? `${p}.md` : ix.paths.has(`${p}.markdown`) ? `${p}.markdown` : '');
  let t = l.target;
  try { t = decodeURIComponent(t); } catch { /* as written */ }
  if (l.kind === 'md') {
    const p = normPath(t.startsWith('/') ? t : `${dirOf(from)}/${t}`);
    return p === undefined ? '' : withExt(p);
  }
  if (t.includes('/')) {
    const root = normPath(t);
    const rel = normPath(`${dirOf(from)}/${t}`);
    return (root !== undefined && withExt(root)) || (rel !== undefined && withExt(rel)) || '';
  }
  const all = ix.byName.get(nameKey(t.replace(/\.(md|markdown)$/i, ''))) ?? [];
  if (!all.length) return '';
  const near = all.filter((p) => dirOf(p) === dirOf(from));
  return (near.length ? near : all).slice().sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0]!;
}

/** A file's title: front matter title, else its first heading, else its name. */
export function kbTitle(path: string, fm: FrontMatter, body: string): string {
  const h = /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(proseOf(body));
  return (fmOne(fm, 'title') ?? h?.[1] ?? baseOf(path)).trim().slice(0, 200);
}

/** A file as chunks: cut by its headings (about 1 400 characters each); the first one says its title and tags. */
export function kbChunks(path: string, fm: FrontMatter, body: string, node: string): { heading: string; text: string; node: string }[] {
  const title = kbTitle(path, fm, body);
  const tags = fmList(fm, 'tags');
  const cut = chunkMarkdown(body, { min: 800, max: 1800 });
  const chunks = (cut.length ? cut : body.trim() ? [{ heading: '', text: body.trim() }] : [{ heading: '', text: title }]).map((c) => ({ heading: c.heading || title, text: c.text, node }));
  const head = [`${title} (${path})`, tags.length ? `Tags: ${tags.join(', ')}` : ''].filter(Boolean).join('\n');
  chunks[0] = { ...chunks[0]!, text: `${head}\n\n${chunks[0]!.text}` };
  return chunks;
}

// ---------------------------------------------------------------- secrets
/** A placeholder in docs is not a secret: <your-token>, ${TOKEN}, xxxx, ****, changeme, example. */
const PLACEHOLDER = /^(<[^>]*>|\$\{?[A-Za-z_][\w]*\}?|\{\{[^}]*\}\}|x{4,}|\*{4,}|\.{3,}|changeme|example\S*|your[-_]\S*|redacted|none|null|\[REDACTED[^\]]*\])$/i;
/**
 * The secret-looking strings of a file, by dop's own patterns (redact.ts): the kind and the line, never the value. A
 * `password: <placeholder>` in a runbook is not one.
 */
export function secretFindings(text: string): { kind: string; line: number }[] {
  const out: { kind: string; line: number }[] = [];
  text.split('\n').forEach((line, i) => {
    for (const kind of secretKinds(line)) {
      if (kind === 'assignment' || kind === 'url-password') {
        const vals = [...line.matchAll(/\b(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?([^\s"',;]{6,})/gi)].map((m) => m[1]!)
          .concat([...line.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:([^@\s/]{3,})@/gi)].map((m) => m[1]!));
        // Markdown around the value (`password: <your-password>` in backticks, **bold**, a link) is not part of it
        if (vals.length && vals.every((v) => PLACEHOLDER.test(v.replace(/^[`*_([]+|[`*_)\].:!?]+$/g, '')))) continue;
      }
      out.push({ kind, line: i + 1 });
    }
  });
  return out;
}

// ---------------------------------------------------------------- placement
export type PlacedBy = 'front matter' | 'folder' | 'person' | 'default';
export interface Placement { node: string; by: PlacedBy; why: string; unknown?: string }
/** Where a file goes: front matter, else the longest folder rule, else a person's pick, else the default node. */
export function placeKbFile(tree: KnowledgeTree, src: Pick<KbSource, 'kb' | 'owner'>, path: string, fm: FrontMatter, picked?: string): Placement | { node?: undefined; unknown?: string } {
  const has = (n: string | undefined) => !!n && tree.has(n);
  let unknown: string | undefined;
  for (const [k, prefix] of [['node', ''], ['service', 'service:'], ['team', 'org:'], ['department', 'org:'], ['owner', '']] as const) {
    const v = fmOne(fm, k);
    if (!v) continue;
    const slug = v.toLowerCase().replace(/[^a-z0-9:-]+/g, '-').replace(/^-+|-+$/g, '');
    const ids = prefix ? [`${prefix}${slug}`] : /^(org|service):/.test(slug) ? [slug] : [`org:${slug}`, `service:${slug}`];
    const hit = ids.find((n) => has(n));
    if (hit) return { node: hit, by: 'front matter', why: `front matter ${k}: ${v}` };
    if (k !== 'owner') unknown ??= `front matter ${k}: ${v} is not a node of the tree`;
  }
  const rule = src.kb.folders.filter((f) => path.startsWith(f.path)).sort((a, b) => b.path.length - a.path.length)[0];
  if (rule && has(rule.node)) return { node: rule.node, by: 'folder', why: `the folder ${rule.path}` };
  if (rule) unknown ??= `the folder rule ${rule.path} names ${rule.node}, which is not a node of the tree`;
  if (picked && has(picked)) return { node: picked, by: 'person', why: 'placed by a person' };
  const dflt = [src.kb.node, src.owner, ...[...tree.nodes.values()].filter((n) => n.kind === 'company').map((n) => n.id)].find((n) => has(n));
  if (dflt) return { node: dflt, by: 'default', why: 'nothing places it: on the default node until a person picks one', ...(unknown ? { unknown } : {}) };
  return unknown ? { unknown } : {};
}

const WORD = /[\p{L}\p{N}]{3,}/gu;
const STOPS = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'not', 'you', 'all', 'can', 'has', 'have', 'its', 'our', 'into', 'out', 'when', 'what', 'how', 'who', 'why', 'where', 'team', 'service', 'doc', 'docs', 'readme', 'index', 'notes', 'page']);
const wordsOf = (s: string) => (s.toLowerCase().match(WORD) ?? []).filter((w) => !STOPS.has(w));
/**
 * A node for a file nothing placed: its folders and tags (3 each), its title (2) and its text (1) against the names
 * and titles of the tree's org units and services, and +2 for each of its links to a file placed on a node. No model.
 */
export function suggestNode(tree: KnowledgeTree, path: string, fm: FrontMatter, body: string, linkNodes: string[]): { node: string; why: string } | undefined {
  const cands = [...tree.nodes.values()].filter((n) => !n.learned && (n.kind === 'service' || n.kind === 'team' || n.kind === 'department'));
  const score = new Map<string, { s: number; why: string[] }>();
  const bump = (id: string, s: number, why: string) => { const x = score.get(id) ?? { s: 0, why: [] }; x.s += s; if (!x.why.includes(why)) x.why.push(why); score.set(id, x); };
  const folders = dirOf(path).split('/').filter(Boolean).flatMap(wordsOf);
  const tags = fmList(fm, 'tags').flatMap(wordsOf);
  const title = wordsOf(kbTitle(path, fm, body));
  const text = new Map<string, number>();
  for (const w of wordsOf(proseOf(body).slice(0, 4000))) text.set(w, (text.get(w) ?? 0) + 1);
  for (const n of cands) {
    const own = new Set([...wordsOf(n.name.replace(/-/g, ' ')), ...wordsOf(n.title ?? '')]);
    for (const w of own) {
      if (folders.includes(w)) bump(n.id, 3, `its folder says ${w}`);
      if (tags.includes(w)) bump(n.id, 3, `its tag ${w}`);
      if (title.includes(w)) bump(n.id, 2, `its title says ${w}`);
      const c = text.get(w);
      if (c) bump(n.id, Math.min(3, c), `the word ${w}`);
    }
  }
  const votes = new Map<string, number>();
  for (const n of linkNodes) votes.set(n, (votes.get(n) ?? 0) + 1);
  for (const [n, c] of votes) if (tree.has(n) && cands.some((x) => x.id === n)) bump(n, 2 * c, `${c === 1 ? 'a link' : `${c} links`} to files there`);
  const best = [...score.entries()].sort((a, b) => b[1].s - a[1].s || a[0].localeCompare(b[0]))[0];
  if (!best || best[1].s < 2) return undefined;
  return { node: best[0], why: best[1].why.slice(0, 3).join(', ') };
}

/** What placing and labelling depend on: the settings of the source and the nodes of the tree. */
export function kbFingerprint(s: Pick<KbSource, 'kb' | 'owner'>, tree: KnowledgeTree): string {
  const k = s.kb;
  return createHash('sha256').update(JSON.stringify([k.include, k.exclude, k.node ?? '', k.folders, k.label, k.internal, k.maxFiles, k.maxFileKb, s.owner ?? '', [...tree.nodes.keys()].filter((n) => /^(org|service):[^/]+$/.test(n)).sort()])).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------- the sync
export interface KbFlag { path: string; kinds: string[]; lines: number[] }
export interface KbReadResult extends RepoSync { read: number; renamed: { from: string; to: string }[]; removed: number; flagged: KbFlag[]; linksResolved: number; linksOpen: number }

/** A file waiting in Needs a place (the registry: audit rows `knowledge.kb.unplaced`). */
export interface KbUnplaced { source: string; path: string; title: string; node: string; internal: boolean; suggest?: { node: string; label: string; why: string }; unknown?: string; at: number }

export interface KbCard {
  name: string; repository: string; repo: string; host: 'gitea' | 'github'; intake: string; label: 'team' | 'internal'; owner?: string; ownerLabel: string;
  commit?: string; at?: number; ok?: boolean; errors: string[];
  files: number; chunks: number; skipped: { path: string; why: string }[]; flagged: { path: string; why: string }[];
  internal: number; internalHidden: boolean; mapped: number; needsPlace: number;
  links: { resolved: number; open: number; relations: { from: string; to: string; n: number }[] };
  writable?: string; everyMs: number; next?: number; hook?: { at: number; ok: boolean; why?: string };
  /** The push webhook must be signed (knowledge.webhookSecret). */
  signed: boolean;
}

/**
 * A chunk's stable reference: its source, its path and the hash of its exact text. It does not change when the file is
 * read again with the same text (row ids do), nor when a section above it is added; it changes when its text does.
 * A later check (a quote that must appear word for word in its ground) finds the chunk by it and the commit it was at.
 */
export function kbChunkRef(source: string, path: string, hash: string): string { return `kb:${source}/${path}#${hash.slice(0, 16)}`; }

/** One chunk as a change event names it. */
export interface KbChunkRef { ref: string; ord: number; heading: string; hash: string }
/** What one read changed in a file: for anything that checks what rests on a file (subscribe with `KbSync.onChange`). */
export interface KbFileChange {
  path: string;
  /** added, changed (new text), removed (gone from the repository, or now skipped or flagged: no longer stored), renamed */
  change: 'added' | 'changed' | 'removed' | 'renamed';
  /** the old path of a rename */
  from?: string;
  internal: boolean;
  /** the chunks now stored (empty when removed) */
  chunks: KbChunkRef[];
  /** chunks that were stored before and are not now (by ref) */
  gone: KbChunkRef[];
}
/** Emitted after a read that changed files: the commit before and after, and each file. */
export interface KbChange { source: string; repository: string; before: string; commit: string; files: KbFileChange[] }

export class KbError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export class KbSync {
  private busy = false;
  private readonly nudged = new Map<string, number>();
  private lastHook = new Map<string, { at: number; ok: boolean; why?: string }>();
  private readonly listeners = new Set<(c: KbChange) => void>();
  constructor(private readonly o: { know: KnowledgeStore; store: StateStore; catalogue: () => Catalogue; workspace: string; hostFor: DocsHostFor; pollers?: PollerSink; now?: () => number; log?: (s: string) => void }) {}
  private get now(): number { return (this.o.now ?? Date.now)(); }
  private tree(): KnowledgeTree { return new KnowledgeTree(this.o.catalogue(), this.o.workspace, this.o.know); }
  sources(): KbSource[] { return kbSources(this.o.catalogue(), this.o.workspace, this.tree()); }
  private source(name: string): KbSource {
    const s = this.sources().find((x) => x.name === name);
    if (!s) throw new KbError(404, `no knowledge base ${name}: a repository of a gitea or github Intake with the role knowledge-base`);
    return s;
  }
  /**
   * Hear every change of a read (files added, changed, removed, renamed, with their chunk refs before and after).
   * Internal files are in it, marked: a listener that shows anything must hold to the same readers. Returns unsubscribe.
   */
  onChange(fn: (c: KbChange) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(c: KbChange): void {
    if (!c.files.length) return;
    for (const fn of this.listeners) { try { fn(c); } catch (e) { this.o.log?.(`knowledge base ${c.source}: a change listener failed: ${String((e as Error).message).slice(0, 200)}`); } }
  }
  private refsOf(s: KbSource, path: string): { refs: KbChunkRef[]; internal: boolean } {
    for (const k of [s.key, s.internalKey]) {
      const cs = this.o.know.chunks({ service: k, repo: s.repo, path, limit: 1000, internal: true });
      if (cs.length) return { refs: cs.map((c) => ({ ref: kbChunkRef(s.name, path, c.hash), ord: c.ord, heading: c.heading, hash: c.hash })), internal: k === s.internalKey };
    }
    return { refs: [], internal: false };
  }
  private mine(d: unknown): boolean { return sameWorkspace(this.o.workspace, (d as { workspace?: string }).workspace); }
  private audit(by: string, kind: string, data: Record<string, unknown>): void { this.o.store.audit({ actor: by, kind, data: { workspace: this.o.workspace, ...data } }); }

  /** What people picked for files (`knowledge.kb.placed`), following renames (`knowledge.kb.renamed`): source → path → node. */
  private picks(): Map<string, Map<string, string>> {
    const out = new Map<string, Map<string, string>>();
    for (const r of this.o.store.auditOf(['knowledge.kb.placed', 'knowledge.kb.renamed'], { sinceMs: 0 })) {
      const d = r.data as { source?: string; path?: string; node?: string; from?: string; to?: string };
      if (!this.mine(d) || !d.source) continue;
      const m = out.get(d.source) ?? new Map<string, string>();
      out.set(d.source, m);
      if (r.kind === 'knowledge.kb.placed' && d.path && d.node) m.set(d.path, d.node);
      else if (d.from && d.to && m.has(d.from)) { m.set(d.to, m.get(d.from)!); m.delete(d.from); }
    }
    return out;
  }

  /** The files waiting for a place, by source (the last `knowledge.kb.unplaced` row of each file says). */
  unplaced(source?: string): KbUnplaced[] {
    const by = new Map<string, KbUnplaced | null>();
    for (const r of this.o.store.auditOf(['knowledge.kb.unplaced'], { sinceMs: 0 })) {
      const d = r.data as Partial<KbUnplaced> & { action?: string; workspace?: string };
      if (!this.mine(d) || !d.source || !d.path || (source && d.source !== source)) continue;
      const k = `${d.source}\n${d.path}`;
      if (d.action === 'drop') { by.set(k, null); continue; }
      by.set(k, { source: d.source, path: d.path, title: String(d.title ?? d.path), node: String(d.node ?? ''), internal: !!d.internal, ...(d.suggest ? { suggest: d.suggest } : {}), ...(d.unknown ? { unknown: d.unknown } : {}), at: r.at });
    }
    return [...by.values()].filter((x): x is KbUnplaced => !!x).sort((a, b) => a.source.localeCompare(b.source) || a.path.localeCompare(b.path));
  }

  /** A push webhook dop refused (its signature did not match the source's webhook secret): the card shows it. */
  hookRefused(name: string, why: string): void { this.lastHook.set(name, { at: this.now, ok: false, why }); }

  /** A push webhook or Read now: the source is read at the next tick (at most once in KB_NUDGE_MS for a webhook). */
  nudge(name: string, o: { hook?: boolean; commit?: string; ref?: string } = {}): { queued: boolean; why?: string } {
    const s = this.source(name);
    if (o.hook) {
      const want = s.kb.ref;
      const ref = o.ref?.replace(/^refs\/heads\//, '');
      if (want && ref && ref !== want) { this.lastHook.set(name, { at: this.now, ok: true, why: `a push to ${ref}, not ${want}` }); return { queued: false, why: `a push to ${ref}: only ${want} is read` }; }
      const had = this.o.know.repos(s.key).find((r) => r.repo === s.repo);
      if (o.commit && had?.ok && had.commit === o.commit) { this.lastHook.set(name, { at: this.now, ok: true, why: 'that commit is read already' }); return { queued: false, why: 'that commit is read already' }; }
      const last = this.nudged.get(name) ?? 0;
      if (this.now - last < KB_NUDGE_MS) { this.lastHook.set(name, { at: this.now, ok: true, why: 'a read is queued already' }); return { queued: true, why: 'a read is queued already' }; }
      this.lastHook.set(name, { at: this.now, ok: true });
    }
    this.nudged.set(name, this.now);
    return { queued: true };
  }

  /** Every interval (Policy knowledge.repoEvery) or when nudged: each knowledge base whose time is up, one at a time. */
  async tick(): Promise<KbReadResult[]> {
    const all = this.sources();
    this.register(all.length);
    if (this.busy) return [];
    this.busy = true;
    const out: KbReadResult[] = [];
    try {
      // a knowledge base no Intake lists any more is forgotten (its chunks, links and its row)
      const live = new Set(all.map((s) => `${s.key}\n${s.repo}`));
      for (const r of this.o.know.repos()) {
        if (!r.service.startsWith(KB_KEY) || live.has(`${r.service}\n${r.repo}`)) continue;
        this.o.know.dropRepo(r.service, r.repo);
        this.o.know.dropRepo(`${r.service}${INTERNAL_KEY}`, r.repo);
      }
      const every = kbEvery(this.o.catalogue(), this.o.workspace);
      for (const s of all) {
        const last = this.o.know.repos(s.key).find((r) => r.repo === s.repo)?.at ?? 0;
        const nudged = this.nudged.has(s.name);
        if (!nudged && this.now < last + every) continue;
        this.nudged.delete(s.name);
        const t0 = this.now;
        const r = await this.read(s);
        out.push(r);
        this.o.pollers?.report('sync:kb', { ok: r.ok, read: r.read, byCode: r.read, ms: this.now - t0, ...(r.ok ? {} : { error: `${s.repository}: ${r.errors[0] ?? 'failed'}` }) });
      }
    } finally { this.busy = false; }
    return out;
  }

  private register(n: number): void {
    if (!n) return;
    this.o.pollers?.register({
      id: 'sync:kb', name: 'Knowledge bases', service: 'code hosts', kind: 'sync', unit: 'file', everyMs: kbEvery(this.o.catalogue(), this.o.workspace),
      every: 'Policy knowledge.repoEvery (15 min by default), or at once on a push webhook; one look at the branch when nothing changed',
      link: { href: '#connections/repositories', label: 'Repositories' }, perItem: 'none', perRun: 'look',
      runNow: () => { for (const s of this.sources()) this.nudged.set(s.name, this.now); },
      state: () => ({ on: true }),
      does: 'Reads the Markdown files of each knowledge-base repository (handbook, wiki, runbooks, ADRs) into chunks on the nodes of the knowledge tree; only files whose blob changed are read again.',
      saves: 'An agent would clone and read the handbook in every task; here a step gets only the chunks that fit its ticket.',
      calls: [{ method: 'GET', path: '/repos/{owner}/{repo}/commits?sha={ref}', note: 'the head commit, every interval' }, { method: 'GET', path: '/repos/{owner}/{repo}/git/trees/{commit}?recursive', note: 'only when the commit changed' }, { method: 'GET', path: '/repos/{owner}/{repo}/git/blobs/{sha}', note: 'only the files that changed' }],
    });
  }

  /** Read one knowledge base now (Read now, the tick). Never throws: its row says what happened. */
  async readNow(by: string, name: string): Promise<KbReadResult> {
    const s = this.source(name);
    this.audit(by, 'knowledge.kb.read-now', { source: name });
    return this.read(s, true);
  }

  async read(s: KbSource, force = false): Promise<KbReadResult> {
    const know = this.o.know;
    const prev = know.repos(s.key).find((r) => r.repo === s.repo);
    const base: KbReadResult = { service: s.key, repo: s.repo, at: this.now, ok: true, files: prev?.files ?? 0, chunks: prev?.chunks ?? 0, skipped: prev?.skipped ?? [], errors: [], read: 0, renamed: [], removed: 0, flagged: [], linksResolved: 0, linksOpen: 0 };
    const fail = (e: unknown): KbReadResult => {
      const why = String((e as Error)?.message ?? e).slice(0, 300);
      const r = { ...base, ok: false, ...(prev?.commit ? { commit: prev.commit } : {}), errors: [why] };
      know.setRepo(r);
      this.o.log?.(`knowledge base ${s.name}: ${why}`);
      return r;
    };
    let host: DocsHost, commit: string;
    try { host = this.o.hostFor(s.spec); commit = await host.head(s.repository, s.kb.ref); } catch (e) { return fail(e); }
    if (prev?.ok && prev.commit === commit && !force) {
      const r = { ...base, commit, ...this.linkCounts(s) };
      know.setRepo({ ...prev, at: this.now });
      return r;
    }
    let listed: DocsFile[];
    try { listed = await host.list(s.repository, commit, ''); } catch (e) { return fail(e); }
    const tree = this.tree();
    // the settings or the tree changed since the last read: every file is placed again
    const config = kbFingerprint(s, tree);
    const lastRead = [...this.o.store.auditOf(['knowledge.kb.read'], { sinceMs: 0 })].reverse().find((r) => this.mine(r.data) && (r.data as { source?: string }).source === s.name);
    const full = !prev || (lastRead?.data as { config?: string } | undefined)?.config !== config;
    const skipped: RepoSync['skipped'] = [];
    const keep: DocsFile[] = [];
    for (const f of listed.sort((a, b) => a.path.localeCompare(b.path))) {
      if (!anyGlob(s.kb.include, f.path) || f.path.split('/').some((p) => p.startsWith('.'))) continue;
      if (anyGlob(s.kb.exclude, f.path)) continue;
      if (SECRET_FILE.test(f.path)) skipped.push({ path: f.path, why: 'looks like a file with credentials' });
      else if (f.size > s.kb.maxFileKb * 1024) skipped.push({ path: f.path, why: `larger than ${s.kb.maxFileKb} KiB` });
      else if (keep.length >= s.kb.maxFiles) skipped.push({ path: f.path, why: `over the limit of ${s.kb.maxFiles} files` });
      else keep.push(f);
    }
    const internalOf = (p: string) => s.kb.label === 'internal' || anyGlob(s.kb.internal, p);
    const keyOf = (p: string) => (internalOf(p) ? s.internalKey : s.key);
    // what is stored now, under either key
    const have = new Map<string, { sha: string; key: string }>();
    for (const k of [s.key, s.internalKey]) for (const [p, x] of know.files(k, s.repo)) have.set(p, { sha: x.sha, key: k });
    const kept = new Set(keep.map((f) => f.path));
    const beforeRefs = new Map<string, { refs: KbChunkRef[]; internal: boolean }>();
    const before = (p: string) => { if (!beforeRefs.has(p)) beforeRefs.set(p, have.has(p) ? this.refsOf(s, p) : { refs: [], internal: false }); return beforeRefs.get(p)!; };
    const prevCommit = prev?.commit ?? '';
    // renames: a path that went whose blob is now under a new path
    const gone = [...have.entries()].filter(([p]) => !kept.has(p));
    const fresh = keep.filter((f) => !have.has(f.path));
    for (const [p, x] of gone) {
      // the same blob under a new path, or a rename the host itself reported (GitHub's compare API, also with an edit)
      const to = fresh.find((f) => ((f.sha && f.sha === x.sha) || f.from === p) && !base.renamed.some((r) => r.to === f.path));
      if (to) base.renamed.push({ from: p, to: to.path });
    }
    for (const r of base.renamed) this.audit('dop', 'knowledge.kb.renamed', { source: s.name, from: r.from, to: r.to, commit });
    const picks = this.picks().get(s.name) ?? new Map<string, string>();
    const waiting = new Map(this.unplaced(s.name).map((u) => [u.path, u]));
    const flaggedBefore = new Set((prev?.skipped ?? []).filter((x) => (x as { flag?: string[] }).flag).map((x) => x.path));
    // the nodes of the files placed, for the suggestions' link votes (filled as files are read; the rest from the store)
    const nodeOfPath = new Map<string, string>();
    for (const k of [s.key, s.internalKey]) for (const c of know.chunks({ service: k, repo: s.repo, limit: 100_000, internal: true })) if (c.ord === 0) nodeOfPath.set(c.path, c.node);
    const pending: { f: DocsFile; fm: FrontMatter; body: string; links: RawLink[]; place: ReturnType<typeof placeKbFile>; internal: boolean }[] = [];
    for (const f of keep) {
      const old = have.get(f.path);
      const key = keyOf(f.path);
      const renamedFrom = base.renamed.find((r) => r.to === f.path)?.from;
      if (!full && f.sha && old?.sha === f.sha && old.key === key && !flaggedBefore.has(f.path)) continue;
      before(f.path);
      try {
        const raw = await host.read(s.repository, commit, f);
        if (raw.length > s.kb.maxFileKb * 1024) { skipped.push({ path: f.path, why: `larger than ${s.kb.maxFileKb} KiB` }); this.dropPath(s, f.path); continue; }
        const t = decodeText(raw);
        if (!t) { skipped.push({ path: f.path, why: 'not a text file' }); this.dropPath(s, f.path); continue; }
        const found = secretFindings(t.text);
        if (found.length) {
          const kinds = [...new Set(found.map((x) => x.kind))], lines = [...new Set(found.map((x) => x.line))].slice(0, 10);
          base.flagged.push({ path: f.path, kinds, lines });
          skipped.push({ path: f.path, why: `holds what looks like a secret (${kinds.join(', ')}, line ${lines.join(', ')}): not stored; remove it from the file`, flag: kinds } as RepoSync['skipped'][number]);
          this.dropPath(s, f.path);
          if (waiting.has(f.path)) this.audit('dop', 'knowledge.kb.unplaced', { source: s.name, path: f.path, action: 'drop' });
          continue;
        }
        const { data: fm, body } = frontMatter(t.text);
        const picked = picks.get(f.path) ?? (renamedFrom ? picks.get(renamedFrom) : undefined);
        const place = placeKbFile(tree, s, f.path, fm, picked);
        if (!place.node) { skipped.push({ path: f.path, why: place.unknown ? `${place.unknown}, and there is no default node` : 'this profile has no knowledge tree yet' }); this.dropPath(s, f.path); continue; }
        nodeOfPath.set(f.path, place.node);
        pending.push({ f, fm, body, links: linksOf(body), place, internal: internalOf(f.path) });
      } catch (e) { base.errors.push(`${f.path}: ${String((e as Error).message).slice(0, 200)}`); }
    }
    // the files that went (renamed ones too: their new path is read above)
    for (const [p] of gone) { before(p); this.dropPath(s, p); base.removed++; if (waiting.has(p)) this.audit('dop', 'knowledge.kb.unplaced', { source: s.name, path: p, action: 'drop' }); }
    // put each file: chunks, links and blob id in one transaction
    const ix = pathIndex(keep.map((f) => f.path).filter((p) => !skipped.some((x) => x.path === p)));
    for (const x of pending) {
      const key = x.internal ? s.internalKey : s.key;
      const links = x.links.map((l) => ({ ...l, to: resolveLink(l, x.f.path, ix) }));
      try {
        know.putFile({ service: key, repo: s.repo, path: x.f.path, sha: x.f.sha ?? '', commit, bytes: x.f.size, chunks: kbChunks(x.f.path, x.fm, x.body, x.place.node!), links });
        if (have.get(x.f.path) && have.get(x.f.path)!.key !== key) know.removeFile(have.get(x.f.path)!.key, s.repo, x.f.path);
        base.read++;
      } catch (e) { base.errors.push(`${x.f.path}: ${String((e as Error).message).slice(0, 200)}`); continue; }
      const p = x.place as Placement;
      const was = waiting.get(x.f.path);
      if (p.by === 'default') {
        const sg = suggestNode(tree, x.f.path, x.fm, x.body, links.map((l) => nodeOfPath.get(l.to)).filter((n): n is string => !!n && n !== p.node));
        const row = { source: s.name, path: x.f.path, title: kbTitle(x.f.path, x.fm, x.body), node: p.node, internal: x.internal, ...(sg ? { suggest: { ...sg, label: tree.labelOf(sg.node) } } : {}), ...(p.unknown ? { unknown: p.unknown } : {}) };
        if (!was || was.node !== row.node || was.suggest?.node !== row.suggest?.node || was.title !== row.title || was.internal !== row.internal) this.audit('dop', 'knowledge.kb.unplaced', row);
      } else if (was) this.audit('dop', 'knowledge.kb.unplaced', { source: s.name, path: x.f.path, action: 'drop' });
    }
    // links: where every link points now (a file came, went or moved)
    for (const k of [s.key, s.internalKey]) {
      const changes: { from: string; ord: number; to: string }[] = [];
      for (const l of know.links({ service: k, repo: s.repo })) { const to = resolveLink(l, l.from, ix); if (to !== l.to) changes.push({ from: l.from, ord: l.ord, to }); }
      know.relink(k, s.repo, changes);
    }
    const changed: KbFileChange[] = [];
    const renamedTo = new Map(base.renamed.map((r) => [r.to, r.from]));
    const renamedAway = new Set(base.renamed.map((r) => r.from));
    for (const [p, b] of beforeRefs) {
      if (renamedAway.has(p)) continue; // told as the rename of its new path
      const from = renamedTo.get(p);
      const was = from ? before(from) : b;
      const now = this.refsOf(s, p);
      const keepRefs = new Set(now.refs.map((x) => x.ref));
      const gone = was.refs.filter((x) => !keepRefs.has(x.ref));
      const change: KbFileChange['change'] = from ? 'renamed' : !now.refs.length ? 'removed' : !b.refs.length ? 'added' : 'changed';
      if (change === 'removed' && !b.refs.length) continue; // never stored, still not
      if (change === 'changed' && !gone.length && now.refs.length === b.refs.length && now.internal === b.internal) continue; // the same text again
      changed.push({ path: p, change, ...(from ? { from } : {}), internal: now.refs.length ? now.internal : was.internal, chunks: now.refs, gone });
    }
    const files = [s.key, s.internalKey].reduce((n, k) => n + know.files(k, s.repo).size, 0);
    const chunks = [s.key, s.internalKey].reduce((n, k) => n + [...know.files(k, s.repo).values()].reduce((m, x) => m + x.chunks, 0), 0);
    const r: KbReadResult = { ...base, commit, ok: !base.errors.length, files, chunks, skipped, ...this.linkCounts(s) };
    know.setRepo({ service: r.service, repo: r.repo, commit, at: r.at, ok: r.ok, files, chunks, skipped, errors: r.errors });
    this.audit('dop', 'knowledge.kb.read', { source: s.name, commit, config, full, ok: r.ok, read: r.read, files, chunks, removed: r.removed, renamed: r.renamed.length, flagged: r.flagged.length, errors: r.errors.length });
    this.emit({ source: s.name, repository: s.repository, before: prevCommit, commit, files: changed.sort((a, b) => (a.path < b.path ? -1 : 1)) });
    return r;
  }

  private dropPath(s: KbSource, path: string): void { for (const k of [s.key, s.internalKey]) this.o.know.removeFile(k, s.repo, path); }

  private linkCounts(s: KbSource): { linksResolved: number; linksOpen: number } {
    let a = 0, b = 0;
    for (const k of [s.key, s.internalKey]) for (const l of this.o.know.links({ service: k, repo: s.repo })) { if (l.to) a++; else b++; }
    return { linksResolved: a, linksOpen: b };
  }

  /** The card of each knowledge base (Connections → Repositories), as this reader may see it. */
  private cardMemo = new Map<string, { at: string; cards: KbCard[] }>();
  cards(o: { internal: boolean }): KbCard[] {
    // read again only when a source was read, a file was placed or the settings changed
    const stamp = JSON.stringify([this.o.know.repos().filter((r) => r.service.startsWith(KB_KEY)).map((r) => [r.service, r.at, r.commit]), this.o.store.auditOf(['knowledge.kb.placed', 'knowledge.kb.unplaced'], { sinceMs: 0 }).length, this.sources().map((x) => `${x.name} ${x.host} ${x.webhookSecret ?? ''} ${kbFingerprint(x, this.tree())}`), [...this.lastHook.values()].map((h) => h.ok), [...this.lastHook.values()].map((h) => h.at)]);
    const memo = this.cardMemo.get(String(o.internal));
    if (memo?.at === stamp) return memo.cards;
    const cards = this.cardsNow(o);
    this.cardMemo.set(String(o.internal), { at: stamp, cards });
    return cards;
  }
  private cardsNow(o: { internal: boolean }): KbCard[] {
    const tree = this.tree();
    const every = kbEvery(this.o.catalogue(), this.o.workspace);
    const waiting = this.unplaced();
    return this.sources().map((s) => {
      const row = this.o.know.repos(s.key).find((r) => r.repo === s.repo);
      const files = (k: string) => this.o.know.files(k, s.repo);
      const pub = files(s.key), int = files(s.internalKey);
      const keys = o.internal ? [s.key, s.internalKey] : [s.key];
      const nodeOf = new Map<string, string>();
      for (const k of keys) for (const c of this.o.know.chunks({ service: k, repo: s.repo, limit: 100_000, internal: o.internal })) if (c.ord === 0) nodeOf.set(c.path, c.node);
      let resolved = 0, open = 0;
      const rel = new Map<string, number>();
      for (const k of keys) for (const l of this.o.know.links({ service: k, repo: s.repo })) {
        if (!l.to) { open++; continue; }
        if (!o.internal && !nodeOf.has(l.to)) continue;   // a link into an internal file is not shown
        resolved++;
        const a = nodeOf.get(l.from), b = nodeOf.get(l.to);
        if (a && b && a !== b) rel.set(`${a}\n${b}`, (rel.get(`${a}\n${b}`) ?? 0) + 1);
      }
      const mine = waiting.filter((u) => u.source === s.name);
      const shownSkipped = (row?.skipped ?? []).filter((x) => o.internal || !(s.kb.label === 'internal' || anyGlob(s.kb.internal, x.path)));
      const total = o.internal ? pub.size + int.size : pub.size;
      const needs = mine.filter((u) => o.internal || !u.internal).length;
      return {
        name: s.name, repository: s.repository, repo: s.repo, host: s.host, intake: s.intake, label: s.kb.label, signed: !!s.webhookSecret, ...(s.owner ? { owner: s.owner } : {}), ownerLabel: s.ownerLabel,
        ...(row?.commit ? { commit: row.commit } : {}), ...(row ? { at: row.at, ok: row.ok } : {}), errors: row?.errors ?? [],
        files: total, chunks: [...pub.values(), ...(o.internal ? int.values() : [])].reduce((n, x) => n + x.chunks, 0),
        skipped: shownSkipped.filter((x) => !(x as { flag?: string[] }).flag), flagged: shownSkipped.filter((x) => (x as { flag?: string[] }).flag),
        internal: int.size, internalHidden: !o.internal, mapped: Math.max(0, total - needs), needsPlace: needs,
        links: { resolved, open, relations: [...rel.entries()].map(([k, n]) => { const [from, to] = k.split('\n') as [string, string]; return { from: tree.labelOf(from), to: tree.labelOf(to), n }; }).sort((a, b) => b.n - a.n).slice(0, 20) },
        ...(s.writable ? { writable: s.writable } : {}), everyMs: every, ...(row ? { next: row.at + every } : {}),
        ...(this.lastHook.get(s.name) ? { hook: this.lastHook.get(s.name)! } : {}),
      };
    });
  }

  /** Needs a place, as this reader may see it (an internal file only for a reader of internal files). */
  queue(o: { internal: boolean }): KbUnplaced[] { return this.unplaced().filter((u) => o.internal || !u.internal); }

  /** A person picks the node of a file that waits (or of any file of a knowledge base): its chunks move now. */
  place(by: string, b: { source?: unknown; path?: unknown; node?: unknown }, o: { internal: boolean }): { placed: string; node: string } {
    if (isSeat(by)) throw new KbError(403, `${by} may not place files: a person of the profile does`);
    const s = this.source(String(b.source ?? ''));
    const path = String(b.path ?? ''), node = String(b.node ?? '');
    const tree = this.tree();
    if (!/^(org|service):[a-z0-9-]{1,63}$/.test(node) || !tree.has(node)) throw new KbError(400, `${node || 'node'}: an org unit or service of the tree`);
    const key = [s.key, s.internalKey].find((k) => this.o.know.files(k, s.repo).has(path));
    if (!key || (isInternalKey(key) && !o.internal)) throw new KbError(404, `${path} is not a file of ${s.name}`);
    const f = this.o.know.files(key, s.repo).get(path)!;
    const old = this.o.know.chunks({ service: key, repo: s.repo, path, limit: 10_000, internal: true });
    const links = this.o.know.links({ service: key, repo: s.repo, from: path });
    this.o.know.putFile({ service: key, repo: s.repo, path, sha: f.sha, commit: old[0]?.commit ?? '', bytes: f.bytes, chunks: old.map((c) => ({ heading: c.heading, text: c.text, node })), links: links.map((l) => ({ target: l.target, kind: l.kind, to: l.to })) });
    this.audit(by, 'knowledge.kb.placed', { source: s.name, path, node });
    if (this.unplaced(s.name).some((u) => u.path === path)) this.audit(by, 'knowledge.kb.unplaced', { source: s.name, path, action: 'drop' });
    return { placed: path, node };
  }

  /** One file of a knowledge base as the reader may see it: its chunks, links out and links in ("as of" its commit). */
  /** The files of a knowledge base as a person may see them: where each sits, how many chunks, internal or not. */
  files(name: string, o: { internal: boolean }): { path: string; title: string; node: string; nodeLabel: string; chunks: number; internal: boolean; commit: string }[] {
    const s = this.source(name);
    const tree = this.tree();
    const out: { path: string; title: string; node: string; nodeLabel: string; chunks: number; internal: boolean; commit: string }[] = [];
    for (const k of o.internal ? [s.key, s.internalKey] : [s.key]) {
      const n = this.o.know.files(k, s.repo);
      for (const c of this.o.know.chunks({ service: k, repo: s.repo, limit: 100_000, internal: o.internal })) {
        if (c.ord !== 0) continue;
        out.push({ path: c.path, title: c.heading.split(' > ')[0] || c.path, node: c.node, nodeLabel: tree.labelOf(c.node), chunks: n.get(c.path)?.chunks ?? 1, internal: k === s.internalKey, commit: c.commit });
      }
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  file(name: string, path: string, o: { internal: boolean }): { source: string; path: string; commit: string; node: string; chunks: (DocChunk & { ref: string })[]; out: DocLink[]; in: DocLink[] } {
    const s = this.source(name);
    const keys = o.internal ? [s.key, s.internalKey] : [s.key];
    const key = keys.find((k) => this.o.know.files(k, s.repo).has(path));
    if (!key) throw new KbError(404, `${path} is not a file of ${name}`);
    const chunks = this.o.know.chunks({ service: key, repo: s.repo, path, limit: 1000, internal: o.internal });
    const shown = new Set(keys.flatMap((k) => [...this.o.know.files(k, s.repo).keys()]));
    return {
      source: name, path, commit: chunks[0]?.commit ?? '', node: chunks[0]?.node ?? '', chunks: chunks.map((c) => ({ ...c, ref: kbChunkRef(name, path, c.hash) })),
      out: this.o.know.links({ service: key, repo: s.repo, from: path }).map((l) => (l.to && !shown.has(l.to) ? { ...l, to: '' } : l)),
      in: keys.flatMap((k) => this.o.know.links({ service: k, repo: s.repo, to: path })),
    };
  }
}
