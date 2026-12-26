/**
 * The embedded store beside SQLite (DOP_STORE=kurwa-dual): the double-write release of the store switch.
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
 *   pollers    (phase 3 step 1, ADR 0017) what the pollers did: the last 50 runs of each component as a ring
 *              (`tele.poller_run`, trimmed by the store in the same write), the hours and days as records with a
 *              unique key (component, hour | day) and ordered indexes both ways (`tele.poller_hour`, `tele.poller_day`).
 *              Needs a store with schemas (step 0); its first use changes the store's format (an older store module
 *              refuses it), so it is off unless named in DOP_STORE_DUAL.
 *   fleet      (phase 3 step 1) what skt-agent reports from plain machines: the last report of each machine
 *              (`tele.machines`, a unique key (workspace, source, node)), its events (`tele.machine_events`, SQLite's
 *              id, an ordered index (workspace, source, node, at)) and its gauge per quarter hour, one record per
 *              machine and UTC day holding that day's slots (`tele.machine_gauge_day`, a unique key and an ordered
 *              index (workspace, source, node, day)): a page of 30 days reads 30 records, not 2 880. Records, not
 *              chains: SQLite drops events after a year and when a machine is forgotten, and the store drops them with
 *              it. Needs step 0, off unless named, as pollers.
 *   sessions   (phase 3 step 1) what workers did in each task's session: every event as a record (`agent.session_events`,
 *              SQLite's seq, ordered indexes (task, seq), (task, step, seq) and (seq)), changed with SQLite when old
 *              output loses its text and removed when a session is swept; and every event as it came, in the chain
 *              `agent.session_events` (kind, step, stream, size and the SHA-256 of its text, not the text itself): the
 *              order of what a worker ran is tamper-evident although the text is trimmed and the records swept. The
 *              newest seq of each task is kept beside them (`agent.session_heads`) for the live view.
 *              Needs step 0, off unless named. With a store module that has them (ADR 0017 §5.1), the event bodies are
 *              kept on disk (`coldBodies`, a memory-mapped segment) and the records have no per-field index (read by
 *              their ordered indexes only); pages are read as one JSON text (`listIndexJson`); and the chain is closed
 *              every hour past 2 × DOP_STORE_CHAIN_KEEP rows (default 20 000) by a checkpoint signed with the chain
 *              key (see chainKeys), keeping the newest DOP_STORE_CHAIN_KEEP rows: the closed rows go to an archive
 *              file beside the chain, the rest verifies from the checkpoint. The bodies on disk change the store's
 *              format again (snapshot `KWS4`: a module without them refuses the store).
 *   dedup      (phase 3 step 2) the effect ledger: events seen (`seen`), messages posted once (`once_post`) and denied
 *              keys (`deny`) as key sets (`fx.seen`, `fx.once_post`, `fx.deny`): a key is kept by the first 128 bits of
 *              its SHA-256 with its time, its expiry and (deny) its reason, ~49 bytes whatever its length; "seen?" and
 *              "denied?" are point reads. Needs a store module with key sets (newer than step 0); off unless named.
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
import { createHash, hkdfSync, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { canonicalJson, sha256 } from './hash.js';
import type { KurwaChainRow, KurwaCheckpoint, KurwaStore } from './kurwa.js';
import { SetDigest, isUnavailable, type ClusterView, type MirrorCluster } from './kurwa-cluster.js';
import { ROW_PARTS, type RowMirror, type RowsHealth, type RowsReport } from './store-rows.js';
import { FtsTerms, evalQueries, ftsQuery, searchEval, type SearchEval } from './search-eval.js';
import { KindTimings, OP_KINDS, PART_COLLS, PART_OF, SAMPLE_FIELDS, Sampler, Versus, addonSha, diskOf, snapshotFormat, type DiskView, type Sample, type StoreMetrics } from './store-metrics.js';

export type StorePart = 'knowledge' | 'spend' | 'audit' | 'pollers' | 'fleet' | 'sessions' | 'dedup';
export const STORE_PARTS: readonly StorePart[] = ['knowledge', 'spend', 'audit', 'pollers', 'fleet', 'sessions', 'dedup'];
/** The runs kept per poller (sqlite.ts POLLER_RUNS): the ring of `tele.poller_run`. */
export const POLLER_RING = 50;
const GENESIS = '0'.repeat(64);
const NEVER = Number.MAX_SAFE_INTEGER;
const MICRO = 1e6;

type Row = Record<string, SQLInputValue>;

/** DOP_STORE=kurwa-dual turns the double write on; DOP_STORE_DUAL names the parts (default: knowledge). */
export function dualParts(env: NodeJS.ProcessEnv = process.env): Set<StorePart> | undefined {
  // kurwa-cluster-dual: the same double write, the store cluster the mirror (kurwa-cluster.ts)
  if (env.DOP_STORE !== 'kurwa-dual' && env.DOP_STORE !== 'kurwa-cluster-dual') return undefined;
  // rows and config (every table of state.db and config.db) are kept by store-rows.ts beside these parts
  const raw = (env.DOP_STORE_DUAL ?? 'knowledge').split(',').map((x) => x.trim()).filter((x) => x && !(ROW_PARTS as readonly string[]).includes(x));
  const bad = raw.filter((x) => !READY.includes(x as StorePart));
  if (bad.length) throw new Error(`DOP_STORE_DUAL: ${bad.join(', ')} cannot be written double yet (this build: ${READY.join(', ')})`);
  return new Set(raw as StorePart[]);
}
/** The parts this build writes double (each moves over in its own release). */
const READY: readonly StorePart[] = ['knowledge', 'spend', 'audit', 'pollers', 'fleet', 'sessions', 'dedup'];

/**
 * DOP_STORE_READ names the parts whose reads the store answers (the read switch of ADR 0004 §5.4), among the parts
 * written double. Never throws: a name that is not a part, or a part not written double, is held on SQLite with the
 * reason, shown in Health. Unset or empty: SQLite answers every read, as before.
 */
export function readParts(env: NodeJS.ProcessEnv = process.env, dual: Set<StorePart> = dualParts(env) ?? new Set()): { parts: Set<StorePart>; held: Record<string, string>; waitMs?: number } {
  const parts = new Set<StorePart>();
  // DOP_STORE_READ_WAIT_HOURS: how long a part's side-by-side reads run clean before the store answers it (0–168,
  // default 168 = a week). A difference or an error still sends the part back to SQLite at once.
  const w = (env.DOP_STORE_READ_WAIT_HOURS ?? '').trim();
  const waitMs = /^\d{1,3}$/.test(w) && Number(w) <= 168 ? Number(w) * 3_600_000 : undefined;
  const held: Record<string, string> = {};
  for (const x of (env.DOP_STORE_READ ?? '').split(',').map((y) => y.trim()).filter(Boolean)) {
    if ((ROW_PARTS as readonly string[]).includes(x)) held[x] = 'kept for the record mode (DOP_STORE=kurwa): its reads move with the record, not one by one';
    else if (!STORE_PARTS.includes(x as StorePart)) held[x] = `not a part (${STORE_PARTS.join(', ')})`;
    else if (!dual.has(x as StorePart)) held[x] = 'not written double (add it to DOP_STORE_DUAL first)';
    else parts.add(x as StorePart);
  }
  return { parts, held, ...(waitMs !== undefined ? { waitMs } : {}) };
}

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
  pollers: [
    `CREATE TRIGGER IF NOT EXISTS store_pd_i AFTER INSERT ON poller_day BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('pd', NEW.component || char(31) || NEW.day); END`,
    `CREATE TRIGGER IF NOT EXISTS store_pd_u AFTER UPDATE ON poller_day BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('pd', OLD.component || char(31) || OLD.day); INSERT INTO store_outbox (tbl, k) VALUES ('pd', NEW.component || char(31) || NEW.day); END`,
    `CREATE TRIGGER IF NOT EXISTS store_pd_d AFTER DELETE ON poller_day BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('pd', OLD.component || char(31) || OLD.day); END`,
    `CREATE TRIGGER IF NOT EXISTS store_ph_i AFTER INSERT ON poller_hour BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('ph', NEW.component || char(31) || NEW.hour); END`,
    `CREATE TRIGGER IF NOT EXISTS store_ph_u AFTER UPDATE ON poller_hour BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('ph', OLD.component || char(31) || OLD.hour); INSERT INTO store_outbox (tbl, k) VALUES ('ph', NEW.component || char(31) || NEW.hour); END`,
    `CREATE TRIGGER IF NOT EXISTS store_ph_d AFTER DELETE ON poller_hour BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('ph', OLD.component || char(31) || OLD.hour); END`,
    `CREATE TRIGGER IF NOT EXISTS store_pr_i AFTER INSERT ON poller_run BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('pr', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_pr_u AFTER UPDATE ON poller_run BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('pr', OLD.id); INSERT INTO store_outbox (tbl, rid) VALUES ('pr', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_pr_d AFTER DELETE ON poller_run BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('pr', OLD.id); END`,
  ],
  fleet: [
    `CREATE TRIGGER IF NOT EXISTS store_mc_i AFTER INSERT ON machines BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('mc', NEW.workspace || char(31) || NEW.source || char(31) || NEW.node); END`,
    `CREATE TRIGGER IF NOT EXISTS store_mc_u AFTER UPDATE ON machines BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('mc', OLD.workspace || char(31) || OLD.source || char(31) || OLD.node); INSERT INTO store_outbox (tbl, k) VALUES ('mc', NEW.workspace || char(31) || NEW.source || char(31) || NEW.node); END`,
    `CREATE TRIGGER IF NOT EXISTS store_mc_d AFTER DELETE ON machines BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('mc', OLD.workspace || char(31) || OLD.source || char(31) || OLD.node); END`,
    `CREATE TRIGGER IF NOT EXISTS store_me_i AFTER INSERT ON machine_events BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('me', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_me_u AFTER UPDATE ON machine_events BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('me', OLD.id); INSERT INTO store_outbox (tbl, rid) VALUES ('me', NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_me_d AFTER DELETE ON machine_events BEGIN INSERT INTO store_outbox (tbl, rid) VALUES ('me', OLD.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_mg_i AFTER INSERT ON machine_gauge BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('mg', NEW.workspace || char(31) || NEW.source || char(31) || NEW.node || char(31) || NEW.slot); END`,
    `CREATE TRIGGER IF NOT EXISTS store_mg_u AFTER UPDATE ON machine_gauge BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('mg', OLD.workspace || char(31) || OLD.source || char(31) || OLD.node || char(31) || OLD.slot); INSERT INTO store_outbox (tbl, k) VALUES ('mg', NEW.workspace || char(31) || NEW.source || char(31) || NEW.node || char(31) || NEW.slot); END`,
    `CREATE TRIGGER IF NOT EXISTS store_mg_d AFTER DELETE ON machine_gauge BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('mg', OLD.workspace || char(31) || OLD.source || char(31) || OLD.node || char(31) || OLD.slot); END`,
  ],
  sessions: [
    `CREATE TRIGGER IF NOT EXISTS store_se_i AFTER INSERT ON session_events BEGIN INSERT INTO store_outbox (tbl, rid, k) VALUES ('se', NEW.seq, 'i'); END`,
    `CREATE TRIGGER IF NOT EXISTS store_se_u AFTER UPDATE ON session_events BEGIN INSERT INTO store_outbox (tbl, rid, k) VALUES ('se', OLD.seq, 'u'); INSERT INTO store_outbox (tbl, rid, k) VALUES ('se', NEW.seq, 'u'); END`,
    `CREATE TRIGGER IF NOT EXISTS store_se_d AFTER DELETE ON session_events BEGIN INSERT INTO store_outbox (tbl, rid, k) VALUES ('se', OLD.seq, 'd'); END`,
  ],
  dedup: [
    `CREATE TRIGGER IF NOT EXISTS store_sn_i AFTER INSERT ON seen BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('sn', NEW.source || char(31) || NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_sn_u AFTER UPDATE ON seen BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('sn', OLD.source || char(31) || OLD.id); INSERT INTO store_outbox (tbl, k) VALUES ('sn', NEW.source || char(31) || NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_sn_d AFTER DELETE ON seen BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('sn', OLD.source || char(31) || OLD.id); END`,
    `CREATE TRIGGER IF NOT EXISTS store_op_i AFTER INSERT ON once_post BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('op', NEW.key); END`,
    `CREATE TRIGGER IF NOT EXISTS store_op_u AFTER UPDATE ON once_post BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('op', OLD.key); INSERT INTO store_outbox (tbl, k) VALUES ('op', NEW.key); END`,
    `CREATE TRIGGER IF NOT EXISTS store_op_d AFTER DELETE ON once_post BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('op', OLD.key); END`,
    `CREATE TRIGGER IF NOT EXISTS store_dn_i AFTER INSERT ON deny BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('dn', NEW.key); END`,
    `CREATE TRIGGER IF NOT EXISTS store_dn_u AFTER UPDATE ON deny BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('dn', OLD.key); INSERT INTO store_outbox (tbl, k) VALUES ('dn', NEW.key); END`,
    `CREATE TRIGGER IF NOT EXISTS store_dn_d AFTER DELETE ON deny BEGIN INSERT INTO store_outbox (tbl, k) VALUES ('dn', OLD.key); END`,
  ],
};
const TRIGGER_NAMES: Record<StorePart, string[]> = {
  knowledge: ['store_kf_i', 'store_kf_u', 'store_kf_d', 'store_kl_i', 'store_kl_u', 'store_kl_d'],
  spend: ['store_sp_i', 'store_sp_u', 'store_sp_d', 'store_qt_i', 'store_qt_u', 'store_qt_d'],
  audit: [],
  pollers: ['store_pd_i', 'store_pd_u', 'store_pd_d', 'store_ph_i', 'store_ph_u', 'store_ph_d', 'store_pr_i', 'store_pr_u', 'store_pr_d'],
  fleet: ['store_mc_i', 'store_mc_u', 'store_mc_d', 'store_me_i', 'store_me_u', 'store_me_d', 'store_mg_i', 'store_mg_u', 'store_mg_d'],
  sessions: ['store_se_i', 'store_se_u', 'store_se_d'],
  dedup: ['store_sn_i', 'store_sn_u', 'store_sn_d', 'store_op_i', 'store_op_u', 'store_op_d', 'store_dn_i', 'store_dn_u', 'store_dn_d'],
};
const PART_TABLES: Record<StorePart, string[]> = { knowledge: ['kf', 'kl'], spend: ['sp', 'qt'], audit: [], pollers: ['pd', 'ph', 'pr'], fleet: ['mc', 'me', 'mg'], sessions: ['se'], dedup: ['sn', 'op', 'dn'] };
/** The outbox id each outbox-following part has applied, kept in the store's cache (spend keeps its own as a counter). */
const OUTBOX_MARK: Partial<Record<StorePart, string>> = { knowledge: 'mirror:outbox:records', pollers: 'mirror:outbox:pollers', fleet: 'mirror:outbox:fleet', sessions: 'mirror:outbox:sessions', dedup: 'mirror:outbox:dedup' };

