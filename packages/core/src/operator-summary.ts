/**
 * GET /api/operators/summary: one line per operator source for the Operators tiles on Sources (owner 2026-12-22,
 * "make it nice and interactive: events, how much it uses"). Built only from what core already keeps: the source's
 * last read (its objects per cluster), the inventory and events the DOP Cluster Agent sends of each joined cluster, and
 * the findings the source made. Nothing is read for it and no new right is asked for: a number core does not have
 * (the controller's CPU and memory, its requests and limits) stays null with the reason, never a guess.
 */
import type { AgentEvent, AgentInventory } from './cluster-hub.js';
import { operatorOf, type Lists, type SourceState } from './operators.js';

const HOUR = 3_600_000;
/** At most this many events and objects per operator in the answer; the counts are of all of them. */
const MAX_EVENTS = 60;
const MAX_CRS = 80;

/** Where the controller's resource use would come from: said in the tooltip instead of a number. */
export const RESOURCE_WHY = 'Not collected yet: the CPU and memory of the controller pods would come from metrics.k8s.io (pods) and their requests and limits from the pod specs. The DOP Cluster Agent may read metrics.k8s.io, but its inventory carries neither, and core does not read pods in its own cluster.';

export interface SummaryInput {
  source: string;
  type: string;
  enabled: boolean;
  /** The source's spec: inCluster reads the cluster core runs in, clusters the joined ones. */
  inCluster?: boolean;
  clusters?: string[];
  state?: SourceState;
  /** What the last read listed, per cluster (no cluster: the own one). */
  objects: { cluster?: string; at: number; lists: Lists }[];
  /** How the last read of each joined cluster went. */
  remote: { cluster: string; ok: boolean; at: number; error?: string }[];
}
export interface AgentPicture { cluster: string; connected: boolean; inventory?: AgentInventory; events: AgentEvent[] }
export interface FindingIn { id: number; title: string; status: string; first: number; last: number; data: Record<string, unknown> }

export interface SummaryEvent {
  at: number; warning: boolean; from: 'k8s' | 'dop'; cluster?: string;
  reason: string; object: string; message: string; count?: number; finding?: number;
}
export interface SummaryCr { kind: string; name: string; namespace?: string; cluster: string; state: 'ok' | 'bad' | 'unknown'; text: string }
export interface SummaryPod { cluster: string; namespace: string; name: string; phase: string; reason?: string; restarts: number }
export interface SummaryWorkload { cluster: string; kind: string; namespace: string; name: string; ready: number; desired: number; images: string[] }
export interface OperatorSummary {
  source: string; type: string; title: string; enabled: boolean;
  health: 'ok' | 'warn' | 'bad' | 'off' | 'unknown'; why: string;
  version: string | null; latest: string | null; update: boolean;
  clusters: { name: string; own: boolean; ok: boolean | null; at: number | null; error?: string; crs: number; controller: 'ready' | 'notready' | null }[];
  crs: { total: number; byKind: Record<string, number>; list: SummaryCr[] };
  controller: { seen: boolean; workloads: SummaryWorkload[]; pods: SummaryPod[]; restarts: number };
  resources: { cpu: null; memory: null; why: string };
  lastAt: number | null;
  /** Events per hour of the last 24 hours, oldest first (Kubernetes events of its controller and objects, and its new findings). */
  perHour: number[];
  events24h: number; warnings24h: number;
  events: SummaryEvent[];
  /** Alerts: what an Alertmanager source has firing now (null for an operator), and the open findings the source made. */
  alerts: { firing: number | null; open: number };
  page: string | null; docs: string | null;
}

/** The operator a workload belongs to: its name (or app label) starts with one of these. */
const NAMES: Record<string, string[]> = { alert: ['alert-operator'], skt: ['skt-operator', 'skt-controller', 'skt-agent', 'skt'], subnet: ['subnet-operator'], finops: ['finops'], ward: ['ward'] };
const mine = (type: string, name: string | undefined) => !!name && (NAMES[type] ?? [`${type}-operator`]).some((p) => name === p || name.startsWith(`${p}-`));

