/**
 * Every table of a SQLite file as rows in the store (ADR docs/adr/0001-store-record.md): the parts `rows` (state.db)
 * and `config` (config.db) of the double write (DOP_STORE_DUAL), and the layout the record mode reads at start.
 *
 * The other parts of the double write (store-mirror.ts) each keep one area in a shape made for it (vectors, chains,
 * counters, key sets). These two keep the file itself: one collection per table (`row.t.<table>`, `cfg.t.<table>`),
 * one record per row, its body the row as canonical JSON (every value typed exactly: text, integer, real, blob, null).
 * A record's id is the row's INTEGER PRIMARY KEY, or 52 bits of the SHA-256 of its primary key (tables without one,
 * WITHOUT ROWID tables); a collision of two keys shows as a count that differs in the verify. The schema (every
 * CREATE statement and the user_version) is kept beside the rows (`row.m`), so the file can be made again from the
 * store alone: `dop admin store export-sqlite`. FTS5 tables are not kept: their rows are made again from the tables
 * they index (knowledge_facts, knowledge_chunks) when the file is made.
 *
 * How the two stay in step: triggers on every table write the key of each changed row into `rec_outbox` in the same
 * transaction as the change, whoever writes the file; the process that holds the store applies the outbox after its
 * own writes and every 30 seconds: each key's row as it is now (put) or gone (delete), with the outbox id reached, in
 * one store transaction of at most 500 operations. Applying is idempotent (a row is written as it is now, not as it
 * changed), so an outbox applied twice after a crash changes nothing.
 *
 * Compared side by side: at the copy (every row), at every start (every row), every 5 minutes a sample of rows from
 * every table, and on demand (`dop admin store verify-rows`). Differences are counted and shown in Health.
 *
 * Fail safe in the double write: a failure of the store never fails a SQLite write. The cluster away is a pause (tried
 * again every 30 s, the outbox keeps every key meanwhile); any other failure stops this part until dop starts again.
 */
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { canonicalJson } from './hash.js';
import type { KurwaStore, KurwaTxnOp } from './kurwa.js';
import { isUnavailable } from './kurwa-cluster.js';

export type RowPart = 'rows' | 'config';
export const ROW_PARTS: readonly RowPart[] = ['rows', 'config'];
/** The collection prefix of each part: `<prefix>.t.<table>` the rows, `<prefix>.m` the schema (id 1) and the outbox mark (id 2). */
export const ROW_PREFIX: Record<RowPart, string> = { rows: 'row', config: 'cfg' };
/** The format of the records; a store copied in another one is copied again. */
export const ROWS_FORMAT = 1;
/** Rows of the FTS5 tables, made again from the tables they index (their writers keep them equal: knowledge.ts). */
export const FTS_REBUILD: Record<string, string> = {
  knowledge_facts_fts: 'INSERT INTO knowledge_facts_fts (rowid, text) SELECT id, text FROM knowledge_facts',
  knowledge_chunks_fts: 'INSERT INTO knowledge_chunks_fts (rowid, heading, text) SELECT id, heading, text FROM knowledge_chunks',
};

const OPS_PER_TXN = 500;
const SAMPLE_EVERY = 5 * 60_000;
const SAMPLE_ROWS = 3;

type Row = Record<string, SQLInputValue>;

/** The parts named in DOP_STORE_DUAL that this module keeps (the double write on); the others are store-mirror's. */
export function rowParts(env: NodeJS.ProcessEnv = process.env): Set<RowPart> {
  if (env.DOP_STORE !== 'kurwa-dual' && env.DOP_STORE !== 'kurwa-cluster-dual') return new Set();
  return new Set((env.DOP_STORE_DUAL ?? '').split(',').map((x) => x.trim()).filter((x): x is RowPart => (ROW_PARTS as readonly string[]).includes(x)));
}

