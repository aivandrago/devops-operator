/**
 * The knowledge store of a profile in the record mode (ADR docs/adr/0001-store-record.md §2.3): the same tables as
 * the ones of knowledge.ts, kept in the store (record-db.ts), with the same answers.
 *
 * - Facts, their history, learned items, drafts, distinct pairs, combines, files and repositories are in memory
 *   (small tables); document chunks are read through their ordered indexes.
 * - Text search is the store's text index over the very records of the tables: each fact and chunk record carries the
 *   terms SQLite FTS5's tokenizer makes of it (fts-terms.ts), and a query is scored as FTS5 scores an OR of its terms
 *   (BM25), so the ranking is FTS5's. A chunk's heading weighs 2, its text 1, as there.
 *   With the embedding model loaded, every fact and chunk carries its vector too and a search fuses both.
 * - Records written without terms get them at the first open of a writer (`layout`).
 */
import { sha256 } from './hash.js';
import { CLOSE_WORDS, KnowledgeError, KnowledgeStore, NODE, isInternalKey, type DocLink, factHash, factOf, ftsQuery, learnedOf, tokensOf, type Combine, type DocChunk, type Fact, type FactHistory, type FactScore, type FactSource, type FactStatus, type ItemSnap, type KnowledgeHit, type KnowledgeQuery, type LearnedHistory, type LearnedInput, type LearnedItem, type LearnedStatus, type RepoSync } from './knowledge.js';
import { endedBy, trueOn, type Claim } from './claim.js';
import { ftsQueryTerms, ftsTerms } from './fts-terms.js';
import { cmp, type RecExtra, type RecTable, type RecordDb, type Row, type Tx } from './record-db.js';
import type { RecordProfile } from './record-profile.js';
import { registerRecordKnowledge } from './record-state.js';
import type { KurwaTxnOp } from './kurwa.js';
import { hashId } from './store-rows.js';

/**
 * The links of knowledge-base files (docs/knowledge-repos.md): records of a collection of their own (not a table of
 * the schema: derived data, read again from the repository), keyed (workspace, service, repo, from, ord), with
 * ordered indexes by the file they are in and the file they point to. Written in the transaction of their file.
 */
const LINKS = 'row.x.knowledge_kb_links';
const LINKS_SCHEMA = {
  version: 1, coldBodies: true, fieldIndex: false,
  unique: [{ name: 'key', fields: ['workspace', 'service', 'repo', 'from_path', 'ord'] }],
  indexes: [{ name: 'from', fields: ['workspace', 'service', 'repo', 'from_path', 'ord'] }, { name: 'to', fields: ['workspace', 'service', 'repo', 'to_path'] }],
};
const linkId = (ws: string, service: string, repo: string, from: string, ord: number) => hashId([ws, service, repo, from, ord]);

/** A text given to the store as terms another tokenizer made (the store takes them as they are). */
const TERMS = '\u0001';
/** The layout of the text index of facts and chunks: their records carry FTS5's terms (and vectors when asked). */
const LAYOUT = 'fts5-terms-1';

/** The record (row.m) with the lengths of all chunks: FTS5's length (heading + text terms) and the store's (heading weighs 2). */
const LENGTHS = 5;
const K1 = 1.2, B = 0.75;
interface Lengths { len: number; wlen: number }
const lengthsOf = (heading: string, text: string): Lengths => { const h = ftsTerms(heading).length, t = ftsTerms(text).length; return { len: h + t, wlen: 2 * h + t }; };

type SQLRow = Record<string, string | number | null | Uint8Array>;
const asSql = (r: Row): SQLRow => r as SQLRow;

export class RecordKnowledgeStore extends KnowledgeStore {
  private readonly clock: () => number;
  private readonly rdb: RecordDb;
  private readonly vectors: boolean;
  private readonly facts: RecTable;
  private readonly factHist: RecTable;
  private readonly chunkT: RecTable;
  private readonly filesT: RecTable;
  private readonly reposT: RecTable;
  private readonly learnedT: RecTable;
  private readonly learnedHist: RecTable;
  private readonly draftsT: RecTable;
  /** The drafts as parsed, by item, with the text they were parsed from. */
  private readonly parsed = new Map<string, { raw: string; draft: unknown }>();
  private readonly distinctT: RecTable;
  private readonly combinesT: RecTable;

  constructor(readonly profile: RecordProfile, workspace: string, opts: { now?: () => number } = {}) {
    // the SQL helpers of the base class are never called here: every method is the record's own
    super(workspace);
    this.clock = opts.now ?? Date.now;
    this.rdb = profile.rows;
    this.vectors = profile.vectors;
    const t = (n: string) => this.rdb.t(n);
    this.facts = t('knowledge_facts'); this.factHist = t('knowledge_facts_hist'); this.chunkT = t('knowledge_chunks');
    this.filesT = t('knowledge_files'); this.reposT = t('knowledge_repos'); this.learnedT = t('knowledge_learned');
    this.learnedHist = t('knowledge_learned_hist'); this.draftsT = t('knowledge_drafts'); this.distinctT = t('knowledge_distinct');
    this.combinesT = t('knowledge_combines');
    if (!this.rdb.readOnly) { this.layout(); try { profile.kv.schemaSet?.(LINKS, LINKS_SCHEMA); } catch { /* an older module: the links are scanned */ } }
  }

  // ---------------------------------------------------------------- links of knowledge-base files
  private linkRows(prefix: (string | number)[], index: 'from' | 'to' = 'from'): { id: number; l: DocLink }[] {
    const kv = this.profile.kv;
    const dec = (o: Record<string, unknown>): DocLink => ({ service: String(o.service), repo: String(o.repo), from: String(o.from_path), ord: Number(o.ord), target: String(o.target), kind: o.kind === 'md' ? 'md' : 'wiki', to: String(o.to_path) });
    const withId = (l: DocLink) => ({ id: linkId(this.workspace, l.service, l.repo, l.from, l.ord), l });
    if (kv.schema?.(LINKS) && kv.listIndexJson) return kv.listIndexJson(LINKS, { index, prefix, limit: 1_000_000 }).map((o) => withId(dec(o as Record<string, unknown>)));
    if (kv.schema?.(LINKS) && kv.listIndex) {
      const ids = kv.listIndex(LINKS, { index, prefix, limit: 1_000_000 });
      const out: { id: number; l: DocLink }[] = [];
      for (let i = 0; i < ids.length; i += 1000) for (const b of kv.getBodies(LINKS, ids.slice(i, i + 1000))) out.push(withId(dec(JSON.parse(b) as Record<string, unknown>)));
      return out;
    }
    // a module without ordered indexes: the whole collection, filtered (a knowledge base has a few thousand links)
    const ids = kv.ids(LINKS);
    const out: { id: number; l: DocLink }[] = [];
    const keys = index === 'from' ? ['workspace', 'service', 'repo', 'from_path', 'ord'] : ['workspace', 'service', 'repo', 'to_path'];
    for (let i = 0; i < ids.length; i += 1000) {
      for (const b of kv.getBodies(LINKS, ids.slice(i, i + 1000))) {
        const o = JSON.parse(b) as Record<string, unknown>;
        if (prefix.every((v, j) => o[keys[j]!] === v)) out.push(withId(dec(o)));
      }
    }
    return out.sort((a, b) => cmp(a.l.from, b.l.from) || a.l.ord - b.l.ord);
  }
  private linkOp(l: Omit<DocLink, 'ord'> & { ord: number }): KurwaTxnOp {
    const fields = { workspace: this.workspace, service: l.service, repo: l.repo, from_path: l.from, ord: l.ord, to_path: l.to };
    return { put: LINKS, record: { id: linkId(this.workspace, l.service, l.repo, l.from, l.ord), body: JSON.stringify({ ...fields, target: l.target, kind: l.kind }), fields } };
  }
  /** Stage the deletes of a file's links in a transaction (its links are put again, or not, by the caller). */
  private dropLinks(w: Tx, service: string, repo: string, path: string): void {
    for (const { id } of this.linkRows([this.workspace, service, repo, path])) w.extra.push({ delete: LINKS, id } as KurwaTxnOp);
  }

