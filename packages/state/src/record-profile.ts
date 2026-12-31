/**
 * The record mode of a profile (ADR docs/adr/0001-store-record.md §2.3): DOP_STORE=kurwa (the store cluster) or
 * kurwa-embedded (`<profile>/kurwa`, one machine). The profile's store, its two parts (the state's tables, the config's
 * tables), its files, the writer lease and the backup gate, shared by every store of the profile that this process
 * opens (state, knowledge, config, people, connections, files) and closed with the last of them.
 *
 * - One writer: the cluster's writer lease of the profile's namespace (waited for up to its time to live), or the
 *   embedded store's directory lock. A process that gets neither opens read only: the cluster as it is, the embedded
 *   store as a picture taken at the open (`openReadOnly`); every write is refused with the reason.
 * - Backups are a condition (§2.5): the writer starts only when the cluster reports a successful backup younger than
 *   the bad threshold (`backupThresholds`: 50 h for the daily backup; `clusterStatus().lastBackup`: the cluster's own schedule, or `kurwa-server backup-mark` after a backup
 *   taken outside it), or with DOP_STORE_RECORD_NO_BACKUP=accept. With the embedded store core makes the backups
 *   itself, once a day into DOP_BACKUP_DIR (cli auto-backup.ts), and starts also when the last one is old (a laptop
 *   that was off for a week): it makes one then. Without DOP_BACKUP_DIR it needs the accept.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadKurwa, type KurwaStore } from './kurwa.js';
import { ClusterKv, clusterConfig, clusterClientPath, namespaceClash, namespaceOf, type ClusterView } from './kurwa-cluster.js';
import { FILE_COLL, RecordDb, type RecordDbOptions, type TableUse } from './record-db.js';
import { HISTORY_FILE, HISTORY_SAVE_MS, StoreHistory, engineOf, type HistoryCounts, type StoreEngine, type StoreSeries } from './record-history.js';
import type { RecordUpgrade } from './record-upgrade.js';
import { dirKey, hashId } from './store-rows.js';
import { StateError } from './store.js';

export type RecordMode = 'kurwa' | 'kurwa-embedded';
/**
 * Where the record is (DOP_STORE): `kurwa-embedded` (the default), a store in the profile's folder, or `kurwa`, the
 * store cluster. Any other name is refused: it asks for a store this build does not have.
 */
export function recordMode(env: NodeJS.ProcessEnv = process.env): RecordMode {
  const m = env.DOP_STORE || 'kurwa-embedded';
  if (m === 'kurwa' || m === 'kurwa-embedded') return m;
  throw new StateError(`DOP_STORE=${m}: this build keeps its data in the store only (kurwa-embedded, the default, or kurwa for the store cluster); SQLite and the double write are gone`, 'invalid');
}

/** How the large tables of the state are read (the others are in memory). */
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

/** The default period of the store cluster's backup: once a day (its timer's schedule; DOP_STORE_BACKUP_PERIOD_MS). */
const BACKUP_PERIOD = 24 * 3_600_000;
/** Slack over a period before a backup counts as late: the timer's own delay and a slow run. */
const BACKUP_SLACK = 2 * 3_600_000;

/**
 * The thresholds of the backup gate. period: how often the cluster is backed up (DOP_STORE_BACKUP_PERIOD_MS, a day);
 * warn: older than this is a warning in Health, on the store's card and in the bell (DOP_STORE_BACKUP_WARN_HOURS,
 * default one period + 2 h = 26 h); bad: older than this (or none) is bad, and a writer does not start
 * (DOP_STORE_BACKUP_BAD_HOURS, default two periods + 2 h = 50 h, never below warn).
 */
