/**
 * The knowledge store of one profile (SPEC §5.6): facts and document chunks, each on exactly one node of the knowledge
 * tree, with a full-text index (SQLite FTS5, BM25). The tables live in the profile's own state.db (migration 16), so
 * knowledge never crosses profiles; every query also filters by the workspace.
 *
 * Search is behind `KnowledgeIndex`, so a vector index (local embeddings) can be added later next to the text index
 * without changing its callers.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { sha256 } from './hash.js';
import { endedBy, trueOn, type Claim } from './claim.js';

export type FactStatus = 'proposed' | 'confirmed' | 'retired';
/** What a fact is about, when the person who wrote it said so: a rule, where things live, a contact, how to do something. */
export const FACT_TOPICS = ['rule', 'where', 'contact', 'howto'] as const;
export type FactTopic = (typeof FACT_TOPICS)[number];

/** Who or what a fact came from. Never a secret: the text is redacted before it gets here. */
export interface FactSource {
  kind: 'person' | 'chat' | 'agent' | 'import' | 'learned';
  by: string;
  task?: string;
  step?: string;
  note?: string;
  /** What it is about (Quick add's chips); kept with the source, so no column is needed. */
  topic?: FactTopic;
  /** Learned facts (SPEC §5.6.5): how sure the learn step was (0–1), what showed it, and the work it came from. */
  confidence?: number;
  evidence?: string[];
  origin?: LearnedOrigin;
  /** Who said it, what it rests on, when it was true (SPEC §5.6.22). Read it with `claimOf`: older facts have none. */
  claim?: Claim;
  /** Facts merged into this one (SPEC §5.6.6): their text and provenance. */
  merged?: { ref: string; text: string; source: FactSource }[];
  /** Learned facts: what sort of knowledge it is. */
  learnedKind?: 'howto' | 'pitfall' | 'command' | 'where' | 'rule';
  /** Why a learned fact waits for a person (low confidence, it contradicts F12). */
  why?: string;
  /**
   * A fact a knowledge import brought in (docs/knowledge-export.md): the batch, the profile and fact it came from, and
   * what the file said of it (who wrote and confirmed it, when), so a later export gives them back.
   */
  imported?: { batch: string; from: string; ref: string; kind: FactSource['kind']; by: string; note?: string; status: FactStatus; confirmedBy?: string; confirmedAt?: number; created?: number; updated?: number; checked?: { at: number; by: string } };
}

/** The state of a review item kept by a combine (SPEC §5.6.6), so that it can be undone. */
export interface ItemSnap {
  ref: string;
  status: string;
  text?: string;
  /** A fact's node; a learned item's node (or an edge's start), kept since edges move when their node is merged. */
  node?: string;
  /** A learned edge: the node it points to. */
  target?: string;
  source?: FactSource;
  decidedBy?: string;
  sources?: LearnedOrigin[];
  evidence?: string[];
  confidence?: number;
  version?: number;
  /** A learned item's title and the node it hangs under (kept by `snapshots`, restored by `restore`). */
  title?: string;
  parent?: string | null;
  why?: string | null;
}
/** A merge, a "keep one" or an archive of review items, by a person or a vacuum run. */
export interface Combine {
  id: number;
  run?: string;
  action: 'merge' | 'keep' | 'archive';
  keep?: string;
  items: string[];
  note?: string;
  before: ItemSnap[];
  after: ItemSnap[];
  at: number;
  by: string;
  undone?: number;
  undoneBy?: string;
}
/** Where a learned item came from: a task, a chat with tool use, an item of the work board, the inventory of a cluster agent (ref: the cluster), or a knowledge import (ref: its batch, I3). */
export interface LearnedOrigin { kind: 'task' | 'chat' | 'work' | 'cluster' | 'import'; ref: string; title: string; at: number }

export type LearnedStatus = 'accepted' | 'review' | 'rejected';
export type LearnedType = 'service' | 'host' | 'cluster' | 'runner' | 'team';
/**
 * A node or an edge of the knowledge graph that the learn step found in finished work (SPEC §5.6.5). A node has its own
 * node id (`service:<name>`, `host:<name>`, `cluster:<name>`, `runner:<label>`, `org:<name>`); an edge links two node
 * ids with a relation ("calls", "runs-on", "cert-on", "ci-runner", …). Nothing here is ever a secret.
 */
export interface LearnedItem {
  id: number;
  workspace: string;
  kind: 'node' | 'edge';
  key: string;
  type: LearnedType | 'edge';
  name: string;
  title: string;
  /** The node id (a node), or the node an edge starts at. */
  node: string;
  /** An edge: the node it points to, and the relation. */
  target?: string;
  rel?: string;
  /** A node: where it hangs in the tree (a team or the company). */
  parent?: string;
  /** A service: its repositories (`owner/name` on a host). */
  repos?: { host: string; repo: string }[];
  status: LearnedStatus;
  confidence: number;
  why?: string;
  evidence: string[];
  /** Every piece of work it was learned from, the first one first (at most 10). */
  sources: LearnedOrigin[];
  version: number;
  created: number;
  updated: number;
  by: string;
  decidedBy?: string;
}
export interface LearnedHistory { at: number; by: string; action: string; version: number; data: Record<string, unknown> }
export type LearnedInput = Pick<LearnedItem, 'kind' | 'type' | 'name' | 'title' | 'node' | 'status' | 'confidence'> & Partial<Pick<LearnedItem, 'target' | 'rel' | 'parent' | 'repos' | 'why' | 'evidence'>> & { source: LearnedOrigin; by: string }

export interface Fact {
  id: number;
  workspace: string;
  /** The node it sits on: org:<name>, service:<name>, service:<name>/repo:<host>:<owner/name>, …/env:<env>, …/cloud:<provider>:<id>, task:<key>. */
  node: string;
  text: string;
  hash: string;
  status: FactStatus;
  /** Always given to every step under its node, not only when the search finds it. */
  always: boolean;
  source: FactSource;
  expires?: number;
  reads: number;
  lastRead?: number;
  created: number;
  updated: number;
  by: string;
  decidedBy?: string;
  /** The older fact this one replaces when it is confirmed. */
  replaces?: number;
}

export interface FactHistory { at: number; by: string; action: string; text: string; node: string; status: FactStatus }

export interface DocChunk {
  id: number;
  node: string;
  service: string;
  /** host:owner/name */
  repo: string;
  path: string;
  commit: string;
  /** The headings above it, joined with " > ". */
  heading: string;
  text: string;
  hash: string;
  tokens: number;
  ord: number;
  reads: number;
}

export interface RepoSync {
  service: string;
  repo: string;
  commit?: string;
  at: number;
  ok: boolean;
  files: number;
  chunks: number;
  skipped: { path: string; why: string }[];
  errors: string[];
}

/**
 * A link of a knowledge-base file (docs/knowledge-repos.md): a [[wiki link]] or a relative Markdown link, kept with the
 * file (put and dropped with its chunks, in one transaction), and the path it resolves to ('' while nothing does).
 */
export interface DocLink { service: string; repo: string; from: string; ord: number; target: string; kind: 'wiki' | 'md'; to: string }
/**
 * The service key of the files of a knowledge base that are labelled internal ends with this. Search, chunks and
 * getChunk leave such chunks out unless the caller passes `internal: true` (core decides who may: kb-access.ts).
 */
export const INTERNAL_KEY = '!internal';
export const isInternalKey = (service: string): boolean => service.endsWith(INTERNAL_KEY);

export interface KnowledgeHit {
  kind: 'fact' | 'chunk';
  id: number;
  node: string;
  text: string;
  heading?: string;
  repo?: string;
  path?: string;
  always?: boolean;
  /** Higher is better (the negated BM25 of FTS5). */
  score: number;
  tokens: number;
}

