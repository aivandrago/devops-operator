/**
 * The embedded agent-memory store as the knowledge index and the answer cache (DOP_STORE=kurwa-knowledge; off by default).
 *
 * SQLite stays the record of every fact and chunk; this store keeps an index of them, in the same process:
 * BM25 plus, when an embedding model is given (DOP_EMBED_MODEL, a static model directory), vector similarity, fused
 * by rank. Document chunks keep their text and full-text index in SQLite (FTS5); the store holds only their vectors,
 * so a large repository costs 256 bytes a chunk here, not a second text index. The index follows SQLite by a watermark checked on each read (count and newest change of facts; count,
 * newest id and newest file import of chunks), so every writer of the file, this process or another, is seen without hooks in the write
 * paths, and turning the flag off and on again is safe. The drafts dop made for review items (the answers of the
 * model: quick-answer wording, learn and vacuum drafts) live in its TTL cache instead of the knowledge_drafts table;
 * the rows there are copied over once and left in place, so turning the flag off finds them again.
 *
 * Fail closed: an error of the store is thrown, never read as "no hits". One process holds the store directory; a
 * second process (a CLI command next to `serve`) gets the plain SQLite store instead.
 */
import { createRequire } from 'node:module';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { KnowledgeStore, ftsQuery, tokensOf, type Fact, type KnowledgeHit, type KnowledgeQuery } from './knowledge.js';

/** A chain row as the native store keeps it: dop's audit shape, `data` as canonical JSON text. */
export interface KurwaChainRow { seq: number; at: number; task?: string | null; actor: string; kind: string; data: string; prev: string; hash: string }

/** A chain checkpoint: rows `..= seq` closed, `hash`/`at` of row `seq`, signed with key `keyId` (empty: unsigned). */
export interface KurwaCheckpoint { seq: number; hash: string; at: number; made: number; rows: number; prev: string; keyId: string; sig: string; id: string }

/** The part of the native store's interface dop uses. */
export interface KurwaStore {
  put(coll: string, records: { id: number; body: string; fields?: Record<string, string | number | (string | number)[]>; text?: string | { weight: number; text: string }[]; terms?: string[]; vector?: Float32Array | number[]; embed?: boolean; indexOnly?: boolean }[]): void;
  get(coll: string, id: number): { id: number; body: string; text: string[] } | undefined;
  getBodies(coll: string, ids: number[]): string[];
  delete(coll: string, id: number): boolean;
  dropCollection(coll: string): void;
  count(coll: string): number;
  ids(coll: string): number[];
  list(coll: string, q: { field: string; eq?: string | number; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean }): number[];
  search(coll: string, q: { text?: string; terms?: string[]; vector?: Float32Array | number[]; embed?: boolean; filters?: Record<string, string | number | (string | number)[] | { gte?: number; lt?: number }>; k: number }): { id: number; score: number; bm25?: number; cos?: number }[];
  loadEmbedder(dir: string): number;
  embed(text: string): Float32Array;
  /** Give memory back after a bulk load (an older addon has none). */
  trim?(): void;
  cacheGet(key: string): string | undefined;
  cacheSet(key: string, value: string, ttlMs?: number): void;
  cacheDel(key: string): boolean;
  cacheScan(prefix: string, limit?: number): { key: string; value: string }[];
  counterAdd(items: { name: string; delta: number; limit?: number; expiresAt?: number }[]): { ok: boolean; values: number[]; refused?: number };
  counterGet(name: string): number;
  chainImportMany(stream: string, rows: KurwaChainRow[]): number;
  chainRead(stream: string, fromSeq?: number, limit?: number): KurwaChainRow[];
  chainLast(stream: string): { seq: number; hash: string };
  /** `keys`: key id → key, to check the signatures of the chain's checkpoints (a module without checkpoints ignores it). */
  chainVerify(stream: string, keys?: Record<string, Buffer>): { ok: boolean; rows: number; brokenAt?: number; reason?: string; from?: number; checkpoints?: number; unchecked?: number };
  /** Chain retention (ADR 0017 §5.1 need 3): close rows `..= upto` with a checkpoint signed by `key` (HMAC-SHA-256), the rows moved to an archive file; a module without it has none. */
  chainCheckpoint?(stream: string, upto: number, o?: { keyId?: string; key?: Buffer; archive?: boolean }): KurwaCheckpoint;
  chainCheckpoints?(stream: string): KurwaCheckpoint[];
  /** The first row a chain still holds (1 until a checkpoint). */
  chainFirst?(stream: string): number;
  /** Step-0 features (schemas, ordered indexes, unique keys, sequences): a store module without them has none of these. */
  schemaSet?(coll: string, def?: { version?: number; unique?: { name: string; fields: string[] }[]; indexes?: { name: string; fields: string[] }[]; keepLast?: { by: string[]; keep: number }; ttlMs?: number; coldBodies?: boolean; fieldIndex?: boolean }): void;
  schema?(coll: string): { version: number; coldBodies?: boolean; fieldIndex?: boolean } | undefined;
  /** The parsed bodies (JSON) of the records an ordered index read finds, in one call (a module without it: listIndex + getBodies). */
  listIndexJson?(coll: string, q: { index: string; prefix?: (string | number)[]; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean }): unknown[];
  listIndex?(coll: string, q: { index: string; prefix?: (string | number)[]; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean }): number[];
  getUnique?(coll: string, name: string, key: (string | number)[]): { id: number; body: string } | undefined;
  seqNext?(name: string, n?: number): number;
  /** Key sets (ADR 0017 step 2): a store module without them has none of these. */
  setPut?(set: string, items: { key: string; at?: number; exp?: number; val?: string }[]): void;
  setGet?(set: string, key: string): { at: number; exp: number; val?: string } | undefined;
  setFirst?(set: string, keys: string[], now: number): { key: string; index: number; at: number; exp: number; val?: string } | undefined;
  setDel?(set: string, keys: string[]): number;
  setDrop?(set: string): void;
  setCount?(set: string): number;
  setScan?(set: string): { hash: string; at: number; exp: number; val?: string }[];
  setMemory?(): number;
  /**
   * Several writes as one (step 0): all or none. `put`/`delete` name a collection, a condition that fails (or a unique
   * key taken) writes nothing and says which. A store module older than step 0 has none.
   */
  txn?(ops: KurwaTxnOp[], conds?: KurwaTxnCond[]): { ok: boolean; failed?: { index: number; kind: string; message: string }; lsn?: number };
  sync(): void;
  stats(): { collections: number; docs: number; vectors: number; cacheEntries: number; counters: number; chains: number; chainRows: number; walBytes: number; chainBytes: number; generation: number; recoveredCut: number };
  close(): void;
}