export function backupThresholds(env: NodeJS.ProcessEnv): { periodMs: number; warnMs: number; badMs: number } {
  const pos = (v: string | undefined) => (Number(v) > 0 ? Number(v) : undefined);
  const periodMs = pos(env.DOP_STORE_BACKUP_PERIOD_MS) ?? BACKUP_PERIOD;
  const warnH = pos(env.DOP_STORE_BACKUP_WARN_HOURS), badH = pos(env.DOP_STORE_BACKUP_BAD_HOURS);
  const warnMs = warnH !== undefined ? warnH * 3_600_000 : periodMs + BACKUP_SLACK;
  const badMs = Math.max(warnMs, badH !== undefined ? badH * 3_600_000 : 2 * periodMs + BACKUP_SLACK);
  return { periodMs, warnMs, badMs };
}

/** Where core keeps the daily backups of an embedded store (DOP_BACKUP_DIR), or undefined: it makes none. */
export const backupDir = (env: NodeJS.ProcessEnv = process.env): string | undefined => env.DOP_BACKUP_DIR?.trim() || undefined;
/** What the last daily backup said, beside the backups: {ok, at, lastOkAt, target, bytes, error}, times in ms. */
export const BACKUP_STATUS = 'last.json';
export interface BackupStatus { ok: boolean; at: number; lastOkAt?: number; target?: string; bytes?: number; error?: string }
export function readBackupStatus(dir: string): BackupStatus | undefined {
  try {
    const s = JSON.parse(readFileSync(join(dir, BACKUP_STATUS), 'utf8')) as BackupStatus;
    return typeof s?.at === 'number' ? s : undefined;
  } catch { return undefined; }
}

/** Is there a store of its own in this directory (its snapshot, or a log)? */
export function holdsStore(dir: string): boolean {
  try { return readdirSync(dir).some((n) => n === 'snapshot' || /^wal-\d+\.log$/.test(n)); } catch { return false; }
}

/** An age in words for the gate's reasons: minutes under two hours, hours under three days, then days. */
export function backupAge(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 120) return `${m} min`;
  const hrs = Math.round(ms / 3_600_000);
  return hrs < 72 ? `${hrs} h` : `${Math.round(ms / 86_400_000)} days`;
}

/** The schedule in words: "a daily backup", "an hourly backup", else "a backup every <age>". */
function periodWords(ms: number): string {
  return ms === 86_400_000 ? 'a daily backup' : ms === 3_600_000 ? 'an hourly backup' : `a backup every ${backupAge(ms)}`;
}

export interface RecordBackup {
  ok: boolean; at?: number; lastOkAt?: number; target?: string; by?: number; error?: string; accepted?: boolean; why?: string;
  /** Older than the warning threshold but not bad yet: a warning (Health, the card, the bell); a writer still starts. */
  stale?: boolean;
  /** When the next backup is expected: the last good one plus a period (the cluster does not report its schedule). */
  nextAt?: number;
  /** The gate's thresholds in ms (backupThresholds), for the words of Health and the card. */
  periodMs?: number; warnMs?: number; badMs?: number;
}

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
  /** The cluster backend: the replicas as the client's worker last saw them (no wait) and where their pods run. */
  cluster?: RecordCluster;
}

/** The store cluster in the record mode's Health: replicas, leader, voters, lag, placement, how this core reaches it. */
export interface RecordCluster {
  addrs: number; reachable: number; leader: number | null; voters: number[]; at: number | null;
  replicas: { addr: string; id?: number; ok: boolean; lag: number | null }[];
  placement?: { pods: number; ready: number; nodes: number; error?: string };
  client?: { tls: boolean; token: boolean };
  down?: { since: number; why: string };
}

/** The record mode on the store's page: Health's numbers and a status, all of them this profile's (no other profile's, not even as totals). */
export interface RecordMetrics extends RecordHealth {
  now: number;
  /** healthy: written, a fresh backup, every replica answers; degraded: one of those is not so; down: the record is away. */
  status: 'healthy' | 'degraded' | 'down';
  why: string;
  /** The last 24 hours or 7 days, per hour; what the engine reports (an embedded store only); the records of each table. Left out when not asked for. */
  series?: StoreSeries;
  engine?: StoreEngine;
  records?: Record<string, number>;
}

