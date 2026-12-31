/**
 * The record mode's tables (ADR docs/adr/0001-store-record.md §2.3): every table of the state and the config kept in the
 * store in the rows layout of §2.2 (store-rows.ts: one collection per table, one record per row, the row as canonical
 * JSON with every value typed as SQLite types it), read and written here.
 *
 * - **Values as SQLite keeps them.** A value written is typed by its column's affinity, as SQLite would store the
 *   value node:sqlite binds (a JS number is bound as a double: an INTEGER column keeps a whole one as an integer, a
 *   REAL column keeps a real, a TEXT column a text); a row read back is what node:sqlite would return for it. The records
 *   were first made from SQLite files, and the rules stayed.
 * - **One writer.** A profile's store is written by one process (the cluster's writer lease, the embedded store's
 *   directory lock); a second one opens read only and is refused every write. Every change of a method is one store
 *   transaction (`tx`): all or none. Inserts carry `{absent}`, updates and deletes `{exists}`: a record changed under
 *   this process (another writer, which the lease rules out) fails the transaction instead of being overwritten.
 * - **Small tables in memory** (`cache`): loaded at open, changed only after their transaction committed. Large and
 *   append-only tables (`index`) are read from the store through ordered indexes declared on their records' fields.
 * - **Fail closed.** The store away: a write throws `io`; a write whose outcome is unknown (a timeout) is read back
 *   before the next one, so the memory never runs ahead of, nor behind, the record.
 */
import { randomUUID } from 'node:crypto';
import { canonicalJson } from './hash.js';
import type { KurwaStore, KurwaTxnCond, KurwaTxnOp } from './kurwa.js';
import { isUnavailable } from './kurwa-cluster.js';
import { RECORD_SCHEMA, type RecordColumn, type RecordPart, type RecordTableDef } from './record-schema.js';
import { ROWS_FORMAT, hashId, type RowSchema } from './store-rows.js';
import { columnDefault, planUpgrade, type RecordStep, type RecordUpgrade } from './record-upgrade.js';
import { StateError } from './store.js';

/** A value as node:sqlite returns it. */
export type Cell = string | number | null | Uint8Array;
export type Row = Record<string, Cell>;

type Aff = 'int' | 'text' | 'real' | 'num' | 'blob';
/** SQLite's affinity of a declared type (§3.1 of its datatype rules). */
export function affinity(type: string): Aff {
  const t = type.toUpperCase();
  if (t.includes('INT')) return 'int';
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'text';
  if (t.includes('BLOB') || t === '') return 'blob';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'real';
  return 'num';
}

const NUMERIC = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;
type Stored = { t: 'null' } | { t: 'int' | 'real'; v: number } | { t: 'text'; v: string } | { t: 'blob'; v: Uint8Array };

/** What SQLite stores for a value node:sqlite binds into a column of this affinity. */
function storedOf(aff: Aff, v: unknown): Stored {
  if (v === null || v === undefined) return { t: 'null' };
  if (typeof v === 'boolean') throw new TypeError('a boolean cannot be bound (node:sqlite refuses it too)');
  if (typeof v === 'bigint') v = Number(v);
  if (v instanceof Uint8Array) return { t: 'blob', v };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return Number.isNaN(v) ? { t: 'null' } : { t: 'real', v };
    if (aff === 'int' || aff === 'num') return Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? { t: 'int', v } : { t: 'real', v };
    if (aff === 'text') return { t: 'text', v: realText(v) };
    return { t: 'real', v };
  }
  const s = String(v);
  if ((aff === 'int' || aff === 'num' || aff === 'real') && NUMERIC.test(s)) {
    const n = Number(s);
    if (aff === 'real') return { t: 'real', v: n };
    return Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER && !/[.eE]/.test(s.trim()) ? { t: 'int', v: n } : Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? { t: 'int', v: n } : { t: 'real', v: n };
  }
  return { t: 'text', v: s };
}
/** A double as SQLite writes it as text (`%!.15g`): whole ones keep ".0". */
function realText(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return `${n}.0`;
  const s = n.toPrecision(15);
  return String(Number(s)).replace(/e\+?/, 'e+').replace('e+-', 'e-');
}
/** The kept cell of a stored value (store-rows.ts `cell`). */
function keptOf(s: Stored): unknown {
  switch (s.t) {
    case 'null': return null;
    case 'int': return s.v;
    case 'real': return Number.isInteger(s.v) ? { $r: s.v } : s.v;
    case 'text': return s.v;
    case 'blob': return { $b: Buffer.from(s.v).toString('base64') };
  }
}
/** The value a kept cell reads back as. */
function readOf(k: unknown): Cell {
  if (k === null || k === undefined) return null;
  if (typeof k === 'object') {
    const o = k as { $b?: string; $r?: number };
    if (typeof o.$b === 'string') return Buffer.from(o.$b, 'base64');
    if (typeof o.$r === 'number') return o.$r;
  }
  return k as Cell;
}
const plainOf = (s: Stored): Cell => (s.t === 'null' ? null : s.v);

