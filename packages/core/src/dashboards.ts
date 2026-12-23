/**
 * The dashboards of our other operators inside devops-operator (SPEC §5.11.2): the panels of each operator's own
 * dashboard, filled only with what its objects (and, for SKT on plain machines, the reports of its machines) say.
 * Pure functions over what the SourceReader last listed: no call of their own, no write, no made-up number. A panel
 * the objects have nothing for is sent as `null` or an empty list, and the page says so.
 */
import type { Finding } from '@devops-operator/state';
import { hostOf, safeLink, severityOf, type Severity } from './alertmanager.js';
import type { Machine, OperatorType } from './operators.js';
import { mainCost, securityOf, type ClusterCost, type ClusterSecurity } from './finops-ward.js';

type Rec = Record<string, unknown>;
interface Obj { metadata?: { name?: string; namespace?: string; creationTimestamp?: string; annotations?: Record<string, string> }; spec?: Rec; status?: Rec }
export type Lists = Record<string, Obj[]>;

const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' ? String(v) : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const has = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const arr = <T = Rec>(v: unknown): T[] => (Array.isArray(v) ? v as T[] : []);
const obj = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
const time = (v: unknown) => { const t = Date.parse(str(v)); return Number.isFinite(t) ? t : null; };
const nameOf = (o: Obj) => o.metadata?.name ?? '?';
const full = (o: Obj) => `${o.metadata?.namespace ? `${o.metadata.namespace}/` : ''}${nameOf(o)}`;
const cond = (o: Obj, type: string) => arr<{ type?: string; status?: string; reason?: string; message?: string }>(o.status?.conditions).find((c) => c.type === type);
const MAX_ROWS = 500;

// ---------------------------------------------------------------- SKT
/** The detectors SKT knows, as its own dashboard groups them: the release that brought them and the resource they cost. */
export const SKT_DETECTORS: { id: string; short: string; name: string; release: 1 | 2 | 3; area: string }[] = [
  { id: 'listen-queue', short: 'LQ', name: 'Listen queue', release: 1, area: 'net' },
  { id: 'conntrack', short: 'CT', name: 'Conntrack', release: 1, area: 'net' },
  { id: 'softnet', short: 'SN', name: 'Softnet backlog', release: 1, area: 'cpu' },
  { id: 'ephemeral-ports', short: 'EP', name: 'Ephemeral ports', release: 1, area: 'net' },
  { id: 'socket-memory', short: 'SM', name: 'Socket memory', release: 1, area: 'vm' },
  { id: 'retransmits', short: 'RT', name: 'Retransmits', release: 1, area: 'net' },
  { id: 'writeback', short: 'WB', name: 'Writeback stalls', release: 2, area: 'io' },
  { id: 'atomic-alloc', short: 'AA', name: 'Atomic allocation', release: 2, area: 'vm' },
  { id: 'inotify', short: 'IN', name: 'inotify watches', release: 2, area: 'fs' },
  { id: 'map-count', short: 'MC', name: 'Memory maps', release: 2, area: 'vm' },
  { id: 'pids-files', short: 'PF', name: 'PIDs and files', release: 2, area: 'fs' },
  { id: 'thp', short: 'TH', name: 'THP compaction', release: 2, area: 'vm' },
  { id: 'numa', short: 'NU', name: 'NUMA balancing', release: 2, area: 'vm' },
  { id: 'nic-rings', short: 'NR', name: 'NIC ring drops', release: 3, area: 'nic' },
  { id: 'irq-balance', short: 'IQ', name: 'IRQ balance', release: 3, area: 'cpu' },
  { id: 'coalescing', short: 'CO', name: 'Interrupt coalescing', release: 3, area: 'cpu' },
  { id: 'block-queue', short: 'BQ', name: 'Block queue', release: 3, area: 'io' },
  { id: 'busy-poll', short: 'BP', name: 'Busy poll', release: 3, area: 'net' },
];
export const SKT_AREAS: { id: string; name: string }[] = [
  { id: 'cpu', name: 'CPU' }, { id: 'vm', name: 'Memory' }, { id: 'io', name: 'Disk I/O' }, { id: 'net', name: 'Network' }, { id: 'fs', name: 'Files' }, { id: 'nic', name: 'NIC & IRQ' },
];

/** The resource a parameter key tunes, for the gauges: by the detector that names it, else by its prefix. */
export function keyArea(key: string): string {
  if (/^net\.core\.(netdev_|busy)|^net\.core\.rps|smp_affinity|ethtool|rps_/.test(key)) return /busy/.test(key) ? 'net' : key.startsWith('net.core.netdev') ? 'cpu' : 'nic';
  if (/^net\.ipv4\.tcp_(mem|rmem|wmem)|^net\.core\.[rw]mem/.test(key)) return 'vm';
  if (key.startsWith('net.')) return 'net';
  if (/queue\/|^block\/|^vm\.dirty/.test(key)) return 'io';
  if (key.startsWith('vm.') || key.includes('hugepage')) return 'vm';
  if (key.startsWith('fs.') || key === 'kernel.pid_max') return 'fs';
  return 'cpu';
}
const detectorArea = (d: string) => SKT_DETECTORS.find((x) => x.id === d)?.area ?? 'cpu';