export interface KnowledgeQuery {
  text: string;
  /** Only items on these nodes. */
  nodes: string[];
  kinds?: ('fact' | 'chunk')[];
  limit: number;
  /** Chunks labelled internal too (a knowledge base's internal files); left out by default. */
  internal?: boolean;
  /** Facts held true on this day (YYYY-MM-DD), retired ones too, instead of those that count now. Documents have no past here. */
  asOf?: string;
}

/** Search over facts and chunks. The text index (FTS5 BM25) now; a vector index can implement the same later. */
export interface KnowledgeIndex {
  search(q: KnowledgeQuery): KnowledgeHit[];
}

/** About 4 characters a token: the estimate used for budgets everywhere in context assembly. */
export const tokensOf = (s: string): number => Math.ceil(s.length / 4);

/** Text for the duplicate check: lower case, one space. */
export const factHash = (text: string): string => sha256(text.toLowerCase().replace(/\s+/g, ' ').trim());

/**
 * The words of a search: lower case, no stop words, each once. Split where FTS5's tokenizer (unicode61) splits, so
 * `runbook_url` is two words, as it is two terms in the index (it was one quoted phrase before).
 */
export function searchWords(text: string, max = 32): string[] {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w)))].slice(0, max);
}
/** An FTS5 query from free text: its words, each quoted, any of them. Empty when it has none. */
export function ftsQuery(text: string, max = 32): string {
  return searchWords(text, max).map((w) => `"${w}"`).join(' OR ');
}
const STOP = new Set(['an', 'to', 'of', 'in', 'on', 'is', 'it', 'be', 'by', 'at', 'as', 'or', 'if', 'do', 'we', 'me', 'my', 'no', 'so', 'up', 'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'not', 'but', 'you', 'all', 'can', 'has', 'have', 'its', 'our', 'into', 'out', 'when', 'what', 'which', 'will', 'one', 'there', 'their', 'then', 'than', 'also', 'only', 'how', 'who', 'why', 'where', 'step', 'ticket', 'please']);

type Row = Record<string, SQLInputValue>;
const val = (x: unknown): SQLInputValue => (x === undefined ? null : (x as SQLInputValue));

/** A row of knowledge_facts as a Fact (the same mapping for a row read from SQLite and one read from the embedded store). */
export function factOf(r: Row): Fact {
  return {
    id: Number(r.id), workspace: String(r.workspace), node: String(r.node), text: String(r.text), hash: String(r.hash), status: r.status as FactStatus,
    always: !!r.always, source: JSON.parse(String(r.source)) as FactSource, ...(r.expires != null ? { expires: Number(r.expires) } : {}),
    reads: Number(r.reads), ...(r.last_read != null ? { lastRead: Number(r.last_read) } : {}), created: Number(r.created), updated: Number(r.updated),
    by: String(r.by), ...(r.decided_by != null ? { decidedBy: String(r.decided_by) } : {}), ...(r.replaces != null ? { replaces: Number(r.replaces) } : {}),
  };
}

/** A row of knowledge_learned as a LearnedItem. */
export function learnedOf(r: Row): LearnedItem {
  const attrs = JSON.parse(String(r.attrs)) as { repos?: LearnedItem['repos']; evidence?: string[] };
  return {
    id: Number(r.id), workspace: String(r.workspace), kind: r.kind as 'node' | 'edge', key: String(r.key), type: r.type as LearnedItem['type'], name: String(r.name), title: String(r.title),
    node: String(r.node), ...(r.target != null ? { target: String(r.target) } : {}), ...(r.rel != null ? { rel: String(r.rel) } : {}), ...(r.parent != null ? { parent: String(r.parent) } : {}),
    ...(attrs.repos?.length ? { repos: attrs.repos } : {}), status: r.status as LearnedStatus, confidence: Number(r.confidence), ...(r.why != null ? { why: String(r.why) } : {}),
    evidence: attrs.evidence ?? [], sources: JSON.parse(String(r.sources)) as LearnedOrigin[], version: Number(r.version), created: Number(r.created), updated: Number(r.updated),
    by: String(r.by), ...(r.decided_by != null ? { decidedBy: String(r.decided_by) } : {}),
  };
}

export class KnowledgeError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 429 | 502, message: string) { super(message); this.name = 'KnowledgeError'; }
}

export class KnowledgeStore implements KnowledgeIndex {
  private readonly now: () => number;

