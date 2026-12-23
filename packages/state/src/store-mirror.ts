/**
 * The embedded store beside SQLite (DOP_STORE=embedded-dual): the double-write release of the store switch.
 *
 * Each part (DOP_STORE_DUAL, default `knowledge`) is copied into the embedded store once, then kept in step with
 * SQLite on every write, while every read is still answered by SQLite. Reads are also asked of the store ("shadow
 * reads") and the answers compared: the differences are counted and shown in Health, so the switch of reads is made on
 * a measured week of zero differences, not on trust.
 *
 *   knowledge  facts and learned nodes and edges as records (`rec.facts`, `rec.learned`, the SQLite row as the body);
 *              their history tables as hash-chained logs (`knowledge.facts`, `knowledge.learned`): a history row that
 *              is changed later is found.
 *   spend      model spend per task and per day, and the quota buckets, as integer counters (micro-dollars,
 *              micro-tokens); one atomic durable add per batch, or none.
 *   audit      the audit chain as the chain `audit`, row for row with the same hashes: the store checks every hash
 *              and every link to the row before as it takes it.
 *
 * How the two stay in step: SQLite triggers write each change of a mirrored row into `store_outbox` in the same
 * transaction as the change, so nothing is missed whoever writes the file (this process, a CLI command, a test); the
 * history and audit tables are append-only and followed by their last id. The process that holds the store applies the
 * outbox after its own writes, before every shadow read, and every 30 seconds. Applying is idempotent: the outbox id
 * last applied is kept in the store with the change itself.
 *
 * Fail safe for dop: a failure of the store never fails a SQLite write or read. It is counted, shown in Health and on
 * the production bell, and the store stops being written until the process starts again.
 */
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { canonicalJson, sha256 } from './hash.js';
import type { EmbeddedChainRow, EmbeddedStore } from './embedded-store.js';
import { FtsTerms, evalQueries, ftsQuery, searchEval, type SearchEval } from './search-eval.js';

export type StorePart = 'knowledge' | 'spend' | 'audit';
export const STORE_PARTS: readonly StorePart[] = ['knowledge', 'spend', 'audit'];
const GENESIS = '0'.repeat(64);
const NEVER = Number.MAX_SAFE_INTEGER;
const MICRO = 1e6;

type Row = Record<string, SQLInputValue>;

/** DOP_STORE=embedded-dual turns the double write on; DOP_STORE_DUAL names the parts (default: knowledge). */
export function dualParts(env: NodeJS.ProcessEnv = process.env): Set<StorePart> | undefined {
  if (env.DOP_STORE !== 'embedded-dual') return undefined;
  const raw = (env.DOP_STORE_DUAL ?? 'knowledge').split(',').map((x) => x.trim()).filter(Boolean);
  const bad = raw.filter((x) => !READY.includes(x as StorePart));
  if (bad.length) throw new Error(`DOP_STORE_DUAL: ${bad.join(', ')} cannot be written double yet (this build: ${READY.join(', ')})`);
  return new Set(raw as StorePart[]);
}
/** The parts this build writes double (each moves over in its own release). */
const READY: readonly StorePart[] = ['knowledge', 'spend', 'audit'];

// ---------------------------------------------------------------- the triggers
const OUTBOX = `
  CREATE TABLE IF NOT EXISTS store_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, rid INTEGER, k TEXT, o1 REAL, n1 REAL, o2 REAL, n2 REAL);
  CREATE TABLE IF NOT EXISTS store_sync (part TEXT PRIMARY KEY, token TEXT NOT NULL, at INTEGER NOT NULL, report TEXT NOT NULL);`;
const TRIGGERS: Record<StorePart, string[]> = {
  knowledge: [
    `CREATE TRIGGER IF NOT EXISTS store_kf_i AFTER INSERT ON knowledge_facts BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('kf', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_kf_u AFTER UPDATE ON knowledge_facts BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('kf', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_kf_d AFTER DELETE ON knowledge_facts BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('kf', OLD.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_kl_i AFTER INSERT ON knowledge_learned BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('kl', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_kl_u AFTER UPDATE ON knowledge_learned BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('kl', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_kl_d AFTER DELETE ON knowledge_learned BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('kl', OLD.id); END`,
  ],
  spend: [
    `CREATE TRIGGER IF NOT EXISTS store_sp_i AFTER INSERT ON spend BEGIN INSERT INTO store_outbox (tbl, k, o1, n1) VALUES ('sp', NEW.task || char(31) || NEW.day, 0, NEW.usd); END`,
    `CREATE TRIGGER IF NOT EXISTS store_sp_u AFTER UPDATE ON spend BEGIN
       INSERT INTO store_outbox (tbl, k, o1, n1) VALUES ('sp', OLD.task || char(31) || OLD.day, OLD.usd, 0);
       INSERT INTO store_outbox (tbl, k, o1, n1) VALUES ('sp', NEW.task || char(31) || NEW.day, 0, NEW.usd); END`,
    `CREATE TRIGGER IF NOT EXISTS store_sp_d AFTER DELETE ON spend BEGIN INSERT INTO store_outbox (tbl, k, o1, n1) VALUES ('sp', OLD.task || char(31) || OLD.day, OLD.usd, 0); END`,
    `CREATE TRIGGER IF NOT EXISTS store_qt_i AFTER INSERT ON quota BEGIN INSERT INTO store_outbox (tbl, k, o1, n1, o2, n2) VALUES ('qt', NEW.name, 0, NEW.tokens, 0, NEW.updated); END`,
    `CREATE TRIGGER IF NOT EXISTS store_qt_u AFTER UPDATE ON quota BEGIN
       INSERT INTO store_outbox (tbl, k, o1, n1, o2, n2) VALUES ('qt', OLD.name, OLD.tokens, 0, OLD.updated, 0);
       INSERT INTO store_outbox (tbl, k, o1, n1, o2, n2) VALUES ('qt', NEW.name, 0, NEW.tokens, 0, NEW.updated); END`,
    `CREATE TRIGGER IF NOT EXISTS store_qt_d AFTER DELETE ON quota BEGIN INSERT INTO store_outbox (tbl, k, o1, n1, o2, n2) VALUES ('qt', OLD.name, OLD.tokens, 0, OLD.updated, 0); END`,
  ],
  audit: [],
};
const TRIGGER_NAMES: Record<StorePart, string[]> = {
  knowledge: ['store_kf_i', 'store_kf_u', 'store_kf_d', 'store_kl_i', 'store_kl_u', 'store_kl_d'],
  spend: ['store_sp_i', 'store_sp_u', 'store_sp_d', 'store_qt_i', 'store_qt_u', 'store_qt_d'],
  audit: [],
};
const PART_TABLES: Record<StorePart, string[]> = { knowledge: ['kf', 'kl'], spend: ['sp', 'qt'], audit: [] };