/** "-17.5%" → -17.5; "[-21.0%, -13.9%]" → [-21, -13.9]. */
const pct = (v: unknown): number | null => { const m = /^\s*([+-]?\d+(?:\.\d+)?)/.exec(str(v)); return m ? Number(m[1]) : null; };
const ci = (v: unknown): [number, number] | null => { const m = /\[\s*([+-]?\d+(?:\.\d+)?)%?\s*,\s*([+-]?\d+(?:\.\d+)?)%?\s*\]/.exec(str(v)); return m ? [Number(m[1]), Number(m[2])] : null; };

export interface SktParam { key: string; target: string; value: string; original: string | null; experiment?: string; phase?: string; gain: number | null; since: number | null; disk?: string }
export interface SktNode {
  name: string; kind: 'node' | 'machine'; policy: string; kernel: string; agent: string; btf: boolean | null; cni: string;
  symptoms: string[]; applied: SktParam[]; recommendations: { key: string; from: string; to: string; reason: string }[];
  conflicts: string[]; rejected: string[]; lastSample: number | null; stale: boolean; disabled: boolean; mode: string; improvement: number | null; fault: string;
}
export interface SktExperiment {
  name: string; policy: string; detector: string; hypothesis: string; changes: { key: string; from: string; to: string }[]; phase: string; verdict: string; reason: string;
  slo: { metric: string; control: string; canary: string; delta: number | null; ci: [number, number] | null; samples: number }[];
  symptom: { metric: string; before: string; after: string } | null; canaryNodes: string[]; controlNodes: string[];
  windowStart: number | null; windowEnd: number | null; badWindows: number; rollback: { reason: string; seconds: string } | null;
}
export interface SktDashboard {
  type: 'skt';
  policies: { name: string; mode: string; approval: string; nodes: number | null; nodesWithoutAgent: number; symptoms: { detector: string; nodes: number }[]; activeExperiment: string; lastVerdict: string; ready: string }[];
  tiles: { nodes: number; machines: number; noBtf: number | null; withSymptoms: number; improved: number; rolledBack: number; waiting: number; canary: { name: string; delta: number | null; ci: [number, number] | null } | null };
  gains: { area: string; name: string; best: { from: string; what: string; delta: number; ci: [number, number] | null; where: string; more: number } | null; live: string | null; why: string }[];
  detectors: { id: string; short: string; name: string; release: number; area: string; nodes: string[]; pools: { policy: string; nodes: number }[] }[];
  running: SktExperiment | null;
  events: { at: number; level: 'ok' | 'warn' | 'bad' | 'info'; text: string }[];
  experiments: SktExperiment[];
  nodes: SktNode[];
  /** Improvement over time of each plain machine (its reports), for the chart. */
  history: { node: string; points: { at: number; improvement: number }[] }[];
  /** How many machines have a history; `history` holds at most HISTORY_LINES of them, the ones that gain least now. */
  historyMachines: number;
  /** Kubernetes Events of the agent and the controller: core does not read them. */
  kubeEvents: null;
}

export interface MachineHistory { node: string; events: { at: number; reason: string; message: string }[]; gauge: { at: number; improvement: number }[] }

function experimentOf(x: Obj): SktExperiment {
  const st = obj(x.status);
  const sym = obj(st.symptom);
  const rb = obj(st.rollback);
  return {
    name: nameOf(x), policy: str(x.spec?.policy), detector: str(x.spec?.detector), hypothesis: str(x.spec?.hypothesis, 600),
    changes: arr(x.spec?.parameters).map((p) => ({ key: str(p.key), from: str(p.from), to: str(p.to) })),
    phase: str(st.phase) || 'Proposed', verdict: str(st.verdict), reason: str(st.reason, 600),
    slo: arr(st.slo).map((c) => ({ metric: str(c.metric), control: str(c.control), canary: str(c.canary), delta: pct(c.delta), ci: ci(c.ci95), samples: num(c.samples) })),
    symptom: st.symptom ? { metric: str(sym.metric), before: str(sym.before), after: str(sym.after) } : null,
    canaryNodes: arr<string>(st.canaryNodes).map((n) => str(n)), controlNodes: arr<string>(st.controlNodes).map((n) => str(n)),
    windowStart: time(st.windowStart), windowEnd: time(st.windowEnd), badWindows: num(st.badWindows),
    rollback: st.rollback ? { reason: str(rb.reason), seconds: str(rb.seconds) } : null,
  };
}

/** Which policy a node belongs to: the one whose experiment named it, else the only policy there is. */
function policyOfNode(name: string, exps: SktExperiment[], policies: Obj[]): string {
  const e = exps.find((x) => x.canaryNodes.includes(name) || x.controlNodes.includes(name));
  if (e) return e.policy;
  return policies.length === 1 ? nameOf(policies[0]!) : '';
}