/** The status of the record: down when it cannot be written at all, degraded when a part of its safety is missing. */
export function recordStatus(h: RecordHealth): Pick<RecordMetrics, 'status' | 'why'> {
  const cl = h.cluster;
  if (!h.open) return { status: 'down', why: h.error || 'the store is closed' };
  if (h.error) return { status: 'down', why: h.error };
  if (cl && cl.reachable === 0) return { status: 'down', why: cl.down ? `no replica answers: ${cl.down.why}` : 'no replica answers' };
  const bad: string[] = [];
  if (h.readOnly) bad.push(`reads only: ${h.readOnly}`);
  if (!h.backup.ok || h.backup.accepted || h.backup.stale) bad.push(h.backup.why || 'no recent backup');
  if (cl && cl.reachable < cl.addrs) bad.push(`${cl.reachable} of ${cl.addrs} replicas answer`);
  if (cl && cl.leader === null) bad.push('no leader');
  return bad.length ? { status: 'degraded', why: bad.join('; ') } : { status: 'healthy', why: 'every part of the state is kept in the store' };
}

/**
 * The backup as Health shows it while the profile is open: the gate again over the newest backup the cluster reports
 * now (the client's worker reads the replicas every few seconds), so a daily backup shows as it is taken and a
 * stopped one turns the block amber after the warning threshold (26 h) and red after the bad one (50 h); nothing
 * reported yet: the backup the start was checked with, aged.
 */
export function liveBackup(atOpen: RecordBackup, view: Pick<ClusterView, 'lastBackup'> | undefined, env: NodeJS.ProcessEnv, now: number): RecordBackup {
  if (view?.lastBackup) return backupGate({ lastBackup: view.lastBackup }, env, now);
  if (atOpen.lastOkAt) return backupGate({ lastBackup: { ok: true, at: atOpen.lastOkAt, ...(atOpen.target ? { target: atOpen.target } : {}), ...(atOpen.by !== undefined ? { by: atOpen.by } : {}) } }, env, now);
  return atOpen;
}

/** The cluster view reduced to what Health shows. */
export function recordCluster(v: ClusterView, placement?: RecordCluster['placement']): RecordCluster {
  return {
    addrs: v.addrs, reachable: v.reachable, leader: v.leader, voters: v.voters, at: v.at,
    replicas: v.replicas.map((r) => ({ addr: r.addr, ...(r.id !== undefined ? { id: r.id } : {}), ok: r.ok, lag: r.lag })),
    ...(placement ? { placement } : {}),
    ...(v.client ? { client: { tls: v.client.tls, token: v.client.token } } : {}),
    ...(v.down ? { down: v.down } : {}),
  };
}

/**
 * The newest backup the cluster reports, checked against the gate: fresh up to the warning threshold, stale (a warning,
 * still ok to start) up to the bad one, then bad (a writer refuses to start unless DOP_STORE_RECORD_NO_BACKUP=accept).
 */
export function backupGate(status: unknown, env: NodeJS.ProcessEnv, now: number, store = 'the store cluster'): RecordBackup {
  const lb = (status as { lastBackup?: { ok?: boolean; at?: number; lastOkAt?: number; target?: string; by?: number; error?: string } } | undefined)?.lastBackup;
  const { periodMs, warnMs, badMs } = backupThresholds(env);
  const lastOk = lb ? (lb.ok ? Number(lb.at) : Number(lb.lastOkAt) || 0) : 0;
  const accepted = env.DOP_STORE_RECORD_NO_BACKUP === 'accept';
  const base: RecordBackup = { ok: false, ...(lb?.at ? { at: Number(lb.at) } : {}), ...(lastOk ? { lastOkAt: lastOk, nextAt: lastOk + periodMs } : {}), ...(lb?.target ? { target: lb.target } : {}), ...(lb?.by !== undefined ? { by: lb.by } : {}), ...(lb?.error ? { error: lb.error } : {}), periodMs, warnMs, badMs };
  const age = now - lastOk;
  if (lastOk && age <= warnMs) return { ...base, ok: true };
  const what = `${periodWords(periodMs)} is expected`;
  if (lastOk && age <= badMs) return { ...base, ok: true, stale: true, why: `the last successful backup of ${store} is ${backupAge(age)} old (${what}; a warning after ${backupAge(warnMs)})` };
  const why = lastOk
    ? `the last successful backup of ${store} is ${backupAge(age)} old (${what}; bad after ${backupAge(badMs)})`
    : store === 'the store cluster' ? 'the store cluster reports no successful backup (clusterStatus().lastBackup)' : `${store} has no backup yet`;
  return { ...base, ok: accepted, ...(accepted ? { accepted: true } : {}), why };
}