  override links(o: { service: string; repo: string; from?: string; to?: string }): DocLink[] {
    const rows = o.to !== undefined && o.from === undefined ? this.linkRows([this.workspace, o.service, o.repo, o.to], 'to') : this.linkRows([this.workspace, o.service, o.repo, ...(o.from !== undefined ? [o.from] : [])]);
    return rows.map((r) => r.l).filter((l) => o.to === undefined || l.to === o.to).sort((a, b) => cmp(a.from, b.from) || a.ord - b.ord);
  }

  override relink(service: string, repo: string, changes: { from: string; ord: number; to: string }[]): void {
    if (!changes.length) return;
    const have = new Map(this.linkRows([this.workspace, service, repo]).map((r) => [`${r.l.from}\n${r.l.ord}`, r.l]));
    this.rdb.tx((w) => {
      for (const c of changes) { const l = have.get(`${c.from}\n${c.ord}`); if (l) w.extra.push(this.linkOp({ ...l, to: c.to })); }
    });
  }

  // ---------------------------------------------------------------- the text index
  private factExtra(text: string): RecExtra {
    return { terms: ftsTerms(text), ...(this.vectors ? { vector: Array.from(this.profile.kv.embed(text)) } : {}) };
  }
  private chunkExtra(heading: string, text: string): RecExtra {
    return {
      text: [{ weight: 2, text: TERMS + ftsTerms(heading).join(' ') }, { weight: 1, text: TERMS + ftsTerms(text).join(' ') }],
      ...(this.vectors ? { vector: Array.from(this.profile.kv.embed(`${heading}\n${text}`)) } : {}),
    };
  }
  /** Records without terms (written by another build, or indexed without the model): put again with them, once per layout. */
  private layout(): void {
    const kv = this.profile.kv;
    const want = `${LAYOUT}${this.vectors ? '+vectors' : ''}`;
    const m = kv.get(this.rdb.meta, 4);
    if (m && (JSON.parse(m.body) as { layout?: string }).layout === want) return;
    const redo = (t: RecTable, ex: (r: Row) => RecExtra) => {
      const ids = kv.ids(t.coll).sort((a, b) => a - b);
      for (let i = 0; i < ids.length; i += 200) {
        const part = ids.slice(i, i + 200);
        const ops: KurwaTxnOp[] = kv.getBodies(t.coll, part).map((b, j) => {
          const n = t.normalize(t.decode(b), { fill: false });
          return { put: t.coll, record: { id: part[j]!, body: n.body, ...(Object.keys(n.fields).length ? { fields: n.fields } : {}), ...ex(n.row) } };
        });
        const r = kv.txn!(ops, part.map((id) => ({ coll: t.coll, id, exists: true })));
        if (!r.ok) throw new KnowledgeError(409, `the text index of ${t.name}: a record changed meanwhile`);
      }
    };
    const tot: Lengths = { len: 0, wlen: 0 };
    redo(this.facts, (r) => this.factExtra(String(r.text)));
    redo(this.chunkT, (r) => { const l = lengthsOf(String(r.heading), String(r.text)); tot.len += l.len; tot.wlen += l.wlen; return this.chunkExtra(String(r.heading), String(r.text)); });
    const r = kv.txn!([{ put: this.rdb.meta, record: { id: LENGTHS, body: JSON.stringify(tot) } }, { put: this.rdb.meta, record: { id: 4, body: JSON.stringify({ layout: want, at: Date.now() }) } }], []);
    if (!r.ok) throw new KnowledgeError(502, 'the layout mark of the text index was not written');
  }

  /** The lengths of all chunks, kept in the transaction that adds or drops chunks (one record put, the last value). */
  private readonly pendingLen = new WeakMap<Tx, { op: { put: string; record: { id: number; body: string } }; tot: Lengths }>();
  private lengths(): Lengths {
    const m = this.profile.kv.get(this.rdb.meta, LENGTHS);
    return m ? JSON.parse(m.body) as Lengths : { len: 0, wlen: 0 };
  }
  private addLen(w: Tx, heading: string, text: string, sign: 1 | -1): void {
    let p = this.pendingLen.get(w);
    if (!p) {
      p = { op: { put: this.rdb.meta, record: { id: LENGTHS, body: '' } }, tot: this.lengths() };
      w.ops.push(p.op as KurwaTxnOp);
      this.pendingLen.set(w, p);
    }
    const l = lengthsOf(heading, text);
    p.tot = { len: Math.max(0, p.tot.len + sign * l.len), wlen: Math.max(0, p.tot.wlen + sign * l.wlen) };
    p.op.record.body = JSON.stringify(p.tot);
  }

  // ---------------------------------------------------------------- facts
  private rFact(id: number): Row | undefined {
    const r = this.facts.getId(id);
    return r && r.workspace === this.workspace ? r : undefined;
  }
  private rHist(w: Tx, fact: number, by: string, action: string, f: { text: string; node: string; status: FactStatus }): void {
    w.insert(this.factHist, { fact, at: this.clock(), by, action, text: f.text, node: f.node, status: f.status });
  }
  private wsFacts(): Row[] { return this.facts.where((r) => r.workspace === this.workspace); }

  override duplicateOf(node: string, text: string): Fact | undefined {
    const h = factHash(text);
    const r = this.wsFacts().find((x) => x.node === node && x.hash === h && x.status !== 'retired');
    return r ? factOf(asSql(r)) : undefined;
  }

  override addFact(i: Parameters<KnowledgeStore['addFact']>[0]): Fact {
    const text = i.text.trim();
    if (!text) throw new KnowledgeError(400, 'a fact needs text');
    if (text.length > 2000) throw new KnowledgeError(400, 'a fact is short: at most 2000 characters');
    if (!NODE.test(i.node)) throw new KnowledgeError(400, `"${i.node}" is not a node of the knowledge tree`);
    const dup = this.duplicateOf(i.node, text);
    if (dup) throw new KnowledgeError(409, `the same fact is there already: #${dup.id} (${dup.status})`);
    return this.rdb.tx((w) => {
      const now = this.clock();
      const r = w.insert(this.facts, {
        workspace: this.workspace, node: i.node, text, hash: factHash(text), status: i.status, always: i.always ? 1 : 0, source: JSON.stringify(i.source), expires: i.expires ?? null,
        created: now, updated: now, by: i.source.by, decided_by: i.status === 'confirmed' ? i.source.by : null, replaces: i.replaces ?? null,
      }, this.factExtra(text));
      const id = Number(r.id);
      this.rHist(w, id, i.source.by, i.status === 'confirmed' ? 'added' : 'proposed', { text, node: i.node, status: i.status });
      if (i.status === 'confirmed' && i.replaces) this.rRetireReplaced(w, i.replaces, id, i.source.by, i.source.claim);
      return this.getFact(id)!;
    });
  }

  private rSetFact(w: Tx, id: number, set: Record<string, unknown>): void {
    const r = this.rFact(id);
    if (!r) return;
    const text = set.text !== undefined ? String(set.text) : String(r.text);
    w.update(this.facts, r, set, this.factExtra(text));
  }