/** Lines of the SKT machines chart: more are no chart (and megabytes at hundreds of machines). */
export const HISTORY_LINES = 12;
export function sktDashboard(l: Lists, machines: Machine[] = [], history: MachineHistory[] = []): SktDashboard {
  const pols = l.tuningpolicies ?? [];
  const exps = (l.tuningexperiments ?? []).map(experimentOf);
  const nts = l.nodetuningstates ?? [];
  const now = Date.now();

  const nodes: SktNode[] = nts.slice(0, MAX_ROWS).map((n) => {
    const st = obj(n.status);
    const snap = arr(st.snapshot);
    const deg = cond(n, 'Degraded');
    const last = time(st.lastSample);
    return {
      name: nameOf(n), kind: 'node', policy: policyOfNode(nameOf(n), exps, pols), kernel: str(st.kernel), agent: str(st.agentVersion), btf: typeof st.btf === 'boolean' ? st.btf : null, cni: str(st.cni),
      symptoms: arr(st.symptoms).filter((s) => s.active === true).map((s) => `${str(s.detector)}${s.pod ? ` (${str(s.pod)})` : ''}`),
      applied: arr(st.applied).map((a) => {
        const o = snap.find((s) => s.key === a.key && s.target === a.target && str(s.disk) === str(a.disk));
        const e = exps.find((x) => x.name === a.experiment);
        const g = e && e.verdict === 'improved' && e.slo[0]?.delta != null ? -e.slo[0].delta : null;
        return { key: str(a.key), target: str(a.target), value: str(a.value), original: o ? str(o.original) : null, ...(a.experiment ? { experiment: str(a.experiment) } : {}), gain: g, since: time(a.since), ...(a.disk ? { disk: str(a.disk) } : {}) };
      }),
      recommendations: arr(st.recommendations).map((r) => ({ key: str(r.key), from: str(r.from), to: str(r.to), reason: str(r.reason) })),
      conflicts: arr(st.conflicts).map((c) => `${str(c.key)}: owned by ${str(c.owner)}${c.detail ? ` (${str(c.detail)})` : ''}`),
      rejected: arr(st.rejected).map((c) => `${str(c.key)}: ${str(c.reason)}`),
      lastSample: last, stale: last === null || now - last > 5 * 60_000, disabled: n.spec?.disabled === true, mode: '', improvement: null,
      fault: deg?.status === 'True' ? str(deg.message) || str(deg.reason) : '',
    };
  });
  for (const m of machines) {
    nodes.push({
      name: m.node, kind: 'machine', policy: '', kernel: m.kernel ?? '', agent: m.version ?? '', btf: null, cni: '',
      symptoms: m.symptoms.map((s) => `${s.detector}${s.device ? ` on ${s.device}` : ''}`),
      applied: m.held.map((h) => ({ key: h.key, target: 'machine', value: h.value ?? '', original: h.original ?? null, gain: h.gain ?? null, since: null, ...(h.phase ? { phase: h.phase } : {}) })),
      recommendations: m.suggested.map((s) => ({ ...s })), conflicts: [], rejected: m.rolledBack.map((r) => `${r.key}: rolled back (${r.gain > 0 ? '+' : ''}${r.gain}%)`),
      lastSample: m.at, stale: !!m.stale, disabled: m.disabled, mode: m.mode, improvement: m.improvement, fault: '',
    });
  }

  // the detectors: which nodes show each one now, and how many each pool reports
  const detIds = new Set<string>(SKT_DETECTORS.map((d) => d.id));
  const extra = new Set<string>();
  const nodeDet = (s: string) => s.replace(/ \(.*\)$| on .*$/, '');
  for (const n of nodes) for (const s of n.symptoms) if (!detIds.has(nodeDet(s))) extra.add(nodeDet(s));
  for (const p of pols) for (const s of arr(p.status?.symptoms)) if (!detIds.has(str(s.detector))) extra.add(str(s.detector));
  const detectors = [...SKT_DETECTORS, ...[...extra].sort().map((id) => ({ id, short: id.slice(0, 2).toUpperCase(), name: id, release: 0 as const, area: 'cpu' }))].map((d) => ({
    ...d,
    nodes: nodes.filter((n) => n.symptoms.some((s) => nodeDet(s) === d.id)).map((n) => n.name),
    pools: pols.flatMap((p) => arr(p.status?.symptoms).filter((s) => s.detector === d.id).map((s) => ({ policy: nameOf(p), nodes: num(s.nodes) }))),
  }));

  // the gains: measured only. Experiments that ended "improved" (canary against control), and values a machine kept
  const gains = SKT_AREAS.map((a) => {
    const done: { from: string; what: string; delta: number; ci: [number, number] | null; where: string }[] = [];
    for (const e of exps) {
      if (e.verdict !== 'improved' || detectorArea(e.detector) !== a.id) continue;
      const s = e.slo.find((x) => x.delta !== null && x.delta < 0);
      if (s) done.push({ from: e.name, what: `${s.metric}: ${s.control} → ${s.canary}`, delta: -s.delta!, ci: s.ci ? [-s.ci[1], -s.ci[0]] : null, where: `policy ${e.policy}` });
    }
    for (const m of machines) for (const h of m.held) {
      if (h.phase === 'kept' && (h.gain ?? 0) > 0 && keyArea(h.key) === a.id) done.push({ from: h.key, what: `${h.key}: ${h.original ?? '?'} → ${h.value ?? '?'}`, delta: h.gain!, ci: null, where: `machine ${m.node}` });
    }
    done.sort((x, y) => y.delta - x.delta);
    const live = exps.find((e) => (e.phase === 'Canary' || e.phase === 'Evaluating') && detectorArea(e.detector) === a.id);
    const waiting = exps.find((e) => (e.phase === 'AwaitingApproval' || e.phase === 'Proposed') && detectorArea(e.detector) === a.id);
    const hit = detectors.filter((d) => d.area === a.id && (d.nodes.length || d.pools.some((p) => p.nodes)));
    const why = done.length ? '' : waiting ? `Next: ${waiting.name} waits for ${waiting.phase === 'AwaitingApproval' ? 'approval' : 'a decision'}`
      : hit.length ? `Symptoms (${hit.map((d) => d.name).join(', ')}), no measured change yet` : 'No symptom reported: nothing to tune';
    return { area: a.id, name: a.name, best: done[0] ? { ...done[0], more: done.length - 1 } : null, live: live ? live.name : null, why };
  });

  const running = exps.find((e) => e.phase === 'Canary' || e.phase === 'Evaluating') ?? null;
  const events: SktDashboard['events'] = [];
  for (const e of exps) {
    const x = (l.tuningexperiments ?? []).find((o) => nameOf(o) === e.name)!;
    const st = obj(x.status);
    const at = (v: unknown) => time(v);
    if (at(st.appliedAt)) events.push({ at: at(st.appliedAt)!, level: 'info', text: `${e.name}: canary values held on ${e.canaryNodes.join(', ') || 'its nodes'}` });
    const rb = obj(st.rollback);
    if (at(rb.triggeredAt)) events.push({ at: at(rb.triggeredAt)!, level: 'bad', text: `${e.name}: rolled back: ${str(rb.reason)}${rb.seconds ? `, in ${str(rb.seconds)} s` : ''}` });
    if (e.windowEnd && e.verdict) events.push({ at: e.windowEnd, level: e.verdict === 'improved' ? 'ok' : e.verdict === 'regressed' ? 'bad' : 'warn', text: `${e.name}: verdict ${e.verdict}${e.slo[0]?.delta != null ? ` (${e.slo[0].metric} ${e.slo[0].delta > 0 ? '+' : ''}${e.slo[0].delta}%)` : ''}` });
  }
  for (const h of history) for (const ev of h.events) events.push({ at: ev.at, level: /roll|fail|error|disable/i.test(ev.reason) ? 'bad' : /kept|applied/i.test(ev.reason) ? 'ok' : 'info', text: `${h.node}: ${ev.reason}${ev.message ? `: ${ev.message}` : ''}` });
  events.sort((a, b) => b.at - a.at);

  const withSym = nodes.filter((n) => n.symptoms.length).length;
  return {
    type: 'skt',
    policies: pols.map((p) => ({
      name: nameOf(p), mode: str(p.spec?.mode) || 'observe', approval: str(p.spec?.approval) || 'manual', nodes: has(p.status?.nodes) ? num(p.status?.nodes) : null,
      nodesWithoutAgent: num(p.status?.nodesWithoutAgent), symptoms: arr(p.status?.symptoms).map((s) => ({ detector: str(s.detector), nodes: num(s.nodes) })),
      activeExperiment: str(p.status?.activeExperiment), lastVerdict: str(p.status?.lastVerdict), ready: (() => { const c = cond(p, 'Ready'); return c ? `${c.status === 'True' ? 'Ready' : 'Not ready'}${c.message ? `: ${str(c.message)}` : ''}` : ''; })(),
    })),
    tiles: {
      nodes: nts.length, machines: machines.length, noBtf: nts.length ? nts.filter((n) => n.status?.btf === false).length : null, withSymptoms: withSym,
      improved: exps.filter((e) => e.verdict === 'improved').length + machines.reduce((k, m) => k + m.held.filter((h) => h.phase === 'kept' && (h.gain ?? 0) > 0).length, 0),
      rolledBack: exps.filter((e) => e.phase === 'RolledBack').length + machines.reduce((k, m) => k + m.rolledBack.length, 0),
      waiting: exps.filter((e) => e.phase === 'AwaitingApproval' || e.phase === 'AwaitingRollout').length,
      canary: running ? { name: running.name, delta: running.slo[0]?.delta ?? null, ci: running.slo[0]?.ci ?? null } : null,
    },
    gains, detectors, running, events: events.slice(0, 40), experiments: exps.slice(0, MAX_ROWS), nodes,
    // 500 machines × 300 points are megabytes, and no chart shows them: the HISTORY_LINES that gain least now go out
    ...(() => {
      const all = history.filter((h) => h.gauge.length);
      const last = (h: MachineHistory) => h.gauge[h.gauge.length - 1]!.improvement;
      const pick = all.length > HISTORY_LINES ? [...all].sort((a, b) => last(a) - last(b) || a.node.localeCompare(b.node)).slice(0, HISTORY_LINES) : all;
      return { history: pick.map((h) => ({ node: h.node, points: h.gauge.slice(-300) })), historyMachines: all.length };
    })(),
    kubeEvents: null,
  };
}

