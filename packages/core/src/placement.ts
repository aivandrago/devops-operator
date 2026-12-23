/**
 * Worker placement over several pools (SPEC §4, §5.10.4): core's own workers (the cluster or Docker it runs with) and
 * optional REMOTE pools, other clusters that only run task pods for it. A `PlacedPorts` is one `DockerPort` to the
 * worker pool, so nothing else changes: each new task's worker goes to the first remote pool that has room and says it
 * accepts work, else to the local pool. Once placed, a task stays where it is until it ends.
 *
 * - Room: at most `max` workers of core in a remote pool at once (counted by core, and by the pool's own quota).
 * - Accepts: the remote pool's capacity flag, a ConfigMap its host writes (`accept: "true"|"false"`, `reason`,
 *   `updated`). A flag older than `staleMs`, a pool that does not answer, or one that failed a moment ago counts as
 *   "not accepting": the task goes to the local pool, never waits for the remote one.
 * - Egress: a remote pool's workers reach core's egress proxy at another address (`egressUrl`), the same proxy and
 *   grants: the worker pool asks `egressUrl(id)` per worker.
 * - A remote pod that does not start in time is removed and the task starts locally.
 */
import type { AttachedExec, ContainerSpec, DockerPort, ExecRequest, ExecResult } from './docker.js';
import type { KubePods } from './pods.js';

export interface RemotePool {
  /** Shown on the session screen and in logs, e.g. "pool-2". */
  name: string;
  port: DockerPort;
  /** How many workers core keeps there at most. */
  max: number;
  /** core's egress proxy as this pool's workers reach it. */
  egressUrl?: string;
  /** Does the pool take a new worker now? Returns a reason when it does not. */
  accepts(): Promise<{ ok: boolean; reason: string }>;
}

export interface PlacementEvent { task?: string; pool: string; worker?: string; why: string }

export interface PlacedPortsOptions {
  local: DockerPort;
  /** The local pool's name for screens (default "local"). */
  localName?: string;
  remotes: RemotePool[];
  /** After a remote pool fails a create or start, leave it alone this long (default 2 min). */
  backoffMs?: number;
  now?: () => number;
  onPlace?: (e: PlacementEvent) => void;
}

const TASK_LABEL = 'devops-operator.task';

export class PlacedPorts implements DockerPort {
  /** The workers' namespace, when the local pool is pods (the session screen shows pod names then). */
  readonly namespace: string | undefined;
  private readonly where = new Map<string, { pool: string; port: DockerPort; egressUrl?: string }>();
  private readonly failedAt = new Map<string, number>();
  private pending = 0;
  readonly attach?: (id: string, req: Omit<ExecRequest, 'stdin'>) => Promise<AttachedExec>;

  constructor(private readonly o: PlacedPortsOptions) {
    this.namespace = (o.local as { namespace?: string }).namespace;
    if (o.local.attach || o.remotes.some((r) => r.port.attach)) {
      this.attach = (id, req) => {
        const p = this.portOf(id);
        if (!p.attach) throw new Error('this worker endpoint cannot attach to a process');
        return p.attach(id, req);
      };
    }
  }

  private get localName(): string { return this.o.localName ?? 'local'; }
  private now(): number { return (this.o.now ?? Date.now)(); }

  private portOf(id: string): DockerPort { return this.where.get(id)?.port ?? this.o.local; }

  /** Which pool holds a worker ("local" or a remote pool's name). */
  poolOf(id: string): string { return this.where.get(id)?.pool ?? this.localName; }

  /** core's egress proxy as this worker reaches it; undefined = the pool's default. */
  egressUrl(id: string): string | undefined { return this.where.get(id)?.egressUrl; }

  /** How many of core's workers each remote pool holds now. */
  counts(): Record<string, number> {
    const c: Record<string, number> = {};
    for (const r of this.o.remotes) c[r.name] = 0;
    for (const w of this.where.values()) if (w.pool !== this.localName) c[w.pool] = (c[w.pool] ?? 0) + 1;
    return c;
  }

  /** A remote pool with room that accepts, with a slot reserved in it (so parallel creates never pass `max`). */
  private async pick(task: string | undefined): Promise<{ r: RemotePool; slot: string } | undefined> {
    for (const r of this.o.remotes) {
      const failed = this.failedAt.get(r.name);
      if (failed !== undefined && this.now() - failed < (this.o.backoffMs ?? 120_000)) continue;
      if ((this.counts()[r.name] ?? 0) >= r.max) continue;
      let a: { ok: boolean; reason: string };
      try { a = await r.accepts(); } catch (e) { a = { ok: false, reason: (e as Error).message }; }
      if (!a.ok) { this.o.onPlace?.({ ...(task ? { task } : {}), pool: r.name, why: `skipped: ${a.reason}` }); continue; }
      // counted again after the await: another create may have taken the last slot meanwhile
      if ((this.counts()[r.name] ?? 0) >= r.max) continue;
      const slot = `pending:${r.name}:${++this.pending}`;
      this.where.set(slot, { pool: r.name, port: r.port });
      return { r, slot };
    }
    return undefined;
  }