export interface RowTable {
  name: string;
  cols: string[];
  /** The primary key's columns, in key order. */
  pk: string[];
  /** int: the INTEGER PRIMARY KEY is the record id; hash: 52 bits of the key's SHA-256; rowid: a table without a key. */
  id: 'int' | 'hash' | 'rowid';
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Tables never kept: SQLite's own, the double write's own. */
const OWN = /^(sqlite_|rec_outbox$|rec_sync$|store_outbox$|store_sync$)/;

/** The tables of a file that are kept, with how their rows are keyed. FTS5 tables and their shadow tables are not. */
export function rowTables(db: DatabaseSync): RowTable[] {
  const objs = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string; sql: string | null }[];
  const virtual = objs.filter((o) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(o.sql ?? '')).map((o) => o.name);
  const out: RowTable[] = [];
  for (const o of objs) {
    if (OWN.test(o.name) || virtual.includes(o.name) || virtual.some((v) => o.name.startsWith(`${v}_`))) continue;
    if (!IDENT.test(o.name)) throw new Error(`table "${o.name}": not a plain name, it cannot be kept in the store`);
    const info = db.prepare(`PRAGMA table_info("${o.name}")`).all() as { name: string; type: string; pk: number }[];
    const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const noRowid = /WITHOUT\s+ROWID\s*$/i.test((o.sql ?? '').trim());
    const id: RowTable['id'] = pk.length === 1 && /^INTEGER$/i.test(pk[0]!.type) && !noRowid ? 'int' : pk.length ? 'hash' : 'rowid';
    for (const c of info) if (!IDENT.test(c.name)) throw new Error(`column ${o.name}.${c.name}: not a plain name`);
    out.push({ name: o.name, cols: info.map((c) => c.name), pk: pk.map((c) => c.name), id });
  }
  return out;
}

/** The record id of a key that is not an integer: 52 bits of the SHA-256 of the key as canonical JSON (never 0). */
export function hashId(key: unknown[]): number {
  return parseInt(createHash('sha256').update(canonicalJson(key)).digest('hex').slice(0, 13), 16) + 1;
}

/** The select list that reads each value exactly (text and blobs as bytes: a text with a NUL is not cut). */
function selectList(t: RowTable): string {
  const cells = t.cols.map((c, i) => `typeof("${c}") AS t${i}, CASE WHEN typeof("${c}") IN ('text', 'blob') THEN CAST("${c}" AS BLOB) ELSE "${c}" END AS v${i}`);
  if (t.id === 'rowid') cells.push('rowid AS r_');
  return cells.join(', ');
}

/** One value of a row as kept: text, number, null; a blob as { $b: base64 }; a real that is whole as { $r: n }. */
function cell(type: unknown, v: unknown): unknown {
  switch (type) {
    case 'null': return null;
    case 'text': return Buffer.from(v as Uint8Array).toString('utf8');
    case 'blob': return { $b: Buffer.from(v as Uint8Array).toString('base64') };
    case 'real': return Number.isInteger(v) ? { $r: v } : v;
    default: return typeof v === 'bigint' ? Number(v) : v;
  }
}
/** The value back for SQLite. */
export function uncell(v: unknown): SQLInputValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    const o = v as { $b?: string; $r?: number };
    if (typeof o.$b === 'string') return Buffer.from(o.$b, 'base64');
    if (typeof o.$r === 'number') return o.$r;
  }
  return v as SQLInputValue;
}

/** A row as its record: id and body. */
function encode(t: RowTable, r: Row): { id: number; body: string } {
  const o: Record<string, unknown> = {};
  t.cols.forEach((c, i) => { o[c] = cell(r[`t${i}`], r[`v${i}`]); });
  const id = t.id === 'int' ? Number(o[t.pk[0]!]) : t.id === 'rowid' ? Number(r.r_) : hashId(t.pk.map((c) => o[c]));
  if (t.id === 'rowid') o.$rowid = id;
  return { id, body: canonicalJson(o) };
}

/** Every row of a table as records, by id. */
export function tableRecords(db: DatabaseSync, t: RowTable): Map<number, string> {
  const out = new Map<number, string>();
  for (const r of db.prepare(`SELECT ${selectList(t)} FROM "${t.name}"`).all() as Row[]) {
    const e = encode(t, r);
    out.set(e.id, e.body);
  }
  return out;
}

