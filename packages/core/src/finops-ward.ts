/**
 * FinOps Operator and Ward (Security) Operator as sources (SPEC §5.11.2): what their objects say, read by code only.
 *
 * - FinOps: a CostReport (cluster-scoped, `status`) is the cluster's cost in its own currency: monthly-equivalent rate,
 *   idle share, per namespace and per group, how many nodes have a price. Findings: nodes without a price, a large idle
 *   share, savings candidates. The Spend page, the Canvas's Cost layer and Fleet use the figures as they are: never
 *   converted, never mixed with model spend.
 * - Ward: one SecurityReport `cluster` (`report`: score 0-100, counts) and one SecurityFinding per weakness (`report`:
 *   check, severity, subject, rank, remediation). Findings of severity medium and up become dop findings, each with a
 *   signature: a finding is "new or changed" (Inbox) when its signature changes, not when its rank moves.
 *
 * Pure functions over listed objects: no call of their own, no write.
 */
import type { Finding, FindingInput } from '@devops-operator/state';

type Rec = Record<string, unknown>;
interface Obj { metadata?: { name?: string; namespace?: string }; spec?: Rec; status?: Rec; report?: Rec }
export type FwLists = Record<string, Obj[]>;
export type Found = Omit<FindingInput, 'workspace' | 'kind' | 'key'> & { key: string };

const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' ? String(v) : '');
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
const arr = <T = Rec>(v: unknown): T[] => (Array.isArray(v) ? v as T[] : []);
const obj = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
/** An amount as FinOps writes it ("12.34"): a number, or null when it is not one. */
const amt = (v: unknown): number | null => { const s = str(v, 40).trim(); if (!/^-?\d+(\.\d+)?$/.test(s)) return null; const n = Number(s); return Number.isFinite(n) ? n : null; };
const round2 = (n: number) => Math.round(n * 100) / 100;
const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
/** "in cluster X" for a cluster read through its agent; nothing for the cluster dop runs in. */
const inCl = (cluster?: string) => (cluster ? ` in cluster ${cluster}` : '');
const keyOf = (cluster: string | undefined, k: string) => (cluster ? `${cluster}/${k}` : k);

// ---------------------------------------------------------------- FinOps
export interface CostLine { name: string; dimension?: string; monthly: number; period: number }
export interface ClusterCost {
  report: string;
  currency: string;
  /** 1 USD in the currency, and where that rate comes from (ecb/<date>, pricebook/<name>, usd, none, fallback-usd). */
  fxRate: string | null; fxSource: string | null;
  usageSource: string | null; lastSample: number | null; samples: number;
  /** Monthly-equivalent rate (hourly x 730) and the amount accumulated in the current period, both in `currency`. */
  monthly: { total: number; compute: number; storage: number; loadBalancer: number; idle: number };
  period: { total: number; idle: number };
  coverage: { nodes: number; priced: number; unpriced: number };
  /** true when at least one node has a price: only then is a figure a real cost (all 0 otherwise). */
  priced: boolean;
  namespaces: CostLine[];
  groups: CostLine[];
  nodes: { name: string; provider: string; instanceType: string; source: string; monthly: number; allocatedPercent: number; bareMetal: boolean }[];
  savings: { kind: string; target: string; monthly: number; risk: string; reason: string }[];
  movers: { dimension: string; name: string; previous: number; current: number; change: string }[];
  ready: { ok: boolean; message: string } | null;
  /**
   * Each workload's cost and its requests next to its usage, when the CostReport lists them (`status.workloads`, an
   * optional list: FinOps v0.1 does not write it, so this is empty there and the page says so). CPU in cores, memory in
   * GiB; null where the report has no figure.
   */
  workloads: CostWorkload[];
}
export interface CostWorkload {
  namespace: string; kind: string; name: string; node: string; pods: number; monthly: number;
  cpu: { request: number | null; usage: number | null }; memory: { request: number | null; usage: number | null };
}
/** At most this many of each list a report holds (500 servers, thousands of workloads: one cluster's page stays < 1 MB). */
export const COST_MAX = { namespaces: 1000, groups: 300, nodes: 1000, workloads: 5000 };