/**
 * The switch off (or a part dropped from DOP_STORE_DUAL): its triggers and its migration record go, so the next time it
 * is turned on it is copied again from the complete SQLite file. Safe to run on a file that never had them.
 */
export function removeDual(db: DatabaseSync, keep: Set<StorePart> = new Set()): void {
  const has = (n: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(n);
  for (const p of STORE_PARTS) {
    if (keep.has(p)) continue;
    for (const t of TRIGGER_NAMES[p]) db.exec(`DROP TRIGGER IF EXISTS ${t}`);
    if (has('store_sync')) db.prepare('DELETE FROM store_sync WHERE part = ?').run(p);
    if (has('store_outbox') && PART_TABLES[p].length) db.prepare(`DELETE FROM store_outbox WHERE tbl IN (${PART_TABLES[p].map(() => '?').join(',')})`).run(...PART_TABLES[p]);
  }
  if (!keep.size && has('store_outbox')) db.exec('DROP TABLE store_outbox');
}

// ---------------------------------------------------------------- chains of history rows
/** The hash of a chain row: dop's audit hash, byte for byte (`canonicalJson({seq, at, task, actor, kind, data, prev})`). */
export function chainHash(r: { seq: number; at: number; task: string | null; actor: string; kind: string; data: unknown; prev: string }): string {
  return sha256(canonicalJson({ seq: r.seq, at: r.at, task: r.task, actor: r.actor, kind: r.kind, data: r.data, prev: r.prev }));
}

interface HistSpec { stream: string; table: string; row: (r: Row) => { at: number; actor: string; kind: string; data: Record<string, unknown> } }
const HIST: HistSpec[] = [
  {
    stream: 'knowledge.facts', table: 'knowledge_facts_hist',
    row: (r) => ({ at: Number(r.at), actor: String(r.by), kind: `fact.${String(r.action)}`, data: { id: Number(r.id), fact: Number(r.fact), text: String(r.text), node: String(r.node), status: String(r.status) } }),
  },
  {
    stream: 'knowledge.learned', table: 'knowledge_learned_hist',
    row: (r) => ({ at: Number(r.at), actor: String(r.by), kind: `learned.${String(r.action)}`, data: { id: Number(r.id), item: Number(r.item), version: Number(r.version), data: JSON.parse(String(r.data)) } }),
  },
];

// ---------------------------------------------------------------- measurements
class Timings {
  private readonly ring = new Float64Array(2048);
  private n = 0;
  private readonly times: number[] = [];
  count = 0;
  add(us: number, now: number): void {
    this.ring[this.n++ % this.ring.length] = us;
    this.count++;
    this.times.push(now);
    if (this.times.length > 20_000) this.times.splice(0, 10_000);
  }
  view(now: number): { opsPerSec: number; p50us: number; p99us: number; count: number } {
    const k = Math.min(this.n, this.ring.length);
    const a = Array.from(this.ring.subarray(0, k)).sort((x, y) => x - y);
    let recent = 0;
    for (let i = this.times.length - 1; i >= 0 && this.times[i]! > now - 60_000; i--) recent++;
    return { opsPerSec: Math.round((recent / 60) * 100) / 100, p50us: k ? Math.round(a[Math.floor(k * 0.5)]! * 10) / 10 : 0, p99us: k ? Math.round(a[Math.min(k - 1, Math.floor(k * 0.99))]! * 10) / 10 : 0, count: this.count };
  }
}

/** Every call of the native store, timed (the Health tile's ops/s, p50, p99). */
function timed(kv: EmbeddedStore, t: Timings, clock: () => number): EmbeddedStore {
  return new Proxy(kv, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (typeof v !== 'function') return v;
      return (...a: unknown[]) => {
        const s = process.hrtime.bigint();
        try { return (v as (...x: unknown[]) => unknown).apply(target, a); } finally { t.add(Number(process.hrtime.bigint() - s) / 1000, clock()); }
      };
    },
  });
}

export interface MigrationReport {
  part: StorePart;
  dryRun: boolean;
  /** already: the store had this part from an earlier run and it verified; copied: it was copied now. */
  result: 'copied' | 'already' | 'would copy' | 'failed';
  counts: Record<string, { sqlite: number; store: number }>;
  hashes: Record<string, { sqlite: string; store: string }>;
  searches?: { compared: number; same: number; differ: string[] };
  ok: boolean;
  problems: string[];
  ms: number;
  at: number;
}

