/**
 * Plain documents into the knowledge (docs/knowledge-export.md, "Your own Markdown"): any .md, .markdown or .txt file,
 * or a zip of them, that is not a dop export. The plan says which file goes on which node (folders become nodes of the
 * tree, or everything goes on one node), cuts each file by its headings, and says what reading it with the knowledge
 * model would cost. Reading it (only when the person asks, inside the learn budget and the cap of one import) proposes
 * the facts the text states, each with the file and heading it rests on; every text goes through the secret guard.
 * The import stores, as one batch Undo takes back: the files as documents on their nodes (searchable, quoted by
 * tasks), the folders' new nodes, and the facts as proposed. Without a model, or with the budget spent, the files are
 * stored as documents only: an import never silently does nothing.
 *
 * Parts found in the text (owner 2026-12-31): the same read also says which part of the systems each fact is about (a
 * service, a team, a department, a host or a cluster), given the nodes of the tree so it reuses their names. A fact goes
 * on the node it names (by name, title or alias, case and punctuation aside), else on a new part the import proposes
 * (a learned node to review, never accepted by an import), else on its file's node as before. The plan lists the new
 * parts ("New parts found") for the person to rename, merge, move or leave out before the import.
 */
import { createHash } from 'node:crypto';
import { KNOWLEDGE_NODE, factHash, type Fact, type KnowledgeStore } from '@devops-operator/state';
import { chunkMarkdown, type Chunk } from './docs-sync.js';
import type { KnowledgeTree, NodeKind, TreeNode } from './knowledge.js';
import { SOURCE_CHARS, SOURCE_FACTS_MAX, SOURCE_FACTS_SCHEMA, SOURCE_FACTS_SYSTEM } from './knowledge-sources.js';
import { ClaudeNotConnectedError, type ModelPort } from './model.js';
import { recordUsage } from './usage.js';
import type { StateStore } from '@devops-operator/state';

/** The files a document import takes. */
export const DOC_EXT = /\.(md|markdown|txt)$/i;
/** At most this many files, this much text in one file and in all. */
export const DOC_FILES_MAX = 2000;
export const DOC_FILE_BYTES = 2 * 1024 * 1024;
export const DOC_TOTAL_BYTES = 8 * 1024 * 1024;
/** One import reads at most this many parts with the model, and spends at most this much (USD). */
export const DOC_CALLS_MAX = 25;
export const DOC_USD_MAX = 0.5;
/** The documents of an import: a service key of their own (never a Service), so the docs import never drops them. */
export const DOCS_SERVICE = '.dop:import';

/** The kinds of part a fact may be about, and how much of the tree the model is shown to name them (one list a part). */
export type PartKind = 'service' | 'team' | 'department' | 'host' | 'cluster';
export const PART_KINDS: readonly PartKind[] = ['service', 'team', 'department', 'host', 'cluster'];
export const PARTS_LIST_MAX = 60;
export const PARTS_LIST_CHARS = 2400;

/** The read of a part with "Find services and teams in the text": each fact may say what it is about. */
export const DOC_FACTS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['facts'],
  properties: { facts: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['text', 'quote'], properties: {
    text: { type: 'string' }, quote: { type: 'string' },
    about: { type: 'object', additionalProperties: false, required: ['kind', 'name'], properties: { kind: { type: 'string', enum: [...PART_KINDS] }, name: { type: 'string' }, in: { type: 'string' } } },
  } } } },
} as const;
export const DOC_FACTS_SYSTEM = `${SOURCE_FACTS_SYSTEM}

about: the part of the systems the fact is about, when the document names one: kind (service, team, department,
host or cluster) and name. Use the exact name from KNOWN PARTS when it is one of them; else the name the document
uses (a part not known yet). in: the team or department that part belongs to, when the document says so. Leave about
out when the fact is about the PART the document was given for, or about no single part. Never a secret as a name.`;

export interface DocFile { path: string; text: string; bytes: number; encoding: string }
export interface DocSkip { path: string; why: string }