/** "v0.1.0" of an image reference (registry:port/repo:tag@sha256:…), or null. */
export function imageTag(image: string): string | null {
  const noDigest = image.split('@')[0]!;
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  return colon > slash ? noDigest.slice(colon + 1) : null;
}
const semver = (v: string) => { const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
/** Is `latest` newer than `running`? false when either is not a version. */
export function newer(latest: string | null, running: string | null): boolean {
  const a = latest ? semver(latest) : null, b = running ? semver(running) : null;
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

/** The kind of an object of a plural (tuningpolicies → TuningPolicy is not known here: the plural is shown singular). */
const singular = (p: string) => (p.endsWith('ies') ? `${p.slice(0, -3)}y` : p.endsWith('s') ? p.slice(0, -1) : p);
/** An object's state from its status: a Ready (or Available) condition, a phase, an error; else unknown. */
function crState(o: { status?: Record<string, unknown> }): { state: SummaryCr['state']; text: string } {
  const st = o.status ?? {};
  const conds = Array.isArray(st.conditions) ? st.conditions as { type?: string; status?: string; reason?: string; message?: string }[] : [];
  const c = conds.find((x) => x.type === 'Ready') ?? conds.find((x) => x.type === 'Available') ?? conds.find((x) => x.type === 'Degraded');
  if (c) {
    const good = c.type === 'Degraded' ? c.status === 'False' : c.status === 'True';
    return { state: good ? 'ok' : 'bad', text: [c.type === 'Degraded' && !good ? 'Degraded' : `${c.type} ${c.status === 'True' ? 'yes' : 'no'}`, c.reason, c.message].filter(Boolean).join(' · ').slice(0, 200) };
  }
  if (typeof st.error === 'string' && st.error) return { state: 'bad', text: st.error.slice(0, 200) };
  if (typeof st.phase === 'string' && st.phase) return { state: /fail|error|degrad/i.test(st.phase) ? 'bad' : 'ok', text: st.phase };
  return { state: 'unknown', text: Object.keys(st).length ? 'no Ready condition' : 'no status yet' };
}

/**
 * The summary of every operator source. `own` names the cluster core runs in; when an agent of that name is joined,
 * the controller of an in-cluster source is seen through it too.
 */
export function operatorSummary(sources: SummaryInput[], agents: AgentPicture[], findings: FindingIn[], own: string, now: number): OperatorSummary[] {
  const since = now - 24 * HOUR;
  const byAgent = new Map(agents.map((a) => [a.cluster, a]));
  return sources.map((s) => {
    const op = operatorOf(s.type);
    const plurals = op?.plurals ?? [];
    const clusterNames = [...(s.inCluster || (!s.clusters?.length && s.objects.some((x) => !x.cluster)) ? [own] : []), ...(s.clusters ?? []).filter((c) => c !== own)];
    const objectsOf = (c: string) => s.objects.find((x) => (x.cluster ?? own) === c);
    // the CRs it keeps, from its last read
    const crs: SummaryCr[] = [];
    const byKind: Record<string, number> = {};
    let total = 0;
    for (const x of s.objects) for (const [plural, items] of Object.entries(x.lists)) {
      byKind[plural] = (byKind[plural] ?? 0) + items.length;
      total += items.length;
      for (const o of items) {
        if (crs.length >= MAX_CRS) break;
        const { state, text } = crState(o);
        crs.push({ kind: singular(plural), name: o.metadata?.name ?? '?', ...(o.metadata?.namespace ? { namespace: o.metadata.namespace } : {}), cluster: x.cluster ?? own, state, text });
      }
    }
    crs.sort((a, b) => (a.state === 'bad' ? 0 : a.state === 'unknown' ? 1 : 2) - (b.state === 'bad' ? 0 : b.state === 'unknown' ? 1 : 2) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    // its controller and Kubernetes events, through the agents of the clusters it runs on
    const workloads: SummaryWorkload[] = [];
    const pods: SummaryPod[] = [];
    const events: SummaryEvent[] = [];
    const controllerOf = new Map<string, 'ready' | 'notready'>();
    const kindsOfMine = new Set(plurals.map(singular));
    for (const c of clusterNames) {
      const a = byAgent.get(c);
      if (!a?.inventory) continue;
      const ws = a.inventory.workloads.filter((w) => mine(s.type, w.name) || mine(s.type, w.app));
      for (const w of ws) workloads.push({ cluster: c, kind: w.kind, namespace: w.namespace, name: w.name, ready: w.ready, desired: w.desired, images: w.images });
      if (ws.length) controllerOf.set(c, ws.every((w) => w.ready >= w.desired) ? 'ready' : 'notready');
      for (const p of a.inventory.notReady) if (ws.some((w) => w.namespace === p.namespace && p.name.startsWith(`${w.name}-`)) || mine(s.type, p.name)) pods.push({ cluster: c, ...p });
      if (pods.some((p) => p.cluster === c) && controllerOf.get(c) === 'ready') controllerOf.set(c, 'notready');
      for (const e of a.events) {
        const at = Date.parse(e.at);
        if (!Number.isFinite(at)) continue;
        const ofWorkload = ws.some((w) => (e.namespace ?? '') === w.namespace && (e.name === w.name || e.name.startsWith(`${w.name}-`)));
        const ofObject = kindsOfMine.has(e.kind.toLowerCase());
        if (!ofWorkload && !ofObject && !mine(s.type, e.name)) continue;
        events.push({ at, warning: e.type === 'Warning', from: 'k8s', cluster: c, reason: e.reason, object: `${e.kind}/${e.namespace ? `${e.namespace}/` : ''}${e.name}`, message: e.message.slice(0, 300), ...(e.count ? { count: e.count } : {}) });
      }
    }
    // its findings in dop: a new one (first seen) is an event; open ones are warnings
    for (const f of findings) {
      if (f.data.source !== s.source) continue;
      const sev = typeof f.data.severity === 'string' ? f.data.severity : typeof f.data.level === 'string' ? f.data.level : '';
      events.push({ at: f.first, warning: f.status === 'open' && !/^(low|info)$/i.test(sev), from: 'dop', reason: sev ? `Finding · ${sev}` : 'Finding', object: typeof f.data.cluster === 'string' ? `cluster ${f.data.cluster}` : s.source, message: f.title.slice(0, 300), finding: f.id });
    }
    events.sort((a, b) => b.at - a.at);
    const perHour = Array<number>(24).fill(0);
    let warnings24h = 0;
    for (const e of events) {
      if (e.at < since || e.at > now) continue;
      const i = 23 - Math.min(23, Math.floor((now - e.at) / HOUR));
      perHour[i]! += 1;
      if (e.warning) warnings24h++;
    }
    const events24h = perHour.reduce((a, b) => a + b, 0);
    // the version its controller runs (the first image of the first workload) against the release dop knows
    const img = workloads.flatMap((w) => w.images).find((i) => imageTag(i));
    const version = img ? imageTag(img) : null;
    const latest = op?.release ?? null;
    const clusters = clusterNames.map((c) => {
      const r = s.remote.find((x) => x.cluster === c);
      const o = objectsOf(c);
      const ok = c === own && !s.clusters?.includes(c) ? (s.state ? s.state.ok : null) : r ? r.ok : null;
      return { name: c, own: c === own, ok, at: (r?.at ?? o?.at ?? (c === own ? s.state?.at : undefined)) ?? null, ...(r?.error ? { error: r.error } : {}),
        crs: o ? Object.values(o.lists).reduce((a, l) => a + l.length, 0) : 0, controller: controllerOf.get(c) ?? null };
    });
    const restarts = pods.reduce((a, p) => a + p.restarts, 0);
    const lastAt = Math.max(0, s.state?.at ?? 0, events[0]?.at ?? 0, ...s.remote.map((r) => r.at)) || null;
    // health: off; never read; a failed read or a controller not ready; recent warnings or a cluster that failed; else ok
    const bad = [s.state && !s.state.ok ? (s.state.note || 'its last read failed') : '', [...controllerOf].filter(([, v]) => v === 'notready').map(([c]) => `controller not ready in ${c}`).join(', ')].filter(Boolean);
    const warnHour = events.filter((e) => e.warning && e.from === 'k8s' && now - e.at < HOUR).length;
    const warn = [clusters.filter((c) => c.ok === false && !c.own).map((c) => `cannot read ${c.name}${c.error ? `: ${c.error}` : ''}`).join(', '), warnHour ? `${warnHour} warning event${warnHour > 1 ? 's' : ''} in the last hour` : '', crs.some((c) => c.state === 'bad') ? `${crs.filter((c) => c.state === 'bad').length} object${crs.filter((c) => c.state === 'bad').length > 1 ? 's' : ''} not ready` : ''].filter(Boolean);
    const health: OperatorSummary['health'] = !s.enabled ? 'off' : !s.state ? 'unknown' : bad.length ? 'bad' : warn.length ? 'warn' : 'ok';
    const why = health === 'off' ? 'switched off: dop does not read it' : health === 'unknown' ? 'not read yet' : health === 'bad' ? bad.join('; ') : health === 'warn' ? warn.join('; ')
      : `read ${s.state!.objects} object${s.state!.objects === 1 ? '' : 's'}, ${s.state!.findings} finding${s.state!.findings === 1 ? '' : 's'}`;
    return {
      source: s.source, type: s.type, title: op?.title ?? (s.type === 'alertmanager' ? 'Alertmanager' : s.type === 'datadog' ? 'Datadog' : s.type), enabled: s.enabled, health, why,
      version, latest, update: newer(latest, version),
      clusters, crs: { total, byKind, list: crs },
      controller: { seen: workloads.length > 0, workloads, pods, restarts },
      resources: { cpu: null, memory: null, why: RESOURCE_WHY },
      lastAt, perHour, events24h, warnings24h, events: events.slice(0, MAX_EVENTS),
      alerts: { firing: s.type === 'alertmanager' || s.type === 'datadog' ? s.state?.firing ?? 0 : null, open: findings.filter((f) => f.data.source === s.source && f.status === 'open').length },
      page: op || s.type === 'alertmanager' ? `#op/${s.type}/${encodeURIComponent(s.source)}` : null,
      docs: op?.docs ?? null,
    };
  });
}