// ---------------------------------------------------------------- Alert Operator
/** The finding types Alert Operator writes, in its order, with the severity it gives them. */
export const ALERT_FINDINGS: { type: string; severity: 'critical' | 'warning' | 'info' }[] = [
  { type: 'NotLoaded', severity: 'critical' }, { type: 'LoadError', severity: 'critical' }, { type: 'DeadQuery', severity: 'warning' }, { type: 'NeverFired', severity: 'info' },
  { type: 'Noisy', severity: 'warning' }, { type: 'Flapping', severity: 'warning' }, { type: 'AlwaysSilenced', severity: 'warning' }, { type: 'Unowned', severity: 'warning' },
  { type: 'NoRunbook', severity: 'info' }, { type: 'NoSeverity', severity: 'info' },
];

export interface AlertRuleRow {
  name: string; namespace: string; alert: string; scope: string; team: string; loaded: boolean; notLoadedReason: string;
  activations: number | null; perDay: number | null; lastFired: number | null; medianFiring: string; silencedFraction: number | null;
  findings: { type: string; severity: string; message: string }[]; expr: string; for: string; labels: Record<string, string>; annotations: Record<string, string>; source: string;
}
export interface AlertDashboard {
  type: 'alert';
  scopes: { name: string; prometheus: string; alertmanager: string; window: string; effectiveWindow: string; total: number | null; loaded: number | null; notLoaded: number | null; findings: number | null; lastSync: number | null; ready: { ok: boolean; reason: string; message: string } | null }[];
  tiles: { rules: number; loaded: number; notLoaded: number; critical: number; findings: number; withFindings: number; clean: number };
  findings: { type: string; severity: string; rules: number }[];
  teams: { team: string; rules: number; findings: number }[];
  noisy: { name: string; alert: string; team: string; activations: number; perDay: number | null }[];
  rules: AlertRuleRow[];
  more: number;
  /** Activations per day of each rule (the sparkline of the original), and silences: not in the objects. */
  daily: null;
  silences: null;
}

