/**
 * The Fleet by place: every server and every cluster, with what all sources know about it, joined by host name.
 * Pure: it reads only the last state of the sources and the findings already in the store; nothing is asked for it.
 */
import type { Finding } from '@devops-operator/state';
import { hostOf } from './alertmanager.js';
import type { Machine, MapPoint, SourceState } from './operators.js';

/** One Source of the profile, as the Fleet sees it. */
export interface FleetSourceIn {
  name: string;
  type: string;
  enabled: boolean;
  inCluster?: boolean;
  /** Clusters named by kubeconfig credentials (not read yet). */
  clusters?: string[];
  state?: SourceState;
}

export type ServerStatus = 'ok' | 'attention' | 'fault' | 'silent';

export interface ServerAlert {
  source: string; alert: string; severity: string; summary?: string; since?: string; group?: string;
  labels: Record<string, string>; runbook?: string; finding: number;
}

export interface FleetServer {
  /** The name shown: the name the machine reports, else the longest name the host is known by. */
  name: string;
  /** Every other name it is known by (a short name, an FQDN, an instance with a port). */
  aliases: string[];
  status: ServerStatus;
  /** Why the status is not ok, in a few words each. */
  why: string[];
  /** The skt-agent report of this machine. */
  machine?: Machine & { source: string };
  /** Firing alerts about it. */
  alerts: ServerAlert[];
  /** Other open findings that name it (a machine, a host or a node). */
  findings: { id: number; key: string; title: string; kind: string; source?: string; status: string }[];
  /** Alertmanager sources that saw it (also when nothing fires now). */
  alertSources: { source: string; group?: string; state: MapPoint['state'] }[];
  /** The same host as a node of a cluster. */
  nodes: { cluster: string; source: string; state: MapPoint['state'] }[];
  sources: string[];
}

export interface FleetCluster {
  /** "own" for the cluster devops-operator runs in. */
  name: string;
  title: string;
  /** At least one operator's objects were read there. */
  read: boolean;
  state: 'ok' | 'attention' | 'fault' | 'unread';
  why?: string;
  operators: { source: string; type: string; read: boolean; note?: string }[];
  nodes: { name: string; source: string; state: MapPoint['state']; facts: [string, string][]; server?: string }[];
  scopes: { name: string; source: string; type: string; state: MapPoint['state']; facts: [string, string][] }[];
  /** Hosts with alerts whose Prometheus cluster (or monitor) label is this cluster's name. */
  hosts: string[];
}