/** SQLite's order of two values: NULL, numbers, text (bytes), blobs. */
export function cmp(a: Cell | undefined, b: Cell | undefined): number {
  const rank = (v: Cell | undefined) => (v === null || v === undefined ? 0 : typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : 3);
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1) return (a as number) - (b as number);
  if (ra === 2) return Buffer.compare(Buffer.from(a as string), Buffer.from(b as string));
  return Buffer.compare(Buffer.from(a as Uint8Array), Buffer.from(b as Uint8Array));
}

/** How a table is read in the record mode. */
export interface TableUse {
  /** cache: every row in memory; index: read from the store through `indexes`. */
  mode: 'cache' | 'index';
  /** Ordered indexes on the records' fields (index mode): name → columns (integer or text values). */
  indexes?: Record<string, string[]>;
  /** More columns put as fields (for the store's filters in a search). */
  fields?: string[];
  /** The fields are indexed for equality filters (`list`, search filters). */
  fieldIndex?: boolean;
  /** What each record carries besides its body (put again with it when the layout changes); part of the layout's name. */
  extra?: { name: string; of: (row: Row) => RecExtra | undefined };
}

/** What a record carries besides its body (a text index: FTS5's terms; a vector). */
export interface RecExtra { terms?: string[]; text?: string | { weight: number; text: string }[]; vector?: Float32Array | number[] }

/** One table of the record. */
export class RecTable {
  readonly coll: string;
  readonly cols: string[];
  readonly colDefs: Map<string, RecordColumn & { aff: Aff }>;
  /** cache mode: the rows by record id. */
  rows?: Map<number, Row>;
  /** Counts the committed changes of this table (and its reloads): what was derived from it at another count is old. */
  gen = 0;
  /** The largest integer key (or rowid) given out or seen. */
  maxId = 0;
  constructor(readonly db: RecordDb, readonly def: RecordTableDef, readonly use: TableUse) {
    this.coll = `${def.part === 'rows' ? 'row' : 'cfg'}.t.${def.name}`;
    this.cols = def.cols.map((c) => c.name);
    this.colDefs = new Map(def.cols.map((c) => [c.name, { ...c, aff: affinity(c.type) }]));
  }
  get name(): string { return this.def.name; }
  get cached(): boolean { return this.use.mode === 'cache'; }

  /** The record id of a row (its key's values as stored). */
  idOf(row: Row): number {
    const d = this.def;
    if (d.id === 'int') return Number(row[d.pk[0]!]);
    if (d.id === 'rowid') return Number(row.$rowid);
    return hashId(d.pk.map((c) => keptOf(storedOf(this.colDefs.get(c)!.aff, row[c]))));
  }
  /** The record id of a key given as its values, in key order. */
  keyId(key: Cell[]): number {
    const d = this.def;
    if (d.id !== 'hash') return Number(key[0]);
    return hashId(d.pk.map((c, i) => keptOf(storedOf(this.colDefs.get(c)!.aff, key[i]))));
  }