  /**
   * Create a worker: in a remote pool when one has room and accepts (created AND started there, so a pod that cannot
   * start falls back here), else in the local pool.
   */
  async create(spec: ContainerSpec): Promise<string> {
    const task = spec.labels[TASK_LABEL];
    const picked = await this.pick(task);
    if (picked) {
      const { r, slot } = picked;
      let id: string | undefined;
      try {
        id = await r.port.create(spec);
        await r.port.start(id);
        this.where.set(id, { pool: r.name, port: r.port, ...(r.egressUrl ? { egressUrl: r.egressUrl } : {}) });
        this.o.onPlace?.({ ...(task ? { task } : {}), pool: r.name, worker: id, why: 'placed' });
        return id;
      } catch (e) {
        this.failedAt.set(r.name, this.now());
        if (id) await r.port.remove(id).catch(() => undefined);
        this.o.onPlace?.({ ...(task ? { task } : {}), pool: r.name, why: `failed, the task runs in ${this.localName}: ${(e as Error).message}` });
      } finally {
        this.where.delete(slot);
      }
    }
    const id = await this.o.local.create(spec);
    this.where.set(id, { pool: this.localName, port: this.o.local });
    return id;
  }

  async start(id: string): Promise<void> {
    const w = this.where.get(id);
    if (w && w.pool !== this.localName) return; // started in create
    await this.o.local.start(id);
  }

  exec(id: string, req: ExecRequest): Promise<ExecResult> { return this.portOf(id).exec(id, req); }

  async remove(id: string): Promise<void> {
    const w = this.where.get(id);
    this.where.delete(id);
    if (w) { await w.port.remove(id); return; }
    // not known (a leftover after a restart): try every pool, a missing worker is no error there
    await this.o.local.remove(id).catch(() => undefined);
    for (const r of this.o.remotes) await r.port.remove(id).catch(() => undefined);
  }

  /** Workers with these labels in every pool. A remote pool that does not answer is left out (it is reaped later). */
  async list(labels: Record<string, string>): Promise<{ id: string; labels: Record<string, string> }[]> {
    const out = await this.o.local.list(labels);
    for (const c of out) if (!this.where.has(c.id)) this.where.set(c.id, { pool: this.localName, port: this.o.local });
    for (const r of this.o.remotes) {
      let got: { id: string; labels: Record<string, string> }[];
      try { got = await r.port.list(labels); } catch (e) {
        this.o.onPlace?.({ pool: r.name, why: `cannot list workers: ${(e as Error).message}` });
        continue;
      }
      for (const c of got) {
        if (!this.where.has(c.id)) this.where.set(c.id, { pool: r.name, port: r.port, ...(r.egressUrl ? { egressUrl: r.egressUrl } : {}) });
        out.push(c);
      }
    }
    return out;
  }

  inspect(id: string) { return this.portOf(id).inspect(id); }
}

/** The capacity flag of a remote pool: a ConfigMap with accept / reason / updated, written by the pool's host. */
export function capacityFlag(pods: KubePods, o: { name?: string; staleMs?: number; cacheMs?: number; now?: () => number } = {}): () => Promise<{ ok: boolean; reason: string }> {
  const name = o.name ?? 'dop-capacity';
  let cached: { at: number; v: { ok: boolean; reason: string } } | undefined;
  const now = o.now ?? Date.now;
  return async () => {
    if (cached && now() - cached.at < (o.cacheMs ?? 10_000)) return cached.v;
    let v: { ok: boolean; reason: string };
    try {
      const cm = await pods.call<{ data?: Record<string, string> }>('GET', `/api/v1/namespaces/${encodeURIComponent(pods.namespace)}/configmaps/${encodeURIComponent(name)}`);
      const d = cm.data ?? {};
      const updated = Date.parse(d.updated ?? '');
      if (!Number.isFinite(updated) || now() - updated > (o.staleMs ?? 120_000)) v = { ok: false, reason: `capacity flag is stale (${d.updated ?? 'never written'})` };
      else if (d.accept !== 'true') v = { ok: false, reason: d.reason || 'not accepting' };
      else v = { ok: true, reason: d.reason || 'accepting' };
    } catch (e) {
      v = { ok: false, reason: `pool does not answer: ${(e as Error).message}` };
    }
    cached = { at: now(), v };
    return v;
  };
}

// ---------------------------------------------------------------- what Fleet shows of a remote pool

export interface PoolView {
  name: string;
  /** The pool's API as core reaches it. */
  server: string;
  max: number;
  /** core's workers there now (by core's count). */
  used: number;
  link: { ok: boolean; ms?: number; error?: string };
  capacity?: { accept: boolean; reason: string; updated?: string; stale: boolean };
  nodes: { name: string; ready: boolean; cpu: { cores: number; used?: number }; memory: { bytes: number; used?: number } }[];
  pods: { name: string; task?: string; workspace?: string; phase: string; started?: string }[];
  at: number;
  /** Read through the DOP Cluster Agent of this cluster (DOP_REMOTE_WORKERS_CLUSTER), not a read-only account of its own. */
  via?: string;
}