// ---------------------------------------------------------------- host names
/** A probed address (https://site/path), not a machine: a blackbox or certificate check names the site it checked. */
export const isAddress = (h: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(h.trim());
const isIp = (h: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');

/** A host name to compare: no port, no IPv6 brackets, no trailing dot, lower case. */
export function hostKey(raw: string): string {
  let h = raw.trim().toLowerCase();
  const v6 = /^\[([^\]]+)\](:\d+)?$/.exec(h);
  if (v6) h = v6[1]!;
  else if (/^[^:]+:\d+$/.test(h)) h = h.replace(/:\d+$/, '');
  return h.replace(/\.$/, '');
}

/** The first label of a host name; an address stays whole. */
export const shortHost = (h: string) => (isIp(h) ? h : h.split('.')[0]!);

/**
 * Which names are the same host: equal after hostKey, or a short name and the one FQDN that starts with it.
 * A short name two FQDNs start with (web-1.a.example, web-1.b.example) stays a host of its own: it cannot be told which.
 */
export function hostIndex(names: string[]): (name: string) => string {
  const keys = [...new Set(names.map(hostKey).filter(Boolean))];
  const fqdn = new Map<string, string[]>();
  for (const k of keys) if (!isIp(k) && k.includes('.')) fqdn.set(shortHost(k), [...(fqdn.get(shortHost(k)) ?? []), k]);
  return (name) => {
    const k = hostKey(name);
    if (isIp(k) || k.includes('.')) return k;
    const f = fqdn.get(k);
    return f && f.length === 1 ? f[0]! : k;
  };
}

// ---------------------------------------------------------------- servers
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const ORDER: Record<ServerStatus, number> = { fault: 0, attention: 1, silent: 2, ok: 3 };
const LIVE: Finding['status'][] = ['open', 'dismissed', 'ticketed'];

/** The host an alert finding is about: its host label, else its instance without the port. */
function alertHost(f: Finding): string | undefined {
  const h = str(f.data.host);
  if (h) return h;
  const labels = (f.data.labels && typeof f.data.labels === 'object' ? f.data.labels : {}) as Record<string, string>;
  return hostOf({ fingerprint: '', labels, annotations: {} });
}

/** The machine, host or node a finding of a source names. */
const findingHost = (f: Finding) => str(f.data.machine) || str(f.data.host) || str(f.data.node) || undefined;

/** The group of an Alertmanager host point: alertmanager:<source>:<group>. */
const groupOfPoint = (p: MapPoint, source: string) => p.cluster.slice(`alertmanager:${source}:`.length) || undefined;

/**
 * One entry per host, from all sources: the report of its skt-agent, the alerts that fire about it, the findings that
 * name it, and the clusters it is a node of. Sources that are off add nothing.
 */
export function fleetServers(sources: FleetSourceIn[], findings: Finding[]): FleetServer[] {
  const on = sources.filter((s) => s.enabled);
  const onNames = new Set(on.map((s) => s.name));
  const machines = on.flatMap((s) => (s.state?.machines ?? []).map((m) => ({ ...m, source: s.name })));
  const hostPts = on.flatMap((s) => (s.state?.points ?? []).filter((p) => p.kind === 'host' && p.name !== '(no host)' && !isAddress(p.name)).map((p) => ({ p, source: s.name })));
  const nodePts = on.flatMap((s) => (s.state?.points ?? []).filter((p) => p.kind === 'node').map((p) => ({ p, source: s.name })));
  const alerts = findings.filter((f) => f.kind === 'alert' && LIVE.includes(f.status) && f.data.state === 'firing' && onNames.has(str(f.data.source)))
    .map((f) => ({ f, host: alertHost(f) })).filter((x): x is { f: Finding; host: string } => !!x.host && !isAddress(x.host));
  const named = findings.filter((f) => f.kind !== 'alert' && f.status === 'open' && (!f.data.source || onNames.has(str(f.data.source))))
    .map((f) => ({ f, host: findingHost(f) })).filter((x): x is { f: Finding; host: string } => !!x.host);

  const key = hostIndex([...machines.map((m) => m.node), ...hostPts.map((x) => x.p.name), ...alerts.map((x) => x.host), ...named.map((x) => x.host), ...nodePts.map((x) => x.p.name)]);
  const by = new Map<string, FleetServer & { names: Set<string> }>();
  const at = (name: string) => {
    const k = key(name);
    let s = by.get(k);
    if (!s) { s = { name, aliases: [], status: 'ok', why: [], alerts: [], findings: [], alertSources: [], nodes: [], sources: [], names: new Set() }; by.set(k, s); }
    s.names.add(name);
    return s;
  };
  for (const m of machines) { const s = at(m.node); s.machine = m; s.name = m.node; }
  for (const { p, source } of hostPts) {
    const s = at(p.name);
    const group = groupOfPoint(p, source);
    s.alertSources.push({ source, ...(group ? { group } : {}), state: p.state });
  }
  for (const { f, host } of alerts) {
    const labels = (f.data.labels && typeof f.data.labels === 'object' ? f.data.labels : {}) as Record<string, string>;
    const ann = (f.data.annotations && typeof f.data.annotations === 'object' ? f.data.annotations : {}) as Record<string, string>;
    const summary = ann.summary || ann.message;
    const group = labels.monitor || labels.cluster;
    at(host).alerts.push({ source: str(f.data.source), alert: str(f.data.alert), severity: str(f.data.severity), labels, finding: f.id,
      ...(summary ? { summary } : {}), ...(str(f.data.since) ? { since: str(f.data.since) } : {}), ...(group ? { group } : {}), ...(str(f.data.runbook) ? { runbook: str(f.data.runbook) } : {}) });
  }
  for (const { f, host } of named) at(host).findings.push({ id: f.id, key: f.key, title: f.title, kind: f.kind, status: f.status, ...(str(f.data.source) ? { source: str(f.data.source) } : {}) });
  // a node only joins a host something else told us of: the nodes of a cluster are on its own page
  for (const { p, source } of nodePts) { const s = by.get(key(p.name)); if (s) { s.names.add(p.name); s.nodes.push({ cluster: p.clusterLabel, source, state: p.state }); } }

  const out: FleetServer[] = [];
  for (const s of by.values()) {
    if (!s.machine) s.name = [...s.names].sort((a, b) => b.length - a.length || a.localeCompare(b))[0]!;
    s.aliases = [...s.names].filter((n) => n !== s.name).sort();
    const m = s.machine;
    const crit = s.alerts.filter((a) => /^(critical|crit|page|error|high|p1|emergency|alert)$/i.test(a.severity));
    const why: string[] = [];
    if (crit.length) why.push(`${crit.length} critical alert${crit.length > 1 ? 's' : ''}`);
    if (m?.disabled) why.push('SKT switched off');
    if (s.nodes.some((n) => n.state === 'error')) why.push('node reports a fault');
    const fault = why.length > 0;
    const rest = s.alerts.length - crit.length;
    if (rest) why.push(`${rest} alert${rest > 1 ? 's' : ''} firing`);
    if (m?.symptoms.length) why.push(`now: ${m.symptoms.map((x) => `${x.detector}${x.device ? ` on ${x.device}` : ''}`).join(', ')}`);
    // good news (SKT kept a better value) needs nobody; a silent agent is said below already
    const open = s.findings.filter((f) => !/:(kept|silent)$/.test(f.key));
    if (open.length) why.push(`${open.length} finding${open.length > 1 ? 's' : ''}`);
    if (m?.stale) why.push('no report from skt-agent');
    s.status = fault ? 'fault' : rest || m?.symptoms.length || open.length ? 'attention' : m?.stale ? 'silent' : 'ok';
    s.why = why;
    s.sources = [...new Set([...(m ? [m.source] : []), ...s.alertSources.map((x) => x.source), ...s.alerts.map((a) => a.source), ...s.nodes.map((n) => n.source), ...s.findings.map((f) => f.source ?? '')].filter(Boolean))].sort();
    const { names: _n, ...server } = s;
    out.push(server);
  }
  return out.sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- addresses
export interface FleetAddress {
  /** The address as the check names it (https://site/path). */
  address: string;
  alerts: FleetServer['alerts'];
}

/** The probed sites and addresses alerts fire about: they are not servers, so they get a list of their own. */
export function fleetAddresses(sources: FleetSourceIn[], findings: Finding[]): FleetAddress[] {
  const onNames = new Set(sources.filter((s) => s.enabled).map((s) => s.name));
  const by = new Map<string, FleetAddress>();
  for (const f of findings) {
    if (f.kind !== 'alert' || !LIVE.includes(f.status) || f.data.state !== 'firing' || !onNames.has(str(f.data.source))) continue;
    const host = alertHost(f);
    if (!host || !isAddress(host)) continue;
    const labels = (f.data.labels && typeof f.data.labels === 'object' ? f.data.labels : {}) as Record<string, string>;
    const ann = (f.data.annotations && typeof f.data.annotations === 'object' ? f.data.annotations : {}) as Record<string, string>;
    const summary = ann.summary || ann.message || ann.description;
    let a = by.get(host);
    if (!a) by.set(host, (a = { address: host, alerts: [] }));
    a.alerts.push({ source: str(f.data.source), alert: str(f.data.alert), severity: str(f.data.severity), labels, finding: f.id,
      ...(summary ? { summary } : {}), ...(str(f.data.since) ? { since: str(f.data.since) } : {}), ...(str(f.data.runbook) ? { runbook: str(f.data.runbook) } : {}) });
  }
  return [...by.values()].sort((x, y) => x.address.localeCompare(y.address));
}

// ---------------------------------------------------------------- clusters
const OWN_TITLE = 'This cluster (where devops-operator runs)';

/** One entry per Kubernetes cluster: the one core runs in (when an operator is read there) and the ones it cannot read yet. */
export function fleetClusters(sources: FleetSourceIn[], servers: FleetServer[] = []): FleetCluster[] {
  const by = new Map<string, FleetCluster>();
  const at = (name: string) => {
    let c = by.get(name);
    if (!c) { c = { name, title: name === 'own' ? OWN_TITLE : `Cluster ${name}`, read: false, state: 'unread', operators: [], nodes: [], scopes: [], hosts: [] }; by.set(name, c); }
    return c;
  };
  const op = (c: FleetCluster, s: FleetSourceIn, read: boolean, note?: string) => {
    const had = c.operators.find((o) => o.source === s.name);
    if (had) { had.read ||= read; if (!had.read && note && !had.note) had.note = note; return; }
    c.operators.push({ source: s.name, type: s.type, read, ...(note && !read ? { note } : {}) });
  };
  for (const s of sources.filter((x) => x.enabled && x.type !== 'alertmanager' && x.type !== 'datadog')) {
    const pts = s.state?.points ?? [];
    for (const p of pts) {
      // the own cluster, or another one read through its DOP Cluster Agent (FinOps, Ward)
      if ((p.kind === 'node' || p.kind === 'scope') && !p.cluster.startsWith('unread:') && !p.cluster.startsWith('machines:')) {
        const c = at(p.cluster);
        c.read = true;
        op(c, s, true);
        if (p.kind === 'node') c.nodes.push({ name: p.name, source: s.name, state: p.state, facts: p.facts });
        else c.scopes.push({ name: p.name, source: s.name, type: s.type, state: p.state, facts: p.facts });
      } else if (p.kind === 'cluster' && p.cluster.startsWith('unread:')) {
        const name = p.cluster.slice('unread:'.length);
        op(at(name), s, false, p.facts.find(([k]) => k === 'Why it is grey')?.[1]);
      }
    }
    // read in its own cluster, but with no node or scope yet; or not read yet at all
    if (s.inCluster && !pts.some((p) => p.cluster === 'own' || p.cluster === 'unread:own')) op(at('own'), s, !!s.state?.ok, s.state?.note ?? 'not read yet');
    for (const name of s.clusters ?? []) if (!by.get(name)?.operators.some((o) => o.source === s.name)) op(at(name), s, false, 'not read yet');
  }
  const key = hostIndex([...servers.map((x) => x.name), ...[...by.values()].flatMap((c) => c.nodes.map((n) => n.name))]);
  const serverOf = new Map(servers.map((x) => [key(x.name), x.name]));
  for (const c of by.values()) {
    for (const n of c.nodes) { const sv = serverOf.get(key(n.name)); if (sv) n.server = sv; }
    c.hosts = servers.filter((x) => x.alerts.some((a) => a.group === c.name) || x.alertSources.some((a) => a.group === c.name)).map((x) => x.name).sort();
    const all = [...c.nodes.map((n) => n.state), ...c.scopes.map((x) => x.state)];
    c.state = !c.read ? 'unread' : all.includes('error') ? 'fault' : all.some((x) => x === 'symptom' || x === 'silent') ? 'attention' : 'ok';
    if (!c.read) c.why = c.operators.find((o) => o.note)?.note ?? 'not read';
    c.nodes.sort((a, b) => a.name.localeCompare(b.name));
  }
  return [...by.values()].sort((a, b) => (a.name === 'own' ? -1 : b.name === 'own' ? 1 : a.name.localeCompare(b.name)));
}