export type KurwaTxnOp = { put: string; record: { id: number; body: string; fields?: Record<string, string | number | (string | number)[]>; terms?: string[]; text?: string | { weight: number; text: string }[]; vector?: Float32Array | number[]; embed?: boolean } } | { delete: string; id: number }
  /** A chain row with the transaction (the audit row and its chain row as one). */
  | { chain: string; row: { at: number; task?: string; actor: string; kind: string; data: string } };
export type KurwaTxnCond = { coll: string; id: number; version: number } | { coll: string; id: number; exists: true } | { coll: string; id: number; absent: true };

export interface KurwaModule { Store: { open(dir: string, o?: { durability?: 'group' | 'always' | 'never'; groupMs?: number }): KurwaStore } }

/**
 * DOP_STORE=kurwa-knowledge turns this phase-1 adapter on (never live; kept to compare with). DOP_STORE=kurwa names the
 * record mode now (ADR docs/adr/0001-store-record.md), where SQLite is not opened at all.
 */
export const kurwaOn = (env: NodeJS.ProcessEnv = process.env): boolean => env.DOP_STORE === 'kurwa-knowledge';

/** The native module: DOP_KURWA_ADDON (the package directory or its index.js), else the package `@kurwa/core`. */
export function loadKurwa(env: NodeJS.ProcessEnv = process.env): KurwaModule {
  const req = createRequire(import.meta.url);
  const from = env.DOP_KURWA_ADDON || '@kurwa/core';
  try {
    return req(from) as KurwaModule;
  } catch (e) {
    throw new Error(`DOP_STORE=kurwa: the store module "${from}" cannot be loaded (${String((e as Error).message).split('\n')[0]}); set DOP_KURWA_ADDON or unset DOP_STORE`);
  }
}

/** Drafts are answers of the model: kept 90 days unless replaced, then made again when asked. */
export const DRAFT_TTL = 90 * 86_400_000;
const NEVER = Number.MAX_SAFE_INTEGER;

type Row = Record<string, SQLInputValue>;

export class KurwaKnowledgeStore extends KnowledgeStore {
  private readonly facts: string;
  private readonly chunkColl: string;
  private readonly clock: () => number;
  private seen = { facts: '', chunks: '' };
  private readonly vectors: boolean;

  constructor(private readonly sql: DatabaseSync, workspace: string, private readonly kv: KurwaStore, opts: { now?: () => number; vectors?: boolean } = {}) {
    super(sql, workspace, opts);
    this.clock = opts.now ?? Date.now;
    this.vectors = !!opts.vectors;
    this.facts = `facts:${workspace}`;
    this.chunkColl = `chunks:${workspace}`;
    // an index made with or without vectors is not mixed with the other kind
    // v2: chunks are vectors only (their text index is SQLite's); an index of the first layout is made again
    const mode = this.vectors ? 'vectors-2' : 'text-2';
    if (this.kv.cacheGet(this.meta('mode')) !== mode) {
      this.kv.dropCollection(this.facts);
      this.kv.dropCollection(this.chunkColl);
      this.kv.cacheDel(this.meta('facts'));
      this.kv.cacheDel(this.meta('chunks'));
      this.kv.cacheSet(this.meta('mode'), mode);
    }
    this.seen = { facts: this.kv.cacheGet(this.meta('facts')) ?? '', chunks: this.kv.cacheGet(this.meta('chunks')) ?? '' };
    this.moveDrafts();
  }