/** The rows of some keys (outbox entries: an integer id, or the key as a JSON array), by id; a key not found: undefined. */
function rowsByKeys(db: DatabaseSync, t: RowTable, keys: { rid?: number; k?: string }[]): Map<number, string | undefined> {
  const out = new Map<number, string | undefined>();
  if (t.id !== 'hash') {
    const col = t.id === 'int' ? `"${t.pk[0]}"` : 'rowid';
    const ids = [...new Set(keys.map((x) => Number(x.rid)))];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      for (const id of part) out.set(id, undefined);
      for (const r of db.prepare(`SELECT ${selectList(t)} FROM "${t.name}" WHERE ${col} IN (${part.map(() => '?').join(',')})`).all(...part) as Row[]) {
        const e = encode(t, r);
        out.set(e.id, e.body);
      }
    }
    return out;
  }
  const st = db.prepare(`SELECT ${selectList(t)} FROM "${t.name}" WHERE ${t.pk.map((c) => `"${c}" IS ?`).join(' AND ')}`);
  for (const x of keys) {
    const key = JSON.parse(String(x.k)) as SQLInputValue[];
    const id = hashId(key);
    const r = st.get(...key) as Row | undefined;
    out.set(id, r ? encode(t, r).body : undefined);
  }
  return out;
}

/** The schema of a file as kept beside its rows: every CREATE statement that is not the double write's, in order. */
export interface RowSchema {
  format: number;
  part: RowPart;
  token: string;
  /** PRAGMA user_version of the file. */
  userVersion: number;
  objects: { type: string; name: string; tbl: string; sql: string }[];
  tables: RowTable[];
  /** A digest of the tables and their keying: another one is copied again. */
  sig: string;
  at: number;
  counts: Record<string, number>;
}

export function schemaOf(db: DatabaseSync, tables: RowTable[]): Omit<RowSchema, 'part' | 'token' | 'at' | 'counts'> {
  const objects = (db.prepare("SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid").all() as RowSchema['objects'])
    .filter((o) => !OWN.test(o.name) && !(o.type === 'trigger' && /^(rec_|store_)/.test(o.name)) && !(o.type === 'table' && /^(rec_|store_)(outbox|sync)$/.test(o.name)))
    // the FTS5 shadow tables are made by their virtual table
    .filter((o) => !(o.type === 'table' && !/^\s*CREATE\s+VIRTUAL/i.test(o.sql) && Object.keys(FTS_REBUILD).concat(virtualNames(db)).some((v) => o.name.startsWith(`${v}_`))));
  const userVersion = Number((db.prepare('PRAGMA user_version').get() as Row).user_version);
  const sig = createHash('sha256').update(canonicalJson({ format: ROWS_FORMAT, tables })).digest('hex').slice(0, 16);
  return { format: ROWS_FORMAT, userVersion, objects, tables, sig };
}
function virtualNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'").all() as { name: string }[]).map((r) => r.name);
}

const OUTBOX = `
  CREATE TABLE IF NOT EXISTS rec_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, rid INTEGER, k TEXT);
  CREATE TABLE IF NOT EXISTS rec_sync (part TEXT PRIMARY KEY, token TEXT NOT NULL, sig TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;`;

function triggerSql(t: RowTable): string[] {
  const key = (w: 'NEW' | 'OLD') => (t.id === 'hash' ? `(tbl, k) VALUES ('${t.name}', json_array(${t.pk.map((c) => `${w}."${c}"`).join(', ')}))` : `(tbl, rid) VALUES ('${t.name}', ${w}.${t.id === 'int' ? `"${t.pk[0]}"` : 'rowid'})`);
  return [
    `CREATE TRIGGER IF NOT EXISTS rec_${t.name}_i AFTER INSERT ON "${t.name}" BEGIN INSERT INTO rec_outbox ${key('NEW')}; END`,
    `CREATE TRIGGER IF NOT EXISTS rec_${t.name}_u AFTER UPDATE ON "${t.name}" BEGIN INSERT INTO rec_outbox ${key('OLD')}; INSERT INTO rec_outbox ${key('NEW')}; END`,
    `CREATE TRIGGER IF NOT EXISTS rec_${t.name}_d AFTER DELETE ON "${t.name}" BEGIN INSERT INTO rec_outbox ${key('OLD')}; END`,
  ];
}

/** The part off: its triggers, outbox and sync record go; the next switch-on copies again. */
export function removeRows(db: DatabaseSync, part: RowPart): void {
  for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'rec\\_%' ESCAPE '\\'").all() as { name: string }[]) db.exec(`DROP TRIGGER IF EXISTS "${r.name}"`);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'rec_sync'").get()) db.prepare('DELETE FROM rec_sync WHERE part = ?').run(part);
  db.exec('DROP TABLE IF EXISTS rec_outbox');
}