function line(x: Rec): CostLine {
  return { name: str(x.name, 120), ...(str(x.dimension) ? { dimension: str(x.dimension, 63) } : {}), monthly: amt(x.monthly) ?? 0, period: amt(x.period) ?? 0 };
}

/** Each CostReport as the figures it holds; a report without a sample yet is left out. */
export function costsOf(l: FwLists): ClusterCost[] {
  const out: ClusterCost[] = [];
  for (const r of l.costreports ?? []) {
    const s = obj(r.status);
    if (!s.currency && !s.rate) continue;
    const rate = obj(s.rate), period = obj(s.period), cov = obj(s.coverage);
    const ready = arr<Rec>(s.conditions).find((c) => c.type === 'Ready');
    const priced = int(cov.pricedBundled) + int(cov.pricedPriceBook);
    const last = Date.parse(str(s.lastSample));
    out.push({
      report: r.metadata?.name ?? '?', currency: str(s.currency, 3) || 'USD', fxRate: str(s.fxRate, 20) || null, fxSource: str(s.fxSource, 60) || null,
      usageSource: str(s.usageSource, 40) || null, lastSample: Number.isFinite(last) ? last : null, samples: int(s.samples),
      monthly: { total: amt(rate.total) ?? 0, compute: amt(rate.compute) ?? 0, storage: amt(rate.storage) ?? 0, loadBalancer: amt(rate.loadBalancer) ?? 0, idle: amt(rate.idle) ?? 0 },
      period: { total: amt(period.total) ?? 0, idle: amt(period.idle) ?? 0 },
      coverage: { nodes: int(cov.nodes), priced, unpriced: int(cov.unpriced) }, priced: priced > 0,
      namespaces: arr<Rec>(s.namespaces).slice(0, COST_MAX.namespaces).map(line), groups: arr<Rec>(s.groups).slice(0, COST_MAX.groups).map(line),
      nodes: arr<Rec>(s.nodes).slice(0, COST_MAX.nodes).map((n) => ({ name: str(n.name, 120), provider: str(n.provider, 40), instanceType: str(n.instanceType, 60), source: str(n.source, 120), monthly: amt(n.monthly) ?? 0, allocatedPercent: int(n.allocatedPercent), bareMetal: n.bareMetal === true })),
      savings: arr<Rec>(s.savings).slice(0, 50).map((x) => ({ kind: str(x.kind, 40), target: str(x.target, 200), monthly: amt(x.monthly) ?? 0, risk: str(x.risk, 10), reason: str(x.reason, 300) })),
      movers: arr<Rec>(s.topMovers).slice(0, 20).map((x) => ({ dimension: str(x.dimension, 63), name: str(x.name, 120), previous: amt(x.previousMonthly) ?? 0, current: amt(x.currentMonthly) ?? 0, change: str(x.change, 20) })),
      ready: ready ? { ok: ready.status === 'True', message: str(ready.message, 300) } : null,
      workloads: arr<Rec>(s.workloads).slice(0, COST_MAX.workloads).map((w) => {
        const cpu = obj(w.cpu), mem = obj(w.memory);
        return { namespace: str(w.namespace, 63), kind: str(w.kind, 40), name: str(w.name, 253), node: str(w.node, 120), pods: int(w.pods), monthly: amt(w.monthly) ?? 0,
          cpu: { request: amt(cpu.request), usage: amt(cpu.usage) }, memory: { request: amt(mem.request), usage: amt(mem.usage) } };
      }).filter((w) => w.name),
    });
  }
  return out;
}

/** The one report a cluster is shown by: the one with the most priced nodes, then the newest sample. */
export function mainCost(l: FwLists): ClusterCost | undefined {
  return costsOf(l).sort((a, b) => b.coverage.priced - a.coverage.priced || (b.lastSample ?? 0) - (a.lastSample ?? 0))[0];
}

