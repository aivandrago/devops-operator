/**
 * The embedded store's technical metrics (KurwaDB page of the dashboard, GET /api/store/metrics).
 *
 * Everything here is cheap by design: no scan of the store or of SQLite ever runs for a metric.
 *   - every call of the native store is timed by kind (get, put, list, search, chain) in a ring of the last calls;
 *   - side-by-side reads time BOTH answers (store and SQLite) of the same read, and writes time SQLite's write
 *     transaction and the store's apply of each change; both go into log-scale histograms per kind and per UTC hour
 *     (32 counters a kind and side, 7 days kept), so p50/p99 per hour cost a few array adds per read;
 *   - once a minute the sampler keeps one row of numbers (ops/s, latencies, memory, sizes, counters the mirror already
 *     has) in a ring of 24 h by the minute and 7 days by ten minutes, in typed arrays (about 0.3 MB in all);
 *   - sizes on disk come from a stat of the store's own files and of state.db, at most every 5 minutes; record counts
 *     from the store's count (a length, not a scan), also at most every 5 minutes; a chain's verify at most every 6 h.
 * Kept in memory only: a restart starts the charts again.
 */
import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The kinds a call of the native store is counted under; calls of none of them (stats, sync, trim) only in the total. */
export const OP_KINDS = ['get', 'put', 'list', 'search', 'chain'] as const;
export type OpKind = (typeof OP_KINDS)[number];
const KIND_OF: Record<string, OpKind> = {};
for (const m of ['get', 'getBodies', 'getJson', 'getUnique', 'cacheGet', 'counterGet', 'setGet', 'setFirst', 'version', 'seqLast', 'schema', 'migration']) KIND_OF[m] = 'get';
for (const m of ['put', 'delete', 'dropCollection', 'cacheSet', 'cacheDel', 'counterAdd', 'setPut', 'setMark', 'setDel', 'setDrop', 'txn', 'seqNext', 'schemaSet', 'migrate']) KIND_OF[m] = 'put';
for (const m of ['list', 'listIndex', 'listIndexJson', 'ids', 'count', 'cacheScan', 'setScan', 'setCount', 'migrations']) KIND_OF[m] = 'list';
for (const m of ['search', 'embed']) KIND_OF[m] = 'search';
/** The kind of a method of the native store (undefined: counted in the total only). */
export const opKind = (method: string): OpKind | undefined => KIND_OF[method] ?? (method.startsWith('chain') ? 'chain' : undefined);

export interface LatView { opsPerSec: number; p50us: number; p99us: number; count: number }

/** The last calls' durations (a ring) and their times (ops/s over the last minute). */
export class Timings {
  private readonly ring: Float64Array;
  private n = 0;
  private readonly times: number[] = [];
  count = 0;
  constructor(size = 2048) { this.ring = new Float64Array(size); }
  add(us: number, now: number): void {
    this.ring[this.n++ % this.ring.length] = us;
    this.count++;
    this.times.push(now);
    if (this.times.length > 20_000) this.times.splice(0, 10_000);
  }
  view(now: number): LatView {
    const k = Math.min(this.n, this.ring.length);
    const a = Array.from(this.ring.subarray(0, k)).sort((x, y) => x - y);
    let recent = 0;
    for (let i = this.times.length - 1; i >= 0 && this.times[i]! > now - 60_000; i--) recent++;
    return { opsPerSec: Math.round((recent / 60) * 100) / 100, p50us: k ? Math.round(a[Math.floor(k * 0.5)]! * 10) / 10 : 0, p99us: k ? Math.round(a[Math.min(k - 1, Math.floor(k * 0.99))]! * 10) / 10 : 0, count: this.count };
  }
}

/** The total and one Timings a kind. */
export class KindTimings {
  readonly total = new Timings();
  readonly by: Record<OpKind, Timings> = { get: new Timings(512), put: new Timings(512), list: new Timings(512), search: new Timings(512), chain: new Timings(512) };
  add(method: string, us: number, now: number): void {
    this.total.add(us, now);
    const k = opKind(method);
    if (k) this.by[k].add(us, now);
  }
  view(now: number): LatView & { byKind: Record<OpKind, LatView> } {
    return { ...this.total.view(now), byKind: Object.fromEntries(OP_KINDS.map((k) => [k, this.by[k].view(now)])) as Record<OpKind, LatView> };
  }
}