// ---------------------------------------------------------------- poller telemetry (phase 3 step 1)
/** The collections of the pollers part: one SQLite table each, the row as canonical JSON the body. */
export const POLLER_COLLS = { day: 'tele.poller_day', hour: 'tele.poller_hour', run: 'tele.poller_run', last: 'tele.poller_last' } as const;
const POLLER_SCHEMAS = {
  [POLLER_COLLS.day]: { version: 1, unique: [{ name: 'key', fields: ['component', 'day'] }], indexes: [{ name: 'by_day', fields: ['day', 'component'] }, { name: 'by_component', fields: ['component', 'day'] }] },
  [POLLER_COLLS.hour]: { version: 1, unique: [{ name: 'key', fields: ['component', 'hour'] }], indexes: [{ name: 'by_hour', fields: ['hour', 'component'] }, { name: 'by_component', fields: ['component', 'hour'] }] },
  [POLLER_COLLS.run]: { version: 1, keepLast: { by: ['component'], keep: POLLER_RING } },
  // the day row of each component with its newest run (the stats' "last"), kept with every day row applied
  [POLLER_COLLS.last]: { version: 1, unique: [{ name: 'component', fields: ['component'] }] },
};
type PollerKind = 'day' | 'hour';

// ---------------------------------------------------------------- machine telemetry (phase 3 step 1)
/** The collections of the fleet part: one SQLite table each, the row as canonical JSON the body. */
export const FLEET_COLLS = { machines: 'tele.machines', events: 'tele.machine_events', gauge: 'tele.machine_gauge_day' } as const;
const DAY_MS = 86_400_000;
const dayOf = (slot: number) => Math.floor(slot / DAY_MS) * DAY_MS;
const FLEET_SCHEMAS = {
  [FLEET_COLLS.machines]: { version: 1, unique: [{ name: 'key', fields: ['workspace', 'source', 'node'] }], indexes: [{ name: 'by_source', fields: ['workspace', 'source', 'node'] }] },
  [FLEET_COLLS.events]: { version: 1, indexes: [{ name: 'by_node', fields: ['workspace', 'source', 'node', 'at'] }] },
  [FLEET_COLLS.gauge]: { version: 1, unique: [{ name: 'key', fields: ['workspace', 'source', 'node', 'day'] }], indexes: [{ name: 'by_node', fields: ['workspace', 'source', 'node', 'day'] }] },
};
// ---------------------------------------------------------------- worker sessions (phase 3 step 1)
/** The records of the session events and the chain of them as they came (the same name). */
export const SESSION_EVENTS = 'agent.session_events';
/** The newest seq of each task (the live view's "what changed since"), kept with every event applied. */
export const SESSION_HEADS = 'agent.session_heads';
const SESSION_SCHEMA = { version: 1, indexes: [{ name: 'by_task', fields: ['task', 'seq'] }, { name: 'by_step', fields: ['task', 'step', 'seq'] }, { name: 'by_seq', fields: ['seq'] }] };
/** With a module that keeps bodies on disk: bodies in the segment, no per-field index (the reads go by ordered indexes). */
const SESSION_SCHEMA_COLD = { ...SESSION_SCHEMA, version: 2, coldBodies: true, fieldIndex: false };
/** How the session events are laid out; another layout is copied again at start (as knowledge's LAYOUT). */
const SESSION_LAYOUT = 'cold-1';
/** Rows of the sessions chain kept after a checkpoint (DOP_STORE_CHAIN_KEEP); a checkpoint is made past twice this. */
const CHAIN_KEEP = 20_000;
/** A checkpoint is looked for, and the chain verified with the keys, this often. */
const CHAIN_EVERY = 3_600_000;
const HEADS_SCHEMA = { version: 1, unique: [{ name: 'task', fields: ['task'] }], indexes: [{ name: 'by_seq', fields: ['seq'] }] };
/** What the chain keeps of an event: all but its text, which it keeps as a SHA-256 (the text of old output is trimmed later). */
function sessionLink(r: Row): { at: number; task: string; actor: string; kind: string; data: Record<string, unknown> } {
  const trimmed = r.trimmed == null ? undefined : Number(r.trimmed);
  return {
    at: Number(r.at), task: String(r.task), actor: 'worker', kind: `session.${String(r.kind)}`,
    data: {
      seq: Number(r.seq), step: r.step == null ? null : String(r.step), stream: r.stream == null ? null : String(r.stream), ref: r.ref == null ? null : Number(r.ref),
      data: r.data == null ? null : JSON.parse(String(r.data)), bytes: Number(r.bytes) + (trimmed ?? 0),
      ...(trimmed === undefined ? { text: sha256(String(r.text)) } : { trimmed }),
    },
  };
}

// ---------------------------------------------------------------- the chain key (checkpoints)
/** The keys of chain checkpoints: `current` signs new ones; `all` (current and earlier ones) check them. */
/**
 * The store module can hold the sessions part lean: bodies on disk, no per-field index, pages as JSON parts, chain
 * checkpoints. A module with the first and not the second (it ignores `fieldIndex`) keeps the layout of before: a
 * copy made by it would be taken for a lean one later and keep its field index.
 */
export function leanSessions(kv: KurwaStore): boolean {
  if (!kv.chainCheckpoint || !kv.listIndexJson) return false;
  // the store cluster says it itself (its client comes with checkpoints only from the release that has the lean layout)
  const said = (kv as { leanSessions?: unknown }).leanSessions;
  if (typeof said === 'boolean') return said;
  try {
    // a module that knows `fieldIndex` also gives page reads as an array of JSON texts, not one text
    const n = (kv as unknown as { n?: { getJson?: (coll: string, ids: number[]) => unknown } }).n;
    return Array.isArray(n?.getJson?.(SESSION_EVENTS, []));
  } catch {
    return false;
  }
}

export interface ChainKeys { current?: { id: string; key: Buffer }; all: Record<string, Buffer>; source: 'file' | 'derived' | 'cluster' | 'none'; error?: string }

/**
 * The store cluster's chain key: the replicas hold the keys (their checkpointKeys Secret) and sign with the one of
 * DOP_STORE_CLUSTER_CKPT_KEY_ID; core holds no key (an empty one stands for it: it is never sent).
 */
export function clusterChainKeys(c: Pick<MirrorCluster, 'checkpointKeyId'>): ChainKeys {
  if (!c.checkpointKeyId) return { all: {}, source: 'none', error: 'set DOP_STORE_CLUSTER_CKPT_KEY_ID: a key id of the replicas\' checkpointKeys Secret' };
  return { current: { id: c.checkpointKeyId, key: Buffer.alloc(0) }, all: {}, source: 'cluster' };
}
const codeOf = (e: unknown): string => String((e as { code?: unknown })?.code ?? '');

/**
 * The chain key, never in the store or the data folder:
 *   DOP_STORE_CHAIN_KEYS_FILE  lines `<key id> <base64 key>` (32 bytes or more): the first signs, every line checks.
 *                              Rotation: put the new key first and keep the old line, so earlier checkpoints still
 *                              verify; drop an old line only when no checkpoint signed by it is kept.
 *   else DOP_STORE_KEY_FILE    the credential store's master key: the chain key is derived from it (HKDF-SHA-256,
 *                              its own label), id `store-` + 12 hex digits of its SHA-256. Nothing new to keep.
 *   else none: no checkpoint is made (the chain is not trimmed), Health says why.
 */