const flat = (s: string) => s.toLowerCase().replace(/[`*_>#|]/g, '').replace(/\s+/g, ' ').trim();
const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}_./:-]{4,}/gu) ?? []).map((w) => w.replace(/^[-_./:]+|[-_./:]+$/g, '')).filter((w) => w.length >= 4));
const overlap = (a: string, b: string) => { const x = words(a), y = words(b); if (!x.size || !y.size) return 0; let n = 0; for (const w of x) if (y.has(w)) n++; return n / Math.min(x.size, y.size); };
const LOGGY = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?|^\s*(at\s+\S+\s*\(|\[?(ERROR|WARN|WARNING|INFO|DEBUG|TRACE)\]?[\s:])/m;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const money = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * The text of a file's bytes: UTF-8 (with or without its mark), UTF-16 with its mark, else a Windows code page
 * (1251 when most high bytes are Cyrillic letters, 1252 otherwise). Undefined: not a text file.
 */
export function decodeText(b: Buffer): { text: string; encoding: string } | undefined {
  const norm = (t: string) => t.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))) {
    const le = b[0] === 0xff;
    try { return { text: norm(new TextDecoder(le ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(b.subarray(2))), encoding: le ? 'utf-16le' : 'utf-16be' }; } catch { return undefined; }
  }
  const head = b.subarray(0, 8000);
  if (head.includes(0)) return undefined;
  try { return { text: norm(new TextDecoder('utf-8', { fatal: true }).decode(b)), encoding: 'utf-8' }; } catch { /* not UTF-8 */ }
  let cyr = 0, other = 0;
  for (const x of b.subarray(0, 64_000)) { if (x >= 0xc0) cyr++; else if (x >= 0x80) other++; }
  const enc = cyr > other * 2 ? 'windows-1251' : 'windows-1252';
  try { return { text: norm(new TextDecoder(enc).decode(b)), encoding: enc }; } catch { return undefined; }
}

/**
 * The documents of an upload: one file (its name says .md, .markdown or .txt) or the entries of a zip. A zip's one top
 * folder is left out of the paths; system files (__MACOSX, .DS_Store, dot files) and other kinds are listed as skipped.
 */
export function docFiles(entries: { path: string; data: Buffer }[]): { files: DocFile[]; skipped: DocSkip[] } {
  const files: DocFile[] = [];
  const skipped: DocSkip[] = [];
  let total = 0;
  for (const e of entries) {
    const path = e.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = path.split('/');
    if (parts.some((p) => p === '__MACOSX' || p === '..') || parts.some((p) => p.startsWith('.'))) continue;
    if (!DOC_EXT.test(path)) { skipped.push({ path, why: 'not a Markdown or text file (.md, .markdown, .txt)' }); continue; }
    if (e.data.length > DOC_FILE_BYTES) { skipped.push({ path, why: `larger than ${DOC_FILE_BYTES / 1024 / 1024} MB` }); continue; }
    const t = decodeText(e.data);
    if (!t) { skipped.push({ path, why: 'not a text file' }); continue; }
    if (!t.text.trim()) { skipped.push({ path, why: 'empty' }); continue; }
    if (files.length >= DOC_FILES_MAX) { skipped.push({ path, why: `more than ${DOC_FILES_MAX} files` }); continue; }
    if (total + e.data.length > DOC_TOTAL_BYTES) { skipped.push({ path, why: `more than ${DOC_TOTAL_BYTES / 1024 / 1024} MB of text in all` }); continue; }
    total += e.data.length;
    files.push({ path, text: t.text, bytes: e.data.length, encoding: t.encoding });
  }
  // one top folder (a zipped folder): its name is not a node
  const tops = new Set(files.map((f) => (f.path.includes('/') ? f.path.split('/')[0] : '')));
  if (tops.size === 1 && !tops.has('')) {
    const top = [...tops][0]!;
    for (const f of files) f.path = f.path.slice(top.length + 1);
    for (const s of skipped) if (s.path.startsWith(`${top}/`)) s.path = s.path.slice(top.length + 1);
  }
  return { files, skipped };
}

/** The sections of a document: cut by its headings (a text file by its paragraphs), each with its heading path. */
export function docSections(f: DocFile): Chunk[] {
  const c = chunkMarkdown(f.text);
  return c.length ? c : [{ heading: '', text: f.text.trim() }];
}

/** A file's title: its first heading, else its name. */
export function docTitle(f: DocFile): string {
  const h = /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(f.text.replace(/^---\n[\s\S]*?\n---\n/, ''));
  return clip((h?.[1] ?? f.path.split('/').pop()!.replace(DOC_EXT, '')).trim(), 200);
}

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 6);

export interface DocPlanNode { folder: string; title: string; status: 'known' | 'mapped' | 'unknown'; action: 'use' | 'create' | 'skip'; to?: string; parent?: string; why?: string }
export interface DocPlanFile { path: string; title: string; bytes: number; encoding: string; sections: number; chars: number; node?: string; action: 'use' | 'skip'; why?: string }
export type DocFactPlan = 'new' | 'same' | 'duplicate' | 'invalid';
/**
 * A part the text names that is not a node here: created, on confirming, as a learned node to review (status review),
 * with its facts proposed on it; or merged into a node of the tree, or left out (its facts stay on their file's node).
 */
export interface DocPlanPart {
  /** `kind:name` as found (lower case, punctuation aside): the key a person's change is given by. */
  key: string; kind: PartKind; name: string; title: string;
  action: 'create' | 'merge' | 'skip';
  /** create: the node it becomes; merge: the node its facts go on. */
  node?: string; parent?: string;
  facts: number; sample: string[]; evidence: string[]; why?: string;
}
/** A person's change to a new part in the plan. */
export interface PartEdit { title?: string; kind?: PartKind; parent?: string; to?: string; skip?: boolean }
export interface DocPlanFact {
  ref: string; node: string; file: string; heading: string; text: string; quote: string; plan: DocFactPlan;
  /** The part the text says the fact is about: a node here (`node`), or a new part (`part`, its key). */
  about?: { kind: PartKind; name: string }; part?: string;
  existing?: { id: number; text: string; status: string }; score?: number; why?: string; masked?: string[];
}
export interface DocsAi {
  /** Can the model read the files now? If not, why (no model, learning off, the budget spent). */
  on: boolean; why?: string; model?: string;
  /** Claude is not connected in this profile (or refused its sign-in): where to connect it. */
  connect?: string;
  /** Parts to read (about 20 000 characters each), what one call may cost at most, the estimate, the cap. */
  parts: number; calls: number; usdPerCall: number; estimateUsd: number; capUsd: number; leftUsd: number;
  /** Parts left unread by the cap of one import or the budget (their files are still stored as documents). */
  unread: number;
  extracted: boolean; costUsd?: number; dropped?: string[];
}
export interface DocsPlan {
  kind: 'documents';
  name: string; file: string; format: 'md' | 'txt' | 'zip'; encrypted: boolean;
  layout: 'folders' | 'one'; root: string; rootTitle: string;
  nodes: DocPlanNode[]; files: DocPlanFile[]; skipped: DocSkip[]; facts: DocPlanFact[];
  /** "Find services and teams in the text" (on unless the person turns it off); the new parts it found; the new facts per node here. */
  find: boolean; parts: DocPlanPart[]; onNodes: { node: string; title: string; facts: number }[];
  ai: DocsAi;
  counts: { files: number; sections: number; new: number; same: number; duplicate: number; invalid: number; masked: number; create: number; parts: number };
  /** Why nothing would come in (no file to store), for the page to say instead of an empty plan. */
  empty?: string;
}
export interface DocsOptions {
  /** Folders become nodes (default), or every file goes on `root`. */
  layout?: 'folders' | 'one';
  /** The node the files (and the top folders) go under; default the company node. */
  root?: string;
  /** A folder (or file) path → a node id, 'create' or 'skip'. */
  map?: Record<string, string>;
  /** Read the files with the knowledge model now (plan), or bring in its facts (apply). */
  extract?: boolean;
  include?: string[];
  /** Find the services and teams the text names and put each fact on its own (default true); false: as before, on the file's node. */
  find?: boolean;
  /** The person's changes to the new parts, by their key. */
  parts?: Record<string, PartEdit>;
}
export interface RawAbout { kind: PartKind; name: string; in?: string }
export interface RawDocFact { file: string; part: number; heading: string; text: string; quote: string; about?: RawAbout }
/** `found`: the read asked what each fact is about (the parts list was in the prompt). */
export interface Extraction { facts: RawDocFact[]; costUsd: number; dropped: string[]; read: number; unread: number; at: number; found?: boolean }

export interface DocsDeps {
  know: KnowledgeStore; store: StateStore; tree: KnowledgeTree; workspace: string;
  guard: (text: string, ref: string, field: string, masked: { ref: string; field: string; kinds: string[] }[]) => string;
  redact: (s: string) => string;
  alike: (a: string, b: string) => number; duplicateScore: number;
  model?: ModelPort;
  learn?: () => { blocked(): string | undefined; settings(): { model: string; usdPerItem: number; usdPerDay: number }; spentToday?(): number } | undefined;
  /** Whether Claude can sign in in this profile (ConnectionService.claudeStatus); a Claude model is not offered without it. */
  claude?: () => { state: string; why?: string; link: string };
}

/** The parts the model reads: a file's sections joined up to about 20 000 characters. */
export function docParts(files: DocFile[]): { file: string; part: number; text: string; sections: Chunk[] }[] {
  const out: { file: string; part: number; text: string; sections: Chunk[] }[] = [];
  for (const f of files) {
    let cur: Chunk[] = [];
    let n = 0;
    const push = () => { if (cur.length) out.push({ file: f.path, part: n++, text: cur.map((c) => (c.heading ? `## ${c.heading}\n${c.text}` : c.text)).join('\n\n'), sections: cur }); cur = []; };
    for (const s of docSections(f)) {
      const len = cur.reduce((a, c) => a + c.text.length + c.heading.length + 5, 0);
      if (cur.length && len + s.text.length > SOURCE_CHARS) push();
      cur.push(s.text.length > SOURCE_CHARS ? { heading: s.heading, text: s.text.slice(0, SOURCE_CHARS) } : s);
    }
    push();
  }
  return out;
}