// ---------------------------------------------------------------- store against SQLite, per kind and hour
/** Log-scale buckets: bucket i holds durations up to 2^(i/2) µs (i = 0..BUCKETS-1); the last one everything above. */
const BUCKETS = 48;
const bucketOf = (us: number) => (us <= 1 ? 0 : Math.min(BUCKETS - 1, Math.ceil(2 * Math.log2(us))));
const upper = (i: number) => 2 ** (i / 2);
const HOUR = 3_600_000;
const KEEP_HOURS = 7 * 24;

/** A percentile of a histogram: the upper bound of the bucket it falls in (within √2 of the true value). */
function pct(h: Uint32Array, q: number): number {
  let n = 0;
  for (const c of h) n += c;
  if (!n) return 0;
  const want = Math.max(1, Math.ceil(n * q));
  let s = 0;
  for (let i = 0; i < h.length; i++) { s += h[i]!; if (s >= want) return Math.round(upper(i) * 10) / 10; }
  return Math.round(upper(h.length - 1) * 10) / 10;
}
const sumInto = (a: Uint32Array, b: Uint32Array) => { for (let i = 0; i < a.length; i++) a[i]! += b[i]!; };

export interface VersusRow {
  kind: string;
  /** read: a side-by-side read of one kind (the same read asked of both); write: SQLite's write transaction against the store applying one change. */
  op: 'read' | 'write';
  part?: string;
  store: { p50us: number; p99us: number; n: number };
  sqlite: { p50us: number; p99us: number; n: number };
  /** SQLite's p50 over the store's: above 1 the store is faster. null: one side has no sample. */
  ratio: number | null;
}

/**
 * Durations of the store and of SQLite for the same work, per kind, in one histogram an hour (UTC). Reads: both
 * answers of a side-by-side read. Writes: SQLite's write transactions (kind `write`, SQLite side) against the store's
 * apply of one outbox change of each part (kind `write:<part>`, store side).
 */
export class Versus {
  private readonly hours = new Map<number, Map<string, { s: Uint32Array; q: Uint32Array }>>();
  private readonly parts = new Map<string, string>();
  constructor(private readonly now: () => number) {}
  private slot(kind: string) {
    const hr = Math.floor(this.now() / HOUR) * HOUR;
    let m = this.hours.get(hr);
    if (!m) {
      m = new Map();
      this.hours.set(hr, m);
      for (const k of this.hours.keys()) if (k <= hr - KEEP_HOURS * HOUR) this.hours.delete(k);
    }
    let e = m.get(kind);
    if (!e) m.set(kind, (e = { s: new Uint32Array(BUCKETS), q: new Uint32Array(BUCKETS) }));
    return e;
  }
  /** One side-by-side read: what each side took (µs). */
  read(part: string, kind: string, storeUs: number, sqliteUs: number): void {
    this.parts.set(kind, part);
    const e = this.slot(kind);
    e.s[bucketOf(storeUs)]!++;
    e.q[bucketOf(sqliteUs)]!++;
  }
  /** A write transaction of SQLite (µs). */
  sqliteWrite(us: number): void { this.slot('write').q[bucketOf(us)]!++; }
  /** The store applied `changes` outbox changes of a part in `us` µs: counted as that many changes of us/changes each. */
  storeApply(part: string, us: number, changes: number): void {
    if (changes <= 0) return;
    const kind = `write:${part}`;
    this.parts.set(kind, part);
    const e = this.slot(kind);
    e.s[bucketOf(us / changes)]! += changes;
  }
  private merged(sinceMs: number): Map<string, { s: Uint32Array; q: Uint32Array }> {
    const from = this.now() - sinceMs;
    const out = new Map<string, { s: Uint32Array; q: Uint32Array }>();
    for (const [hr, m] of this.hours) {
      if (hr + HOUR <= from) continue;
      for (const [k, e] of m) {
        let o = out.get(k);
        if (!o) out.set(k, (o = { s: new Uint32Array(BUCKETS), q: new Uint32Array(BUCKETS) }));
        sumInto(o.s, e.s);
        sumInto(o.q, e.q);
      }
    }
    return out;
  }
  /** The table: each read kind, then the writes of each part against SQLite's write transactions. */
  table(sinceMs: number): VersusRow[] {
    const m = this.merged(sinceMs);
    const side = (h: Uint32Array) => ({ p50us: pct(h, 0.5), p99us: pct(h, 0.99), n: h.reduce((a, b) => a + b, 0) });
    const ratio = (s: { p50us: number; n: number }, q: { p50us: number; n: number }) => (s.n && q.n && s.p50us > 0 ? Math.round((q.p50us / s.p50us) * 100) / 100 : null);
    const rows: VersusRow[] = [];
    const sw = m.get('write');
    const sq = sw ? side(sw.q) : { p50us: 0, p99us: 0, n: 0 };
    for (const [k, e] of [...m].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (k === 'write') continue;
      if (k.startsWith('write:')) { const s = side(e.s); rows.push({ kind: k, op: 'write', part: this.parts.get(k) ?? k.slice(6), store: s, sqlite: sq, ratio: ratio(s, sq) }); continue; }
      const s = side(e.s), q = side(e.q);
      rows.push({ kind: k, op: 'read', ...(this.parts.has(k) ? { part: this.parts.get(k)! } : {}), store: s, sqlite: q, ratio: ratio(s, q) });
    }
    if (sw && !rows.some((r) => r.op === 'write')) rows.push({ kind: 'write', op: 'write', store: { p50us: 0, p99us: 0, n: 0 }, sqlite: sq, ratio: null });
    return rows.sort((a, b) => (a.op === b.op ? 0 : a.op === 'read' ? -1 : 1));
  }
  /** Per hour over the range: the p50 of all side-by-side reads of each side (the chart "store against SQLite"). */
  hourly(sinceMs: number): { at: number; storeP50: number; sqliteP50: number; storeP99: number; sqliteP99: number; n: number }[] {
    const from = this.now() - sinceMs;
    const out = [];
    for (const hr of [...this.hours.keys()].sort((a, b) => a - b)) {
      if (hr + HOUR <= from) continue;
      const s = new Uint32Array(BUCKETS), q = new Uint32Array(BUCKETS);
      for (const [k, e] of this.hours.get(hr)!) if (!k.startsWith('write')) { sumInto(s, e.s); sumInto(q, e.q); }
      const n = s.reduce((a, b) => a + b, 0);
      if (n) out.push({ at: hr, storeP50: pct(s, 0.5), sqliteP50: pct(q, 0.5), storeP99: pct(s, 0.99), sqliteP99: pct(q, 0.99), n });
    }
    return out;
  }
}