export interface StoreHealth {
  mode: 'dual';
  parts: StorePart[];
  open: boolean;
  /** Why the store is not written now (a write failed, the directory is held by another process, it cannot be loaded). */
  error?: string;
  errors: number;
  /** Shadow reads: compared answers and how many differed, since the parts were copied. */
  shadow: { compared: number; diffs: number; since: number; lastDiffAt?: number; byKind: Record<string, { compared: number; diffs: number }>; recent: { at: number; what: string; key: string }[] };
  /** Searches asked of both as they happen: the same top facts, or not. */
  searches: { compared: number; same: number };
  /** The search agreement over the evaluation queries (recall@10 of the store against SQLite, cited facts kept). */
  searchEval?: SearchEval;
  /** Why reads may not move yet although a week passed (the search agreement is not met). */
  flipBlocked?: string;
  backlog: number;
  ops: { opsPerSec: number; p50us: number; p99us: number; count: number };
  memory: { addedAtOpenMb: number; docs: number; vectors: number; counters: number; chainRows: number; walKb: number };
  snapshotAgeS: number | null;
  migrated: Partial<Record<StorePart, { at: number; ok: boolean; counts: MigrationReport['counts'] }>>;
  /** When reads may move to the store: seven days of shadow reads without a difference. */
  flipEligibleAt?: number;
}

const WEEK = 7 * 86_400_000;
/** How the knowledge records are indexed: facts by the terms SQLite FTS5's tokenizer makes (one ranking for both). */
const LAYOUT = 'fts5-terms-1';
/** The search agreement is measured again this often. */
const EVAL_EVERY = 6 * 3_600_000;

export class StoreMirror {
  private broken?: string;
  private errors = 0;
  private readonly timings = new Timings();
  readonly kv: EmbeddedStore;
  private shadow: StoreHealth['shadow'];
  private searches = { compared: 0, same: 0 };
  private readonly fts = new FtsTerms();
  private evalResult?: SearchEval;
  private lastShadow = new Map<string, number>();
  private shadowDirty = false;
  private readonly migrated: StoreHealth['migrated'] = {};
  private timer?: NodeJS.Timeout;
  private histLast = new Map<string, number>();
  private readonly now: () => number;
  private readonly shadowMs: number;

  constructor(private readonly db: DatabaseSync, raw: EmbeddedStore, readonly parts: Set<StorePart>, private readonly o: {
    dir: string; vectors: boolean; now?: () => number; shadowMs?: number; addedAtOpenMb?: number; log?: (s: string) => void;
  }) {
    this.now = o.now ?? Date.now;
    this.shadowMs = o.shadowMs ?? 2000;
    this.kv = timed(raw, this.timings, this.now);
    const saved = raw.cacheGet('meta:shadow');
    this.shadow = saved ? (JSON.parse(saved) as StoreHealth['shadow']) : { compared: 0, diffs: 0, since: this.now(), byKind: {}, recent: [] };
    const ev = raw.cacheGet('meta:search-eval');
    if (ev) this.evalResult = JSON.parse(ev) as SearchEval;
  }

  /** Copies the parts that are not in the store yet (or not from this file), then follows SQLite; every 30 s a look. */
  start(): MigrationReport[] {
    const out: MigrationReport[] = [];
    for (const p of STORE_PARTS) if (this.parts.has(p)) out.push(this.migrate(p));
    if (out.some((m) => m.part === 'knowledge' && m.result !== 'already')) this.evaluateSearch();
    this.timer = setInterval(() => this.tick(), 30_000);
    this.timer.unref?.();
    return out;
  }

  /** The background look: apply what other processes wrote, trim the outbox, keep the shadow counters. */
  tick(): void {
    this.drain();
    this.trim();
    if (this.live('knowledge') && this.now() - (this.evalResult?.at ?? 0) >= EVAL_EVERY) this.evaluateSearch();
    if (this.shadowDirty && !this.broken) {
      try { this.kv.cacheSet('meta:shadow', JSON.stringify(this.shadow)); this.shadowDirty = false; } catch (e) { this.fail(e); }
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    try { this.tick(); } catch { /* closing */ }
    try { this.fts.close(); } catch { /* closed */ }
  }

  /**
   * The two text rankings over the evaluation queries (the fixed set and this profile's task contexts), top 10 of the
   * confirmed facts of each workspace: recall of the store's against SQLite's, and the facts past tasks cited.
   */
  evaluateSearch(): SearchEval | undefined {
    if (!this.live('knowledge')) return undefined;
    try {
      this.drain();
      const wss = this.q("SELECT DISTINCT workspace FROM knowledge_facts WHERE status = 'confirmed' ORDER BY workspace").map((r) => String(r.workspace));
      const each = wss.map((ws) => searchEval(evalQueries(this.db, ws), (q, k) => this.ftsFacts(ws, q, k), (q, k) => this.storeFacts(ws, q, k), this.now()));
      const scored = each.reduce((a, e) => a + e.scored, 0);
      const cited = { total: 0, inSqlite: 0, kept: 0 };
      for (const e of each) { cited.total += e.cited.total; cited.inSqlite += e.cited.inSqlite; cited.kept += e.cited.kept; }
      const recall = scored ? Math.round((each.reduce((a, e) => a + e.recall * e.scored, 0) / scored) * 1000) / 1000 : 1;
      const dropped = each.flatMap((e) => e.dropped).slice(0, 20);
      const r: SearchEval = {
        at: this.now(), k: 10, queries: each.reduce((a, e) => a + e.queries, 0), scored, recall, below: each.reduce((a, e) => a + e.below, 0),
        worst: Math.min(1, ...each.map((e) => e.worst)), cited, dropped, ok: recall >= 0.9 && dropped.length === 0,
      };
      this.evalResult = r;
      this.kv.cacheSet('meta:search-eval', JSON.stringify(r));
      return r;
    } catch (e) { this.fail(e); return undefined; }
  }

  private fail(e: unknown): void {
    this.errors++;
    this.broken = `the embedded store failed: ${String((e as Error).message ?? e).split('\n')[0]!.slice(0, 300)}; it is not written until dop starts again (SQLite is complete)`;
    this.o.log?.(`dop: ${this.broken}`);
  }

  private q(sql: string, ...p: SQLInputValue[]): Row[] { return this.db.prepare(sql).all(...p) as Row[]; }
  private one(sql: string, ...p: SQLInputValue[]): Row | undefined { return this.db.prepare(sql).get(...p) as Row | undefined; }

  // ---------------------------------------------------------------- records
  private factRecord(r: Row) {
    return {
      id: Number(r.id), body: canonicalJson(r), terms: this.fts.terms(String(r.text)), ...(this.o.vectors ? { vector: this.kv.embed(String(r.text)) } : {}),
      fields: { ws: String(r.workspace), node: String(r.node), status: String(r.status), always: Number(r.always) ? 1 : 0, exp: r.expires == null ? NEVER : Number(r.expires), updated: Number(r.updated) },
    };
  }
  private learnedRecord(r: Row) {
    return { id: Number(r.id), body: canonicalJson(r), fields: { ws: String(r.workspace), kind: String(r.kind), key: String(r.key), status: String(r.status), updated: Number(r.updated) } };
  }

  private putRows(tbl: 'kf' | 'kl', ids: number[]): void {
    const coll = tbl === 'kf' ? 'rec.facts' : 'rec.learned';
    const table = tbl === 'kf' ? 'knowledge_facts' : 'knowledge_learned';
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const rows = this.q(`SELECT * FROM ${table} WHERE id IN (${part.map(() => '?').join(',')})`, ...part);
      const found = new Set(rows.map((r) => Number(r.id)));
      if (rows.length) this.kv.put(coll, rows.map((r) => (tbl === 'kf' ? this.factRecord(r) : this.learnedRecord(r))));
      for (const id of part) if (!found.has(id)) this.kv.delete(coll, id);
    }
  }

