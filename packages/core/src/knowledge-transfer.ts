/**
 * Knowledge export and import (docs/knowledge-export.md, SPEC §5.6.17): the knowledge of a profile, or of one node of
 * its tree and everything under it, as one file, and that file brought back, here or into another profile. Knowledge
 * only: facts, learned nodes and links, optionally the history; never settings, never secrets.
 *
 * - Formats: `json`, lossless, schema `dop.knowledge/v1` with a digest; `md`, a zip of Markdown files, one a node, that
 *   a person can read and edit (front-matter and a comment per fact keep ids and stamps), and that imports again.
 *   Either may be encrypted with age, for a passphrase or a public key, as profile export does.
 * - Secrets: every text goes through the redactor on the way out and on the way in; what it finds is masked and
 *   reported (which item, which field, which kind of secret: never the value).
 * - Import: a plan first (each node known, mapped or unknown; each fact new, changed, the same, a duplicate of one here,
 *   a conflict, or invalid), nothing stored until it is confirmed. Then facts come in as proposed (the review desk and
 *   auto-apply take them as any proposal), or, for a person bringing back their own export of this same profile, with
 *   the status they had (audited). Unknown nodes are created as accepted learned nodes when the person keeps that
 *   choice. The whole import is one batch, and Undo takes it back.
 * - Everything goes through the KnowledgeStore API (the embedded store double-writes behind it), never raw tables.
 */
import { createHash } from 'node:crypto';
import { KNOWLEDGE_NODE, KnowledgeError, MAX_BASIS, groundText, readClaim, type Claim, type Ground, canonicalJson, factHash, searchWords, type Fact, type FactHistory, type FactSource, type FactStatus, type ItemSnap, type KnowledgeStore, type LearnedHistory, type LearnedItem, type LearnedOrigin, type LearnedStatus, type LearnedType, type StateStore } from '@devops-operator/state';
import { AgeError, decryptAsync, encryptAsync, isAge, parseRecipient, type AgeFrom } from './age.js';
import type { KnowledgeTree, NodeKind, TreeNode } from './knowledge.js';
import { makeRedactor, secretKinds } from './redact.js';
import { isZip, unzipEntries, zip, ZipError, type ZipFile } from './zip.js';
import { docGround } from './knowledge-claim.js';
import { DOCS_SERVICE, DOC_EXT, docFiles, docParts, docSections, docTitle, docsAi, extractDocs, placeDocs, planDocFacts, routeDocFacts, type DocFile, type DocSkip, type DocsDeps, type DocsOptions, type DocsPlan, type Extraction } from './knowledge-doc-import.js';
import type { ModelPort } from './model.js';

export const KNOWLEDGE_SCHEMA = 'dop.knowledge/v1';
export const MAX_EXPORT_FACTS = 20_000;
/**
 * The largest file one import takes (a zip, an export, a Markdown file; encrypted or not): 25 MB. The dashboard says it
 * before the upload and refuses a larger file itself; what a zip holds is limited further (64 MB unpacked, 5000 entries,
 * 8 MB of text for a person's own documents).
 */
export const IMPORT_FILE_BYTES = 25 * 1024 * 1024;
/** The request body of an import: the file in base64 (4/3) and the rest of the JSON (a map, a passphrase, the plan's choices). */
export const IMPORT_BODY_BYTES = Math.ceil(IMPORT_FILE_BYTES / 3) * 4 + 1024 * 1024;
const mb = (n: number) => `${(Math.round((n / 1024 / 1024) * 10) / 10).toString()} MB`;
/** How alike two texts on one node are (shared words over all words) before the plan calls one a duplicate. */
export const DUPLICATE_SCORE = 0.6;
const DRAFT = 'I:';

export interface XNode { id: string; kind: string; name: string; title: string; path: string[]; parent?: string }
export interface XFact {
  id: number; node: string; text: string; status: FactStatus; always?: boolean; expires?: number;
  /** How sure the learn step was (learned facts). */
  confidence?: number;
  author: string; authorKind: FactSource['kind'];
  confirmedBy?: string; confirmedAt?: number; created: number; updated: number; replaces?: number;
  /** The last time a person or the second opinion checked it again, and who. */
  checked?: { at: number; by: string };
  /** Who or what it came from: the note, the task, the topic, the evidence and links, the facts merged into it. */
  source: FactSource;
  history?: FactHistory[];
}
export type XLearned = Omit<LearnedItem, 'workspace'> & { history?: LearnedHistory[] };
export interface Masked { ref: string; field: string; kinds: string[] }
export interface KnowledgeBundle {
  schema: typeof KNOWLEDGE_SCHEMA;
  profile: string;
  exportedAt: string;
  exportedBy: string;
  /** The node exported with everything under it; null: the whole profile. */
  scope: { node: string; path: string[] } | null;
  history: boolean;
  nodes: XNode[];
  facts: XFact[];
  learned: XLearned[];
  /** What the secret guard masked on the way out. */
  masked: Masked[];
  /** sha256 of the canonical JSON of nodes, facts and learned: a hand edit shows as such. */
  digest: string;
}

export type FactPlan = 'new' | 'changed' | 'same' | 'duplicate' | 'conflict' | 'invalid' | 'skipped';
export interface PlanNode { id: string; path: string[]; kind: string; title: string; status: 'known' | 'mapped' | 'unknown'; action: 'use' | 'create' | 'skip'; to?: string; why?: string }
export interface PlanFact {
  ref: string; node: string; to?: string; text: string; status: FactStatus; plan: FactPlan; becomes?: FactStatus;
  existing?: { id: number; text: string; status: FactStatus }; score?: number; why?: string; masked?: string[];
}
export interface PlanLearned { ref: string; kind: 'node' | 'edge'; title: string; node: string; target?: string; rel?: string; plan: 'new' | 'same' | 'skipped' | 'invalid'; becomes?: LearnedStatus; why?: string }
export interface KnowledgePlan {
  kind?: 'export';
  name: string; from: string; exportedAt: string; exportedBy: string; scope: KnowledgeBundle['scope'];
  format: 'json' | 'md'; encrypted: boolean; digest: 'ok' | 'edited';
  keepStatus: { asked: boolean; allowed: boolean; why?: string };
  nodes: PlanNode[]; facts: PlanFact[]; learned: PlanLearned[];
  counts: Record<FactPlan, number> & { masked: number; create: number; learned: number };
  masked: Masked[];
}
export interface ImportBatch {
  id: string; at: number; by: string; from: string; format: 'json' | 'md' | 'docs'; keepStatus: boolean; sha256: string;
  /** A document import: the files stored as documents (service DOCS_SERVICE, repo import:<id>). */
  docs?: { repo: string; path: string; node: string }[];
  facts: { id: number; hash: string }[]; learned: number[]; nodes: number[]; replaced: ItemSnap[];
  counts: { facts: number; confirmed: number; learned: number; nodes: number; masked: number; failed: number; docs?: number; found?: number };
  undone?: { at: number; by: string; left: string[] };
}
export interface ImportOptions { keepStatus?: boolean; map?: Record<string, string>; include?: string[] }

export class KnowledgeTransferError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413, message: string) { super(message); this.name = 'KnowledgeTransferError'; }
}

const digestOf = (b: Pick<KnowledgeBundle, 'nodes' | 'facts' | 'learned'>) => createHash('sha256').update(canonicalJson({ nodes: b.nodes, facts: b.facts, learned: b.learned })).digest('hex');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const CHILD = new Set(['repo', 'env', 'cloud']);
const iso = (t: number) => new Date(t).toISOString();

