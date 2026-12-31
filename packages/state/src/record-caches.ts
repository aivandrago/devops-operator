/**
 * What a record-mode writer keeps in memory beyond the tables' own caches, so the dashboard's reads cost no round trip
 * to the store cluster: the audit rows of each kind asked for, and each poller component's ring of runs.
 *
 * Rules (each one a way the copy could go stale):
 * - Only a writer that holds its lease keeps or serves them (`ok`): a reader never caches, and a lapse is noticed
 *   only at a write, so an idle writer whose lease lapsed reads the store as it would without them.
 * - Filled only outside a transaction (a read inside one sees its staged rows) and appended only after a commit
 *   (`Tx.after`, which also runs when a lost answer is read back as committed).
 * - Kept per table generation: a table changed by anything but the appends made here (a failed condition reloads it)
 *   drops the copy. A record opened again (a lease that came back) makes a new `Derived`, and so new copies.
 * - Bounded: past `maxRows` audit rows a kind is not kept (read from the store as before).
 */
import type { AuditRow, PollerRunRow } from './store.js';
import type { RecTable } from './record-db.js';

/** The audit rows of the kinds asked for, oldest first, as committed. */
export class AuditKinds {
  private readonly kinds = new Map<string, AuditRow[]>();
  private rows = 0;
  private gen = -1;
  constructor(private readonly maxRows = 200_000) {}

  /** The kept rows of these kinds (each missing kind read with `read`, once); undefined when one cannot be kept. */
  get(t: RecTable, ks: Iterable<string>, read: (kind: string) => AuditRow[]): Map<string, AuditRow[]> | undefined {
    if (t.gen !== this.gen) { this.kinds.clear(); this.rows = 0; this.gen = t.gen; }
    const want = [...ks];
    const missing = want.filter((k) => !this.kinds.has(k));
    for (const k of missing) {
      if (this.rows >= this.maxRows) return undefined;
      const rows = read(k).sort((a, b) => a.seq - b.seq);
      if (t.gen !== this.gen) return undefined; // changed while it was read (never: a read writes nothing)
      this.kinds.set(k, rows);
      this.rows += rows.length;
    }
    const out = new Map<string, AuditRow[]>();
    for (const k of want) out.set(k, this.kinds.get(k)!);
    return out;
  }

  /** After the commit of `row` (the table's generation moved by that commit only): appended to its kind. */
  committed(t: RecTable, row: AuditRow, genBefore: number): void {
    if (!followed(this.gen, t.gen, genBefore)) { this.kinds.clear(); this.rows = 0; this.gen = -1; return; }
    this.gen = t.gen;
    const l = this.kinds.get(row.kind);
    if (!l) return;
    if (l.length && row.seq <= l[l.length - 1]!.seq) { this.kinds.clear(); this.rows = 0; this.gen = -1; return; }
    l.push(row);
    this.rows++;
  }
}

/** Each poller component's ring of runs, newest first, as committed. */
export class PollerRings {
  private readonly rings = new Map<string, PollerRunRow[]>();
  private gen = -1;
  constructor(private readonly size: number) {}

  get(t: RecTable, component: string, read: () => PollerRunRow[]): PollerRunRow[] {
    if (t.gen !== this.gen) { this.rings.clear(); this.gen = t.gen; }
    let r = this.rings.get(component);
    if (!r) { r = read(); if (t.gen === this.gen) this.rings.set(component, r); }
    return r;
  }

  /** After the commit of one run (and the ring trimmed to its size by the same commit). */
  committed(t: RecTable, component: string, run: PollerRunRow, genBefore: number): void {
    if (!followed(this.gen, t.gen, genBefore)) { this.rings.clear(); this.gen = -1; return; }
    this.gen = t.gen;
    const r = this.rings.get(component);
    if (!r) return;
    r.unshift(run);
    if (r.length > this.size) r.length = this.size;
  }
}

/**
 * The copy (kept at generation `kept`) is still whole after a commit that moved the table from `before` to `now`: the
 * commit is the only change since (now = before + 1), and the copy was of `before` or already took an earlier row of
 * the same commit (several rows in one transaction run one hook each).
 */
function followed(kept: number, now: number, before: number): boolean {
  return now === before + 1 && (kept === before || kept === now);
}
