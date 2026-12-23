/**
 * Reads of the audit chain that do not read the whole chain. The chain only grows, its seq counts up from 1 without
 * gaps (verifyAudit) and every row's `at` is the time it was written, so the newest seq and the first row of a time
 * window are found with a few one-row reads by key (bisection) instead of a scan that parses every row.
 */
import type { AuditRow, StateStore } from '@devops-operator/state';

type Rows = Pick<StateStore, 'auditRows'>;

/** The newest seq of the chain, 0 when it is empty: about 2·log2(n) one-row reads. */
export function auditTop(store: Rows): number {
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
 */
export class AuditTaskIndex {
  private seq = 0;
  private hash = '';
  private readonly byTask = new Map<string, number[]>();

  constructor(readonly store: Rows) {}

  private catchUp(): void {
    if (this.seq) {
      const r = this.store.auditRows(this.seq, 1)[0];
      if (!r || r.seq !== this.seq || r.hash !== this.hash) { this.seq = 0; this.hash = ''; this.byTask.clear(); }
    }
    for (;;) {
      const page = this.store.auditRows(this.seq + 1, 1000);
      if (!page.length) return;
      for (const r of page) {
        if (!r.task) continue;
        const l = this.byTask.get(r.task);
        if (l) l.push(r.seq); else this.byTask.set(r.task, [r.seq]);
      }
      const end = page[page.length - 1]!;
      this.seq = end.seq;
      this.hash = end.hash;
    }
  }

  /** The newest `last` rows of a task, oldest first. */
  rows(task: string, last = 50): AuditRow[] {
    this.catchUp();
    return (this.byTask.get(task) ?? []).slice(-last).flatMap((s) => this.store.auditRows(s, 1).filter((r) => r.seq === s));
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