export function alertDashboard(l: Lists): AlertDashboard {
  const scopes = l.alertscopes ?? [];
  const all = l.alertrules ?? [];
  const sevOf = (t: string) => ALERT_FINDINGS.find((f) => f.type === t)?.severity ?? 'info';
  const rules: AlertRuleRow[] = all.map((r) => {
    const st = obj(r.status);
    const q = st.quality ? obj(st.quality) : null;
    const src = obj(r.spec?.source);
    return {
      name: nameOf(r), namespace: r.metadata?.namespace ?? '', alert: str(src.alert) || str(r.spec?.alert) || nameOf(r), scope: str(r.spec?.scopeRef), team: str(st.team) || '<none>',
      loaded: st.loaded === true, notLoadedReason: str(st.notLoadedReason),
      activations: q && has(q.activations) ? num(q.activations) : null, perDay: q && has(q.activationsPerDay) ? num(q.activationsPerDay) : null,
      lastFired: q ? time(q.lastFired) : null, medianFiring: q ? str(q.medianFiringDuration) : '', silencedFraction: q && has(q.silencedFraction) ? num(q.silencedFraction) : null,
      findings: arr(st.findings).map((f) => ({ type: str(f.type), severity: str(f.severity) || sevOf(str(f.type)), message: str(f.message, 600) })),
      expr: str(r.spec?.expr, 2000), for: str(r.spec?.for), labels: Object.fromEntries(Object.entries(obj(r.spec?.labels)).map(([k, v]) => [k, str(v)])),
      annotations: Object.fromEntries(Object.entries(obj(r.spec?.annotations)).map(([k, v]) => [k, str(v, 600)])),
      source: [str(src.kind), str(src.namespace), str(src.name)].filter(Boolean).join(' '),
    };
  });
  const rank = (r: AlertRuleRow) => Math.min(3, ...r.findings.map((f) => ({ critical: 0, warning: 1, info: 2 }[f.severity] ?? 2)));
  rules.sort((a, b) => rank(a) - rank(b) || b.findings.length - a.findings.length || a.alert.localeCompare(b.alert));

  // counts: from the scopes' own status where they have it, else from the rules
  const sum = (k: 'total' | 'loaded' | 'notLoaded') => scopes.reduce((n, s) => n + num(obj(s.status?.rules)[k]), 0);
  const scoped = scopes.some((s) => s.status?.rules);
  const teamMap = new Map<string, { team: string; rules: number; findings: number }>();
  const fromScopes = scopes.flatMap((s) => arr(s.status?.teams));
  for (const t of fromScopes.length ? fromScopes.map((t) => ({ team: str(t.team) || '<none>', rules: num(t.rules), findings: num(t.findings) })) : rules.map((r) => ({ team: r.team, rules: 1, findings: r.findings.length }))) {
    const x = teamMap.get(t.team) ?? { team: t.team, rules: 0, findings: 0 };
    x.rules += t.rules; x.findings += t.findings;
    teamMap.set(t.team, x);
  }
  const findingsTotal = rules.reduce((n, r) => n + r.findings.length, 0);
  const types = [...ALERT_FINDINGS, ...[...new Set(rules.flatMap((r) => r.findings.map((f) => f.type)))].filter((t) => !ALERT_FINDINGS.some((f) => f.type === t)).map((type) => ({ type, severity: 'info' as const }))];
  return {
    type: 'alert',
    scopes: scopes.map((s) => {
      const st = obj(s.status);
      const c = cond(s, 'Ready');
      const prom = obj(s.spec?.prometheus);
      const ref = obj(prom.resourceRef);
      return {
        name: nameOf(s), prometheus: str(prom.url) || [str(ref.namespace), str(ref.name)].filter(Boolean).join('/'), alertmanager: str(obj(s.spec?.alertmanager).url),
        window: str(obj(s.spec?.quality).window), effectiveWindow: str(st.effectiveWindow),
        total: st.rules ? num(obj(st.rules).total) : null, loaded: st.rules ? num(obj(st.rules).loaded) : null, notLoaded: st.rules ? num(obj(st.rules).notLoaded) : null,
        findings: has(st.findingsTotal) ? num(st.findingsTotal) : null, lastSync: time(st.lastSync),
        ready: c ? { ok: c.status === 'True', reason: str(c.reason), message: str(c.message) } : null,
      };
    }),
    tiles: {
      rules: scoped ? sum('total') : rules.length, loaded: scoped ? sum('loaded') : rules.filter((r) => r.loaded).length, notLoaded: scoped ? sum('notLoaded') : rules.filter((r) => !r.loaded).length,
      critical: rules.filter((r) => r.findings.some((f) => f.severity === 'critical')).length, findings: findingsTotal,
      withFindings: rules.filter((r) => r.findings.length).length, clean: rules.filter((r) => !r.findings.length).length,
    },
    findings: types.map((f) => ({ type: f.type, severity: f.severity, rules: rules.filter((r) => r.findings.some((x) => x.type === f.type)).length })),
    teams: [...teamMap.values()].sort((a, b) => Number(a.team === '<none>') - Number(b.team === '<none>') || b.rules - a.rules),
    noisy: rules.filter((r) => (r.activations ?? 0) > 0).sort((a, b) => b.activations! - a.activations!).slice(0, 5).map((r) => ({ name: r.name, alert: r.alert, team: r.team, activations: r.activations!, perDay: r.perDay })),
    rules: rules.slice(0, MAX_ROWS), more: Math.max(0, rules.length - MAX_ROWS),
    daily: null, silences: null,
  };
}

