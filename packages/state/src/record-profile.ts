/**
 * The record mode of a profile (ADR docs/adr/0001-store-record.md §2.3): DOP_STORE=kurwa (the store cluster) or
 * kurwa-embedded (`<profile>/kurwa`, one machine). The profile's store, its two parts (state.db's tables, config.db's
 * tables), its files, the writer lease and the backup gate, shared by every store of the profile that this process
 * opens (state, knowledge, config, people, connections, files) and closed with the last of them.
 *
 * - One writer: the cluster's writer lease of the profile's namespace (waited for up to its time to live), or the
 *   embedded store's directory lock. A process that gets neither opens read only: the cluster as it is, the embedded
 *   store as a picture taken at the open (`openReadOnly`); every write is refused with the reason.
 * - Backups are a condition (§2.5): the writer starts only when the cluster reports a successful backup younger than
 *   two periods (`clusterStatus().lastBackup`: the cluster's own schedule, or `kurwa-server backup-mark` after a backup
 *   taken outside it), or with DOP_STORE_RECORD_NO_BACKUP=accept. The embedded store has no backup of its own: it
 *   needs the accept (a laptop's backups are its owner's).
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadKurwa, type KurwaStore } from './kurwa.js';
import { ClusterKv, clusterConfig, clusterClientPath, namespaceOf } from './kurwa-cluster.js';
import { FILE_COLL, RecordDb, type RecordDbOptions, type TableUse } from './record-db.js';
import { dirKey, hashId } from './store-rows.js';
import { StateError } from './store.js';

export type RecordMode = 'kurwa' | 'kurwa-embedded';
/** The record mode named by DOP_STORE, or none. */
export function recordMode(env: NodeJS.ProcessEnv = process.env): RecordMode | undefined {
  return env.DOP_STORE === 'kurwa' || env.DOP_STORE === 'kurwa-embedded' ? env.DOP_STORE : undefined;
}

/** How the large tables of state.db are read (the others are in memory). */
export const ROW_USES: Record<string, TableUse> = {
  audit: { mode: 'index', indexes: { kind: ['kind'], task: ['task'], at: ['at'] } },
  session_events: { mode: 'index', indexes: { task: ['task'], seq: ['seq'] } },
  work_log: { mode: 'index', indexes: { item: ['item'], seq: ['id'] } },
  chat: { mode: 'index', indexes: { chat: ['workspace', 'chat'], by: ['workspace', 'by'] } },
  seen: { mode: 'index', indexes: { expires: ['expires'] } },
  knowledge_chunks: { mode: 'index', indexes: { file: ['workspace', 'service', 'repo', 'path', 'ord'], list: ['workspace', 'repo', 'path', 'ord'], node: ['workspace', 'node'], hash: ['workspace', 'hash'] } },
  // in memory; the fields are the filters of a search of the store's text index (record-knowledge.ts)
  knowledge_facts: { mode: 'cache', fields: ['workspace', 'status', 'node'] },
  poller_run: { mode: 'index', indexes: { component: ['component'], at: ['at'] } },
  machine_events: { mode: 'index', indexes: { node: ['workspace', 'source', 'node', 'at'], at: ['workspace', 'at'] } },
};

/** The default backup period the gate measures against (the cluster's hourly backup). */
const BACKUP_PERIOD = 3_600_000;

export interface RecordBackup { ok: boolean; at?: number; lastOkAt?: number; target?: string; by?: number; error?: string; accepted?: boolean; why?: string }

export interface RecordHealth {
  mode: 'record';
  backend: RecordMode;
  open: boolean;
  readOnly?: string;
  error?: string;
  lease?: { held: boolean; owner?: string; fence?: number };
  backup: RecordBackup;
  opened: { at: number; ms: number; rows: number; fresh: boolean };
  txns: { count: number; ops: number; avgMs: number; conflicts: number; readBacks: number; failures: number };
  tables: { name: string; part: 'rows' | 'config'; rows: number | null; mode: 'cache' | 'index' }[];
  /** Calls sent to the cluster since the start (the cluster backend). */
  roundTrips?: number;
}