/** Kubernetes CPU quantity ("250m", "123456n", "4") in cores. */
export function cpuCores(q: string | undefined): number {
  const m = /^([\d.]+)([numk]?)$/.exec(q ?? '');
  if (!m) return 0;
  return Number(m[1]) * ({ n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, '': 1 } as Record<string, number>)[m[2]!]!;
}

/** Kubernetes memory quantity ("123Ki", "8Gi", "500M", bytes) in bytes. */
export function memBytes(q: string | undefined): number {
  const m = /^([\d.]+)(Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(q ?? '');
  if (!m) return 0;
  const f: Record<string, number> = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, k: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  return Number(m[1]) * (m[2] ? f[m[2]]! : 1);
}

interface NodeObj { metadata: { name: string }; status?: { capacity?: Record<string, string>; allocatable?: Record<string, string>; conditions?: { type: string; status: string }[] } }
interface PodObj { metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> }; status?: { phase?: string; startTime?: string } }

/**
 * Read a remote pool for Fleet with a READ-ONLY account (nodes, their metrics, the pods of the workers namespace and
 * the capacity flag; never Secrets). Every part that cannot be read is left out; a pool that does not answer at all is
 * shown with its link down.
 */
/** What poolStatus reads with: a KubePods, or the pool's cluster through its DOP Cluster Agent (GET only). */
export type PoolReader = Pick<KubePods, 'call' | 'namespace'>;

/**
 * The pool as Fleet → Workers shows it. `capacity`: who reads the capacity flag (a ConfigMap, whose values a DOP
 * Cluster Agent hides), when `reader` is not the pool's own account; default `reader`.
 */
export async function poolStatus(reader: PoolReader, o: { name: string; server: string; max: number; used: number; staleMs?: number; now?: () => number; capacity?: PoolReader; via?: string }): Promise<PoolView> {
  const now = (o.now ?? Date.now)();
  const v: PoolView = { name: o.name, server: o.server, max: o.max, used: o.used, link: { ok: false }, nodes: [], pods: [], at: now, ...(o.via ? { via: o.via } : {}) };
  const t0 = Date.now();
  let nodes: NodeObj[];
  try {
    nodes = (await reader.call<{ items?: NodeObj[] }>('GET', '/api/v1/nodes')).items ?? [];
    v.link = { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    v.link = { ok: false, error: (e as Error).message };
    return v;
  }
  const usage = new Map<string, { cpu: number; mem: number }>();
  try {
    const m = await reader.call<{ items?: { metadata: { name: string }; usage?: Record<string, string> }[] }>('GET', '/apis/metrics.k8s.io/v1beta1/nodes');
    for (const x of m.items ?? []) usage.set(x.metadata.name, { cpu: cpuCores(x.usage?.cpu), mem: memBytes(x.usage?.memory) });
  } catch { /* no metrics server: sizes only */ }
  v.nodes = nodes.map((n) => {
    const u = usage.get(n.metadata.name);
    const cap = n.status?.capacity ?? {};
    return {
      name: n.metadata.name,
      ready: n.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') ?? false,
      cpu: { cores: cpuCores(cap.cpu), ...(u ? { used: Math.round(u.cpu * 100) / 100 } : {}) },
      memory: { bytes: memBytes(cap.memory), ...(u ? { used: u.mem } : {}) },
    };
  });
  try {
    const ns = encodeURIComponent(reader.namespace);
    const pods = (await reader.call<{ items?: PodObj[] }>('GET', `/api/v1/namespaces/${ns}/pods`)).items ?? [];
    v.pods = pods.map((p) => {
      // the original values ride along as annotations where a label had to be shortened
      const a = p.metadata.annotations ?? {};
      const l = p.metadata.labels ?? {};
      const task = a['devops-operator.task'] ?? l['devops-operator.task'];
      const workspace = a['devops-operator.workspace'] ?? l['devops-operator.workspace'];
      return { name: p.metadata.name, ...(task ? { task } : {}), ...(workspace ? { workspace } : {}), phase: p.status?.phase ?? 'Unknown', ...(p.status?.startTime ? { started: p.status.startTime } : {}) };
    });
  } catch { /* pods not readable */ }
  try {
    const cr = o.capacity ?? reader;
    const cm = await cr.call<{ data?: Record<string, string> }>('GET', `/api/v1/namespaces/${encodeURIComponent(cr.namespace)}/configmaps/dop-capacity`);
    const d = cm.data ?? {};
    const updated = Date.parse(d.updated ?? '');
    const stale = !Number.isFinite(updated) || now - updated > (o.staleMs ?? 120_000);
    v.capacity = { accept: d.accept === 'true' && !stale, reason: stale ? `stale flag (${d.reason || 'no reason'})` : d.reason || '', ...(d.updated ? { updated: d.updated } : {}), stale };
  } catch { /* no flag */ }
  return v;
}