  private meta(k: string): string { return `meta:${this.workspace}:${k}`; }
  private draftKey(item: string): string { return `drafts:${this.workspace}:${item}`; }
  private q(sql: string, ...p: SQLInputValue[]): Row[] { return this.sql.prepare(sql).all(...p) as Row[]; }

  // ---------------------------------------------------------------- following SQLite
  /** Bring the index up to date with the file: facts changed since the watermark, chunks added or removed. */
  refresh(): void {
    const f = this.q('SELECT COUNT(*) AS n, COALESCE(MAX(updated), 0) AS m FROM knowledge_facts WHERE workspace = ?', this.workspace)[0]!;
    const fs = `${Number(f.n)}:${Number(f.m)}`;
    if (fs !== this.seen.facts) {
      const since = Number(this.seen.facts.split(':')[1] ?? 0);
      // the boundary millisecond is read again: a fact changed in it after the last look is not missed
      const rows = this.q('SELECT id, node, text, status, always, expires FROM knowledge_facts WHERE workspace = ? AND updated >= ?', this.workspace, this.seen.facts ? since : 0);
      for (let i = 0; i < rows.length; i += 500) {
        this.kv.put(this.facts, rows.slice(i, i + 500).map((r) => ({
          id: Number(r.id), body: JSON.stringify({ node: String(r.node), always: !!r.always }), text: String(r.text), embed: this.vectors,
          fields: { node: String(r.node), status: String(r.status), exp: r.expires == null ? NEVER : Number(r.expires) },
        })));
      }
      this.seen.facts = fs;
      this.kv.cacheSet(this.meta('facts'), fs);
    }
    // chunks: only their vectors live here (their text and FTS index stay in SQLite); without a model there is nothing
    // to keep. Chunk ids can be reused (a replaced file's rows go, new rows may take the same ids): the watermark adds
    // the files' newest import time, and a changed watermark compares id and content hash of every chunk
    if (!this.vectors) return;
    const c = this.q(`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m, (SELECT COUNT(*) || '/' || COALESCE(MAX(at), 0) FROM knowledge_files WHERE workspace = ?1) AS f
      FROM knowledge_chunks WHERE workspace = ?1`, this.workspace)[0]!;
    const cs = `${Number(c.n)}:${Number(c.m)}:${String(c.f)}`;
    if (cs !== this.seen.chunks) {
      const want = new Map(this.q('SELECT id, hash FROM knowledge_chunks WHERE workspace = ?', this.workspace).map((r) => [Number(r.id), String(r.hash).slice(0, 16)]));
      const have = this.kv.ids(this.chunkColl);
      const bodies = this.kv.getBodies(this.chunkColl, have);
      have.forEach((id, i) => {
        const h = want.get(id);
        if (h !== undefined && bodies[i] === h) want.delete(id);
        else if (h === undefined) this.kv.delete(this.chunkColl, id);
      });
      const add = [...want.keys()];
      for (let i = 0; i < add.length; i += 200) {
        const part = add.slice(i, i + 200);
        const rows = this.q(`SELECT id, node, heading, text, hash FROM knowledge_chunks WHERE id IN (${part.map(() => '?').join(',')})`, ...part);
        // the body is the chunk's content hash: how a changed chunk under a reused id is told apart
        this.kv.put(this.chunkColl, rows.map((r) => ({
          id: Number(r.id), body: String(r.hash).slice(0, 16), vector: this.kv.embed(`${String(r.heading)}\n${String(r.text)}`), fields: { node: String(r.node) },
        })));
      }
      this.seen.chunks = cs;
      this.kv.cacheSet(this.meta('chunks'), cs);
    }
  }

  override putFile(f: Parameters<KnowledgeStore['putFile']>[0]): void {
    super.putFile(f);
    this.seen.chunks = '';
  }

  override removeFile(service: string, repo: string, path: string): void {
    super.removeFile(service, repo, path);
    this.seen.chunks = '';
  }