export interface RowsVerify { at: number; ok: boolean; tables: number; rows: number; ms: number; problems: string[] }
export interface RowsHealth {
  part: RowPart;
  open: boolean;
  /** Why it is not written now (paused: the cluster away; broken: until dop starts again). */
  error?: string;
  paused?: { since: number; why: string };
  tables: number;
  rows: number;
  copiedAt?: number;
  backlog: number;
  applied: number;
  lastApplyAt?: number;
  errors: number;
  verify?: RowsVerify;
  /** The rows compared every 5 minutes, and how many differed. */
  sample: { compared: number; diffs: number; lastDiffAt?: number; recent: { at: number; table: string; id: number }[] };
}

export interface RowsReport {
  part: RowPart;
  dryRun: boolean;
  result: 'copied' | 'already' | 'would copy' | 'failed';
  counts: Record<string, { sqlite: number; store: number }>;
  hashes: Record<string, { sqlite: string; store: string }>;
  ok: boolean;
  problems: string[];
  ms: number;
  at: number;
}

/** The store calls this part needs: records and transactions (a store module of step 0 or newer). */
type RowKv = Pick<KurwaStore, 'get' | 'getBodies' | 'ids' | 'count' | 'dropCollection'> & Required<Pick<KurwaStore, 'txn'>> & Pick<KurwaStore, 'schemaSet' | 'schema'>;

export class RowMirror {
  private broken?: string;
  private paused?: { since: number; at: number; why: string };
  private errors = 0;
  private applied = 0;
  private lastApplyAt?: number;
  private copied?: { at: number; tables: number; rows: number };
  private tables: RowTable[] = [];
  private byName = new Map<string, RowTable>();
  private verified?: RowsVerify;
  private sampleAt = 0;
  private readonly sample: RowsHealth['sample'] = { compared: 0, diffs: 0, recent: [] };
  private readonly now: () => number;
  /** PRAGMA schema_version when the tables were last read: a table made later (another store's) is copied then. */
  private schemaVer = -1;
  readonly prefix: string;

  constructor(readonly db: DatabaseSync, private readonly kv: KurwaStore, readonly part: RowPart, private readonly o: {
    now?: () => number; log?: (s: string) => void; cluster?: boolean; resumeMs?: number;
    /** Keep the bodies on disk (a store module with `coldBodies`): the replicas' memory holds the index only. */
    cold?: boolean;
  } = {}) {
    this.now = o.now ?? Date.now;
    this.prefix = ROW_PREFIX[part];
    if (typeof kv.txn !== 'function') throw new Error(`part ${part}: this store module has no transactions (step 0); use a newer one`);
  }

  private get store(): RowKv { return this.kv as RowKv; }
  coll(table: string): string { return `${this.prefix}.t.${table}`; }
  get meta(): string { return `${this.prefix}.m`; }

  private q(sql: string, ...p: SQLInputValue[]): Row[] { return this.db.prepare(sql).all(...p) as Row[]; }
  private one(sql: string, ...p: SQLInputValue[]): Row | undefined { return this.db.prepare(sql).get(...p) as Row | undefined; }