  private rRetireReplaced(w: Tx, old: number, by: number, who: string, next?: Claim): void {
    const o = this.getFact(old);
    if (!o || o.status === 'retired') return;
    const claim = endedBy(o, next, this.clock());
    this.rSetFact(w, old, { status: 'retired', ...(claim ? { source: JSON.stringify({ ...o.source, claim }) } : {}), updated: this.clock() });
    this.rHist(w, old, who, `replaced by #${by}`, { ...o, status: 'retired' });
  }

  override getFact(id: number): Fact | undefined {
    const r = this.rFact(id);
    return r ? factOf(asSql(r)) : undefined;
  }

  override listFacts(o: { nodes?: string[]; status?: FactStatus[]; limit?: number } = {}): Fact[] {
    if (o.nodes && !o.nodes.length) return [];
    return this.wsFacts().filter((r) => (!o.nodes || o.nodes.includes(String(r.node))) && (!o.status || o.status.includes(r.status as FactStatus)))
      .sort((a, b) => Number(b.id) - Number(a.id)).slice(0, o.limit ?? 1000).map((r) => factOf(asSql(r)));
  }

  override updateFact(id: number, patch: { text?: string; node?: string; always?: boolean; expires?: number | null }, by: string): Fact {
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
    return this.rdb.tx((w) => {
      const expires = patch.expires === null ? null : patch.expires ?? f.expires ?? null;
      this.rSetFact(w, id, { text, hash: factHash(text), node, always: (patch.always ?? f.always) ? 1 : 0, expires, updated: this.clock() });
      this.rHist(w, id, by, 'edited', { text, node, status: f.status });
      return this.getFact(id)!;
    });
  }

  override decideFact(id: number, to: 'confirmed' | 'retired', by: string): Fact {
    const f = this.getFact(id);
    if (!f) throw new KnowledgeError(404, `no fact #${id}`);
    if (to === 'confirmed' && f.status !== 'proposed') throw new KnowledgeError(409, `fact #${id} is ${f.status}: only a proposed one is confirmed`);
    if (to === 'retired' && f.status === 'retired') throw new KnowledgeError(409, `fact #${id} is retired already`);
    return this.rdb.tx((w) => {
      this.rSetFact(w, id, { status: to, decided_by: by, updated: this.clock() });
      this.rHist(w, id, by, to === 'confirmed' ? 'confirmed' : f.status === 'proposed' ? 'rejected' : 'retired', { ...f, status: to });
      if (to === 'confirmed' && f.replaces) this.rRetireReplaced(w, f.replaces, id, by, f.source.claim);
      return this.getFact(id)!;
    });
  }

  override setClaim(id: number, change: (c: Claim) => Claim, by: string, action?: string): Fact {
    return this.rdb.tx((w) => {
      const f = this.getFact(id);
      if (!f) throw new KnowledgeError(404, `no fact #${id}`);
      this.rSetFact(w, id, { source: JSON.stringify({ ...f.source, claim: change(f.source.claim ?? {}) }) });
      if (action) this.rHist(w, id, by, action, f);
      return this.getFact(id)!;
    });
  }

  override setScore(id: number, score: FactScore | undefined): Fact {
    return this.rdb.tx((w) => {
      const f = this.getFact(id);
      if (!f) throw new KnowledgeError(404, `no fact #${id}`);
      const { score: _s, ...rest } = f.source;
      this.rSetFact(w, id, { source: JSON.stringify(score ? { ...rest, score } : rest) });
      return this.getFact(id)!;
    });
  }

  override history(id: number): FactHistory[] {
    if (!this.getFact(id)) return [];
    return this.factHist.where((r) => Number(r.fact) === id).sort((a, b) => Number(a.id) - Number(b.id))
      .map((r) => ({ at: Number(r.at), by: String(r.by), action: String(r.action), text: String(r.text), node: String(r.node), status: r.status as FactStatus }));
  }

  /** Facts the store's text index finds (and its vectors, with the model), filtered, best first. */
  private factSearch(text: string, k: number, filters: Record<string, string | string[]>, o: { vectorOnly?: boolean } = {}): { id: number; score: number; bm25?: number; cos?: number }[] {
    const terms = ftsQueryTerms(text);
    if (!terms.length && !(this.vectors && o.vectorOnly)) return [];
    return this.profile.kv.search(this.facts.coll, {
      ...(terms.length ? { terms } : {}), ...(this.vectors ? { vector: this.profile.kv.embed(text) } : {}), k, filters: { workspace: this.workspace, ...filters },
    });
  }

  /**
   * similar() asked again with the facts unchanged answers from memory: the review list asks it for every proposed
   * fact on each load, one store call each (one round trip each on the cluster).
   */
  private simMemo = new Map<string, { at: string; out: { fact: Fact; score: number }[] }>();
  override similar(node: string, text: string, limit = 3): { fact: Fact; score: number }[] {
    const at = `${this.rdb.epoch}:${this.facts.gen}`;
    const key = `${limit}\u0000${node}\u0000${text}`;
    const got = this.simMemo.get(key);
    if (got && got.at === at) return got.out.map((x) => ({ fact: { ...x.fact }, score: x.score }));
    const out = this.similarRead(node, text, limit);
    if (this.simMemo.size > 5000) this.simMemo.clear();
    this.simMemo.set(key, { at, out });
    return out.map((x) => ({ fact: { ...x.fact }, score: x.score }));
  }
  private similarRead(node: string, text: string, limit: number): { fact: Fact; score: number }[] {
    // as SQLite: no words, no search; with vectors a paraphrase is found too (the score is the cosine then)
    if (!ftsQuery(text) && !this.vectors) return [];
    const out: { fact: Fact; score: number }[] = [];
    for (const h of this.factSearch(text, limit, { node, status: 'confirmed' }, { vectorOnly: true })) {
      const fact = this.getFact(h.id);
      if (fact) out.push({ fact, score: this.vectors ? h.cos ?? h.bm25 ?? h.score : h.bm25 ?? h.score });
    }
    return out;
  }

  override closeFacts(nodes: string[], text: string, limit = 3): { fact: Fact; score: number }[] {
    // every word, as the index has them: a search leaves the common ones out, and the same text would not score 1
    const terms = ftsTerms(text);
    if (!terms.length || !nodes.length) return [];
    const now = this.clock();
    const out: { fact: Fact; score: number }[] = [];
    // some more than asked: an expired one is no answer
    for (const h of this.profile.kv.alike?.(this.facts.coll, { terms, k: limit + 10, min: CLOSE_WORDS, filters: { workspace: this.workspace, node: nodes, status: 'confirmed' } }) ?? []) {
      const fact = this.getFact(h.id);
      if (fact && (!fact.expires || fact.expires > now)) out.push({ fact, score: h.score });
    }
    return out.slice(0, limit);
  }

  override markRead(kind: 'fact' | 'chunk', ids: number[]): void {
    if (!ids.length) return;
    const now = this.clock();
    this.rdb.tx((w) => {
      for (const id of ids) {
        if (kind === 'fact') {
          const r = this.rFact(id);
          if (r) w.update(this.facts, r, { reads: Number(r.reads) + 1, last_read: now }, this.factExtra(String(r.text)));
        } else {
          const r = this.chunkT.getId(id);
          if (r && r.workspace === this.workspace) w.update(this.chunkT, r, { reads: Number(r.reads) + 1 }, this.chunkExtra(String(r.heading), String(r.text)));
        }
      }
    });
  }