  /** A row as it is stored: every column typed by its affinity, defaults filled, NOT NULL checked. */
  normalize(input: Record<string, unknown>, o: { fill: boolean }): { row: Row; body: string; fields: Record<string, string | number> } {
    const kept: Record<string, unknown> = {};
    const row: Row = {};
    for (const c of this.def.cols) {
      const cd = this.colDefs.get(c.name)!;
      let v = input[c.name];
      if (v === undefined && o.fill) v = columnDefault(c);
      const s = storedOf(cd.aff, v);
      if (s.t === 'null' && c.notnull) throw new Error(`NOT NULL constraint failed: ${this.def.name}.${c.name}`);
      kept[c.name] = keptOf(s);
      row[c.name] = plainOf(s);
    }
    if (this.def.id === 'rowid') { kept.$rowid = Number(input.$rowid); row.$rowid = Number(input.$rowid); }
    const fields: Record<string, string | number> = {};
    for (const cols of [...Object.values(this.use.indexes ?? {}), this.use.fields ?? []]) {
      for (const c of cols) {
        const v = row[c];
        if (typeof v === 'string' || (typeof v === 'number' && Number.isInteger(v))) fields[c] = v;
      }
    }
    return { row, body: canonicalJson(kept), fields };
  }

  /** A body read from the store as a row (a column the record does not have: its default). */
  decode(body: string): Row { return this.decodeObj(JSON.parse(body) as Record<string, unknown>); }
  /** The same from a body already parsed. */
  decodeObj(o: Record<string, unknown>): Row {
    const row: Row = {};
    for (const c of this.def.cols) row[c.name] = c.name in o ? readOf(o[c.name]) : columnDefault(c);
    if (this.def.id === 'rowid') row.$rowid = Number(o.$rowid);
    return row;
  }

  // ---------------------------------------------------------------- reads (they see the open transaction's writes)
  /** A row by record id. */
  getId(id: number): Row | undefined {
    const st = this.db.staged(this)?.get(id);
    if (st !== undefined) return st ?? undefined;
    if (this.rows) return this.rows.get(id);
    const r = this.db.kv.get(this.coll, id);
    return r ? this.decode(r.body) : undefined;
  }
  /** A row by its key's values. */
  get(...key: Cell[]): Row | undefined { return this.getId(this.keyId(key)); }
  /**
   * Every row (cache mode) in SQLite's order of a table scan: the order rows were inserted (rowid order; an integer
   * key is the rowid, loaded in key order); an update keeps a row's place, a replace (`Tx.put`) moves it last. A
   * WITHOUT ROWID table scans in key order: sort with `byKey` where the SQL had no ORDER BY.
   */
  all(): Row[] {
    if (!this.rows) throw new Error(`table ${this.name} is read through its indexes, not whole`);
    const tx = this.db.curTx;
    const st = tx?.staged.get(this);
    if (!st || !st.size) return [...this.rows.values()];
    const m = new Map(this.rows);
    const moved = tx!.replaced.get(this);
    for (const [id, r] of st) {
      if (!r) { m.delete(id); continue; }
      if (moved?.has(id)) m.delete(id);
      m.set(id, r);
    }
    return [...m.values()];
  }
  /** Rows sorted by the table's key (a WITHOUT ROWID table's scan order). */
  byKey(rows: Row[]): Row[] {
    const pk = this.def.pk;
    return [...rows].sort((a, b) => { for (const c of pk) { const x = cmp(a[c]!, b[c]!); if (x) return x; } return 0; });
  }
  /** The rows that match (cache mode). */
  where(pred: (r: Row) => boolean): Row[] { return this.all().filter(pred); }
  /** The rows of an ordered index (index mode), in index order: `prefix` the first values, `gte`/`lte` the next one. */
  range(index: string, q: { prefix?: (string | number)[]; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean } = {}): Row[] {
    if (!this.use.indexes?.[index]) throw new Error(`table ${this.name} has no index ${index}`);
    const kv = this.db.kv;
    const limit = q.limit ?? 1_000_000;
    const iq = { index, ...(q.prefix ? { prefix: q.prefix } : {}), ...(q.gte !== undefined ? { gte: q.gte } : {}), ...(q.lte !== undefined ? { lte: q.lte } : {}), limit, ...(q.desc ? { desc: true } : {}) };
    // the index read and the bodies in one call (one round trip on the cluster)
    if (kv.listIndexJson) return kv.listIndexJson(this.coll, iq).map((o) => this.decodeObj(o as Record<string, unknown>));
    const ids = kv.listIndex!(this.coll, iq);
    const out: Row[] = [];
    for (let i = 0; i < ids.length; i += 1000) {
      const part = ids.slice(i, i + 1000);
      const bodies = kv.getBodies(this.coll, part);
      // getBodies skips a record gone meanwhile: there is no other writer, so the lengths agree
      for (const b of bodies) out.push(this.decode(b));
    }
    return out;
  }
  /** Ids of an ordered index (index mode). */
  rangeIds(index: string, q: { prefix?: (string | number)[]; gte?: string | number; lte?: string | number; limit?: number; desc?: boolean } = {}): number[] {
    return this.db.kv.listIndex!(this.coll, { index, ...(q.prefix ? { prefix: q.prefix } : {}), ...(q.gte !== undefined ? { gte: q.gte } : {}), ...(q.lte !== undefined ? { lte: q.lte } : {}), limit: q.limit ?? 1_000_000, ...(q.desc ? { desc: true } : {}) });
  }
  /** How many rows (cache mode: in memory; index mode: the store's count). */
  count(): number { return this.rows ? this.all().length : this.db.kv.count(this.coll); }
  /** The next integer key (SQLite's max + 1; never one given out before). */
  nextId(): number { return this.maxId + 1; }
}