/** Where each folder and file goes. */
export function placeDocs(d: Pick<DocsDeps, 'tree'>, files: DocFile[], o: DocsOptions): { root: string; nodes: DocPlanNode[]; files: { f: DocFile; node?: string; why?: string }[] } {
  const tree = d.tree;
  const companies = [...tree.nodes.values()].filter((n) => n.kind === 'company');
  const root = o.root && tree.has(o.root) ? o.root : companies[0]?.id ?? [...tree.nodes.keys()].find((k) => !k.startsWith('task:')) ?? '';
  if (o.root && !tree.has(o.root)) throw Object.assign(new Error(`root: ${o.root} is not a node of this tree`), { status: 400 });
  const map = o.map ?? {};
  const nodes = new Map<string, DocPlanNode>();
  const taken = new Set<string>();
  const childNamed = (parent: string, name: string): TreeNode | undefined => {
    const want = name.toLowerCase(), s = slug(name);
    const kids = (tree.nodes.get(parent)?.children ?? []).map((c) => tree.nodes.get(c)!).filter(Boolean);
    return kids.find((k) => k.name.toLowerCase() === want || k.title.toLowerCase() === want || (s && k.name === s));
  };
  const folderNode = (folder: string): DocPlanNode => {
    const had = nodes.get(folder);
    if (had) return had;
    const parts = folder.split('/');
    const name = parts[parts.length - 1]!;
    const up = parts.length > 1 ? folderNode(parts.slice(0, -1).join('/')) : undefined;
    const parent = up ? (up.action === 'skip' ? undefined : up.to) : root;
    const m = map[folder];
    let n: DocPlanNode;
    if (m === 'skip' || (up && up.action === 'skip' && !(m && m !== 'create'))) n = { folder, title: name, status: 'unknown', action: 'skip', why: m === 'skip' ? 'left out' : 'the folder above it is left out' };
    else if (m && m !== 'create') {
      if (!tree.has(m)) throw Object.assign(new Error(`map: ${m} is not a node of this tree`), { status: 400 });
      n = { folder, title: name, status: 'mapped', action: 'use', to: m };
    } else {
      const same = parent ? childNamed(parent, name) : undefined;
      const s = slug(name) || `notes-${short(folder)}`;
      if (same && m !== 'create') n = { folder, title: name, status: 'known', action: 'use', to: same.id, why: `the node ${same.title} under ${tree.nodes.get(parent!)?.title ?? parent}` };
      else if (!same && tree.has(`org:${s}`) && m !== 'create') n = { folder, title: name, status: 'mapped', action: 'use', to: `org:${s}`, why: `the node named ${s}` };
      else {
        let id = `org:${s}`;
        for (let i = 2; tree.has(id) || taken.has(id) || !KNOWLEDGE_NODE.test(id); i++) id = `org:${s.slice(0, 55)}-${i}`;
        taken.add(id);
        n = { folder, title: clip(name, 120), status: 'unknown', action: 'create', to: id, ...(parent ? { parent } : {}), why: `a new node under ${parent ? tree.nodes.get(parent)?.title ?? nodes.get(parts.slice(0, -1).join('/'))?.title ?? parent : 'the tree'}` };
      }
    }
    nodes.set(folder, n);
    return n;
  };
  const out = files.map((f) => {
    const m = map[f.path];
    if (m === 'skip') return { f, why: 'left out' };
    if (m && m !== 'create') { if (!tree.has(m)) throw Object.assign(new Error(`map: ${m} is not a node of this tree`), { status: 400 }); return { f, node: m }; }
    if (o.layout === 'one' || !f.path.includes('/')) return root ? { f, node: root } : { f, why: 'this profile has no knowledge tree yet' };
    const n = folderNode(f.path.split('/').slice(0, -1).join('/'));
    return n.action === 'skip' ? { f, why: n.why ?? 'its folder is left out' } : { f, node: n.to! };
  });
  return { root, nodes: [...nodes.values()], files: out };
}