  // ---------------------------------------------------------------- following SQLite
  private applied(key: string): number { return Number(this.kv.cacheGet(key) ?? 0); }

  /** Applies everything SQLite has that the store has not: the outbox, new history rows, new audit rows. Idempotent. */
  drain(): number {
    if (this.broken) return 0;
    let n = 0;
    try {
      if (this.parts.has('knowledge') && this.migrated.knowledge?.ok) {
        const wm = this.applied('mirror:outbox:records');
        const rows = this.q("SELECT id, tbl, rid FROM store_outbox WHERE id > ? AND tbl IN ('kf', 'kl') ORDER BY id LIMIT 5000", wm);
        if (rows.length) {
          const kf = new Set<number>(), kl = new Set<number>();
          for (const r of rows) (r.tbl === 'kf' ? kf : kl).add(Number(r.rid));
          this.putRows('kf', [...kf]);
          this.putRows('kl', [...kl]);
          this.kv.cacheSet('mirror:outbox:records', String(Number(rows.at(-1)!.id)));
          n += rows.length;
        }
        for (const h of HIST) n += this.followHist(h);
        if (n) this.kv.sync();
      }
      if (this.parts.has('spend') && this.migrated.spend?.ok) n += this.drainCounters();
      if (this.parts.has('audit') && this.migrated.audit?.ok) n += this.followAudit();
    } catch (e) { this.fail(e); }
    return n;
  }

  private histRows(h: HistSpec, afterId: number, limit: number): Row[] {
    return this.q(`SELECT * FROM ${h.table} WHERE id > ? ORDER BY id LIMIT ?`, afterId, limit);
  }

  /** The id of the newest history row in the store's chain (0: none). */
  private histTail(h: HistSpec): number {
    const cached = this.histLast.get(h.stream);
    if (cached !== undefined) return cached;
    const last = this.kv.chainLast(h.stream);
    const id = last.seq ? Number((JSON.parse(this.kv.chainRead(h.stream, last.seq, 1)[0]!.data) as { id: number }).id) : 0;
    this.histLast.set(h.stream, id);
    return id;
  }

  private followHist(h: HistSpec): number {
    let n = 0;
    for (;;) {
      const rows = this.histRows(h, this.histTail(h), 1000);
      if (!rows.length) return n;
      const last = this.kv.chainLast(h.stream);
      let prev = last.seq ? last.hash : GENESIS;
      let seq = last.seq;
      const out: EmbeddedChainRow[] = rows.map((r) => {
        const x = h.row(r);
        seq++;
        const hash = chainHash({ seq, at: x.at, task: null, actor: x.actor, kind: x.kind, data: x.data, prev });
        const row = { seq, at: x.at, task: null, actor: x.actor, kind: x.kind, data: canonicalJson(x.data), prev, hash };
        prev = hash;
        return row;
      });
      this.kv.chainImportMany(h.stream, out);
      this.histLast.set(h.stream, Number(rows.at(-1)!.id));
      n += rows.length;
    }
  }