  private fail(e: unknown): void {
    const msg = String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);
    if (this.o.cluster && isUnavailable(e)) {
      const now = this.now();
      if (!this.paused) { this.paused = { since: now, at: now, why: msg }; this.o.log?.(`dop: part ${this.part} waits for the store cluster (${msg}); the outbox keeps every change`); }
      else { this.paused.at = now; this.paused.why = msg; }
      return;
    }
    this.errors++;
    this.broken = `part ${this.part}: the store failed: ${msg}; it is not written until dop starts again (SQLite is complete)`;
    this.o.log?.(`dop: ${this.broken}`);
  }
  /** A pause is over when its time is (the next call tries the cluster again). */
  private waiting(): boolean {
    if (!this.paused) return false;
    if (this.now() - this.paused.at < (this.o.resumeMs ?? 30_000)) return true;
    this.paused = undefined;
    return false;
  }

  /** The schema the store holds, or none. */
  storedSchema(): RowSchema | undefined {
    const r = this.store.get(this.meta, 1);
    return r ? (JSON.parse(r.body) as RowSchema) : undefined;
  }

  /** At start: copy when the store does not hold this file's rows (or in another layout), else verify every row. */
  migrate(o: { dryRun?: boolean; force?: boolean } = {}): RowsReport {
    const t0 = Date.now();
    const rep: RowsReport = { part: this.part, dryRun: !!o.dryRun, result: 'failed', counts: {}, hashes: {}, ok: false, problems: [], ms: 0, at: this.now() };
    try {
      this.tables = rowTables(this.db);
      this.byName = new Map(this.tables.map((t) => [t.name, t]));
      const sig = schemaOf(this.db, this.tables).sig;
      const hasSync = !!this.one("SELECT 1 FROM sqlite_master WHERE name = 'rec_sync'");
      const mine = hasSync ? this.one('SELECT token, sig FROM rec_sync WHERE part = ?', this.part) : undefined;
      const theirs = this.storedSchema();
      const same = !!mine && !!theirs && theirs.token === String(mine.token) && theirs.sig === sig && String(mine.sig) === sig && !o.force;
      const triggers = this.tables.every((t) => !!this.one("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?", `rec_${t.name}_i`));
      if (o.dryRun) {
        this.compareAll(rep);
        rep.result = 'would copy';
      } else if (same && triggers) {
        this.schemaVer = this.schemaVersion();
        this.sampleAt = this.now();
        this.drain();
        if (this.broken) throw new Error(this.broken);
        this.compareAll(rep);
        rep.result = 'already';
        this.copied = { at: theirs!.at, tables: this.tables.length, rows: Object.values(rep.counts).reduce((a, c) => a + c.sqlite, 0) };
        if (rep.problems.length) {
          this.o.log?.(`dop: part ${this.part}: the store differs from the file (${rep.problems.slice(0, 3).join('; ')}); copying it again`);
          rep.problems = []; rep.counts = {}; rep.hashes = {};
          this.copy(rep);
        }
      } else {
        this.copy(rep);
      }
    } catch (e) {
      rep.problems.push(String((e as Error).message).split('\n')[0]!.slice(0, 500));
      if (!o.dryRun) this.fail(e);
    }
    rep.ok = !rep.problems.length && rep.result !== 'failed';
    if (!rep.ok && !rep.dryRun) rep.result = 'failed';
    if (!rep.dryRun) this.schemaVer = this.schemaVersion();
    rep.ms = Date.now() - t0;
    if (!rep.dryRun) this.verified = { at: rep.at, ok: rep.ok, tables: this.tables.length, rows: Object.values(rep.counts).reduce((a, c) => a + c.sqlite, 0), ms: rep.ms, problems: rep.problems.slice(0, 10) };
    return rep;
  }

  /** The copy, in one SQLite write transaction: nothing changes in the file meanwhile, every change after it is in the outbox. */
  private copy(rep: RowsReport): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(OUTBOX);
      for (const r of this.q("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'rec\\_%' ESCAPE '\\'")) this.db.exec(`DROP TRIGGER IF EXISTS "${String(r.name)}"`);
      for (const t of this.tables) for (const s of triggerSql(t)) this.db.exec(s);
      const old = this.storedSchema();
      // tables the store holds that the file no longer has
      for (const t of old?.tables ?? []) if (!this.byName.has(t.name)) this.store.dropCollection(this.coll(t.name));
      const counts: Record<string, number> = {};
      for (const t of this.tables) {
        const coll = this.coll(t.name);
        if (this.o.cold && this.store.schemaSet && !this.store.schema?.(coll)) this.store.schemaSet(coll, { version: 1, coldBodies: true, fieldIndex: false });
        const rows = tableRecords(this.db, t);
        const ops: KurwaTxnOp[] = [];
        for (const id of this.store.ids(coll)) if (!rows.has(id)) ops.push({ delete: coll, id });
        for (const [id, body] of rows) ops.push({ put: coll, record: { id, body } });
        this.write(ops);
        counts[t.name] = rows.size;
      }
      const token = randomUUID();
      const s: RowSchema = { ...schemaOf(this.db, this.tables), part: this.part, token, at: rep.at, counts };
      this.write([{ put: this.meta, record: { id: 1, body: JSON.stringify(s) } }, { put: this.meta, record: { id: 2, body: JSON.stringify({ outbox: 0, at: rep.at }) } }]);
      this.db.exec('DELETE FROM rec_outbox');
      this.compareAll(rep);
      if (rep.problems.length) throw new Error(rep.problems.slice(0, 3).join('; '));
      this.db.prepare('INSERT INTO rec_sync (part, token, sig, at) VALUES (?, ?, ?, ?) ON CONFLICT (part) DO UPDATE SET token = excluded.token, sig = excluded.sig, at = excluded.at').run(this.part, token, s.sig, rep.at);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* gone */ }
      throw e;
    }
    rep.result = 'copied';
    this.copied = { at: rep.at, tables: this.tables.length, rows: Object.values(rep.counts).reduce((a, c) => a + c.sqlite, 0) };
  }

  /** Operations in transactions of at most 500; a refused one is an error (nothing of it was written). */
  private write(ops: KurwaTxnOp[]): void {
    for (let i = 0; i < ops.length; i += OPS_PER_TXN) {
      const r = this.store.txn(ops.slice(i, i + OPS_PER_TXN));
      if (r && r.ok === false) throw new Error(`the store refused a write of part ${this.part}: ${r.failed?.message ?? 'refused'}`);
    }
  }

  /** Every row of every table against the store: counts and a digest each; the first rows that differ named. */
  private compareAll(rep: Pick<RowsReport, 'counts' | 'hashes' | 'problems'>): void {
    for (const t of this.tables) {
      const coll = this.coll(t.name);
      const mine = tableRecords(this.db, t);
      const ids = this.store.ids(coll).sort((a, b) => a - b);
      const bodies: string[] = [];
      for (let i = 0; i < ids.length; i += 2000) bodies.push(...this.store.getBodies(coll, ids.slice(i, i + 2000)));
      const hs = createHash('sha256'), hm = createHash('sha256');
      const bad: number[] = [];
      ids.forEach((id, i) => { hs.update(`${id} ${bodies[i]}\n`); if (mine.get(id) !== bodies[i]) bad.push(id); });
      for (const id of [...mine.keys()].sort((a, b) => a - b)) hm.update(`${id} ${mine.get(id)}\n`);
      const theirs = new Set(ids);
      for (const id of mine.keys()) if (!theirs.has(id)) bad.push(id);
      rep.counts[t.name] = { sqlite: mine.size, store: ids.length };
      rep.hashes[t.name] = { sqlite: hm.digest('hex').slice(0, 16), store: hs.digest('hex').slice(0, 16) };
      if (bad.length) rep.problems.push(`${t.name}: ${bad.length} of ${mine.size} rows differ (first id ${bad[0]})`);
    }
  }

  /** How many changes wait in the outbox. */
  backlog(): number {
    try { return Number(this.one('SELECT count(*) AS n FROM rec_outbox')?.n ?? 0); } catch { return 0; }
  }

  private schemaVersion(): number { return Number(this.one('PRAGMA schema_version')?.schema_version ?? 0); }

  /** Applies the outbox: every changed key's row as it is now. Idempotent. */
  drain(): number {
    if (this.broken || this.schemaVer < 0 || this.waiting()) return 0;
    let n = 0;
    try {
      // a table made (or changed) since the copy: copy again (its rows had no trigger until now)
      if (this.schemaVersion() !== this.schemaVer) {
        const sig = schemaOf(this.db, rowTables(this.db)).sig;
        if (sig !== this.storedSchema()?.sig) {
          const rep = this.migrate({ force: true });
          if (!rep.ok) return 0;
        } else this.schemaVer = this.schemaVersion();
      }
      for (let round = 0; round < 20; round++) {
        const rows = this.q('SELECT id, tbl, rid, k FROM rec_outbox ORDER BY id LIMIT 2000');
        if (!rows.length) break;
        const by = new Map<string, { rid?: number; k?: string }[]>();
        for (const r of rows) {
          const l = by.get(String(r.tbl)) ?? [];
          l.push({ ...(r.rid !== null ? { rid: Number(r.rid) } : {}), ...(r.k !== null ? { k: String(r.k) } : {}) });
          by.set(String(r.tbl), l);
        }
        const ops: KurwaTxnOp[] = [];
        for (const [name, keys] of by) {
          const t = this.byName.get(name);
          if (!t) throw new Error(`the outbox names table ${name}, which this process did not copy (a newer schema): restart dop to copy again`);
          for (const [id, body] of rowsByKeys(this.db, t, keys)) ops.push(body === undefined ? { delete: this.coll(name), id } : { put: this.coll(name), record: { id, body } });
        }
        const last = Number(rows.at(-1)!.id);
        ops.push({ put: this.meta, record: { id: 2, body: JSON.stringify({ outbox: last, at: this.now() }) } });
        this.write(ops);
        this.db.prepare('DELETE FROM rec_outbox WHERE id <= ?').run(last);
        n += rows.length;
        this.applied += rows.length;
        this.lastApplyAt = this.now();
      }
      if (this.now() - this.sampleAt >= SAMPLE_EVERY) this.compareSample();
    } catch (e) { this.fail(e); }
    return n;
  }

  /** A few rows of every table against the store (after the outbox is applied); a difference is looked at twice. */
  compareSample(): void {
    this.sampleAt = this.now();
    for (const t of this.tables) {
      const rows = this.q(`SELECT ${selectList(t)} FROM "${t.name}" ORDER BY random() LIMIT ${SAMPLE_ROWS}`);
      for (const r of rows) {
        const e = encode(t, r);
        this.sample.compared++;
        if (this.store.get(this.coll(t.name), e.id)?.body === e.body) continue;
        // written meanwhile by another process: apply and look again
        this.drainQuiet();
        const again = rowsByKeys(this.db, t, t.id === 'hash' ? [{ k: JSON.stringify(t.pk.map((c) => uncell((JSON.parse(e.body) as Record<string, unknown>)[c]))) }] : [{ rid: e.id }]).get(e.id);
        if (this.store.get(this.coll(t.name), e.id)?.body === again) continue;
        this.sample.diffs++;
        this.sample.lastDiffAt = this.now();
        this.sample.recent.unshift({ at: this.now(), table: t.name, id: e.id });
        this.sample.recent.splice(10);
      }
    }
  }
  private drainQuiet(): void { const s = this.sampleAt; this.sampleAt = this.now(); this.drain(); this.sampleAt = s; }

  /** `dop admin store verify-rows`: every row now. */
  verifyAll(): RowsVerify {
    const t0 = Date.now();
    const rep = { counts: {} as RowsReport['counts'], hashes: {} as RowsReport['hashes'], problems: [] as string[] };
    this.drain();
    this.compareAll(rep);
    this.verified = { at: this.now(), ok: !rep.problems.length, tables: this.tables.length, rows: Object.values(rep.counts).reduce((a, c) => a + c.sqlite, 0), ms: Date.now() - t0, problems: rep.problems.slice(0, 10) };
    return this.verified;
  }

  health(): RowsHealth {
    return {
      part: this.part, open: !this.broken && !this.paused, ...(this.broken ? { error: this.broken } : this.paused ? { error: `waiting for the store cluster: ${this.paused.why}` } : {}),
      ...(this.paused ? { paused: { since: this.paused.since, why: this.paused.why } } : {}),
      tables: this.tables.length, rows: this.copied?.rows ?? 0, ...(this.copied ? { copiedAt: this.copied.at } : {}),
      backlog: this.backlog(), applied: this.applied, ...(this.lastApplyAt ? { lastApplyAt: this.lastApplyAt } : {}), errors: this.errors,
      ...(this.verified ? { verify: this.verified } : {}), sample: { ...this.sample, recent: [...this.sample.recent] },
    };
  }
}