// ---------------------------------------------------------------- the minute sampler
/** The numbers of one sample, in this order in the rings. */
export const SAMPLE_FIELDS = [
  'ops', 'p50', 'p99',
  ...OP_KINDS.flatMap((k) => [`${k}.ops`, `${k}.p50`, `${k}.p99`]),
  'rssMb', 'addedMb', 'diskBytes', 'stateDbBytes', 'walBytes', 'walKbPerMin', 'records', 'chainRows',
  'compared', 'diffs', 'readsStore', 'fallbacks', 'errors', 'backlog',
] as const;
export type SampleField = (typeof SAMPLE_FIELDS)[number];
export type Sample = { at: number } & Record<SampleField, number>;

/** How a 10-minute row is made of its minutes: rates and medians averaged, p99 the highest, the rest the last. */
const MAX_FIELDS = new Set<string>(SAMPLE_FIELDS.filter((f) => f.endsWith('p99')));
const AVG_FIELDS = new Set<string>(SAMPLE_FIELDS.filter((f) => f.endsWith('ops') || f.endsWith('p50') || f === 'walKbPerMin'));

/** A ring of samples in typed arrays (one Float32Array a field). */
class Ring {
  readonly at: Float64Array;
  readonly cols: Float32Array[];
  private n = 0;
  constructor(readonly size: number) {
    this.at = new Float64Array(size);
    this.cols = SAMPLE_FIELDS.map(() => new Float32Array(size));
  }
  push(s: Sample): void {
    const i = this.n++ % this.size;
    this.at[i] = s.at;
    SAMPLE_FIELDS.forEach((f, j) => { this.cols[j]![i] = s[f] ?? 0; });
  }
  get length(): number { return Math.min(this.n, this.size); }
  /** Samples at or after `from`, oldest first. */
  since(from: number): Sample[] {
    const out: Sample[] = [];
    const k = this.length;
    for (let x = 0; x < k; x++) {
      const i = (this.n - k + x) % this.size;
      if (this.at[i]! < from) continue;
      const s = { at: this.at[i]! } as Sample;
      SAMPLE_FIELDS.forEach((f, j) => { s[f] = Math.round(this.cols[j]![i]! * 100) / 100; });
      out.push(s);
    }
    return out;
  }
}