  private drainCounters(): number {
    let n = 0;
    for (;;) {
      const wm = this.kv.counterGet('mirror:outbox:counters');
      const rows = this.q("SELECT id, tbl, k, o1, n1, o2, n2 FROM store_outbox WHERE id > ? AND tbl IN ('sp', 'qt') ORDER BY id LIMIT 2000", wm);
      if (!rows.length) return n;
      const items: { name: string; delta: number }[] = [];
      for (const r of rows) {
        const d = Math.round(Number(r.n1) * MICRO) - Math.round(Number(r.o1) * MICRO);
        if (r.tbl === 'sp') {
          const [task, day] = String(r.k).split('\u001f');
          if (d) items.push({ name: `spend:task:${task}`, delta: d }, { name: `spend:day:${day}`, delta: d });
        } else {
          if (d) items.push({ name: `quota:${String(r.k)}:tokens`, delta: d });
          const a = Number(r.n2) - Number(r.o2);
          if (a) items.push({ name: `quota:${String(r.k)}:at`, delta: a });
        }
      }
      const top = Number(rows.at(-1)!.id);
      items.push({ name: 'mirror:outbox:counters', delta: top - wm });
      const res = this.kv.counterAdd(items);
      if (!res.ok) throw new Error(`a counter add was refused (item ${res.refused})`);
      n += rows.length;
    }
  }

  private followAudit(): number {
    let n = 0;
    for (;;) {
      const last = this.kv.chainLast('audit').seq;
      const rows = this.q('SELECT * FROM audit WHERE seq > ? ORDER BY seq LIMIT 1000', last);
      if (!rows.length) return n;
      this.kv.chainImportMany('audit', rows.map((r) => auditChainRow(r)));
      n += rows.length;
    }
  }

  /** Outbox rows every part has applied are removed (in the background look, not on a request). */
  private trim(): void {
    if (this.broken) return;
    try {
      if (this.parts.has('knowledge') && this.migrated.knowledge?.ok) this.db.prepare("DELETE FROM store_outbox WHERE tbl IN ('kf', 'kl') AND id <= ?").run(this.applied('mirror:outbox:records'));
      if (this.parts.has('spend') && this.migrated.spend?.ok) this.db.prepare("DELETE FROM store_outbox WHERE tbl IN ('sp', 'qt') AND id <= ?").run(this.kv.counterGet('mirror:outbox:counters'));
    } catch { /* busy: the next look */ }
  }

