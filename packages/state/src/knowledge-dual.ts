/**
 * The knowledge store during the double-write release (DOP_STORE=kurwa-dual, part `knowledge`): SQLite answers every
 * read and takes every write, as before; each write is applied to the embedded store right after it, and reads are
 * asked of the embedded store too and compared (see store-mirror.ts). Nothing a caller sees changes.
 */
import type { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore, factOf, learnedOf, type Fact, type FactHistory, type FactStatus, type KnowledgeHit, type KnowledgeQuery, type LearnedHistory, type LearnedItem, type LearnedStatus } from './knowledge.js';
import type { StoreMirror } from './store-mirror.js';

export class DualKnowledgeStore extends KnowledgeStore {
  private readonly clock: () => number;

  constructor(db: DatabaseSync, workspace: string, private readonly mirror: StoreMirror, opts: { now?: () => number } = {}) {
    super(db, workspace, opts);
    this.clock = opts.now ?? Date.now;
  }

  /** SQLite answers and the store is compared; with DOP_STORE_READ=knowledge (once eligible) the other way round. */
  private serve<T>(kind: string, key: string, sqlite: () => T, store: () => T): T {
    return this.mirror.serve('knowledge', kind, `${this.workspace}:${key}`, sqlite, store);
  }
  private after<T>(out: T): T { if (this.mirror.live('knowledge')) this.mirror.drain(); return out; }

  // ---------------------------------------------------------------- writes: SQLite, then the store
  override addFact(i: Parameters<KnowledgeStore['addFact']>[0]): Fact { return this.after(super.addFact(i)); }
  override updateFact(id: number, patch: Parameters<KnowledgeStore['updateFact']>[1], by: string): Fact { return this.after(super.updateFact(id, patch, by)); }
  override decideFact(id: number, to: 'confirmed' | 'retired', by: string): Fact { return this.after(super.decideFact(id, to, by)); }
  override setClaim(id: number, change: Parameters<KnowledgeStore['setClaim']>[1], by: string, action?: string): Fact { return this.after(super.setClaim(id, change, by, action)); }
  override upsertLearned(i: Parameters<KnowledgeStore['upsertLearned']>[0]) { return this.after(super.upsertLearned(i)); }
  override decideLearned(id: number, by: string, a: Parameters<KnowledgeStore['decideLearned']>[2]): LearnedItem { return this.after(super.decideLearned(id, by, a)); }
  override combine(o: Parameters<KnowledgeStore['combine']>[0]) { return this.after(super.combine(o)); }
  override undoCombine(id: number, by: string) { return this.after(super.undoCombine(id, by)); }
  override restore(before: Parameters<KnowledgeStore['restore']>[0], after: Parameters<KnowledgeStore['restore']>[1], by: string, why: string): void { super.restore(before, after, by, why); this.after(undefined); }
  // markRead is a counter of use, written before every prompt: it reaches the store with the next write or look

  // ---------------------------------------------------------------- reads: one answers, the other is compared
  private storeFact(id: number): Fact | undefined {
    const r = this.mirror.factRow(id);
    return r && String(r.workspace) === this.workspace ? factOf(r) : undefined;
  }

  override getFact(id: number): Fact | undefined {
    return this.serve('fact', String(id), () => super.getFact(id), () => this.storeFact(id));
  }

  override listFacts(o: { nodes?: string[]; status?: FactStatus[]; limit?: number } = {}): Fact[] {
    return this.serve('facts', JSON.stringify(o), () => super.listFacts(o), () => {
      if (o.nodes && !o.nodes.length) return [];
      return (o.nodes ? this.mirror.factRowsWhere(this.workspace, 'node', o.nodes) : this.mirror.factRows(this.workspace))
        .filter((r) => (!o.nodes || o.nodes.includes(String(r.node))) && (!o.status || o.status.includes(r.status as FactStatus)))
        .reverse().slice(0, o.limit ?? 1000).map(factOf);
    });
  }

  override alwaysOn(nodes: string[]): Fact[] {
    const now = this.clock();
    return this.serve('always-on', nodes.join(','), () => super.alwaysOn(nodes), () => this.mirror.factRowsWhere(this.workspace, 'always', [1])
      .filter((r) => r.status === 'confirmed' && Number(r.always) === 1 && (r.expires == null || Number(r.expires) > now) && nodes.includes(String(r.node))).map(factOf));
  }

  override history(id: number): FactHistory[] {
    return this.serve('fact-history', String(id), () => super.history(id), () => (this.storeFact(id) ? this.mirror.histOf('knowledge.facts', id)
      .map((h) => ({ at: h.at, by: h.by, action: h.action, text: h.text, node: h.node, status: h.status }) as FactHistory) : []));
  }

  override getLearned(id: number): LearnedItem | undefined {
    return this.serve('learned', String(id), () => super.getLearned(id), () => { const r = this.mirror.learnedRow(id); return r && String(r.workspace) === this.workspace ? learnedOf(r) : undefined; });
  }

  override learnedByKey(key: string): LearnedItem | undefined {
    return this.serve('learned-key', key, () => super.learnedByKey(key), () => { const r = this.mirror.learnedByKey(this.workspace, key); return r ? learnedOf(r) : undefined; });
  }

  override listLearned(o: { status?: LearnedStatus[]; kind?: 'node' | 'edge'; since?: number; limit?: number } = {}): LearnedItem[] {
    return this.serve('learned-list', JSON.stringify(o), () => super.listLearned(o), () => {
      if (o.status && !o.status.length) return [];
      return this.mirror.learnedRows(this.workspace)
        .filter((r) => (!o.status || o.status.includes(r.status as LearnedStatus)) && (!o.kind || r.kind === o.kind) && (o.since === undefined || Number(r.updated) >= o.since))
        .reverse().slice(0, o.limit ?? 2000).map(learnedOf);
    });
  }

  override learnedHistory(id: number): LearnedHistory[] {
    return this.serve('learned-history', String(id), () => super.learnedHistory(id), () => this.mirror.histOf('knowledge.learned', id)
      .map((h) => ({ at: h.at, by: h.by, action: h.action, version: h.version, data: h.data }) as LearnedHistory));
  }

  override search(q: KnowledgeQuery): KnowledgeHit[] {
    const a = super.search(q);
    if (q.asOf === undefined && (q.kinds ?? ['fact']).includes('fact')) this.mirror.compareSearch(this.workspace, q.text, 5);
    return a;
  }
}