/** What reading the files would cost, and whether the model may read them now. */
export function docsAi(d: DocsDeps, parts: number): DocsAi {
  const l = d.learn?.();
  const s = l?.settings();
  // a Claude model (not an own model, <provider>/<model>) needs this profile's own Claude sign-in
  const c = d.model && l && s && !s.model.includes('/') ? d.claude?.() : undefined;
  const noClaude = c && c.state !== 'connected' ? c : undefined;
  const why = !d.model ? 'no model is set up for this profile' : !l ? 'the learn step is not set up in this install' : noClaude ? (noClaude.why && noClaude.state === 'refused' ? noClaude.why : 'Claude is not connected in this profile') : l.blocked();
  const usdPerCall = s?.usdPerItem ?? 0;
  const left = s ? Math.max(0, s.usdPerDay - (l?.spentToday?.() ?? 0)) : 0;
  const cap = Math.min(DOC_USD_MAX, left);
  const calls = usdPerCall > 0 ? Math.min(parts, DOC_CALLS_MAX, Math.floor(cap / usdPerCall + 1e-9)) : Math.min(parts, DOC_CALLS_MAX);
  return { on: !why && calls > 0, ...(why ? { why } : !calls && parts ? { why: `the learning budget left today ($${money(left)}) is less than one read ($${usdPerCall})` } : {}), ...(s ? { model: s.model } : {}), ...(noClaude ? { connect: noClaude.link } : {}),
    parts, calls: why ? 0 : calls, usdPerCall, estimateUsd: money((why ? 0 : calls) * usdPerCall), capUsd: money(cap), leftUsd: money(left), unread: why ? parts : parts - calls, extracted: false };
}