/** One store transaction being built. */
export class Tx {
  readonly ops: KurwaTxnOp[] = [];
  readonly conds: KurwaTxnCond[] = [];
  /** table → id → the row as it will be (null: deleted). */
  readonly staged = new Map<RecTable, Map<number, Row | null>>();
  /** Rows replaced (INSERT OR REPLACE: a new rowid, the row moves last in a scan). */
  readonly replaced = new Map<RecTable, Set<number>>();
  /** Extra operations (a chain row with the audit row). */
  readonly extra: unknown[] = [];
  /** Run after the commit, in order (caches beyond the tables: aggregates). */
  readonly after: (() => void)[] = [];
  private known = new Map<string, 'present' | 'absent'>();
  constructor(readonly db: RecordDb) {}

  private stage(t: RecTable, id: number, row: Row | null): void {
    let m = this.staged.get(t);
    if (!m) this.staged.set(t, (m = new Map()));
    m.set(id, row);
  }
  /** Is the record there now (as this transaction sees it)? Records the condition that makes the answer hold. */
  private present(t: RecTable, id: number): boolean {
    const st = this.staged.get(t)?.get(id);
    if (st !== undefined) return st !== null;
    const k = `${t.coll}\0${id}`;
    const was = this.known.get(k);
    if (was) return was === 'present';
    const there = t.rows ? t.rows.has(id) : !!this.db.kv.get(t.coll, id);
    this.known.set(k, there ? 'present' : 'absent');
    this.conds.push(there ? { coll: t.coll, id, exists: true } : { coll: t.coll, id, absent: true });
    return there;
  }

  /** INSERT: fails like SQLite on a key that is there (`UNIQUE constraint failed`). Returns the row as stored. */
  insert(t: RecTable, input: Record<string, unknown>, extra?: RecExtra): Row {
    const d = t.def;
    const inp = { ...input };
    if (d.id === 'int' && (inp[d.pk[0]!] === undefined || inp[d.pk[0]!] === null)) inp[d.pk[0]!] = t.nextId();
    if (d.id === 'rowid' && inp.$rowid === undefined) inp.$rowid = t.nextId();
    const n = t.normalize(inp, { fill: true });
    const id = t.idOf(n.row);
    if (this.present(t, id)) throw new Error(`UNIQUE constraint failed: ${d.name}.${d.pk.join(', ')}`);
    this.write(t, id, n, extra);
    return n.row;
  }
  /** INSERT OR REPLACE / an upsert that sets every column: the row as given (missing columns: defaults). */
  put(t: RecTable, input: Record<string, unknown>, extra?: RecExtra): Row {
    const d = t.def;
    const inp = { ...input };
    if (d.id === 'int' && (inp[d.pk[0]!] === undefined || inp[d.pk[0]!] === null)) inp[d.pk[0]!] = t.nextId();
    const n = t.normalize(inp, { fill: true });
    const id = t.idOf(n.row);
    if (this.present(t, id)) {
      let r = this.replaced.get(t);
      if (!r) this.replaced.set(t, (r = new Set()));
      r.add(id);
    }
    this.write(t, id, n, extra);
    return n.row;
  }
  /** UPDATE of one row: `row` as read, `set` the columns changed. Returns the new row. */
  update(t: RecTable, row: Row, set: Record<string, unknown>, extra?: RecExtra): Row {
    const id = t.idOf(row);
    if (!this.present(t, id)) throw new Error(`table ${t.name}: no row ${id} to update`);
    const n = t.normalize({ ...row, ...set }, { fill: false });
    if (t.idOf(n.row) !== id) throw new Error(`table ${t.name}: a key cannot change`);
    this.write(t, id, n, extra);
    return n.row;
  }
  /** DELETE of one row (by the row, or its record id); false: it was not there. */
  delete(t: RecTable, row: Row | number): boolean {
    const id = typeof row === 'number' ? row : t.idOf(row);
    if (!this.present(t, id)) return false;
    this.stage(t, id, null);
    this.ops.push({ delete: t.coll, id });
    return true;
  }
  private write(t: RecTable, id: number, n: { row: Row; body: string; fields: Record<string, string | number> }, extra?: RecExtra): void {
    if (t.def.id === 'int' || t.def.id === 'rowid') t.maxId = Math.max(t.maxId, id);
    this.stage(t, id, n.row);
    this.ops.push({ put: t.coll, record: { id, body: n.body, ...(Object.keys(n.fields).length ? { fields: n.fields } : {}), ...(extra ?? {}) } });
  }
}