/** The backup of an embedded store: the newest of core's daily ones in DOP_BACKUP_DIR against the same thresholds. */
export function embeddedBackup(env: NodeJS.ProcessEnv, now: number): RecordBackup {
  const dir = backupDir(env);
  if (dir) return backupGate({ lastBackup: readBackupStatus(dir) }, { ...env, DOP_STORE_RECORD_NO_BACKUP: '' }, now, 'the embedded store');
  const accepted = env.DOP_STORE_RECORD_NO_BACKUP === 'accept';
  return { ok: accepted, ...(accepted ? { accepted: true } : {}), why: 'the embedded store has no backup of its own (the machine\'s backups are its owner\'s; DOP_BACKUP_DIR turns daily ones on)' };
}

interface Shared { p: RecordProfile; refs: number }
const open = new Map<string, Shared>();
/** The cluster namespaces this process has open, and whose they are: one profile per namespace. */
const openNs = new Map<string, { key: string; dir: string }>();

/**
 * A copy of the embedded store before its schema is upgraded, with the backups (DOP_BACKUP_DIR) or beside the store.
 * It is the way back to the build from before; it cannot be made: the upgrade does not start. (The cluster has its own
 * backups, and the record mode does not start without a recent one.)
 */
function copyBeforeUpgrade(store: { backup?(dir: string, into: string): unknown }, sdir: string, env: NodeJS.ProcessEnv, u: RecordUpgrade, now: number, log: (s: string) => void): void {
  const profile = dirname(sdir);
  const into = join(env.DOP_BACKUP_DIR?.trim() || profile, `${basename(profile)}-before-schema-${u.to}-${new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z')}`);
  try {
    if (!store.backup) throw new Error('this store module cannot copy a store (0.2.0 or newer can)');
    mkdirSync(into, { recursive: true, mode: 0o700 });
    store.backup(sdir, into);
  } catch (e) {
    if (env.DOP_STORE_RECORD_NO_BACKUP === 'accept' && !store.backup) { log(`dop: the store's schema is upgraded without a copy of it (DOP_STORE_RECORD_NO_BACKUP=accept): ${(e as Error).message}`); return; }
    throw new StateError(`the store's schema (${u.from}) is older than this build's (${u.to}), and the copy before the upgrade failed: ${(e as Error).message.split('\n')[0]}. Nothing was changed.`, 'io');
  }
  log(`dop: a copy of the store before its upgrade to schema ${u.to}: ${into}`);
}

/** The record of one profile in this process. */
export class RecordProfile {
  readonly rows: RecordDb;
  readonly config: RecordDb;
  readonly vectors: boolean;
  readonly readOnly?: string;
  /** The backup the start was checked with (Health shows the newest one: liveBackup). */
  readonly backup: RecordBackup;
  readonly opened: RecordHealth['opened'];
  /** Where the cluster's pods run (core reads it at most once a minute: DOP_STORE_CLUSTER_PODS). */
  placement?: RecordCluster['placement'];
  private closed = false;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private constructor(readonly dir: string, readonly mode: RecordMode, readonly kv: KurwaStore, o: { readOnly?: string; vectors: boolean; backup: RecordBackup; now: () => number; log: (s: string) => void; cluster?: ClusterKv; env?: NodeJS.ProcessEnv; beforeUpgrade?: (u: RecordUpgrade) => void }) {
    this.vectors = o.vectors;
    if (o.readOnly) this.readOnly = o.readOnly;
    this.backup = o.backup;
    this.env = o.env ?? {};
    this.now = o.now;
    this.cluster = o.cluster;
    // one backup for both parts
    let saved = false;
    const beforeUpgrade = (u: RecordUpgrade) => { if (!saved) o.beforeUpgrade?.(u); saved = true; };
    const dbo: RecordDbOptions = { now: o.now, log: o.log, beforeUpgrade, ...(o.readOnly ? { readOnly: o.readOnly } : {}) };
    const t0 = Date.now();
    this.rows = new RecordDb(kv, 'rows', { ...dbo, uses: ROW_USES, beforeWrite: () => this.writable(), probe: () => this.probe() });
    this.config = new RecordDb(kv, 'config', { ...dbo, beforeWrite: () => this.writable(), probe: () => this.probe() });
    const a = this.rows.open();
    const b = this.config.open();
    this.opened = { at: o.now(), ms: Date.now() - t0, rows: a.rows + b.rows, fresh: a.fresh };
    if (!o.readOnly) { this.histTimer = setInterval(() => this.noteHistory(), 60_000); this.histTimer.unref(); }
  }