// ---------------------------------------------------------------- Subnet Operator
/** The kind of a cloud resource by its ID, as the operator's own dashboard names it. */
export function resourceKind(id: string): string {
  const lower = id.toLowerCase();
  if (lower.includes('/virtualnetworks/')) return lower.includes('/subnets/') ? 'subnet' : 'vnet';
  if (id.includes('/subnetworks/')) return 'subnetwork';
  if (id.includes('/networks/')) return 'network';
  return id.startsWith('vpc-') ? 'vpc' : 'subnet';
}

export interface SubnetDashboard {
  type: 'subnet';
  providers: string[];
  tiles: { subnets: number; free: number | null; hot: number; missing: number; overlapping: number; peered: number; down: number };
  envs: { env: string; used: number }[];
  fullest: { id: string; name: string; provider: string; account: string; region: string; cidr: string; owner: string; used: number | null; free: number | null; missing: string[] }[];
  targets: { scope: string; provider: string; account: string; region: string; subnets: number; networks: number; error: string; synced: boolean }[];
  unmanaged: { kind: string; provider: string; id: string; scope: string; account: string; region: string; importing: string }[];
  /** Scopes that count their unmanaged resources but do not list them. */
  unmanagedCount: number;
  claims: { name: string; owner: string; network: string; prefix: number; mode: string; ready: string; message: string; allocations: { zone: string; cidr: string; subnet: string; state: string; error: string }[] }[] | null;
  imports: { name: string; resource: string; createdBy: string; requestedBy: string; dryRun: boolean; state: string; error: string; created: number | null }[] | null;
  /** Panels of the original that come from the cloud bill and the operator's metrics, not from its objects. */
  costs: null;
  freeByAccount: null;
}

export function subnetDashboard(l: Lists): SubnetDashboard {
  const scopes = l.networkscopes ?? [];
  const providerOf = new Map(scopes.map((s) => [nameOf(s), str(s.spec?.provider)]));
  const providers = [...new Set([...providerOf.values()].filter(Boolean))].sort();
  const networks = l.networks ?? [];
  const subnets = (l.subnets ?? []).map((s) => {
    const sp = obj(s.spec), st = obj(s.status);
    const known = has(st.availableIPs) && has(st.totalIPs) && num(st.totalIPs) > 0;
    const used = known ? 1 - num(st.availableIPs) / num(st.totalIPs) : has(st.utilizationPercent) ? num(st.utilizationPercent) / 100 : null;
    return {
      id: str(sp.id) || nameOf(s), name: str(st.name), provider: str(sp.provider), account: str(sp.account), region: str(sp.region), cidr: str(st.cidrBlock), owner: str(st.owner), env: str(st.env),
      total: known ? num(st.totalIPs) : null, free: has(st.availableIPs) ? num(st.availableIPs) : null, used, missing: arr<string>(st.missingTags).map((x) => str(x)),
    };
  });
  const byEnv = new Map<string, { total: number; free: number }>();
  for (const s of subnets) {
    if (s.total === null || s.free === null) continue;
    const e = byEnv.get(s.env || 'untagged') ?? { total: 0, free: 0 };
    e.total += s.total; e.free += s.free;
    byEnv.set(s.env || 'untagged', e);
  }
  const imports = l.resourceimports;
  const importing = new Map<string, string>();
  for (const i of imports ?? []) { const state = str(i.status?.state); if (state !== 'Failed') importing.set(str(i.spec?.resourceID), state || 'Pending'); }
  const targets: SubnetDashboard['targets'] = [];
  const unmanaged: SubnetDashboard['unmanaged'] = [];
  const seen = new Set<string>();
  let unmanagedCount = 0;
  for (const sc of scopes) {
    const name = nameOf(sc), provider = providerOf.get(name) ?? '';
    const ts = arr(sc.status?.targets);
    if (!ts.length) unmanagedCount += num(sc.status?.unmanaged);
    for (const t of ts) {
      targets.push({ scope: name, provider, account: str(t.account), region: str(t.region), subnets: num(t.subnets), networks: num(t.networks), error: str(t.error), synced: !!t.lastSyncTime });
      for (const raw of arr<string>(t.unmanagedIDs)) {
        const id = str(raw), kind = resourceKind(id);
        if (seen.has(`${name}\n${id}`)) continue;
        seen.add(`${name}\n${id}`);
        unmanaged.push({ kind, provider, id, scope: name, account: str(t.account), region: kind === 'network' ? '' : str(t.region), importing: importing.get(id) ?? '' });
      }
    }
  }
  const withFree = subnets.filter((s) => s.free !== null);
  return {
    type: 'subnet', providers,
    tiles: {
      subnets: subnets.length, free: withFree.length ? withFree.reduce((n, s) => n + s.free!, 0) : null, hot: subnets.filter((s) => (s.used ?? 0) >= 0.8).length,
      missing: subnets.filter((s) => s.missing.length).length, overlapping: networks.filter((n) => arr(n.status?.overlapsWith).length).length,
      peered: networks.filter((n) => arr(obj(n.status?.gcp).overlaps).some((o) => o.peered === true)).length, down: targets.filter((t) => t.error).length,
    },
    envs: [...byEnv].map(([env, e]) => ({ env, used: e.total > 0 ? 1 - e.free / e.total : 0 })).sort((a, b) => b.used - a.used),
    fullest: subnets.filter((s) => s.used !== null).sort((a, b) => b.used! - a.used!).slice(0, 8).map(({ env: _e, total: _t, ...s }) => s),
    targets, unmanaged: unmanaged.slice(0, MAX_ROWS), unmanagedCount,
    claims: l.subnetclaims === undefined ? null : l.subnetclaims.map((c) => {
      const ready = cond(c, 'Ready');
      return {
        name: full(c), owner: str(c.spec?.owner), network: str(c.spec?.networkID), prefix: num(c.spec?.prefixLength), mode: str(c.spec?.mode) || 'Create',
        ready: ready ? str(ready.status) : '', message: ready ? str(ready.message) : '',
        allocations: arr(c.status?.allocations).map((a) => ({ zone: str(a.zone), cidr: str(a.cidrBlock), subnet: str(a.subnetID), state: str(a.state) || 'Pending', error: str(a.error) })),
      };
    }),
    imports: imports === undefined ? null : imports.map((i) => ({
      name: full(i), resource: str(i.spec?.resourceID), createdBy: str(i.metadata?.annotations?.['network.hypersurgery.dev/created-by']) || 'unknown', requestedBy: str(i.spec?.requestedBy),
      dryRun: i.spec?.dryRun === true, state: str(i.status?.state) || 'Pending', error: str(i.status?.error), created: time(i.metadata?.creationTimestamp),
    })).sort((a, b) => (b.created ?? 0) - (a.created ?? 0)).slice(0, 8),
    costs: null, freeByAccount: null,
  };
}

