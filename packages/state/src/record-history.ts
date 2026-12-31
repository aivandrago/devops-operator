/**
 * The history of the store's page (GET /api/store/metrics): counts per UTC hour of the last seven days (writes and how
 * long they took, conflicts, failures, knowledge searches) and, a few times an hour, how many records the profile has
 * and what the store's engine reports. Kept as one file of the profile in the store (`store-history.json`), so a
 * restart keeps it; numbers only, never a text, a query or a name of a record. An hour nobody counted (core was off) is
 * not in it and is answered as null, never as a zero.
 */
export const HISTORY_FILE = 'store-history.json';
const HOUR = 3_600_000;
export const HISTORY_HOURS = 7 * 24;
/** How often the records are counted and the file is written. */
export const HISTORY_SAVE_MS = 10 * 60_000;

/** What happened since the last look. */
export interface HistoryCounts { txns: number; ops: number; us: number; maxUs: number; conflicts: number; failures: number; searches: number; searchUs: number }
export interface HistoryHour extends HistoryCounts { at: number; records?: number }
type Nums = (number | null)[];
/** One value per hour, oldest first; null: nothing was counted in that hour. Times in ms. */
export interface StoreSeries {
  range: '24h' | '7d'; step: 'hour'; at: number[]; since: number | null;
  ops: Nums; txns: Nums; avgMs: Nums; maxMs: Nums; problems: Nums; searches: Nums; searchMs: Nums; records: Nums;
}
/** What the engine says of itself, for an embedded store (a cluster's numbers are every profile's together, never answered to one); a number it does not report is left out. */
export interface StoreEngine {
  at: number; scope: 'profile' | 'cluster';
  docs?: number; vectors?: number; vectorBytes?: number; vectorExactBytes?: number; walBytes?: number; chainRows?: number; chainBytes?: number;
  vectorGraphs?: number; graphsUsed?: number; graphRecall?: number;
}
const ENGINE = ['docs', 'vectors', 'vectorBytes', 'vectorExactBytes', 'walBytes', 'chainRows', 'chainBytes', 'vectorGraphs', 'graphsUsed', 'graphRecall'] as const;
export function engineOf(stats: object, at: number, scope: StoreEngine['scope']): StoreEngine {
  const out: StoreEngine = { at, scope };
  for (const k of ENGINE) { const v = (stats as Record<string, unknown>)[k]; if (typeof v === 'number' && Number.isFinite(v)) out[k] = v; }
  return out;
}

const COUNTS = ['txns', 'ops', 'us', 'maxUs', 'conflicts', 'failures', 'searches', 'searchUs'] as const;
const ms = (us: number, n: number): number | null => (n ? Math.round(us / n / 10) / 100 : null);

export class StoreHistory {
  private hours: HistoryHour[] = [];

  /** The hours of a saved file; a file that is not one of these counts as none. */
  static read(text: string | undefined): StoreHistory {
    const h = new StoreHistory();
    if (!text) return h;
    try {
      const f = JSON.parse(text) as { v?: number; hours?: unknown };
      if (f.v !== 1 || !Array.isArray(f.hours)) return h;
      h.hours = (f.hours as HistoryHour[]).filter((x) => x && Number.isFinite(x.at) && x.at % HOUR === 0 && COUNTS.every((k) => Number.isFinite(x[k]))).sort((a, b) => a.at - b.at);
    } catch { /* not ours: a new history */ }
    return h;
  }
  text(): string { return JSON.stringify({ v: 1, hours: this.hours }); }

  /** Add counts (and the number of records, when it was looked at) to the hour of `now`; hours past the week go. */
  add(now: number, c: HistoryCounts, records?: number): void {
    const at = now - (now % HOUR);
    let h = this.hours.find((x) => x.at === at);
    if (!h) {
      h = { at, txns: 0, ops: 0, us: 0, maxUs: 0, conflicts: 0, failures: 0, searches: 0, searchUs: 0 };
      this.hours.push(h);
      this.hours.sort((a, b) => a.at - b.at);
    }
    for (const k of COUNTS) h[k] = k === 'maxUs' ? Math.max(h[k], Math.round(c[k])) : h[k] + Math.round(c[k]);
    if (records !== undefined) h.records = records;
    this.hours = this.hours.filter((x) => x.at > at - HISTORY_HOURS * HOUR);
  }

  series(range: '24h' | '7d', now: number): StoreSeries {
    const n = range === '7d' ? HISTORY_HOURS : 24;
    const last = now - (now % HOUR);
    const at = Array.from({ length: n }, (_, i) => last - (n - 1 - i) * HOUR);
    const by = new Map(this.hours.map((x) => [x.at, x]));
    const col = (f: (x: HistoryHour) => number | null | undefined): Nums => at.map((t) => { const x = by.get(t); return x ? f(x) ?? null : null; });
    return {
      range, step: 'hour', at, since: this.hours[0]?.at ?? null,
      ops: col((x) => x.ops), txns: col((x) => x.txns), avgMs: col((x) => ms(x.us, x.txns)), maxMs: col((x) => (x.txns ? ms(x.maxUs, 1) : null)),
      problems: col((x) => x.conflicts + x.failures), searches: col((x) => x.searches), searchMs: col((x) => ms(x.searchUs, x.searches)), records: col((x) => x.records),
    };
  }
}