const money = (n: number, c: string) => `${round2(n).toFixed(2)} ${c}`;

/**
 * What is worth a person's look in the cost of one cluster: FinOps' own savings candidates, one finding each, and what
 * dop derives from the report's figures by code ($0, no model): unpriced nodes and the idle share. `derived: 'dop'`
 * marks the latter ("suggested by dop from FinOps data"); `by: 'finops'` the operator's own candidates.
 */
export function finopsFindings(l: FwLists, cluster?: string): Found[] {
  const out: Found[] = [];
  for (const c of costsOf(l)) {
    const k = (x: string) => keyOf(cluster, `${c.report}:${x}`);
    const base = { report: c.report, currency: c.currency, ...(cluster ? { cluster } : {}) };
    if (c.coverage.unpriced) {
      out.push({ key: k('unpriced'), figure: c.coverage.unpriced, hours: null, title: `${many(c.coverage.unpriced, 'node')} of ${c.coverage.nodes}${inCl(cluster)} ${c.coverage.unpriced === 1 ? 'has' : 'have'} no price: its cost is not known`,
        data: { ...base, severity: 'medium', derived: 'dop', unpriced: c.coverage.unpriced, nodes: c.nodes.filter((n) => n.source === 'unpriced').map((n) => n.name).slice(0, 20) },
        proposal: 'Add a PriceBook with the monthly price of these machines (bare metal, a VM share, a rented server). Until then every amount of this cluster is 0.' });
    }
    const idleShare = c.monthly.total > 0 ? c.monthly.idle / c.monthly.total : 0;
    if (c.priced && idleShare >= 0.1) {
      const pct = Math.round(idleShare * 100);
      const top = c.namespaces.filter((n) => n.name !== '(idle)').sort((a, b) => b.monthly - a.monthly)[0];
      out.push({ key: k('idle'), figure: pct, hours: null, title: `${money(c.monthly.idle, c.currency)} of ${money(c.monthly.total, c.currency)} a month${inCl(cluster)} is idle capacity (${pct}%)`,
        data: { ...base, severity: pct >= 50 ? 'high' : pct >= 30 ? 'medium' : 'low', derived: 'dop', idle: c.monthly.idle, total: c.monthly.total, share: pct, ...(top ? { topNamespace: top.name, topMonthly: top.monthly } : {}) },
        proposal: pct >= 50
          ? 'More than half of what these nodes cost is not requested by any workload: run more work here (it is the cheapest place for it), or fewer or smaller nodes.'
          : 'Part of what these nodes cost is not requested by any workload: place new work here before adding nodes elsewhere, or shrink the nodes at the next change.' });
    }
    for (const x of c.savings.filter((v) => v.monthly > 0)) {
      const rs = x.kind === 'right-size';
      out.push({ key: k(`saving:${x.kind}:${x.target}`), figure: round2(x.monthly), hours: null,
        title: `${rs ? 'Right-size' : cap(x.kind)} ${x.target}${inCl(cluster)}: ${money(x.monthly, c.currency)} a month`,
        data: { ...base, severity: x.risk === 'low' ? 'low' : 'medium', by: 'finops', saving: x.kind, target: x.target, monthly: x.monthly, risk: x.risk, reason: x.reason },
        proposal: rs
          ? `FinOps found its requests above its usage plus 30% headroom (${x.reason || 'requests over usage'}). Lower its CPU and memory requests toward that, in the manifest where it is kept; keep the limits above the new requests.`
          : `${x.reason || 'A savings candidate of FinOps Operator'} (${x.risk} risk). Change it where its manifests are kept; FinOps changes nothing itself.` });
    }
  }
  return out;
}
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1).replace(/-/g, ' ');

/**
 * The cheapest place for new work among the clusters of one FinOps source (dop's own reading of the figures, $0): the
 * priced cluster with the lowest cost a node and idle capacity left. Undefined with fewer than two priced clusters in
 * one currency. `cluster: '(all)'` keeps it out of any one cluster's read.
 */
