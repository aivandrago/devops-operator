/**
 * Reads of the audit chain that do not read the whole chain. The chain only grows, its seq counts up from 1 without
 * gaps (verifyAudit) and every row's `at` is the time it was written, so the newest seq and the first row of a time
 * window are found with a few one-row reads by key (bisection) instead of a scan that parses every row.
 */
import type { AuditRow, StateStore } from '@devops-operator/state';

type Rows = Pick<StateStore, 'auditRows'> & Partial<Pick<StateStore, 'auditTail'>>;

/**
 * The newest seq of the chain, 0 when it is empty: the newest row (one read; none in the record mode, whose writer keeps
 * it in memory), else about 2·log2(n) one-row reads.
 */
export function auditTop(store: Rows): number {
  if (store.auditTail) return store.auditTail(1)[0]?.seq ?? 0;
  if (!store.auditRows(1, 1).length) return 0;
  // auditRows(from, 1) is the first row with seq >= from: it exists while from <= the newest seq
  let lo = 1, hi = 2;
  while (store.auditRows(hi, 1).length) { lo = hi; hi *= 2; }
  while (hi - lo > 1) {
    const m = Math.floor((lo + hi) / 2);
    if (store.auditRows(m, 1).length) lo = m; else hi = m;
  }
  return lo;
}

/**
 * Every row written at or after `sinceMs`, oldest first, in pages. The first one is found by bisection with a margin
 * (`slackMs`, default 10 min) for a clock that stepped back a little; rows before `sinceMs` are left out.
 */
export function* auditSince(store: Rows, sinceMs: number, slackMs = 600_000): Generator<AuditRow> {
  const top = auditTop(store);
  if (!top) return;
  const target = sinceMs - slackMs;
  let lo = 1, hi = top + 1;
  // a recent window starts among the newest rows (which a record-mode writer keeps in memory): look there first
  const near = top - 2000;
  if (near > 1) { const r = store.auditRows(near, 1)[0]; if (r && r.at < target) lo = near + 1; }
  while (lo < hi) {
    const m = Math.floor((lo + hi) / 2);
    const r = store.auditRows(m, 1)[0];
    if (r && r.at >= target) hi = m; else lo = m + 1;
  }
  let from = lo;
  for (;;) {
    const page = store.auditRows(from, 1000);
    if (!page.length) return;
    for (const r of page) if (r.at >= sinceMs) yield r;
    from = page[page.length - 1]!.seq + 1;
  }
}

/**
 * The seqs of each task's rows, kept up to date from the tail: the first read takes the chain once, every later one
 * only the rows written since. A chain that is not the one read before (a restore) is read again from the start.
 * The rows themselves are kept for the newest `keep` rows of tasks read (audit rows never change): a task's rows read
 * again cost no read, and those not kept are read in one call (`auditAt`), not one per row. On a store cluster each
 * read is a round trip that holds the event loop, so a list of 10 stopped tasks of 60 rows each was 600 of them. The
 * rows are shared: callers must not change them.
 */
export class AuditTaskIndex {
  private seq = 0;
  private hash = '';
  private readonly byTask = new Map<string, number[]>();
  /** seq → row, oldest use first (a Map keeps insertion order: a row used again is put at the end). */
  private readonly kept = new Map<number, AuditRow>();

  constructor(readonly store: Rows & Partial<Pick<StateStore, 'auditAt'>>, private readonly keep = 20_000) {}

  private put(r: AuditRow): void {
    this.kept.delete(r.seq);
    this.kept.set(r.seq, r);
    if (this.kept.size > this.keep) for (const k of this.kept.keys()) { this.kept.delete(k); if (this.kept.size <= this.keep) break; }
  }

  /** Read up to the newest row (at most `pages` pages of 1000); true when nothing is left to read. */
  private catchUp(pages = Infinity): boolean {
    if (this.seq) {
      const r = this.store.auditRows(this.seq, 1)[0];
      if (!r || r.seq !== this.seq || r.hash !== this.hash) { this.seq = 0; this.hash = ''; this.byTask.clear(); this.kept.clear(); }
    }
    for (let n = 0; n < pages; n++) {
      const page = this.store.auditRows(this.seq + 1, 1000);
      if (!page.length) return true;
      for (const r of page) {
        if (!r.task) continue;
        const l = this.byTask.get(r.task);
        if (l) l.push(r.seq); else this.byTask.set(r.task, [r.seq]);
        this.put(r);
      }
      const end = page[page.length - 1]!;
      this.seq = end.seq;
      this.hash = end.hash;
    }
    return false;
  }