  // ---------------------------------------------------------------- the history of the store's page (record-history.ts)
  private readonly histTimer?: NodeJS.Timeout;
  private hist?: StoreHistory;
  private histSeen = { txns: 0, ops: 0, us: 0, conflicts: 0, failures: 0 };
  private histSearch = { searches: 0, searchUs: 0 };
  private histSaved = 0;
  private sized?: { at: number; records: Record<string, number>; total: number; engine?: StoreEngine };

  /** One search of the knowledge took this long (µs). */
  searched(us: number): void { this.histSearch.searches++; this.histSearch.searchUs += us; }

  /**
   * The records of every table and the engine's own numbers, asked of the store at most once per HISTORY_SAVE_MS. On a
   * store cluster the engine's numbers are the whole cluster's, every profile's together: a profile never sees them
   * (profiles are isolated from each other's data, even as totals), so they are not asked for.
   */
  private size(now: number): NonNullable<RecordProfile['sized']> {
    if (this.sized && now - this.sized.at < HISTORY_SAVE_MS) return this.sized;
    const records: Record<string, number> = {};
    let total = 0;
    for (const db of [this.rows, this.config]) for (const t of db.tables.values()) { const n = t.rows ? t.rows.size : this.kv.count(t.coll); records[t.name] = (records[t.name] ?? 0) + n; total += n; }
    this.sized = { at: now, records, total, ...(this.cluster ? {} : { engine: engineOf(this.kv.stats(), now, 'profile') }) };
    return this.sized;
  }

  /**
   * What was counted since the last look goes into the history; the file is written every HISTORY_SAVE_MS (and by
   * `save`). The history is never a reason to fail: the store away, the counts wait for the next look.
   */
  private noteHistory(save = false): void {
    if (this.closed || this.readOnly) return;
    try {
      if (this.cluster && (!this.cluster.available() || !this.cluster.leaseHeld())) return;
      const now = this.now();
      this.hist ??= StoreHistory.read(this.getFile(HISTORY_FILE)?.text);
      const s = [this.rows.stats, this.config.stats];
      const of = (k: 'txns' | 'ops' | 'us' | 'conflicts' | 'failures') => s.reduce((n, x) => n + x[k], 0);
      const cur = { txns: of('txns'), ops: of('ops'), us: of('us'), conflicts: of('conflicts'), failures: of('failures') };
      const seen = this.histSeen;
      const c: HistoryCounts = { txns: cur.txns - seen.txns, ops: cur.ops - seen.ops, us: cur.us - seen.us, conflicts: cur.conflicts - seen.conflicts, failures: cur.failures - seen.failures, maxUs: Math.max(...s.map((x) => x.maxUs)), ...this.histSearch };
      const { total } = this.size(now);
      this.hist.add(now, c, total);
      this.histSeen = cur;
      this.histSearch = { searches: 0, searchUs: 0 };
      for (const x of s) x.maxUs = 0;
      if (save || now - this.histSaved >= HISTORY_SAVE_MS) { this.putFile(HISTORY_FILE, this.hist.text(), now); this.histSaved = now; }
    } catch { /* the next look counts it */ }
  }
  private readonly cluster?: ClusterKv;