export function finopsPlacement(read: { cluster: string; cost: ClusterCost }[]): Found | undefined {
  const priced = read.filter((x) => x.cost.priced && x.cost.coverage.nodes > 0 && x.cost.monthly.total > 0);
  const cur = priced[0]?.cost.currency;
  const same = priced.filter((x) => x.cost.currency === cur);
  if (same.length < 2) return undefined;
  const rows = same.map((x) => ({ cluster: x.cluster, perNode: round2(x.cost.monthly.total / x.cost.coverage.nodes), idle: round2(x.cost.monthly.idle), share: Math.round((x.cost.monthly.idle / x.cost.monthly.total) * 100) }))
    .sort((a, b) => a.perNode - b.perNode || b.idle - a.idle);
  const best = rows[0]!;
  return { key: 'placement', figure: best.perNode, hours: null,
    title: `Cheapest place for new work: cluster ${best.cluster} (${money(best.perNode, cur!)} a node a month, ${money(best.idle, cur!)} idle)`,
    data: { severity: 'low', derived: 'dop', cluster: '(all)', currency: cur, clusters: rows },
    proposal: `Of ${same.length} priced clusters, ${best.cluster} costs least a node${best.idle > 0 ? ` and has ${best.share}% of its cost idle` : ''}: place the next pool or workload there before adding nodes. ${rows.slice(1).map((r) => `${r.cluster}: ${money(r.perNode, cur!)} a node, ${r.share}% idle`).join('; ')}.` };
}

// ---------------------------------------------------------------- Ward
export const WARD_LEVELS = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type WardLevel = (typeof WARD_LEVELS)[number];
const level = (v: unknown): WardLevel => (WARD_LEVELS as readonly string[]).includes(str(v)) ? str(v) as WardLevel : 'info';
/** dop has three severities: critical and high are high. */
const dopSeverity = (l: WardLevel) => (l === 'critical' || l === 'high' ? 'high' : l === 'medium' ? 'medium' : 'low');
/** Ward findings at or above this become dop findings; the rest are counted only. */
const TO_FINDING: WardLevel[] = ['critical', 'high', 'medium'];

export interface WardFindingRow {
  name: string; rank: number; priority: number; level: WardLevel; checkID: string; title: string; category: string;
  subject: string; message: string; remediation: string; exposure: string; system: boolean; suppressed: boolean;
  evidence: { path: string; value: string }[]; controls: string[]; firstSeen: number | null;
  /** The subject in parts, for grouping by node, namespace and workload (`subject` is the same as one line). */
  where: { kind: string; namespace: string; name: string };
}
export interface ClusterSecurity {
  score: number | null;
  counts: Record<WardLevel | 'suppressed' | 'total', number>;
  checks: number; generatedAt: number | null; error: string | null;
  byCategory: Record<string, number>;
  findings: WardFindingRow[];
}

const subjectOf = (s: Rec) => `${str(s.kind, 63) || '?'} ${str(s.namespace, 63) ? `${str(s.namespace, 63)}/` : ''}${str(s.name, 253) || '?'}`;

export function wardRows(l: FwLists): WardFindingRow[] {
  return (l.securityfindings ?? []).map((o) => {
    const r = obj(o.report);
    const reach = obj(r.reachability);
    const first = Date.parse(str(r.firstSeen));
    return {
      name: o.metadata?.name ?? '?', rank: int(r.rank), priority: int(r.priority), level: level(r.severity), checkID: str(r.checkID, 20), title: str(r.title, 200), category: str(r.category, 20),
      subject: subjectOf(obj(r.subject)), message: str(r.message, 500), remediation: str(r.remediation, 600), exposure: str(obj(reach.exposure).level, 20),
      system: r.system === true, suppressed: r.suppressed === true,
      evidence: arr<Rec>(r.evidence).slice(0, 5).map((e) => ({ path: str(e.path, 200), value: str(e.value, 200) })), controls: arr<string>(r.controls).filter((x) => typeof x === 'string').slice(0, 10),
      firstSeen: Number.isFinite(first) ? first : null,
      where: { kind: str(obj(r.subject).kind, 63), namespace: str(obj(r.subject).namespace, 63), name: str(obj(r.subject).name, 253) },
    };
  }).sort((a, b) => (a.rank || 1e9) - (b.rank || 1e9) || b.priority - a.priority || a.name.localeCompare(b.name));
}