  override alwaysOn(nodes: string[]): Fact[] {
    if (!nodes.length) return [];
    const now = this.clock();
    return this.wsFacts().filter((r) => r.status === 'confirmed' && Number(r.always) === 1 && (r.expires === null || Number(r.expires) > now) && nodes.includes(String(r.node)))
      .sort((a, b) => Number(a.id) - Number(b.id)).map((r) => factOf(asSql(r)));
  }

  // ---------------------------------------------------------------- documents
  private rChunk(r: Row): DocChunk {
    return { id: Number(r.id), node: String(r.node), service: String(r.service), repo: String(r.repo), path: String(r.path), commit: String(r.commit_sha),
      heading: String(r.heading), text: String(r.text), hash: String(r.hash), tokens: Number(r.tokens), ord: Number(r.ord), reads: Number(r.reads) };
  }
  private wsFiles(): Row[] { return this.filesT.where((r) => r.workspace === this.workspace); }

  override files(service: string, repo: string): Map<string, { sha: string; chunks: number; bytes: number }> {
    return new Map(this.wsFiles().filter((r) => r.service === service && r.repo === repo).map((r) => [String(r.path), { sha: String(r.sha), chunks: Number(r.chunks), bytes: Number(r.bytes) }]));
  }

  override putFile(f: Parameters<KnowledgeStore['putFile']>[0]): void {
    this.rdb.tx((w) => {
      this.rDropFile(w, f.service, f.repo, f.path);
      // the file's links swap with its chunks: the deletes above, then the puts (a put after a delete of one id wins)
      (f.links ?? []).forEach((l, ord) => w.extra.push(this.linkOp({ service: f.service, repo: f.repo, from: f.path, ord, target: l.target, kind: l.kind, to: l.to })));
      f.chunks.forEach((c, ord) => {
        w.insert(this.chunkT, { workspace: this.workspace, node: c.node ?? `service:${f.service}`, service: f.service, repo: f.repo, path: f.path, commit_sha: f.commit, heading: c.heading, text: c.text,
          hash: sha256(c.text), tokens: tokensOf(c.text), ord }, this.chunkExtra(c.heading, c.text));
        this.addLen(w, c.heading, c.text, 1);
      });
      w.insert(this.filesT, { workspace: this.workspace, service: f.service, repo: f.repo, path: f.path, sha: f.sha, commit_sha: f.commit, bytes: f.bytes, chunks: f.chunks.length, at: this.clock() });
    });
  }

  override touchFiles(service: string, repo: string, commit: string): void {
    this.rdb.tx((w) => {
      for (const r of this.wsFiles().filter((x) => x.service === service && x.repo === repo)) w.update(this.filesT, r, { commit_sha: commit });
      for (const r of this.chunkT.range('file', { prefix: [this.workspace, service, repo] })) {
        if (r.commit_sha !== commit) w.update(this.chunkT, r, { commit_sha: commit }, this.chunkExtra(String(r.heading), String(r.text)));
      }
    });
  }

  override removeFile(service: string, repo: string, path: string): void { this.rdb.tx((w) => this.rDropFile(w, service, repo, path)); }

  private rDropFile(w: Tx, service: string, repo: string, path: string): void {
    if (service.startsWith('.kb:')) this.dropLinks(w, service, repo, path);
    // chunks staged in this transaction (a file put twice in one) are found too
    const ids = new Set(this.chunkT.rangeIds('file', { prefix: [this.workspace, service, repo, path] }));
    for (const [id, r] of w.staged.get(this.chunkT) ?? []) if (r && r.workspace === this.workspace && r.service === service && r.repo === repo && r.path === path) ids.add(id);
    for (const id of ids) {
      const r = this.chunkT.getId(id);
      if (r) this.addLen(w, String(r.heading), String(r.text), -1);
      w.delete(this.chunkT, id);
    }
    const f = this.filesT.get(this.workspace, service, repo, path);
    if (f) w.delete(this.filesT, f);
  }

  override dropRepo(service: string, repo: string): void {
    this.rdb.tx((w) => {
      for (const r of this.wsFiles().filter((x) => x.service === service && x.repo === repo)) this.rDropFile(w, service, repo, String(r.path));
      const r = this.reposT.get(this.workspace, service, repo);
      if (r) w.delete(this.reposT, r);
    });
  }

  override setRepo(s: RepoSync): void {
    const row = { workspace: this.workspace, service: s.service, repo: s.repo, commit_sha: s.commit ?? null, at: s.at, ok: s.ok ? 1 : 0, files: s.files, chunks: s.chunks,
      skipped: JSON.stringify(s.skipped.slice(0, 100)), errors: JSON.stringify(s.errors.slice(0, 20)) };
    this.rdb.tx((w) => {
      const have = this.reposT.get(this.workspace, s.service, s.repo);
      if (have) w.update(this.reposT, have, row); else w.insert(this.reposT, row);
    });
  }

  override repos(service?: string): RepoSync[] {
    return this.reposT.where((r) => r.workspace === this.workspace && (!service || r.service === service)).sort((a, b) => cmp(a.service!, b.service!) || cmp(a.repo!, b.repo!))
      .map((r) => ({ service: String(r.service), repo: String(r.repo), ...(r.commit_sha != null ? { commit: String(r.commit_sha) } : {}), at: Number(r.at), ok: !!r.ok,
        files: Number(r.files), chunks: Number(r.chunks), skipped: JSON.parse(String(r.skipped)) as RepoSync['skipped'], errors: JSON.parse(String(r.errors)) as string[] }));
  }

  override chunks(o: { service?: string; repo?: string; path?: string; limit?: number; offset?: number; internal?: boolean } = {}): DocChunk[] {
    const limit = o.limit ?? 200, offset = o.offset ?? 0;
    if (!o.internal && o.service && isInternalKey(o.service)) return [];
    // ORDER BY repo, path, ord: the index `list` (workspace, repo, path, ord); a service given is filtered
    const prefix: (string | number)[] = [this.workspace];
    if (o.repo) { prefix.push(o.repo); if (o.path) prefix.push(o.path); }
    let ids = this.chunkT.rangeIds('list', { prefix });
    let rows: Row[];
    const shown = (r: Row) => o.internal || !isInternalKey(String(r.service));
    if (!o.service && (o.repo || !o.path) && (o.internal || !this.anyInternal())) {
      ids = ids.slice(offset, offset + limit);
      rows = this.bodies(ids);
    } else {
      rows = this.bodies(ids).filter((r) => (!o.service || r.service === o.service) && (!o.path || r.path === o.path) && shown(r)).slice(offset, offset + limit);
    }
    return rows.map((r) => this.rChunk(r));
  }
  private bodies(ids: number[]): Row[] {
    const out: Row[] = [];
    for (let i = 0; i < ids.length; i += 1000) for (const b of this.profile.kv.getBodies(this.chunkT.coll, ids.slice(i, i + 1000))) out.push(this.chunkT.decode(b));
    return out;
  }

  override getChunk(id: number, o: { internal?: boolean } = {}): DocChunk | undefined {
    const r = this.chunkT.getId(id);
    return r && r.workspace === this.workspace && (o.internal || !isInternalKey(String(r.service))) ? this.rChunk(r) : undefined;
  }
  /** Does this workspace keep any internal file (then a plain page of chunks is filtered)? */
  private anyInternal(): boolean { return this.wsFiles().some((r) => isInternalKey(String(r.service))); }

