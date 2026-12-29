/**
 * The store cluster as the mirror of the double write (DOP_STORE=kurwa-cluster-dual; off by default).
 *
 * The same double write as DOP_STORE=kurwa-dual (store-mirror.ts): SQLite stays the record, the same parts are copied,
 * followed through the outbox, compared side by side and, once eligible, asked for reads. Only the mirror is another
 * one: three (or five) store servers replicating one log (the store's cluster mode), reached over the network instead
 * of a directory beside state.db. Moving from the embedded store to the cluster is a change of configuration.
 *
 * The mirror calls its store synchronously (as the embedded module answers), the cluster client answers with promises.
 * This module bridges the two: the client runs in a worker thread, and a call waits for its answer on a shared word
 * (Atomics.wait), at most DOP_STORE_CLUSTER_TIMEOUT_MS (default 15 s). What that costs the process is bounded:
 *   - a call that has no answer in time marks the cluster unavailable; every call after it fails at once (no wait)
 *     until a probe finds the cluster again. The worker looks at every replica in the background (status, leader, lag),
 *     so a probe while the cluster is away costs nothing either; a read while it is away asks again by itself (at most
 *     every few seconds, and only while the worker sees a replica), so a process that only reads comes back too;
 *   - one attempt of a call may take the whole budget: a slow answer (a bulk read while a replica packs a snapshot) is
 *     waited for, not sent again every two seconds on top of the first one;
 *   - the mirror takes such a failure as a pause, not as a broken store (store-mirror.ts): SQLite answers, the parts'
 *     reads fall back to SQLite (counted), and every 30 s it tries again and applies what the outbox holds since.
 *
 * One writer per namespace: the mirror writes only under a lease of the cluster (`<ns>mirror.writer`, renewed by the
 * worker in the background) and every write it makes is fenced by it, so a second process on the same state file (a
 * CLI command next to `serve`) or a core that lost its lease (a pause longer than the lease) cannot write: the cluster
 * refuses the write, not dop's goodwill. A counter add after an unknown outcome is not added twice: the client's id and
 * sequence make a retry the same command, and after a pause the mirror reads its watermark again.
 *
 * Namespaces: one cluster holds the parts of several profiles. Every name (collection, cache key, counter, chain, key
 * set, sequence) is prefixed with the profile's directory name and a dot (DOP_STORE_CLUSTER_NS=profile, the default);
 * DOP_STORE_CLUSTER_NS=none keeps the names as the embedded store has them (one profile, a cluster made from its
 * embedded store with `kurwa-server cluster init --from`).
 *
 * Security (a client with `clusterFeatures` 'tls' and 'token'): mutual TLS from a mounted client Secret
 * (DOP_STORE_CLUSTER_TLS_DIR: ca.crt, tls.crt, tls.key) or three files, and a client token from a file. The files are
 * given to the client as paths, read again for every new connection (a renewed certificate needs no restart); the
 * token file is read again whenever the cluster refused it, so a corrected Secret is picked up by the next try. A
 * refused token (KURWA_DENIED) pauses the mirror like an unreachable cluster, with the reason in Health: never a loop
 * of restarts, never plain text when TLS was asked for.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as nodeCrypto from 'node:crypto';
import { createHash, randomBytes } from 'node:crypto';
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import { StateError } from './store.js';
import { loadKurwa, type KurwaChainRow, type KurwaCheckpoint, type KurwaStore, type KurwaTxnCond, type KurwaTxnOp } from './kurwa.js';

/** DOP_STORE=kurwa-cluster-dual: the double write with the cluster as the mirror. */
export const clusterDual = (env: NodeJS.ProcessEnv = process.env): boolean => env.DOP_STORE === 'kurwa-cluster-dual';

export interface ClusterConfig {
  /** Client addresses of the replicas (host:7700), or one Service address. */
  addrs: string[];
  /** linearizable (default) | lease | stale:MS: the default read mode of the calls. */
  read?: string;
  /** The longest one call may hold the process (ms). */
  timeoutMs: number;
  /** How often the worker looks at every replica (ms). */
  statusMs: number;
  /** The writer lease's time to live (ms); renewed every third of it. */
  leaseMs: number;
  /** profile: names prefixed with the profile directory's name; none: as they are. */
  ns: 'profile' | 'none';
  /** Mutual TLS: file paths (the client reads them for every new connection) or a Secret's directory. */
  tls?: { dir?: string; ca?: string; cert?: string; key?: string; servername?: string };
  /** The client token as read at start, and its file (read again after a refusal). */
  token?: string;
  tokenFile?: string;
  /** The key id of the replicas' checkpoint keys that signs the sessions chain's checkpoints (the key stays there). */
  ckptKeyId?: string;
}

/** The longest one call may hold the process by default (DOP_STORE_CLUSTER_TIMEOUT_MS). */
export const CLUSTER_TIMEOUT_MS = 15_000;

const ADDR = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+):\d{1,5}$/;