/** One sample a minute: 24 h by the minute, 7 days by ten minutes. */
export class Sampler {
  readonly minutes = new Ring(24 * 60);
  readonly tens = new Ring(7 * 24 * 6);
  private pending: Sample[] = [];
  add(s: Sample): void {
    this.minutes.push(s);
    this.pending.push(s);
    // a ten-minute row once the minutes of a new ten-minute slot begin
    const slot = (t: number) => Math.floor(t / 600_000);
    if (this.pending.length > 1 && slot(this.pending[0]!.at) !== slot(s.at)) {
      const done = this.pending.slice(0, -1);
      this.pending = [s];
      const row = { at: slot(done[0]!.at) * 600_000 } as Sample;
      for (const f of SAMPLE_FIELDS) {
        const vs: number[] = done.map((d) => Number(d[f] ?? 0));
        row[f] = MAX_FIELDS.has(f) ? Math.max(...vs) : AVG_FIELDS.has(f) ? vs.reduce((x, y) => x + y, 0) / vs.length : vs.at(-1)!;
      }
      this.tens.push(row);
    }
  }
  /** The chart rows of a range: 24h by the minute, 7d by ten minutes (with the minutes not folded yet). */
  series(range: '24h' | '7d', now: number): { stepMs: number; points: Sample[] } {
    if (range === '24h') return { stepMs: 60_000, points: this.minutes.since(now - 86_400_000) };
    return { stepMs: 600_000, points: [...this.tens.since(now - 7 * 86_400_000), ...this.pending] };
  }
}

// ---------------------------------------------------------------- files
export interface DiskView {
  at: number;
  /** All the store's files of this profile. */
  bytes: number;
  snapshotBytes: number;
  walBytes: number;
  /** The memory-mapped body segment (cold bodies), when there is one. */
  coldBytes: number;
  chains: Record<string, number>;
  /** state.db with its -wal and -shm. */
  stateDbBytes: number;
}

/** The sizes of the store's files (one readdir and a stat of each) and of state.db beside it. */
export function diskOf(dir: string, statePath: string | undefined, now: number): DiskView {
  const v: DiskView = { at: now, bytes: 0, snapshotBytes: 0, walBytes: 0, coldBytes: 0, chains: {}, stateDbBytes: 0 };
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { /* not there yet */ }
  for (const n of names) {
    let size = 0;
    try { const st = statSync(join(dir, n)); if (!st.isFile()) continue; size = st.size; } catch { continue; }
    v.bytes += size;
    if (n === 'snapshot') v.snapshotBytes += size;
    else if (n.startsWith('wal-') && n.endsWith('.log')) v.walBytes += size;
    else if (n.startsWith('bodies-')) v.coldBytes += size;
    else if (n.startsWith('chain-') && n.endsWith('.log')) v.chains[n.slice(6, -4)] = size;
  }
  if (statePath && statePath !== ':memory:') for (const x of ['', '-wal', '-shm']) { try { v.stateDbBytes += statSync(statePath + x).size; } catch { /* none */ } }
  return v;
}