  override counts(): Record<string, { confirmed: number; proposed: number; chunks: number }> {
    const out: Record<string, { confirmed: number; proposed: number; chunks: number }> = {};
    const at = (n: string) => (out[n] ??= { confirmed: 0, proposed: 0, chunks: 0 });
    // SQLite's GROUP BY order: by node, then status
    for (const r of this.wsFacts().filter((x) => x.status !== 'retired').sort((a, b) => cmp(a.node!, b.node!) || cmp(a.status!, b.status!))) at(String(r.node))[r.status === 'confirmed' ? 'confirmed' : 'proposed'] += 1;
    // a chunk's node is its service's (putFile): count each service's chunks by the node index, without their bodies
    const nodes = [...new Set(this.wsFiles().map((r) => `service:${String(r.service)}`))].sort();
    for (const n of nodes) { const c = this.chunkT.rangeIds('node', { prefix: [this.workspace, n] }).length; if (c) at(n).chunks += c; }
    // a team repository's memory and skills (SPEC §5.20.4) sit on nodes of their own: few, counted by their files
    const counted = new Set(nodes);
    const teams = [...new Set(this.wsFiles().filter((r) => String(r.service).startsWith('.dop:') || String(r.service).startsWith('.kb:')).map((r) => `${String(r.service)}\n${String(r.repo)}`))];
    const extra = new Map<string, number>();
    for (const k of teams) {
      const [service, repo] = k.split('\n') as [string, string];
      for (const r of this.chunkT.range('file', { prefix: [this.workspace, service, repo] })) { const n = String(r.node); if (!counted.has(n)) extra.set(n, (extra.get(n) ?? 0) + 1); }
    }
    for (const n of [...extra.keys()].sort()) at(n).chunks += extra.get(n)!;
    return out;
  }

  // ---------------------------------------------------------------- learned graph
  private rLearned(id: number): Row | undefined {
    const r = this.learnedT.getId(id);
    return r && r.workspace === this.workspace ? r : undefined;
  }
  private rLhist(w: Tx, item: number, by: string, action: string, version: number, data: Record<string, unknown>): void {
    w.insert(this.learnedHist, { item, at: this.clock(), by, action, version, data: JSON.stringify(data) });
  }

  override getLearned(id: number): LearnedItem | undefined {
    const r = this.rLearned(id);
    return r ? learnedOf(asSql(r)) : undefined;
  }
  override learnedByKey(key: string): LearnedItem | undefined {
    const r = this.learnedT.all().find((x) => x.workspace === this.workspace && x.key === key);
    return r ? learnedOf(asSql(r)) : undefined;
  }
  override listLearned(o: { status?: LearnedStatus[]; kind?: 'node' | 'edge'; since?: number; limit?: number } = {}): LearnedItem[] {
    if (o.status && !o.status.length) return [];
    return this.learnedT.where((r) => r.workspace === this.workspace && (!o.status || o.status.includes(r.status as LearnedStatus)) && (!o.kind || r.kind === o.kind) && (o.since === undefined || Number(r.updated) >= o.since))
      .sort((a, b) => Number(b.id) - Number(a.id)).slice(0, o.limit ?? 2000).map((r) => learnedOf(asSql(r)));
  }

  private rSetLearned(w: Tx, id: number, set: Record<string, unknown>): void {
    const r = this.learnedT.getId(id);
    if (!r) return;
    if (set.key !== undefined && set.key !== r.key) {
      const other = this.learnedT.all().find((x) => x.workspace === r.workspace && x.key === set.key && Number(x.id) !== id);
      if (other) throw new Error('UNIQUE constraint failed: knowledge_learned.workspace, knowledge_learned.key');
    }
    w.update(this.learnedT, r, set);
  }

  override upsertLearned(i: LearnedInput): { item: LearnedItem; created: boolean } {
    if (!NODE.test(i.node) || (i.kind === 'edge' && (!i.target || !NODE.test(i.target)))) throw new KnowledgeError(400, `"${i.node}${i.target ? ` → ${i.target}` : ''}" is not a node of the knowledge tree`);
    const key = KnowledgeStore.learnedKey(i);
    const have = this.learnedByKey(key);
    const now = this.clock();
    const conf = Math.max(0, Math.min(1, i.confidence));
    return this.rdb.tx((w) => {
      if (have) {
        const sources = have.sources.some((s) => s.kind === i.source.kind && s.ref === i.source.ref) ? have.sources : [...have.sources, i.source].slice(0, 10);
        const evidence = [...new Set([...have.evidence, ...(i.evidence ?? [])])].slice(0, 12);
        const repos = [...(have.repos ?? []), ...(i.repos ?? []).filter((r) => !(have.repos ?? []).some((x) => x.host === r.host && x.repo === r.repo))].slice(0, 20);
        this.rSetLearned(w, have.id, { confidence: Math.max(have.confidence, conf), sources: JSON.stringify(sources), attrs: JSON.stringify({ ...(repos.length ? { repos } : {}), evidence }), updated: now });
        if (sources !== have.sources) this.rLhist(w, have.id, i.by, 'seen again', have.version, { source: i.source, confidence: conf });
        return { item: this.getLearned(have.id)!, created: false };
      }
      const r = w.insert(this.learnedT, {
        workspace: this.workspace, kind: i.kind, key, type: i.type, name: i.name.slice(0, 120), title: i.title.slice(0, 200), node: i.node, target: i.target ?? null, rel: i.rel ?? null, parent: i.parent ?? null,
        attrs: JSON.stringify({ ...(i.repos?.length ? { repos: i.repos.slice(0, 20) } : {}), evidence: (i.evidence ?? []).slice(0, 12) }), status: i.status, confidence: conf, why: i.why ?? null,
        sources: JSON.stringify([i.source]), version: 1, created: now, updated: now, by: i.by, decided_by: i.status === 'accepted' ? i.by : null,
      });
      const id = Number(r.id);
      this.rLhist(w, id, i.by, i.status === 'accepted' ? 'learned, accepted' : 'learned, to review', 1, { status: i.status, confidence: conf, ...(i.why ? { why: i.why } : {}), source: i.source });
      return { item: this.getLearned(id)!, created: true };
    });
  }

  override decideLearned(id: number, by: string, a: { to?: LearnedStatus; title?: string; parent?: string | null }): LearnedItem {
    const it = this.getLearned(id);
    if (!it) throw new KnowledgeError(404, `no learned item L${id}`);
    const title = a.title?.trim();
    if (a.title !== undefined && (!title || title.length > 200)) throw new KnowledgeError(400, 'a title has 1 to 200 characters');
    if (a.parent && !NODE.test(a.parent)) throw new KnowledgeError(400, `"${a.parent}" is not a node of the knowledge tree`);
    const status = a.to ?? it.status;
    if (status === it.status && title === undefined && a.parent === undefined) throw new KnowledgeError(409, `L${id} is ${it.status} already`);
    return this.rdb.tx((w) => {
      const version = it.version + 1;
      this.rSetLearned(w, id, { status, title: title ?? it.title, parent: a.parent === undefined ? it.parent ?? null : a.parent, version, updated: this.clock(), decided_by: by, why: status === 'review' ? it.why ?? null : null });
      this.rLhist(w, id, by, status !== it.status ? (status === 'accepted' ? 'accepted' : status === 'rejected' ? 'rejected' : 'back to review') : 'edited', version,
        { status, ...(title !== undefined ? { title, was: it.title } : {}), ...(a.parent !== undefined ? { parent: a.parent } : {}) });
      return this.getLearned(id)!;
    });
  }

  override learnedHistory(id: number): LearnedHistory[] {
    return this.learnedHist.where((r) => Number(r.item) === id).sort((a, b) => Number(a.id) - Number(b.id))
      .map((r) => ({ at: Number(r.at), by: String(r.by), action: String(r.action), version: Number(r.version), data: JSON.parse(String(r.data)) as Record<string, unknown> }));
  }