/** The cluster's settings from the environment; throws with what is wrong. Secrets are read from their files here. */
export function clusterConfig(env: NodeJS.ProcessEnv = process.env): ClusterConfig {
  const addrs = (env.DOP_STORE_CLUSTER ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!addrs.length) throw new Error('DOP_STORE=kurwa-cluster-dual needs DOP_STORE_CLUSTER: the client addresses of the replicas, host:7700,host:7700,host:7700');
  const bad = addrs.filter((a) => !ADDR.test(a));
  if (bad.length) throw new Error(`DOP_STORE_CLUSTER: not host:port: ${bad.join(', ')}`);
  const num = (name: string, d: number, lo: number, hi: number) => {
    const v = (env[name] ?? '').trim();
    if (!v) return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${name}: a whole number of ms from ${lo} to ${hi}`);
    return n;
  };
  const read = (env.DOP_STORE_CLUSTER_READ ?? '').trim();
  if (read && !/^(linearizable|lease|stale:\d{1,7})$/.test(read)) throw new Error('DOP_STORE_CLUSTER_READ: linearizable, lease or stale:MS');
  const ns = (env.DOP_STORE_CLUSTER_NS ?? 'profile').trim();
  if (ns !== 'profile' && ns !== 'none') throw new Error('DOP_STORE_CLUSTER_NS: profile (names prefixed with the profile, the default) or none');
  const readable = (name: string, f: string) => {
    try { readFileSync(f); } catch (e) { throw new Error(`${name}: ${f} cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`); }
    return f;
  };
  const path = (name: string) => { const f = env[name]?.trim(); return f ? readable(name, f) : undefined; };
  // mutual TLS: a mounted client Secret (ca.crt, tls.crt, tls.key) or the three files; a file given beside the
  // directory takes its place
  const dir = env.DOP_STORE_CLUSTER_TLS_DIR?.trim() || undefined;
  if (dir) for (const f of ['ca.crt', 'tls.crt', 'tls.key']) readable('DOP_STORE_CLUSTER_TLS_DIR', join(dir, f));
  const ca = path('DOP_STORE_CLUSTER_CA_FILE'), cert = path('DOP_STORE_CLUSTER_CERT_FILE'), key = path('DOP_STORE_CLUSTER_KEY_FILE');
  if (!!cert !== !!key) throw new Error('DOP_STORE_CLUSTER_CERT_FILE and DOP_STORE_CLUSTER_KEY_FILE go together (the client certificate and its key)');
  if (!dir && (ca || cert) && !(ca && cert)) throw new Error('mutual TLS needs DOP_STORE_CLUSTER_CA_FILE, DOP_STORE_CLUSTER_CERT_FILE and DOP_STORE_CLUSTER_KEY_FILE (or DOP_STORE_CLUSTER_TLS_DIR, a client Secret with ca.crt, tls.crt, tls.key): the cluster asks for a client certificate');
  const servername = env.DOP_STORE_CLUSTER_SERVERNAME?.trim() || undefined;
  if (servername && !dir && !ca) throw new Error('DOP_STORE_CLUSTER_SERVERNAME is the name in the replicas\' certificate: it needs TLS (DOP_STORE_CLUSTER_TLS_DIR or the CA, certificate and key files)');
  if (servername && !/^[A-Za-z0-9*]([A-Za-z0-9.*-]{0,252})$/.test(servername)) throw new Error('DOP_STORE_CLUSTER_SERVERNAME: a DNS name');
  const tokenFile = path('DOP_STORE_CLUSTER_TOKEN_FILE');
  const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : undefined;
  if (tokenFile && !token) throw new Error('DOP_STORE_CLUSTER_TOKEN_FILE is empty');
  if (token && (token.length < 16 || /\s/.test(token))) throw new Error('DOP_STORE_CLUSTER_TOKEN_FILE: a token of 16 characters or more, no spaces (the token of a `name token` line of the cluster\'s clientTokens Secret)');
  const ckptKeyId = env.DOP_STORE_CLUSTER_CKPT_KEY_ID?.trim() || undefined;
  if (ckptKeyId && !/^[A-Za-z0-9._-]{1,64}$/.test(ckptKeyId)) throw new Error('DOP_STORE_CLUSTER_CKPT_KEY_ID: a key id of the replicas\' checkpoint keys (letters, digits, . _ -; at most 64)');
  const tls = dir || ca ? { ...(dir ? { dir } : {}), ...(ca ? { ca } : {}), ...(cert ? { cert } : {}), ...(key ? { key } : {}), ...(servername ? { servername } : {}) } : undefined;
  return {
    addrs, ...(read ? { read } : {}), ns: ns as ClusterConfig['ns'], ...(tls ? { tls } : {}), ...(token ? { token, tokenFile } : {}), ...(ckptKeyId ? { ckptKeyId } : {}),
    timeoutMs: num('DOP_STORE_CLUSTER_TIMEOUT_MS', CLUSTER_TIMEOUT_MS, 200, 60_000), statusMs: num('DOP_STORE_CLUSTER_STATUS_MS', 5000, 500, 600_000), leaseMs: num('DOP_STORE_CLUSTER_LEASE_MS', 30_000, 3000, 600_000),
  };
}

/** The cluster client's file (cluster.js) of the store module: DOP_KURWA_ADDON's directory, else the package. */
export function clusterClientPath(env: NodeJS.ProcessEnv = process.env): string {
  const req = createRequire(import.meta.url);
  const from = env.DOP_KURWA_ADDON;
  const dir = from ? (/\.(js|node)$/.test(from) ? dirname(from) : from) : undefined;
  try {
    return dir ? req.resolve(join(dir, 'cluster.js')) : req.resolve('@kurwa/core/cluster.js');
  } catch {
    throw new Error(`DOP_STORE=kurwa-cluster-dual: the store module ${dir ? `in ${dir} ` : ''}has no cluster client (cluster.js): it is older than the cluster mode; use a newer one or set DOP_STORE=kurwa-dual`);
  }
}

/** Unavailable, not wrong: the mirror pauses on these and tries again (store-mirror.ts). */
// KURWA_DENIED (the client token refused) is one too: the mirror waits with the reason in Health and reads the token
// file again at the next try, instead of breaking until a restart (or a process that restarts again and again)
const AWAY = new Set(['KURWA_CONN', 'KURWA_UNAVAILABLE', 'KURWA_NOT_LEADER', 'KURWA_UNKNOWN', 'KURWA_STOPPED', 'KURWA_TIMEOUT', 'KURWA_DOWN', 'KURWA_FENCED', 'KURWA_CLOSED', 'KURWA_LEASE', 'KURWA_DENIED']);
export const isUnavailable = (e: unknown): boolean => AWAY.has(String((e as { code?: unknown })?.code ?? ''));
/**
 * The store away for now, not broken: a cluster call that failed for that (isUnavailable), or the store's own error
 * that wraps one (a write refused while the cluster is away). Background work skips its turn on these and tries again.
 */
export const storeAway = (e: unknown): boolean =>
  isUnavailable(e) || (e instanceof StateError && e.code === 'io' && (/the store cluster cannot be written/.test(e.message) || [...AWAY].some((c) => new RegExp(`\\b${c}\\b`).test(e.message))));

/** A failure of the cluster with its code (the codes of the client, and ours: KURWA_TIMEOUT, KURWA_DOWN, KURWA_LEASE). */
export class ClusterError extends Error { constructor(readonly code: string, message: string) { super(`${code}: ${message}`); } }

/** One replica as the worker last saw it. */
export interface ReplicaView {
  addr: string; ok: boolean; at: number; error?: string;
  id?: number; state?: string; term?: number; leader?: number | null; voters?: number[]; learners?: number[];
  committed?: number; applied?: number; snapshot?: number; purged?: number; leaderContactMs?: number | null; clusterId?: string; fatal?: string | null;
  /** On the leader: each follower's matched log index. */
  replication?: Record<string, number>;
  /** The newest backup the server reports, when it reports one. */
  lastBackup?: { name?: string; at?: number } | null;
}

/** The cluster in Health and on the KurwaDB page. */
export interface ClusterView {
  addrs: number; namespace: string; at: number | null;
  reachable: number; leader: number | null; term: number | null; voters: number[]; learners: number[]; clusterId: string | null;
  /** Per replica: its applied index behind the newest one any replica applied (entries). */
  replicas: (ReplicaView & { lag: number | null })[];
  lastSnapshotIndex: number | null; lastBackup: { name?: string; at?: number } | null;
  lease: { held: boolean; fence?: number; owner?: string; exp?: number; holder?: string };
  /** Calls refused at once because the cluster was found away, since start. */
  down?: { since: number; why: string };
  /** How this core reaches the cluster: mutual TLS, a client token, the checkpoint key id, what the client can do. */
  client?: { tls: boolean; token: boolean; checkpointKeyId?: string; features: string[]; denied?: number };
}

/** A key set's entries as one order-free digest: the count and two 64-bit sums of each entry's SHA-256 (setScan's shape). */
export function setDigest(entries: Iterable<{ hash: string; at: number; exp: number; val?: string }>): { count: number; digest: string } {
  const d = new SetDigest();
  for (const e of entries) d.add(e.hash, e.at, e.exp, e.val);
  return d.done();
}
/** SHA-256 in hex, one call (crypto.hash where Node has it: no hash object a row). */
const sha256hex = (x: string): string => {
  const one = (nodeCrypto as unknown as { hash?: (alg: string, data: string, enc: string) => string }).hash;
  return one ? one('sha256', x, 'hex') : createHash('sha256').update(x).digest('hex');
};
/** The same, an entry at a time; `key` given: its hash is made here (SHA-256's first 32 hex digits, as the store's). */
export class SetDigest {
  private n = 0;
  private a = 0n;
  private b = 0n;
  add(hash: string, at: number, exp: number, val?: string): void {
    const h = sha256hex(`${hash} ${at} ${exp} ${val ?? ''}`);
    this.a = (this.a + BigInt(`0x${h.slice(0, 16)}`)) & 0xffffffffffffffffn;
    this.b = (this.b + BigInt(`0x${h.slice(16, 32)}`)) & 0xffffffffffffffffn;
    this.n++;
  }
  addKey(key: string, at: number, exp: number, val?: string): void { this.add(sha256hex(key).slice(0, 32), at, exp, val); }
  done(): { count: number; digest: string } { return { count: this.n, digest: `${this.a.toString(16).padStart(16, '0')}${this.b.toString(16).padStart(16, '0')}` }; }
}

/** The worker: the cluster client, the writer lease and the look at every replica. Plain CommonJS (eval: true). */
const WORKER = String.raw`
const { workerData } = require('node:worker_threads');
const { join, dirname } = require('node:path');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { clientJs, cfg, sab, port, statusPort } = workerData;
const F = new Int32Array(sab);
const mod = require(clientJs);
let shape = {};
try { shape = require(join(dirname(clientJs), 'shape.js')); } catch {}
let store = null;
let lease = null; // { key, owner, fence, exp }
let want = null;  // { key, owner } the lease asked for
// the token file is read again after a refusal (a corrected Secret is picked up by the next try); the TLS files are paths,
// read by the client for every new connection
let token = cfg.token;
let denied = 0;
const freshToken = () => { if (cfg.tokenFile) { try { token = readFileSync(cfg.tokenFile, 'utf8').trim() || token; } catch {} } };
// attemptMs: how long one attempt waits. The store client's calls wait their whole budget (an attempt that times out is
// sent again on the same connection, so a short one only piles copies of a slow read on the replica); the looks at
// single replicas keep two seconds
const opts = (addrs, retry, attemptMs) => ({ cluster: addrs, ...(cfg.read ? { read: cfg.read } : {}), timeoutMs: Math.max(100, attemptMs), retryMs: retry, ...(cfg.tls ? { tls: cfg.tls } : {}), ...(token ? { token } : {}) });
const deniedErr = (e) => e && e.code === 'KURWA_DENIED';
function onDenied() {
  denied++;
  Atomics.store(F, 3, denied);
  freshToken();
  const s = store; store = null; opening = null;
  if (s) { try { s.close(); } catch {} }
  for (const c of per.values()) { try { c && c.close(); } catch {} }
  per.clear();
}
// a key set as one digest, made here: the entries never reach core's heap
function digestOf(entries) {
  let a = 0n, b = 0n, n = 0;
  const M = 0xffffffffffffffffn;
  for (const e of entries) {
    const h = createHash('sha256').update(e.hash + ' ' + e.at + ' ' + e.exp + ' ' + (e.val == null ? '' : e.val)).digest('hex');
    a = (a + BigInt('0x' + h.slice(0, 16))) & M; b = (b + BigInt('0x' + h.slice(16, 32))) & M; n++;
  }
  return { count: n, digest: a.toString(16).padStart(16, '0') + b.toString(16).padStart(16, '0') };
}
const ClusterStore = mod.ClusterStore;
const reply = (r) => { port.postMessage(r); Atomics.store(F, 0, r.id); Atomics.notify(F, 0); };
const norm = {
  setPut: (set, items) => [set, (Array.isArray(items) ? items : [items]).map((i) => ({ key: i.key, at: i.at ?? 0, exp: i.exp ?? 0, val: i.val ?? undefined }))],
  cacheSet: (k, v, ttl) => [k, v, ttl ?? 0],
  counterAdd: (items) => [Array.isArray(items) ? items : [items]],
  schemaSet: (c, def) => [c, (shape.schemaIn ? shape.schemaIn(def) : def) ?? null],
  seqNext: (n, k) => [n, k ?? 1],
  setDel: (s, keys) => [s, Array.isArray(keys) ? keys : [keys]],
};
let opening = null;
function open() {
  if (store) return Promise.resolve(store);
  // the calls retry inside the client a little less long than a call may hold the process
  if (!opening) freshToken();
  opening = opening || mod.open(opts(cfg.addrs, Math.max(0, cfg.timeoutMs - 300), Math.max(cfg.timeoutMs - 300, Math.min(cfg.timeoutMs, 2000)))).then((s) => { store = s; return s; }, (e) => { opening = null; throw e; });
  return opening;
}
async function acquire(key, owner) {
  const s = await open();
  want = { key, owner };
  const r = await s.leaseAcquire(key, owner, cfg.leaseMs);
  if (r.ok) { lease = { key, owner, fence: r.fence, exp: r.exp }; Atomics.store(F, 1, 1); }
  else { lease = null; Atomics.store(F, 1, 2); }
  return r;
}
async function renew() {
  if (!lease || !store) return;
  try {
    const r = await store.leaseRenew(lease.key, lease.owner, lease.fence, cfg.leaseMs);
    if (r.ok) { lease.exp = r.exp; Atomics.store(F, 1, 1); }
    else { lease = null; Atomics.store(F, 1, 2); }
  } catch { if (lease && Date.now() > lease.exp) { lease = null; Atomics.store(F, 1, 2); } }
}
setInterval(renew, Math.max(1000, Math.floor(cfg.leaseMs / 3))).unref();
async function handle(msg) {
  const { id, op, m, a } = msg;
  try {
    let v;
    if (op === 'call') v = await (await open())[m](...(a || []));
    else if (op === 'write') {
      const s = await open();
      if (cfg.fenced) {
        if (!lease) { const e = new Error('the writer lease of this namespace is not held'); e.code = 'KURWA_LEASE'; throw e; }
        v = await s.fenced({ key: lease.key, owner: lease.owner, fence: lease.fence }, m, ...(norm[m] ? norm[m](...a) : a));
      } else v = await s[m](...a);
    } else if (op === 'raw') v = await (await open()).call(m, a || [], msg.mode);
    else if (op === 'setDigest') v = digestOf(await (await open()).setScan(a[0]));
    else if (op === 'acquire') v = await acquire(a[0], a[1]);
    else if (op === 'release') {
      v = false;
      if (lease && store) { const l = lease; lease = null; want = null; Atomics.store(F, 1, 0); try { v = (await store.leaseRelease(l.key, l.owner, l.fence)).ok; } catch {} }
    } else if (op === 'lease') v = lease ? { held: true, fence: lease.fence, owner: lease.owner, exp: lease.exp } : { held: false };
    else if (op === 'close') { if (store) await store.close(); v = true; }
    reply({ id, ok: v === undefined ? null : v });
  } catch (e) {
    if (deniedErr(e)) onDenied();
    reply({ id, err: { code: e && e.code ? String(e.code) : 'KURWA_ERROR', message: String(e && e.message || e).split('\n')[0].slice(0, 400) } });
  }
}
port.on('message', (msg) => { handle(msg); });
// every replica on its own connection, no retry: who leads, who lags, who is away
const per = new Map();
async function look() {
  const out = [];
  await Promise.all(cfg.addrs.map(async (addr) => {
    let c = per.get(addr);
    if (!c) { if (!store) freshToken(); c = ClusterStore ? new ClusterStore([addr], opts([addr], 0, Math.min(cfg.timeoutMs, 2000))) : null; per.set(addr, c); }
    const at = Date.now();
    try {
      if (!c) throw new Error('this cluster client cannot address one replica');
      const s = await c.call('clusterStatus', [], 'stale:3600000');
      out.push({ addr, ok: true, at, id: s.id, state: s.state, term: s.term, leader: s.leader ?? null, voters: s.voters, learners: s.learners, committed: s.committed, applied: s.applied, snapshot: s.snapshot, purged: s.purged,
        leaderContactMs: s.leader_contact_ms ?? null, clusterId: s.cluster_id, fatal: s.fatal ?? null, replication: s.replication || {}, lastBackup: s.lastBackup || s.last_backup || s.backup || null });
    } catch (e) { out.push({ addr, ok: false, at, error: String(e && e.message || e).split('\n')[0].slice(0, 200) }); try { c && c.close(); } catch {} per.delete(addr); if (deniedErr(e)) freshToken(); }
  }));
  const up = out.some((r) => r.ok);
  Atomics.store(F, 2, up ? 1 : 2);
  statusPort.postMessage({ at: Date.now(), replicas: out.sort((x, y) => cfg.addrs.indexOf(x.addr) - cfg.addrs.indexOf(y.addr)) });
}
look();
setInterval(look, cfg.statusMs).unref();
`;

type Reply = { id: number; ok?: unknown; err?: { code: string; message: string } };

/** How often a read while the cluster is away asks again by itself (ClusterKv.call). */
const READ_PROBE_MS = 3000;

/** What the mirror needs of a cluster besides the store's calls (ClusterKv; a fake in tests). */
export interface MirrorCluster extends KurwaStore {
  probe(): boolean;
  downSince(): { since: number; why: string } | undefined;
  acquire(): { ok: boolean; owner: string; exp: number; fence?: number };
  status(): ClusterView;
  /** The key id of the replicas' checkpoint keys that signs checkpoints (DOP_STORE_CLUSTER_CKPT_KEY_ID). */
  readonly checkpointKeyId?: string;
  /** A key set as one digest made beside the client (setScan over the network; a client without it: none). */
  setDigest?(set: string): { count: number; digest: string };
}

/** What a cluster client older than these lacks: dop asks for them only when the client says it has them. */
export const CLUSTER_FEATURES = ['tls', 'token', 'setScan', 'setDrop', 'chainCheckpoint'] as const;

/**
 * The cluster behind the embedded store's synchronous interface (the part dop's mirror uses). Names are prefixed with
 * the namespace; writes are fenced by the writer lease (acquire() first); a call holds the process at most timeoutMs.
 */
export class ClusterKv implements MirrorCluster {
  private readonly worker: Worker;
  private readonly port: MessagePort;
  private readonly statusPort: MessagePort;
  private readonly flag: Int32Array;
  private next = 1;
  /** Calls sent to the cluster's worker (each one round trip, or more for a long batch): the read budget's measure. */
  roundTrips = 0;
  private down?: { since: number; why: string };
  private lastStatus?: { at: number; replicas: ReplicaView[] };
  private embedder?: { kv: KurwaStore; dir: string };
  private closed = false;
  readonly owner: string;
  readonly prefix: string;
  /** What the store module's cluster client can do (its `clusterFeatures`). */
  readonly features: ReadonlySet<string>;
  /** The sessions part's lean layout (bodies on disk, no per-field index): a client with checkpoints comes with a store that has it. */
  readonly leanSessions: boolean;
  readonly checkpointKeyId?: string;
  // the calls of a newer client, there only when it has them (the mirror looks for them as on the embedded store)
  setScan?: (set: string) => { hash: string; at: number; exp: number; val?: string }[];
  setDrop?: (set: string) => void;
  setDigest?: (set: string) => { count: number; digest: string };
  chainCheckpoint?: (stream: string, upto: number, o?: { keyId?: string; key?: Buffer; archive?: boolean }) => KurwaCheckpoint;
  chainCheckpoints?: (stream: string) => KurwaCheckpoint[];

  constructor(readonly cfg: ClusterConfig, o: { namespace: string; clientJs: string; fenced?: boolean; embedModel?: string; env?: NodeJS.ProcessEnv }) {
    this.prefix = o.namespace ? `${o.namespace}.` : '';
    this.owner = `${hostname().slice(0, 63)}:${process.pid}:${randomBytes(4).toString('hex')}`;
    // TLS and a token only with a client that has them: never plain text when TLS was asked for
    const req = createRequire(import.meta.url);
    const features: string[] = (() => { try { return (req(o.clientJs) as { clusterFeatures?: string[] }).clusterFeatures ?? []; } catch { return []; } })();
    if (cfg.tls && !features.includes('tls')) throw new Error('DOP_STORE_CLUSTER_TLS_DIR / _CA_FILE / _CERT_FILE: this store module\'s cluster client has no TLS; use a newer one (kurwadb ade2fbd or later), or leave TLS off on a network policy that admits only dop');
    if (cfg.token && !features.includes('token')) throw new Error('DOP_STORE_CLUSTER_TOKEN_FILE: this store module\'s cluster client sends no token; use a newer one (kurwadb ade2fbd or later), or leave the token off');
    this.features = new Set(features);
    this.leanSessions = this.features.has('chainCheckpoint');
    if (cfg.ckptKeyId) this.checkpointKeyId = cfg.ckptKeyId;
    if (this.features.has('setScan')) {
      this.setScan = (set) => this.call('setScan', this.n(set));
      this.setDigest = (set) => { if (this.down) throw this.away(); return this.send('setDigest', 'setScan', [this.n(set)], Math.max(this.cfg.timeoutMs, 15_000)) as { count: number; digest: string }; };
    }
    // command version 2: KURWA_VERSION until every voter runs a release that has them (the caller falls back)
    if (this.features.has('setDrop')) this.setDrop = (set) => { this.write('setDrop', this.n(set)); };
    if (this.features.has('chainCheckpoint')) {
      // the key never travels: the replicas sign with their key of keyId (their checkpointKeys Secret)
      this.chainCheckpoint = (stream, upto, o = {}) => this.write<KurwaCheckpoint>('chainCheckpoint', this.n(stream), upto, { keyId: o.keyId ?? this.checkpointKeyId, archive: !!o.archive });
      this.chainCheckpoints = (stream) => this.call<KurwaCheckpoint[]>('chainCheckpoints', this.n(stream));
    }
    const sab = new SharedArrayBuffer(16);
    this.flag = new Int32Array(sab);
    const ch = new MessageChannel();
    const st = new MessageChannel();
    this.port = ch.port1;
    this.statusPort = st.port1;
    this.worker = new Worker(WORKER, { eval: true, workerData: { clientJs: o.clientJs, cfg: { ...cfg, fenced: o.fenced !== false }, sab, port: ch.port2, statusPort: st.port2 }, transferList: [ch.port2, st.port2] });
    this.worker.unref();
    this.port.unref?.();
    this.statusPort.unref?.();
    if (o.embedModel) {
      // the vectors are made here, as the embedded store makes them: the same model, the same numbers
      const dir = mkdtempSync(join(tmpdir(), 'dop-embed-'));
      const kv = loadKurwa(o.env).Store.open(dir, { durability: 'never' });
      kv.loadEmbedder(o.embedModel);
      this.embedder = { kv, dir };
    }
  }

  // ---------------------------------------------------------------- the bridge
  private send(op: string, m: string, a: unknown[], timeoutMs = this.cfg.timeoutMs, extra: Record<string, unknown> = {}): unknown {
    if (this.closed) throw new ClusterError('KURWA_CLOSED', 'the cluster client is closed');
    const id = this.next++;
    this.roundTrips++;
    if (this.next > 2_000_000_000) this.next = 1;
    this.port.postMessage({ id, op, m, a, ...extra });
    const end = Date.now() + timeoutMs;
    for (;;) {
      const cur = Atomics.load(this.flag, 0);
      if (cur === id) break;
      const left = end - Date.now();
      if (left <= 0) {
        this.markDown(`no answer in ${timeoutMs} ms (${m})`);
        throw new ClusterError('KURWA_TIMEOUT', `the cluster did not answer ${m} in ${timeoutMs} ms`);
      }
      Atomics.wait(this.flag, 0, cur, left);
    }
    let got: Reply | undefined;
    for (let r = receiveMessageOnPort(this.port); r; r = receiveMessageOnPort(this.port)) if ((r.message as Reply).id === id) got = r.message as Reply;
    if (!got) throw new ClusterError('KURWA_ERROR', 'the answer was lost');
    if (got.err) {
      // a refused token says what to do: it is the configuration, not the network
      const msg = got.err.code === 'KURWA_DENIED'
        ? `the store cluster refused this core's client token (${got.err.message.replace(/^KURWA_[A-Z_]+: /, '').slice(0, 120)}): DOP_STORE_CLUSTER_TOKEN_FILE must hold a token of the cluster's clientTokens Secret; the file is read again at the next try`
        : got.err.message.replace(/^KURWA_[A-Z_]+: /, '');
      if (AWAY.has(got.err.code) && got.err.code !== 'KURWA_FENCED' && got.err.code !== 'KURWA_LEASE') this.markDown(got.err.code === 'KURWA_DENIED' ? `KURWA_DENIED: ${msg}` : got.err.message);
      throw new ClusterError(got.err.code, msg);
    }
    return got.ok;
  }

  private markDown(why: string): void {
    // a refusal names itself even when the cluster was found away before it (the first reason was the symptom)
    if (this.down && why.startsWith('KURWA_DENIED') && !this.down.why.startsWith('KURWA_DENIED')) this.down.why = why.slice(0, 300);
    this.down ??= { since: Date.now(), why: why.slice(0, 300) };
  }
  private away(): ClusterError { return new ClusterError('KURWA_DOWN', `the cluster is away since ${new Date(this.down!.since).toISOString().slice(11, 19)} UTC (${this.down!.why})`); }

  /** A call: refused at once while the cluster is found away (probe() clears that; a read asks again by itself). */
  private call<T>(m: string, ...a: unknown[]): T {
    if (this.down && !this.retryAway()) throw this.away();
    return this.send('call', m, a) as T;
  }
  /**
   * Away: a read asks again on its own, READ_PROBE_MS after the cluster was found away and at most that often, only
   * while the worker's look found a replica (none found: no wait at all), so a process that only reads (a stream, a
   * page) is back without a write's help.
   */
  private retryAway(): boolean {
    const now = Date.now();
    if (!this.down || now - Math.max(this.lastReadProbe, this.down.since) < READ_PROBE_MS || Atomics.load(this.flag, 2) === 2 || this.down.why.startsWith('KURWA_DENIED')) return false;
    this.lastReadProbe = now;
    return this.probe();
  }
  private lastReadProbe = 0;
  private write<T>(m: string, ...a: unknown[]): T {
    if (this.down) throw this.away();
    return this.send('write', m, a) as T;
  }
  private n(name: string): string { return this.prefix + name; }

  /**
   * Is the cluster there again? Asks once (short), unless the worker's look at the replicas found none of them, which
   * answers at once. Clears the "away" state on success.
   */
  probe(): boolean {
    if (this.closed) return false;
    // a refused token: the worker reads the file again and opens anew at this try, whatever its look found
    const refused = this.down?.why.startsWith('KURWA_DENIED');
    if (Atomics.load(this.flag, 2) === 2 && this.down && !refused) return false;
    try { this.send('call', 'stats', [], Math.min(this.cfg.timeoutMs, 2000)); this.down = undefined; return true; } catch { return false; }
  }
  available(): boolean { return !this.down && !this.closed; }
  downSince(): { since: number; why: string } | undefined { return this.down; }

  /** The writer lease of this namespace: ok, or who holds it until when. */
  acquire(): { ok: boolean; owner: string; exp: number; fence?: number } {
    if (this.down) throw this.away();
    const r = this.send('acquire', 'leaseAcquire', [this.n('mirror.writer'), this.owner]) as { ok: boolean; fence: number; owner: string; exp: number };
    return { ok: r.ok, owner: r.owner, exp: r.exp, ...(r.ok ? { fence: r.fence } : {}) };
  }
  /** Held now (the worker renews it; 2 = lost to the cluster). */
  leaseHeld(): boolean { return Atomics.load(this.flag, 1) === 1; }
  lease(): ClusterView['lease'] {
    try { const l = this.send('lease', 'lease', [], 500) as { held: boolean; fence?: number; owner?: string; exp?: number }; return l; } catch { return { held: this.leaseHeld() }; }
  }

  /** The newest look at every replica (from the worker, never a wait). */
  status(): ClusterView {
    for (let r = receiveMessageOnPort(this.statusPort); r; r = receiveMessageOnPort(this.statusPort)) this.lastStatus = r.message as { at: number; replicas: ReplicaView[] };
    const reps = this.lastStatus?.replicas ?? [];
    const ok = reps.filter((r) => r.ok);
    const top = Math.max(0, ...ok.map((r) => r.applied ?? 0));
    const lead = ok.find((r) => r.state === 'Leader') ?? ok.find((r) => r.leader != null);
    const leaderId = lead ? (lead.state === 'Leader' ? lead.id ?? null : lead.leader ?? null) : null;
    const backups = ok.map((r) => r.lastBackup).filter((b): b is { name?: string; at?: number } => !!b).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return {
      addrs: this.cfg.addrs.length, namespace: this.prefix ? this.prefix.slice(0, -1) : '(none)', at: this.lastStatus?.at ?? null,
      reachable: ok.length, leader: leaderId, term: lead?.term ?? null, voters: lead?.voters ?? [], learners: lead?.learners ?? [], clusterId: lead?.clusterId ?? null,
      replicas: reps.map((r) => ({ ...r, lag: r.ok && r.applied !== undefined ? top - r.applied : null })),
      lastSnapshotIndex: ok.length ? Math.max(...ok.map((r) => r.snapshot ?? 0)) : null,
      lastBackup: backups[0] ?? null,
      lease: { held: this.leaseHeld() },
      ...(this.down ? { down: this.down } : {}),
      client: {
        tls: !!this.cfg.tls, token: !!this.cfg.token, ...(this.checkpointKeyId ? { checkpointKeyId: this.checkpointKeyId } : {}),
        features: [...this.features].filter((f) => (CLUSTER_FEATURES as readonly string[]).includes(f)), ...(Atomics.load(this.flag, 3) ? { denied: Atomics.load(this.flag, 3) } : {}),
      },
    };
  }

  /** A server method with an explicit read mode (the seed check's digest). */
  raw(m: string, a: unknown[], mode?: string, timeoutMs?: number): unknown { return this.send('raw', m, a, timeoutMs ?? this.cfg.timeoutMs, mode ? { mode } : {}); }

  // ---------------------------------------------------------------- the store's interface
  put(coll: string, records: Parameters<KurwaStore['put']>[1]): void {
    this.write('put', this.n(coll), records.map((r) => (r.vector instanceof Float32Array ? { ...r, vector: Array.from(r.vector) } : r)));
  }
  get(coll: string, id: number): { id: number; body: string; text: string[] } | undefined { return this.call<{ id: number; body: string; text: string[] } | null>('get', this.n(coll), id) ?? undefined; }
  getBodies(coll: string, ids: number[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < ids.length; i += 2000) out.push(...this.call<string[]>('getBodies', this.n(coll), ids.slice(i, i + 2000)));
    return out;
  }
  delete(coll: string, id: number): boolean { return !!this.write<boolean>('delete', this.n(coll), id); }
  dropCollection(coll: string): void { this.write('dropCollection', this.n(coll)); }
  count(coll: string): number { return this.call<number>('count', this.n(coll)); }
  ids(coll: string): number[] { return this.call<number[]>('ids', this.n(coll)); }
  list(coll: string, q: Parameters<KurwaStore['list']>[1]): number[] { return this.call<number[]>('list', this.n(coll), q); }
  search(coll: string, q: Parameters<KurwaStore['search']>[1]): ReturnType<KurwaStore['search']> {
    return this.call('search', this.n(coll), q.vector instanceof Float32Array ? { ...q, vector: Array.from(q.vector) } : q);
  }
  loadEmbedder(dir: string): number {
    if (!this.embedder) {
      const d = mkdtempSync(join(tmpdir(), 'dop-embed-'));
      this.embedder = { kv: loadKurwa().Store.open(d, { durability: 'never' }), dir: d };
    }
    return this.embedder.kv.loadEmbedder(dir);
  }
  embed(text: string): Float32Array {
    if (!this.embedder) throw new Error('no embedding model is loaded (DOP_EMBED_MODEL)');
    return this.embedder.kv.embed(text);
  }
  trim(): void { this.embedder?.kv.trim?.(); }
  cacheGet(key: string): string | undefined { return this.call<string | null>('cacheGet', this.n(key)) ?? undefined; }
  cacheSet(key: string, value: string, ttlMs?: number): void { this.write('cacheSet', this.n(key), value, ttlMs ?? 0); }
  cacheDel(key: string): boolean { return !!this.write<boolean>('cacheDel', this.n(key)); }
  cacheScan(prefix: string, limit?: number): { key: string; value: string }[] {
    return this.call<{ key: string; value: string }[]>('cacheScan', this.n(prefix), limit ?? null).map((e) => ({ key: e.key.slice(this.prefix.length), value: e.value }));
  }
  counterAdd(items: { name: string; delta: number; limit?: number; expiresAt?: number }[]): { ok: boolean; values: number[]; refused?: number } {
    return this.write('counterAdd', items.map((i) => ({ ...i, name: this.n(i.name) })));
  }
  counterGet(name: string): number { return Number(this.call<number>('counterGet', this.n(name)) ?? 0); }
  /**
   * Rows of an existing chain, in order, the hashes as the file has them. The cluster makes each row's hash itself (the
   * same function as the embedded store), so this appends them in transactions of 200 and checks: the chain's head must
   * be the first row's `prev`, and its head after must be the last row's hash. A difference is an error (fail closed).
   */
  chainImportMany(stream: string, rows: KurwaChainRow[]): number {
    if (!rows.length) return 0;
    const s = this.n(stream);
    const head = this.call<{ seq: number; hash: string }>('chainLast', s);
    const genesis = '0'.repeat(64);
    if (rows[0]!.seq !== head.seq + 1 || rows[0]!.prev !== (head.seq ? head.hash : genesis)) {
      throw new ClusterError('KURWA_CONFLICT', `chain ${stream}: its head is row ${head.seq}, the rows given start at ${rows[0]!.seq} on another head`);
    }
    for (let i = 0; i < rows.length; i += 200) {
      const part = rows.slice(i, i + 200);
      const r = this.write<{ ok: boolean; failed?: { message: string } }>('txn', part.map((x) => ({ chain: s, row: { at: x.at, task: x.task ?? undefined, actor: x.actor, kind: x.kind, data: x.data } })), []);
      if (r && r.ok === false) throw new ClusterError('KURWA_CONFLICT', `chain ${stream}: ${r.failed?.message ?? 'refused'}`);
      const now = this.call<{ seq: number; hash: string }>('chainLast', s);
      const want = part.at(-1)!;
      if (now.seq !== want.seq || now.hash !== want.hash) throw new ClusterError('KURWA_CONFLICT', `chain ${stream}: row ${want.seq} has another hash in the cluster than in the file`);
    }
    return rows.length;
  }
  chainRead(stream: string, fromSeq?: number, limit?: number): KurwaChainRow[] { return this.call<KurwaChainRow[]>('chainReadObjects', this.n(stream), fromSeq ?? 1, limit ?? 1000); }
  chainLast(stream: string): { seq: number; hash: string } { return this.call('chainLast', this.n(stream)); }
  /** The replicas check the chain's rows and links, and the checkpoints' signatures with their own keys (none is sent). */
  chainVerify(stream: string): ReturnType<KurwaStore['chainVerify']> { return this.call('chainVerify', this.n(stream)); }
  chainFirst(stream: string): number { return Number(this.call<number>('chainFirst', this.n(stream)) ?? 1); }
  schemaSet(coll: string, def?: Parameters<NonNullable<KurwaStore['schemaSet']>>[1]): void { this.write('schemaSet', this.n(coll), def); }
  schema(coll: string): { version: number; coldBodies?: boolean; fieldIndex?: boolean } | undefined { return this.call<{ version: number } | null>('schema', this.n(coll)) ?? undefined; }
  listIndexJson(coll: string, q: Parameters<NonNullable<KurwaStore['listIndexJson']>>[1]): unknown[] { return this.call('listIndexJson', this.n(coll), q); }
  listIndex(coll: string, q: Parameters<NonNullable<KurwaStore['listIndex']>>[1]): number[] { return this.call('listIndex', this.n(coll), q); }
  getUnique(coll: string, name: string, key: (string | number)[]): { id: number; body: string } | undefined { return this.call<{ id: number; body: string } | null>('getUnique', this.n(coll), name, key) ?? undefined; }
  seqNext(name: string, n?: number): number { return Number(this.write<number>('seqNext', this.n(name), n ?? 1)); }
  setPut(set: string, items: { key: string; at?: number; exp?: number; val?: string }[]): void {
    for (let i = 0; i < items.length; i += 2000) this.write('setPut', this.n(set), items.slice(i, i + 2000));
  }
  setGet(set: string, key: string): { at: number; exp: number; val?: string } | undefined { return this.call<{ at: number; exp: number; val?: string } | null>('setGet', this.n(set), key) ?? undefined; }
  setFirst(set: string, keys: string[], now: number): { key: string; index: number; at: number; exp: number; val?: string } | undefined { return this.call<{ key: string; index: number; at: number; exp: number } | null>('setFirst', this.n(set), keys, now) ?? undefined; }
  setDel(set: string, keys: string[]): number { return Number(this.write<number>('setDel', this.n(set), keys) ?? 0); }
  setCount(set: string): number { return Number(this.call<number>('setCount', this.n(set)) ?? 0); }
  /** One transaction of puts and deletes, the collections in this namespace, fenced by the writer lease like every write. */
  txn(ops: KurwaTxnOp[], conds: KurwaTxnCond[] = []): { ok: boolean; failed?: { index: number; kind: string; message: string }; lsn?: number } {
    const n = (o: KurwaTxnOp): KurwaTxnOp => {
      if ('put' in o) return { put: this.n(o.put), record: o.record };
      if ('delete' in o) return { delete: this.n(o.delete), id: o.id };
      if ('chain' in o) return { chain: this.n(o.chain), row: o.row };
      throw new Error('a transaction operation of the cluster: put, delete or chain');
    };
    return this.write('txn', ops.map(n), conds.map((c) => ({ ...c, coll: this.n(c.coll) })));
  }
  sync(): void { /* every write is committed by a quorum before it is answered */ }
  stats(): ReturnType<KurwaStore['stats']> { return this.call('stats'); }

  close(): void {
    if (this.closed) return;
    try { if (!this.down) this.send('release', 'leaseRelease', [], 1000); } catch { /* the lease runs out */ }
    try { this.send('close', 'close', [], 500); } catch { /* gone */ }
    this.closed = true;
    void this.worker.terminate();
    this.port.close();
    this.statusPort.close();
    if (this.embedder) { try { this.embedder.kv.close(); } catch { /* closed */ } rmSync(this.embedder.dir, { recursive: true, force: true }); this.embedder = undefined; }
  }
}

/** The namespace of a state file: its profile directory's name (the real one: a renamed profile's link resolves). */
export function namespaceOf(statePath: string, cfg: Pick<ClusterConfig, 'ns'>): string {
  if (cfg.ns === 'none') return '';
  let d = dirname(statePath);
  try { d = realpathSync(d); } catch { /* not there yet */ }
  const n = basename(d).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
  return /^[A-Za-z0-9]/.test(n) ? n : `p${n}`;
}

/** Opens the cluster for a state file (DOP_STORE=kurwa-cluster-dual): the client in its worker, the embedder when asked. */
export function openClusterFor(statePath: string, env: NodeJS.ProcessEnv = process.env, o: { fenced?: boolean } = {}): { kv: ClusterKv; vectors: boolean } {
  const cfg = clusterConfig(env);
  const kv = new ClusterKv(cfg, { namespace: namespaceOf(statePath, cfg), clientJs: clusterClientPath(env), ...(o.fenced === false ? { fenced: false } : {}), ...(env.DOP_EMBED_MODEL ? { embedModel: env.DOP_EMBED_MODEL } : {}), env });
  return { kv, vectors: !!env.DOP_EMBED_MODEL };
}

/**
 * A digest of the parts in a store, the same on both sides when they hold the same: per collection its count and the
 * SHA-256 of its records (id and body, by id), per chain its head, per key set its count, the counters named, and the
 * marks the mirror keeps (outbox marks, the copy records). The seed check compares an embedded store with the cluster
 * made from it (`kurwa-server cluster init --from`).
 */
export function storeDigest(kv: KurwaStore, spec: { colls: string[]; chains: string[]; sets: string[]; counters: string[]; cache: string[] }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of spec.colls) {
    const ids = kv.ids(c).sort((a, b) => a - b);
    const h = createHash('sha256');
    const bodies = kv.getBodies(c, ids);
    ids.forEach((id, i) => h.update(`${id} ${bodies[i] ?? ''}\n`));
    out[`collection ${c}`] = `${ids.length} records ${h.digest('hex').slice(0, 16)}`;
  }
  for (const c of spec.chains) { const l = kv.chainLast(c); out[`chain ${c}`] = `${l.seq} rows ${l.seq ? l.hash.slice(0, 16) : '-'}`; }
  for (const c of spec.sets) out[`set ${c}`] = `${kv.setCount ? kv.setCount(c) : '?'} keys`;
  for (const c of spec.counters) out[`counter ${c}`] = String(kv.counterGet(c));
  for (const c of spec.cache) out[`mark ${c}`] = (() => { const v = kv.cacheGet(c); if (v === undefined) return '-'; try { const j = JSON.parse(v) as { token?: string }; return j && typeof j === 'object' && j.token ? `copy ${j.token}` : v; } catch { return v; } })();
  return out;
}