/** The newest backup the cluster reports, checked against the gate. */
export function backupGate(status: unknown, env: NodeJS.ProcessEnv, now: number): RecordBackup {
  const lb = (status as { lastBackup?: { ok?: boolean; at?: number; lastOkAt?: number; target?: string; by?: number; error?: string } } | undefined)?.lastBackup;
  const period = Number(env.DOP_STORE_BACKUP_PERIOD_MS) > 0 ? Number(env.DOP_STORE_BACKUP_PERIOD_MS) : BACKUP_PERIOD;
  const lastOk = lb ? (lb.ok ? Number(lb.at) : Number(lb.lastOkAt) || 0) : 0;
  const accepted = env.DOP_STORE_RECORD_NO_BACKUP === 'accept';
  const base: RecordBackup = { ok: false, ...(lb?.at ? { at: Number(lb.at) } : {}), ...(lastOk ? { lastOkAt: lastOk } : {}), ...(lb?.target ? { target: lb.target } : {}), ...(lb?.by !== undefined ? { by: lb.by } : {}), ...(lb?.error ? { error: lb.error } : {}) };
  if (lastOk && now - lastOk <= 2 * period) return { ...base, ok: true };
  const why = lastOk
    ? `the last successful backup of the store cluster is ${Math.round((now - lastOk) / 60_000)} min old (more than two periods of ${Math.round(period / 60_000)} min)`
    : 'the store cluster reports no successful backup (clusterStatus().lastBackup)';
  return { ...base, ok: accepted, ...(accepted ? { accepted: true } : {}), why };
}

interface Shared { p: RecordProfile; refs: number }
const open = new Map<string, Shared>();

/** The record of one profile in this process. */
export class RecordProfile {
  readonly rows: RecordDb;
  readonly config: RecordDb;
  readonly vectors: boolean;
  readonly readOnly?: string;
  readonly backup: RecordBackup;
  readonly opened: RecordHealth['opened'];
  private closed = false;
  private constructor(readonly dir: string, readonly mode: RecordMode, readonly kv: KurwaStore, o: { readOnly?: string; vectors: boolean; backup: RecordBackup; now: () => number; log: (s: string) => void; cluster?: ClusterKv }) {
    this.vectors = o.vectors;
    if (o.readOnly) this.readOnly = o.readOnly;
    this.backup = o.backup;
    this.cluster = o.cluster;
    const dbo: RecordDbOptions = { now: o.now, log: o.log, ...(o.readOnly ? { readOnly: o.readOnly } : {}) };
    const t0 = Date.now();
    this.rows = new RecordDb(kv, 'rows', { ...dbo, uses: ROW_USES, beforeWrite: () => this.writable(), probe: () => this.probe() });
    this.config = new RecordDb(kv, 'config', { ...dbo, beforeWrite: () => this.writable(), probe: () => this.probe() });
    const a = this.rows.open();
    const b = this.config.open();
    this.opened = { at: o.now(), ms: Date.now() - t0, rows: a.rows + b.rows, fresh: a.fresh };
  }
  private readonly cluster?: ClusterKv;

  /** The cluster there again? (Its client refuses every call, fast, once it found it away, until asked.) */
  private probe(): boolean { return !this.cluster || this.cluster.available() || this.cluster.probe(); }