/** The SecurityReport `cluster` (or the first one) with its findings. undefined: Ward has written no report yet. */
export function securityOf(l: FwLists): ClusterSecurity | undefined {
  const reps = l.securityreports ?? [];
  const rep = reps.find((r) => r.metadata?.name === 'cluster') ?? reps[0];
  if (!rep) return undefined;
  const r = obj(rep.report);
  const c = obj(r.counts);
  const at = Date.parse(str(r.generatedAt));
  const score = typeof r.score === 'number' && Number.isFinite(r.score) ? Math.max(0, Math.min(100, Math.round(r.score))) : null;
  return {
    score,
    counts: { critical: int(c.critical), high: int(c.high), medium: int(c.medium), low: int(c.low), info: int(c.info), suppressed: int(c.suppressed), total: int(c.total) },
    checks: int(r.checks), generatedAt: Number.isFinite(at) ? at : null, error: str(r.error, 300) || null,
    byCategory: Object.fromEntries(Object.entries(obj(r.byCategory)).filter(([, v]) => typeof v === 'number').map(([k, v]) => [k.slice(0, 20), int(v)])),
    findings: wardRows(l),
  };
}

/** What makes a Ward finding "changed" for the Inbox: its severity, its message and its exposure (not its rank). */
export const wardSig = (x: Pick<WardFindingRow, 'level' | 'message' | 'exposure' | 'checkID'>) => `${x.checkID}|${x.level}|${x.exposure}|${x.message}`;

/** Ward findings of severity medium and up, one dop finding each; suppressed ones stay out. */
export function wardFindings(l: FwLists, cluster?: string): Found[] {
  const out: Found[] = [];
  for (const x of wardRows(l)) {
    if (x.suppressed || !TO_FINDING.includes(x.level)) continue;
    out.push({ key: keyOf(cluster, `sec:${x.name}`), figure: x.priority, hours: null,
      title: `${x.level === 'critical' ? 'Critical' : x.level === 'high' ? 'High' : 'Medium'}: ${x.title} · ${x.subject}${inCl(cluster)}`,
      data: { severity: dopSeverity(x.level), level: x.level, rank: x.rank, priority: x.priority, checkID: x.checkID, category: x.category, subject: x.subject, message: x.message,
        exposure: x.exposure, evidence: x.evidence, controls: x.controls, ward: x.name, sig: wardSig(x), ...(cluster ? { cluster } : {}) },
      proposal: x.remediation || 'Fix the manifest where it is kept, through a pull request.' });
  }
  return out;
}

/**
 * A Ward finding keeps when it last changed and when a person marked it seen: `changedAt` moves only when its signature
 * does (or it is new); `seenAt` and the task opened for it are carried over from the finding there is.
 */
export function stampChange(data: Rec, old: Finding | undefined, now: number): Rec {
  const sig = data.sig;
  if (typeof sig !== 'string') return data;
  const same = !!old && old.status !== 'resolved' && old.data.sig === sig && typeof old.data.changedAt === 'number';
  return { ...data, changedAt: same ? old!.data.changedAt : now, ...(typeof old?.data.seenAt === 'number' ? { seenAt: old.data.seenAt } : {}), ...(typeof old?.data.task === 'string' ? { task: old.data.task } : {}) };
}

/** A Ward finding new or changed since a person last marked it seen. */
export const unseen = (f: Pick<Finding, 'data'>) => typeof f.data.changedAt === 'number' && !(typeof f.data.seenAt === 'number' && f.data.seenAt >= (f.data.changedAt as number));