  constructor(private readonly db: DatabaseSync, readonly workspace: string, opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  private run(sql: string, ...p: unknown[]) { return this.db.prepare(sql).run(...p.map(val)); }
  private get(sql: string, ...p: unknown[]): Row | undefined { return this.db.prepare(sql).get(...p.map(val)) as Row | undefined; }
  private all(sql: string, ...p: unknown[]): Row[] { return this.db.prepare(sql).all(...p.map(val)) as Row[]; }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); this.db.exec('COMMIT'); return out; } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* gone */ } throw e; }
  }

  // ---------------------------------------------------------------- facts
  private fact(r: Row): Fact { return factOf(r); }
  private hist(fact: number, by: string, action: string, f: { text: string; node: string; status: FactStatus }): void {
    this.run('INSERT INTO knowledge_facts_hist (fact, at, by, action, text, node, status) VALUES (?, ?, ?, ?, ?, ?, ?)', fact, this.now(), by, action, f.text, f.node, f.status);
  }

  /** A fact with the same text on the same node that is not retired (the exact duplicate check). */
  duplicateOf(node: string, text: string): Fact | undefined {
    const r = this.get("SELECT * FROM knowledge_facts WHERE workspace = ? AND node = ? AND hash = ? AND status <> 'retired' ORDER BY id LIMIT 1", this.workspace, node, factHash(text));
    return r ? this.fact(r) : undefined;
  }

  /**
   * Add a fact. People's facts are confirmed at once, agents' are proposed. An exact duplicate (same text, same node,
   * not retired) is refused with the one that is there.
   */
  addFact(i: { node: string; text: string; status: 'proposed' | 'confirmed'; source: FactSource; always?: boolean; expires?: number; replaces?: number }): Fact {
    const text = i.text.trim();
    if (!text) throw new KnowledgeError(400, 'a fact needs text');
    if (text.length > 2000) throw new KnowledgeError(400, 'a fact is short: at most 2000 characters');
    if (!NODE.test(i.node)) throw new KnowledgeError(400, `"${i.node}" is not a node of the knowledge tree`);
    const dup = this.duplicateOf(i.node, text);
    if (dup) throw new KnowledgeError(409, `the same fact is there already: #${dup.id} (${dup.status})`);
    return this.tx(() => {
      const now = this.now();
      const r = this.run(`INSERT INTO knowledge_facts (workspace, node, text, hash, status, always, source, expires, created, updated, by, decided_by, replaces)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, this.workspace, i.node, text, factHash(text), i.status, i.always ? 1 : 0, JSON.stringify(i.source), i.expires,
      now, now, i.source.by, i.status === 'confirmed' ? i.source.by : null, i.replaces);
      const id = Number(r.lastInsertRowid);
      this.run('INSERT INTO knowledge_facts_fts (rowid, text) VALUES (?, ?)', id, text);
      this.hist(id, i.source.by, i.status === 'confirmed' ? 'added' : 'proposed', { text, node: i.node, status: i.status });
      if (i.status === 'confirmed' && i.replaces) this.retireReplaced(i.replaces, id, i.source.by, i.source.claim);
      return this.getFact(id)!;
    });
  }

  private retireReplaced(old: number, by: number, who: string, next?: Claim): void {
    const o = this.getFact(old);
    if (!o || o.status === 'retired') return;
    const claim = endedBy(o, next, this.now());
    this.run("UPDATE knowledge_facts SET status = 'retired', source = ?, updated = ? WHERE id = ? AND workspace = ?", JSON.stringify(claim ? { ...o.source, claim } : o.source), this.now(), old, this.workspace);
    this.hist(old, who, `replaced by #${by}`, { ...o, status: 'retired' });
  }

  getFact(id: number): Fact | undefined {
    const r = this.get('SELECT * FROM knowledge_facts WHERE id = ? AND workspace = ?', id, this.workspace);
    return r ? this.fact(r) : undefined;
  }

  listFacts(o: { nodes?: string[]; status?: FactStatus[]; limit?: number } = {}): Fact[] {
    const where = ['workspace = ?'];
    const p: unknown[] = [this.workspace];
    if (o.nodes) { if (!o.nodes.length) return []; where.push(`node IN (${o.nodes.map(() => '?').join(',')})`); p.push(...o.nodes); }
    if (o.status) { where.push(`status IN (${o.status.map(() => '?').join(',')})`); p.push(...o.status); }
    return this.all(`SELECT * FROM knowledge_facts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...p, o.limit ?? 1000).map((r) => this.fact(r));
  }

  /** A person changes a fact: its text, its node, whether it is always given, when it ends. History keeps the old text. */
  updateFact(id: number, patch: { text?: string; node?: string; always?: boolean; expires?: number | null }, by: string): Fact {
    const f = this.getFact(id);
    if (!f) throw new KnowledgeError(404, `no fact #${id}`);
    const text = patch.text?.trim() ?? f.text;
    const node = patch.node ?? f.node;
    if (!text || text.length > 2000) throw new KnowledgeError(400, 'a fact has 1 to 2000 characters');
    if (!NODE.test(node)) throw new KnowledgeError(400, `"${node}" is not a node of the knowledge tree`);
    if (text !== f.text || node !== f.node) {
      const dup = this.duplicateOf(node, text);
      if (dup && dup.id !== id) throw new KnowledgeError(409, `the same fact is there already: #${dup.id}`);
    }
    return this.tx(() => {
      const expires = patch.expires === null ? null : patch.expires ?? f.expires;
      this.run('UPDATE knowledge_facts SET text = ?, hash = ?, node = ?, always = ?, expires = ?, updated = ? WHERE id = ? AND workspace = ?',
        text, factHash(text), node, (patch.always ?? f.always) ? 1 : 0, expires, this.now(), id, this.workspace);
      if (text !== f.text) { this.run('DELETE FROM knowledge_facts_fts WHERE rowid = ?', id); this.run('INSERT INTO knowledge_facts_fts (rowid, text) VALUES (?, ?)', id, text); }
      this.hist(id, by, 'edited', { text, node, status: f.status });
      return this.getFact(id)!;
    });
  }

  /** Confirm a proposed fact (it replaces the one it names), or retire any fact. Retired facts are kept, hidden. */
  decideFact(id: number, to: 'confirmed' | 'retired', by: string): Fact {
    const f = this.getFact(id);
    if (!f) throw new KnowledgeError(404, `no fact #${id}`);
    if (to === 'confirmed' && f.status !== 'proposed') throw new KnowledgeError(409, `fact #${id} is ${f.status}: only a proposed one is confirmed`);
    if (to === 'retired' && f.status === 'retired') throw new KnowledgeError(409, `fact #${id} is retired already`);
    return this.tx(() => {
      this.run('UPDATE knowledge_facts SET status = ?, decided_by = ?, updated = ? WHERE id = ? AND workspace = ?', to, by, this.now(), id, this.workspace);
      this.hist(id, by, to === 'confirmed' ? 'confirmed' : f.status === 'proposed' ? 'rejected' : 'retired', { ...f, status: to });
      if (to === 'confirmed' && f.replaces) this.retireReplaced(f.replaces, id, by, f.source.claim);
      return this.getFact(id)!;
    });
  }

  /**
   * The claim of a fact (SPEC §5.6.22), as `change` makes it of the one stored now. `updated` stays: a check is not an
   * edit. With `action` the fact's history says it.
   */
  setClaim(id: number, change: (c: Claim) => Claim, by: string, action?: string): Fact {
    return this.tx(() => {
      const f = this.getFact(id);
      if (!f) throw new KnowledgeError(404, `no fact #${id}`);
      this.run('UPDATE knowledge_facts SET source = ? WHERE id = ? AND workspace = ?', JSON.stringify({ ...f.source, claim: change(f.source.claim ?? {}) }), id, this.workspace);
      if (action) this.hist(id, by, action, f);
      return this.getFact(id)!;
    });
  }

  history(id: number): FactHistory[] {
    if (!this.getFact(id)) return [];
    return this.all('SELECT at, by, action, text, node, status FROM knowledge_facts_hist WHERE fact = ? ORDER BY id', id)
      .map((r) => ({ at: Number(r.at), by: String(r.by), action: String(r.action), text: String(r.text), node: String(r.node), status: r.status as FactStatus }));
  }

  /** Confirmed facts close to this text on the same node (the possible duplicates of a proposal), best first. */
  similar(node: string, text: string, limit = 3): { fact: Fact; score: number }[] {
    const q = ftsQuery(text);
    if (!q) return [];
    return this.all(`SELECT f.*, -bm25(knowledge_facts_fts) AS s FROM knowledge_facts_fts JOIN knowledge_facts f ON f.id = knowledge_facts_fts.rowid
      WHERE knowledge_facts_fts MATCH ? AND f.workspace = ? AND f.node = ? AND f.status = 'confirmed' ORDER BY s DESC LIMIT ?`, q, this.workspace, node, limit)
      .map((r) => ({ fact: this.fact(r), score: Number(r.s) }));
  }

  /** Counted when an item goes into a prompt or an agent reads it. */
  markRead(kind: 'fact' | 'chunk', ids: number[]): void {
    if (!ids.length) return;
    const now = this.now();
    const t = kind === 'fact' ? 'knowledge_facts' : 'knowledge_chunks';
    for (const id of ids) this.run(`UPDATE ${t} SET reads = reads + 1${kind === 'fact' ? ', last_read = ?' : ''} WHERE id = ? AND workspace = ?`, ...(kind === 'fact' ? [now] : []), id, this.workspace);
  }

  /** Confirmed, not expired, always-on facts of these nodes. */
  alwaysOn(nodes: string[]): Fact[] {
    if (!nodes.length) return [];
    return this.all(`SELECT * FROM knowledge_facts WHERE workspace = ? AND status = 'confirmed' AND always = 1 AND (expires IS NULL OR expires > ?) AND node IN (${nodes.map(() => '?').join(',')}) ORDER BY id`,
      this.workspace, this.now(), ...nodes).map((r) => this.fact(r));
  }

  // ---------------------------------------------------------------- documents
  private chunk(r: Row): DocChunk {
    return { id: Number(r.id), node: String(r.node), service: String(r.service), repo: String(r.repo), path: String(r.path), commit: String(r.commit_sha),
      heading: String(r.heading), text: String(r.text), hash: String(r.hash), tokens: Number(r.tokens), ord: Number(r.ord), reads: Number(r.reads) };
  }

  /** The files imported from a repository of a service: path → blob sha (or content hash). */
  files(service: string, repo: string): Map<string, { sha: string; chunks: number; bytes: number }> {
    return new Map(this.all('SELECT path, sha, chunks, bytes FROM knowledge_files WHERE workspace = ? AND service = ? AND repo = ?', this.workspace, service, repo)
      .map((r) => [String(r.path), { sha: String(r.sha), chunks: Number(r.chunks), bytes: Number(r.bytes) }]));
  }

  /** Replace the chunks of one file. A chunk sits on the service's node, or on its own `node` (a team repository's memory, SPEC §5.20.4). */
  putFile(f: { service: string; repo: string; path: string; sha: string; commit: string; bytes: number; chunks: { heading: string; text: string; node?: string }[]; links?: { target: string; kind: 'wiki' | 'md'; to: string }[] }): void {
    if (f.links?.length) this.linksTable(true);
    this.tx(() => {
      this.dropFile(f.service, f.repo, f.path);
      (f.links ?? []).forEach((l, ord) => this.run('INSERT INTO knowledge_kb_links (workspace, service, repo, from_path, ord, target, kind, to_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        this.workspace, f.service, f.repo, f.path, ord, l.target, l.kind, l.to));
      f.chunks.forEach((c, ord) => {
        const r = this.run(`INSERT INTO knowledge_chunks (workspace, node, service, repo, path, commit_sha, heading, text, hash, tokens, ord) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          this.workspace, c.node ?? `service:${f.service}`, f.service, f.repo, f.path, f.commit, c.heading, c.text, sha256(c.text), tokensOf(c.text), ord);
        this.run('INSERT INTO knowledge_chunks_fts (rowid, heading, text) VALUES (?, ?, ?)', Number(r.lastInsertRowid), c.heading, c.text);
      });
      this.run(`INSERT INTO knowledge_files (workspace, service, repo, path, sha, commit_sha, bytes, chunks, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        this.workspace, f.service, f.repo, f.path, f.sha, f.commit, f.bytes, f.chunks.length, this.now());
    });
  }

  /** Move the files that did not change to the new commit (their chunks stay). */
  touchFiles(service: string, repo: string, commit: string): void {
    this.run('UPDATE knowledge_files SET commit_sha = ? WHERE workspace = ? AND service = ? AND repo = ?', commit, this.workspace, service, repo);
    this.run('UPDATE knowledge_chunks SET commit_sha = ? WHERE workspace = ? AND service = ? AND repo = ?', commit, this.workspace, service, repo);
  }

  removeFile(service: string, repo: string, path: string): void { this.tx(() => this.dropFile(service, repo, path)); }

  private dropFile(service: string, repo: string, path: string): void {
    for (const r of this.all('SELECT id FROM knowledge_chunks WHERE workspace = ? AND service = ? AND repo = ? AND path = ?', this.workspace, service, repo, path)) {
      this.run('DELETE FROM knowledge_chunks_fts WHERE rowid = ?', Number(r.id));
    }
    this.run('DELETE FROM knowledge_chunks WHERE workspace = ? AND service = ? AND repo = ? AND path = ?', this.workspace, service, repo, path);
    this.run('DELETE FROM knowledge_files WHERE workspace = ? AND service = ? AND repo = ? AND path = ?', this.workspace, service, repo, path);
    if (this.linksTable(false)) this.run('DELETE FROM knowledge_kb_links WHERE workspace = ? AND service = ? AND repo = ? AND from_path = ?', this.workspace, service, repo, path);
  }

  /**
   * The links of knowledge-base files: a table of their own, made the first time a file has links (it is derived
   * data, read again from the repository; no schema version of its own, so an older build simply does not see it).
   */
  private linksOn?: boolean;
  private linksTable(make: boolean): boolean {
    if (this.linksOn) return true;
    if (!make) {
      this.linksOn = !!this.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_kb_links'");
      return this.linksOn;
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_kb_links (workspace TEXT NOT NULL, service TEXT NOT NULL, repo TEXT NOT NULL, from_path TEXT NOT NULL, ord INTEGER NOT NULL,
      target TEXT NOT NULL, kind TEXT NOT NULL, to_path TEXT NOT NULL, PRIMARY KEY (workspace, service, repo, from_path, ord)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS knowledge_kb_links_to ON knowledge_kb_links (workspace, service, repo, to_path);`);
    this.linksOn = true;
    return true;
  }
  private linkOf(r: Row): DocLink {
    return { service: String(r.service), repo: String(r.repo), from: String(r.from_path), ord: Number(r.ord), target: String(r.target), kind: r.kind === 'md' ? 'md' : 'wiki', to: String(r.to_path) };
  }

  /** The links of one key's files of a repository: all, of one file (`from`), or to one file (`to`). */
  links(o: { service: string; repo: string; from?: string; to?: string }): DocLink[] {
    if (!this.linksTable(false)) return [];
    const where = ['workspace = ?', 'service = ?', 'repo = ?'];
    const p: unknown[] = [this.workspace, o.service, o.repo];
    if (o.from !== undefined) { where.push('from_path = ?'); p.push(o.from); }
    if (o.to !== undefined) { where.push('to_path = ?'); p.push(o.to); }
    return this.all(`SELECT * FROM knowledge_kb_links WHERE ${where.join(' AND ')} ORDER BY from_path, ord`, ...p).map((r) => this.linkOf(r));
  }

  /** Where links resolve to now (a file came, went or moved): only the rows that change, in one transaction. */
  relink(service: string, repo: string, changes: { from: string; ord: number; to: string }[]): void {
    if (!changes.length || !this.linksTable(false)) return;
    this.tx(() => { for (const c of changes) this.run('UPDATE knowledge_kb_links SET to_path = ? WHERE workspace = ? AND service = ? AND repo = ? AND from_path = ? AND ord = ?', c.to, this.workspace, service, repo, c.from, c.ord); });
  }

  /** Forget a repository of a service (it was removed from the Service, or the service is gone). */
  dropRepo(service: string, repo: string): void {
    this.tx(() => {
      for (const r of this.all('SELECT path FROM knowledge_files WHERE workspace = ? AND service = ? AND repo = ?', this.workspace, service, repo)) this.dropFile(service, repo, String(r.path));
      this.run('DELETE FROM knowledge_repos WHERE workspace = ? AND service = ? AND repo = ?', this.workspace, service, repo);
    });
  }

  setRepo(s: RepoSync): void {
    this.run(`INSERT INTO knowledge_repos (workspace, service, repo, commit_sha, at, ok, files, chunks, skipped, errors) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace, service, repo) DO UPDATE SET commit_sha = excluded.commit_sha, at = excluded.at, ok = excluded.ok, files = excluded.files,
      chunks = excluded.chunks, skipped = excluded.skipped, errors = excluded.errors`,
    this.workspace, s.service, s.repo, s.commit, s.at, s.ok ? 1 : 0, s.files, s.chunks, JSON.stringify(s.skipped.slice(0, 100)), JSON.stringify(s.errors.slice(0, 20)));
  }

  repos(service?: string): RepoSync[] {
    return this.all(`SELECT * FROM knowledge_repos WHERE workspace = ?${service ? ' AND service = ?' : ''} ORDER BY service, repo`, this.workspace, ...(service ? [service] : []))
      .map((r) => ({ service: String(r.service), repo: String(r.repo), ...(r.commit_sha != null ? { commit: String(r.commit_sha) } : {}), at: Number(r.at), ok: !!r.ok,
        files: Number(r.files), chunks: Number(r.chunks), skipped: JSON.parse(String(r.skipped)) as RepoSync['skipped'], errors: JSON.parse(String(r.errors)) as string[] }));
  }

  chunks(o: { service?: string; repo?: string; path?: string; limit?: number; offset?: number; internal?: boolean } = {}): DocChunk[] {
    const where = ['workspace = ?'];
    const p: unknown[] = [this.workspace];
    if (!o.internal) { where.push('service NOT LIKE ?'); p.push(`%${INTERNAL_KEY}`); }
    for (const [k, v] of [['service', o.service], ['repo', o.repo], ['path', o.path]] as const) if (v) { where.push(`${k} = ?`); p.push(v); }
    return this.all(`SELECT * FROM knowledge_chunks WHERE ${where.join(' AND ')} ORDER BY repo, path, ord LIMIT ? OFFSET ?`, ...p, o.limit ?? 200, o.offset ?? 0).map((r) => this.chunk(r));
  }

  getChunk(id: number, o: { internal?: boolean } = {}): DocChunk | undefined {
    const r = this.get('SELECT * FROM knowledge_chunks WHERE id = ? AND workspace = ?', id, this.workspace);
    return r && (o.internal || !isInternalKey(String(r.service))) ? this.chunk(r) : undefined;
  }

  /** Counts per node: facts by status, chunks. */
  counts(): Record<string, { confirmed: number; proposed: number; chunks: number }> {
    const out: Record<string, { confirmed: number; proposed: number; chunks: number }> = {};
    const at = (n: string) => (out[n] ??= { confirmed: 0, proposed: 0, chunks: 0 });
    for (const r of this.all("SELECT node, status, COUNT(*) AS n FROM knowledge_facts WHERE workspace = ? AND status <> 'retired' GROUP BY node, status", this.workspace)) {
      at(String(r.node))[r.status === 'confirmed' ? 'confirmed' : 'proposed'] += Number(r.n);
    }
    for (const r of this.all('SELECT node, COUNT(*) AS n FROM knowledge_chunks WHERE workspace = ? GROUP BY node', this.workspace)) at(String(r.node)).chunks += Number(r.n);
    return out;
  }

  // ---------------------------------------------------------------- learned graph (SPEC §5.6.5)
  /** The key that makes one node or one edge one row, however often it is learned. */
  static learnedKey(i: { kind: 'node' | 'edge'; node: string; rel?: string; target?: string }): string {
    return i.kind === 'node' ? `node:${i.node}` : `edge:${i.node}|${(i.rel ?? '').toLowerCase()}|${i.target ?? ''}`;
  }

  private learned(r: Row): LearnedItem { return learnedOf(r); }
  private lhist(item: number, by: string, action: string, version: number, data: Record<string, unknown>): void {
    this.run('INSERT INTO knowledge_learned_hist (item, at, by, action, version, data) VALUES (?, ?, ?, ?, ?, ?)', item, this.now(), by, action, version, JSON.stringify(data));
  }

  getLearned(id: number): LearnedItem | undefined {
    const r = this.get('SELECT * FROM knowledge_learned WHERE id = ? AND workspace = ?', id, this.workspace);
    return r ? this.learned(r) : undefined;
  }
  learnedByKey(key: string): LearnedItem | undefined {
    const r = this.get('SELECT * FROM knowledge_learned WHERE workspace = ? AND key = ?', this.workspace, key);
    return r ? this.learned(r) : undefined;
  }
  listLearned(o: { status?: LearnedStatus[]; kind?: 'node' | 'edge'; since?: number; limit?: number } = {}): LearnedItem[] {
    const where = ['workspace = ?'];
    const p: unknown[] = [this.workspace];
    if (o.status) { if (!o.status.length) return []; where.push(`status IN (${o.status.map(() => '?').join(',')})`); p.push(...o.status); }
    if (o.kind) { where.push('kind = ?'); p.push(o.kind); }
    if (o.since !== undefined) { where.push('updated >= ?'); p.push(o.since); }
    return this.all(`SELECT * FROM knowledge_learned WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...p, o.limit ?? 2000).map((r) => this.learned(r));
  }

  /**
   * Record a learned node or edge. New: a row with its status. Seen again: the source is added and the confidence is
   * the higher one; a row a person rejected stays rejected, and an accepted one stays accepted (no new version).
   */
  upsertLearned(i: LearnedInput): { item: LearnedItem; created: boolean } {
    if (!NODE.test(i.node) || (i.kind === 'edge' && (!i.target || !NODE.test(i.target)))) throw new KnowledgeError(400, `"${i.node}${i.target ? ` → ${i.target}` : ''}" is not a node of the knowledge tree`);
    const key = KnowledgeStore.learnedKey(i);
    const have = this.learnedByKey(key);
    const now = this.now();
    const conf = Math.max(0, Math.min(1, i.confidence));
    return this.tx(() => {
      if (have) {
        const sources = have.sources.some((s) => s.kind === i.source.kind && s.ref === i.source.ref) ? have.sources : [...have.sources, i.source].slice(0, 10);
        const evidence = [...new Set([...have.evidence, ...(i.evidence ?? [])])].slice(0, 12);
        const repos = [...(have.repos ?? []), ...(i.repos ?? []).filter((r) => !(have.repos ?? []).some((x) => x.host === r.host && x.repo === r.repo))].slice(0, 20);
        this.run('UPDATE knowledge_learned SET confidence = ?, sources = ?, attrs = ?, updated = ? WHERE id = ?', Math.max(have.confidence, conf), JSON.stringify(sources),
          JSON.stringify({ ...(repos.length ? { repos } : {}), evidence }), now, have.id);
        if (sources !== have.sources) this.lhist(have.id, i.by, 'seen again', have.version, { source: i.source, confidence: conf });
        return { item: this.getLearned(have.id)!, created: false };
      }
      const r = this.run(`INSERT INTO knowledge_learned (workspace, kind, key, type, name, title, node, target, rel, parent, attrs, status, confidence, why, sources, version, created, updated, by, decided_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`, this.workspace, i.kind, key, i.type, i.name.slice(0, 120), i.title.slice(0, 200), i.node, i.target, i.rel, i.parent,
      JSON.stringify({ ...(i.repos?.length ? { repos: i.repos.slice(0, 20) } : {}), evidence: (i.evidence ?? []).slice(0, 12) }), i.status, conf, i.why, JSON.stringify([i.source]), now, now, i.by,
      i.status === 'accepted' ? i.by : null);
      const id = Number(r.lastInsertRowid);
      this.lhist(id, i.by, i.status === 'accepted' ? 'learned, accepted' : 'learned, to review', 1, { status: i.status, confidence: conf, ...(i.why ? { why: i.why } : {}), source: i.source });
      return { item: this.getLearned(id)!, created: true };
    });
  }

  /** A person accepts, rejects or changes a learned item (its title, or where it hangs); each is a new version. */
  decideLearned(id: number, by: string, a: { to?: LearnedStatus; title?: string; parent?: string | null }): LearnedItem {
    const it = this.getLearned(id);
    if (!it) throw new KnowledgeError(404, `no learned item L${id}`);
    const title = a.title?.trim();
    if (a.title !== undefined && (!title || title.length > 200)) throw new KnowledgeError(400, 'a title has 1 to 200 characters');
    if (a.parent && !NODE.test(a.parent)) throw new KnowledgeError(400, `"${a.parent}" is not a node of the knowledge tree`);
    const status = a.to ?? it.status;
    if (status === it.status && title === undefined && a.parent === undefined) throw new KnowledgeError(409, `L${id} is ${it.status} already`);
    return this.tx(() => {
      const version = it.version + 1;
      this.run('UPDATE knowledge_learned SET status = ?, title = ?, parent = ?, version = ?, updated = ?, decided_by = ?, why = ? WHERE id = ?', status, title ?? it.title,
        a.parent === undefined ? it.parent : a.parent, version, this.now(), by, status === 'review' ? it.why : null, id);
      this.lhist(id, by, status !== it.status ? (status === 'accepted' ? 'accepted' : status === 'rejected' ? 'rejected' : 'back to review') : 'edited', version,
        { status, ...(title !== undefined ? { title, was: it.title } : {}), ...(a.parent !== undefined ? { parent: a.parent } : {}) });
      return this.getLearned(id)!;
    });
  }

  learnedHistory(id: number): LearnedHistory[] {
    return this.all('SELECT at, by, action, version, data FROM knowledge_learned_hist WHERE item = ? ORDER BY id', id)
      .map((r) => ({ at: Number(r.at), by: String(r.by), action: String(r.action), version: Number(r.version), data: JSON.parse(String(r.data)) as Record<string, unknown> }));
  }

  // ---------------------------------------------------------------- review help (SPEC §5.6.6)
  /** The draft dop made for a review item (`F12`, `L5`), or undefined. */
  getDraft<T = unknown>(item: string): { draft: T; at: number } | undefined {
    const r = this.get('SELECT draft, at FROM knowledge_drafts WHERE workspace = ? AND item = ?', this.workspace, item);
    return r ? { draft: JSON.parse(String(r.draft)) as T, at: Number(r.at) } : undefined;
  }
  drafts<T = unknown>(): Map<string, { draft: T; at: number }> {
    return new Map(this.all('SELECT item, draft, at FROM knowledge_drafts WHERE workspace = ?', this.workspace).map((r) => [String(r.item), { draft: JSON.parse(String(r.draft)) as T, at: Number(r.at) }]));
  }
  setDraft(item: string, draft: unknown): void {
    this.run('INSERT INTO knowledge_drafts (workspace, item, draft, at) VALUES (?, ?, ?, ?) ON CONFLICT (workspace, item) DO UPDATE SET draft = excluded.draft, at = excluded.at',
      this.workspace, item, JSON.stringify(draft), this.now());
  }
  dropDraft(item: string): void { this.run('DELETE FROM knowledge_drafts WHERE workspace = ? AND item = ?', this.workspace, item); }

  private static pair(a: string, b: string): [string, string] { return a < b ? [a, b] : [b, a]; }
  /** A person said these two are not the same: they are never offered as duplicates again. */
  markDistinct(a: string, b: string, by: string): void {
    const [x, y] = KnowledgeStore.pair(a, b);
    this.run('INSERT OR IGNORE INTO knowledge_distinct (workspace, a, b, at, by) VALUES (?, ?, ?, ?, ?)', this.workspace, x, y, this.now(), by);
  }
  unmarkDistinct(a: string, b: string): void { const [x, y] = KnowledgeStore.pair(a, b); this.run('DELETE FROM knowledge_distinct WHERE workspace = ? AND a = ? AND b = ?', this.workspace, x, y); }
  /** `a|b` (sorted) of every pair said to be distinct. */
  distinctPairs(): Set<string> {
    return new Set(this.all('SELECT a, b FROM knowledge_distinct WHERE workspace = ?', this.workspace).map((r) => `${String(r.a)}|${String(r.b)}`));
  }

  /** The state of a review item that a combine changes and its undo restores. */
  private snap(ref: string): ItemSnap {
    const id = Number(ref.slice(1));
    if (ref.startsWith('F')) {
      const f = this.getFact(id);
      if (!f) throw new KnowledgeError(404, `no fact ${ref}`);
      return { ref, text: f.text, node: f.node, status: f.status, source: f.source, ...(f.decidedBy ? { decidedBy: f.decidedBy } : {}) };
    }
    if (ref.startsWith('L')) {
      const l = this.getLearned(id);
      if (!l) throw new KnowledgeError(404, `no learned item ${ref}`);
      return { ref, status: l.status, node: l.node, ...(l.target ? { target: l.target } : {}), sources: l.sources, evidence: l.evidence, confidence: l.confidence, version: l.version };
    }
    throw new KnowledgeError(400, `"${ref}" is not a fact (F12) or a learned item (L5)`);
  }
  private same(a: ItemSnap, b: ItemSnap): boolean {
    // a snapshot from before node and target were kept (older combines) compares without them
    return a.status === b.status && a.text === b.text && (a.node === undefined || a.node === b.node) && (a.target === undefined || a.target === b.target) && (a.sources?.length ?? 0) === (b.sources?.length ?? 0);
  }
  private putFact(id: number, s: ItemSnap): void {
    this.run('UPDATE knowledge_facts SET text = ?, hash = ?, node = ?, status = ?, source = ?, decided_by = ?, updated = ? WHERE id = ? AND workspace = ?',
      s.text!, factHash(s.text!), s.node!, s.status, JSON.stringify(s.source), s.decidedBy, this.now(), id, this.workspace);
    this.run('DELETE FROM knowledge_facts_fts WHERE rowid = ?', id);
    this.run('INSERT INTO knowledge_facts_fts (rowid, text) VALUES (?, ?)', id, s.text!);
  }
  private putLearned(id: number, s: ItemSnap, version: number): void {
    const l = this.getLearned(id)!;
    this.run('UPDATE knowledge_learned SET status = ?, sources = ?, attrs = ?, confidence = ?, version = ?, updated = ? WHERE id = ?', s.status, JSON.stringify(s.sources),
      JSON.stringify({ ...(l.repos?.length ? { repos: l.repos } : {}), evidence: s.evidence ?? [] }), s.confidence!, version, this.now(), id);
    // an edge goes back to the ends it had (undo of a merge that moved it); a node keeps its id
    if (l.kind === 'edge' && s.node && (s.node !== l.node || (s.target ?? l.target) !== l.target)) {
      const target = s.target ?? l.target;
      const key = KnowledgeStore.learnedKey({ kind: 'edge', node: s.node, ...(l.rel ? { rel: l.rel } : {}), ...(target ? { target } : {}) });
      const other = this.learnedByKey(key);
      if (other && other.id !== id) throw new KnowledgeError(409, `L${other.id} is that link already: undo it by hand`);
      this.run('UPDATE knowledge_learned SET node = ?, target = ?, key = ? WHERE id = ?', s.node, target, key, id);
    }
  }

  /**
   * Combine review items, in one transaction, kept with the state before and after (undo restores it):
   * - `merge`: `keep` stays (its text becomes `text` when given; a proposal is confirmed) and carries the provenance of the
   *   others, which are retired (facts) or rejected (learned items). `keep` may be a node of the tree that is not learned
   *   (`service:x`): the learned items that are the same are rejected.
   * - `keep`: `keep` stays as it is (a proposal is confirmed), the others are set aside.
   * - `archive`: every item is set aside (`note` says why).
   * Facts and learned items are not mixed. A person's merge confirms; a vacuum run (`run`) never confirms a proposal.
   */
  combine(o: { action: 'merge' | 'keep' | 'archive'; keep?: string; items: string[]; text?: string; by: string; run?: string; note?: string }): Combine {
    const items = [...new Set(o.items)].filter((r) => r !== o.keep);
    if (!items.length) throw new KnowledgeError(400, 'nothing to combine');
    if (o.action !== 'archive' && !o.keep) throw new KnowledgeError(400, 'keep: the item that stays');
    const keepIsItem = !!o.keep && /^[FL]\d+$/.test(o.keep);
    if (o.keep && !keepIsItem && !NODE.test(o.keep)) throw new KnowledgeError(400, `"${o.keep}" is not an item or a node`);
    const kinds = new Set([...items, ...(keepIsItem ? [o.keep!] : [])].map((r) => r[0]));
    if (kinds.size > 1 || (o.keep && !keepIsItem && kinds.has('F'))) throw new KnowledgeError(400, 'facts are combined with facts, nodes with nodes');
    const refs = [...(keepIsItem ? [o.keep!] : []), ...items];
    // merging (or keeping one of) learned nodes: the links of the nodes set aside move to the node kept
    const into = o.action === 'archive' || !o.keep ? undefined : keepIsItem ? (o.keep!.startsWith('L') ? this.getLearned(Number(o.keep!.slice(1))) : undefined) : undefined;
    const keepNode = o.action === 'archive' || !o.keep ? undefined : keepIsItem ? (into?.kind === 'node' ? into.node : undefined) : o.keep;
    const goneNodes = new Map<string, string>(); // a node id set aside → the node id kept
    if (keepNode) for (const r of items) if (r.startsWith('L')) { const l = this.getLearned(Number(r.slice(1))); if (l?.kind === 'node' && l.node !== keepNode) goneNodes.set(l.node, keepNode); }
    const moved = goneNodes.size ? this.listLearned({ kind: 'edge', status: ['accepted', 'review'], limit: 5000 })
      .filter((e) => !refs.includes(`L${e.id}`) && (goneNodes.has(e.node) || (!!e.target && goneNodes.has(e.target)))).map((e) => `L${e.id}`) : [];
    const before = [...refs, ...moved].map((r) => this.snap(r));
    for (const b of before.slice(keepIsItem ? 1 : 0)) if (b.status === 'retired' || b.status === 'rejected') throw new KnowledgeError(409, `${b.ref} is ${b.status} already`);
    const text = o.text?.trim();
    if (text !== undefined && (!text || text.length > 2000)) throw new KnowledgeError(400, 'a fact has 1 to 2000 characters');
    const note = o.note?.slice(0, 300);
    return this.tx(() => {
      const now = this.now();
      if (keepIsItem && o.action !== 'archive') {
        const k = before[0]!;
        const id = Number(o.keep!.slice(1));
        if (o.keep!.startsWith('F')) {
          if (k.status === 'retired') throw new KnowledgeError(409, `${o.keep} is retired: keep one that is not`);
          const newText = o.action === 'merge' && text ? text : k.text!;
          if (newText !== k.text) {
            const dup = this.duplicateOf(k.node!, newText);
            if (dup && dup.id !== id && !items.includes(`F${dup.id}`)) throw new KnowledgeError(409, `the same fact is there already: #${dup.id}`);
          }
          const merged = o.action === 'merge' ? [...(k.source?.merged ?? []), ...before.slice(1).map((b) => ({ ref: b.ref, text: b.text!, source: b.source! }))].slice(-20) : k.source?.merged;
          const status = (k.status === 'proposed' && !o.run ? 'confirmed' : k.status) as FactStatus;
          this.putFact(id, { ...k, text: newText, status, source: { ...k.source!, ...(merged?.length ? { merged } : {}) }, ...(status !== k.status ? { decidedBy: o.by } : {}) });
          this.hist(id, o.by, o.action === 'merge' ? `merged ${items.join(', ')}${o.run ? ` (vacuum ${o.run.slice(0, 8)})` : ''}` : `kept instead of ${items.join(', ')}`, { text: newText, node: k.node!, status });
        } else {
          const l = this.getLearned(id)!;
          const others = items.map((r) => this.getLearned(Number(r.slice(1)))!);
          const sources = o.action === 'merge' ? [...l.sources, ...others.flatMap((x) => x.sources).filter((s) => !l.sources.some((y) => y.kind === s.kind && y.ref === s.ref))].slice(0, 10) : l.sources;
          const evidence = o.action === 'merge' ? [...new Set([...l.evidence, ...others.flatMap((x) => x.evidence)])].slice(0, 12) : l.evidence;
          const status = l.status === 'review' && !o.run ? 'accepted' : l.status;
          this.putLearned(id, { ...k, status, sources, evidence, confidence: Math.max(l.confidence, ...others.map((x) => x.confidence)) }, l.version + 1);
          this.lhist(id, o.by, o.action === 'merge' ? `merged ${items.join(', ')}` : `kept instead of ${items.join(', ')}`, l.version + 1, { status });
        }
      }
      const why = o.action === 'archive' ? `archived${note ? `: ${note}` : ''}` : o.action === 'merge' ? `merged into ${o.keep}` : `${o.keep} kept instead`;
      for (const r of items) {
        const id = Number(r.slice(1));
        if (r.startsWith('F')) {
          const f = this.getFact(id)!;
          this.run("UPDATE knowledge_facts SET status = 'retired', updated = ? WHERE id = ? AND workspace = ?", now, id, this.workspace);
          this.hist(id, o.by, why, { ...f, status: 'retired' });
        } else {
          const l = this.getLearned(id)!;
          this.run("UPDATE knowledge_learned SET status = 'rejected', version = ?, updated = ? WHERE id = ?", l.version + 1, now, id);
          this.lhist(id, o.by, why, l.version + 1, { status: 'rejected' });
        }
      }
      for (const r of moved) {
        const e = this.getLearned(Number(r.slice(1)))!;
        const node = goneNodes.get(e.node) ?? e.node, target = (e.target && goneNodes.get(e.target)) ?? e.target;
        const key = KnowledgeStore.learnedKey({ kind: 'edge', node, ...(e.rel ? { rel: e.rel } : {}), ...(target ? { target } : {}) });
        const same = this.learnedByKey(key);
        // a link of the kept node to itself, or one the kept node has already: it is set aside (undo brings it back)
        if (node === target || (same && same.id !== e.id)) {
          this.run("UPDATE knowledge_learned SET status = 'rejected', version = ?, updated = ? WHERE id = ?", e.version + 1, now, e.id);
          this.lhist(e.id, o.by, node === target ? `${why}: its ends became one node` : `${why}: L${same!.id} is the same link`, e.version + 1, { status: 'rejected' });
          continue;
        }
        this.run('UPDATE knowledge_learned SET node = ?, target = ?, key = ?, version = ?, updated = ? WHERE id = ?', node, target, key, e.version + 1, now, e.id);
        this.lhist(e.id, o.by, `moved with ${o.keep}: ${e.node} → ${node}${target !== e.target ? `, ${e.target} → ${target}` : ''}`, e.version + 1, { node, target });
      }
      const after = [...refs, ...moved].map((r) => this.snap(r));
      const res = this.run('INSERT INTO knowledge_combines (workspace, run, action, keep, items, note, before, after, at, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        this.workspace, o.run, o.action, o.keep, JSON.stringify(items), note, JSON.stringify(before), JSON.stringify(after), now, o.by);
      return this.getCombine(Number(res.lastInsertRowid))!;
    });
  }

  private combineRow(r: Row): Combine {
    return {
      id: Number(r.id), ...(r.run != null ? { run: String(r.run) } : {}), action: r.action as Combine['action'], ...(r.keep != null ? { keep: String(r.keep) } : {}),
      items: JSON.parse(String(r.items)) as string[], ...(r.note != null ? { note: String(r.note) } : {}), before: JSON.parse(String(r.before)) as ItemSnap[],
      after: JSON.parse(String(r.after)) as ItemSnap[], at: Number(r.at), by: String(r.by), ...(r.undone != null ? { undone: Number(r.undone), undoneBy: String(r.undone_by) } : {}),
    };
  }
  getCombine(id: number): Combine | undefined {
    const r = this.get('SELECT * FROM knowledge_combines WHERE id = ? AND workspace = ?', id, this.workspace);
    return r ? this.combineRow(r) : undefined;
  }
  listCombines(o: { run?: string; since?: number; limit?: number } = {}): Combine[] {
    const where = ['workspace = ?'];
    const p: unknown[] = [this.workspace];
    if (o.run) { where.push('run = ?'); p.push(o.run); }
    if (o.since !== undefined) { where.push('at >= ?'); p.push(o.since); }
    return this.all(`SELECT * FROM knowledge_combines WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...p, o.limit ?? 200).map((r) => this.combineRow(r));
  }

  /** Undo a combine: every item it touched goes back to how it was, unless one was changed since (then nothing is). */
  undoCombine(id: number, by: string): Combine {
    const c = this.getCombine(id);
    if (!c) throw new KnowledgeError(404, `no combine #${id}`);
    if (c.undone) throw new KnowledgeError(409, `combine #${id} is undone already`);
    for (const a of c.after) if (!this.same(this.snap(a.ref), a)) throw new KnowledgeError(409, `${a.ref} was changed since: undo it by hand`);
    return this.tx(() => {
      for (const b of c.before) {
        const id2 = Number(b.ref.slice(1));
        if (b.ref.startsWith('F')) {
          if (b.text !== this.getFact(id2)!.text) {
            const dup = this.duplicateOf(b.node!, b.text!);
            if (dup && dup.id !== id2 && !c.before.some((x) => x.ref === `F${dup.id}`)) throw new KnowledgeError(409, `the same fact is there already: #${dup.id}`);
          }
          this.putFact(id2, b);
          this.hist(id2, by, `undone: ${c.action} #${c.id}`, { text: b.text!, node: b.node!, status: b.status as FactStatus });
        } else {
          const l = this.getLearned(id2)!;
          this.putLearned(id2, b, l.version + 1);
          this.lhist(id2, by, `undone: ${c.action} #${c.id}`, l.version + 1, { status: b.status });
        }
      }
      this.run('UPDATE knowledge_combines SET undone = ?, undone_by = ? WHERE id = ?', this.now(), by, id);
      return this.getCombine(id)!;
    });
  }

  /**
   * The state of review items now (SPEC §5.6.9), for a decision that is not a combine (accept, reject) and its undo. A
   * learned item keeps its title and parent too (a draft may change them on accept). Missing refs are left out.
   */
  snapshots(refs: string[]): ItemSnap[] {
    const out: ItemSnap[] = [];
    for (const r of [...new Set(refs)]) {
      if (!/^[FL]\d+$/.test(r)) continue;
      try {
        const s = this.snap(r);
        if (r.startsWith('L')) { const l = this.getLearned(Number(r.slice(1)))!; out.push({ ...s, title: l.title, parent: l.parent ?? null, why: l.why ?? null }); } else out.push(s);
      } catch { /* gone */ }
    }
    return out;
  }
  /**
   * Put review items back as they were `before`, in one transaction, unless one of them is not as it was `after` (then
   * nothing is): the undo of an accept or a reject (SPEC §5.6.9). History says `why`.
   */
  restore(before: ItemSnap[], after: ItemSnap[], by: string, why: string): void {
    for (const a of after) {
      const now = this.snapshots([a.ref])[0];
      if (!now || !this.same(now, a) || (a.title !== undefined && now.title !== a.title)) throw new KnowledgeError(409, `${a.ref} was changed since: undo it by hand`);
    }
    this.tx(() => {
      for (const b of before) {
        const id = Number(b.ref.slice(1));
        if (b.ref.startsWith('F')) {
          if (b.text !== this.getFact(id)!.text) {
            const dup = this.duplicateOf(b.node!, b.text!);
            if (dup && dup.id !== id) throw new KnowledgeError(409, `the same fact is there already: #${dup.id}`);
          }
          this.putFact(id, b);
          this.hist(id, by, why, { text: b.text!, node: b.node!, status: b.status as FactStatus });
        } else {
          const l = this.getLearned(id)!;
          this.putLearned(id, b, l.version + 1);
          if (b.title !== undefined) this.run('UPDATE knowledge_learned SET title = ?, parent = ?, why = ?, decided_by = ? WHERE id = ?', b.title, b.parent ?? null, b.why ?? null, b.status === 'review' ? null : l.decidedBy ?? null, id);
          this.lhist(id, by, why, l.version + 1, { status: b.status });
        }
      }
    });
  }

  // ---------------------------------------------------------------- search
  search(q: KnowledgeQuery): KnowledgeHit[] {
    const fts = ftsQuery(q.text);
    if (!fts || !q.nodes.length || q.limit <= 0) return [];
    const kinds = q.kinds ?? ['fact', 'chunk'];
    const ph = q.nodes.map(() => '?').join(',');
    const out: KnowledgeHit[] = [];
    if (q.asOf !== undefined) {
      if (!kinds.includes('fact')) return out;
      for (const r of this.all(`SELECT f.*, -bm25(knowledge_facts_fts) AS s FROM knowledge_facts_fts JOIN knowledge_facts f ON f.id = knowledge_facts_fts.rowid
        WHERE knowledge_facts_fts MATCH ? AND f.workspace = ? AND f.status <> 'proposed' AND f.node IN (${ph}) ORDER BY s DESC`, fts, this.workspace, ...q.nodes)) {
        const f = this.fact(r);
        if (!trueOn(f, q.asOf, () => this.history(f.id))) continue;
        out.push({ kind: 'fact', id: f.id, node: f.node, text: f.text, always: f.always, score: Number(r.s), tokens: tokensOf(f.text) });
        if (out.length >= q.limit) break;
      }
      return out;
    }
    if (kinds.includes('fact')) {
      for (const r of this.all(`SELECT f.id, f.node, f.text, f.always, -bm25(knowledge_facts_fts) AS s FROM knowledge_facts_fts JOIN knowledge_facts f ON f.id = knowledge_facts_fts.rowid
        WHERE knowledge_facts_fts MATCH ? AND f.workspace = ? AND f.status = 'confirmed' AND (f.expires IS NULL OR f.expires > ?) AND f.node IN (${ph}) ORDER BY s DESC LIMIT ?`,
      fts, this.workspace, this.now(), ...q.nodes, q.limit)) {
        out.push({ kind: 'fact', id: Number(r.id), node: String(r.node), text: String(r.text), always: !!r.always, score: Number(r.s), tokens: tokensOf(String(r.text)) });
      }
    }
    if (kinds.includes('chunk')) {
      for (const r of this.all(`SELECT c.id, c.node, c.text, c.heading, c.repo, c.path, c.tokens, -bm25(knowledge_chunks_fts, 2.0, 1.0) AS s FROM knowledge_chunks_fts JOIN knowledge_chunks c ON c.id = knowledge_chunks_fts.rowid
        WHERE knowledge_chunks_fts MATCH ? AND c.workspace = ? AND c.node IN (${ph})${q.internal ? '' : ' AND c.service NOT LIKE ?'} ORDER BY s DESC LIMIT ?`, fts, this.workspace, ...q.nodes, ...(q.internal ? [] : [`%${INTERNAL_KEY}`]), q.limit)) {
        out.push({ kind: 'chunk', id: Number(r.id), node: String(r.node), text: String(r.text), heading: String(r.heading), repo: String(r.repo), path: String(r.path), score: Number(r.s), tokens: Number(r.tokens) });
      }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, q.limit);
  }
}

/** A node id of the knowledge tree. */
export const NODE = /^(org:[a-z0-9-]{1,63}|(?:host|cluster|runner):[a-z0-9-]{1,63}|service:[a-z0-9-]{1,63}(\/(repo:(gitea|github|bitbucket):[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|env:[a-z0-9-]{1,63}|cloud:(aws|gcp|azure):[A-Za-z0-9_.:-]{1,100}))?|task:[^\s]{1,200})$/;