/**
 * `dop admin store export-sqlite`: a SQLite file made from the rows in the store alone (the record mode's way back,
 * and a copy to read offline). The schema as kept, every row, the FTS5 rows made again; written beside `out` and
 * renamed when complete. Returns the counts per table.
 */
export async function exportRows(kv: Pick<KurwaStore, 'get' | 'getBodies' | 'ids'>, prefix: string, out: string): Promise<{ userVersion: number; counts: Record<string, number>; ms: number }> {
  const t0 = Date.now();
  const { DatabaseSync } = await import('node:sqlite');
  const { existsSync, renameSync, rmSync } = await import('node:fs');
  const m = kv.get(`${prefix}.m`, 1);
  if (!m) throw new Error(`the store holds no rows under "${prefix}" (the part was never copied)`);
  const s = JSON.parse(m.body) as RowSchema;
  if (s.format !== ROWS_FORMAT) throw new Error(`the rows under "${prefix}" are in format ${s.format}; this build reads ${ROWS_FORMAT}`);
  const tmp = `${out}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  const db = new DatabaseSync(tmp);
  const counts: Record<string, number> = {};
  try {
    db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    // tables first, rows in, then indexes and triggers (an append-only trigger is no matter for inserts, a unique index checks them)
    for (const o of s.objects) if (o.type === 'table') db.exec(o.sql);
    for (const t of s.tables) {
      const coll = `${prefix}.t.${t.name}`;
      const cols = t.id === 'rowid' ? [...t.cols, 'rowid'] : t.cols;
      const ins = db.prepare(`INSERT INTO "${t.name}" (${cols.map((c) => (c === 'rowid' ? 'rowid' : `"${c}"`)).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
      const ids = kv.ids(coll).sort((a, b) => a - b);
      for (let i = 0; i < ids.length; i += 2000) {
        for (const b of kv.getBodies(coll, ids.slice(i, i + 2000))) {
          const o = JSON.parse(b) as Record<string, unknown>;
          ins.run(...t.cols.map((c) => uncell(o[c])), ...(t.id === 'rowid' ? [Number(o.$rowid)] : []));
        }
      }
      counts[t.name] = ids.length;
    }
    for (const o of s.objects) if (o.type !== 'table') db.exec(o.sql);
    for (const o of s.objects) if (o.type === 'table' && FTS_REBUILD[o.name]) db.exec(FTS_REBUILD[o.name]!);
    db.exec(`PRAGMA user_version = ${Number(s.userVersion)}`);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* gone */ }
    db.close();
    rmSync(tmp, { force: true });
    throw e;
  }
  db.close();
  if (existsSync(out)) rmSync(out, { force: true });
  renameSync(tmp, out);
  return { userVersion: Number(s.userVersion), counts, ms: Date.now() - t0 };
}