/** Read the parts with the knowledge model (as a source upload is read): the checked facts of each, with their heading. */
export async function extractDocs(d: DocsDeps, files: DocFile[], where: (file: string) => { node: string; title: string } | undefined, find = false): Promise<Extraction> {
  const parts = docParts(files).filter((p) => where(p.file));
  const ai = docsAi(d, parts.length);
  if (!ai.on) throw ai.connect ? new ClaudeNotConnectedError(d.claude?.().state === 'refused' ? 'refused' : 'missing') : Object.assign(new Error(ai.why ?? 'the model cannot read the files now'), { status: 409 });
  const l = d.learn!()!;
  const s = l.settings();
  const out: Extraction = { facts: [], costUsd: 0, dropped: [], read: 0, unread: parts.length, at: Date.now(), ...(find ? { found: true } : {}) };
  const known = find ? knownParts(d) : [];
  // a fact's heading: the section (every heading its own, none joined) its quote is in
  const fine = new Map<string, Chunk[]>();
  const finer = (file: string) => { let c = fine.get(file); if (!c) fine.set(file, c = chunkMarkdown(files.find((f) => f.path === file)?.text ?? '', { min: 0 })); return c; };
  for (const p of parts.slice(0, ai.calls)) {
    if (out.costUsd + s.usdPerItem > ai.capUsd + 1e-9) break;
    const w = where(p.file)!;
    const list = find ? partsList(known, p.text) : '';
    const prompt = `PART: ${w.title} (${w.node})\nSOURCE: ${p.file}\n${find ? `\nKNOWN PARTS (kind name: title):\n${list || '(none yet)'}\n` : ''}\nDOCUMENT:\n${d.redact(p.text)}`;
    const r = await d.model!.structured<{ facts?: { text?: string; quote?: string; about?: { kind?: string; name?: string; in?: string } }[] }>({ role: 'report', use: 'learn', model: s.model,
      system: find ? DOC_FACTS_SYSTEM : SOURCE_FACTS_SYSTEM, prompt, schema: find ? DOC_FACTS_SCHEMA : SOURCE_FACTS_SCHEMA, maxBudgetUsd: s.usdPerItem });
    recordUsage(d.store, r.usage, 'learn');
    out.costUsd = money(out.costUsd + r.usage.costUsd);
    out.read++; out.unread--;
    const body = flat(p.text);
    let kept = 0;
    for (const f of (r.value.facts ?? []).slice(0, 20)) {
      const text = String(f.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
      const quote = String(f.quote ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!text) continue;
      if (!quote || !body.includes(flat(quote))) { out.dropped.push(`${clip(text, 80)}: the quote is not in ${p.file}`); continue; }
      if (LOGGY.test(text)) { out.dropped.push(`${clip(text, 80)}: looks like a log`); continue; }
      if (overlap(text, quote) === 0) { out.dropped.push(`${clip(text, 80)}: not what the quote says`); continue; }
      if (kept >= SOURCE_FACTS_MAX) { out.dropped.push(`${clip(text, 80)}: more than ${SOURCE_FACTS_MAX} facts from one part`); continue; }
      const sec = finer(p.file).find((c) => flat(c.text).includes(flat(quote))) ?? p.sections.find((c) => flat(c.text).includes(flat(quote))) ?? p.sections[0]!;
      const about = find ? aboutOf(f.about) : undefined;
      out.facts.push({ file: p.file, part: p.part, heading: sec.heading, text, quote, ...(about ? { about } : {}) });
      kept++;
    }
  }
  return out;
}

/** The facts of an extraction as the plan shows them: secrets masked, each against the facts here and the others. */
export function planDocFacts(d: DocsDeps, ex: Extraction | undefined, nodeOf: (f: RawDocFact, i: number) => { node: string; part?: string } | undefined, include: Set<string>, masked: { ref: string; field: string; kinds: string[] }[]): DocPlanFact[] {
  if (!ex) return [];
  const here = new Map<string, Fact[]>();
  const factsOn = (node: string) => { let l = here.get(node); if (!l) here.set(node, l = d.know.listFacts({ nodes: [node], status: ['confirmed', 'proposed'], limit: 5000 })); return l; };
  const taken: { node: string; text: string; ref: string }[] = [];
  const out: DocPlanFact[] = [];
  ex.facts.forEach((f, i) => {
    const ref = `D${i + 1}`;
    const at = nodeOf(f, i);
    if (!at) return;
    const node = at.node;
    const m0 = masked.length;
    const text = d.guard(f.text, ref, 'text', masked);
    const quote = d.guard(f.quote, ref, 'quote', masked);
    const mk = masked.length > m0 ? [...new Set(masked.slice(m0).flatMap((m) => m.kinds))] : undefined;
    const base = { ref, node, file: f.file, heading: f.heading, text, quote, ...(mk ? { masked: mk } : {}), ...(f.about ? { about: { kind: f.about.kind, name: f.about.name } } : {}), ...(at.part ? { part: at.part } : {}) };
    if (!text || text.length > 2000) { out.push({ ...base, plan: 'invalid', why: 'a fact has 1 to 2000 characters' }); return; }
    const ex2 = (x: Fact) => ({ id: x.id, text: x.text, status: x.status });
    const exact = factsOn(node).find((x) => x.hash === factHash(text));
    if (exact) { out.push({ ...base, plan: 'same', existing: ex2(exact) }); return; }
    const inFile = taken.find((t) => t.node === node && (factHash(t.text) === factHash(text) || d.alike(t.text, text) >= 0.9));
    if (inFile) { out.push({ ...base, plan: 'duplicate', why: `the same as ${inFile.ref} of this import` }); return; }
    let best: { f: Fact; s: number } | undefined;
    for (const x of factsOn(node)) { const s = d.alike(text, x.text); if (s >= d.duplicateScore && (!best || s > best.s)) best = { f: x, s }; }
    if (best && !include.has(ref)) { out.push({ ...base, plan: 'duplicate', existing: ex2(best.f), score: Math.round(best.s * 100) / 100, why: `${Math.round(best.s * 100)}% alike F${best.f.id}` }); return; }
    taken.push({ node, text, ref });
    out.push({ ...base, plan: 'new', ...(best ? { existing: ex2(best.f), score: Math.round(best.s * 100) / 100 } : {}) });
  });
  return out;
}

// ---------------------------------------------------------------- parts found in the text
/** A node the text may name: its id, kind, and every name it goes by (name, title, aliases). */
export interface KnownPart { id: string; kind: NodeKind; name: string; title: string; aliases: string[]; review?: boolean }
const PART_NODE_KINDS = new Set<NodeKind>(['company', 'department', 'team', 'service', 'host', 'cluster']);
const ORG = new Set<string>(['company', 'department', 'team']);
/** A name as the matching sees it: lower case, accents, spaces and punctuation aside ("Billing API" = "billing-api"). */
export const partKey = (s: string): string => slug(s).replace(/-/g, '');
const fits = (want: PartKind, have: NodeKind) => want === have || (ORG.has(want) && ORG.has(have));
const PREFIX: Record<PartKind, string> = { service: 'service:', team: 'org:', department: 'org:', host: 'host:', cluster: 'cluster:' };

/** The model's `about` of a fact, checked: a known kind, a name of 2 to 60 characters. */
function aboutOf(a: { kind?: string; name?: string; in?: string } | undefined): RawAbout | undefined {
  if (!a || typeof a !== 'object') return undefined;
  const kind = String(a.kind ?? '') as PartKind;
  const name = String(a.name ?? '').replace(/\s+/g, ' ').trim();
  if (!PART_KINDS.includes(kind) || name.length < 2 || name.length > 60 || !partKey(name)) return undefined;
  const inn = String(a.in ?? '').replace(/\s+/g, ' ').trim();
  return { kind, name, ...(inn.length >= 2 && inn.length <= 60 && partKey(inn) && partKey(inn) !== partKey(name) ? { in: inn } : {}) };
}

/** The nodes of the tree a fact may be about, and the learned nodes still in review (a second import reuses them). */
export function knownParts(d: Pick<DocsDeps, 'tree' | 'know'>): KnownPart[] {
  const out: KnownPart[] = [];
  for (const n of d.tree.nodes.values()) {
    if (!PART_NODE_KINDS.has(n.kind)) continue;
    const aliases = n.kind === 'service' ? [...(d.tree.services.get(n.name)?.aliases ?? [])] : [];
    out.push({ id: n.id, kind: n.kind, name: n.name, title: n.title, aliases });
  }
  for (const l of d.know.listLearned({ kind: 'node', status: ['review'], limit: 500 })) {
    if (d.tree.has(l.node) || l.type === 'edge' || l.type === 'runner') continue;
    out.push({ id: l.node, kind: l.type as NodeKind, name: l.name, title: l.title, aliases: [], review: true });
  }
  return out;
}

/** The node a name is, of a kind that fits (a team may be named as a department and back), or undefined. */
export function matchPart(known: KnownPart[], kind: PartKind, name: string): KnownPart | undefined {
  const k = partKey(name);
  if (!k) return undefined;
  const hits = known.filter((n) => [n.name, n.title, ...n.aliases].some((x) => partKey(x) === k));
  return hits.find((h) => h.kind === kind) ?? hits.find((h) => fits(kind, h.kind));
}

/**
 * The parts list of one read: the nodes the text names first, then the rest by kind, at most PARTS_LIST_MAX lines and
 * PARTS_LIST_CHARS characters (a part of 20 000 characters grows by at most about an eighth).
 */
export function partsList(known: KnownPart[], text: string): string {
  const body = ` ${flat(text).replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  const named = (n: KnownPart) => [n.name, n.title, ...n.aliases].some((x) => { const w = flat(x).replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); return w.length >= 2 && body.includes(` ${w} `); });
  const order = ['service', 'team', 'department', 'company', 'host', 'cluster'];
  const ranked = known.map((n, i) => ({ n, i, hit: named(n) })).sort((a, b) => Number(b.hit) - Number(a.hit) || order.indexOf(a.n.kind) - order.indexOf(b.n.kind) || a.i - b.i);
  const lines: string[] = [];
  let chars = 0;
  for (const { n } of ranked) {
    if (lines.length >= PARTS_LIST_MAX) break;
    const also = n.aliases.length ? ` (also: ${n.aliases.slice(0, 4).join(', ')})` : '';
    const line = clip(`- ${n.kind === 'company' ? 'department' : n.kind} ${n.name}: ${n.title}${also}`, 160);
    if (chars + line.length + 1 > PARTS_LIST_CHARS) break;
    lines.push(line); chars += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * Where each fact goes when the text names what it is about: the node here it names, else a new part (one per kind and
 * name, as the person changed it), else its file's node. A name the secret guard would mask is never a node.
 */
export function routeDocFacts(d: DocsDeps, ex: Extraction | undefined, fileNode: (file: string) => string | undefined, o: { find: boolean; root: string; edits?: Record<string, PartEdit>; taken: Set<string> }):
  { at: (f: RawDocFact, i: number) => { node: string; part?: string } | undefined; parts: DocPlanPart[] } {
  const plain = (f: RawDocFact) => { const n = fileNode(f.file); return n ? { node: n } : undefined; };
  if (!o.find || !ex?.found) return { at: plain, parts: [] };
  const tree = d.tree;
  const known = knownParts(d);
  const edits = o.edits ?? {};
  const company = [...tree.nodes.values()].find((n) => n.kind === 'company')?.id ?? o.root;
  const secret = (s: string) => { const m: { ref: string; field: string; kinds: string[] }[] = []; d.guard(s, 'part', 'name', m); return m.length > 0; };
  // the new parts, in the order the text names them
  const found = new Map<string, { kind: PartKind; name: string; in?: string; idx: number[] }>();
  const direct = new Map<number, string>();
  ex.facts.forEach((f, i) => {
    if (!f.about || !fileNode(f.file)) return;
    const hit = matchPart(known, f.about.kind, f.about.name);
    if (hit) { direct.set(i, hit.id); return; }
    if (secret(f.about.name)) return;
    const key = `${f.about.kind}:${partKey(f.about.name)}`;
    const p = found.get(key) ?? { kind: f.about.kind, name: f.about.name, idx: [] };
    if (!p.in && f.about.in) p.in = f.about.in;
    p.idx.push(i);
    found.set(key, p);
  });
  const parts: DocPlanPart[] = [];
  const byKey = new Map<string, DocPlanPart>();
  const ids = new Map<string, string>();
  for (const [key, p] of found) {
    const e = edits[key] ?? {};
    const kind = e.kind && PART_KINDS.includes(e.kind) ? e.kind : p.kind;
    const title = clip((e.title ?? '').replace(/\s+/g, ' ').trim() || p.name, 120);
    const facts = p.idx.map((i) => ex.facts[i]!);
    const base = { key, kind, name: p.name, title, facts: facts.length, sample: facts.slice(0, 2).map((f) => clip(f.text, 160)),
      evidence: [...new Set(facts.map((f) => `${f.file}${f.heading ? `#${f.heading}` : ''}`))].slice(0, 12) };
    let part: DocPlanPart;
    if (e.skip) part = { ...base, action: 'skip', why: 'left out: its facts stay on their file\'s node' };
    else if (e.to) {
      if (!tree.has(e.to) && !known.some((k) => k.id === e.to)) throw Object.assign(new Error(`parts: ${e.to} is not a node of this tree`), { status: 400 });
      part = { ...base, action: 'merge', node: e.to, why: `merged into ${tree.nodes.get(e.to)?.title ?? e.to}` };
    } else if (secret(title)) part = { ...base, action: 'skip', why: 'the name looks like a secret' };
    else {
      const hit = (e.title || e.kind) ? matchPart(known, kind, title) : undefined;
      if (hit) part = { ...base, action: 'merge', node: hit.id, why: `the node ${hit.title} here` };
      else {
        const s = slug(title) || `part-${short(key)}`;
        let id = `${PREFIX[kind]}${s}`;
        for (let i = 2; tree.has(id) || o.taken.has(id) || !KNOWLEDGE_NODE.test(id) || (d.know.learnedByKey(`node:${id}`) && d.know.learnedByKey(`node:${id}`)!.status !== 'review'); i++) id = `${PREFIX[kind]}${s.slice(0, 55)}-${i}`;
        o.taken.add(id);
        part = { ...base, action: 'create', node: id };
      }
    }
    ids.set(key, part.node ?? '');
    byKey.set(key, part);
    parts.push(part);
  }
  // where each new part hangs: the person's pick, else the team or department the text puts it in, else the company
  const inOf = (key: string, want: PartKind[]): string | undefined => {
    const p = found.get(key);
    if (!p?.in) return undefined;
    for (const k of want) {
      const hit = matchPart(known, k, p.in);
      if (hit && hit.kind === k) return hit.id;
      const np = byKey.get(`${k}:${partKey(p.in)}`);
      if (np && np.action !== 'skip' && np.node) return np.node;
    }
    return undefined;
  };
  for (const part of parts) {
    if (part.action !== 'create') continue;
    const e = edits[part.key] ?? {};
    if (e.parent) {
      if (!tree.has(e.parent) && !parts.some((x) => x.action === 'create' && x.node === e.parent) && !known.some((k) => k.id === e.parent)) throw Object.assign(new Error(`parts: ${e.parent} is not a node of this tree`), { status: 400 });
      if (e.parent !== part.node) part.parent = e.parent;
      continue;
    }
    const up = part.kind === 'service' ? inOf(part.key, ['team', 'department']) : part.kind === 'team' ? inOf(part.key, ['department']) : undefined;
    const parent = up ?? company;
    if (parent && parent !== part.node) part.parent = parent;
  }
  return {
    at: (f, i) => {
      const file = fileNode(f.file);
      if (!file) return undefined;
      const hit = direct.get(i);
      if (hit) return { node: hit };
      if (!f.about) return { node: file };
      const key = `${f.about.kind}:${partKey(f.about.name)}`;
      const p = byKey.get(key);
      if (!p || p.action === 'skip' || !p.node) return { node: file };
      return { node: p.node, part: key };
    },
    parts,
  };
}