  /** Before a write: the cluster's lease still held (taken again if it lapsed and nobody took it; then the caches are read again). */
  private writable(): void {
    const c = this.cluster;
    if (!c || c.leaseHeld()) return;
    let l: { ok: boolean; owner: string; exp: number };
    // the cluster away for a moment (a leader election): asked again for a short while before the write is refused
    for (let end = Date.now() + 15_000; !c.available() && !c.probe() && Date.now() < end;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    try { l = c.acquire(); } catch (e) { throw new StateError(`the store cluster cannot be written: ${String((e as Error).message).split('\n')[0]}`, 'io'); }
    if (!l.ok) throw new StateError(`another dop process writes this profile now (${l.owner}); this one stopped writing when its lease lapsed`, 'io');
    // the lease lapsed and came back: whatever happened meanwhile, the memory is read again from the record
    this.fileCache.clear();
    this.rows.open();
    this.config.open();
  }

  /**
   * Open the record of the profile in `dir` (its state.db's directory), or share the one this process has open.
   * Throws when it cannot (the cluster away, no backup, a newer record).
   */
  static open(dir: string, env: NodeJS.ProcessEnv = process.env, o: { now?: () => number; log?: (s: string) => void; readOnly?: boolean; waitLeaseMs?: number; cluster?: () => ClusterKv } = {}): RecordProfile {
    const key = dirKey(join(dir, 'state.db'));
    const got = open.get(key);
    if (got) { got.refs++; return got.p; }
    const mode = recordMode(env);
    if (!mode) throw new StateError('DOP_STORE names no record mode', 'invalid');
    const now = o.now ?? Date.now;
    const log = o.log ?? ((s: string) => { process.stderr.write(`${s}\n`); });
    let p: RecordProfile;
    if (mode === 'kurwa-embedded') {
      const mod = loadKurwa(env) as unknown as { Store: { open(d: string, x?: object): KurwaStore; openReadOnly?(d: string): KurwaStore } };
      const sdir = join(dir, 'kurwa');
      mkdirSync(sdir, { recursive: true });
      let kv: KurwaStore;
      let readOnly: string | undefined;
      try {
        if (o.readOnly) throw Object.assign(new Error('KURWA_LOCKED: asked'), {});
        kv = mod.Store.open(sdir, { durability: 'always' });
      } catch (e) {
        if (!/KURWA_LOCKED/.test(String((e as Error).message))) throw e;
        if (!mod.Store.openReadOnly) throw new StateError(`${sdir} is held by another dop process and this store module cannot open it read only; use a newer one`, 'io');
        if (!existsSync(join(sdir))) throw new StateError(`${sdir}: no store`, 'not-found');
        kv = mod.Store.openReadOnly(sdir);
        readOnly = o.readOnly ? 'opened read only' : `another dop process (dop serve) holds this profile's store: this one reads a picture of it taken at ${new Date(now()).toISOString().slice(11, 19)} UTC and writes nothing`;
      }
      let vectors = false;
      if (env.DOP_EMBED_MODEL) { kv.loadEmbedder(env.DOP_EMBED_MODEL); vectors = true; }
      const accepted = env.DOP_STORE_RECORD_NO_BACKUP === 'accept';
      const backup: RecordBackup = { ok: accepted, ...(accepted ? { accepted: true } : {}), why: 'the embedded store has no backup of its own (the machine\'s backups are its owner\'s)' };
      if (!readOnly && !backup.ok) { kv.close(); throw new StateError('DOP_STORE=kurwa-embedded: the embedded store is the only copy of this profile and has no backup of its own; set DOP_STORE_RECORD_NO_BACKUP=accept to start on purpose (and back the profile directory up)', 'invalid'); }
      try { p = new RecordProfile(dir, mode, kv, { ...(readOnly ? { readOnly } : {}), vectors, backup, now, log }); } catch (e) { kv.close(); throw e; }
    } else {
      const cfg = clusterConfig(env);
      const kv = o.cluster ? o.cluster() : new ClusterKv(cfg, { namespace: namespaceOf(join(dir, 'state.db'), cfg), clientJs: clusterClientPath(env), ...(env.DOP_EMBED_MODEL ? { embedModel: env.DOP_EMBED_MODEL } : {}), env });
      let readOnly: string | undefined;
      try {
        if (o.readOnly) readOnly = 'opened read only';
        else {
          // the lease: waited for up to its time to live (a writer that stopped without releasing it)
          const end = Date.now() + (o.waitLeaseMs ?? cfg.leaseMs + 2000);
          for (;;) {
            const l = kv.acquire();
            if (l.ok) break;
            if (Date.now() > end) { readOnly = `another dop process writes this profile (${l.owner}, its lease ends ${new Date(l.exp).toISOString().slice(11, 19)} UTC unless renewed): this one reads only`; break; }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
          }
        }
        let backup: RecordBackup = { ok: true };
        if (!readOnly) {
          let st: unknown;
          try { st = kv.raw('clusterStatus', []); } catch (e) { throw new StateError(`the store cluster does not answer: ${String((e as Error).message).split('\n')[0]}`, 'io'); }
          backup = backupGate(st, env, now());
          if (!backup.ok) throw new StateError(`DOP_STORE=kurwa: ${backup.why}; the record mode starts only with a recent backup (see the kit's README, Backups), or with DOP_STORE_RECORD_NO_BACKUP=accept on purpose`, 'invalid');
          if (backup.accepted) log(`dop: the record mode starts without a recent backup (DOP_STORE_RECORD_NO_BACKUP=accept): ${backup.why}`);
        }
        p = new RecordProfile(dir, mode, kv, { ...(readOnly ? { readOnly } : {}), vectors: !!env.DOP_EMBED_MODEL, backup, now, log, cluster: kv });
      } catch (e) { kv.close(); throw e; }
    }
    open.set(key, { p, refs: 1 });
    return p;
  }

  /** The record of a profile directory this process has open, if any (the files of the profile go there). */
  static openAt(dir: string): RecordProfile | undefined { return open.get(dirKey(join(dir, 'state.db')))?.p; }

  /** A file of the profile kept in the record (ADR §2.3 Files): its text and when it was written, or none. */
  /** The files read or written by this writer (one writer: nobody else changes them; a reader asks the store each time). */
  private readonly fileCache = new Map<string, { text: string; at: number } | null>();
  getFile(name: string): { text: string; at: number } | undefined {
    if (!this.readOnly && this.fileCache.has(name)) return this.fileCache.get(name) ?? undefined;
    const got = this.readFile(name);
    if (!this.readOnly) this.fileCache.set(name, got ?? null);
    return got;
  }
  private readFile(name: string): { text: string; at: number } | undefined {
    let r: { body: string } | undefined;
    try { r = this.kv.get(FILE_COLL, hashId([name])); } catch (e) { throw new StateError(`the store cannot be read: ${String((e as Error).message).split('\n')[0]}`, 'io'); }
    if (!r) return undefined;
    const b = JSON.parse(r.body) as { name: string; text: string; at: number };
    return b.name === name ? { text: b.text, at: b.at } : undefined;
  }
  /** Write (or, with undefined, remove) a file of the profile in the record: one store transaction, fenced as every write. */
  putFile(name: string, text: string | undefined, at: number = Date.now()): void {
    if (this.readOnly) throw new StateError(`read only: ${this.readOnly}`, 'forbidden');
    this.writable();
    const id = hashId([name]);
    const op = text === undefined ? { delete: FILE_COLL, id } : { put: FILE_COLL, record: { id, body: JSON.stringify({ name, text, at }) } };
    let r: { ok: boolean };
    try { r = this.kv.txn!([op as never], []); } catch (e) { this.fileCache.delete(name); throw new StateError(`the store cannot be written: ${String((e as Error).message).split('\n')[0]}`, 'io'); }
    if (!r.ok) throw new StateError(`the file ${name} was not written to the store`, 'io');
    this.fileCache.set(name, text === undefined ? null : { text, at });
  }
  /** Every file of the profile in the record (for export-sqlite --files). */
  files(): { name: string; text: string; at: number }[] {
    const ids = this.kv.ids(FILE_COLL);
    if (!ids.length) return [];
    return this.kv.getBodies(FILE_COLL, ids).filter((b): b is string => !!b).map((b) => JSON.parse(b) as { name: string; text: string; at: number }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** One user of the profile is done; the last one closes the store (and releases the lease). */
  release(): void {
    const key = dirKey(join(this.dir, 'state.db'));
    const s = open.get(key);
    if (!s || s.p !== this) { this.close(); return; }
    if (--s.refs > 0) return;
    open.delete(key);
    this.close();
  }
  private close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.kv.close(); } catch { /* closed */ }
  }

  health(): RecordHealth {
    const s = [this.rows.stats, this.config.stats];
    const count = s.reduce((n, x) => n + x.txns, 0);
    const lease = this.cluster ? (() => { try { const l = this.cluster!.lease(); return { held: l.held, ...(l.owner ? { owner: l.owner } : {}), ...(l.fence !== undefined ? { fence: l.fence } : {}) }; } catch { return { held: false }; } })() : undefined;
    return {
      mode: 'record', backend: this.mode, open: !this.closed, ...(this.readOnly ? { readOnly: this.readOnly } : {}), ...(lease ? { lease } : {}),
      backup: this.backup, opened: this.opened,
      txns: { count, ops: s.reduce((n, x) => n + x.ops, 0), avgMs: count ? Math.round((s.reduce((n, x) => n + x.us, 0) / count / 1000) * 100) / 100 : 0, conflicts: s.reduce((n, x) => n + x.conflicts, 0), readBacks: s.reduce((n, x) => n + x.readBacks, 0), failures: s.reduce((n, x) => n + x.failures, 0) },
      tables: [this.rows, this.config].flatMap((db) => [...db.tables.values()].map((t) => ({ name: t.name, part: db.part, rows: t.rows ? t.rows.size : null, mode: t.use.mode }))),
      ...(this.cluster ? { roundTrips: this.cluster.roundTrips } : {}),
    };
  }
}