  // ---------------------------------------------------------------- review help
  override getDraft<T = unknown>(item: string): { draft: T; at: number } | undefined {
    const r = this.draftsT.get(this.workspace, item);
    return r ? { draft: JSON.parse(String(r.draft)) as T, at: Number(r.at) } : undefined;
  }
  override drafts<T = unknown>(): Map<string, { draft: T; at: number }> {
    // each draft parsed once while its text stays the same (the review, the quick questions, Accept all and the Inbox
    // read all ~800 of them several times per request): the parsed drafts are shared, callers must not change them
    const out = new Map<string, { draft: T; at: number }>();
    const seen = new Set<string>();
    for (const r of this.draftsT.where((x) => x.workspace === this.workspace)) {
      const item = String(r.item), raw = String(r.draft);
      let p = this.parsed.get(item);
      if (!p || p.raw !== raw) { p = { raw, draft: sealed(JSON.parse(raw)) }; this.parsed.set(item, p); }
      seen.add(item);
      out.set(item, { draft: p.draft as T, at: Number(r.at) });
    }
    if (this.parsed.size > seen.size) for (const k of this.parsed.keys()) if (!seen.has(k)) this.parsed.delete(k);
    return out;
  }
  override setDraft(item: string, draft: unknown): void {
    this.rdb.tx((w) => {
      const have = this.draftsT.get(this.workspace, item);
      const set = { draft: JSON.stringify(draft), at: this.clock() };
      if (have) w.update(this.draftsT, have, set); else w.insert(this.draftsT, { workspace: this.workspace, item, ...set });
    });
  }
  override dropDraft(item: string): void {
    const r = this.draftsT.get(this.workspace, item);
    if (r) this.rdb.tx((w) => { w.delete(this.draftsT, r); });
  }

  private static rPair(a: string, b: string): [string, string] { return a < b ? [a, b] : [b, a]; }
  override markDistinct(a: string, b: string, by: string): void {
    const [x, y] = RecordKnowledgeStore.rPair(a, b);
    if (this.distinctT.get(this.workspace, x, y)) return;
    this.rdb.tx((w) => { w.insert(this.distinctT, { workspace: this.workspace, a: x, b: y, at: this.clock(), by }); });
  }
  override unmarkDistinct(a: string, b: string): void {
    const [x, y] = RecordKnowledgeStore.rPair(a, b);
    const r = this.distinctT.get(this.workspace, x, y);
    if (r) this.rdb.tx((w) => { w.delete(this.distinctT, r); });
  }
  override distinctPairs(): Set<string> {
    return new Set(this.distinctT.where((r) => r.workspace === this.workspace).map((r) => `${String(r.a)}|${String(r.b)}`));
  }