// ---------------------------------------------------------------- FinOps and Ward: one panel per cluster
/** The objects of one cluster as last read: the own cluster has no `cluster`. */
export interface ClusterLists { cluster?: string; at: number; lists: Lists }
/** Why a cluster a source names was not read (its agent is silent, not joined, refused). */
export interface ClusterMiss { cluster: string; error: string }
export interface FinopsDashboard { kind: 'finops'; clusters: { cluster: string; own: boolean; at: number; cost: ClusterCost | null; trend: CostPoint[] }[]; missing: ClusterMiss[] }
export interface ScorePoint { at: number; score: number | null }
/** A cluster's monthly cost and its idle part at one reading (oldest first), in the report's currency. */
export interface CostPoint { at: number; monthly: number; idle: number; currency: string }
export interface WardDashboard { kind: 'ward'; clusters: { cluster: string; own: boolean; at: number; security: ClusterSecurity | null; trend: ScorePoint[] }[]; missing: ClusterMiss[] }

/** `trend(cluster)`: the cost history of that cluster (oldest first), written by core at each change or hourly. */
export function finopsDashboard(read: ClusterLists[], own: string, missing: ClusterMiss[] = [], trend: (cluster: string) => CostPoint[] = () => []): FinopsDashboard {
  return { kind: 'finops', clusters: read.map((r) => { const name = r.cluster ?? own; return { cluster: name, own: !r.cluster, at: r.at, cost: mainCost(r.lists) ?? null, trend: trend(name) }; }), missing };
}

/** `trend(cluster)`: the score history of that cluster (oldest first). Findings: at most MAX_ROWS a cluster. */
export function wardDashboard(read: ClusterLists[], own: string, trend: (cluster: string) => ScorePoint[], missing: ClusterMiss[] = []): WardDashboard {
  return { kind: 'ward', missing, clusters: read.map((r) => {
    const s = securityOf(r.lists);
    const name = r.cluster ?? own;
    return { cluster: name, own: !r.cluster, at: r.at, security: s ? { ...s, findings: s.findings.slice(0, MAX_ROWS) } : null, trend: trend(name) };
  }) };
}

export type OperatorDashboard = SktDashboard | AlertDashboard | SubnetDashboard | FinopsDashboard | WardDashboard;

/** One operator's dashboard from what was last listed (`undefined`: its cluster was not read). */
export function operatorDashboard(type: OperatorType, l: Lists | undefined, machines: Machine[] = [], history: MachineHistory[] = []): OperatorDashboard {
  const lists = l ?? {};
  if (type === 'finops') return finopsDashboard(l ? [{ at: 0, lists }] : [], 'this-cluster');
  if (type === 'ward') return wardDashboard(l ? [{ at: 0, lists }] : [], 'this-cluster', () => []);
  if (type === 'skt') return sktDashboard(lists, machines, history);
  if (type === 'alert') return alertDashboard(lists);
  return subnetDashboard(lists);
}