  /** Holds this process the lease of the profile's record now (always, without a cluster)? A lapse is noticed here at once, not only at the next write. */
  leaseHeld(): boolean { return !this.cluster || this.cluster.leaseHeld(); }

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
   * Open the record of the profile in `dir` (its folder), or share the one this process has open.
   * Throws when it cannot (the cluster away, no backup, a newer record).
   */
  static open(dir: string, env: NodeJS.ProcessEnv = process.env, o: { now?: () => number; log?: (s: string) => void; readOnly?: boolean; waitLeaseMs?: number; cluster?: () => ClusterKv } = {}): RecordProfile {
    const key = dirKey(dir);
    const got = open.get(key);
    if (got) { got.refs++; return got.p; }
    const mode = recordMode(env);
    const now = o.now ?? Date.now;
    const log = o.log ?? ((s: string) => { process.stderr.write(`${s}\n`); });
    let p: RecordProfile;
    let ns: string | undefined;
    if (mode === 'kurwa-embedded') {
      const mod = loadKurwa(env) as unknown as { Store: { open(d: string, x?: object): KurwaStore; openReadOnly?(d: string): KurwaStore; backup?(dir: string, into: string): unknown } };
      const sdir = join(dir, 'kurwa');
      // nothing is moved from SQLite (owner, 2026-12-30): a fresh start, said once, the old files left as they are
      if (!o.readOnly && !holdsStore(sdir) && existsSync(join(dir, 'state.db'))) log(`dop: profile ${basename(dir)} starts empty in the embedded store; its data from before stays in ${join(dir, 'state.db')} and is not read`);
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
      const backup: RecordBackup = embeddedBackup(env, now());
      if (env.DOP_STORE && !readOnly && !backupDir(env) && !accepted) { kv.close(); throw new StateError('DOP_STORE=kurwa-embedded: the embedded store is the only copy of this profile: set DOP_BACKUP_DIR to a folder for core\'s daily backups, or DOP_STORE_RECORD_NO_BACKUP=accept to start without any on purpose', 'invalid'); }
      try { p = new RecordProfile(dir, mode, kv, { ...(readOnly ? { readOnly } : {}), vectors, backup, now, log, env, beforeUpgrade: (u) => copyBeforeUpgrade(mod.Store, sdir, env, u, now(), log) }); } catch (e) { kv.close(); throw e; }
    } else {
      const cfg = clusterConfig(env);
      // two profiles in one namespace would read and write each other's state: refused before anything is opened
      ns = namespaceOf(dir, cfg);
      const holder = openNs.get(ns);
      if (holder && holder.key !== key) throw new StateError(`DOP_STORE=kurwa: ${namespaceClash([holder.dir, dir], cfg) ?? `the namespace "${ns}" is open for another profile`}`, 'invalid');
      const kv = o.cluster ? o.cluster() : new ClusterKv(cfg, { namespace: ns, clientJs: clusterClientPath(env), ...(env.DOP_EMBED_MODEL ? { embedModel: env.DOP_EMBED_MODEL } : {}), env });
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
          else if (backup.stale) log(`dop: the record mode starts with a late backup: ${backup.why}`);
        }
        p = new RecordProfile(dir, mode, kv, { ...(readOnly ? { readOnly } : {}), vectors: !!env.DOP_EMBED_MODEL, backup, now, log, cluster: kv, env });
      } catch (e) { kv.close(); throw e; }
    }
    open.set(key, { p, refs: 1 });
    if (ns !== undefined) openNs.set(ns, { key, dir });
    return p;
  }

  /** The record of a profile directory this process has open, if any (the files of the profile go there). */
  static openAt(dir: string): RecordProfile | undefined { return open.get(dirKey(dir))?.p; }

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
  /** Every file of the profile in the record . */
  files(): { name: string; text: string; at: number }[] {
    const ids = this.kv.ids(FILE_COLL);
    if (!ids.length) return [];
    return this.kv.getBodies(FILE_COLL, ids).filter((b): b is string => !!b).map((b) => JSON.parse(b) as { name: string; text: string; at: number }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** One user of the profile is done; the last one closes the store (and releases the lease). */
  release(): void {
    const key = dirKey(this.dir);
    const s = open.get(key);
    if (!s || s.p !== this) { this.close(); return; }
    if (--s.refs > 0) return;
    open.delete(key);
    for (const [ns, h] of openNs) if (h.key === key) openNs.delete(ns);
    this.close();
  }
  private close(): void {
    if (this.closed) return;
    if (this.histTimer) clearInterval(this.histTimer);
    if (this.hist) this.noteHistory(true); // a process that lived a minute (core, not a command): its last minutes too
    this.closed = true;
    try { this.kv.close(); } catch { /* closed */ }
  }

  health(): RecordHealth { return this.look().health; }

  /**
   * GET /api/store/metrics in the record mode (the store's page and its card on Fleet → Operators): Health's numbers
   * and a status; unless `series` is false, the history per hour, the records of each table and (an embedded store)
   * the engine's own numbers. All of it is this profile's alone. On a store cluster the cluster is only its health
   * (`cluster`: replicas answering, leader, placement): the whole view (applied and snapshot indexes, term, the
   * engine's totals) grows with every profile's writes, so it is never part of a profile's answer.
   */
  metrics(range: '24h' | '7d' = '24h', o: { series?: boolean } = {}): RecordMetrics {
    const { health } = this.look();
    const now = this.now();
    let more: Pick<RecordMetrics, 'series' | 'engine' | 'records'> = {};
    if (o.series !== false && !this.closed && !(this.cluster && !this.cluster.available())) {
      this.noteHistory();
      try {
        const hist = this.hist ?? StoreHistory.read(this.getFile(HISTORY_FILE)?.text);
        const { records, engine } = this.size(now);
        more = { series: hist.series(range, now), records, ...(engine ? { engine } : {}) };
      } catch { /* the page shows the rest */ }
    }
    return { ...more, ...health, now, ...recordStatus(health) };
  }

  private look(): { health: RecordHealth; view?: ClusterView } {
    const s = [this.rows.stats, this.config.stats];
    const count = s.reduce((n, x) => n + x.txns, 0);
    const lease = this.cluster ? (() => { try { const l = this.cluster!.lease(); return { held: l.held, ...(l.owner ? { owner: l.owner } : {}), ...(l.fence !== undefined ? { fence: l.fence } : {}) }; } catch { return { held: false }; } })() : undefined;
    // the cluster as the client's worker last saw it (no round trip); a reader keeps the backup it started with
    const view = this.cluster ? (() => { try { return this.cluster!.status(); } catch { return undefined; } })() : undefined;
    const backup = this.cluster ? (this.readOnly ? this.backup : liveBackup(this.backup, view, this.env, this.now())) : embeddedBackup(this.env, this.now());
    const health: RecordHealth = {
      mode: 'record', backend: this.mode, open: !this.closed, ...(this.readOnly ? { readOnly: this.readOnly } : {}), ...(lease ? { lease } : {}),
      backup, opened: this.opened,
      txns: { count, ops: s.reduce((n, x) => n + x.ops, 0), avgMs: count ? Math.round((s.reduce((n, x) => n + x.us, 0) / count / 1000) * 100) / 100 : 0, conflicts: s.reduce((n, x) => n + x.conflicts, 0), readBacks: s.reduce((n, x) => n + x.readBacks, 0), failures: s.reduce((n, x) => n + x.failures, 0) },
      tables: [this.rows, this.config].flatMap((db) => [...db.tables.values()].map((t) => ({ name: t.name, part: db.part, rows: t.rows ? t.rows.size : null, mode: t.use.mode }))),
      ...(this.cluster ? { roundTrips: this.cluster.roundTrips } : {}),
      ...(view ? { cluster: recordCluster(view, this.placement) } : {}),
    };
    return { health, ...(view ? { view } : {}) };
  }
}