/** Two files hold the same rows (the export's round trip): per table, its records' digest. */
export function rowsDigest(db: DatabaseSync): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of rowTables(db)) {
    const m = tableRecords(db, t);
    const h = createHash('sha256');
    for (const id of [...m.keys()].sort((a, b) => a - b)) h.update(`${id} ${m.get(id)}\n`);
    out[t.name] = `${m.size} ${h.digest('hex').slice(0, 16)}`;
  }
  return out;
}

// ---------------------------------------------------------------- one store for state.db and config.db
/** The profile directory of a file, the same name whatever path it was opened by. */
export function dirKey(file: string): string {
  const d = resolve(dirname(file));
  try { return realpathSync(d); } catch { return d; }
}

/** The mirror a profile directory's state store runs (store-mirror.ts), as this module needs it. */
export interface RowsHost {
  readonly kv: KurwaStore;
  attachRows(rm: RowMirror): RowsReport | undefined;
  detachRows(rm: RowMirror): void;
}
const hosts = new Map<string, { host: RowsHost; parts: Set<RowPart>; o: ConstructorParameters<typeof RowMirror>[3] }>();
const waiting = new Map<string, DatabaseSync>();
const attached = new Map<DatabaseSync, { dir: string; rm: RowMirror }>();

/** state.db's mirror runs in `dir`: config.db of the same profile is kept through it (part config). */
export function registerRowsHost(dir: string, host: RowsHost, parts: Set<RowPart>, o: ConstructorParameters<typeof RowMirror>[3] = {}): void {
  hosts.set(dir, { host, parts, o });
  const db = waiting.get(dir);
  if (db && parts.has('config')) { waiting.delete(dir); attach(dir, db); }
}
export function unregisterRowsHost(dir: string, host: RowsHost): void {
  if (hosts.get(dir)?.host !== host) return;
  hosts.delete(dir);
  for (const [db, a] of attached) if (a.dir === dir) attached.delete(db);
}
function attach(dir: string, db: DatabaseSync): void {
  const h = hosts.get(dir)!;
  try {
    const rm = new RowMirror(db, h.host.kv, 'config', h.o);
    attached.set(db, { dir, rm });
    h.host.attachRows(rm);
  } catch (e) { h.o?.log?.(`dop: part config: ${String((e as Error).message).split('\n')[0]}`); }
}
/** config.db opened (part config on): kept now if its profile's state store runs the mirror, else when it does. */
export function attachConfigDb(dir: string, db: DatabaseSync, env: NodeJS.ProcessEnv = process.env): void {
  if (!rowParts(env).has('config')) return;
  if (hosts.get(dir)?.parts.has('config')) attach(dir, db);
  else waiting.set(dir, db);
}
/** config.db written: apply its outbox now. */
export function configWritten(db: DatabaseSync): void { attached.get(db)?.rm.drain(); }
/** config.db closed. */
export function detachConfigDb(dir: string, db: DatabaseSync): void {
  if (waiting.get(dir) === db) waiting.delete(dir);
  const a = attached.get(db);
  if (!a) return;
  try { a.rm.drain(); } catch { /* closing */ }
  hosts.get(a.dir)?.host.detachRows(a.rm);
  attached.delete(db);
}