/** The words two texts share over all their words (0–1): the duplicate check of the plan. */
export function alike(a: string, b: string): number {
  const x = new Set(searchWords(a, 200)), y = new Set(searchWords(b, 200));
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** A node's own part of a path: its name, or for a repository, environment or cloud account its part of the id. */
function segment(n: TreeNode): string { return n.parent && CHILD.has(n.kind) ? n.id.slice(n.parent.length + 1) : n.name; }
export function pathOf(tree: KnowledgeTree, id: string): string[] {
  const n = tree.nodes.get(id);
  if (!n) return [id];
  return [...tree.ancestors(id).reverse(), id].map((x) => segment(tree.nodes.get(x)!));
}
/** The kind of a node id that is not on the tree. */
function kindOfId(id: string): string {
  if (/^service:[^/]+\/repo:/.test(id)) return 'repo';
  if (/^service:[^/]+\/env:/.test(id)) return 'env';
  if (/^service:[^/]+\/cloud:/.test(id)) return 'cloud';
  const m = /^([a-z]+):/.exec(id);
  return m?.[1] === 'org' ? 'team' : m?.[1] ?? 'node';
}
const parentOfId = (id: string): string | undefined => (/^(service:[^/]+)\//.exec(id)?.[1]);

/** Find a node of the tree by its id, its path of names (acme/platform/payments) or a name only one node has. */
export function findNode(tree: KnowledgeTree, q: string): string {
  const s = q.trim();
  if (tree.has(s)) return s;
  const parts = s.split('/').map((x) => x.trim()).filter(Boolean);
  const byPath = [...tree.nodes.keys()].filter((id) => { const p = pathOf(tree, id); return p.length >= parts.length && p.slice(-parts.length).join('/') === parts.join('/'); });
  if (byPath.length === 1) return byPath[0]!;
  if (byPath.length > 1) throw new KnowledgeTransferError(400, `"${q}" is more than one node: ${byPath.slice(0, 5).join(', ')}; give its id or a longer path`);
  for (const pre of ['org:', 'service:', 'host:', 'cluster:', 'runner:']) if (tree.has(pre + s)) return pre + s;
  throw new KnowledgeTransferError(404, `no node "${q}" in the knowledge tree`);
}

// ---------------------------------------------------------------- Markdown
const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'node';
const esc = (t: string) => t.split('\n').map((l) => (/^\s*(#|<!--|---|\\)/.test(l) ? `\\${l}` : l)).join('\n');
const unesc = (t: string) => t.split('\n').map((l) => (l.startsWith('\\') ? l.slice(1) : l)).join('\n');
const fm = (o: Record<string, unknown>) => `---\n${Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n`;
const meta = (o: unknown) => `<!-- dop ${JSON.stringify(o).replace(/--/g, '-\\u002d')} -->`;

function parseFm(text: string): { head: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { head: {}, body: text };
  const head: Record<string, unknown> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    try { head[kv[1]!] = JSON.parse(kv[2]!); } catch { head[kv[1]!] = kv[2]!.trim(); }
  }
  return { head, body: text.slice(m[0].length) };
}
const parseMeta = (line: string): Record<string, unknown> | undefined => {
  const m = /^<!-- dop (.*) -->$/.exec(line.trim());
  if (!m) return undefined;
  try { const v = JSON.parse(m[1]!) as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined; } catch { return undefined; }
};
const when = (t?: number) => (t ? iso(t).slice(0, 10) : '');

/** The bundle as Markdown files: README.md (what it is, the stamps), then one file a node, in folders as the tree. */
export function toMarkdown(b: KnowledgeBundle): ZipFile[] {
  const byNode = new Map<string, { facts: XFact[]; learned: XLearned[]; links: XLearned[] }>();
  const slot = (id: string) => { let s = byNode.get(id); if (!s) byNode.set(id, s = { facts: [], learned: [], links: [] }); return s; };
  for (const f of b.facts) slot(f.node).facts.push(f);
  for (const l of b.learned) (l.kind === 'node' ? slot(l.node).learned : slot(l.node).links).push(l);
  const nodes = new Map(b.nodes.map((n) => [n.id, n]));
  // a node with something to say, and the nodes above it (so the folders read as the tree)
  const want = new Set<string>();
  for (const id of byNode.keys()) {
    let cur: string | undefined = id;
    while (cur && !want.has(cur)) {
      want.add(cur);
      cur = nodes.get(cur)?.parent;
      // above the exported branch: not in the file
      if (cur && !nodes.has(cur)) break;
    }
  }
  const files: ZipFile[] = [];
  const used = new Set<string>();
  const dirOf = new Map<string, string>();
  const place = (id: string): string => {
    const had = dirOf.get(id);
    if (had !== undefined) return had;
    const n = nodes.get(id);
    const base = n?.parent && nodes.has(n.parent) ? `${place(n.parent)}/` : n ? '' : '_other/';
    let p = `${base}${slugOf(n ? n.path[n.path.length - 1]! : id)}`;
    for (let i = 2; used.has(p); i++) p = `${base}${slugOf(n ? n.path[n.path.length - 1]! : id)}-${i}`;
    used.add(p);
    dirOf.set(id, p);
    return p;
  };
  const order = [...want].sort((a, b) => (nodes.get(a)?.path.length ?? 9) - (nodes.get(b)?.path.length ?? 9) || a.localeCompare(b));
  const toc: string[] = [];
  for (const id of order) {
    const n = nodes.get(id);
    const s = byNode.get(id) ?? { facts: [], learned: [], links: [] };
    const path = `${place(id)}.md`;
    const own = s.learned[0];
    const lines = [fm({ node: id, kind: n?.kind ?? kindOfId(id), title: n?.title ?? id, path: n?.path ?? [id], ...(n?.parent ? { parent: n.parent } : {}), ...(own ? { learned: own } : {}) }),
      `# ${n?.title ?? id}`, '', `${n ? n.path.join(' › ') : id}`, ''];
    if (s.facts.length) {
      lines.push('## Facts', '');
      for (const f of s.facts) {
        const { text, node: _node, ...rest } = f;
        lines.push(`### F${f.id} · ${f.status}${f.always ? ' · always' : ''} · ${f.author}${f.confirmedBy ? `, confirmed by ${f.confirmedBy}${f.confirmedAt ? ` ${when(f.confirmedAt)}` : ''}` : ''}`, meta(rest), esc(text), '');
      }
    }
    if (s.links.length) {
      lines.push('## Links', '');
      for (const l of s.links) lines.push(`- L${l.id} · ${l.rel ?? 'uses'} → ${l.target ?? '?'} · ${l.status} ${meta(l)}`);
      lines.push('');
    }
    files.push({ path, text: lines.join('\n') });
    toc.push(`- [${n ? n.path.join(' › ') : id}](${encodeURI(path)}): ${s.facts.length} fact${s.facts.length === 1 ? '' : 's'}${s.links.length ? `, ${s.links.length} link${s.links.length === 1 ? '' : 's'}` : ''}`);
  }
  const readme = [fm({ schema: b.schema, format: 'md', profile: b.profile, exportedAt: b.exportedAt, exportedBy: b.exportedBy, scope: b.scope, history: b.history, digest: b.digest, masked: b.masked, nodes: b.nodes }),
    `# Knowledge of ${b.profile}${b.scope ? `: ${b.scope.path.join(' › ')}` : ''}`, '',
    `Exported by ${b.exportedBy} on ${b.exportedAt}. ${b.facts.length} facts, ${b.learned.length} learned nodes and links.`, '',
    'Each file is one node of the knowledge tree. Edit the text under a fact\'s heading to change it; add a fact with a',
    'heading `### New` and its text below; delete a fact\'s block to leave it out of an import. Keep the `<!-- dop … -->`',
    'lines and the front-matter: they carry the ids and stamps. dop import shows every change before anything is stored.', '',
    ...toc, ''].join('\n');
  return [{ path: 'README.md', text: readme }, ...files];
}

const byId = (a: { id: number }, b: { id: number }) => (a.id > 0 ? 0 : 1) - (b.id > 0 ? 0 : 1) || (a.id > 0 ? a.id - b.id : b.id - a.id);
/** Markdown files (as exported, maybe edited) back into a bundle. */
export function fromMarkdown(files: ZipFile[]): KnowledgeBundle {
  const md = files.filter((f) => /\.md$/i.test(f.path));
  const readme = md.find((f) => /(^|\/)README\.md$/i.test(f.path) && parseFm(f.text).head.schema !== undefined);
  const head = readme ? parseFm(readme.text).head : {};
  if (readme && head.schema !== KNOWLEDGE_SCHEMA) throw new KnowledgeTransferError(400, `not a knowledge export (schema ${KNOWLEDGE_SCHEMA})`);
  const facts: XFact[] = [];
  const learned: XLearned[] = [];
  const nodes = new Map<string, XNode>((Array.isArray(head.nodes) ? head.nodes as XNode[] : []).filter((n) => n && typeof n.id === 'string').map((n) => [n.id, n]));
  let fresh = 0;
  for (const f of md) {
    if (f === readme) continue;
    const { head: h, body } = parseFm(f.text);
    const node = typeof h.node === 'string' ? h.node : undefined;
    if (!node) continue;
    if (!nodes.has(node)) nodes.set(node, { id: node, kind: typeof h.kind === 'string' ? h.kind : kindOfId(node), name: node.replace(/^[a-z]+:/, ''), title: typeof h.title === 'string' ? h.title : node, path: Array.isArray(h.path) ? (h.path as unknown[]).map(String) : [node], ...(typeof h.parent === 'string' ? { parent: h.parent } : {}) });
    if (h.learned && typeof h.learned === 'object') learned.push(h.learned as XLearned);
    let section = '';
    let cur: { m?: Record<string, unknown>; id?: number; lines: string[] } | undefined;
    const flush = () => {
      if (!cur) return;
      const text = unesc(cur.lines.join('\n')).trim();
      const m = cur.m ?? {};
      if (text) {
        const status = (['confirmed', 'proposed', 'retired'] as const).includes(m.status as FactStatus) ? m.status as FactStatus : 'proposed';
        facts.push({ ...(m as Partial<XFact>), id: cur.id ?? -(++fresh), node, text, status, author: typeof m.author === 'string' ? m.author : '', authorKind: (m.authorKind as FactSource['kind']) ?? 'person',
          created: Number(m.created ?? 0), updated: Number(m.updated ?? 0), source: (m.source && typeof m.source === 'object' ? m.source : { kind: 'person', by: '' }) as FactSource });
      }
      cur = undefined;
    };
    for (const line of body.split(/\r?\n/)) {
      const h2 = /^##\s+(.*)$/.exec(line);
      if (h2 && !line.startsWith('###')) { flush(); section = h2[1]!.trim().toLowerCase(); continue; }
      if (section === 'facts') {
        const h3 = /^###\s*(.*)$/.exec(line);
        if (h3) { flush(); const id = /^F(\d+)\b/.exec(h3[1]!.trim()); cur = { lines: [], ...(id ? { id: Number(id[1]) } : {}) }; continue; }
        if (cur && !cur.m && !cur.lines.some((l) => l.trim()) && parseMeta(line)) { cur.m = parseMeta(line); continue; }
        if (cur) cur.lines.push(line);
      } else if (section === 'links' && /^\s*-\s/.test(line)) {
        const mm = /<!-- dop .* -->\s*$/.exec(line);
        const m = mm ? parseMeta(mm[0]) : undefined;
        if (m) { learned.push({ ...(m as unknown as XLearned), node }); continue; }
        const plain = /^\s*-\s+(?:L\d+\s*·\s*)?([a-z][a-z-]{0,30})\s*(?:→|->)\s*(\S+)/.exec(line);
        if (plain) learned.push({ id: -(++fresh), kind: 'edge', key: '', type: 'edge', name: plain[1]!, title: `${node} ${plain[1]} ${plain[2]}`, node, target: plain[2]!, rel: plain[1]!, status: 'accepted', confidence: 1, evidence: [], sources: [], version: 1, created: 0, updated: 0, by: '' });
      }
    }
    flush();
  }
  const b = {
    schema: KNOWLEDGE_SCHEMA, profile: typeof head.profile === 'string' ? head.profile : '?', exportedAt: typeof head.exportedAt === 'string' ? head.exportedAt : '', exportedBy: typeof head.exportedBy === 'string' ? head.exportedBy : '',
    scope: (head.scope && typeof head.scope === 'object' ? head.scope : null) as KnowledgeBundle['scope'], history: head.history === true,
    // the order of the export (by id, new ones last), so an unedited folder has the digest it was made with
    nodes: [...nodes.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)), facts: facts.sort(byId), learned: learned.sort(byId), masked: Array.isArray(head.masked) ? head.masked as Masked[] : [], digest: typeof head.digest === 'string' ? head.digest : '',
  } satisfies KnowledgeBundle;
  return b;
}

/** Is this a dop Markdown export (its README, or a node file with dop's front-matter), or a person's own Markdown? */
export function isDopMarkdown(files: ZipFile[]): boolean {
  return files.some((f) => {
    if (!/\.md$/i.test(f.path)) return false;
    const h = parseFm(f.text.replace(/^\uFEFF/, '')).head;
    return h.schema === KNOWLEDGE_SCHEMA || (typeof h.node === 'string' && KNOWLEDGE_NODE.test(h.node));
  });
}

// ---------------------------------------------------------------- the service
export interface KnowledgeTransferOptions {
  store: StateStore;
  know: KnowledgeStore;
  workspace: string;
  tree: () => KnowledgeTree;
  now?: () => number;
  /** Plain documents are read with the learn step's model, inside its budget (knowledge-doc-import.ts). */
  model?: ModelPort;
  learn?: DocsDeps['learn'];
  claude?: DocsDeps['claude'];
}
/** An upload that is a dop export. */
export type ExportRead = { kind?: 'export'; bundle: KnowledgeBundle; format: 'json' | 'md'; encrypted: boolean; sha256: string; digest: 'ok' | 'edited' };
/** An upload of a person's own documents (not a dop export). */
export interface DocsRead { kind: 'documents'; file: string; format: 'md' | 'txt' | 'zip'; encrypted: boolean; sha256: string; docs: DocFile[]; skipped: DocSkip[] }
export type DocsApplyOptions = DocsOptions & { mode?: 'facts' | 'documents' };

export class KnowledgeTransfer {
  private readonly redact = makeRedactor();
  constructor(private readonly o: KnowledgeTransferOptions) {}
  private get now(): number { return (this.o.now ?? Date.now)(); }

  /** A text through the secret guard: as it is, or masked with the kinds found. */
  private guard(text: string, ref: string, field: string, masked: Masked[]): string {
    const r = this.redact(text);
    if (r === text) return text;
    masked.push({ ref, field, kinds: secretKinds(text).length ? secretKinds(text) : ['secret'] });
    return r;
  }
  private guardSource(s: FactSource, ref: string, masked: Masked[]): FactSource {
    const out: FactSource = { ...s };
    if (out.note) out.note = this.guard(out.note, ref, 'source.note', masked);
    if (out.why) out.why = this.guard(out.why, ref, 'source.why', masked);
    if (out.evidence) out.evidence = out.evidence.map((e, i) => this.guard(e, ref, `source.evidence[${i}]`, masked));
    if (out.merged) out.merged = out.merged.map((m, i) => ({ ...m, text: this.guard(m.text, ref, `source.merged[${i}]`, masked) }));
    if (out.claim) out.claim = this.guardClaim(out.claim, ref, masked);
    if (out.origin) out.origin = { ...out.origin, title: this.guard(out.origin.title, ref, 'source.origin', masked) };
    return out;
  }

  private guardClaim(c: Claim, ref: string, masked: Masked[]): Claim {
    const g = (t: string, f: string) => this.guard(t, ref, `source.claim.${f}`, masked);
    return { ...c, ...(c.said ? { said: g(c.said, 'said') } : {}),
      ...(c.basis ? { basis: c.basis.map((b, i) => (b.kind === 'text' ? { ...b, text: g(b.text, `basis[${i}]`) } : 'quote' in b && b.quote ? { ...b, quote: g(b.quote, `basis[${i}]`) } : b)) } : {}) };
  }
  /** A claim out of a file: its days and names, and its grounds as text. Their ids and checks are the other profile's. */
  private foreignClaim(c: Claim, from: string): Claim | undefined {
    try {
      const out: Claim = { ...readClaim({ said: c.said, from: c.from }, (m) => new KnowledgeError(400, m)),
        ...(Array.isArray(c.basis) && c.basis.length ? { basis: c.basis.slice(0, MAX_BASIS).map((b) => ({ kind: 'text' as const, text: b.kind === 'text' ? String(b.text).slice(0, 1000) : `${from}: ${groundText(b)}` })) } : {}) };
      return Object.keys(out).length ? out : undefined;
    } catch { return undefined; }
  }

  // ---------------------------------------------------------------- export
  bundle(o: { by: string; node?: string; history?: boolean }): KnowledgeBundle {
    const tree = this.o.tree();
    const root = o.node ? findNode(tree, o.node) : undefined;
    const inScope = root ? new Set(tree.subtree(root)) : undefined;
    const has = (id: string) => (inScope ? inScope.has(id) : !id.startsWith('task:'));
    const masked: Masked[] = [];
    const statuses: FactStatus[] = o.history ? ['confirmed', 'proposed', 'retired'] : ['confirmed', 'proposed'];
    const all = this.o.know.listFacts({ status: statuses, limit: MAX_EXPORT_FACTS + 1 });
    if (all.length > MAX_EXPORT_FACTS) throw new KnowledgeTransferError(413, `more than ${MAX_EXPORT_FACTS} facts: export one branch at a time`);
    const facts = all.filter((f) => has(f.node)).sort((a, b) => a.id - b.id).map((f) => this.xfact(f, !!o.history, masked));
    const lstat: LearnedStatus[] = o.history ? ['accepted', 'review', 'rejected'] : ['accepted', 'review'];
    const learned = this.o.know.listLearned({ status: lstat, limit: MAX_EXPORT_FACTS }).filter((l) => has(l.node)).sort((a, b) => a.id - b.id).map((l) => this.xlearned(l, !!o.history, masked));
    const ids = new Set<string>(inScope ?? [...tree.nodes.keys()]);
    for (const f of facts) ids.add(f.node);
    for (const l of learned) { ids.add(l.node); if (l.target && tree.has(l.target)) ids.add(l.target); }
    const nodes: XNode[] = [...ids].sort().map((id) => {
      const n = tree.nodes.get(id);
      return n ? { id, kind: n.kind, name: n.name, title: n.title, path: pathOf(tree, id), ...(n.parent ? { parent: n.parent } : {}) } : { id, kind: kindOfId(id), name: id.replace(/^[a-z]+:/, ''), title: id, path: [id], ...(parentOfId(id) ? { parent: parentOfId(id)! } : {}) };
    });
    const body = { nodes, facts, learned };
    return { schema: KNOWLEDGE_SCHEMA, profile: this.o.workspace, exportedAt: iso(this.now), exportedBy: o.by, scope: root ? { node: root, path: pathOf(tree, root) } : null, history: !!o.history, ...body, masked, digest: digestOf(body) };
  }

  private xfact(f: Fact, history: boolean, masked: Masked[]): XFact {
    const ref = `F${f.id}`;
    const { imported, ...rest } = f.source;
    const hist = this.o.know.history(f.id);
    const confirmedAt = imported?.confirmedAt ?? [...hist].reverse().find((h) => h.status === 'confirmed' && /^(added|confirmed)/.test(h.action))?.at;
    const check = [...hist].reverse().find((h) => /check/i.test(h.action));
    // the source as the file had it when this fact came from an import (its note was the import's)
    const source: FactSource = imported ? { ...rest, kind: imported.kind, by: imported.by } : { ...rest };
    if (imported) { if (imported.note) source.note = imported.note; else delete source.note; }
    const confirmedBy = f.status === 'confirmed' ? (imported?.status === 'confirmed' ? imported.confirmedBy : undefined) ?? f.decidedBy : undefined;
    return {
      id: f.id, node: f.node, text: this.guard(f.text, ref, 'text', masked), status: f.status, ...(f.always ? { always: true } : {}), ...(f.expires ? { expires: f.expires } : {}),
      ...(typeof f.source.confidence === 'number' ? { confidence: f.source.confidence } : {}),
      author: imported?.by ?? f.by, authorKind: imported?.kind ?? f.source.kind,
      ...(confirmedBy ? { confirmedBy } : {}), ...(f.status === 'confirmed' && confirmedAt ? { confirmedAt } : {}),
      created: imported?.created ?? f.created, updated: imported?.updated ?? f.updated, ...(f.replaces ? { replaces: f.replaces } : {}),
      ...(imported?.checked ? { checked: imported.checked } : check ? { checked: { at: check.at, by: check.by } } : {}),
      source: this.guardSource(source, ref, masked),
      ...(history ? { history: hist.map((h) => ({ ...h, text: this.guard(h.text, ref, 'history', masked) })) } : {}),
    };
  }

  private xlearned(l: LearnedItem, history: boolean, masked: Masked[]): XLearned {
    const ref = `L${l.id}`;
    const { workspace: _ws, ...rest } = l;
    return {
      ...rest, title: this.guard(l.title, ref, 'title', masked), ...(l.why ? { why: this.guard(l.why, ref, 'why', masked) } : {}),
      evidence: l.evidence.map((e, i) => this.guard(e, ref, `evidence[${i}]`, masked)), sources: l.sources.map((s) => ({ ...s, title: this.guard(s.title, ref, 'sources', masked) })),
      ...(history ? { history: this.o.know.learnedHistory(l.id) } : {}),
    };
  }

  /** The export as a file: JSON or a zip of Markdown, optionally encrypted. The caller checked who may. */
  async exportFile(o: { by: string; node?: string; history?: boolean; format?: 'json' | 'md'; passphrase?: string; recipient?: string; logN?: number; layout?: 'files'; via?: string }) {
    const format = o.format ?? 'json';
    if (format !== 'json' && format !== 'md') throw new KnowledgeTransferError(400, 'format is json or md');
    if (o.passphrase !== undefined && o.recipient !== undefined) throw new KnowledgeTransferError(400, 'a passphrase or an age recipient (age1…), not both');
    if (o.passphrase !== undefined && [...o.passphrase].length < 12) throw new KnowledgeTransferError(400, 'the passphrase is at least 12 characters (better: several words)');
    if (o.recipient !== undefined) { try { parseRecipient(o.recipient); } catch (e) { throw new KnowledgeTransferError(400, (e as Error).message); } }
    const encrypted = o.passphrase !== undefined || o.recipient !== undefined;
    if (o.layout === 'files' && (format !== 'md' || encrypted)) throw new KnowledgeTransferError(400, 'layout files is for an unencrypted Markdown export');
    const b = this.bundle(o);
    const stem = `${this.o.workspace}${b.scope ? `-${slugOf(b.scope.path.join('-'))}` : ''}.knowledge`;
    let files: ZipFile[] | undefined;
    let plain: Buffer;
    if (format === 'json') plain = Buffer.from(`${JSON.stringify(b, null, 2)}\n`);
    else { files = toMarkdown(b); plain = zip(files, this.now); }
    const file = encrypted ? await encryptAsync(plain, o.passphrase !== undefined ? { passphrase: o.passphrase, ...(o.logN ? { logN: o.logN } : {}) } : { recipients: [o.recipient!] }) : plain;
    const sha256 = sha(file);
    this.o.store.audit({ actor: o.by, kind: 'knowledge.exported', data: { workspace: this.o.workspace, format, encrypted: encrypted ? (o.passphrase !== undefined ? 'passphrase' : 'age-recipient') : false, ...(o.recipient ? { recipient: o.recipient.trim() } : {}),
      node: b.scope?.node ?? null, history: b.history, facts: b.facts.length, learned: b.learned.length, masked: b.masked.length, sha256, ...(o.via ? { via: o.via } : {}) } });
    const filename = `${stem}${format === 'json' ? '.json' : '.zip'}${encrypted ? '.age' : ''}`;
    return { name: this.o.workspace, format, encrypted, filename, file, bytes: file.length, sha256, counts: { nodes: b.nodes.length, facts: b.facts.length, learned: b.learned.length, ...(files ? { files: files.length } : {}) }, masked: b.masked,
      ...(o.layout === 'files' && files ? { files } : {}) };
  }

  // ---------------------------------------------------------------- import
  /** The bundle of an upload: JSON text, a zip or Markdown files, any of them in an age file. A person's own notes are refused here (readAny takes them). */
  async read(input: { text?: unknown; file?: unknown; files?: unknown; passphrase?: unknown; identity?: unknown; name?: unknown }): Promise<ExportRead> {
    const r = await this.readAny(input);
    if (r.kind === 'documents') throw new KnowledgeTransferError(400, `not a knowledge export: ${r.file || 'the file'} is your own Markdown or text; import it as documents`);
    return r;
  }

  /**
   * An upload as a dop export (JSON, its Markdown zip, one of its node files) or as a person's own documents: any
   * .md, .markdown or .txt file, or a zip of them, without dop's front-matter. Either may be in an age file.
   */
  async readAny(input: { text?: unknown; file?: unknown; files?: unknown; passphrase?: unknown; identity?: unknown; name?: unknown }): Promise<ExportRead | DocsRead> {
    let raw: Buffer | undefined;
    let files: ZipFile[] | undefined;
    let encrypted = false;
    const name = typeof input.name === 'string' ? input.name.replace(/\\/g, '/').split('/').pop()!.trim().slice(0, 200) : '';
    if (Array.isArray(input.files)) {
      if (input.files.length > 5000 || !input.files.every((f) => f && typeof (f as ZipFile).path === 'string' && typeof (f as ZipFile).text === 'string')) throw new KnowledgeTransferError(400, 'files: up to 5000, each { path, text }');
      files = input.files as ZipFile[];
    } else if (typeof input.file === 'string') raw = Buffer.from(input.file, 'base64');
    else if (typeof input.text === 'string') raw = Buffer.from(input.text, 'utf8');
    else throw new KnowledgeTransferError(400, 'text (the JSON), file (base64: JSON, zip, Markdown, text or an age file) or files ([{ path, text }]) is needed');
    if (raw && !raw.length) throw new KnowledgeTransferError(400, `${name || 'the file'} is empty`);
    if (raw && raw.length > IMPORT_FILE_BYTES) throw new KnowledgeTransferError(413, `${name || 'the file'} is ${mb(raw.length)}: an import takes files up to ${mb(IMPORT_FILE_BYTES)}`);
    if (files && files.reduce((n, f) => n + Buffer.byteLength(f.text), 0) > IMPORT_FILE_BYTES) throw new KnowledgeTransferError(413, `the files are more than ${mb(IMPORT_FILE_BYTES)} in all: an import takes up to ${mb(IMPORT_FILE_BYTES)}`);
    if (raw && isAge(raw)) {
      const from: AgeFrom | undefined = typeof input.passphrase === 'string' && input.passphrase ? { passphrase: input.passphrase } : typeof input.identity === 'string' && input.identity ? { identities: input.identity } : undefined;
      if (!from) throw new KnowledgeTransferError(400, 'the file is encrypted: give its passphrase or the identity (AGE-SECRET-KEY-1…) it was made for');
      try { raw = await decryptAsync(raw, from); } catch (e) { if (e instanceof AgeError) throw new KnowledgeTransferError(e.code === 'no-match' ? 403 : 400, e.message); throw e; }
      encrypted = true;
    }
    const sha256 = raw ? sha(raw) : sha(canonicalJson(files));
    const plain = name.replace(/\.age$/i, '');
    const docs = (entries: { path: string; data: Buffer }[], format: DocsRead['format']): DocsRead => {
      const d = docFiles(entries);
      if (!d.files.length) {
        const why = d.skipped.length ? `: ${d.skipped.slice(0, 5).map((x) => `${x.path} (${x.why})`).join(', ')}${d.skipped.length > 5 ? ', …' : ''}` : '';
        throw new KnowledgeTransferError(400, format === 'zip' ? `the zip has no dop export and no Markdown or text file (.md, .markdown, .txt) to import${why}` : `nothing to import in ${plain || 'the file'}${why}`);
      }
      return { kind: 'documents', file: plain || (format === 'zip' ? 'upload.zip' : 'upload.md'), format, encrypted, sha256, docs: d.files, skipped: d.skipped };
    };
    try {
      if (raw && isZip(raw)) {
        const entries = unzipEntries(raw);
        const asText = entries.filter((e) => /\.md$/i.test(e.path)).map((e) => ({ path: e.path, text: e.data.toString('utf8') }));
        if (isDopMarkdown(asText)) files = asText;
        else return docs(entries, 'zip');
      }
      if (files) {
        if (!isDopMarkdown(files)) return docs(files.map((f) => ({ path: f.path, data: Buffer.from(f.text, 'utf8') })), 'zip');
        return this.exportRead(fromMarkdown(files), 'md', encrypted, sha256);
      }
      if (raw!.subarray(0, 8000).includes(0) && !/^\xff\xfe|^\xfe\xff/.test(raw!.subarray(0, 2).toString('latin1'))) throw new KnowledgeTransferError(400, `${plain || 'the file'} is not a text file: import a dop export (JSON or its Markdown zip), Markdown or text (.md, .markdown, .txt), or a zip of them`);
      const text = raw!.toString('utf8').replace(/^\uFEFF/, '');
      // a name says what it is; without one, Markdown by its look (front-matter or a heading first)
      const docName = DOC_EXT.test(plain) || (!plain && /^\s*(---|#{1,6}\s)/.test(text));
      if (/^\s*---/.test(text) && isDopMarkdown([{ path: 'node.md', text }])) return this.exportRead(fromMarkdown([{ path: 'node.md', text }]), 'md', encrypted, sha256);
      if (/^\s*[{[]/.test(text) && !docName) {
        let j: unknown;
        try { j = JSON.parse(text); } catch { throw new KnowledgeTransferError(400, 'not a knowledge export: the JSON does not parse'); }
        const bundle = j as KnowledgeBundle;
        if (!bundle || typeof bundle !== 'object' || bundle.schema !== KNOWLEDGE_SCHEMA) throw new KnowledgeTransferError(400, `not a knowledge export (schema ${KNOWLEDGE_SCHEMA})`);
        return this.exportRead(bundle, 'json', encrypted, sha256);
      }
      if (docName) return docs([{ path: plain || 'upload.md', data: raw! }], /\.txt$/i.test(plain) ? 'txt' : 'md');
      throw new KnowledgeTransferError(400, 'not a knowledge export: neither JSON, a zip nor Markdown (your own notes: give a .md, .markdown or .txt file name)');
    } catch (e) { if (e instanceof ZipError) throw new KnowledgeTransferError(400, e.message); throw e; }
  }

  private exportRead(bundle: KnowledgeBundle, format: 'json' | 'md', encrypted: boolean, sha256: string): ExportRead {
    if (!Array.isArray(bundle.facts) || !Array.isArray(bundle.nodes ?? []) || !Array.isArray(bundle.learned ?? [])) throw new KnowledgeTransferError(400, 'facts, nodes and learned are lists');
    bundle.nodes ??= []; bundle.learned ??= []; bundle.masked ??= [];
    if (bundle.facts.length > MAX_EXPORT_FACTS) throw new KnowledgeTransferError(413, `at most ${MAX_EXPORT_FACTS} facts in one import`);
    for (const f of bundle.facts) if (!f || typeof f.node !== 'string' || typeof f.text !== 'string') throw new KnowledgeTransferError(400, 'every fact has a node and a text');
    for (const l of bundle.learned) if (!l || (l.kind !== 'node' && l.kind !== 'edge') || typeof l.node !== 'string') throw new KnowledgeTransferError(400, 'every learned item is a node or an edge, on a node');
    const digest = bundle.digest && bundle.digest === digestOf(bundle) ? 'ok' : 'edited';
    return { kind: 'export', bundle, format, encrypted, sha256, digest };
  }

  /** May this person keep the statuses of the file? Only their own export of this same profile. */
  private keepAllowed(b: KnowledgeBundle, by: string): { allowed: boolean; why?: string } {
    if (b.profile !== this.o.workspace) return { allowed: false, why: `the file is of profile ${b.profile}, not ${this.o.workspace}: its facts come in as proposed` };
    if (b.exportedBy !== by) return { allowed: false, why: `the file was exported by ${b.exportedBy || 'someone else'}: only your own export keeps its statuses` };
    return { allowed: true };
  }

  plan(r: ExportRead, by: string, o: ImportOptions = {}): KnowledgePlan {
    const b = r.bundle;
    const tree = this.o.tree();
    const keep = this.keepAllowed(b, by);
    const keepOn = !!o.keepStatus && keep.allowed;
    const include = new Set(o.include ?? []);
    const masked: Masked[] = [];
    // the nodes: those of the file and every node a fact or a link names
    const xnodes = new Map(b.nodes.filter((n) => n && typeof n.id === 'string').map((n) => [n.id, n]));
    const need = (id: string) => { if (!xnodes.has(id)) xnodes.set(id, { id, kind: kindOfId(id), name: id.replace(/^[a-z]+:/, ''), title: id, path: [id], ...(parentOfId(id) ? { parent: parentOfId(id)! } : {}) }); };
    for (const f of b.facts) if (!f.node.startsWith('task:')) need(f.node);
    for (const l of b.learned) { need(l.node); if (l.target) need(l.target); }
    const depth = (n: XNode) => n.path?.length ?? 1;
    const plan = new Map<string, PlanNode>();
    const targetPaths = new Map([...tree.nodes.keys()].map((id) => [pathOf(tree, id).join('/'), id]));
    for (const n of [...xnodes.values()].sort((a, b) => depth(a) - depth(b) || a.id.localeCompare(b.id))) {
      const base = { id: n.id, path: n.path ?? [n.id], kind: n.kind, title: n.title ?? n.id };
      const m = o.map?.[n.id];
      if (m === 'skip') { plan.set(n.id, { ...base, status: tree.has(n.id) ? 'known' : 'unknown', action: 'skip', why: 'left out' }); continue; }
      if (m && m !== 'create') {
        if (!tree.has(m)) throw new KnowledgeTransferError(400, `map: ${m} is not a node of this tree`);
        plan.set(n.id, { ...base, status: 'mapped', action: 'use', to: m });
        continue;
      }
      if (tree.has(n.id)) { plan.set(n.id, { ...base, status: 'known', action: 'use', to: n.id }); continue; }
      const byPath = n.path && n.path.length > 1 ? targetPaths.get(n.path.join('/')) : undefined;
      if (byPath) { plan.set(n.id, { ...base, status: 'mapped', action: 'use', to: byPath, why: 'the same place in the tree' }); continue; }
      const last = n.path?.[n.path.length - 1];
      const same = [...tree.nodes.values()].filter((t) => t.kind === n.kind && segment(t) === last);
      if (same.length === 1) { plan.set(n.id, { ...base, status: 'mapped', action: 'use', to: same[0]!.id, why: `the only ${n.kind} named ${last}` }); continue; }
      const parent = n.parent ? plan.get(n.parent) : undefined;
      if (n.kind === 'env' || n.kind === 'cloud' || (n.kind === 'repo' && !(parent && parent.action === 'create'))) {
        if (parent && parent.action !== 'skip' && parent.to) { plan.set(n.id, { ...base, status: 'mapped', action: 'use', to: parent.to, why: `not on this tree: its facts go on ${parent.to}` }); continue; }
        plan.set(n.id, { ...base, status: 'unknown', action: 'skip', why: 'not on this tree, and nothing above it is' });
        continue;
      }
      if (!KNOWLEDGE_NODE.test(n.id)) { plan.set(n.id, { ...base, status: 'unknown', action: 'skip', why: 'not a node id' }); continue; }
      plan.set(n.id, { ...base, status: 'unknown', action: 'create', to: n.id, why: 'not on this tree: created as an accepted learned node' });
    }
    // the facts
    const exportedAt = Date.parse(b.exportedAt) || 0;
    const sameProfile = b.profile === this.o.workspace;
    const here = new Map<string, Fact[]>();
    const factsOn = (node: string) => { let l = here.get(node); if (!l) here.set(node, l = this.o.know.listFacts({ nodes: [node], status: ['confirmed', 'proposed'], limit: 5000 })); return l; };
    const byRef = new Map<string, Fact>();
    for (const f of this.o.know.listFacts({ status: ['confirmed', 'proposed'], limit: MAX_EXPORT_FACTS })) if (f.source.imported?.from === b.profile) byRef.set(f.source.imported.ref, f);
    const taken: { node: string; text: string; ref: string }[] = [];
    const facts: PlanFact[] = b.facts.map((f) => {
      const ref = f.id > 0 ? `F${f.id}` : `new-${-f.id}`;
      const base = { ref, node: f.node, status: f.status };
      const n = plan.get(f.node);
      if (f.node.startsWith('task:')) return { ...base, text: f.text, plan: 'skipped', why: 'a task scratchpad stays with its task' };
      if (!n || n.action === 'skip' || !n.to) return { ...base, text: f.text, plan: 'skipped', why: n?.why ?? 'its node is left out' };
      if (f.status === 'retired') return { ...base, text: f.text, plan: 'skipped', to: n.to, why: 'retired in the file' };
      const m0 = masked.length;
      const text = this.guard(f.text.trim(), ref, 'text', masked);
      const mk = masked.length > m0 ? masked[masked.length - 1]!.kinds : undefined;
      const to = n.to;
      const out = { ...base, to, text, ...(mk ? { masked: mk } : {}), becomes: (keepOn ? f.status : 'proposed') as FactStatus };
      if (!text || text.length > 2000) return { ...out, plan: 'invalid', why: 'a fact has 1 to 2000 characters' };
      if (!KNOWLEDGE_NODE.test(to)) return { ...out, plan: 'invalid', why: `"${to}" is not a node id` };
      const exact = factsOn(to).find((x) => x.hash === factHash(text));
      const ex = (x: Fact) => ({ id: x.id, text: x.text, status: x.status });
      if (exact) return { ...out, plan: 'same', existing: ex(exact) };
      const inFile = taken.find((t) => t.node === to && factHash(t.text) === factHash(text));
      if (inFile) return { ...out, plan: 'duplicate', why: `the same text as ${inFile.ref} of this file` };
      // the same fact by its origin: one imported from this fact before, or (same profile) the fact itself
      let mine = f.id > 0 ? byRef.get(`F${f.id}`) : undefined;
      if (!mine && sameProfile && f.id > 0) { const x = this.o.know.getFact(f.id); if (x && x.status !== 'retired' && (!f.created || x.created === f.created)) mine = x; }
      if (mine) {
        const keepIt = { ...out, existing: ex(mine) };
        if (mine.updated > exportedAt && exportedAt) return include.has(ref) ? { ...keepIt, plan: 'changed', why: 'changed here since the export too: yours replaces it when confirmed' } : { ...keepIt, plan: 'conflict', why: 'changed here since the export too: pick which one stays' };
        taken.push({ node: to, text, ref });
        return { ...keepIt, plan: 'changed' };
      }
      let best: { f: Fact; s: number } | undefined;
      for (const x of factsOn(to)) { const s = alike(text, x.text); if (s >= DUPLICATE_SCORE && (!best || s > best.s)) best = { f: x, s }; }
      if (best && !include.has(ref)) return { ...out, plan: 'duplicate', existing: ex(best.f), score: Math.round(best.s * 100) / 100, why: `${Math.round(best.s * 100)}% alike F${best.f.id}` };
      taken.push({ node: to, text, ref });
      return { ...out, plan: 'new' };
    });
    // learned nodes and links
    const learned: PlanLearned[] = b.learned.map((l) => {
      const ref = l.id > 0 ? `L${l.id}` : `new-L${-l.id}`;
      const node = plan.get(l.node);
      const target = l.target ? plan.get(l.target) : undefined;
      const base = { ref, kind: l.kind, title: l.title ?? l.node, node: node?.to ?? l.node, ...(l.kind === 'edge' ? { target: target?.to ?? l.target, rel: l.rel ?? 'uses' } : {}) };
      if (!node || node.action === 'skip' || (l.kind === 'edge' && (!target || target.action === 'skip'))) return { ...base, plan: 'skipped', why: 'its node is left out' };
      if (l.status === 'rejected' && !keepOn) return { ...base, plan: 'skipped', why: 'rejected in the file' };
      if (l.kind === 'node' && (node.status !== 'unknown')) return { ...base, plan: 'same', why: 'on this tree already' };
      if (l.kind === 'edge' && base.node === base.target) return { ...base, plan: 'skipped', why: 'both ends are one node here' };
      const key = l.kind === 'node' ? `node:${base.node}` : `edge:${base.node}|${(l.rel ?? 'uses').toLowerCase()}|${base.target ?? ''}`;
      if (this.o.know.learnedByKey(key)) return { ...base, plan: 'same' };
      // a node the person creates is accepted (their choice), the rest as the file said (kept) or to review
      return { ...base, plan: 'new', becomes: l.kind === 'node' ? 'accepted' : keepOn ? l.status : 'review' };
    });
    const counts = { new: 0, changed: 0, same: 0, duplicate: 0, conflict: 0, invalid: 0, skipped: 0, masked: masked.length, create: [...plan.values()].filter((n) => n.action === 'create').length, learned: learned.filter((l) => l.plan === 'new').length };
    for (const f of facts) counts[f.plan]++;
    return {
      kind: 'export', name: this.o.workspace, from: b.profile, exportedAt: b.exportedAt, exportedBy: b.exportedBy, scope: b.scope ?? null, format: r.format, encrypted: r.encrypted, digest: r.digest,
      keepStatus: { asked: !!o.keepStatus, ...keep }, nodes: [...plan.values()], facts, learned, counts, masked,
    };
  }

  // ---------------------------------------------------------------- a person's own documents (knowledge-doc-import.ts)
  /** What the knowledge model read of an upload, by its sha256: a plan shown again (or the import) does not pay twice. */
  private extracted = new Map<string, Extraction>();
  private docsDeps(): DocsDeps {
    return { know: this.o.know, store: this.o.store, tree: this.o.tree(), workspace: this.o.workspace, guard: (t, ref, field, m) => this.guard(t, ref, field, m), redact: this.redact,
      alike, duplicateScore: DUPLICATE_SCORE, ...(this.o.model ? { model: this.o.model } : {}), ...(this.o.learn ? { learn: this.o.learn } : {}), ...(this.o.claude ? { claude: this.o.claude } : {}) };
  }
  private placed(r: DocsRead, o: DocsOptions) {
    try { return placeDocs({ tree: this.o.tree() }, r.docs, o); } catch (e) { const st = (e as { status?: number }).status; if (st === 400) throw new KnowledgeTransferError(400, (e as Error).message); throw e; }
  }

  /**
   * The plan of a document import: where each file goes, its sections, what reading it costs; with `extract`, the facts
   * the model found (read once an upload, inside the learn budget and the cap of one import), each checked against the
   * facts here. Nothing is stored.
   */
  async planDocs(r: DocsRead, o: DocsOptions = {}): Promise<DocsPlan> {
    const d = this.docsDeps();
    const pl = this.placed(r, o);
    const nodeOf = new Map(pl.files.filter((f) => f.node).map((f) => [f.f.path, f.node!]));
    const kept = r.docs.filter((f) => nodeOf.has(f.path));
    const parts = docParts(kept);
    let ai = docsAi(d, parts.length);
    // a read that asked what each fact is about serves the switch off too; one that did not is read again only on asking
    const find = o.find !== false;
    let ex = this.extracted.get(r.sha256);
    if (ex && find && !ex.found && o.extract) ex = undefined;
    if (o.extract && !ex) {
      const tree = d.tree;
      try { ex = await extractDocs(d, kept, (file) => { const n = nodeOf.get(file); return n ? { node: n, title: tree.nodes.get(n)?.title ?? pl.nodes.find((x) => x.to === n)?.title ?? n } : undefined; }, find); } catch (e) {
        const st = (e as { status?: number }).status;
        if (st === 409) throw new KnowledgeTransferError(409, (e as Error).message);
        throw e;
      }
      this.extracted.set(r.sha256, ex);
      for (const k of [...this.extracted.keys()].slice(0, Math.max(0, this.extracted.size - 20))) this.extracted.delete(k);
    }
    const masked: Masked[] = [];
    let routed: ReturnType<typeof routeDocFacts>;
    try { routed = routeDocFacts(d, ex, (file) => nodeOf.get(file), { find, root: pl.root, ...(o.parts ? { edits: o.parts } : {}), taken: new Set(pl.nodes.map((x) => x.to).filter((x): x is string => !!x)) }); } catch (e) {
      if ((e as { status?: number }).status === 400) throw new KnowledgeTransferError(400, (e as Error).message);
      throw e;
    }
    const facts = planDocFacts(d, ex, routed.at, new Set(o.include ?? []), masked);
    // the new parts count the facts that would come in on them; a node here, the new facts it gets
    const found = routed.parts.map((p) => { const mine = facts.filter((f) => f.part === p.key && f.plan === 'new'); return { ...p, facts: mine.length, sample: mine.slice(0, 2).map((f) => f.text.length > 160 ? `${f.text.slice(0, 160)}…` : f.text) }; });
    const made = new Set(found.filter((p) => p.action === 'create').map((p) => p.node));
    const on = new Map<string, number>();
    for (const f of facts) if (f.plan === 'new' && !made.has(f.node)) on.set(f.node, (on.get(f.node) ?? 0) + 1);
    const titleOf = (id: string) => d.tree.nodes.get(id)?.title ?? pl.nodes.find((x) => x.to === id)?.title ?? this.o.know.learnedByKey(`node:${id}`)?.title ?? id;
    const onNodes = [...on].map(([node, n]) => ({ node, title: titleOf(node), facts: n })).sort((a, b) => b.facts - a.facts);
    if (ex) ai = { ...ai, extracted: true, costUsd: ex.costUsd, dropped: ex.dropped.slice(0, 50), unread: ex.unread + Math.max(0, parts.length - ex.read - ex.unread) };
    const tree = d.tree;
    const files = pl.files.map(({ f, node, why }) => ({ path: f.path, title: docTitle(f), bytes: f.bytes, encoding: f.encoding, sections: docSections(f).length, chars: f.text.length, action: node ? 'use' as const : 'skip' as const, ...(node ? { node } : {}), ...(why ? { why } : {}) }));
    const counts = { files: files.filter((f) => f.action === 'use').length, sections: files.reduce((a, f) => a + (f.action === 'use' ? f.sections : 0), 0), new: 0, same: 0, duplicate: 0, invalid: 0, masked: masked.length, create: pl.nodes.filter((n) => n.action === 'create').length,
      parts: found.filter((p) => p.action === 'create' && p.facts > 0).length };
    for (const f of facts) counts[f.plan]++;
    return {
      kind: 'documents', name: this.o.workspace, file: r.file, format: r.format, encrypted: r.encrypted, layout: o.layout === 'one' ? 'one' : 'folders', root: pl.root, rootTitle: tree.nodes.get(pl.root)?.title ?? pl.root,
      nodes: pl.nodes, files, skipped: r.skipped, facts, find, parts: found, onNodes, ai, counts,
      ...(!counts.files ? { empty: pl.root ? 'every file is left out: pick a node for at least one' : 'this profile has no knowledge tree yet: add a company or a service first' } : {}),
    };
  }

  /**
   * Store a document import as one batch: the new nodes of its folders, every file as a document on its node (cut by its
   * headings, secrets masked), and (mode facts) the facts the model found as proposed, with the file and heading they
   * rest on. Mode documents stores the files only (no model, no cost).
   */
  async applyDocs(r: DocsRead, by: string, o: DocsApplyOptions = {}): Promise<{ batch: ImportBatch; plan: DocsPlan; failed: string[] }> {
    const mode = o.mode ?? (o.extract ? 'facts' : 'documents');
    const pl = await this.planDocs(r, { ...o, extract: mode === 'facts' });
    if (!pl.counts.files) throw new KnowledgeTransferError(409, `nothing to import: ${pl.empty ?? 'no file goes on a node'}`);
    const n = Math.max(0, ...this.batches().map((x) => Number(x.id.slice(1))), Number(this.o.know.getDraft<number>(`${DRAFT}next`)?.draft ?? 0)) + 1;
    const id = `I${n}`;
    this.o.know.setDraft(`${DRAFT}next`, n);
    const at = this.now;
    const from = `file ${r.file}`;
    const origin: LearnedOrigin = { kind: 'import', ref: id, title: `knowledge import of ${r.file}`, at };
    const failed: string[] = [];
    const masked: Masked[] = [];
    const batch: ImportBatch = { id, at, by, from, format: 'docs', keepStatus: false, sha256: r.sha256, facts: [], learned: [], nodes: [], replaced: [], docs: [], counts: { facts: 0, confirmed: 0, learned: 0, nodes: 0, masked: 0, failed: 0, docs: 0 } };
    // the folders' nodes, the higher ones first
    for (const nd of pl.nodes.filter((x) => x.action === 'create').sort((a, b) => a.folder.split('/').length - b.folder.split('/').length)) {
      try {
        const it = this.o.know.upsertLearned({ kind: 'node', type: 'team', name: nd.to!.replace(/^[a-z]+:/, ''), title: this.guard(nd.title, nd.folder, 'title', masked).slice(0, 200), node: nd.to!, status: 'accepted', confidence: 1,
          ...(nd.parent ? { parent: nd.parent } : {}), evidence: [`folder ${nd.folder} of ${r.file}`], source: origin, by });
        if (it.created) batch.nodes.push(it.item.id);
      } catch (e) { failed.push(`node ${nd.to}: ${(e as Error).message}`); }
    }
    // the parts the text names that are not here: learned nodes to review (an import never accepts one), the higher kinds first
    if (mode === 'facts') {
      const want = pl.parts.filter((p) => p.action === 'create' && p.facts > 0);
      for (let grew = true; grew;) { grew = false; for (const p of pl.parts) if (p.action === 'create' && !want.includes(p) && want.some((c) => c.parent === p.node)) { want.push(p); grew = true; } }
      const rank = { department: 0, team: 1, service: 2, host: 3, cluster: 3 } as const;
      let found = 0;
      for (const p of want.sort((a, b) => rank[a.kind] - rank[b.kind])) {
        try {
          const it = this.o.know.upsertLearned({ kind: 'node', type: p.kind, name: p.node!.replace(/^[a-z]+:/, ''), title: this.guard(p.title, p.key, 'title', masked).slice(0, 200), node: p.node!, status: 'review', confidence: 0.6,
            ...(p.parent ? { parent: p.parent } : {}), evidence: p.evidence.map((e) => this.guard(e, p.key, 'evidence', masked)), why: `named in ${r.file} (knowledge import ${id})`, source: origin, by });
          if (it.created) { batch.nodes.push(it.item.id); found++; }
        } catch (e) { failed.push(`part ${p.node}: ${(e as Error).message}`); }
      }
      if (found) batch.counts.found = found;
    }
    // every file as a document on its node: searchable, and what a fact of it is quoted from
    const repo = `import:${id}`;
    for (const f of pl.files.filter((x) => x.action === 'use')) {
      const doc = r.docs.find((x) => x.path === f.path)!;
      try {
        const chunks = docSections(doc).map((c, i) => ({ heading: this.guard(c.heading, `${f.path}#${i + 1}`, 'heading', masked).slice(0, 500), text: this.guard(c.text, `${f.path}#${i + 1}`, 'text', masked), node: f.node! }));
        this.o.know.putFile({ service: DOCS_SERVICE, repo, path: f.path, sha: sha(doc.text), commit: id, bytes: doc.bytes, chunks });
        batch.docs!.push({ repo, path: f.path, node: f.node! });
      } catch (e) { failed.push(`${f.path}: ${(e as Error).message}`); }
    }
    if (mode === 'facts') {
      for (const p of pl.facts.filter((x) => x.plan === 'new')) {
        const where = `${p.file}${p.heading ? `#${p.heading}` : ''}`;
        // the file is a document here, so its words are a ground code can look at (masked text is not quoted)
        let ground: Ground | undefined;
        try { ground = docGround(this.o.know, this.o.know.chunks({ service: DOCS_SERVICE, repo, path: p.file, limit: 1 })[0], p.quote, this.now); } catch { /* kept as its evidence */ }
        try {
          if (p.part && pl.parts.some((x) => x.key === p.part && x.action === 'create') && !this.o.know.learnedByKey(`node:${p.node}`)) throw new Error('its new part was not created');
          const x = this.o.know.addFact({ node: p.node, text: p.text, status: 'proposed',
            source: { kind: 'import', by, note: `knowledge import ${id} from ${r.file}`, evidence: [where, p.quote], why: `from ${where}`, origin, ...(ground ? { claim: { basis: [ground] } } : {}),
              imported: { batch: id, from, ref: p.ref, kind: 'import', by, status: 'proposed', note: where } } });
          batch.facts.push({ id: x.id, hash: x.hash });
          batch.counts.facts++;
        } catch (e) { failed.push(`${p.ref} on ${p.node}: ${(e as Error).message}`); }
      }
    }
    batch.counts.nodes = batch.nodes.length;
    batch.counts.docs = batch.docs!.length;
    batch.counts.masked = masked.length + pl.counts.masked;
    batch.counts.failed = failed.length;
    this.o.know.setDraft(`${DRAFT}${id}`, batch);
    this.o.store.audit({ actor: by, kind: 'knowledge.import.applied', data: { workspace: this.o.workspace, batch: id, from, format: 'docs', mode, encrypted: r.encrypted, sha256: r.sha256,
      docs: batch.counts.docs, facts: batch.counts.facts, nodes: batch.counts.nodes, masked: batch.counts.masked, failed: failed.length, ...(pl.ai.costUsd ? { costUsd: pl.ai.costUsd } : {}) } });
    return { batch, plan: pl, failed };
  }

  private batches(): ImportBatch[] {
    return [...this.o.know.drafts<ImportBatch>()].filter(([k]) => k.startsWith(DRAFT) && /^I:I\d+$/.test(k)).map(([, d]) => d.draft).sort((a, b) => b.at - a.at);
  }
  list(): ImportBatch[] { return this.batches(); }

  /** Store what the plan says, as one batch. Keep-status only for a person's own export of this profile, audited. */
  apply(r: ExportRead, by: string, o: ImportOptions = {}): { batch: ImportBatch; plan: KnowledgePlan; failed: string[] } {
    const pl = this.plan(r, by, o);
    if (o.keepStatus && !pl.keepStatus.allowed) throw new KnowledgeTransferError(403, pl.keepStatus.why ?? 'keep-status is for your own export of this profile');
    const keepOn = !!o.keepStatus;
    const b = r.bundle;
    const todo = pl.facts.filter((f) => f.plan === 'new' || f.plan === 'changed');
    const nodesToMake = pl.nodes.filter((n) => n.action === 'create');
    const learnedNew = pl.learned.filter((l) => l.plan === 'new');
    if (!todo.length && !nodesToMake.length && !learnedNew.length) throw new KnowledgeTransferError(409, 'nothing to import: every fact is here already, left out or invalid');
    const n = Math.max(0, ...this.batches().map((x) => Number(x.id.slice(1))), Number(this.o.know.getDraft<number>(`${DRAFT}next`)?.draft ?? 0)) + 1;
    const id = `I${n}`;
    this.o.know.setDraft(`${DRAFT}next`, n);
    const at = this.now;
    const origin: LearnedOrigin = { kind: 'import', ref: id, title: `knowledge import from ${b.profile}`, at };
    const failed: string[] = [];
    const batch: ImportBatch = { id, at, by, from: b.profile, format: r.format, keepStatus: keepOn, sha256: r.sha256, facts: [], learned: [], nodes: [], replaced: [], counts: { facts: 0, confirmed: 0, learned: 0, nodes: 0, masked: pl.counts.masked, failed: 0 } };
    // the nodes first, the higher ones first, so a node hangs under the one made before it
    const xl = new Map(b.learned.filter((l) => l.kind === 'node').map((l) => [l.node, l]));
    const xn = new Map(b.nodes.map((x) => [x.id, x]));
    const made = new Map<string, number>();
    for (const nd of nodesToMake) {
      const src = xn.get(nd.id);
      const l = xl.get(nd.id);
      const parent = src?.parent ? pl.nodes.find((x) => x.id === src.parent)?.to : undefined;
      const kind = nd.kind as NodeKind;
      const type: LearnedType = (['service', 'host', 'cluster', 'runner'] as string[]).includes(kind) ? kind as LearnedType : 'team';
      const repos = type === 'service' ? pl.nodes.filter((c) => c.kind === 'repo' && c.action === 'create' && xn.get(c.id)?.parent === nd.id).map((c) => {
        const m = /\/repo:([a-z]+):(.+)$/.exec(c.id);
        return m ? { host: m[1]!, repo: m[2]! } : undefined;
      }).filter((x): x is { host: string; repo: string } => !!x) : [];
      if (kind === 'repo') continue;
      try {
        const it = this.o.know.upsertLearned({ kind: 'node', type, name: nd.id.replace(/^[a-z]+:/, ''), title: this.guard(nd.title, nd.id, 'title', []).slice(0, 200), node: nd.id, status: 'accepted', confidence: l?.confidence ?? 1,
          ...(parent && parent !== nd.id ? { parent } : {}), ...(repos.length ? { repos } : {}), evidence: (l?.evidence ?? []).map((e) => this.guard(e, nd.id, 'evidence', [])), source: origin, by });
        if (it.created) { made.set(nd.id, it.item.id); batch.nodes.push(it.item.id); if (l) this.moreSources(it.item, l.sources, by); }
      } catch (e) { failed.push(`node ${nd.id}: ${(e as Error).message}`); }
    }
    // the learned links (and nodes not made above)
    const xlAll = new Map(b.learned.map((l) => [l.id > 0 ? `L${l.id}` : `new-L${-l.id}`, l]));
    for (const p of learnedNew) {
      const l = xlAll.get(p.ref)!;
      if (l.kind === 'node' && made.has(p.node)) continue;
      try {
        const it = this.o.know.upsertLearned({ kind: l.kind, type: l.kind === 'edge' ? 'edge' : l.type, name: (l.name ?? p.rel ?? 'uses').slice(0, 120), title: this.guard(l.title ?? p.title, p.ref, 'title', []).slice(0, 200), node: p.node,
          ...(p.target ? { target: p.target } : {}), ...(p.rel ? { rel: p.rel } : {}), status: p.becomes ?? 'review', confidence: typeof l.confidence === 'number' ? l.confidence : 1,
          evidence: (l.evidence ?? []).map((e) => this.guard(e, p.ref, 'evidence', [])), ...(l.why ? { why: this.guard(l.why, p.ref, 'why', []) } : {}), source: origin, by });
        if (it.created) { batch.learned.push(it.item.id); batch.counts.learned++; this.moreSources(it.item, l.sources, by); }
      } catch (e) { failed.push(`${p.ref}: ${(e as Error).message}`); }
    }
    // the facts
    const kept: number[] = [];
    const xf = new Map(b.facts.map((f) => [f.id > 0 ? `F${f.id}` : `new-${-f.id}`, f]));
    for (const p of todo) {
      const f = xf.get(p.ref)!;
      const status = (keepOn && f.status === 'confirmed' ? 'confirmed' : 'proposed') as 'confirmed' | 'proposed';
      const src = this.guardSource(f.source && typeof f.source === 'object' ? f.source : { kind: 'person', by: f.author }, p.ref, []);
      const { imported: _prev, claim: _claim, ...orig } = src;
      const claim = _claim && this.foreignClaim(_claim, b.profile);
      const source: FactSource = { ...orig, ...(claim ? { claim } : {}), kind: 'import', by, note: `knowledge import ${id} from ${b.profile}`,
        imported: { batch: id, from: b.profile, ref: p.ref, kind: f.authorKind ?? orig.kind ?? 'person', by: f.author || orig.by || '?', ...(orig.note ? { note: orig.note } : {}), status: f.status,
          ...(f.confirmedBy ? { confirmedBy: f.confirmedBy } : {}), ...(f.confirmedAt ? { confirmedAt: f.confirmedAt } : {}), ...(f.created ? { created: f.created } : {}), ...(f.updated ? { updated: f.updated } : {}), ...(f.checked ? { checked: f.checked } : {}) } };
      try {
        const old = p.plan === 'changed' && p.existing ? this.o.know.snapshots([`F${p.existing.id}`])[0] : undefined;
        const x = this.o.know.addFact({ node: p.to!, text: p.text, status, source, ...(f.always ? { always: true } : {}), ...(typeof f.expires === 'number' ? { expires: f.expires } : {}), ...(p.plan === 'changed' && p.existing ? { replaces: p.existing.id } : {}) });
        batch.facts.push({ id: x.id, hash: x.hash });
        batch.counts.facts++;
        if (status === 'confirmed') { batch.counts.confirmed++; kept.push(x.id); }
        if (old) batch.replaced.push(old);
      } catch (e) { failed.push(`${p.ref} on ${p.to}: ${(e as Error).message}`); }
    }
    batch.counts.nodes = batch.nodes.length;
    batch.counts.failed = failed.length;
    this.o.know.setDraft(`${DRAFT}${id}`, batch);
    this.o.store.audit({ actor: by, kind: 'knowledge.import.applied', data: { workspace: this.o.workspace, batch: id, from: b.profile, exportedBy: b.exportedBy, format: r.format, encrypted: r.encrypted, digest: r.digest, sha256: r.sha256,
      keepStatus: keepOn, ...(keepOn ? { keptConfirmed: kept.slice(0, 2000) } : {}),
      facts: batch.counts.facts, confirmed: batch.counts.confirmed, learned: batch.counts.learned, nodes: batch.counts.nodes, masked: pl.counts.masked, failed: failed.length } });
    return { batch, plan: pl, failed };
  }

  /** The other works a learned item came from in the file, after the import itself (at most 9 more). */
  private moreSources(it: LearnedItem, sources: LearnedOrigin[] | undefined, by: string): void {
    for (const s of (Array.isArray(sources) ? sources : []).slice(0, 9)) {
      if (!s || typeof s.ref !== 'string' || !['task', 'chat', 'work', 'cluster'].includes(s.kind)) continue;
      try {
        this.o.know.upsertLearned({ kind: it.kind, type: it.type, name: it.name, title: it.title, node: it.node, ...(it.target ? { target: it.target } : {}), ...(it.rel ? { rel: it.rel } : {}), status: it.status, confidence: it.confidence,
          source: { kind: s.kind, ref: s.ref.slice(0, 200), title: this.redact(String(s.title ?? '')).slice(0, 200), at: Number(s.at) || 0 }, by });
      } catch { /* a source that does not fit is left out */ }
    }
  }

  /**
   * Take a whole import back, in one transaction: its facts retired, its learned nodes and links rejected, the facts it
   * replaced back as they were. A fact edited since is left as it is (listed in `left`), and so is a node it created
   * that has facts of its own now (not of this import).
   */
  undo(id: string, by: string): ImportBatch {
    const rec = this.o.know.getDraft<ImportBatch>(`${DRAFT}${id}`)?.draft;
    if (!rec) throw new KnowledgeTransferError(404, `no knowledge import ${id}`);
    if (rec.undone) throw new KnowledgeTransferError(409, `import ${id} was undone already (${iso(rec.undone.at)} by ${rec.undone.by})`);
    const before: ItemSnap[] = [];
    const after: ItemSnap[] = [];
    const left: string[] = [];
    const hashes = new Map(rec.facts.map((f) => [`F${f.id}`, f.hash]));
    for (const s of this.o.know.snapshots([...rec.facts.map((f) => `F${f.id}`), ...rec.learned.map((x) => `L${x}`), ...rec.nodes.map((x) => `L${x}`)])) {
      if (s.ref.startsWith('F')) {
        if (s.status === 'retired') continue;
        if (factHash(s.text ?? '') !== hashes.get(s.ref)) { left.push(s.ref); continue; }
        before.push({ ...s, status: 'retired' }); after.push(s);
      } else {
        if (s.status === 'rejected') continue;
        if (rec.nodes.includes(Number(s.ref.slice(1))) && s.node && this.o.know.listFacts({ nodes: [s.node], status: ['proposed', 'confirmed'], limit: 5000 }).some((f) => !hashes.has(`F${f.id}`) || left.includes(`F${f.id}`))) { left.push(s.ref); continue; }
        before.push({ ...s, status: 'rejected' }); after.push(s);
      }
    }
    for (const r of rec.replaced) {
      const cur = this.o.know.snapshots([r.ref])[0];
      if (cur && cur.status === 'retired' && r.status !== 'retired') { before.push(r); after.push(cur); }
    }
    try { if (after.length) this.o.know.restore(before, after, by, `import ${id} undone`); } catch (e) {
      if (e instanceof KnowledgeError) throw new KnowledgeTransferError(409, e.message);
      throw e;
    }
    // the documents it stored go
    for (const d of rec.docs ?? []) this.o.know.removeFile(DOCS_SERVICE, d.repo, d.path);
    rec.undone = { at: this.now, by, left };
    this.o.know.setDraft(`${DRAFT}${id}`, rec);
    this.o.store.audit({ actor: by, kind: 'knowledge.import.undone', data: { workspace: this.o.workspace, batch: id, from: rec.from, restored: after.length, left, ...(rec.docs ? { docs: rec.docs.length } : {}) } });
    return rec;
  }
}