export function chainKeys(env: NodeJS.ProcessEnv = process.env): ChainKeys {
  try {
    const file = env.DOP_STORE_CHAIN_KEYS_FILE;
    if (file) {
      const all: Record<string, Buffer> = {};
      let current: ChainKeys['current'];
      for (const line of readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
        const [id, b64] = line.split(/\s+/);
        const key = Buffer.from(b64 ?? '', 'base64');
        if (!id || !/^[A-Za-z0-9._-]{1,64}$/.test(id) || key.length < 32) throw new Error(`${file}: each line is "<key id> <base64 key of 32 bytes or more>"`);
        all[id] = key;
        current ??= { id, key };
      }
      if (!current) throw new Error(`${file}: no key`);
      return { current, all, source: 'file' };
    }
    const master = env.DOP_STORE_KEY_FILE;
    if (master && existsSync(master)) {
      const m = Buffer.from(readFileSync(master, 'utf8').trim(), 'base64');
      if (m.length !== 32) throw new Error(`${master} is not a key of the credential store`);
      const key = Buffer.from(hkdfSync('sha256', m, Buffer.alloc(0), 'dop chain checkpoint v1', 32));
      const id = `store-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
      return { current: { id, key }, all: { [id]: key }, source: 'derived' };
    }
    return { all: {}, source: 'none' };
  } catch (e) {
    return { all: {}, source: 'none', error: String((e as Error).message).split('\n')[0]!.slice(0, 200) };
  }
}

/** The sessions chain in Health: rows held, checkpoints, the last verify with the keys. */
export interface ChainHealth {
  first: number; last: number; checkpoints: number;
  lastCheckpoint?: { seq: number; at: number; made: number; keyId: string };
  signing: ChainKeys['source']; keyId?: string; keyError?: string;
  /** Why no checkpoint is made (no key, an older store module). */
  held?: string;
  verify?: { at: number; ok: boolean; from?: number; checkpoints?: number; unchecked?: number; reason?: string };
}

// ---------------------------------------------------------------- the effect ledger (phase 3 step 2)
/** The key sets of the dedup part, one a table. */
export const DEDUP_SETS = { seen: 'fx.seen', once: 'fx.once_post', deny: 'fx.deny' } as const;
type DedupTbl = 'sn' | 'op' | 'dn';
/** The key of a seen event in its set. */
export const seenKey = (source: string, id: string) => `${source}\u0000${id}`;
/** What a key set entry holds of each table's row: { key, at, exp, val? } (exp 0: never). */
const DEDUP: Record<DedupTbl, { set: string; table: string; entry: (r: Row) => { key: string; at: number; exp: number; val?: string } }> = {
  sn: { set: DEDUP_SETS.seen, table: 'seen', entry: (r) => ({ key: seenKey(String(r.source), String(r.id)), at: Number(r.at), exp: Number(r.expires) }) },
  op: { set: DEDUP_SETS.once, table: 'once_post', entry: (r) => ({ key: String(r.key), at: Number(r.at), exp: Number(r.expires) }) },
  dn: { set: DEDUP_SETS.deny, table: 'deny', entry: (r) => ({ key: String(r.key), at: Number(r.at), exp: 0, val: String(r.reason) }) },
};
/** The set's entries as lines in hash order: the same text from the file and from the store means the same set. */
/** Strings in SQLite's BINARY order (bytes), not JavaScript's (UTF-16 units). */
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Rows of a fleet table in one order on both sides (JavaScript's, not a collation's). */
const fleetKey = (r: Row) => [r.workspace, r.source, r.node].map(String).join('\u001f') + (r.slot === undefined ? '' : `\u001f${String(r.slot).padStart(16, '0')}`);
const byKey = (a: Row, b: Row) => { const x = fleetKey(a), y = fleetKey(b); return x < y ? -1 : x > y ? 1 : 0; };
const POLLER_KEY: Record<PollerKind, { table: string; col: 'day' | 'hour'; coll: string }> = {
  day: { table: 'poller_day', col: 'day', coll: POLLER_COLLS.day },
  hour: { table: 'poller_hour', col: 'hour', coll: POLLER_COLLS.hour },
};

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
/** Every call of the native store, timed by kind (the Health tile's ops/s, p50, p99; the KurwaDB page's kinds). */
function timed(kv: KurwaStore, t: KindTimings, clock: () => number): KurwaStore {
  return new Proxy(kv, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (typeof v !== 'function') return v;
      const name = String(prop);
      return (...a: unknown[]) => {
        const s = process.hrtime.bigint();
        try { return (v as (...x: unknown[]) => unknown).apply(target, a); } finally { t.add(name, Number(process.hrtime.bigint() - s) / 1000, clock()); }
      };
    },
  });
}
/** Microseconds since a process.hrtime.bigint(). */
const usSince = (s: bigint) => Number(process.hrtime.bigint() - s) / 1000;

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
  /** Where the mirror is: the embedded store beside state.db, or the store cluster (DOP_STORE=kurwa-cluster-dual). */
  backend: 'embedded' | 'cluster';
  /** The cluster: leader, voters, each replica's lag, the writer lease, and the pauses of the mirror. */
  cluster?: ClusterHealth;
  parts: StorePart[];
  open: boolean;
  /** Why the store is not written now (a write failed, the directory is held by another process, it cannot be loaded). */
  error?: string;
  errors: number;
  /** Shadow reads: compared answers and how many differed, since the parts were copied. */
  shadow: { compared: number; diffs: number; since: number; lastDiffAt?: number; /** The last difference of each part (the read switch waits a week per part). */ partLastDiffAt?: Partial<Record<StorePart, number>>; byKind: Record<string, { compared: number; diffs: number }>; /** Compared and differed per part (since this was kept). */ byPart?: Partial<Record<StorePart, { compared: number; diffs: number }>>; recent: { at: number; what: string; key: string }[] };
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
  /**
   * The read switch (DOP_STORE_READ): the parts asked for, the parts the store answers now, and why the others are
   * held on SQLite (not eligible yet, a difference, a failure). `store`: reads it answered; `fallbacks`: reads that
   * went back to SQLite on a difference or an error.
   */
  reads: { requested: string[]; serving: StorePart[]; held: Record<string, string>; store: number; fallbacks: number };
  /** The sessions chain (part sessions): rows held, checkpoints, the last verify with the chain keys. */
  sessionsChain?: ChainHealth;
  /** The effect ledger's key sets (part dedup): keys in each, memory they take. */
  dedup?: { seen: number; oncePost: number; deny: number; memoryKb?: number };
  /** Parts rows and config (store-rows.ts): every table of state.db and config.db as rows, the record mode's layout. */
  rows?: RowsHealth[];
}

/** The cluster as the mirror sees it (Health, the KurwaDB page). */
export interface ClusterHealth extends ClusterView {
  /** The mirror waits for the cluster (unreachable, no leader, the writer lease held by another process). */
  paused?: { since: number; why: string; tries: number };
  /** Pauses and resumes since start, and the time spent paused. */
  pauses: number; resumes: number; pausedMs: number;
  /** The pods of the cluster on the Kubernetes nodes (DOP_STORE_CLUSTER_PODS, filled by core). */
  placement?: { pods: number; ready: number; nodes: number; error?: string };
}

const WEEK = 7 * 86_400_000;
/** How the knowledge records are indexed: facts by the terms SQLite FTS5's tokenizer makes (one ranking for both). */
const LAYOUT = 'fts5-terms-1';
/** The search agreement is measured again this often. */
const EVAL_EVERY = 6 * 3_600_000;

export class StoreMirror {
  private broken?: string;
  private errors = 0;
  private readonly timings = new KindTimings();
  /** The KurwaDB page: the store against SQLite, the minute samples, the last errors and the causes of fallbacks. */
  private readonly versus: Versus;
  private readonly sampler = new Sampler();
  private sampleTimer?: NodeJS.Timeout;
  private readonly errorList: { at: number; message: string }[] = [];
  private readonly fallbackWhy: Record<string, number> = {};
  private readonly verified = new Map<string, { at: number; ok: boolean; rows: number; ms: number; reason?: string }>();
  private gen?: { generation: number; lastAt: number | null; since: number };
  private slow?: { at: number; disk: DiskView; counts: Map<string, number>; format: string | null };
  private lastWal?: { at: number; bytes: number; generation: number };
  private walKbPerMin: number | null = null;
  private readonly raw: KurwaStore;
  readonly kv: KurwaStore;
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
  /** The read switch: parts asked for (DOP_STORE_READ), names held at parse, parts sent back to SQLite until restart. */
  private readonly readReq: Set<StorePart>;
  private readonly readHeld: Record<string, string>;
  private readonly demoted = new Map<StorePart, string>();
  private readCount = { store: 0, fallbacks: 0 };
  private chainLook = 0;
  private chainVerified?: ChainHealth['verify'];
  /** Why the cluster made no checkpoint at the last try (an older command version, a key id it does not hold). */
  private ckptHeld?: string;
  /** Cluster mode: the mirror waits for the cluster (a failure of reach is a pause, not a broken store). */
  private paused?: { since: number; at: number; why: string; tries: number; serving: StorePart[] };
  private readonly pauseCount = { pauses: 0, resumes: 0, pausedMs: 0 };
  /** The shadow counters could not be read from the cluster at start: read them when it is back. */
  private shadowPending = false;
  /** Filled by core (Kubernetes): where the cluster's pods run. */
  placement?: ClusterHealth['placement'];

  constructor(private readonly db: DatabaseSync, raw: KurwaStore, readonly parts: Set<StorePart>, private readonly o: {
    dir: string; vectors: boolean; now?: () => number; shadowMs?: number; addedAtOpenMb?: number; log?: (s: string) => void;
    /** state.db (its size beside the store's on the KurwaDB page) and the variables (the store module's commit). */
    statePath?: string; env?: NodeJS.ProcessEnv;
    /** Parts whose reads the store answers once eligible (see readParts); none by default. */
    read?: { parts: Set<StorePart>; held: Record<string, string>; waitMs?: number };
    /** The keys of chain checkpoints (see chainKeys); none: no checkpoint is made. */
    chainKeys?: ChainKeys;
    /** Rows of the sessions chain kept after a checkpoint (default DOP_STORE_CHAIN_KEEP or 20 000). */
    chainKeep?: number;
    /** The store cluster as the mirror (DOP_STORE=kurwa-cluster-dual): `raw` is it. */
    cluster?: MirrorCluster;
    /** How long a pause lasts before the next try (default 30 s). */
    resumeMs?: number;
  }) {
    this.readReq = o.read?.parts ?? new Set();
    this.readHeld = o.read?.held ?? {};
    this.now = o.now ?? Date.now;
    this.shadowMs = o.shadowMs ?? 2000;
    this.kv = timed(raw, this.timings, this.now);
    this.raw = raw;
    this.versus = new Versus(this.now);
    let saved: string | undefined;
    try { saved = raw.cacheGet('meta:shadow'); } catch (e) {
      // the cluster is not there yet: the counters are read when it is (the mirror waits for it in start)
      if (!o.cluster || !isUnavailable(e)) throw e;
      this.shadowPending = true;
    }
    this.shadow = saved ? (JSON.parse(saved) as StoreHealth['shadow']) : { compared: 0, diffs: 0, since: this.now(), byKind: {}, recent: [] };
    // kept from the first start on: the week of side-by-side reads counts from here, whatever is read meanwhile
    if (!saved) this.shadowDirty = true;
    const ev = this.shadowPending ? undefined : raw.cacheGet('meta:search-eval');
    if (ev) this.evalResult = JSON.parse(ev) as SearchEval;
  }

  /** What copying the rows parts reported at start. */
  readonly rowReports: RowsReport[] = [];
  /** Parts rows and config: kept by their own mirrors over this store, applied with the other parts. */
  private readonly rowMirrors: RowMirror[] = [];
  private started = false;
  /** Copy (or verify) a rows mirror now when the mirror runs, else at start. */
  attachRows(rm: RowMirror): RowsReport | undefined {
    this.rowMirrors.push(rm);
    if (!this.started) return undefined;
    return rm.migrate();
  }
  detachRows(rm: RowMirror): void { const i = this.rowMirrors.indexOf(rm); if (i >= 0) this.rowMirrors.splice(i, 1); }
  rowsMirrors(): readonly RowMirror[] { return this.rowMirrors; }
  /** After a write of this process: the rows parts' outbox (cheap when it is empty). */
  afterWrite(): void { for (const rm of this.rowMirrors) rm.drain(); }

  /** The cluster's writer lease of this namespace; without it the mirror waits (another process writes it). */
  private takeLease(): boolean {
    const c = this.o.cluster;
    if (!c) return true;
    try {
      const l = c.acquire();
      if (l.ok) return true;
      this.pause(`another dop process writes this profile's part of the store cluster (${l.owner}; its lease ends ${new Date(l.exp).toISOString().slice(11, 19)} UTC unless renewed)`);
    } catch (e) { this.pause(String((e as Error).message ?? e).split('\n')[0]!.slice(0, 300)); }
    return false;
  }

  /**
   * Cluster mode: the store is away (or its writer lease is). SQLite answers everything meanwhile; nothing is written
   * to the cluster, the reads the store answered go to SQLite (counted as fallbacks), the side-by-side reads stop (none
   * is counted, none differs); every resumeMs the mirror looks again and, once back, applies the outbox from its marks.
   */
  private pause(why: string): void {
    const now = this.now();
    if (this.paused) { this.paused.why = why.slice(0, 300); return; }
    const serving = STORE_PARTS.filter((p) => this.reading(p));
    this.paused = { since: now, at: now, why: why.slice(0, 300), tries: 0, serving };
    this.pauseCount.pauses++;
    this.errorList.unshift({ at: now, message: `paused: ${why.slice(0, 280)}` });
    this.errorList.splice(20);
    this.broken = `the store cluster is not reachable now: ${why.slice(0, 300)}; SQLite answers everything and the mirror catches up when it is back (tried every ${Math.round((this.o.resumeMs ?? 30_000) / 1000)} s)`;
    this.o.log?.(`dop: ${this.broken}`);
  }

  /** The next try after a pause: the cluster, the lease, then what was not copied and what the outbox holds. */
  private resume(): boolean {
    const p = this.paused;
    const c = this.o.cluster;
    if (!p || !c) return true;
    const now = this.now();
    if (now - p.at < (this.o.resumeMs ?? 30_000)) return false;
    p.at = now;
    p.tries++;
    if (!c.probe()) { p.why = c.downSince()?.why ?? p.why; return false; }
    this.broken = undefined;
    this.paused = undefined;
    if (!this.takeLease()) { this.paused!.tries = p.tries; this.paused!.since = p.since; this.pauseCount.pauses--; return false; }
    this.pauseCount.resumes++;
    this.pauseCount.pausedMs += now - p.since;
    this.histLast.clear();
    this.o.log?.(`dop: the store cluster is back after ${Math.round((now - p.since) / 1000)} s; applying what SQLite wrote meanwhile`);
    try {
      if (this.shadowPending) {
        const saved = this.raw.cacheGet('meta:shadow');
        if (saved) this.shadow = JSON.parse(saved) as StoreHealth['shadow'];
        const ev = this.raw.cacheGet('meta:search-eval');
        if (ev) this.evalResult = JSON.parse(ev) as SearchEval;
        this.shadowPending = false;
        this.shadowDirty = !saved;
      }
      // the audit chain the cluster holds must still be the file's (a cluster rebuilt from an older backup is not)
      if (this.parts.has('audit') && this.migrated.audit?.ok) {
        const last = this.kv.chainLast('audit');
        const r = last.seq ? this.one('SELECT hash FROM audit WHERE seq = ?', last.seq) : undefined;
        if (last.seq && String(r?.hash ?? '') !== last.hash) { this.fail(new Error(`the cluster's audit chain differs from the file at row ${last.seq}: copy it again into an empty namespace`)); return false; }
      }
      // parts the cluster did not have when dop started (or a copy cut short) are copied now
      for (const part of STORE_PARTS) if (this.parts.has(part) && !this.migrated[part]?.ok && !this.broken) this.migrate(part);
    } catch (e) { this.fail(e); return false; }
    return !this.broken;
  }

  /** Copies the parts that are not in the store yet (or not from this file), then follows SQLite; every 30 s a look. */
  start(): MigrationReport[] {
    const out: MigrationReport[] = [];
    // cluster mode: the writer lease first (a second process on this file, or the core before this one, holds it)
    this.takeLease();
    for (const p of STORE_PARTS) if (this.parts.has(p)) out.push(this.migrate(p));
    this.started = true;
    for (const rm of this.rowMirrors) this.rowReports.push(rm.migrate());
    if (out.some((m) => m.part === 'knowledge' && m.result !== 'already')) this.evaluateSearch();
    this.timer = setInterval(() => this.tick(), 30_000);
    this.timer.unref?.();
    this.sample();
    this.sampleTimer = setInterval(() => this.sample(), 60_000);
    this.sampleTimer.unref?.();
    return out;
  }

  /** The background look: apply what other processes wrote, trim the outbox, keep the shadow counters. */
  tick(): void {
    if (this.paused && !this.resume()) return;
    this.drain();
    this.trim();
    if (this.live('knowledge') && this.now() - (this.evalResult?.at ?? 0) >= EVAL_EVERY) this.evaluateSearch();
    if (this.live('sessions') && this.now() - this.chainLook >= CHAIN_EVERY) this.checkpointSessions();
    if (this.shadowDirty && !this.broken) {
      try { this.kv.cacheSet('meta:shadow', JSON.stringify(this.shadow)); this.shadowDirty = false; } catch (e) { this.fail(e); }
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.sampleTimer) clearInterval(this.sampleTimer);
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
    // the cluster away (or the lease lost) is a pause: tried again, nothing is lost (SQLite is the record)
    if (this.o.cluster && isUnavailable(e)) { this.pause(String((e as Error).message ?? e).split('\n')[0]!); return; }
    this.paused = undefined;
    this.errors++;
    this.errorList.unshift({ at: this.now(), message: String((e as Error).message ?? e).split('\n')[0]!.slice(0, 300) });
    this.errorList.splice(20);
    this.broken = `the ${this.o.cluster ? 'store cluster' : 'embedded store'} failed: ${String((e as Error).message ?? e).split('\n')[0]!.slice(0, 300)}; it is not written until dop starts again (SQLite is complete)`;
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
        const t0 = process.hrtime.bigint();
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
        this.versus.storeApply('knowledge', usSince(t0), n);
      }
      // each part's apply timed per change (the KurwaDB page: the store's write against SQLite's)
      const applied = (part: StorePart, f: () => number) => { const t0 = process.hrtime.bigint(); const k = f(); this.versus.storeApply(part, usSince(t0), k); return k; };
      if (this.parts.has('spend') && this.migrated.spend?.ok) n += applied('spend', () => this.drainCounters());
      if (this.parts.has('audit') && this.migrated.audit?.ok) n += applied('audit', () => this.followAudit());
      if (this.parts.has('pollers') && this.migrated.pollers?.ok) n += applied('pollers', () => this.drainPollers());
      if (this.parts.has('fleet') && this.migrated.fleet?.ok) n += applied('fleet', () => this.drainFleet());
      if (this.parts.has('sessions') && this.migrated.sessions?.ok) n += applied('sessions', () => this.drainSessions());
      if (this.parts.has('dedup') && this.migrated.dedup?.ok) n += applied('dedup', () => this.drainDedup());
      for (const rm of this.rowMirrors) n += rm.drain();
    } catch (e) { this.fail(e); }
    return n;
  }

  // ---------------------------------------------------------------- pollers
  /** The step-0 calls the pollers part needs; a store module without them cannot hold it. */
  private step0(part: StorePart = 'pollers'): Required<Pick<KurwaStore, 'schemaSet' | 'listIndex' | 'getUnique' | 'seqNext'>> {
    const kv = this.kv;
    if (!kv.schemaSet || !kv.listIndex || !kv.getUnique || !kv.seqNext) throw new Error(`this store module has no schemas, ordered indexes or sequences (it predates ADR 0017 step 0): the ${part} part needs a newer one`);
    return kv as Required<Pick<KurwaStore, 'schemaSet' | 'listIndex' | 'getUnique' | 'seqNext'>>;
  }

  private pollerFields(kind: PollerKind | 'run', r: Row): Record<string, string | number> {
    if (kind === 'run') return { component: String(r.component), at: Number(r.at) };
    if (kind === 'hour') return { component: String(r.component), hour: Number(r.hour) };
    return { component: String(r.component), day: String(r.day), last_at: Number(r.last_at) };
  }

  /** One hour or day row of SQLite put into the store (by its unique key: the same record id again), or removed. */
  private putPollerKey(kind: PollerKind, component: string, key: string | number): void {
    const s0 = this.step0();
    const { table, col, coll } = POLLER_KEY[kind];
    const row = this.one(`SELECT * FROM ${table} WHERE component = ? AND ${col} = ?`, component, key);
    const have = s0.getUnique(coll, 'key', [component, key]);
    if (!row) { if (have) this.kv.delete(coll, have.id); }
    else this.kv.put(coll, [{ id: have?.id ?? s0.seqNext(coll), body: canonicalJson(row), fields: this.pollerFields(kind, row) }]);
    if (kind === 'day') this.refreshLast(component);
  }

  /** The newest day row of a component (largest last_at, then the later day) into `tele.poller_last`, or none. */
  private refreshLast(component: string): void {
    const s0 = this.step0();
    const days = this.kv.getBodies(POLLER_COLLS.day, s0.listIndex(POLLER_COLLS.day, { index: 'by_component', prefix: [component], limit: 1_000_000 })).map((b) => JSON.parse(b) as Row);
    let best: Row | undefined;
    for (const d of days) if (!best || Number(d.last_at) > Number(best.last_at) || (Number(d.last_at) === Number(best.last_at) && String(d.day) > String(best.day))) best = d;
    const have = s0.getUnique(POLLER_COLLS.last, 'component', [component]);
    if (!best) { if (have) this.kv.delete(POLLER_COLLS.last, have.id); return; }
    this.kv.put(POLLER_COLLS.last, [{ id: have?.id ?? s0.seqNext(POLLER_COLLS.last), body: canonicalJson(best), fields: { component } }]);
  }

  private putPollerRuns(ids: number[]): void {
    // removals first: SQLite gives a run id again once the table is empty (no AUTOINCREMENT), and a new low id put
    // beside the old high ones would fall out of the ring at once
    const rows: Row[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const got = this.q(`SELECT * FROM poller_run WHERE id IN (${part.map(() => '?').join(',')}) ORDER BY id`, ...part);
      const found = new Set(got.map((r) => Number(r.id)));
      for (const id of part) if (!found.has(id)) this.kv.delete(POLLER_COLLS.run, id);
      rows.push(...got);
    }
    for (let i = 0; i < rows.length; i += 500) this.kv.put(POLLER_COLLS.run, rows.slice(i, i + 500).map((r) => ({ id: Number(r.id), body: canonicalJson(r), fields: this.pollerFields('run', r) })));
  }

  private drainPollers(): number {
    let n = 0;
    for (;;) {
      const wm = this.applied('mirror:outbox:pollers');
      const rows = this.q("SELECT id, tbl, rid, k FROM store_outbox WHERE id > ? AND tbl IN ('pd', 'ph', 'pr') ORDER BY id LIMIT 5000", wm);
      if (!rows.length) break;
      const keys = new Map<string, [PollerKind, string, string | number]>();
      const runs = new Set<number>();
      for (const r of rows) {
        if (r.tbl === 'pr') { runs.add(Number(r.rid)); continue; }
        const [component, key] = String(r.k).split('\u001f') as [string, string];
        const kind: PollerKind = r.tbl === 'pd' ? 'day' : 'hour';
        keys.set(`${kind}\u001f${String(r.k)}`, [kind, component, kind === 'hour' ? Number(key) : key]);
      }
      for (const [kind, component, key] of keys.values()) this.putPollerKey(kind, component, key);
      // runs in id order: the store's ring keeps the newest of each component, as SQLite does
      this.putPollerRuns([...runs].sort((a, b) => a - b));
      this.kv.cacheSet('mirror:outbox:pollers', String(Number(rows.at(-1)!.id)));
      n += rows.length;
    }
    if (n) this.kv.sync();
    return n;
  }

  /** Store side of the poller reads (sqlite.ts maps the rows the same way for both). */
  pollerRunRows(component: string, limit: number): Row[] {
    const ids = this.kv.list(POLLER_COLLS.run, { field: 'component', eq: component, limit: 1_000_000 }).sort((a, b) => b - a).slice(0, limit);
    return this.kv.getBodies(POLLER_COLLS.run, ids).map((b) => JSON.parse(b) as Row);
  }
  pollerKeyRows(kind: PollerKind, from: string | number, component?: string): Row[] {
    const s0 = this.step0();
    const { coll } = POLLER_KEY[kind];
    const ids = component === undefined
      ? s0.listIndex(coll, { index: kind === 'day' ? 'by_day' : 'by_hour', gte: from, limit: 1_000_000 })
      : s0.listIndex(coll, { index: 'by_component', prefix: [component], gte: from, limit: 1_000_000 });
    return this.kv.getBodies(coll, ids).map((b) => JSON.parse(b) as Row);
  }
  pollerDayRows(day: string): Row[] {
    const ids = this.step0().listIndex(POLLER_COLLS.day, { index: 'by_day', prefix: [day], limit: 1_000_000 });
    return this.kv.getBodies(POLLER_COLLS.day, ids).map((b) => JSON.parse(b) as Row);
  }
  /** The newest day row of every component. */
  pollerLastRows(): Row[] { return this.kv.getBodies(POLLER_COLLS.last, this.kv.ids(POLLER_COLLS.last)).map((b) => JSON.parse(b) as Row); }

  // ---------------------------------------------------------------- fleet
  private fleetFields(r: Row): Record<string, string | number> {
    return { workspace: String(r.workspace), source: String(r.source), node: String(r.node), ...(r.day !== undefined ? { day: Number(r.day) } : {}), ...(r.id !== undefined ? { at: Number(r.at) } : {}) };
  }

  /** The gauge slots of one machine and UTC day as one record: [slot, improvement] in slot order. */
  private gaugeDay(rows: Row[]): { body: string; fields: Record<string, string | number> } {
    const r0 = rows[0]!;
    const b = { workspace: String(r0.workspace), source: String(r0.source), node: String(r0.node), day: dayOf(Number(r0.slot)), slots: rows.map((r) => [Number(r.slot), Number(r.improvement)]) };
    return { body: canonicalJson(b), fields: this.fleetFields(b as unknown as Row) };
  }

  /** One machine (k: workspace, source, node) or one machine's gauge day (k: …, day) put into the store by its unique key, or removed. */
  private putFleetKey(tbl: 'mc' | 'mg', k: string): void {
    const s0 = this.step0('fleet');
    const [ws, source, node, day] = k.split('\u001f') as [string, string, string, string?];
    if (tbl === 'mc') {
      const row = this.one('SELECT * FROM machines WHERE workspace = ? AND source = ? AND node = ?', ws, source, node);
      const have = s0.getUnique(FLEET_COLLS.machines, 'key', [ws, source, node]);
      if (!row) { if (have) this.kv.delete(FLEET_COLLS.machines, have.id); return; }
      this.kv.put(FLEET_COLLS.machines, [{ id: have?.id ?? s0.seqNext(FLEET_COLLS.machines), body: canonicalJson(row), fields: this.fleetFields(row) }]);
      return;
    }
    const d = Number(day);
    const rows = this.q('SELECT * FROM machine_gauge WHERE workspace = ? AND source = ? AND node = ? AND slot >= ? AND slot < ? ORDER BY slot', ws, source, node, d, d + DAY_MS);
    const have = s0.getUnique(FLEET_COLLS.gauge, 'key', [ws, source, node, d]);
    if (!rows.length) { if (have) this.kv.delete(FLEET_COLLS.gauge, have.id); return; }
    this.kv.put(FLEET_COLLS.gauge, [{ id: have?.id ?? s0.seqNext(FLEET_COLLS.gauge), ...this.gaugeDay(rows) }]);
  }

  /** Every gauge slot the store has, as SQLite's rows. */
  private gaugeRows(ids: number[], since = -Infinity): Row[] {
    const out: Row[] = [];
    for (const b of this.kv.getBodies(FLEET_COLLS.gauge, ids)) {
      const g = JSON.parse(b) as { workspace: string; source: string; node: string; slots: [number, number][] };
      for (const [slot, improvement] of g.slots) if (slot >= since) out.push({ workspace: g.workspace, source: g.source, node: g.node, slot, improvement });
    }
    return out;
  }

  private putMachineEvents(ids: number[]): void {
    // removals first, as for the poller runs: SQLite may give an id again once the newest rows are gone
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const got = this.q(`SELECT * FROM machine_events WHERE id IN (${part.map(() => '?').join(',')}) ORDER BY id`, ...part);
      const found = new Set(got.map((r) => Number(r.id)));
      for (const id of part) if (!found.has(id)) this.kv.delete(FLEET_COLLS.events, id);
      if (got.length) this.kv.put(FLEET_COLLS.events, got.map((r) => ({ id: Number(r.id), body: canonicalJson(r), fields: this.fleetFields(r) })));
    }
  }

  private drainFleet(): number {
    let n = 0;
    for (;;) {
      const wm = this.applied('mirror:outbox:fleet');
      const rows = this.q("SELECT id, tbl, rid, k FROM store_outbox WHERE id > ? AND tbl IN ('mc', 'me', 'mg') ORDER BY id LIMIT 5000", wm);
      if (!rows.length) break;
      const keys = new Map<string, 'mc' | 'mg'>();
      const events = new Set<number>();
      for (const r of rows) {
        if (r.tbl === 'me') { events.add(Number(r.rid)); continue; }
        // a gauge slot is applied as its day: the slots of one machine and day are one record
        let k = String(r.k);
        if (r.tbl === 'mg') { const i = k.lastIndexOf('\u001f'); k = `${k.slice(0, i)}\u001f${dayOf(Number(k.slice(i + 1)))}`; }
        keys.set(`${String(r.tbl)}\u001e${k}`, r.tbl as 'mc' | 'mg');
      }
      for (const [k, tbl] of keys) this.putFleetKey(tbl, k.slice(3));
      this.putMachineEvents([...events].sort((a, b) => a - b));
      this.kv.cacheSet('mirror:outbox:fleet', String(Number(rows.at(-1)!.id)));
      n += rows.length;
    }
    if (n) this.kv.sync();
    return n;
  }

  /** Store side of the fleet reads (sqlite.ts maps the rows the same way for both). */
  machineRows(ws: string, source: string): Row[] {
    const ids = this.step0('fleet').listIndex(FLEET_COLLS.machines, { index: 'by_source', prefix: [ws, source], limit: 1_000_000 });
    return this.kv.getBodies(FLEET_COLLS.machines, ids).map((b) => JSON.parse(b) as Row);
  }
  /** The newest `limit` events of a machine since a time, newest first (events of one time: the later id first). */
  machineEventRows(ws: string, source: string, node: string, since: number, limit: number): Row[] {
    const ids = this.step0('fleet').listIndex(FLEET_COLLS.events, { index: 'by_node', prefix: [ws, source, node], gte: since, desc: true, limit });
    return this.kv.getBodies(FLEET_COLLS.events, ids).map((b) => JSON.parse(b) as Row);
  }
  machineGaugeRows(ws: string, source: string, node: string, since: number): Row[] {
    const ids = this.step0('fleet').listIndex(FLEET_COLLS.gauge, { index: 'by_node', prefix: [ws, source, node], gte: dayOf(since), limit: 1_000_000 });
    return this.gaugeRows(ids, since);
  }

  // ---------------------------------------------------------------- sessions
  private sessionRecord(r: Row) {
    return { id: Number(r.seq), body: canonicalJson(r), fields: { task: String(r.task), seq: Number(r.seq), ...(r.step == null ? {} : { step: String(r.step) }) } };
  }

  /** Events as SQLite has them now into the records (removals first: SQLite gives a seq again once the newest are gone). */
  private putSessionEvents(seqs: number[]): Map<number, Row> {
    const rows = new Map<number, Row>();
    // the tasks these events belong to, before (a removed one) and after: their heads are made again
    const tasks = new Set<string>();
    for (let i = 0; i < seqs.length; i += 500) for (const b of this.kv.getBodies(SESSION_EVENTS, seqs.slice(i, i + 500))) tasks.add(String((JSON.parse(b) as Row).task));
    for (let i = 0; i < seqs.length; i += 500) {
      const part = seqs.slice(i, i + 500);
      const got = this.q(`SELECT * FROM session_events WHERE seq IN (${part.map(() => '?').join(',')}) ORDER BY seq`, ...part);
      for (const r of got) { rows.set(Number(r.seq), r); tasks.add(String(r.task)); }
      for (const s of part) if (!rows.has(s)) this.kv.delete(SESSION_EVENTS, s);
      if (got.length) this.kv.put(SESSION_EVENTS, got.map((r) => this.sessionRecord(r)));
    }
    for (const t of tasks) this.refreshHead(t);
    return rows;
  }

  private refreshHead(task: string): void {
    const s0 = this.step0('sessions');
    const top = this.one('SELECT MAX(seq) AS seq FROM session_events WHERE task = ?', task)?.seq;
    const have = s0.getUnique(SESSION_HEADS, 'task', [task]);
    if (top == null) { if (have) this.kv.delete(SESSION_HEADS, have.id); return; }
    this.kv.put(SESSION_HEADS, [{ id: have?.id ?? s0.seqNext(SESSION_HEADS), body: canonicalJson({ task, seq: Number(top) }), fields: { task, seq: Number(top) } }]);
  }

  /** New events at the end of the chain, in the order given. */
  private chainSessions(rows: Row[]): void {
    for (let i = 0; i < rows.length; i += 1000) {
      const last = this.kv.chainLast(SESSION_EVENTS);
      let prev = last.seq ? last.hash : GENESIS;
      let seq = last.seq;
      this.kv.chainImportMany(SESSION_EVENTS, rows.slice(i, i + 1000).map((r) => {
        const x = sessionLink(r);
        seq++;
        const hash = chainHash({ seq, at: x.at, task: x.task, actor: x.actor, kind: x.kind, data: x.data, prev });
        const row = { seq, at: x.at, task: x.task, actor: x.actor, kind: x.kind, data: canonicalJson(x.data), prev, hash };
        prev = hash;
        return row;
      }));
    }
  }

  /** The SQLite seq of the newest event in the chain (0: none). */
  private sessionChainTail(): number {
    const last = this.kv.chainLast(SESSION_EVENTS);
    return last.seq ? Number((JSON.parse(this.kv.chainRead(SESSION_EVENTS, last.seq, 1)[0]!.data) as { seq: number }).seq) : 0;
  }

  private drainSessions(): number {
    let n = 0;
    for (;;) {
      const wm = this.applied('mirror:outbox:sessions');
      const rows = this.q("SELECT id, rid, k FROM store_outbox WHERE id > ? AND tbl = 'se' ORDER BY id LIMIT 5000", wm);
      if (!rows.length) break;
      const touched = new Set<number>();
      const added: number[] = [];
      const seen = new Set<number>();
      for (const r of rows) {
        const s = Number(r.rid);
        touched.add(s);
        if (r.k === 'i' && !seen.has(s)) { seen.add(s); added.push(s); }
      }
      const now = this.putSessionEvents([...touched].sort((a, b) => a - b));
      // an event inserted and swept before it was applied is not in the chain: it is gone from the file too
      this.chainSessions(added.map((s) => now.get(s)).filter((r): r is Row => !!r));
      this.kv.cacheSet('mirror:outbox:sessions', String(Number(rows.at(-1)!.id)));
      n += rows.length;
    }
    if (n) this.kv.sync();
    return n;
  }

  /** Store side of the session reads (sqlite.ts maps the rows the same way for both). */
  sessionEventRows(task: string, after: number, limit: number, step?: string): Row[] {
    const s0 = this.step0('sessions');
    const q = step === undefined
      ? { index: 'by_task', prefix: [task], gte: Math.floor(after) + 1, limit }
      : { index: 'by_step', prefix: [task, step], gte: Math.floor(after) + 1, limit };
    // one JSON text for the page, parsed once (a module without it: the ids, then their bodies)
    if (this.kv.listIndexJson) return this.kv.listIndexJson(SESSION_EVENTS, q) as Row[];
    return this.kv.getBodies(SESSION_EVENTS, s0.listIndex(SESSION_EVENTS, q)).map((b) => JSON.parse(b) as Row);
  }
  /** The newest seq of each task with events after `after`, by task (at most 500 tasks). */
  sessionHeadRows(after: number): { task: string; seq: number }[] {
    const ids = this.step0('sessions').listIndex(SESSION_HEADS, { index: 'by_seq', gte: Math.floor(after) + 1, limit: 1_000_000 });
    return this.kv.getBodies(SESSION_HEADS, ids).map((b) => JSON.parse(b) as { task: string; seq: number }).sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0)).slice(0, 500);
  }
  /** The newest event closed by a checkpoint (its SQLite seq and time), kept in the store before the checkpoint is made. */
  private closedSessions(): { upto: number; seq: number; at: number } | undefined {
    const c = this.kv.cacheGet('meta:sessions:closed');
    return c ? (JSON.parse(c) as { upto: number; seq: number; at: number }) : undefined;
  }

  /**
   * Retention of the sessions chain: past 2 × keep rows held, close all but the newest `keep` with a checkpoint signed
   * by the chain key (rows to the archive file); then verify the chain with every key known. Never without a key.
   */
  checkpointSessions(): ChainHealth['verify'] {
    this.chainLook = this.now();
    if (!this.live('sessions')) return undefined;
    try {
      this.drain();
      const kv = this.kv;
      const key = this.o.chainKeys?.current;
      const keep = Math.max(1, this.o.chainKeep ?? CHAIN_KEEP);
      if (kv.chainCheckpoint && kv.chainFirst && key) {
        const first = kv.chainFirst(SESSION_EVENTS);
        const last = kv.chainLast(SESSION_EVENTS).seq;
        if (last - first + 1 > 2 * keep) {
          const upto = last - keep;
          const r = kv.chainRead(SESSION_EVENTS, upto, 1)[0];
          const before = kv.cacheGet('meta:sessions:closed');
          if (r) kv.cacheSet('meta:sessions:closed', JSON.stringify({ upto, seq: Number((JSON.parse(r.data) as { seq: number }).seq), at: Number(r.at) }));
          kv.sync();
          try {
            const c = kv.chainCheckpoint(SESSION_EVENTS, upto, { keyId: key.id, key: key.key, archive: true });
            this.ckptHeld = undefined;
            this.o.log?.(`dop: sessions chain: rows ..${c.seq} closed by a checkpoint signed with ${c.keyId} (${c.rows} rows), ${last - c.seq} kept`);
          } catch (e) {
            // the cluster refused this checkpoint (not every voter applies command version 2 yet, or no replica holds
            // the key id): nothing was closed; the chain keeps its rows and the next look tries again
            const code = codeOf(e);
            if (!this.o.cluster || (code !== 'KURWA_VERSION' && code !== 'KURWA_INVALID')) throw e;
            if (before === undefined) kv.cacheDel('meta:sessions:closed'); else kv.cacheSet('meta:sessions:closed', before);
            const why = code === 'KURWA_VERSION'
              ? 'the store cluster does not take chain checkpoints yet (command version 2: every voter must run a release that has it); tried again every hour'
              : `the store cluster refused the checkpoint (${String((e as Error).message).split('\n')[0]!.replace(/^KURWA_[A-Z_]+: /, '').slice(0, 160)}): is ${key.id} in the replicas' checkpointKeys Secret?`;
            if (why !== this.ckptHeld) this.o.log?.(`dop: sessions chain: no checkpoint: ${why}`);
            this.ckptHeld = why;
          }
        }
      }
      const v = kv.chainVerify(SESSION_EVENTS, this.o.chainKeys?.all);
      this.chainVerified = { at: this.now(), ok: v.ok, ...(v.from !== undefined ? { from: v.from } : {}), ...(v.checkpoints !== undefined ? { checkpoints: v.checkpoints } : {}), ...(v.unchecked !== undefined ? { unchecked: v.unchecked } : {}), ...(v.reason ? { reason: v.reason } : {}) };
      if (!v.ok) this.noteDiff(`chain:${SESSION_EVENTS}`, `${v.reason ?? 'broken'} at row ${v.brokenAt}`, 'sessions');
      return this.chainVerified;
    } catch (e) { this.fail(e); return undefined; }
  }

  private chainHealth(): ChainHealth | undefined {
    if (!this.live('sessions')) return undefined;
    try {
      const kv = this.kv;
      const keys = this.o.chainKeys ?? { all: {}, source: 'none' as const };
      const cks: KurwaCheckpoint[] = kv.chainCheckpoints?.(SESSION_EVENTS) ?? [];
      const lc = cks.at(-1);
      const held = !kv.chainCheckpoint ? (this.o.cluster ? 'this cluster client has no chain checkpoints over the network (kurwadb ade2fbd or later)' : 'this store module has no chain checkpoints')
        : !keys.current ? `no chain key (${keys.error ?? 'set DOP_STORE_CHAIN_KEYS_FILE or DOP_STORE_KEY_FILE'})` : this.ckptHeld;
      return {
        first: kv.chainFirst?.(SESSION_EVENTS) ?? 1, last: kv.chainLast(SESSION_EVENTS).seq, checkpoints: cks.length,
        ...(lc ? { lastCheckpoint: { seq: lc.seq, at: lc.at, made: lc.made, keyId: lc.keyId } } : {}),
        signing: keys.source, ...(keys.current ? { keyId: keys.current.id } : {}), ...(keys.error ? { keyError: keys.error } : {}),
        ...(held ? { held } : {}), ...(this.chainVerified ? { verify: this.chainVerified } : {}),
      };
    } catch { return undefined; }
  }

  sessionLastSeq(): number { return this.step0('sessions').listIndex(SESSION_EVENTS, { index: 'by_seq', desc: true, limit: 1 })[0] ?? 0; }

  // ---------------------------------------------------------------- dedup
  /** The key-set calls the dedup part needs; a store module without them cannot hold it. */
  private sets(): Required<Pick<KurwaStore, 'setPut' | 'setGet' | 'setFirst' | 'setDel' | 'setCount'>> & Pick<KurwaStore, 'setDrop'> {
    const kv = this.kv;
    // an older cluster client has no setDrop and no setScan: a copy into a namespace that has the sets already is found
    // by the count (verify); everything else is the same calls
    if (!kv.setPut || !kv.setGet || !kv.setFirst || !kv.setDel || !kv.setCount || (!this.o.cluster && (!kv.setDrop || !kv.setScan))) throw new Error('this store module has no key sets (it predates ADR 0017 step 2): the dedup part needs a newer one');
    return kv as Required<Pick<KurwaStore, 'setPut' | 'setGet' | 'setFirst' | 'setDel' | 'setCount'>> & Pick<KurwaStore, 'setDrop'>;
  }

  /** The row of a table by its outbox key, as SQLite has it now. */
  private dedupRow(tbl: DedupTbl, k: string): Row | undefined {
    if (tbl === 'sn') { const i = k.indexOf('\u001f'); return this.one('SELECT * FROM seen WHERE source = ? AND id = ?', k.slice(0, i), k.slice(i + 1)); }
    return this.one(`SELECT * FROM ${DEDUP[tbl].table} WHERE key = ?`, k);
  }

  private drainDedup(): number {
    const ks = this.sets();
    let n = 0;
    for (;;) {
      const wm = this.applied('mirror:outbox:dedup');
      const rows = this.q("SELECT id, tbl, k FROM store_outbox WHERE id > ? AND tbl IN ('sn', 'op', 'dn') ORDER BY id LIMIT 5000", wm);
      if (!rows.length) break;
      const keys = new Map<string, DedupTbl>();
      for (const r of rows) keys.set(`${String(r.tbl)}\u001e${String(r.k)}`, r.tbl as DedupTbl);
      const put: Record<DedupTbl, ReturnType<(typeof DEDUP)['sn']['entry']>[]> = { sn: [], op: [], dn: [] };
      const del: Record<DedupTbl, string[]> = { sn: [], op: [], dn: [] };
      for (const [k, tbl] of keys) {
        const raw = k.slice(3);
        const row = this.dedupRow(tbl, raw);
        if (row) put[tbl].push(DEDUP[tbl].entry(row));
        else del[tbl].push(tbl === 'sn' ? seenKey(raw.slice(0, raw.indexOf('\u001f')), raw.slice(raw.indexOf('\u001f') + 1)) : raw);
      }
      for (const tbl of ['sn', 'op', 'dn'] as const) {
        if (del[tbl].length) ks.setDel(DEDUP[tbl].set, del[tbl]);
        for (let i = 0; i < put[tbl].length; i += 1000) ks.setPut(DEDUP[tbl].set, put[tbl].slice(i, i + 1000));
      }
      this.kv.cacheSet('mirror:outbox:dedup', String(Number(rows.at(-1)!.id)));
      n += rows.length;
    }
    if (n) this.kv.sync();
    return n;
  }

  /** Store side of the dedup reads: is an event seen at `now`; the first denied key (in SQLite's key order) with its reason. */
  seenAt(source: string, id: string, now: number): boolean { const e = this.sets().setGet(DEDUP_SETS.seen, seenKey(source, id)); return !!e && (e.exp === 0 || e.exp > now); }
  deniedOf(keys: string[]): { key: string; reason: string } | undefined {
    const r = this.sets().setFirst(DEDUP_SETS.deny, [...new Set(keys)].sort(byBytes), Number.MIN_SAFE_INTEGER);
    return r ? { key: r.key, reason: r.val ?? '' } : undefined;
  }
  /** Keys in each set, and the memory the sets take (Health). */
  dedupCounts(): { seen: number; oncePost: number; deny: number; memoryKb?: number } {
    const ks = this.sets();
    return { seen: ks.setCount(DEDUP_SETS.seen), oncePost: ks.setCount(DEDUP_SETS.once), deny: ks.setCount(DEDUP_SETS.deny), ...(this.kv.setMemory ? { memoryKb: Math.round(this.kv.setMemory() / 1024) } : {}) };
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
      const out: KurwaChainRow[] = rows.map((r) => {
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
      if (this.parts.has('pollers') && this.migrated.pollers?.ok) this.db.prepare("DELETE FROM store_outbox WHERE tbl IN ('pd', 'ph', 'pr') AND id <= ?").run(this.applied('mirror:outbox:pollers'));
      if (this.parts.has('fleet') && this.migrated.fleet?.ok) this.db.prepare("DELETE FROM store_outbox WHERE tbl IN ('mc', 'me', 'mg') AND id <= ?").run(this.applied('mirror:outbox:fleet'));
      if (this.parts.has('sessions') && this.migrated.sessions?.ok) this.db.prepare("DELETE FROM store_outbox WHERE tbl = 'se' AND id <= ?").run(this.applied('mirror:outbox:sessions'));
      if (this.parts.has('dedup') && this.migrated.dedup?.ok) this.db.prepare("DELETE FROM store_outbox WHERE tbl IN ('sn', 'op', 'dn') AND id <= ?").run(this.applied('mirror:outbox:dedup'));
    } catch { /* busy: the next look */ }
  }

  backlog(): number {
    let n = 0;
    try {
      if (this.parts.has('knowledge')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl IN ('kf', 'kl')", this.broken ? 0 : this.applied('mirror:outbox:records'))?.n ?? 0);
      if (this.parts.has('spend')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl IN ('sp', 'qt')", this.broken ? 0 : this.kv.counterGet('mirror:outbox:counters'))?.n ?? 0);
      if (this.parts.has('audit')) n += Number(this.one('SELECT COALESCE(MAX(seq), 0) AS n FROM audit')?.n ?? 0) - (this.broken ? 0 : this.kv.chainLast('audit').seq);
      if (this.parts.has('pollers')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl IN ('pd', 'ph', 'pr')", this.broken ? 0 : this.applied('mirror:outbox:pollers'))?.n ?? 0);
      if (this.parts.has('fleet')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl IN ('mc', 'me', 'mg')", this.broken ? 0 : this.applied('mirror:outbox:fleet'))?.n ?? 0);
      if (this.parts.has('sessions')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl = 'se'", this.broken ? 0 : this.applied('mirror:outbox:sessions'))?.n ?? 0);
      if (this.parts.has('dedup')) n += Number(this.one("SELECT COUNT(*) AS n FROM store_outbox WHERE id > ? AND tbl IN ('sn', 'op', 'dn')", this.broken ? 0 : this.applied('mirror:outbox:dedup'))?.n ?? 0);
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
    let theirs: string | undefined;
    try { theirs = this.kv.cacheGet(`meta:migrated:${part}`); } catch (e) {
      if (!this.o.cluster || !isUnavailable(e)) throw e;
      rep.problems.push(String((e as Error).message).slice(0, 500));
      rep.ms = Date.now() - t0;
      this.migrated[part] = { at: rep.at, ok: false, counts: {} };
      this.fail(e);
      return rep;
    }
    const t = theirs ? (JSON.parse(theirs) as { token: string; layout?: string }) : undefined;
    let away: unknown;
    // a store indexed another way is copied again (the records are the same, their index is not)
    const same = !!mine && !!t && t.token === String(mine.token) && t.layout === this.layout(part) && !o.force;
    const triggersThere = TRIGGER_NAMES[part].every((t) => !!this.one("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?", t));
    try {
      if (same && triggersThere && !o.dryRun) {
        this.drainPart(part);
        this.verify(part, rep);
        rep.result = 'already';
        if (rep.problems.length) {
          // the file and the store went apart (a restored backup of one of them): copy again from the file
          this.o.log?.(`dop: the embedded store's ${part} differs from the file (${rep.problems.join('; ')}); copying it again`);
          this.noteDiff(`verify:${part}`, rep.problems[0] ?? '', part);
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
      if (this.o.cluster && isUnavailable(e)) away = e;
    }
    rep.ok = !rep.problems.length && rep.result !== 'failed';
    if (rep.result === 'failed' || !rep.ok) rep.result = rep.dryRun && !rep.problems.length ? rep.result : 'failed';
    rep.ms = Date.now() - t0;
    if (!rep.dryRun) {
      const at = rep.result === 'already' && theirs ? Number((JSON.parse(theirs) as { at: number }).at) : rep.at;
      this.migrated[part] = { at, ok: rep.ok, counts: rep.counts };
      if (!rep.ok) this.fail(away ?? new Error(`copying ${part}: ${rep.problems.join('; ')}`));
    }
    return rep;
  }

  /** How a part is laid out in this build with this store module (a copy made another way is made again). */
  private layout(part: StorePart): string | undefined {
    if (part === 'knowledge') return LAYOUT;
    if (part === 'sessions' && this.coldSessions()) return SESSION_LAYOUT;
    return undefined;
  }

  /** The store module keeps bodies on disk and closes chains with checkpoints (store ADR 0017 §5.1). */
  private coldSessions(): boolean { return (this.lean ??= leanSessions(this.kv)); }
  private lean?: boolean;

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
      const layout = this.layout(part);
      const report = JSON.stringify({ token, at: rep.at, counts: rep.counts, ...(layout ? { layout } : {}) });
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

  private noteDiff(what: string, key: string, part: StorePart): void {
    const now = this.now();
    this.shadow.diffs++;
    this.shadow.lastDiffAt = now;
    (this.shadow.partLastDiffAt ??= {})[part] = now;
    const bp = ((this.shadow.byPart ??= {})[part] ??= { compared: 0, diffs: 0 });
    bp.diffs++;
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
    } else if (part === 'pollers') {
      // the collections are made again from the file: schemas first (the ring and the unique keys act on every put)
      const s0 = this.step0();
      for (const [coll, def] of Object.entries(POLLER_SCHEMAS)) { this.kv.dropCollection(coll); s0.schemaSet(coll, def); }
      for (const kind of ['day', 'hour'] as const) {
        const { table, col, coll } = POLLER_KEY[kind];
        const rows = this.q(`SELECT * FROM ${table} ORDER BY component, ${col}`);
        for (let i = 0; i < rows.length; i += 1000) {
          const part = rows.slice(i, i + 1000);
          const first = s0.seqNext(coll, part.length);
          this.kv.put(coll, part.map((r, j) => ({ id: first + j, body: canonicalJson(r), fields: this.pollerFields(kind, r) })));
        }
      }
      for (const r of this.q('SELECT DISTINCT component FROM poller_day ORDER BY component')) this.refreshLast(String(r.component));
      this.putPollerRuns(this.q('SELECT id FROM poller_run ORDER BY id').map((r) => Number(r.id)));
      this.db.exec("DELETE FROM store_outbox WHERE tbl IN ('pd', 'ph', 'pr')");
      const top = Number(this.one("SELECT seq FROM sqlite_sequence WHERE name = 'store_outbox'")?.seq ?? 0);
      this.kv.cacheSet('mirror:outbox:pollers', String(top));
    } else if (part === 'fleet') {
      const s0 = this.step0('fleet');
      for (const [coll, def] of Object.entries(FLEET_SCHEMAS)) { this.kv.dropCollection(coll); s0.schemaSet(coll, def); }
      const ms = this.q('SELECT * FROM machines').sort(byKey);
      if (ms.length) { const first = s0.seqNext(FLEET_COLLS.machines, ms.length); for (let i = 0; i < ms.length; i += 1000) this.kv.put(FLEET_COLLS.machines, ms.slice(i, i + 1000).map((r, j) => ({ id: first + i + j, body: canonicalJson(r), fields: this.fleetFields(r) }))); }
      // the gauge by machine and day (SQLite's key order: one day's slots follow each other)
      const days: Row[][] = [];
      let cur: Row[] = [], key = '';
      for (const r of this.db.prepare('SELECT * FROM machine_gauge ORDER BY workspace, source, node, slot').iterate() as Iterable<Row>) {
        const k = `${String(r.workspace)}\u001f${String(r.source)}\u001f${String(r.node)}\u001f${dayOf(Number(r.slot))}`;
        if (k !== key && cur.length) { days.push(cur); cur = []; }
        key = k; cur.push(r);
      }
      if (cur.length) days.push(cur);
      if (days.length) { const first = s0.seqNext(FLEET_COLLS.gauge, days.length); for (let i = 0; i < days.length; i += 500) this.kv.put(FLEET_COLLS.gauge, days.slice(i, i + 500).map((d, j) => ({ id: first + i + j, ...this.gaugeDay(d) }))); }
      this.putMachineEvents(this.q('SELECT id FROM machine_events ORDER BY id').map((r) => Number(r.id)));
      this.db.exec("DELETE FROM store_outbox WHERE tbl IN ('mc', 'me', 'mg')");
      const top = Number(this.one("SELECT seq FROM sqlite_sequence WHERE name = 'store_outbox'")?.seq ?? 0);
      this.kv.cacheSet('mirror:outbox:fleet', String(top));
    } else if (part === 'sessions') {
      // the records are made again from the file; the chain is never made again: the file's events it has are left out
      // (an event is known by its seq, time and task: SQLite gives a seq again once the newest events are swept)
      const s0 = this.step0('sessions');
      this.kv.dropCollection(SESSION_EVENTS);
      s0.schemaSet(SESSION_EVENTS, this.coldSessions() ? SESSION_SCHEMA_COLD : SESSION_SCHEMA);
      this.kv.dropCollection(SESSION_HEADS);
      s0.schemaSet(SESSION_HEADS, HEADS_SCHEMA);
      const known = new Set<string>();
      const len = this.kv.chainLast(SESSION_EVENTS).seq;
      for (let from = this.kv.chainFirst?.(SESSION_EVENTS) ?? 1; from <= len; from += 5000) {
        for (const c of this.kv.chainRead(SESSION_EVENTS, from, 5000)) known.add(`${(JSON.parse(c.data) as { seq: number }).seq}\u001f${c.at}\u001f${c.task ?? ''}`);
      }
      // rows closed by a checkpoint are no longer read: the events up to the last one closed are in the chain
      const closed = this.closedSessions();
      const isNew = (r: Row) => !known.has(`${Number(r.seq)}\u001f${Number(r.at)}\u001f${String(r.task)}`)
        && !(closed && (Number(r.at) < closed.at || (Number(r.at) === closed.at && Number(r.seq) <= closed.seq)));
      const add: Row[] = [];
      const flush = () => { this.kv.put(SESSION_EVENTS, add.map((x) => this.sessionRecord(x))); this.chainSessions(add.filter(isNew)); add.length = 0; };
      for (const r of this.db.prepare('SELECT * FROM session_events ORDER BY seq').iterate() as Iterable<Row>) { add.push(r); if (add.length === 500) flush(); }
      if (add.length) flush();
      for (const r of this.q('SELECT task, MAX(seq) AS seq FROM session_events GROUP BY task')) this.kv.put(SESSION_HEADS, [{ id: s0.seqNext(SESSION_HEADS), body: canonicalJson({ task: String(r.task), seq: Number(r.seq) }), fields: { task: String(r.task), seq: Number(r.seq) } }]);
      this.db.exec("DELETE FROM store_outbox WHERE tbl = 'se'");
      const ob = Number(this.one("SELECT seq FROM sqlite_sequence WHERE name = 'store_outbox'")?.seq ?? 0);
      this.kv.cacheSet('mirror:outbox:sessions', String(ob));
    } else if (part === 'dedup') {
      const ks = this.sets();
      for (const tbl of ['sn', 'op', 'dn'] as const) {
        const { set, table, entry } = DEDUP[tbl];
        if (ks.setDrop) {
          try { ks.setDrop(set); } catch (e) {
            // a cluster whose voters do not all apply command version 2: the copy goes on without it (a key the file
            // no longer has is found by the check below, by the count and the digest)
            if (!this.o.cluster || codeOf(e) !== 'KURWA_VERSION') throw e;
            this.o.log?.(`dop: the store cluster has no setDrop yet (command version 2): ${set} is copied over what it holds`);
          }
        }
        let add: ReturnType<typeof entry>[] = [];
        for (const r of this.db.prepare(`SELECT * FROM ${table}`).iterate() as Iterable<Row>) { add.push(entry(r)); if (add.length === 1000) { ks.setPut(set, add); add = []; } }
        if (add.length) ks.setPut(set, add);
      }
      this.db.exec("DELETE FROM store_outbox WHERE tbl IN ('sn', 'op', 'dn')");
      const top = Number(this.one("SELECT seq FROM sqlite_sequence WHERE name = 'store_outbox'")?.seq ?? 0);
      this.kv.cacheSet('mirror:outbox:dedup', String(top));
    } else {
      this.prefixCheck(part, rep);
      if (rep.problems.length) throw new Error(rep.problems.join('; '));
      this.followAudit();
    }
  }

  /** `dop admin store cluster-seed`: the writer lease for a copy made by a command (an error text: another process holds it). */
  writer(): string | undefined {
    if (!this.o.cluster) return undefined;
    return this.takeLease() ? undefined : this.paused?.why ?? 'the writer lease was not given';
  }

  /** A verify of one part against the file without any write (`cluster-seed --verify`; core may be running). */
  check(part: StorePart): MigrationReport {
    const t0 = Date.now();
    const rep: MigrationReport = { part, dryRun: false, result: 'already', counts: {}, hashes: {}, ok: false, problems: [], ms: 0, at: this.now() };
    try { this.verify(part, rep); } catch (e) { rep.problems.push(String((e as Error).message).slice(0, 500)); }
    rep.ok = !rep.problems.length;
    if (!rep.ok) rep.result = 'failed';
    rep.ms = Date.now() - t0;
    return rep;
  }

  /** The counters the spend part keeps (the seed check compares them), and its outbox mark. */
  counterNames(): string[] { return [...this.counterTargets().keys(), 'mirror:outbox:counters'].sort(); }

  /** What every counter must be, from the file: spend per task and per day, quota tokens and times. */
  private counterTargets(): Map<string, number> { return counterTargets(this.db); }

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
    } else if (part === 'pollers') {
      const key = (r: Row) => `${String(r.component)}\u001f${String(r.day ?? r.hour ?? '').padStart(16, '0')}`;
      for (const kind of ['day', 'hour'] as const) {
        const { table, col, coll } = POLLER_KEY[kind];
        const rows = this.q(`SELECT * FROM ${table} ORDER BY component, ${col}`);
        const mine = this.kv.getBodies(coll, this.kv.ids(coll)).map((b) => JSON.parse(b) as Row).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
        cmp(table, rows.length, mine.length);
        cmpHash(table, sha256(rows.map((r) => canonicalJson(r)).join('\n')), sha256(mine.map((r) => canonicalJson(r)).join('\n')));
      }
      cmp('poller_last', Number(this.one('SELECT COUNT(DISTINCT component) AS n FROM poller_day')?.n ?? 0), this.kv.count(POLLER_COLLS.last));
      const runs = this.q('SELECT * FROM poller_run ORDER BY id');
      const ids = this.kv.ids(POLLER_COLLS.run).sort((a, b) => a - b);
      cmp('poller_run', runs.length, ids.length);
      cmpHash('poller_run', sha256(runs.map((r) => canonicalJson(r)).join('\n')), sha256(this.kv.getBodies(POLLER_COLLS.run, ids).join('\n')));
    } else if (part === 'fleet') {
      for (const table of ['machines', 'machine_gauge'] as const) {
        const rows = this.q(`SELECT * FROM ${table}`).sort(byKey);
        const mine = (table === 'machines' ? this.kv.getBodies(FLEET_COLLS.machines, this.kv.ids(FLEET_COLLS.machines)).map((b) => JSON.parse(b) as Row) : this.gaugeRows(this.kv.ids(FLEET_COLLS.gauge))).sort(byKey);
        cmp(table, rows.length, mine.length);
        cmpHash(table, sha256(rows.map((r) => canonicalJson(r)).join('\n')), sha256(mine.map((r) => canonicalJson(r)).join('\n')));
      }
      const ev = this.q('SELECT * FROM machine_events ORDER BY id');
      const ids = this.kv.ids(FLEET_COLLS.events).sort((a, b) => a - b);
      cmp('machine_events', ev.length, ids.length);
      cmpHash('machine_events', sha256(ev.map((r) => canonicalJson(r)).join('\n')), sha256(this.kv.getBodies(FLEET_COLLS.events, ids).join('\n')));
    } else if (part === 'sessions') {
      const rows = this.q('SELECT * FROM session_events ORDER BY seq');
      const ids = this.kv.ids(SESSION_EVENTS).sort((a, b) => a - b);
      cmp('session_events', rows.length, ids.length);
      cmpHash('session_events', sha256(rows.map((r) => canonicalJson(r)).join('\n')), sha256(this.kv.getBodies(SESSION_EVENTS, ids).join('\n')));
      const heads = this.q('SELECT task, MAX(seq) AS seq FROM session_events GROUP BY task').map((r) => `${String(r.task)}=${Number(r.seq)}`).sort();
      const mine = this.kv.getBodies(SESSION_HEADS, this.kv.ids(SESSION_HEADS)).map((b) => { const h = JSON.parse(b) as { task: string; seq: number }; return `${h.task}=${h.seq}`; }).sort();
      cmp('session_heads', heads.length, mine.length);
      cmpHash('session_heads', sha256(heads.join('\n')), sha256(mine.join('\n')));
      // the chain: whole, and holding the newest event of the file
      const tail = this.sessionChainTail();
      const top = Number(rows.at(-1)?.seq ?? 0);
      rep.counts.session_chain = { sqlite: top, store: tail };
      if (!dryRun && top > tail) rep.problems.push(`chain ${SESSION_EVENTS}: its newest event is ${tail}, the file's ${top}`);
      if (!dryRun) { const v = this.kv.chainVerify(SESSION_EVENTS, this.o.chainKeys?.all); if (!v.ok) rep.problems.push(`chain ${SESSION_EVENTS}: ${v.reason ?? 'broken'} at row ${v.brokenAt}`); }
    } else if (part === 'dedup') {
      const ks = this.sets();
      for (const tbl of ['sn', 'op', 'dn'] as const) {
        const { set, table, entry } = DEDUP[tbl];
        // Row by row: the store finds each row's key itself (its own hash, a point read), and the counts are equal, so
        // the two sets are the same. Nothing is held: reading every row as an object, hashing each key in JavaScript
        // (a crypto object a key) and listing the set's entries cost +110 MB RSS at each start for 68 000 keys
        // (measured on a copy of the live profile, 2026-12-25), kept by the process after.
        const cl = this.o.cluster;
        if (cl?.setDigest) {
          // the store cluster: every entry, as one order-free digest on both sides (setScan's hashes, made beside the
          // client for the cluster's side, a row at a time here): nothing is held, one call over the network
          const d = new SetDigest();
          for (const r of this.db.prepare(`SELECT * FROM ${table}`).iterate() as Iterable<Row>) { const e = entry(r); d.addKey(e.key, e.at, e.exp, e.val); }
          const mine = d.done();
          const theirs = cl.setDigest(set);
          cmp(table, mine.count, theirs.count);
          cmpHash(table, `${mine.count} keys ${mine.digest}`, `${theirs.count} keys ${theirs.digest}`);
          continue;
        }
        let rows = 0;
        let same = 0;
        let first: string | undefined;
        // an older cluster client (no setScan): a point read costs a round trip, so the cluster is checked on at most
        // 2 000 rows spread over the table (every n-th), with the counts of both sides equal
        const total = this.o.cluster ? Number(this.one(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0) : 0;
        const every = this.o.cluster ? Math.max(1, Math.ceil(total / 2000)) : 1;
        let seen = 0;
        for (const r of this.db.prepare(`SELECT * FROM ${table}`).iterate() as Iterable<Row>) {
          if (seen++ % every) continue;
          rows++;
          const e = entry(r);
          const g = ks.setGet(set, e.key);
          if (g && g.at === e.at && g.exp === e.exp && (g.val ?? undefined) === e.val) same++;
          else first ??= JSON.stringify(e.key.slice(0, 80));
        }
        cmp(table, every > 1 ? total : rows, ks.setCount(set));
        cmpHash(table, `${rows} rows`, `${same} rows${first === undefined ? '' : ` the same (first that differs: ${first})`}`);
      }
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
  /** The facts of a workspace whose indexed field has one of the values (by the store's index, not a scan), by id. */
  factRowsWhere(ws: string, field: 'node' | 'always', values: (string | number)[]): Row[] {
    const ids = new Set<number>();
    for (const v of new Set(values)) for (const id of this.kv.list('rec.facts', { field, eq: v, limit: 1_000_000 })) ids.add(id);
    return this.kv.getBodies('rec.facts', [...ids]).map((b) => JSON.parse(b) as Row).filter((r) => String(r.workspace) === ws).sort((a, b) => Number(a.id) - Number(b.id));
  }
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
  auditTail(n: number): KurwaChainRow[] {
    const last = this.kv.chainLast('audit').seq;
    return last ? this.kv.chainRead('audit', Math.max(1, last - n + 1), n) : [];
  }
  auditFrom(from: number, limit: number): KurwaChainRow[] { return this.kv.chainRead('audit', from, limit); }

  // ---------------------------------------------------------------- shadow reads
  /** Is this part followed and in step now (copied, not broken)? */
  live(part: StorePart): boolean { return this.parts.has(part) && !this.broken && !!this.migrated[part]?.ok; }

  /** live() for a read: while the cluster is away, a read the store answered before goes to SQLite and is counted. */
  liveRead(part: StorePart): boolean {
    if (this.live(part)) return true;
    this.awayRead(part);
    return false;
  }

  private awayRead(part: StorePart): void {
    if (!this.paused?.serving.includes(part)) return;
    this.readCount.fallbacks++;
    this.fallbackWhy['cluster unavailable'] = (this.fallbackWhy['cluster unavailable'] ?? 0) + 1;
  }

  /**
   * Compares SQLite's answer with the store's. At most one comparison per kind every shadowMs (default 2 s), so a hot
   * read costs the store's read now and then, not every time. The store's side runs after the outbox is applied.
   */
  compare(part: StorePart, kind: string, key: string, sqlite: () => unknown, store: () => unknown, sqliteUs?: number): void {
    if (!this.live(part)) return;
    const now = this.now();
    if (this.shadowMs > 0 && now - (this.lastShadow.get(kind) ?? -Infinity) < this.shadowMs) return;
    this.lastShadow.set(kind, now);
    this.drain();
    if (this.broken) return;
    // both sides timed (the KurwaDB page's store against SQLite): SQLite's answer as the caller had it, or asked now
    const t0 = process.hrtime.bigint();
    const a = sqlite();
    const qUs = sqliteUs ?? usSince(t0);
    let b: unknown;
    const t1 = process.hrtime.bigint();
    try { b = store(); } catch (e) { this.fail(e); return; }
    this.versus.read(part, kind, usSince(t1), qUs);
    const k = (this.shadow.byKind[kind] ??= { compared: 0, diffs: 0 });
    this.shadow.compared++;
    k.compared++;
    ((this.shadow.byPart ??= {})[part] ??= { compared: 0, diffs: 0 }).compared++;
    if (canonicalJson(a) !== canonicalJson(b)) { k.diffs++; this.noteDiff(kind, key, part); }
    this.shadowDirty = true;
  }

  // ---------------------------------------------------------------- the read switch
  /**
   * The day this part's reads may move: seven days after its copy, after the side-by-side reads began and after its
   * last difference (a difference recorded before differences were kept per part counts for every part).
   */
  private eligibleAt(part: StorePart): number | undefined {
    const m = this.migrated[part];
    if (!m?.ok) return undefined;
    const per = this.shadow.partLastDiffAt?.[part] ?? (this.shadow.partLastDiffAt ? 0 : this.shadow.lastDiffAt ?? 0);
    return Math.max(per, m.at, this.shadow.since) + this.waitMs();
  }

  /** The clean side-by-side time a part needs before its reads move (DOP_STORE_READ_WAIT_HOURS, default a week). */
  private waitMs(): number { return this.o.read?.waitMs ?? WEEK; }

  /** Why the store does not answer this part's reads now; undefined: it does. */
  private holdReason(part: StorePart): string | undefined {
    if (!this.readReq.has(part)) return 'not asked for';
    if (this.broken) return this.broken;
    if (!this.migrated[part]?.ok) return 'not copied';
    const d = this.demoted.get(part);
    if (d) return d;
    const at = this.eligibleAt(part);
    if (at === undefined || this.now() < at) return `not eligible before ${at === undefined ? 'a copy' : new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC (${this.waitMs() === WEEK ? 'a week' : `${Math.round(this.waitMs() / 3_600_000)} h`} of side-by-side reads without a difference)`;
    if (part === 'knowledge' && !this.evalResult?.ok) return this.evalResult ? `search agreement not met (recall@10 ${this.evalResult.recall}, cited facts dropped ${this.evalResult.dropped.length})` : 'the search agreement has not been measured yet';
    return undefined;
  }

  /** Does the store answer this part's reads now? */
  reading(part: StorePart): boolean { return this.holdReason(part) === undefined; }

  /** Is the store behind SQLite for this part (a change in the outbox or an audit row not applied yet)? */
  private behind(part: StorePart): boolean {
    if (part === 'audit') return Number(this.one('SELECT COALESCE(MAX(seq), 0) AS n FROM audit')?.n ?? 0) !== this.kv.chainLast('audit').seq;
    const mark = OUTBOX_MARK[part];
    const wm = mark ? this.applied(mark) : this.kv.counterGet('mirror:outbox:counters');
    const tbl = PART_TABLES[part];
    return !!this.one(`SELECT 1 AS x FROM store_outbox WHERE id > ? AND tbl IN (${tbl.map(() => '?').join(',')}) LIMIT 1`, wm, ...tbl);
  }

  /** Sends a part's reads back to SQLite until dop starts again (a difference or an error), and says so. */
  private demote(part: StorePart, why: string): void {
    if (this.demoted.has(part)) return;
    this.demoted.set(part, `back on SQLite until restart: ${why}`);
    this.o.log?.(`dop: reads of ${part} went back to SQLite: ${why}`);
  }

  /**
   * One read of a part. Off (or held): SQLite answers and the store is compared, as in the double write. On: the store
   * answers once it has applied every change SQLite has; at most once per kind every shadowMs SQLite is asked too, and
   * a difference sends the part's reads back to SQLite (SQLite's answer is returned). Any error of the store returns
   * SQLite's answer. The caller never sees a failure of the store.
   */
  serve<T>(part: StorePart, kind: string, key: string, sqlite: () => T, store: () => T): T {
    if (!this.reading(part)) {
      // the cluster away: a read the store answered before goes to SQLite, and is counted as such
      this.awayRead(part);
      const t0 = process.hrtime.bigint();
      const a = sqlite();
      this.compare(part, kind, key, () => a, store, usSince(t0));
      return a;
    }
    let b: T;
    let storeUs: number;
    try {
      if (this.behind(part)) {
        this.drain();
        if (!this.reading(part) || this.behind(part)) { this.fallbackWhy['behind SQLite'] = (this.fallbackWhy['behind SQLite'] ?? 0) + 1; return sqlite(); }
      }
      const t0 = process.hrtime.bigint();
      b = store();
      storeUs = usSince(t0);
    } catch (e) {
      this.fail(e);
      this.readCount.fallbacks++;
      const why = this.paused ? 'cluster unavailable' : 'store error';
      this.fallbackWhy[why] = (this.fallbackWhy[why] ?? 0) + 1;
      return sqlite();
    }
    this.readCount.store++;
    const now = this.now();
    if (this.shadowMs > 0 && now - (this.lastShadow.get(kind) ?? -Infinity) < this.shadowMs) return b;
    this.lastShadow.set(kind, now);
    const t1 = process.hrtime.bigint();
    const a = sqlite();
    this.versus.read(part, kind, storeUs, usSince(t1));
    const k = (this.shadow.byKind[kind] ??= { compared: 0, diffs: 0 });
    this.shadow.compared++;
    k.compared++;
    ((this.shadow.byPart ??= {})[part] ??= { compared: 0, diffs: 0 }).compared++;
    this.shadowDirty = true;
    if (canonicalJson(a) === canonicalJson(b)) return b;
    k.diffs++;
    this.noteDiff(kind, key, part);
    this.demote(part, `${kind} ${key.slice(0, 80)} differed`);
    this.readCount.fallbacks++;
    this.fallbackWhy.difference = (this.fallbackWhy.difference ?? 0) + 1;
    return a;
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

  // ---------------------------------------------------------------- the KurwaDB page
  /**
   * One sample a minute (start, then every 60 s): counters the mirror keeps and the store's own stats (lengths, not
   * scans). Sizes on disk, record counts and the snapshot's format at most every 5 minutes; one chain verified at most
   * every 6 h (the oldest verify first).
   */
  sample(): void {
    const now = this.now();
    try {
      const st = (() => { try { return this.raw.stats() as ReturnType<KurwaStore['stats']> & { coldRamBytes?: number }; } catch { return undefined; } })();
      const v = this.timings.view(now);
      if (!this.slow || now - this.slow.at >= 5 * 60_000) {
        const counts = new Map<string, number>();
        for (const p of this.parts) {
          for (const c of PART_COLLS[p]?.colls ?? []) { try { counts.set(c, this.raw.count(c)); } catch { /* not there */ } }
          for (const c of PART_COLLS[p]?.sets ?? []) { try { if (this.raw.setCount) counts.set(c, this.raw.setCount(c)); } catch { /* not there */ } }
        }
        this.slow = { at: now, disk: diskOf(this.o.cluster ? '' : this.o.dir, this.o.statePath, now), counts, format: this.o.cluster ? null : snapshotFormat(this.o.dir) };
      }
      if (st) {
        if (!this.gen) this.gen = { generation: st.generation, lastAt: null, since: now };
        else if (st.generation !== this.gen.generation) this.gen = { ...this.gen, generation: st.generation, lastAt: now };
        if (this.lastWal) {
          const mins = (now - this.lastWal.at) / 60_000;
          const grown = st.generation === this.lastWal.generation ? st.walBytes - this.lastWal.bytes : st.walBytes;
          if (mins > 0) this.walKbPerMin = Math.round((Math.max(0, grown) / 1024 / mins) * 10) / 10;
        }
        this.lastWal = { at: now, bytes: st.walBytes, generation: st.generation };
      }
      // the chain verified longest ago (or never), when that was 6 h ago or more
      // the cluster's chains have no file here: every chain of the parts (verified by the server, over the network)
      const chains = [...this.parts].flatMap((p) => PART_COLLS[p]?.chains ?? []).filter((c) => this.o.cluster ? !this.broken : this.slow!.disk.chains[c] !== undefined);
      const due = chains.map((c) => [c, this.verified.get(c)?.at ?? 0] as const).sort((a, b) => a[1] - b[1]).find((x) => now - x[1] >= 6 * 3_600_000);
      if (due) {
        const t0 = process.hrtime.bigint();
        try {
          const r = this.raw.chainVerify(due[0]);
          this.verified.set(due[0], { at: now, ok: r.ok, rows: r.rows, ms: Math.round(usSince(t0) / 100) / 10, ...(r.ok ? {} : { reason: `${r.reason ?? 'broken'} at row ${r.brokenAt}` }) });
        } catch (e) { this.verified.set(due[0], { at: now, ok: false, rows: 0, ms: Math.round(usSince(t0) / 100) / 10, reason: String((e as Error).message ?? e).split('\n')[0]!.slice(0, 200) }); }
      }
      let backlog = 0;
      try { backlog = this.backlog(); } catch { /* the file is busy: 0 this minute */ }
      const row = { at: now, ops: v.opsPerSec, p50: v.p50us, p99: v.p99us } as Sample;
      for (const k of OP_KINDS) { row[`${k}.ops`] = v.byKind[k].opsPerSec; row[`${k}.p50`] = v.byKind[k].p50us; row[`${k}.p99`] = v.byKind[k].p99us; }
      Object.assign(row, {
        rssMb: Math.round(process.memoryUsage.rss() / 104857.6) / 10, addedMb: this.o.addedAtOpenMb ?? 0,
        diskBytes: this.slow.disk.bytes, stateDbBytes: this.slow.disk.stateDbBytes, walBytes: st?.walBytes ?? 0, walKbPerMin: this.walKbPerMin ?? 0,
        records: [...this.slow.counts.values()].reduce((a, b) => a + b, 0), chainRows: st?.chainRows ?? 0,
        compared: this.shadow.compared, diffs: this.shadow.diffs, readsStore: this.readCount.store, fallbacks: this.readCount.fallbacks, errors: this.errors, backlog,
      });
      for (const f of SAMPLE_FIELDS) if (typeof row[f] !== 'number' || !Number.isFinite(row[f])) row[f] = 0;
      this.sampler.add(row);
    } catch (e) { this.o.log?.(`dop: store sample failed: ${String((e as Error).message ?? e).split('\n')[0]}`); }
  }

  /** SQLite took this long for one write transaction (the store's write is timed as it applies the change). */
  sqliteWrite(us: number): void { this.versus.sqliteWrite(us); }

  /** GET /api/store/metrics: tiles, the kinds, sizes, flips, store against SQLite and the samples of a range. */
  metrics(range: '24h' | '7d' = '24h', o: { series?: boolean } = {}): StoreMetrics {
    const now = this.now();
    const hl = this.health();
    if (!this.slow) this.sample();
    const slow = this.slow ?? { at: now, disk: diskOf(this.o.cluster ? '' : this.o.dir, this.o.statePath, now), counts: new Map<string, number>(), format: this.o.cluster ? null : snapshotFormat(this.o.dir) };
    const st = (() => { try { return this.raw.stats() as ReturnType<KurwaStore['stats']> & { coldRamBytes?: number }; } catch { return undefined; } })();
    const byPart: Record<string, number> = {};
    for (const [c, b] of Object.entries(slow.disk.chains)) { const p = PART_OF[c] ?? 'other'; byPart[p] = (byPart[p] ?? 0) + b; }
    const raw = this.raw as unknown as Record<string, unknown>;
    const features = [...([['schemaSet', 'schemas'], ['txn', 'transactions'], ['setMark', 'key sets'], ['setPut', 'key sets'], ['chainCheckpoint', 'chain checkpoints'], ['getJson', 'bodies without a copy']] as const).filter(([m]) => typeof raw[m] === 'function').map(([, f]) => f)
      .filter((f, i, a) => a.indexOf(f) === i), ...(this.o.cluster ? ['replicated (cluster)'] : [])];
    let sqliteCacheKb: number | null = null;
    try {
      const c = Number((this.db.prepare('PRAGMA cache_size').get() as Row).cache_size);
      const ps = Number((this.db.prepare('PRAGMA page_size').get() as Row).page_size);
      sqliteCacheKb = c < 0 ? -c : Math.round((c * ps) / 1024);
    } catch { /* closed */ }
    let setsKb: number | null = null;
    try { if (this.raw.setMemory) setsKb = Math.round(this.raw.setMemory() / 1024); } catch { /* none */ }
    const chains = [...this.parts].flatMap((p) => (PART_COLLS[p]?.chains ?? []).map((c) => [p, c] as const)).filter(([, c]) => (this.o.cluster ? hl.open : slow.disk.chains[c] !== undefined)).map(([p, c]) => {
      let rows = 0, first = 1;
      try { rows = this.raw.chainLast(c).seq; } catch { /* none */ }
      try { const f = raw.chainFirst as ((s: string) => number) | undefined; if (typeof f === 'function') first = f.call(this.raw, c); } catch { /* none */ }
      return { name: c, part: p, rows, first, bytes: slow.disk.chains[c] ?? 0, verify: this.verified.get(c) ?? null };
    });
    const diffs = hl.shadow.diffs;
    const status: StoreMetrics['status'] = !hl.open ? 'off' : diffs || this.errors ? 'degraded' : 'healthy';
    const why = !hl.open ? hl.error ?? 'not written'
      : diffs || this.errors ? [diffs ? `${diffs} side-by-side ${diffs === 1 ? 'read' : 'reads'} differed` : '', this.errors ? `${this.errors} ${this.errors === 1 ? 'error' : 'errors'}` : ''].filter(Boolean).join(', ')
      : `${hl.shadow.compared} side-by-side reads, no difference`;
    const day = range === '7d' ? 7 * 86_400_000 : 86_400_000;
    const series = o.series === false ? { stepMs: 60_000, points: [] } : this.sampler.series(range, now);
    return {
      mode: 'dual', backend: hl.backend, ...(hl.cluster ? { cluster: hl.cluster } : {}), open: hl.open, ...(hl.error ? { error: hl.error } : {}), now, range, status, why, parts: hl.parts,
      addon: { sha: addonSha(this.o.env), format: slow.format, features },
      ops: this.timings.view(now),
      memory: { addedAtOpenMb: this.o.addedAtOpenMb ?? 0, rssMb: Math.round(process.memoryUsage.rss() / 104857.6) / 10, coldRamKb: Math.round((st?.coldRamBytes ?? 0) / 1024), setsKb, sqliteCacheKb },
      disk: { ...slow.disk, byPart, sharedBytes: slow.disk.snapshotBytes + slow.disk.walBytes + slow.disk.coldBytes },
      collections: [...slow.counts].map(([name, count]) => ({ name, part: PART_OF[name] ?? 'other', kind: name.startsWith('fx.') ? 'set' as const : 'records' as const, count })),
      counters: st?.counters ?? 0,
      chains,
      compaction: { generation: this.gen?.generation ?? st?.generation ?? 0, lastAt: this.gen?.lastAt ?? null, snapshotAgeS: hl.snapshotAgeS, durationMs: null, seenSince: this.gen?.since ?? now },
      wal: { bytes: st?.walBytes ?? 0, kbPerMin: this.walKbPerMin, fsyncPerMin: null },
      shadow: { compared: hl.shadow.compared, diffs, since: hl.shadow.since, ...(hl.shadow.lastDiffAt ? { lastDiffAt: hl.shadow.lastDiffAt } : {}),
        byPart: Object.fromEntries(hl.parts.map((p) => [p, { ...(hl.shadow.byPart?.[p] ?? { compared: 0, diffs: 0 }), ...(hl.shadow.partLastDiffAt?.[p] ? { lastDiffAt: hl.shadow.partLastDiffAt[p] } : {}) }])),
        byKind: hl.shadow.byKind, recent: hl.shadow.recent },
      reads: { ...hl.reads, reasons: { ...this.fallbackWhy } },
      searches: hl.searches,
      ...(hl.searchEval ? { searchEval: hl.searchEval as StoreMetrics['searchEval'] } : {}),
      flip: hl.parts.map((p) => {
        const reason = this.holdReason(p);
        return { part: p, state: reason === undefined ? 'serving' as const : this.readReq.has(p) ? 'held' as const : 'not asked' as const, ...(reason ? { reason } : {}), eligibleAt: this.eligibleAt(p) ?? null };
      }),
      errors: { count: this.errors, list: [...this.errorList] },
      backlog: hl.backlog,
      versus: { rows: this.versus.table(day), hourly: o.series === false ? [] : this.versus.hourly(day) },
      series: { stepMs: series.stepMs, fields: SAMPLE_FIELDS, points: series.points },
    };
  }

  /** The cluster in Health: the worker's look at the replicas (no wait), the lease, the pauses. */
  clusterHealth(): ClusterHealth | undefined {
    const c = this.o.cluster;
    if (!c) return undefined;
    const now = this.now();
    const p = this.paused;
    return {
      ...c.status(),
      ...(p ? { paused: { since: p.since, why: p.why, tries: p.tries } } : {}),
      pauses: this.pauseCount.pauses, resumes: this.pauseCount.resumes, pausedMs: this.pauseCount.pausedMs + (p ? now - p.since : 0),
      ...(this.placement ? { placement: this.placement } : {}),
    };
  }

  health(): StoreHealth {
    const st = (() => { try { return this.paused ? undefined : this.kv.stats(); } catch { return undefined; } })();
    let snap: number | null = null;
    if (!this.o.cluster) try { snap = Math.round((Date.now() - statSync(join(this.o.dir, 'snapshot')).mtimeMs) / 1000); } catch { /* none yet */ }
    const clean = this.shadow.lastDiffAt ?? Math.max(...Object.values(this.migrated).map((m) => m?.at ?? 0), this.shadow.since);
    return {
      mode: 'dual', backend: this.o.cluster ? 'cluster' : 'embedded', ...(this.o.cluster ? { cluster: this.clusterHealth() } : {}),
      parts: [...this.parts], open: !this.broken, ...(this.broken ? { error: this.broken } : {}), errors: this.errors,
      shadow: this.shadow, searches: this.searches, backlog: this.backlog(), ops: this.timings.view(this.now()),
      memory: { addedAtOpenMb: this.o.addedAtOpenMb ?? 0, docs: st?.docs ?? 0, vectors: st?.vectors ?? 0, counters: st?.counters ?? 0, chainRows: st?.chainRows ?? 0, walKb: Math.round((st?.walBytes ?? 0) / 1024) },
      snapshotAgeS: snap, migrated: this.migrated,
      ...(this.live('dedup') ? (() => { try { return { dedup: this.dedupCounts() }; } catch { return {}; } })() : {}),
      ...(() => { const c = this.chainHealth(); return c ? { sessionsChain: c } : {}; })(),
      ...(this.evalResult ? { searchEval: this.evalResult } : {}),
      ...(this.rowMirrors.length ? { rows: this.rowMirrors.map((r) => r.health()) } : {}),
      ...(Object.values(this.migrated).some((m) => m?.ok) ? { flipEligibleAt: clean + this.waitMs() } : {}),
      reads: {
        requested: [...this.readReq, ...Object.keys(this.readHeld)], serving: STORE_PARTS.filter((p) => this.reading(p)),
        held: { ...this.readHeld, ...Object.fromEntries([...this.readReq].map((p) => [p, this.holdReason(p)] as const).filter((x): x is [StorePart, string] => !!x[1])) },
        store: this.readCount.store, fallbacks: this.readCount.fallbacks,
      },
      ...(this.parts.has('knowledge') && !this.evalResult?.ok
        ? { flipBlocked: !this.evalResult ? 'the search agreement has not been measured yet' : `search agreement: recall@10 ${this.evalResult.recall} (needs 0.9), cited facts dropped ${this.evalResult.dropped.length} (needs 0)` }
        : {}),
    };
  }
}

/** What every counter of the spend part must be, from the file: spend per task and per day, quota tokens and times. */
export function counterTargets(db: DatabaseSync): Map<string, number> {
  const want = new Map<string, number>();
  const add = (k: string, v: number) => want.set(k, (want.get(k) ?? 0) + v);
  for (const r of db.prepare('SELECT task, day, usd FROM spend').all() as Row[]) { const m = Math.round(Number(r.usd) * MICRO); add(`spend:task:${String(r.task)}`, m); add(`spend:day:${String(r.day)}`, m); }
  for (const r of db.prepare('SELECT name, tokens, updated FROM quota').all() as Row[]) { add(`quota:${String(r.name)}:tokens`, Math.round(Number(r.tokens) * MICRO)); add(`quota:${String(r.name)}:at`, Number(r.updated)); }
  return want;
}

export function auditChainRow(r: Row): KurwaChainRow {
  return { seq: Number(r.seq), at: Number(r.at), task: r.task == null ? null : String(r.task), actor: String(r.actor), kind: String(r.kind), data: String(r.data), prev: String(r.prev), hash: String(r.hash) };
}

const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((x) => b.includes(x));

/** The FTS5 query of a text, as the knowledge store makes it (any of its words). */