// ---------------------------------------------------------------- Alertmanager
/** One alert on the Alertmanager dashboard, from its finding: what core read or was pushed, nothing more. */
export interface AmDashAlert {
  /** The finding the alert became (Improve), and its key there. */
  finding: number; key: string;
  alert: string; severity: string; level: Severity; host: string | null; group: string | null;
  since: string | null; resolvedAt: string | null; summary: string; description: string;
  labels: Record<string, string>; runbook: string | null;
  /** The finding's status: open, dismissed, ticketed, resolved; with the ticket it was filed as. */
  status: Finding['status']; ticket: string | null; ticketUrl: string | null;
  /** The task of this profile the ticket became (its key), when there is one. */
  task: string | null;
}
export interface AlertmanagerDashboard {
  type: 'alertmanager';
  /** pull: core reads its API; push: it sends its webhook here. */
  mode: 'pull' | 'push';
  /** Its own UI, only when the source names an address (pull) and it is a plain http(s) one without a user in it. */
  url: string | null;
  tiles: { firing: number; critical: number; warning: number; info: number; hosts: number; resolved24h: number };
  firing: AmDashAlert[];
  /** Firing alerts past the rows sent (they count in the tiles and By host). */
  more: number;
  /** Resolved in the last 7 days, the newest first (core keeps them 30 days). */
  resolved: AmDashAlert[];
  hosts: { host: string; critical: number; warning: number; info: number }[];
}

const RESOLVED_SHOWN_MS = 7 * 86_400_000;
const LEVEL_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/** An address to link to: http or https, no user or password in it, no query. Anything else is not shown. */
export function amUiUrl(v: string | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v.trim());
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}/`;
  } catch { return null; }
}

/**
 * The dashboard of one Alertmanager source, from the findings its alerts became (kind alert, data.source = the source):
 * the firing ones by severity and host, and the ones resolved in the last week. Nothing is read for it.
 */
export function alertmanagerDashboard(source: string, findings: Finding[], o: { mode: 'pull' | 'push'; url?: string; now?: number; task?: (ticket: string) => boolean }): AlertmanagerDashboard {
  const now = o.now ?? Date.now();
  const mine = findings.filter((f) => f.kind === 'alert' && f.data.source === source);
  const rec = (v: unknown) => Object.fromEntries(Object.entries(obj(v)).filter(([, x]) => typeof x === 'string')) as Record<string, string>;
  const view = (f: Finding): AmDashAlert => {
    const labels = rec(f.data.labels);
    const ann = rec(f.data.annotations);
    const severity = str(f.data.severity);
    const host = str(f.data.host) || hostOf({ fingerprint: '', labels, annotations: {} }) || null;
    return {
      finding: f.id, key: f.key, alert: str(f.data.alert), severity, level: severityOf({ fingerprint: '', labels: { severity }, annotations: {} }), host,
      group: (labels.monitor || labels.cluster || '').slice(0, 120) || null,
      since: str(f.data.since) || null, resolvedAt: str(f.data.resolvedAt) || null,
      summary: str(ann.summary || ann.message, 500), description: str(ann.description, 2000), labels, runbook: safeLink(str(f.data.runbook)) ?? null,
      status: f.status, ticket: f.ticket ?? null, ticketUrl: f.ticketUrl && /^https:\/\//.test(f.ticketUrl) ? f.ticketUrl : null,
      task: f.ticket && o.task?.(f.ticket) ? f.ticket : null,
    };
  };
  // every firing alert counts in the tiles and By host; only the first MAX_ROWS are sent as rows (`more`: the rest)
  const allFiring = mine.filter((f) => f.data.state === 'firing' && f.status !== 'resolved').map(view)
    .sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || (Date.parse(b.since ?? '') || 0) - (Date.parse(a.since ?? '') || 0) || a.alert.localeCompare(b.alert));
  const firing = allFiring.slice(0, MAX_ROWS);
  const resolved = mine.filter((f) => f.data.state !== 'firing').map(view)
    .filter((a) => { const t = Date.parse(a.resolvedAt ?? ''); return Number.isFinite(t) && now - t <= RESOLVED_SHOWN_MS; })
    .sort((a, b) => Date.parse(b.resolvedAt!) - Date.parse(a.resolvedAt!)).slice(0, 100);
  const byHost = new Map<string, { host: string; critical: number; warning: number; info: number }>();
  for (const a of allFiring) {
    const k = a.host ?? '(no host)';
    const x = byHost.get(k) ?? { host: k, critical: 0, warning: 0, info: 0 };
    x[a.level]++;
    byHost.set(k, x);
  }
  const count = (l: Severity) => allFiring.filter((a) => a.level === l).length;
  return {
    type: 'alertmanager', mode: o.mode, url: o.mode === 'pull' ? amUiUrl(o.url) : null,
    tiles: { firing: allFiring.length, critical: count('critical'), warning: count('warning'), info: count('info'), hosts: [...byHost.keys()].filter((h) => h !== '(no host)').length,
      resolved24h: resolved.filter((a) => now - Date.parse(a.resolvedAt!) <= 86_400_000).length },
    firing, more: allFiring.length - firing.length, resolved,
    hosts: [...byHost.values()].sort((a, b) => b.critical - a.critical || b.warning - a.warning || b.info - a.info || a.host.localeCompare(b.host)),
  };
}