  // ---------------------------------------------------------------- search
  override search(q: KnowledgeQuery): KnowledgeHit[] {
    // the same "no words, no search" rule as the text index, so both stores answer the same questions
    if (!ftsQuery(q.text) || !q.nodes.length || q.limit <= 0) return [];
    this.refresh();
    const kinds = q.kinds ?? ['fact', 'chunk'];
    const out: KnowledgeHit[] = [];
    if (kinds.includes('fact')) {
      for (const h of this.kv.search(this.facts, { text: q.text, embed: this.vectors, k: q.limit, filters: { node: q.nodes, status: 'confirmed', exp: { gte: this.clock() + 1 } } })) {
        const d = this.kv.get(this.facts, h.id);
        if (!d) continue;
        const b = JSON.parse(d.body) as { node: string; always: boolean };
        const text = d.text[0] ?? '';
        out.push({ kind: 'fact', id: h.id, node: b.node, text, always: b.always, score: h.score, tokens: tokensOf(text) });
      }
    }
    if (kinds.includes('chunk')) {
      // the text ranking of chunks is SQLite's (FTS5, BM25); with vectors it is fused by rank with the store's similarity
      const fts = super.search({ ...q, kinds: ['chunk'] });
      if (!this.vectors) out.push(...fts);
      else {
        const rrf = new Map<number, number>();
        fts.forEach((hit, i) => rrf.set(hit.id, (rrf.get(hit.id) ?? 0) + 1 / (61 + i)));
        this.kv.search(this.chunkColl, { vector: this.kv.embed(q.text), k: q.limit, filters: { node: q.nodes } }).forEach((h, i) => rrf.set(h.id, (rrf.get(h.id) ?? 0) + 1 / (61 + i)));
        const byId = new Map(fts.map((hit) => [hit.id, hit]));
        for (const [id, score] of [...rrf].sort((a, b) => b[1] - a[1]).slice(0, q.limit)) {
          const hit = byId.get(id);
          if (hit) { out.push({ ...hit, score }); continue; }
          const c = this.getChunk(id, { internal: !!q.internal });
          if (c) out.push({ kind: 'chunk', id: c.id, node: c.node, text: c.text, heading: c.heading, repo: c.repo, path: c.path, score, tokens: c.tokens });
        }
      }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, q.limit);
  }

  /** Confirmed facts close to this text on the same node; with vectors a paraphrase is found too. The score is the cosine when there is one. */
  override similar(node: string, text: string, limit = 3): { fact: Fact; score: number }[] {
    if (!ftsQuery(text) && !this.vectors) return [];
    this.refresh();
    const out: { fact: Fact; score: number }[] = [];
    for (const h of this.kv.search(this.facts, { text, embed: this.vectors, k: limit, filters: { node, status: 'confirmed' } })) {
      const fact = this.getFact(h.id);
      if (fact) out.push({ fact, score: h.cos ?? h.bm25 ?? h.score });
    }
    return out;
  }

  // ---------------------------------------------------------------- the answer cache (drafts)
  private moveDrafts(): void {
    if (this.kv.cacheGet(this.meta('drafts-moved'))) return;
    for (const r of this.q('SELECT item, draft, at FROM knowledge_drafts WHERE workspace = ?', this.workspace)) {
      this.kv.cacheSet(this.draftKey(String(r.item)), JSON.stringify({ draft: JSON.parse(String(r.draft)), at: Number(r.at) }), DRAFT_TTL);
    }
    this.kv.cacheSet(this.meta('drafts-moved'), String(this.clock()));
  }

  override getDraft<T = unknown>(item: string): { draft: T; at: number } | undefined {
    const v = this.kv.cacheGet(this.draftKey(item));
    return v ? (JSON.parse(v) as { draft: T; at: number }) : undefined;
  }
  override drafts<T = unknown>(): Map<string, { draft: T; at: number }> {
    const p = this.draftKey('');
    return new Map(this.kv.cacheScan(p).map((e) => [e.key.slice(p.length), JSON.parse(e.value) as { draft: T; at: number }]));
  }
  override setDraft(item: string, draft: unknown): void {
    this.kv.cacheSet(this.draftKey(item), JSON.stringify({ draft, at: this.clock() }), DRAFT_TTL);
  }
  override dropDraft(item: string): void { this.kv.cacheDel(this.draftKey(item)); }
}

/** Opens the store of a state directory once per process; a second process gets undefined (the plain store is used). */
export function openKurwaFor(dir: string, env: NodeJS.ProcessEnv = process.env): { kv: KurwaStore; vectors: boolean } | undefined {
  const mod = loadKurwa(env);
  let kv: KurwaStore;
  try {
    kv = mod.Store.open(dir, { durability: 'group', groupMs: 20 });
  } catch (e) {
    if (/KURWA_LOCKED/.test((e as Error).message)) {
      process.stderr.write(`dop: ${dir} is held by another dop process; this one uses SQLite only\n`);
      return undefined;
    }
    throw e;
  }
  let vectors = false;
  if (env.DOP_EMBED_MODEL) { kv.loadEmbedder(env.DOP_EMBED_MODEL); vectors = true; }
  return { kv, vectors };
}