  private rSnap(ref: string): ItemSnap {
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
  private rSame(a: ItemSnap, b: ItemSnap): boolean {
    return a.status === b.status && a.text === b.text && (a.node === undefined || a.node === b.node) && (a.target === undefined || a.target === b.target) && (a.sources?.length ?? 0) === (b.sources?.length ?? 0);
  }
  private rPutFact(w: Tx, id: number, s: ItemSnap): void {
    this.rSetFact(w, id, { text: s.text!, hash: factHash(s.text!), node: s.node!, status: s.status, source: JSON.stringify(s.source), decided_by: s.decidedBy ?? null, updated: this.clock() });
  }
  private rPutLearned(w: Tx, id: number, s: ItemSnap, version: number): void {
    const l = this.getLearned(id)!;
    this.rSetLearned(w, id, { status: s.status, sources: JSON.stringify(s.sources), attrs: JSON.stringify({ ...(l.repos?.length ? { repos: l.repos } : {}), evidence: s.evidence ?? [] }), confidence: s.confidence!, version, updated: this.clock() });
    if (l.kind === 'edge' && s.node && (s.node !== l.node || (s.target ?? l.target) !== l.target)) {
      const target = s.target ?? l.target;
      const key = KnowledgeStore.learnedKey({ kind: 'edge', node: s.node, ...(l.rel ? { rel: l.rel } : {}), ...(target ? { target } : {}) });
      const other = this.learnedByKey(key);
      if (other && other.id !== id) throw new KnowledgeError(409, `L${other.id} is that link already: undo it by hand`);
      this.rSetLearned(w, id, { node: s.node, target: target ?? null, key });
    }
  }

  override combine(o: { action: 'merge' | 'keep' | 'archive'; keep?: string; items: string[]; text?: string; by: string; run?: string; note?: string }): Combine {
    const items = [...new Set(o.items)].filter((r) => r !== o.keep);
    if (!items.length) throw new KnowledgeError(400, 'nothing to combine');
    if (o.action !== 'archive' && !o.keep) throw new KnowledgeError(400, 'keep: the item that stays');
    const keepIsItem = !!o.keep && /^[FL]\d+$/.test(o.keep);
    if (o.keep && !keepIsItem && !NODE.test(o.keep)) throw new KnowledgeError(400, `"${o.keep}" is not an item or a node`);
    const kinds = new Set([...items, ...(keepIsItem ? [o.keep!] : [])].map((r) => r[0]));
    if (kinds.size > 1 || (o.keep && !keepIsItem && kinds.has('F'))) throw new KnowledgeError(400, 'facts are combined with facts, nodes with nodes');
    const refs = [...(keepIsItem ? [o.keep!] : []), ...items];
    const into = o.action === 'archive' || !o.keep ? undefined : keepIsItem ? (o.keep!.startsWith('L') ? this.getLearned(Number(o.keep!.slice(1))) : undefined) : undefined;
    const keepNode = o.action === 'archive' || !o.keep ? undefined : keepIsItem ? (into?.kind === 'node' ? into.node : undefined) : o.keep;
    const goneNodes = new Map<string, string>();
    if (keepNode) for (const r of items) if (r.startsWith('L')) { const l = this.getLearned(Number(r.slice(1))); if (l?.kind === 'node' && l.node !== keepNode) goneNodes.set(l.node, keepNode); }
    const moved = goneNodes.size ? this.listLearned({ kind: 'edge', status: ['accepted', 'review'], limit: 5000 })
      .filter((e) => !refs.includes(`L${e.id}`) && (goneNodes.has(e.node) || (!!e.target && goneNodes.has(e.target)))).map((e) => `L${e.id}`) : [];
    // the facts on a node that goes move with it (a proposed one stays proposed)
    const carried = goneNodes.size ? this.listFacts({ nodes: [...goneNodes.keys()], status: ['proposed', 'confirmed'], limit: 5000 }).map((f) => `F${f.id}`).filter((r) => !refs.includes(r)) : [];
    const before = [...refs, ...moved].map((r) => this.rSnap(r));
    const carriedBefore = carried.map((r) => this.rSnap(r));
    for (const b of before.slice(keepIsItem ? 1 : 0)) if (b.status === 'retired' || b.status === 'rejected') throw new KnowledgeError(409, `${b.ref} is ${b.status} already`);
    const text = o.text?.trim();
    if (text !== undefined && (!text || text.length > 2000)) throw new KnowledgeError(400, 'a fact has 1 to 2000 characters');
    const note = o.note?.slice(0, 300);
    return this.rdb.tx((w) => {
      const now = this.clock();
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
          this.rPutFact(w, id, { ...k, text: newText, status, source: { ...k.source!, ...(merged?.length ? { merged } : {}) } as FactSource, ...(status !== k.status ? { decidedBy: o.by } : {}) });
          this.rHist(w, id, o.by, o.action === 'merge' ? `merged ${items.join(', ')}${o.run ? ` (vacuum ${o.run.slice(0, 8)})` : ''}` : `kept instead of ${items.join(', ')}`, { text: newText, node: k.node!, status });
        } else {
          const l = this.getLearned(id)!;
          const others = items.map((r) => this.getLearned(Number(r.slice(1)))!);
          const sources = o.action === 'merge' ? [...l.sources, ...others.flatMap((x) => x.sources).filter((s) => !l.sources.some((y) => y.kind === s.kind && y.ref === s.ref))].slice(0, 10) : l.sources;
          const evidence = o.action === 'merge' ? [...new Set([...l.evidence, ...others.flatMap((x) => x.evidence)])].slice(0, 12) : l.evidence;
          const status = l.status === 'review' && !o.run ? 'accepted' : l.status;
          this.rPutLearned(w, id, { ...k, status, sources, evidence, confidence: Math.max(l.confidence, ...others.map((x) => x.confidence)) }, l.version + 1);
          this.rLhist(w, id, o.by, o.action === 'merge' ? `merged ${items.join(', ')}` : `kept instead of ${items.join(', ')}`, l.version + 1, { status });
        }
      }
      const why = o.action === 'archive' ? `archived${note ? `: ${note}` : ''}` : o.action === 'merge' ? `merged into ${o.keep}` : `${o.keep} kept instead`;
      for (const r of items) {
        const id = Number(r.slice(1));
        if (r.startsWith('F')) {
          const f = this.getFact(id)!;
          this.rSetFact(w, id, { status: 'retired', updated: now });
          this.rHist(w, id, o.by, why, { ...f, status: 'retired' });
        } else {
          const l = this.getLearned(id)!;
          this.rSetLearned(w, id, { status: 'rejected', version: l.version + 1, updated: now });
          this.rLhist(w, id, o.by, why, l.version + 1, { status: 'rejected' });
        }
      }
      for (const r of moved) {
        const e = this.getLearned(Number(r.slice(1)))!;
        const node = goneNodes.get(e.node) ?? e.node, target = (e.target && goneNodes.get(e.target)) ?? e.target;
        const key = KnowledgeStore.learnedKey({ kind: 'edge', node, ...(e.rel ? { rel: e.rel } : {}), ...(target ? { target } : {}) });
        const same = this.learnedByKey(key);
        if (node === target || (same && same.id !== e.id)) {
          this.rSetLearned(w, e.id, { status: 'rejected', version: e.version + 1, updated: now });
          this.rLhist(w, e.id, o.by, node === target ? `${why}: its ends became one node` : `${why}: L${same!.id} is the same link`, e.version + 1, { status: 'rejected' });
          continue;
        }
        this.rSetLearned(w, e.id, { node, target: target ?? null, key, version: e.version + 1, updated: now });
        this.rLhist(w, e.id, o.by, `moved with ${o.keep}: ${e.node} → ${node}${target !== e.target ? `, ${e.target} → ${target}` : ''}`, e.version + 1, { node, target });
      }
      for (const r of carried) {
        const f = this.getFact(Number(r.slice(1)))!;
        const node = goneNodes.get(f.node)!;
        const dup = this.duplicateOf(node, f.text);
        if (dup && dup.id !== f.id) {
          this.rSetFact(w, f.id, { status: 'retired', updated: now });
          this.rHist(w, f.id, o.by, `${why}: F${dup.id} is the same there`, { ...f, status: 'retired' });
          continue;
        }
        this.rSetFact(w, f.id, { node, updated: now });
        this.rHist(w, f.id, o.by, `moved with ${o.keep}: ${f.node} → ${node}`, { text: f.text, node, status: f.status });
      }
      const after = [...refs, ...moved, ...carried].map((r) => this.rSnap(r));
      const res = w.insert(this.combinesT, { workspace: this.workspace, run: o.run ?? null, action: o.action, keep: o.keep ?? null, items: JSON.stringify(items), note: note ?? null,
        before: JSON.stringify([...before, ...carriedBefore]), after: JSON.stringify(after), at: now, by: o.by });
      return this.getCombine(Number(res.id))!;
    });
  }

  private rCombine(r: Row): Combine {
    return {
      id: Number(r.id), ...(r.run != null ? { run: String(r.run) } : {}), action: r.action as Combine['action'], ...(r.keep != null ? { keep: String(r.keep) } : {}),
      items: JSON.parse(String(r.items)) as string[], ...(r.note != null ? { note: String(r.note) } : {}), before: JSON.parse(String(r.before)) as ItemSnap[],
      after: JSON.parse(String(r.after)) as ItemSnap[], at: Number(r.at), by: String(r.by), ...(r.undone != null ? { undone: Number(r.undone), undoneBy: String(r.undone_by) } : {}),
    };
  }
  override getCombine(id: number): Combine | undefined {
    const r = this.combinesT.getId(id);
    return r && r.workspace === this.workspace ? this.rCombine(r) : undefined;
  }
  override listCombines(o: { run?: string; since?: number; limit?: number } = {}): Combine[] {
    return this.combinesT.where((r) => r.workspace === this.workspace && (!o.run || r.run === o.run) && (o.since === undefined || Number(r.at) >= o.since))
      .sort((a, b) => Number(b.id) - Number(a.id)).slice(0, o.limit ?? 200).map((r) => this.rCombine(r));
  }

  override undoCombine(id: number, by: string): Combine {
    const c = this.getCombine(id);
    if (!c) throw new KnowledgeError(404, `no combine #${id}`);
    if (c.undone) throw new KnowledgeError(409, `combine #${id} is undone already`);
    for (const a of c.after) if (!this.rSame(this.rSnap(a.ref), a)) throw new KnowledgeError(409, `${a.ref} was changed since: undo it by hand`);
    return this.rdb.tx((w) => {
      for (const b of c.before) {
        const id2 = Number(b.ref.slice(1));
        if (b.ref.startsWith('F')) {
          if (b.text !== this.getFact(id2)!.text) {
            const dup = this.duplicateOf(b.node!, b.text!);
            if (dup && dup.id !== id2 && !c.before.some((x) => x.ref === `F${dup.id}`)) throw new KnowledgeError(409, `the same fact is there already: #${dup.id}`);
          }
          this.rPutFact(w, id2, b);
          this.rHist(w, id2, by, `undone: ${c.action} #${c.id}`, { text: b.text!, node: b.node!, status: b.status as FactStatus });
        } else {
          const l = this.getLearned(id2)!;
          this.rPutLearned(w, id2, b, l.version + 1);
          this.rLhist(w, id2, by, `undone: ${c.action} #${c.id}`, l.version + 1, { status: b.status });
        }
      }
      const row = this.combinesT.getId(id)!;
      w.update(this.combinesT, row, { undone: this.clock(), undone_by: by });
      return this.getCombine(id)!;
    });
  }

  override snapshots(refs: string[]): ItemSnap[] {
    const out: ItemSnap[] = [];
    for (const r of [...new Set(refs)]) {
      if (!/^[FL]\d+$/.test(r)) continue;
      try {
        const s = this.rSnap(r);
        if (r.startsWith('L')) { const l = this.getLearned(Number(r.slice(1)))!; out.push({ ...s, title: l.title, parent: l.parent ?? null, why: l.why ?? null }); } else out.push(s);
      } catch { /* gone */ }
    }
    return out;
  }

  override restore(before: ItemSnap[], after: ItemSnap[], by: string, why: string): void {
    for (const a of after) {
      const now = this.snapshots([a.ref])[0];
      if (!now || !this.rSame(now, a) || (a.title !== undefined && now.title !== a.title)) throw new KnowledgeError(409, `${a.ref} was changed since: undo it by hand`);
    }
    this.rdb.tx((w) => {
      for (const b of before) {
        const id = Number(b.ref.slice(1));
        if (b.ref.startsWith('F')) {
          if (b.text !== this.getFact(id)!.text) {
            const dup = this.duplicateOf(b.node!, b.text!);
            if (dup && dup.id !== id) throw new KnowledgeError(409, `the same fact is there already: #${dup.id}`);
          }
          this.rPutFact(w, id, b);
          this.rHist(w, id, by, why, { text: b.text!, node: b.node!, status: b.status as FactStatus });
        } else {
          const l = this.getLearned(id)!;
          this.rPutLearned(w, id, b, l.version + 1);
          if (b.title !== undefined) this.rSetLearned(w, id, { title: b.title, parent: b.parent ?? null, why: b.why ?? null, decided_by: b.status === 'review' ? null : l.decidedBy ?? null });
          this.rLhist(w, id, by, why, l.version + 1, { status: b.status });
        }
      }
    });
  }

  // ---------------------------------------------------------------- search
  /**
   * FTS5's bm25(knowledge_chunks_fts, 2.0, 1.0) of these chunks: a term's frequency is twice its count in the heading
   * plus its count in the text, a chunk's length the terms of both. The IDF of a term is read back from the store's
   * score of the best chunk of that term alone (the same IDF FTS5 has: the chunks that have the term among all).
   */
  private fts5Scores(terms: string[], rows: Row[]): Map<number, number> {
    const kv = this.profile.kv;
    const n = this.chunkT.count();
    const tot = this.lengths();
    const avg = n ? tot.len / n : 1, wavg = n ? tot.wlen / n : 1;
    const count = (ts: string[]) => { const m = new Map<string, number>(); for (const t of ts) m.set(t, (m.get(t) ?? 0) + 1); return m; };
    const shape = (r: Row) => { const h = ftsTerms(String(r.heading)), t = ftsTerms(String(r.text)); return { h: count(h), t: count(t), len: h.length + t.length, wlen: 2 * h.length + t.length }; };
    const idf = new Map<string, number>();
    for (const term of new Set(terms)) {
      const top = kv.search(this.chunkT.coll, { terms: [term], k: 1 })[0];
      const r = top && this.chunkT.getId(top.id);
      if (!top || !r) { idf.set(term, 0); continue; }
      const s = shape(r);
      const tf = 2 * (s.h.get(term) ?? 0) + (s.t.get(term) ?? 0);
      const k = K1 * (1 - B + B * s.wlen / (wavg || 1));
      idf.set(term, tf ? (top.bm25 ?? top.score) * (tf + k) / (tf * (K1 + 1)) : 0);
    }
    const out = new Map<number, number>();
    for (const r of rows) {
      const s = shape(r);
      const k = K1 * (1 - B + B * s.len / (avg || 1));
      let sc = 0;
      for (const term of terms) {
        const tf = 2 * (s.h.get(term) ?? 0) + (s.t.get(term) ?? 0);
        if (tf) sc += (idf.get(term) ?? 0) * tf * (K1 + 1) / (tf + k);
      }
      out.set(Number(r.id), sc);
    }
    return out;
  }

  override search(q: KnowledgeQuery): KnowledgeHit[] {
    if (!ftsQuery(q.text) || !q.nodes.length || q.limit <= 0) return [];
    const t0 = process.hrtime.bigint();
    const hits = this.find(q);
    this.profile.searched(Number(process.hrtime.bigint() - t0) / 1000);
    return hits;
  }
  private find(q: KnowledgeQuery): KnowledgeHit[] {
    const kinds = q.kinds ?? ['fact', 'chunk'];
    const kv = this.profile.kv;
    const terms = ftsQueryTerms(q.text);
    const vector = this.vectors ? kv.embed(q.text) : undefined;
    const out: KnowledgeHit[] = [];
    if (q.asOf !== undefined) {
      if (!kinds.includes('fact') || !terms.length) return out;
      // whether one was true that day is asked after the search, so all that match are looked at
      for (const h of kv.search(this.facts.coll, { terms, ...(vector ? { vector } : {}), k: Math.max(1, this.wsFacts().length), filters: { workspace: this.workspace, status: ['confirmed', 'retired'], node: q.nodes } })) {
        const f = this.getFact(h.id);
        if (!f || f.status === 'proposed' || !q.nodes.includes(f.node) || !trueOn(f, q.asOf, () => this.history(f.id))) continue;
        out.push({ kind: 'fact', id: f.id, node: f.node, text: f.text, always: f.always, score: h.score, tokens: tokensOf(f.text) });
        if (out.length >= q.limit) break;
      }
      return out;
    }
    if (kinds.includes('fact') && terms.length) {
      // expired facts are left out after the search: ask for as many more as there are on these nodes
      const now = this.clock();
      const expired = this.wsFacts().filter((r) => r.status === 'confirmed' && r.expires !== null && Number(r.expires) <= now && q.nodes.includes(String(r.node))).length;
      let n = 0;
      for (const h of kv.search(this.facts.coll, { terms, ...(vector ? { vector } : {}), k: q.limit + expired, filters: { workspace: this.workspace, status: 'confirmed', node: q.nodes } })) {
        const r = this.rFact(h.id);
        if (!r || r.status !== 'confirmed' || (r.expires !== null && Number(r.expires) <= now) || !q.nodes.includes(String(r.node))) continue;
        out.push({ kind: 'fact', id: Number(r.id), node: String(r.node), text: String(r.text), always: !!r.always, score: h.score, tokens: tokensOf(String(r.text)) });
        if (++n >= q.limit) break;
      }
    }
    if (kinds.includes('chunk') && terms.length) {
      const hide = !q.internal && this.anyInternal();
      const hits = kv.search(this.chunkT.coll, { terms, ...(vector ? { vector } : {}), k: (vector ? q.limit : Math.max(4 * q.limit, 40)) * (hide ? 2 : 1), filters: { workspace: this.workspace, node: q.nodes } });
      const rows = hits.map((h) => this.chunkT.getId(h.id)).filter((r): r is Row => !!r && r.workspace === this.workspace && (!hide || !isInternalKey(String(r.service))));
      // the store's BM25 weighs a chunk's length as it weighs its terms (a heading twice), FTS5 counts each term once:
      // more candidates, scored again as FTS5 does (with vectors the fused score of the store stays)
      const score = vector ? new Map(hits.map((h) => [h.id, h.score])) : this.fts5Scores(terms, rows);
      for (const r of rows) {
        out.push({ kind: 'chunk', id: Number(r.id), node: String(r.node), text: String(r.text), heading: String(r.heading), repo: String(r.repo), path: String(r.path), score: score.get(Number(r.id)) ?? 0, tokens: Number(r.tokens) });
      }
      out.sort((a, b) => b.score - a.score);
      const facts = out.filter((h) => h.kind === 'fact'), chunks = out.filter((h) => h.kind === 'chunk').slice(0, q.limit);
      out.length = 0;
      out.push(...facts, ...chunks);
    }
    return out.sort((a, b) => b.score - a.score).slice(0, q.limit);
  }
}

registerRecordKnowledge((p, ws, o) => new RecordKnowledgeStore(p, ws, o));

/** In the tests a shared draft is frozen, so a caller that changes one fails there instead of changing the others' copy. */
const SEAL = !!process.env.VITEST;
function sealed<T>(v: T): T {
  if (!SEAL || v === null || typeof v !== 'object') return v;
  for (const x of Object.values(v as object)) sealed(x);
  return Object.freeze(v);
}