/** The format the store's snapshot is written in (its first four bytes: KWS2, KWS3, KWS4), or null before the first. */
export function snapshotFormat(dir: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, 'snapshot'), 'r');
    const b = Buffer.alloc(4);
    if (readSync(fd, b, 0, 4, 0) !== 4) return null;
    const s = b.toString('latin1');
    return /^KWS\d$/.test(s) ? s : null;
  } catch { return null; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/** The commit the store module was built from: KURWADB_SHA beside the module (DOP_KURWA_ADDON), else the variable. */
export function addonSha(env: NodeJS.ProcessEnv = process.env): string | null {
  const from = env.DOP_KURWA_ADDON;
  if (from) {
    const d = /\.(js|node)$/.test(from) ? dirname(from) : from;
    try { const s = readFileSync(join(d, 'KURWADB_SHA'), 'utf8').trim(); if (/^[0-9a-f]{7,40}$/i.test(s)) return s; } catch { /* none */ }
  }
  return env.KURWADB_SHA && /^[0-9a-f]{7,40}$/i.test(env.KURWADB_SHA) ? env.KURWADB_SHA : null;
}

// ---------------------------------------------------------------- the view
/** What the part of each collection, chain and set is (dop names them; the store does not know dop's parts). */
export const PART_OF: Record<string, string> = {
  'rec.facts': 'knowledge', 'rec.learned': 'knowledge', 'knowledge.facts': 'knowledge', 'knowledge.learned': 'knowledge',
  audit: 'audit',
  'tele.poller_day': 'pollers', 'tele.poller_hour': 'pollers', 'tele.poller_run': 'pollers', 'tele.poller_last': 'pollers',
  'tele.machines': 'fleet', 'tele.machine_events': 'fleet', 'tele.machine_gauge_day': 'fleet',
  'agent.session_events': 'sessions', 'agent.session_heads': 'sessions',
  'fx.seen': 'dedup', 'fx.once_post': 'dedup', 'fx.deny': 'dedup',
};
/** The collections of each part (records), its chains and its key sets. */
export const PART_COLLS: Record<string, { colls: string[]; chains: string[]; sets: string[] }> = {
  knowledge: { colls: ['rec.facts', 'rec.learned'], chains: ['knowledge.facts', 'knowledge.learned'], sets: [] },
  spend: { colls: [], chains: [], sets: [] },
  audit: { colls: [], chains: ['audit'], sets: [] },
  pollers: { colls: ['tele.poller_day', 'tele.poller_hour', 'tele.poller_run', 'tele.poller_last'], chains: [], sets: [] },
  fleet: { colls: ['tele.machines', 'tele.machine_events', 'tele.machine_gauge_day'], chains: [], sets: [] },
  sessions: { colls: ['agent.session_events', 'agent.session_heads'], chains: ['agent.session_events'], sets: [] },
  dedup: { colls: [], chains: [], sets: ['fx.seen', 'fx.once_post', 'fx.deny'] },
};

export interface StoreMetrics {
  mode: 'dual';
  /** The embedded store beside state.db, or the store cluster (DOP_STORE=kurwa-cluster-dual). */
  backend: 'embedded' | 'cluster';
  cluster?: import('./store-mirror.js').ClusterHealth;
  open: boolean;
  error?: string;
  now: number;
  range: '24h' | '7d';
  /** healthy: written, no difference, no error; degraded: a difference or an error; off: not written. */
  status: 'healthy' | 'degraded' | 'off';
  why: string;
  parts: string[];
  addon: { sha: string | null; format: string | null; features: string[] };
  ops: LatView & { byKind: Record<OpKind, LatView> };
  memory: { addedAtOpenMb: number; rssMb: number; coldRamKb: number; setsKb: number | null; sqliteCacheKb: number | null };
  disk: DiskView & { byPart: Record<string, number>; sharedBytes: number };
  collections: { name: string; part: string; kind: 'records' | 'set'; count: number }[];
  counters: number;
  chains: { name: string; part: string; rows: number; first: number; bytes: number; verify: { at: number; ok: boolean; rows: number; ms: number; reason?: string } | null }[];
  compaction: { generation: number; lastAt: number | null; snapshotAgeS: number | null; /** Not reported by the store module. */ durationMs: null; seenSince: number };
  wal: { bytes: number; kbPerMin: number | null; /** Not reported by the store module. */ fsyncPerMin: null };
  shadow: { compared: number; diffs: number; since: number; lastDiffAt?: number; byPart: Record<string, { compared: number; diffs: number; lastDiffAt?: number }>; byKind: Record<string, { compared: number; diffs: number }>; recent: { at: number; what: string; key: string }[] };
  reads: { requested: string[]; serving: string[]; held: Record<string, string>; store: number; fallbacks: number; reasons: Record<string, number> };
  searches: { compared: number; same: number };
  searchEval?: { at: number; ok: boolean; recall: number; scored: number; queries: number; cited: { kept: number; inSqlite: number }; dropped: unknown[] };
  flip: { part: string; state: 'serving' | 'held' | 'not asked'; reason?: string; eligibleAt: number | null }[];
  errors: { count: number; list: { at: number; message: string }[] };
  backlog: number;
  versus: { rows: VersusRow[]; hourly: ReturnType<Versus['hourly']> };
  series: { stepMs: number; fields: readonly string[]; points: Sample[] };
}