  backlog(): number {
    let n = 0;
    try {
      if (this.parts.has('knowledge')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl IN ('kf', 'kl')", this.broken ? 0 : this.applied('mirror:outbox:records'))?.n ?? 0);
      if (this.parts.has('spend')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl IN ('sp', 'qt')", this.broken ? 0 : this.kv.counterGet('mirror:outbox:counters'))?.n ?? 0);
      if (this.parts.has('audit')) n += Number(this.one('SELECT COALESCE(MAX(seq), 0) AS n FROM audit')?.n ?? 0) - (this.broken ? 0 : this.kv.chainLast('audit').seq);
    } catch { /* a count is not worth an error */ }
    return n;
  }

  // ---------------------------------------------------------------- migration
  /**
   * Copies one part from SQLite into the store, verifies it and records it in both. Runs inside one SQLite write
   * transaction: other writers of the file wait (busy timeout) and the triggers start with the copy, so no change falls
   * between them. Idempotent: a part already copied from this file is only verified; a copy cut short is made again
   * (records are put again, a chain continues after the rows it has once their hashes match the file's).
   */
  migrate(part: StorePart, o: { dryRun?: boolean; force?: boolean } = {}): MigrationReport {
    const t0 = Date.now();
    const rep: MigrationReport = { part, dryRun: !!o.dryRun, result: 'failed', counts: {}, hashes: {}, ok: false, problems: [], ms: 0, at: this.now() };
    if (this.broken) { rep.problems.push(this.broken); return rep; }
    const has = !!this.one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_sync'");
    const mine = has ? this.one('SELECT token FROM store_sync WHERE part = ?', part) : undefined;
    const theirs = this.kv.cacheGet(`meta:migrated:${part}`);
    const t = theirs ? (JSON.parse(theirs) as { token: string; layout?: string }) : undefined;
    // a store indexed another way is copied again (the records are the same, their index is not)
    const same = !!mine && !!t && t.token === String(mine.token) && (part !== 'knowledge' || t.layout === LAYOUT) && !o.force;
    const triggersThere = TRIGGER_NAMES[part].every((t) => !!this.one("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?", t));
    try {
      if (same && triggersThere && !o.dryRun) {
        this.drainPart(part);
        this.verify(part, rep);
        rep.result = 'already';
        if (rep.problems.length) {
          // the file and the store went apart (a restored backup of one of them): copy again from the file
          this.o.log?.(`dop: the embedded store's ${part} differs from the file (${rep.problems.join('; ')}); copying it again`);
          this.noteDiff(`verify:${part}`, rep.problems[0] ?? '');
          rep.problems = []; rep.counts = {}; rep.hashes = {};
          this.copyPart(part, rep);
        }
      } else if (o.dryRun) {
        this.prefixCheck(part, rep);
        this.verify(part, rep, true);
        rep.result = 'would copy';
      } else {
        this.copyPart(part, rep);
      }
    } catch (e) {
      rep.problems.push(String((e as Error).message).slice(0, 500));
    }
    rep.ok = !rep.problems.length && rep.result !== 'failed';
    if (rep.result === 'failed' || !rep.ok) rep.result = rep.dryRun && !rep.problems.length ? rep.result : 'failed';
    rep.ms = Date.now() - t0;
    if (!rep.dryRun) {
      const at = rep.result === 'already' && theirs ? Number((JSON.parse(theirs) as { at: number }).at) : rep.at;
      this.migrated[part] = { at, ok: rep.ok, counts: rep.counts };
      if (!rep.ok) this.fail(new Error(`copying ${part}: ${rep.problems.join('; ')}`));
    }
    return rep;
  }

  /** The copy itself, in one SQLite write transaction (see migrate). */
  private copyPart(part: StorePart, rep: MigrationReport): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(OUTBOX);
      this.copy(part, rep);
      for (const t of TRIGGERS[part]) this.db.exec(t);
      this.kv.sync();
      this.verify(part, rep);
      if (rep.problems.length) throw new Error(rep.problems.join('; '));
      const token = randomUUID();
      const report = JSON.stringify({ token, at: rep.at, counts: rep.counts, ...(part === 'knowledge' ? { layout: LAYOUT } : {}) });
      this.kv.cacheSet(`meta:migrated:${part}`, report);
      this.kv.sync();
      this.db.prepare('INSERT INTO store_sync (part, token, at, report) VALUES (?, ?, ?, ?) ON CONFLICT (part) DO UPDATE SET token = excluded.token, at = excluded.at, report = excluded.report')
        .run(part, token, rep.at, report);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* gone */ }
      throw e;
    }
    rep.result = 'copied';
  }

  private noteDiff(what: string, key: string): void {
    const now = this.now();
    this.shadow.diffs++;
    this.shadow.lastDiffAt = now;
    this.shadow.recent = [{ at: now, what, key: key.slice(0, 120) }, ...this.shadow.recent].slice(0, 10);
    this.shadowDirty = true;
    this.o.log?.(`dop: side-by-side read differs: ${what} ${key.slice(0, 120)}`);
  }

  /** Memory the process gained while the store opened (set by the opener). */
  setAddedAtOpen(mb: number): void { this.o.addedAtOpenMb = mb; }

  private drainPart(part: StorePart): void {
    this.migrated[part] = { at: 0, ok: true, counts: {} };
    this.drain();
    if (this.broken) throw new Error(this.broken);
  }

  /** A chain the store has already must be the start of the file's: compare the hash of its last row. */
  private prefixCheck(part: StorePart, rep: MigrationReport): void {
    const check = (stream: string, expected: (seq: number) => string | undefined) => {
      const last = this.kv.chainLast(stream);
      if (!last.seq) return;
      const want = expected(last.seq);
      if (want !== last.hash) rep.problems.push(`the store's chain ${stream} is not the start of the file's (row ${last.seq} differs): move the store directory aside to copy again`);
    };
    if (part === 'knowledge') for (const h of HIST) check(h.stream, (seq) => this.histHashAt(h, seq));
    if (part === 'audit') check('audit', (seq) => { const r = this.one('SELECT hash FROM audit WHERE seq = ?', seq); return r ? String(r.hash) : undefined; });
  }

  /** The hash the n-th history row has in its chain, computed from the file. */
  private histHashAt(h: HistSpec, n: number): string | undefined {
    let prev = GENESIS, seq = 0;
    for (const r of this.db.prepare(`SELECT * FROM ${h.table} ORDER BY id LIMIT ?`).iterate(n) as Iterable<Row>) {
      const x = h.row(r);
      seq++;
      prev = chainHash({ seq, at: x.at, task: null, actor: x.actor, kind: x.kind, data: x.data, prev });
    }
    return seq === n ? prev : undefined;
  }

  private copy(part: StorePart, rep: MigrationReport): void {
    if (part === 'knowledge') {
      this.prefixCheck(part, rep);
      if (rep.problems.length) throw new Error(rep.problems.join('; '));
      this.kv.dropCollection('rec.facts');
      this.kv.dropCollection('rec.learned');
      for (const [tbl, table] of [['kf', 'knowledge_facts'], ['kl', 'knowledge_learned']] as const) {
        const ids = this.q(`SELECT id FROM ${table} ORDER BY id`).map((r) => Number(r.id));
        this.putRows(tbl, ids);
      }
      this.histLast.clear();
      for (const h of HIST) {
        // continue after the rows the chain has (checked above to be the file's first rows)
        const have = this.kv.chainLast(h.stream).seq;
        const nth = have ? this.one(`SELECT id FROM ${h.table} ORDER BY id LIMIT 1 OFFSET ?`, have - 1) : undefined;
        this.histLast.set(h.stream, nth ? Number(nth.id) : 0);
        this.followHist(h);
      }
      this.db.exec("DELETE FROM store_outbox WHERE tbl IN ('kf', 'kl')");
      const top = Number(this.one("SELECT seq FROM sqlite_sequence WHERE name = 'store_outbox'")?.seq ?? 0);
      this.kv.cacheSet('mirror:outbox:records', String(top));
    } else if (part === 'spend') {
      // counters are set to the file's values (an add of the difference), so a run cut short is simply run again
      const want = this.counterTargets();
      const items: { name: string; delta: number }[] = [];
      for (const [name, v] of want) { const d = v - this.kv.counterGet(name); if (d) items.push({ name, delta: d }); }
      this.db.exec("DELETE FROM store_outbox WHERE tbl IN ('sp', 'qt')");
      const top = Number(this.one("SELECT seq FROM sqlite_sequence WHERE name = 'store_outbox'")?.seq ?? 0);
      const cur = this.kv.counterGet('mirror:outbox:counters');
      if (top !== cur) items.push({ name: 'mirror:outbox:counters', delta: top - cur });
      for (let i = 0; i < items.length; i += 5000) { const r = this.kv.counterAdd(items.slice(i, i + 5000)); if (!r.ok) throw new Error('a counter add was refused'); }
    } else {
      this.prefixCheck(part, rep);
      if (rep.problems.length) throw new Error(rep.problems.join('; '));
      this.followAudit();
    }
  }

  /** What every counter must be, from the file: spend per task and per day, quota tokens and times. */
  private counterTargets(): Map<string, number> {
    const want = new Map<string, number>();
    const add = (k: string, v: number) => want.set(k, (want.get(k) ?? 0) + v);
    for (const r of this.q('SELECT task, day, usd FROM spend')) { const m = Math.round(Number(r.usd) * MICRO); add(`spend:task:${String(r.task)}`, m); add(`spend:day:${String(r.day)}`, m); }
    for (const r of this.q('SELECT name, tokens, updated FROM quota')) { add(`quota:${String(r.name)}:tokens`, Math.round(Number(r.tokens) * MICRO)); add(`quota:${String(r.name)}:at`, Number(r.updated)); }
    return want;
  }

  /** Counts, hashes and sample searches of both sides of one part; problems are added to the report. */
  verify(part: StorePart, rep: MigrationReport, dryRun = false): void {
    const cmp = (name: string, sqlite: number, store: number) => { rep.counts[name] = { sqlite, store }; if (!dryRun && sqlite !== store) rep.problems.push(`${name}: ${sqlite} in SQLite, ${store} in the store`); };
    const cmpHash = (name: string, sqlite: string, store: string) => { rep.hashes[name] = { sqlite, store }; if (!dryRun && sqlite !== store) rep.problems.push(`${name}: the contents differ`); };
    if (part === 'knowledge') {
      for (const [coll, table] of [['rec.facts', 'knowledge_facts'], ['rec.learned', 'knowledge_learned']] as const) {
        const rows = this.q(`SELECT * FROM ${table} ORDER BY id`);
        const ids = this.kv.ids(coll).sort((a, b) => a - b);
        cmp(table, rows.length, ids.length);
        cmpHash(table, sha256(rows.map((r) => canonicalJson(r)).join('\n')), sha256(this.kv.getBodies(coll, ids).join('\n')));
      }
      for (const h of HIST) {
        const n = Number(this.one(`SELECT COUNT(*) AS n FROM ${h.table}`)!.n);
        const last = this.kv.chainLast(h.stream);
        cmp(h.table, n, last.seq);
        cmpHash(h.table, this.histHashAt(h, n) ?? GENESIS, last.seq ? last.hash : GENESIS);
        const v = this.kv.chainVerify(h.stream);
        if (!dryRun && !v.ok) rep.problems.push(`chain ${h.stream}: ${v.reason ?? 'broken'} at row ${v.brokenAt}`);
      }
      if (!dryRun) rep.searches = this.sampleSearches(20);
    } else if (part === 'spend') {
      const want = this.counterTargets();
      const lines = (get: (k: string, v: number) => number) => [...want.keys()].sort().map((k) => `${k}=${get(k, want.get(k)!)}`).join('\n');
      cmp('counters', want.size, [...want.keys()].filter((k) => this.kv.counterGet(k) === want.get(k)).length);
      cmpHash('counters', sha256(lines((_k, v) => v)), sha256(lines((k) => this.kv.counterGet(k))));
    } else {
      const top = this.one('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1');
      const last = this.kv.chainLast('audit');
      cmp('audit', Number(top?.seq ?? 0), last.seq);
      cmpHash('audit', top ? String(top.hash) : GENESIS, last.seq ? last.hash : GENESIS);
      if (!dryRun) { const v = this.kv.chainVerify('audit'); if (!v.ok) rep.problems.push(`chain audit: ${v.reason ?? 'broken'} at row ${v.brokenAt}`); }
    }
  }

  /** N confirmed facts' own words asked of both text indexes: the same facts must come back (as a set: ties may order differently). */
  private sampleSearches(n: number): NonNullable<MigrationReport['searches']> {
    const facts = this.q("SELECT id, workspace, text FROM knowledge_facts WHERE status = 'confirmed' ORDER BY id");
    const out = { compared: 0, same: 0, differ: [] as string[] };
    if (!facts.length) return out;
    const step = Math.max(1, Math.floor(facts.length / n));
    for (let i = 0; i < facts.length && out.compared < n; i += step) {
      const f = facts[i]!;
      const words = String(f.text).split(/\s+/).slice(0, 5).join(' ');
      const ws = String(f.workspace);
      const a = this.ftsFacts(ws, words, 5);
      const b = this.storeFacts(ws, words, 5);
      out.compared++;
      if (sameSet(a, b)) out.same++; else out.differ.push(`F${String(f.id)}`);
    }
    return out;
  }

  /** SQLite's text ranking of confirmed facts (no node filter): ids. */
  ftsFacts(ws: string, text: string, k: number): number[] {
    const fts = ftsQuery(text);
    if (!fts) return [];
    return this.q(`SELECT f.id FROM knowledge_facts_fts JOIN knowledge_facts f ON f.id = knowledge_facts_fts.rowid
      WHERE knowledge_facts_fts MATCH ? AND f.workspace = ? AND f.status = 'confirmed' ORDER BY bm25(knowledge_facts_fts), f.id LIMIT ?`, fts, ws, k).map((r) => Number(r.id));
  }
  /** The store's text ranking of the same: ids. */
  storeFacts(ws: string, text: string, k: number): number[] {
    const terms = this.fts.query(text);
    if (!terms.length) return [];
    return this.kv.search('rec.facts', { terms, k, filters: { ws, status: 'confirmed' } }).map((h) => h.id);
  }

  // ---------------------------------------------------------------- reading from the store (the shadow side)
  private rows(coll: string, ws: string): Row[] {
    return this.kv.getBodies(coll, this.kv.list(coll, { field: 'ws', eq: ws, limit: 1_000_000 })).map((b) => JSON.parse(b) as Row);
  }
  factRow(id: number): Row | undefined { const d = this.kv.getBodies('rec.facts', [id])[0]; return d ? (JSON.parse(d) as Row) : undefined; }
  factRows(ws: string): Row[] { return this.rows('rec.facts', ws).sort((a, b) => Number(a.id) - Number(b.id)); }
  learnedRow(id: number): Row | undefined { const d = this.kv.getBodies('rec.learned', [id])[0]; return d ? (JSON.parse(d) as Row) : undefined; }
  learnedRows(ws: string): Row[] { return this.rows('rec.learned', ws).sort((a, b) => Number(a.id) - Number(b.id)); }
  learnedByKey(ws: string, key: string): Row | undefined {
    const ids = this.kv.list('rec.learned', { field: 'key', eq: key, limit: 1000 });
    return this.kv.getBodies('rec.learned', ids).map((b) => JSON.parse(b) as Row).find((r) => String(r.workspace) === ws);
  }
  /** History rows of one fact or one learned item, from its chain. */
  histOf(stream: 'knowledge.facts' | 'knowledge.learned', id: number): Record<string, unknown>[] {
    const key = stream === 'knowledge.facts' ? 'fact' : 'item';
    const out: Record<string, unknown>[] = [];
    const n = this.kv.chainLast(stream).seq;
    for (let from = 1; from <= n; from += 2000) {
      for (const r of this.kv.chainRead(stream, from, 2000)) {
        const d = JSON.parse(r.data) as Record<string, unknown>;
        if (d[key] === id) out.push({ at: r.at, by: r.actor, action: r.kind.slice(r.kind.indexOf('.') + 1), ...d });
      }
    }
    return out;
  }
  counter(name: string): number { return this.kv.counterGet(name); }
  auditTail(n: number): EmbeddedChainRow[] {
    const last = this.kv.chainLast('audit').seq;
    return last ? this.kv.chainRead('audit', Math.max(1, last - n + 1), n) : [];
  }
  auditFrom(from: number, limit: number): EmbeddedChainRow[] { return this.kv.chainRead('audit', from, limit); }

  // ---------------------------------------------------------------- shadow reads
  /** Is this part followed and in step now (copied, not broken)? */
  live(part: StorePart): boolean { return this.parts.has(part) && !this.broken && !!this.migrated[part]?.ok; }

  /**
   * Compares SQLite's answer with the store's. At most one comparison per kind every shadowMs (default 2 s), so a hot
   * read costs the store's read now and then, not every time. The store's side runs after the outbox is applied.
   */
  compare(part: StorePart, kind: string, key: string, sqlite: () => unknown, store: () => unknown): void {
    if (!this.live(part)) return;
    const now = this.now();
    if (this.shadowMs > 0 && now - (this.lastShadow.get(kind) ?? -Infinity) < this.shadowMs) return;
    this.lastShadow.set(kind, now);
    this.drain();
    if (this.broken) return;
    const a = sqlite();
    let b: unknown;
    try { b = store(); } catch (e) { this.fail(e); return; }
    const k = (this.shadow.byKind[kind] ??= { compared: 0, diffs: 0 });
    this.shadow.compared++;
    k.compared++;
    if (canonicalJson(a) !== canonicalJson(b)) { k.diffs++; this.noteDiff(kind, key); }
    this.shadowDirty = true;
  }

  /** A search asked of both text rankings (informational). */
  compareSearch(ws: string, text: string, k: number): void {
    if (!this.live('knowledge')) return;
    const now = this.now();
    if (this.shadowMs > 0 && now - (this.lastShadow.get('search') ?? -Infinity) < this.shadowMs) return;
    this.lastShadow.set('search', now);
    try {
      this.drain();
      const a = this.ftsFacts(ws, text, k), b = this.storeFacts(ws, text, k);
      this.searches.compared++;
      if (sameSet(a, b)) this.searches.same++;
    } catch (e) { this.fail(e); }
  }

  health(): StoreHealth {
    const st = (() => { try { return this.kv.stats(); } catch { return undefined; } })();
    let snap: number | null = null;
    try { snap = Math.round((Date.now() - statSync(join(this.o.dir, 'snapshot')).mtimeMs) / 1000); } catch { /* none yet */ }
    const clean = this.shadow.lastDiffAt ?? Math.max(...Object.values(this.migrated).map((m) => m?.at ?? 0), this.shadow.since);
    return {
      mode: 'dual', parts: [...this.parts], open: !this.broken, ...(this.broken ? { error: this.broken } : {}), errors: this.errors,
      shadow: this.shadow, searches: this.searches, backlog: this.backlog(), ops: this.timings.view(this.now()),
      memory: { addedAtOpenMb: this.o.addedAtOpenMb ?? 0, docs: st?.docs ?? 0, vectors: st?.vectors ?? 0, counters: st?.counters ?? 0, chainRows: st?.chainRows ?? 0, walKb: Math.round((st?.walBytes ?? 0) / 1024) },
      snapshotAgeS: snap, migrated: this.migrated,
      ...(this.evalResult ? { searchEval: this.evalResult } : {}),
      ...(Object.values(this.migrated).some((m) => m?.ok) ? { flipEligibleAt: clean + WEEK } : {}),
      ...(this.parts.has('knowledge') && !this.evalResult?.ok
        ? { flipBlocked: !this.evalResult ? 'the search agreement has not been measured yet' : `search agreement: recall@10 ${this.evalResult.recall} (needs 0.9), cited facts dropped ${this.evalResult.dropped.length} (needs 0)` }
        : {}),
    };
  }
}

export function auditChainRow(r: Row): EmbeddedChainRow {
  return { seq: Number(r.seq), at: Number(r.at), task: r.task == null ? null : String(r.task), actor: String(r.actor), kind: String(r.kind), data: String(r.data), prev: String(r.prev), hash: String(r.hash) };
}

const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((x) => b.includes(x));

/** The FTS5 query of a text, as the knowledge store makes it (any of its words). */