  /**
   * Read the chain ahead of the first request (a profile that starts reads all of it once), a page per turn of the
   * event loop, so no request waits behind the whole read.
   */
  async warm(signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted && !this.catchUp(1)) await new Promise((r) => setImmediate(r));
  }

  /** The newest `last` rows of a task (all of them: Infinity), oldest first. */
  rows(task: string, last = 50): AuditRow[] {
    this.catchUp();
    const seqs = this.byTask.get(task) ?? [];
    const want = last >= seqs.length ? seqs : seqs.slice(-last);
    const missing = want.filter((s) => !this.kept.has(s));
    const got = new Map<number, AuditRow>();
    if (missing.length) for (const r of this.store.auditAt ? this.store.auditAt(missing) : missing.flatMap((s) => this.store.auditRows(s, 1).filter((r) => r.seq === s))) got.set(r.seq, r);
    const out: AuditRow[] = [];
    for (const s of want) { const r = this.kept.get(s) ?? got.get(s); if (r) out.push(r); }
    // kept again as used last (after the answer is whole: keeping one may push out another of the same answer)
    for (const r of out.length > this.keep ? out.slice(-this.keep) : out) this.put(r);
    return out;
  }
}

/**
 * The rows of some kinds, kept in memory from the tail: the same answer as `store.auditOf(kinds, { sinceMs })`, but a
 * call reads only the rows written since the last one (the audit table has no index by kind, so every auditOf scans
 * it). A kind is read once with auditOf the first time it is asked for. A chain that is not the one read before (a
 * restore) is read again. The rows are shared: callers must not change them.
 */
export class AuditKindCache {
  private seq = 0;
  private hash = '';
  private started = false;
  private readonly kinds = new Map<string, AuditRow[]>();

  constructor(readonly store: Pick<StateStore, 'auditRows' | 'auditOf'>) {}

  private catchUp(): void {
    if (this.started && this.seq) {
      const r = this.store.auditRows(this.seq, 1)[0];
      if (!r || r.seq !== this.seq || r.hash !== this.hash) { this.started = false; this.kinds.clear(); }
    }
    if (!this.started) {
      // start at the newest row without reading the chain: each kind is read by itself when it is first asked for
      this.seq = auditTop(this.store);
      this.hash = this.seq ? this.store.auditRows(this.seq, 1)[0]!.hash : '';
      this.started = true;
      return;
    }
    for (;;) {
      const page = this.store.auditRows(this.seq + 1, 1000);
      if (!page.length) return;
      for (const r of page) this.kinds.get(r.kind)?.push(r);
      const end = page[page.length - 1]!;
      this.seq = end.seq;
      this.hash = end.hash;
    }
  }

  /** Rows of these kinds written at or after `sinceMs` (default all), oldest first. */
  of(kinds: string[], o: { sinceMs?: number } = {}): AuditRow[] {
    this.catchUp();
    for (const k of kinds) if (!this.kinds.has(k)) this.kinds.set(k, this.store.auditOf([k]).filter((r) => r.seq <= this.seq));
    const since = o.sinceMs ?? 0;
    const got = kinds.length === 1 ? this.kinds.get(kinds[0]!)!.filter((r) => r.at >= since)
      : [...new Set(kinds)].flatMap((k) => this.kinds.get(k)!.filter((r) => r.at >= since)).sort((a, b) => a.seq - b.seq);
    return got;
  }
}

const caches = new WeakMap<object, AuditKindCache>();
/** The kind cache of a store (one per store object). */
export function auditKinds(store: Pick<StateStore, 'auditRows' | 'auditOf'>): AuditKindCache {
  let c = caches.get(store);
  if (!c) { c = new AuditKindCache(store); caches.set(store, c); }
  return c;
}

const taskIndexes = new WeakMap<object, AuditTaskIndex>();
/** The task index of a store (one per store object, shared: the API, the failures, the Inbox). */
export function auditTasks(store: Rows & Partial<Pick<StateStore, 'auditAt'>>): AuditTaskIndex {
  let x = taskIndexes.get(store);
  if (!x) { x = new AuditTaskIndex(store); taskIndexes.set(store, x); }
  return x;
}
/** The task index of a store when something made one already (a running core), else undefined: never a scan to make it. */
export function auditTasksKept(store: object): AuditTaskIndex | undefined { return taskIndexes.get(store); }