/** The whole-file records of a profile (`file.<name>`): JSON files kept in the store (ADR §2.3 Files). */
export const FILE_COLL = 'file.v';

export interface RecordDbOptions {
  /** A second process beside the writer: reads only, every write refused. */
  readOnly?: string;
  /** How each table is read (default: cache). */
  uses?: Record<string, TableUse>;
  log?: (s: string) => void;
  now?: () => number;
  /** Before every write: the writer may still write (the cluster's lease); throws when not. */
  beforeWrite?: () => void;
  /** How long a change whose outcome was lost waits to read it back (15 s; a leader election takes well under it). */
  settleMs?: number;
  /** Called before a record of an older schema is changed (a backup); throws: nothing is changed. */
  beforeUpgrade?: (u: RecordUpgrade) => void;
  /** Another schema than this build's, and its steps (tests). */
  schema?: RecordPart & { tables: RecordTableDef[] };
  steps?: RecordStep[];
  /** Ask the store whether it is there again (the cluster client refuses calls while it found it away). */
  probe?: () => boolean;
}

/** The record of one part (rows: the state; config) of a profile in the store. */
export class RecordDb {
  readonly tables = new Map<string, RecTable>();
  private tx_?: Tx;
  /** A transaction whose outcome is unknown: read back before the next write. */
  private unsure?: Tx;
  private lastSettled = false;
  readonly meta: string;
  /** How many transactions were committed, and the time they took (µs), for Health; `maxUs`: the slowest since the history last looked. */
  readonly stats = { txns: 0, ops: 0, us: 0, maxUs: 0, conflicts: 0, readBacks: 0, failures: 0 };
  readonly defs: RecordPart & { tables: RecordTableDef[] };
  constructor(readonly kv: KurwaStore, readonly part: 'rows' | 'config', private readonly o: RecordDbOptions = {}) {
    if (typeof kv.txn !== 'function' || typeof kv.listIndex !== 'function') throw new StateError('the store module has no transactions or ordered indexes: use a newer one', 'invalid');
    this.defs = o.schema ?? RECORD_SCHEMA[part];
    this.meta = `${part === 'rows' ? 'row' : 'cfg'}.m`;
    for (const d of this.defs.tables) this.tables.set(d.name, new RecTable(this, d, o.uses?.[d.name] ?? { mode: 'cache' }));
  }
  get readOnly(): string | undefined { return this.o.readOnly; }

  t(name: string): RecTable {
    const t = this.tables.get(name);
    if (!t) throw new Error(`no table ${name}`);
    return t;
  }
  staged(t: RecTable): Map<number, Row | null> | undefined { return this.tx_?.staged.get(t); }
  get curTx(): Tx | undefined { return this.tx_; }