/** One line of a knowledge fact about a cluster's security (no secret, only counts). */
export function securityFact(cluster: string, s: ClusterSecurity, at: number): string {
  const c = s.counts;
  return `Security score of cluster ${cluster} is ${s.score ?? '?'}/100 (Ward Operator, ${new Date(s.generatedAt ?? at).toISOString().slice(0, 10)}): ${c.critical} critical, ${c.high} high, ${c.medium} medium, ${c.low} low findings over ${s.checks} checks.`;
}

/** Why a FinOps or Ward source says nothing useful yet. */
export function fwSetup(type: 'finops' | 'ward', l: FwLists): string | undefined {
  if (type === 'finops') {
    const all = l.costreports ?? [];
    if (!all.length) return 'installed, but it has no CostReport yet';
    const c = costsOf(l);
    if (!c.length) return `${all[0]!.metadata?.name ?? '?'} has no sample yet: the operator has not looked`;
    const m = c[0]!;
    if (m.ready && !m.ready.ok) return `${m.report} is not ready: ${m.ready.message}`;
    if (!c.some((x) => x.priced)) return 'no node has a price yet: every amount is 0 until a PriceBook prices them';
    return undefined;
  }
  const s = securityOf(l);
  if (!s) return 'installed, but Ward has written no SecurityReport yet';
  if (s.error) return `the last scan failed: ${s.error}`;
  return undefined;
}

// ---------------------------------------------------------------- views for the Spend page, the Canvas and Fleet
export interface InfraCluster { source: string; cluster: string; own: boolean; at: number; currency: string; priced: boolean; monthly: number; idle: number; period: number; coverage: ClusterCost['coverage']; namespaces: CostLine[]; fxSource: string | null; usageSource: string | null; lastSample: number | null }
export interface InfraService { service: string; cluster: string; currency: string; monthly: number; namespaces: string[] }
export interface InfraCost {
  /** What the figures are: the cloud and infrastructure cost FinOps Operator reports, never model spend. */
  kind: 'infra';
  /** true when some cluster has a priced node: only then is there a real cost to show. */
  present: boolean;
  currencies: string[];
  clusters: InfraCluster[];
  services: InfraService[];
}

/**
 * The infrastructure cost of each cluster FinOps reports, and of each dop Service by the namespaces it names in that
 * cluster (Service.cluster and Service.namespaces). Amounts stay in their report's currency: nothing is converted.
 */
export function infraCost(read: { source: string; cluster: string; own: boolean; at: number; lists: FwLists }[], services: { name: string; cluster?: string; namespaces?: string[] }[], own: string): InfraCost {
  const clusters: InfraCluster[] = [];
  for (const r of read) {
    const c = mainCost(r.lists);
    if (!c) continue;
    clusters.push({ source: r.source, cluster: r.cluster, own: r.own, at: r.at, currency: c.currency, priced: c.priced, monthly: c.monthly.total, idle: c.monthly.idle, period: c.period.total,
      coverage: c.coverage, namespaces: c.namespaces, fxSource: c.fxSource, usageSource: c.usageSource, lastSample: c.lastSample });
  }
  const out: InfraService[] = [];
  for (const s of services) {
    if (!s.namespaces?.length) continue;
    // a Service without a cluster is matched in the own one; one that names a cluster only there (by its name, or "own")
    const c = clusters.find((x) => (s.cluster ? x.cluster === s.cluster || (x.own && (s.cluster === own || s.cluster === 'own')) : x.own));
    if (!c) continue;
    const hit = c.namespaces.filter((n) => s.namespaces!.includes(n.name));
    if (!hit.length) continue;
    out.push({ service: s.name, cluster: c.cluster, currency: c.currency, monthly: round2(hit.reduce((a, n) => a + n.monthly, 0)), namespaces: hit.map((n) => n.name) });
  }
  return { kind: 'infra', present: clusters.some((c) => c.priced), currencies: [...new Set(clusters.map((c) => c.currency))].sort(), clusters, services: out.sort((a, b) => b.monthly - a.monthly || a.service.localeCompare(b.service)) };
}