  /**
   * Open: the schema as kept (P1's copy, or a fresh one written now), the indexes of the index tables (their records
   * put again with fields once), every cached table loaded. Refuses a record of a newer build.
   */
  /** Counts the opens (a reload after a lease came back): what is derived from the record is read again. */
  epoch = 0;
  open(): { fresh: boolean; rows: number; ms: number } {
    this.epoch++;
    const t0 = Date.now();
    const m = this.kv.get(this.meta, 1);
    let fresh = false;
    let upgrade: RecordUpgrade | undefined;
    if (m) {
      const s = JSON.parse(m.body) as RowSchema;
      if (s.format !== ROWS_FORMAT) throw new StateError(`the record of ${this.part} is in format ${s.format}; this build reads ${ROWS_FORMAT}`, 'invalid');
      if (s.userVersion > this.defs.userVersion) throw new StateError(`the record of ${this.part} was written by a newer dop (schema ${s.userVersion}, this build knows ${this.defs.userVersion}): run the newer build again, or restore a backup taken with this one`, 'invalid');
      upgrade = planUpgrade(this.part, s, this.defs, this.o.steps);
      if (upgrade && this.o.readOnly) throw new StateError(`the record of ${this.part} has schema ${s.userVersion}, this build ${this.defs.userVersion}: the dop that writes it upgrades it at its start; this process only reads`, 'invalid');
      if (upgrade) {
        this.o.beforeUpgrade?.(upgrade);
        for (const n of upgrade.tables) { const t = this.t(n); this.kv.schemaSet?.(t.coll, this.schemaDef(t)); }
      }
    } else {
      if (this.o.readOnly) throw new StateError(`the store holds no record of ${this.part} for this profile yet (the writer makes it at its first start)`, 'not-found');
      fresh = true;
      this.writeSchema();
    }
    if (!this.o.readOnly) this.ensureIndexes();
    let rows = 0;
    for (const t of this.tables.values()) {
      const ids = this.kv.ids(t.coll).sort((a, b) => a - b);
      if (ids.length && (t.def.id === 'int' || t.def.id === 'rowid')) t.maxId = Math.max(t.maxId, ids[ids.length - 1]!);
      if (!t.cached) continue;
      const map = new Map<number, Row>();
      for (let i = 0; i < ids.length; i += 2000) {
        const part = ids.slice(i, i + 2000);
        const bodies = this.kv.getBodies(t.coll, part);
        bodies.forEach((b, j) => map.set(part[j]!, t.decode(b)));
      }
      t.rows = map;
      rows += map.size;
    }
    if (upgrade) {
      for (const step of upgrade.steps) step.run?.(this);
      this.markUpgraded(JSON.parse(m!.body) as RowSchema, upgrade);
    }
    return { fresh, rows, ms: Date.now() - t0 };
  }

  private writeSchema(): void {
    const s: RowSchema = {
      format: ROWS_FORMAT, part: this.part, token: randomUUID(), userVersion: this.defs.userVersion,
      tables: this.defs.tables.map((d) => ({ name: d.name, cols: d.cols.map((c) => c.name), pk: d.pk, id: d.id })), sig: this.defs.sig, at: this.now(), counts: {},
    };
    const ops: KurwaTxnOp[] = [{ put: this.meta, record: { id: 1, body: JSON.stringify(s) } }];
    const r = this.kv.txn!(ops, [{ coll: this.meta, id: 1, absent: true }]);
    if (!r.ok) throw new StateError(`the record of ${this.part} was made by another process meanwhile`, 'conflict');
    for (const t of this.tables.values()) this.kv.schemaSet?.(t.coll, this.schemaDef(t));
  }
  /** The last write of an upgrade: from here on the record has this build's schema. */
  private markUpgraded(had: RowSchema, u: RecordUpgrade): void {
    const s: RowSchema = {
      ...had, userVersion: this.defs.userVersion, sig: this.defs.sig,
      tables: this.defs.tables.map((d) => ({ name: d.name, cols: d.cols.map((c) => c.name), pk: d.pk, id: d.id })),
      upgrades: [...(had.upgrades ?? []), { from: u.from, to: u.to, at: this.now() }].slice(-20),
    };
    const r = this.kv.txn!([{ put: this.meta, record: { id: 1, body: JSON.stringify(s) } }], [{ coll: this.meta, id: 1, exists: true }]);
    if (!r.ok) throw new StateError(`the record of ${this.part} was changed by another process during its upgrade`, 'conflict');
    const added = [...u.tables.map((t) => `table ${t}`), ...u.columns.map((c) => `column ${c}`)];
    this.o.log?.(`dop: the record of ${this.part} is upgraded from schema ${u.from} to ${u.to}${added.length ? ` (new: ${added.slice(0, 8).join(', ')}${added.length > 8 ? `, ${added.length - 8} more` : ''})` : ''}`);
  }
  private schemaDef(t: RecTable): { version: number; coldBodies: boolean; fieldIndex: boolean; indexes?: { name: string; fields: string[] }[] } {
    const idx = Object.entries(t.use.indexes ?? {}).map(([name, fields]) => ({ name, fields }));
    return { version: idx.length || t.use.fields ? 2 : 1, coldBodies: true, fieldIndex: !!t.use.fieldIndex, ...(idx.length ? { indexes: idx } : {}) };
  }
  /** The index tables' indexes, made once per index layout (record 3 of the meta collection names the one made). */
  private ensureIndexes(): void {
    const want = canonicalJson(Object.fromEntries([...this.tables.values()].filter((t) => t.use.indexes || t.use.fields || t.use.extra).map((t) => [t.name, { i: t.use.indexes ?? {}, f: t.use.fields ?? [], x: !!t.use.fieldIndex, e: t.use.extra?.name ?? '' }])));
    const mark = this.kv.get(this.meta, 3);
    if (mark && (JSON.parse(mark.body) as { indexes: string }).indexes === want) return;
    for (const t of this.tables.values()) {
      if (!t.use.indexes && !t.use.fields && !t.use.extra) continue;
      // fields first, then the schema: building the index reads the fields of every record
      const ids = this.kv.ids(t.coll);
      for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500);
        const bodies = this.kv.getBodies(t.coll, part);
        const ops: KurwaTxnOp[] = bodies.map((b, j) => {
          const n = t.normalize(t.decode(b), { fill: false });
          const ex = t.use.extra?.of(n.row);
          return { put: t.coll, record: { id: part[j]!, body: n.body, ...(Object.keys(n.fields).length ? { fields: n.fields } : {}), ...(ex ?? {}) } };
        });
        const r = this.kv.txn!(ops, part.map((id) => ({ coll: t.coll, id, exists: true })));
        if (!r.ok) throw new StateError(`table ${t.name}: a record changed while its index was made`, 'conflict');
      }
      this.kv.schemaSet!(t.coll, this.schemaDef(t));
    }
    const r = this.kv.txn!([{ put: this.meta, record: { id: 3, body: JSON.stringify({ indexes: want, at: this.now() }) } }], []);
    if (!r.ok) throw new StateError('the index mark was not written', 'io');
  }

  private now(): number { return (this.o.now ?? Date.now)(); }

  /** Read back a transaction whose outcome was unknown: its first change tells whether it was committed. */
  private settle(): void {
    const u = this.unsure;
    if (!u) return;
    this.stats.readBacks++;
    const op = u.ops.find((x) => 'put' in x || 'delete' in x) as KurwaTxnOp | undefined;
    let committed = false;
    try {
      if (op && 'put' in op) committed = this.kv.get(op.put, op.record.id)?.body === op.record.body;
      else if (op && 'delete' in op) committed = !this.kv.get(op.delete, op.id);
    } catch (e) { throw this.ioError(e); }
    this.unsure = undefined;
    this.lastSettled = committed;
    if (committed) this.apply(u);
    else for (const t of u.staged.keys()) this.reloadMax(t);
  }
  /** settle(), the store asked again (probe) while it is away, for up to settleMs. */
  private settleWaiting(cause?: unknown): void {
    const end = Date.now() + (this.o.settleMs ?? 15_000);
    for (;;) {
      try { this.settle(); return; } catch (x) {
        if (Date.now() > end) throw this.ioError(cause ?? x);
        sleepSync(200);
        this.o.probe?.();
      }
    }
  }
  private reloadMax(t: RecTable): void {
    if (t.def.id === 'int' || t.def.id === 'rowid') {
      const ids = t.rows ? [...t.rows.keys()] : this.kv.ids(t.coll);
      t.maxId = ids.length ? Math.max(...ids) : 0;
    }
  }
  private apply(tx: Tx): void {
    for (const [t, m] of tx.staged) {
      t.gen++;
      if (!t.rows) continue;
      const moved = tx.replaced.get(t);
      for (const [id, r] of m) {
        if (!r) { t.rows.delete(id); continue; }
        if (moved?.has(id)) t.rows.delete(id);
        t.rows.set(id, r);
      }
    }
    for (const f of tx.after) f();
  }
  private ioError(e: unknown): StateError {
    const msg = String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);
    return new StateError(`the store cannot be written: ${msg}`, 'io');
  }

  /** No transaction whose outcome is unknown (a lost answer not read back yet): memory and the store agree. */
  get settled(): boolean { return !this.unsure; }

  /** Is a transaction open (a method called inside another's)? */
  get inTx(): boolean { return !!this.tx_; }
  /** The open transaction (inside `tx`). */
  get cur(): Tx {
    if (!this.tx_) throw new Error('no transaction is open');
    return this.tx_;
  }

  /**
   * One change: `fn` reads (seeing its own writes) and stages writes; they commit as one store transaction, then the
   * caches change. A transaction inside another joins it. A condition that fails (a record changed under this
   * writer) runs `fn` again on what the store holds now, up to five times, then `conflict`.
   */
  tx<T>(fn: (w: Tx) => T): T {
    if (this.tx_) return fn(this.tx_);
    if (this.o.readOnly) throw new StateError(`read only: ${this.o.readOnly}`, 'forbidden');
    if (this.unsure) this.settleWaiting();
    this.o.beforeWrite?.();
    for (let attempt = 1; ; attempt++) {
      const w = new Tx(this);
      this.tx_ = w;
      let out: T;
      try { out = fn(w); } catch (e) { this.tx_ = undefined; for (const t of w.staged.keys()) this.reloadMax(t); throw e; } finally { this.tx_ = undefined; }
      if (!w.ops.length && !w.extra.length) { for (const f of w.after) f(); return out; }
      const t0 = process.hrtime.bigint();
      let r: ReturnType<NonNullable<KurwaStore['txn']>>;
      try {
        r = this.kv.txn!([...w.ops, ...(w.extra as KurwaTxnOp[])], w.conds);
      } catch (e) {
        this.stats.failures++;
        // a timeout or a lost answer (a leader gone): committed or not is read back here, while the cluster elects
        // another, so the caller sees one outcome; when it cannot be read in time the next write reads it first
        if (isUnavailable(e) || /TIMEOUT|lost/i.test(String((e as Error)?.message))) {
          this.unsure = w;
          this.settleWaiting(e);
          if (this.lastSettled) return out;
          if (attempt >= 5) throw this.ioError(e);
          continue;   // not committed: the same change again
        }
        for (const t of w.staged.keys()) this.reloadMax(t);
        throw this.ioError(e);
      }
      if (r.ok) {
        this.stats.txns++;
        this.stats.ops += w.ops.length;
        const us = Number(process.hrtime.bigint() - t0) / 1000;
        this.stats.us += us;
        this.stats.maxUs = Math.max(this.stats.maxUs, us);
        this.apply(w);
        return out;
      }
      this.stats.conflicts++;
      for (const t of w.staged.keys()) this.reloadTable(t);
      if (attempt >= 5) throw new StateError(`the record changed under this writer five times (${r.failed?.message ?? 'a condition'}): is a second dop writing this profile?`, 'conflict');
    }
  }
  /** A cached table read again from the store (after a failed condition). */
  private reloadTable(t: RecTable): void {
    t.gen++;
    if (t.rows) {
      const ids = this.kv.ids(t.coll).sort((a, b) => a - b);
      const map = new Map<number, Row>();
      for (let i = 0; i < ids.length; i += 2000) {
        const part = ids.slice(i, i + 2000);
        this.kv.getBodies(t.coll, part).forEach((b, j) => map.set(part[j]!, t.decode(b)));
      }
      t.rows = map;
    }
    this.reloadMax(t);
  }
}

const pause = new Int32Array(new SharedArrayBuffer(4));
/** The store API is synchronous: so is the wait between two read backs. */
function sleepSync(ms: number): void { Atomics.wait(pause, 0, 0, ms); }
