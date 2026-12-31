/**
 * Our other operators (SPEC §5.11.2): how each one is installed, and what its objects say. Reading costs no tokens and
 * never writes: core lists their objects in its own cluster with its service account and turns the status into findings.
 */
import type { Catalogue, Source } from '@devops-operator/resources';
import type { Finding, FindingInput, KnowledgeStore, StateStore } from '@devops-operator/state';
import type { KubeApi } from './k8s.js';
import { finopsFindings, finopsPlacement, fwSetup, mainCost, securityFact, securityOf, stampChange, wardFindings } from './finops-ward.js';
import type { PollerSink } from './pollers.js';
import { alertFinding, alertPoints, fetchAlerts, filterAlerts, parseAlerts, type Alert, type AlertmanagerAuth, type AmFetch, type PushedAlert, type Seen } from './alertmanager.js';
import { DatadogRateLimited, DatadogRefused, fetchMonitors, type DatadogAuth, type DatadogState, type DdCache } from './datadog.js';

export type OperatorType = 'alert' | 'skt' | 'subnet' | 'finops' | 'ward';

interface Obj { metadata?: { name?: string; namespace?: string }; spec?: Record<string, unknown>; status?: Record<string, unknown>; report?: Record<string, unknown> }
export type Lists = Record<string, Obj[]>;

export interface OperatorInfo {
  type: OperatorType;
  title: string;
  what: string;
  /** What it needs before it can report anything. */
  needs: string;
  group: string;
  version: string;
  plurals: string[];
  /** Plurals an older version may lack, or core may not read yet: then they are empty, and the rest is read. */
  optional?: string[];
  namespace: string;
  /** Commands a person with rights on the cluster runs. Core cannot install: that takes cluster-admin. */
  install: string[];
  note?: string;
  /** Its objects may be read in other clusters through the DOP Cluster Agent (its allow-list has them). */
  agent?: true;
  /** The release the install commands above pin: a controller that runs an older one shows "update available". */
  release?: string;
  /** Its documentation. */
  docs: string;
}

const CHARTS = 'oci://ghcr.io/aivandrago/charts';

/** The one namespace of the hypersurgery family: devops-operator itself and every operator it installs (workers keep hypersurgery-workers, a namespace of their own). */
export const HOME_NAMESPACE = 'hypersurgery';

export const OPERATORS: OperatorInfo[] = [
  {
    type: 'alert', docs: 'https://hypersurgery.dev/alert-operator/', release: '1.0.0', title: 'Alert Operator', what: 'Grades Prometheus alert rules by their own history: noise, rules that can never fire, rules without an owner.',
    needs: 'A Prometheus it can read, and the object types of Prometheus Operator (Prometheus, PrometheusRule): without them it starts but reports nothing.',
    group: 'alerts.hypersurgery.dev', version: 'v1', plurals: ['alertscopes', 'alertrules'], namespace: HOME_NAMESPACE,
    note: 'The first two commands add only the object types. Skip them when Prometheus Operator is installed. Put the address of your Prometheus in the last one.',
    install: [
      ...['prometheuses', 'prometheusrules'].map((c) => `kubectl apply --server-side -f https://raw.githubusercontent.com/prometheus-operator/prometheus-operator/v0.96.0/example/prometheus-operator-crd/monitoring.coreos.com_${c}.yaml`),
      `helm upgrade --install alert-operator ${CHARTS}/alert-operator --version 1.0.0 --namespace ${HOME_NAMESPACE} --create-namespace --set scope.create=true --set scope.spec.prometheus.url=http://prometheus-operated.monitoring.svc:9090`,
    ],
  },
  {
    type: 'skt', docs: 'https://hypersurgery.dev/skt-operator/', title: 'SKT Operator', what: 'Finds nodes whose kernel limits hold them back, and proves a better value on one node before the rest.',
    needs: 'A TuningPolicy for a pool of nodes. Start with mode: observe, which changes nothing.',
    group: 'skt.hypersurgery.dev', version: 'v1alpha1', plurals: ['tuningpolicies', 'tuningexperiments', 'nodetuningstates'], optional: ['nodetuningstates'], namespace: HOME_NAMESPACE,
    note: `Installs into the namespace ${HOME_NAMESPACE} with devops-operator; its agent runs privileged, so the namespace is relabelled pod-security privileged (devops-operator's pods stay restricted by their own securityContext). The agent runs privileged. It changes nothing while every policy says mode: observe; with --observe-only it would not report here at all. No image or chart is published yet: build both images from the source, put them where your nodes can pull them, and set their names in config/manager and config/agent.`,
    install: [
      'git clone https://github.com/aivandrago/skt-operator && cd skt-operator',
      `(cd config/default && kustomize edit set namespace ${HOME_NAMESPACE}) && kubectl apply -k config/default`,
      `sed -i 's/skt-system/${HOME_NAMESPACE}/g' config/agent/agent.yaml && kubectl apply -k config/agent`,
    ],
  },
  {
    type: 'subnet', docs: 'https://hypersurgery.dev/subnet-operator/', release: '3.2.0', title: 'Subnet Operator', what: 'Keeps an inventory of cloud networks: full subnets, overlapping ranges, networks nobody owns.',
    needs: 'Read access to the cloud accounts and a NetworkScope that lists them.',
    group: 'network.hypersurgery.dev', version: 'v1', plurals: ['networkscopes', 'networks', 'subnets', 'subnetclaims', 'resourceimports'], optional: ['subnetclaims', 'resourceimports'], namespace: HOME_NAMESPACE,
    install: [`helm upgrade --install subnet-operator ${CHARTS}/subnet-operator --version 3.2.0 --namespace ${HOME_NAMESPACE} --create-namespace`],
  },
  {
    type: 'finops', docs: 'https://hypersurgery.dev/finops-operator/', release: '0.1.0', title: 'FinOps Operator', what: 'What the cluster costs in your currency: by namespace, team and service, the idle part, and savings candidates.',
    needs: 'A CostReport. Nodes it cannot price (bare metal, a VM, a rented server) need a PriceBook with their price; until then every amount is 0.',
    group: 'finops.hypersurgery.dev', version: 'v1alpha1', plurals: ['costreports', 'pricebooks', 'nodeinventories'], optional: ['pricebooks', 'nodeinventories'], namespace: HOME_NAMESPACE, agent: true, // the controller; its node agent (a DaemonSet) runs in finops-system
    note: 'Observe-only: it reads usage and prices and changes nothing in the cluster. devops-operator reads its objects in this cluster, and in other clusters through the DOP Cluster Agent (clusters:).',
    install: [
      'R=https://registry.hypersurgery.dev/finops-operator/releases/download/v0.1.0',
      'curl -fsSLO $R/finops-operator-v0.1.0.yaml -O $R/costreport-sample.yaml',
      'kubectl apply --server-side -f finops-operator-v0.1.0.yaml && kubectl apply -f costreport-sample.yaml',
    ],
  },
  {
    type: 'ward', docs: 'https://hypersurgery.dev/ward-operator/', release: '0.1.0', title: 'Ward Operator', what: 'Scores the cluster\'s security 0-100 and ranks each weakness by how reachable it is: fix the first one first.',
    needs: 'Nothing: it scans the cluster on its own and writes one SecurityReport and a SecurityFinding per weakness.',
    group: 'ward.hypersurgery.dev', version: 'v1alpha1', plurals: ['securityreports', 'securityfindings'], namespace: HOME_NAMESPACE, agent: true,
    note: 'Read-only: it never changes a workload. devops-operator turns findings of severity medium and up into findings here; a critical or high one can open a task that proposes the fix as a pull request.',
    install: [
      'R=https://registry.hypersurgery.dev/ward-operator/releases/download/v0.1.0',
      'curl -fsSLO $R/ward-operator-v0.1.0.yaml',
      'kubectl apply --server-side -f ward-operator-v0.1.0.yaml',
    ],
  },
];

/** The operator a Source reads, or undefined (an Alertmanager, vpa, cost). */
export const operatorOf = (type: unknown): OperatorInfo | undefined => OPERATORS.find((o) => o.type === type);

/** The rights core needs to read all three: list, nothing else. Another service account (a poller pod's) gets a binding of its own. */
export function readerManifest(serviceAccount = 'dop-core', namespace = HOME_NAMESPACE): string {
  const name = 'dop-read-operators';
  const rules = OPERATORS.map((o) => `  - { apiGroups: [${o.group}], resources: [${o.plurals.join(', ')}], verbs: [get, list] }`).join('\n');
  return `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: ${name} }
rules:
${rules}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: ${serviceAccount === 'dop-core' ? name : `${name}-${serviceAccount}`} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: ${name} }
subjects: [{ kind: ServiceAccount, name: ${serviceAccount}, namespace: ${namespace} }]
`;
}

// ---------------------------------------------------------------- what their objects say
type Found = Omit<FindingInput, 'workspace' | 'kind' | 'key'> & { key: string };
const TOP = 10;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? v as T[] : []);
const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const name = (o: Obj) => `${o.metadata?.namespace ? `${o.metadata.namespace}/` : ''}${o.metadata?.name ?? '?'}`;

const ALERT_GROUPS = [
  { key: 'noise', types: ['Noisy', 'Flapping', 'AlwaysSilenced'], title: (n: number) => `${many(n, 'alert rule')} ${n === 1 ? 'is' : 'are'} noise`, proposal: 'Fix the threshold, add "for:", or remove the rule. Start with the one that fires most.' },
  { key: 'gap', types: ['NotLoaded', 'LoadError', 'DeadQuery', 'NeverFired'], title: (n: number) => `${many(n, 'alert rule')} may never warn anybody`, proposal: 'Check that Prometheus loads the rule and that its query returns data. The team believes it is covered.' },
  { key: 'hygiene', types: ['Unowned', 'NoRunbook', 'NoSeverity'], title: (n: number) => `${many(n, 'alert rule')} without an owner, a runbook or a severity`, proposal: 'Add the missing label or annotation, so an alert at night reaches the right person with the next step.' },
];

function alerts(l: Lists): Found[] {
  const out: Found[] = [];
  for (const g of ALERT_GROUPS) {
    const hits = l.alertrules!.map((o) => ({ o, why: arr<{ type: string }>(o.status?.findings).map((f) => f.type).filter((t) => g.types.includes(t)), fired: num((o.status?.quality as Record<string, unknown> | undefined)?.activations) })).filter((x) => x.why.length);
    if (!hits.length) continue;
    hits.sort((a, b) => b.fired - a.fired || name(a.o).localeCompare(name(b.o)));
    out.push({ key: g.key, figure: hits.length, title: g.title(hits.length), proposal: g.proposal, hours: null,
      data: { rules: hits.slice(0, TOP).map((x) => `${name(x.o)}: ${x.why.join(', ')}${x.fired ? `, fired ${x.fired}×` : ''}`), ...(hits.length > TOP ? { more: hits.length - TOP } : {}) } });
  }
  return out;
}

function kernel(l: Lists): Found[] {
  const out: Found[] = [];
  for (const p of l.tuningpolicies!) {
    for (const s of arr<{ detector: string; nodes: number }>(p.status?.symptoms)) {
      out.push({ key: `${name(p)}:${s.detector}`, figure: num(s.nodes), hours: null, title: `Kernel limit "${s.detector}" holds back ${many(num(s.nodes), 'node')} of ${name(p)}`,
        data: { policy: name(p), detector: s.detector, nodes: num(s.nodes), mode: str(p.spec?.mode) || 'observe' },
        proposal: 'Let SKT prove a better value on one node: set the policy to mode: canary. It asks before it changes anything.' });
    }
  }
  for (const x of l.tuningexperiments!) {
    const phase = str(x.status?.phase);
    const keys = arr<{ key: string; from?: string; to: string }>(x.spec?.parameters).map((p) => `${p.key}: ${p.from ? `${p.from} → ` : ''}${p.to}`);
    const data = { experiment: name(x), policy: str(x.spec?.policy), phase, parameters: keys };
    if (phase === 'AwaitingApproval' || phase === 'AwaitingRollout') {
      const field = phase === 'AwaitingApproval' ? 'approved' : 'rolloutApproved';
      out.push({ key: `${name(x)}:approval`, figure: 1, hours: null, data, title: `SKT waits for your yes: ${name(x)} (${phase === 'AwaitingApproval' ? 'try it on one node' : 'roll it out to the pool'})`,
        proposal: `Look at the experiment, then approve it in the cluster: kubectl patch tuningexperiment ${x.metadata?.name} --type merge -p '{"spec":{"${field}":true}}'` });
    } else if (phase === 'Done' && x.status?.verdict === 'improved') {
      out.push({ key: `${name(x)}:win`, figure: 1, hours: null, data, title: `Proven better: ${keys.join(', ') || name(x)}`, proposal: 'Write the value into the configuration of your other pools, so new nodes start with it.' });
    }
  }
  return out;
}

function network(l: Lists): Found[] {
  const out: Found[] = [];
  const label = (o: Obj) => str(o.status?.name) || name(o);
  const full = l.subnets!.filter((s) => num(s.status?.utilizationPercent) > 80).sort((a, b) => num(b.status?.utilizationPercent) - num(a.status?.utilizationPercent));
  for (const s of full.slice(0, 20)) {
    const pct = num(s.status?.utilizationPercent);
    out.push({ key: `full:${name(s)}`, figure: pct, hours: null, title: `Subnet ${label(s)} is ${pct}% used`, data: { subnet: name(s), cidr: str(s.status?.cidrBlock), free: num(s.status?.availableIPs), owner: str(s.status?.owner) || 'nobody' },
      proposal: 'Add a subnet (a SubnetClaim) or move workloads before new pods and load balancers stop getting addresses.' });
  }
  const overlap = l.networks!.filter((n) => arr(n.status?.overlapsWith).length);
  if (overlap.length) out.push({ key: 'overlap', figure: overlap.length, hours: null, title: `${many(overlap.length, 'network')} ${overlap.length === 1 ? 'shares' : 'share'} address ranges with another one`, data: { networks: overlap.slice(0, TOP).map((n) => `${label(n)} with ${arr<string>(n.status?.overlapsWith).slice(0, 3).join(', ')}`) },
    proposal: 'Decide which one moves before they are peered or joined to a transit gateway: routing breaks then.' });
  const untagged = l.subnets!.filter((s) => arr(s.status?.missingTags).length);
  const unmanaged = l.networkscopes!.reduce((n, s) => n + num(s.status?.unmanaged), 0);
  if (untagged.length + unmanaged) out.push({ key: 'hygiene', figure: untagged.length + unmanaged, hours: null, title: `${many(untagged.length + unmanaged, 'network resource')} nobody has taken responsibility for`, data: { missingTags: untagged.length, unmanaged, subnets: untagged.slice(0, TOP).map((s) => `${label(s)}: ${arr<string>(s.status?.missingTags).join(', ')}`) },
    proposal: 'Tag them with an owner, or import them into Subnet Operator.' });
  return out;
}

const READ: Record<OperatorType, (l: Lists, cluster?: string) => Found[]> = { alert: alerts, skt: kernel, subnet: network, finops: finopsFindings, ward: wardFindings };

/** Why the operator itself reports nothing useful yet, in plain words. */
function setup(type: OperatorType, l: Lists): string | undefined {
  if (type === 'finops' || type === 'ward') return fwSetup(type, l);
  const scope = type === 'alert' ? l.alertscopes! : type === 'skt' ? l.tuningpolicies! : l.networkscopes!;
  if (!scope.length) return `installed, but it has no ${type === 'alert' ? 'AlertScope' : type === 'skt' ? 'TuningPolicy' : 'NetworkScope'} yet`;
  for (const s of scope) {
    const c = arr<{ type: string; status: string; message?: string }>(s.status?.conditions).find((x) => x.type === 'Ready');
    if (c?.status === 'False') return `${name(s)} is not ready: ${str(c.message).slice(0, 300)}`;
    // without a status or an agent "no findings" would mean "nobody looked"
    if (!s.status) return `${name(s)} has no status yet: the operator has not looked`;
    const blind = num(s.status.nodesWithoutAgent);
    if (blind) return `${many(blind, 'node')} of ${num(s.status.nodes)} in ${name(s)} report nothing: no SKT agent there, or it runs with --observe-only`;
  }
  return undefined;
}

// ---------------------------------------------------------------- SKT on plain machines: the reports they send
/** One machine with skt-agent, as its last report shows it. */
export interface Machine {
  node: string;
  mode: string;
  /** How much weaker the bottlenecks are with the changes it kept: 0 = none kept yet. */
  improvement: number;
  disabled: boolean;
  version?: string;
  kernel?: string;
  held: { key: string; phase: string; value?: string; original?: string; gain?: number }[];
  /** Trials that ended in a rollback, with what they gained (too little or worse). */
  rolledBack: { key: string; gain: number }[];
  symptoms: { detector: string; device?: string }[];
  suggested: { key: string; from: string; to: string; reason: string }[];
  lastChange?: number;
  /** When its last report came. */
  at: number;
  /**
   * No report for three minutes while devops-operator was up to take it: the agent stopped, or it cannot reach us. A gap
   * while devops-operator itself was down (a restart, an outage) is not the agent's: the minutes count from when it was up again.
   */
  stale?: boolean;
}

const S = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const N = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const T = (v: unknown) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : undefined; };
const L = <T>(v: unknown, max: number, f: (x: Record<string, unknown>) => T | undefined): T[] =>
  (Array.isArray(v) ? v : []).slice(0, max).map((x) => (x && typeof x === 'object' ? f(x as Record<string, unknown>) : undefined)).filter((x): x is T => x !== undefined);

/**
 * A report as skt-agent sends it (`report:` in its configuration), checked field by field: what is not known is dropped,
 * so a report can never carry more than the Fleet shows.
 */
export function parseMachineReport(b: Record<string, unknown>): { machine: Omit<Machine, 'at' | 'stale'>; events: { at: number; reason: string; message: string }[] } {
  if (b.format !== 1) throw new Error('unknown report format: this devops-operator reads format 1');
  const node = S(b.node, 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(node)) throw new Error('a report names its machine (node)');
  const machine = {
    node, mode: S(b.mode, 16) || 'unknown', improvement: Math.round((N(b.improvement) ?? 0) * 10) / 10, disabled: b.disabled === true,
    ...(S(b.agentVersion, 40) ? { version: S(b.agentVersion, 40) } : {}), ...(S(b.kernel, 80) ? { kernel: S(b.kernel, 80) } : {}),
    held: L(b.held, 50, (x) => (S(x.key) ? { key: S(x.key), phase: S(x.phase, 20), ...(S(x.value, 80) ? { value: S(x.value, 80) } : {}), ...(S(x.original, 80) ? { original: S(x.original, 80) } : {}), ...(N(x.gain) !== undefined ? { gain: Math.round(N(x.gain)!) } : {}) } : undefined)),
    rolledBack: L(b.results, 50, (x) => (S(x.key) && x.outcome === 'rolled back' ? { key: S(x.key), gain: Math.round(N(x.gain) ?? 0) } : undefined)),
    symptoms: L(b.symptoms, 50, (x) => (S(x.detector, 40) ? { detector: S(x.detector, 40), ...(S(x.device, 40) ? { device: S(x.device, 40) } : {}) } : undefined)),
    suggested: L(b.suggested, 20, (x) => (S(x.key) ? { key: S(x.key), from: S(x.from, 80), to: S(x.to, 80), reason: S(x.reason, 300) } : undefined)),
    ...(T(b.lastChange) ? { lastChange: T(b.lastChange)! } : {}),
  };
  const events = L(b.events, 50, (x) => { const at = T(x.at); return at && S(x.reason, 40) ? { at, reason: S(x.reason, 40), message: S(x.message, 400) } : undefined; });
  return { machine, events };
}

const STALE_MS = 3 * 60_000;

/**
 * A machine as the store keeps it. parseMachineReport made it, but a report stored by an older version (or written by
 * hand) may lack a list or a field: every list is a list and every field has its type, so no page fails on it.
 */
export function storedMachine(node: string, r: Record<string, unknown>): Omit<Machine, 'at' | 'stale'> {
  return {
    node: S(r.node, 64) || node, mode: S(r.mode, 16) || 'unknown', improvement: N(r.improvement) ?? 0, disabled: r.disabled === true,
    ...(S(r.version, 40) ? { version: S(r.version, 40) } : {}), ...(S(r.kernel, 80) ? { kernel: S(r.kernel, 80) } : {}),
    held: L(r.held, 50, (x) => (S(x.key) ? { key: S(x.key), phase: S(x.phase, 20), ...(S(x.value, 80) ? { value: S(x.value, 80) } : {}), ...(S(x.original, 80) ? { original: S(x.original, 80) } : {}), ...(N(x.gain) !== undefined ? { gain: N(x.gain) } : {}) } : undefined)),
    rolledBack: L(r.rolledBack, 50, (x) => (S(x.key) ? { key: S(x.key), gain: N(x.gain) ?? 0 } : undefined)),
    symptoms: L(r.symptoms, 50, (x) => (S(x.detector, 40) ? { detector: S(x.detector, 40), ...(S(x.device, 40) ? { device: S(x.device, 40) } : {}) } : undefined)),
    suggested: L(r.suggested, 20, (x) => (S(x.key) ? { key: S(x.key), from: S(x.from, 80), to: S(x.to, 80), reason: S(x.reason, 300) } : undefined)),
    ...((N(r.lastChange) ?? T(r.lastChange)) !== undefined ? { lastChange: (N(r.lastChange) ?? T(r.lastChange))! } : {}),
  };
}


/** Clusters named by kubeconfig credentials: reading them is not built yet, so they are on the map in grey. */
function unreadClusters(s: { name: string; spec: Source['spec'] }, skip?: (cluster: string) => boolean): MapPoint[] {
  return (s.spec.clusters ?? []).filter((c) => !skip?.(c)).map((c) => unread(s.name, s.spec.type as OperatorType, c, 'devops-operator does not read other clusters yet: run it in that cluster too, or let its machines send reports'));
}

function machineFindings(ms: Machine[]): Found[] {
  const out: Found[] = [];
  for (const m of ms) {
    const what = (s: { detector: string; device?: string }) => `${s.detector}${s.device ? ` on ${s.device}` : ''}`;
    // the title names the machine only: the time of its last report is a figure, so a longer silence updates the same finding
    if (m.stale) out.push({ key: `${m.node}:silent`, figure: 1, hours: null, title: `${m.node} sends no SKT reports`, data: { machine: m.node, lastReport: `${new Date(m.at).toISOString().slice(0, 16).replace('T', ' ')} UTC` },
      proposal: 'Check the agent there: systemctl status skt-agent. A trial it holds is still watched by its guards, also without us.' });
    if (m.symptoms.length && m.mode !== 'auto') {
      out.push({ key: `${m.node}:symptoms`, figure: m.symptoms.length, hours: null, title: `Kernel limits hold back ${m.node}: ${m.symptoms.map(what).join(', ')}`,
        data: { machine: m.node, mode: m.mode, symptoms: m.symptoms.map(what) },
        proposal: m.suggested.length ? `It suggests ${m.suggested.map((x) => `${x.key}: ${x.from} → ${x.to}`).join('; ')}. Allow the key in /etc/skt/config.yaml and set mode: auto, or try it by hand: skt-agent apply.` : 'Look at skt-agent top there: it says why it has no suggestion.' });
    }
    if (m.disabled) out.push({ key: `${m.node}:disabled`, figure: 1, hours: null, title: `SKT is switched off on ${m.node}`, data: { machine: m.node },
      proposal: 'Somebody ran skt-agent disable. Find out why before skt-agent enable.' });
    const kept = m.held.filter((h) => h.phase === 'kept' && (h.gain ?? 0) > 0);
    if (kept.length) out.push({ key: `${m.node}:kept`, figure: m.improvement, hours: null, title: `SKT made ${m.node} better: ${kept.map((h) => `${h.key} (+${h.gain}%)`).join(', ')}`,
      data: { machine: m.node, improvement: m.improvement, kept: kept.map((h) => `${h.key} = ${h.value ?? '?'}, gain ${h.gain}%`) },
      proposal: 'Keep the value in the configuration of the machine (sysctl.d, udev), so a new machine starts with it.' });
  }
  return out;
}

// ---------------------------------------------------------------- the map of the Fleet
/** One place an operator runs, for the map: a node of a cluster, a plain machine, an operator's scope, or a cluster not read. */
export interface MapPoint {
  id: string;
  name: string;
  /** Points of one cluster (or one group of plain machines) are drawn together. */
  cluster: string;
  clusterLabel: string;
  kind: 'node' | 'machine' | 'scope' | 'cluster' | 'host';
  operator: OperatorType | 'alertmanager';
  /** ok; symptom: it found something; silent: no news for a while; error: it reports a fault; unread: we cannot read it. */
  state: 'ok' | 'symptom' | 'silent' | 'error' | 'unread';
  facts: [string, string][];
  /** https links only (a runbook), shown as links in the panel. */
  links?: { label: string; url: string }[];
}

const OWN = { cluster: 'own', clusterLabel: 'This cluster (where devops-operator runs)' };
const cond = (o: Obj, type: string) => arr<{ type: string; status: string; message?: string; reason?: string }>(o.status?.conditions).find((c) => c.type === type);
const when = (v: unknown) => { const t = Date.parse(str(v)); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : ''; };

/** The places in an operator's objects. `now` decides what is silent. */
export function pointsOf(type: OperatorType, source: string, l: Lists, now: number, cluster?: string): MapPoint[] {
  const out: MapPoint[] = [];
  if (type === 'finops' || type === 'ward') {
    const where = cluster ? { cluster, clusterLabel: `Cluster ${cluster}` } : OWN;
    const id = `${source}:scope:${cluster ?? 'own'}`;
    if (type === 'ward') {
      const s = securityOf(l);
      if (!s) return [];
      const c = s.counts;
      out.push({ id, name: 'Security (Ward)', ...where, kind: 'scope', operator: 'ward', state: s.error ? 'error' : c.critical || c.high ? 'symptom' : 'ok',
        facts: [['Score', s.score === null ? 'unknown' : `${s.score}/100`], ['Findings', `${c.critical} critical, ${c.high} high, ${c.medium} medium, ${c.low} low`], ['Checks', String(s.checks)],
          ['Last scan', s.generatedAt ? new Date(s.generatedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never'], ...(s.error ? [['Fault', s.error] as [string, string]] : [])] });
    } else {
      const c = mainCost(l);
      if (!c) return [];
      const m = (n: number) => `${(Math.round(n * 100) / 100).toFixed(2)} ${c.currency}`;
      out.push({ id, name: 'Cost (FinOps)', ...where, kind: 'scope', operator: 'finops', state: c.ready && !c.ready.ok ? 'error' : c.coverage.unpriced ? 'symptom' : 'ok',
        facts: [['Monthly', c.priced ? m(c.monthly.total) : 'unknown: no node has a price'], ['Idle', c.priced ? m(c.monthly.idle) : '-'], ['Priced nodes', `${c.coverage.priced} of ${c.coverage.nodes}`],
          ['Usage', c.usageSource ?? '-'], ['Last sample', c.lastSample ? new Date(c.lastSample).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never']] });
    }
    return out;
  }
  if (type === 'skt') {
    const sick = new Set(l.tuningpolicies!.flatMap((p) => arr<{ detector: string }>(p.status?.symptoms).map((s) => s.detector)));
    for (const n of l.nodetuningstates ?? []) {
      const st = n.status ?? {};
      const last = Date.parse(str(st.lastSample));
      const degraded = cond(n, 'Degraded');
      const applied = cond(n, 'Applied');
      const state: MapPoint['state'] = degraded?.status === 'True' ? 'error' : !Number.isFinite(last) || now - last > 5 * 60_000 ? 'silent' : 'ok';
      out.push({ id: `${source}:node:${name(n)}`, name: name(n), ...OWN, kind: 'node', operator: 'skt', state,
        facts: [['Kernel', str(st.kernel) || 'unknown'], ['Network plugin', str(st.cni) || 'unknown'], ['Agent', str(st.agentVersion) || 'unknown'],
          ['Held', str(applied?.message) || 'nothing'], ['Last sample', when(st.lastSample) || 'never'],
          ...(degraded?.status === 'True' ? [['Fault', str(degraded.message) || str(degraded.reason)] as [string, string]] : []),
          ...(sick.size ? [['Pool symptoms', [...sick].join(', ')] as [string, string]] : [])] });
    }
  }
  const scopes = type === 'alert' ? l.alertscopes! : type === 'subnet' ? l.networkscopes! : [];
  for (const s of scopes) {
    const st = s.status ?? {};
    const ready = cond(s, 'Ready');
    const found = type === 'alert' ? num(st.findingsTotal) : num(st.unmanaged);
    const rules = (st.rules ?? {}) as Record<string, unknown>;
    out.push({ id: `${source}:scope:${name(s)}`, name: name(s), ...OWN, kind: 'scope', operator: type,
      state: ready?.status === 'False' ? 'error' : !s.status ? 'silent' : found ? 'symptom' : 'ok',
      facts: type === 'alert'
        ? [['Rules', `${num(rules.total)} (${num(rules.loaded)} loaded)`], ['Findings', String(found)], ['Window', str(st.effectiveWindow) || '-'], ['Last sync', when(st.lastSync) || 'never'], ...(ready?.message ? [['Status', str(ready.message)] as [string, string]] : [])]
        : [['Unmanaged', String(found)], ...(ready?.message ? [['Status', str(ready.message)] as [string, string]] : [])] });
  }
  return out;
}

function machinePoints(source: string, ms: Machine[]): MapPoint[] {
  return ms.map((m) => ({ id: `${source}:machine:${m.node}`, name: m.node, cluster: `machines:${source}`, clusterLabel: `Plain machines (${source})`, kind: 'machine' as const, operator: 'skt' as const,
    state: m.stale ? 'silent' as const : m.disabled ? 'error' as const : m.symptoms.length ? 'symptom' as const : 'ok' as const,
    facts: [['Mode', m.disabled ? 'switched off' : m.mode], ['Improvement', `${Math.round(m.improvement)}%`], ['Kernel', m.kernel ?? 'unknown'], ['Agent', m.version ?? 'unknown'],
      ['Holds', m.held.map((x) => `${x.key} = ${x.value ?? '?'}${x.gain !== undefined ? ` (${x.gain > 0 ? '+' : ''}${x.gain}%)` : ''}`).join('; ') || 'nothing'],
      ['Now', m.symptoms.map((x) => `${x.detector}${x.device ? ` on ${x.device}` : ''}`).join(', ') || 'no bottleneck'],
      ['Last report', new Date(m.at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC']] as [string, string][] }));
}

/** A cluster we know of but do not read: one grey point that says why. */
function unread(source: string, type: OperatorType, cluster: string, why: string): MapPoint {
  return { id: `${source}:cluster:${cluster}`, name: cluster, cluster: `unread:${cluster}`, clusterLabel: `Cluster ${cluster}`, kind: 'cluster', operator: type, state: 'unread', facts: [['Why it is grey', why]] };
}

// ---------------------------------------------------------------- the reader
export interface SourceState {
  ok: boolean; at: number; objects: number; findings: number; note?: string; machines?: Machine[]; points?: MapPoint[]; firing?: number;
  /** A pushed Alertmanager source (receive: true): when its last webhook came, and why it looks stale (no push for longer than staleAfter). */
  pushedAt?: number; stale?: string;
}

/** Why a webhook is not taken: no such pushed source (404), or it is switched off (409). */
export class PushRefused extends Error { constructor(readonly code: 'unknown' | 'off', message: string) { super(message); } }

/** The settings every alert source has (an Alertmanager's or Datadog's): filters, push or poll, staleness. */
type AmSpec = { match?: Record<string, string>; exclude?: Record<string, string>[]; pollEvery?: string; receive?: boolean; staleAfter?: string };
/** A source of alerts: an Alertmanager or Datadog (datadog.ts); both go the same way to findings. */
export const alertSource = (spec: Source['spec']): boolean => spec.type === 'alertmanager' || spec.type === 'datadog';
/** The alert settings of a source: spec.alertmanager or spec.datadog. */
export const alertCfg = (spec: Source['spec']): AmSpec => (spec.type === 'datadog' ? spec.datadog : spec.alertmanager) ?? {};
/** A source the Alertmanager (or Datadog's Webhooks integration) pushes to, not one core reads. */
export const pushed = (spec: Source['spec']) => alertSource(spec) && alertCfg(spec).receive === true;
/** The path a pushed source's webhook posts to. */
export const pushPath = (name: string, spec: Source['spec']) => `api/sources/${name}/${spec.type === 'datadog' ? 'datadog' : 'alertmanager'}`;
/**
 * No push for this long and the source looks stale: about three times the Alertmanager's repeat_interval. Datadog
 * posts only when a monitor changes: without staleAfter it is stale only before its first push.
 */
export const staleMs = (cfg: AmSpec | undefined, type?: string) => { const m = /^(\d+)(m|h)$/.exec(cfg?.staleAfter ?? ''); return m ? Math.max(5 * 60_000, Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000)) : type === 'datadog' ? Infinity : 3 * 3_600_000; };
/** What a source of alerts is called on the map, the Pollers page and in its notes. */
const alertTitle = (type: string | undefined) => (type === 'datadog' ? 'Datadog' : 'Alertmanager');

/** A firing alert as its finding keeps it: what a pushed source knows again after a restart. */
function alertOf(f: Finding): Alert | undefined {
  const d = f.data as { alert?: unknown; severity?: unknown; labels?: unknown; annotations?: unknown; fingerprint?: unknown; since?: unknown };
  if (typeof d.alert !== 'string' || typeof d.fingerprint !== 'string') return undefined;
  const labels = { ...(d.labels && typeof d.labels === 'object' ? d.labels as Record<string, string> : {}), alertname: d.alert, ...(typeof d.severity === 'string' && d.severity ? { severity: d.severity } : {}) };
  const dd = f.data as { provider?: unknown; ddState?: unknown; priority?: unknown; monitorId?: unknown; link?: unknown };
  const more = dd.provider === 'datadog' ? {
    provider: 'datadog' as const, ...(typeof dd.link === 'string' ? { link: dd.link } : {}),
    extra: { ...(typeof dd.ddState === 'string' ? { state: dd.ddState } : {}), ...(typeof dd.priority === 'string' ? { priority: dd.priority } : {}), ...(typeof dd.monitorId === 'string' ? { monitor_id: dd.monitorId } : {}) },
  } : undefined;
  return { fingerprint: d.fingerprint, labels: { ...labels, ...(more?.extra ?? {}) }, annotations: d.annotations && typeof d.annotations === 'object' ? d.annotations as Record<string, string> : {}, ...(typeof d.since === 'string' ? { startsAt: d.since } : {}),
    ...(more ? { provider: more.provider, ...(more.link ? { link: more.link } : {}) } : {}) };
}

export interface SourceReaderOptions {
  store: StateStore; catalogue: () => Catalogue; workspace: string; kube?: KubeApi; now?: () => number; everyMs?: number;
  /** The Pollers page: one component per Source; every object read is settled by code, none goes to the model. */
  pollers?: PollerSink;
  /** The address and sign-in of an alertmanager-auth credential (from its stored connection); core only. */
  alertmanager?: (credential: string, usedFor: string) => AlertmanagerAuth;
  /** The site and keys of a datadog-auth credential (from its stored connection); core only. */
  datadog?: (credential: string, usedFor: string) => DatadogAuth;
  fetch?: AmFetch;
  /** DOP_POLLERS=external: sources a poller pod reads are not read here, unless the hub says core runs them (no pod). */
  pollerHub?: { inline(group: 'intakes' | 'sources', id?: string): boolean };
  /** Other clusters joined through the DOP Cluster Agent: an operator source with `agent` reads the clusters it names there. */
  clusters?: { has(name: string): boolean; kube(name: string, who?: { by: string }, quiet?: boolean): KubeApi };
  /** The knowledge of this profile: Ward's score of each cluster becomes a fact on that cluster. */
  know?: () => KnowledgeStore | undefined;
  /** The name of the cluster core runs in, for the score history and the knowledge (DOP_CLUSTER_NAME); default this-cluster. */
  ownCluster?: string;
}

/** One cluster an operator source reads through the DOP Cluster Agent, as it was last read. */
interface RemoteRead { at: number; ok: boolean; lists?: Lists; error?: string; points: MapPoint[] }
/** The node of the knowledge tree of a cluster name. */
const clusterNode = (name: string) => `cluster:${name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'cluster'}`;
/** A Ward score is written to the history when it changes, else at most once an hour. */
const SCORE_EVERY_MS = 3_600_000;

/** One source as a poller pod gets it: what to list (its own service account) or which Alertmanager to ask, and how often. */
export interface RemoteSource {
  /** Its Pollers id, `source:<name>`. */
  id: string;
  source: string;
  everyMs: number;
  /** Changes when the source's settings change: the pod reads again at once. */
  mark: string;
  kube?: { title: string; group: string; version: string; plurals: string[]; optional?: string[] };
  /** The address and sign-in (from its stored connection): only a poller token gets it. */
  alertmanager?: AlertmanagerAuth;
}

/** Can a poller pod read this source? An Alertmanager core asks, or an operator in the cluster (not SKT's machine reports: they are in the store). */
export const remoteable = (spec: Source['spec']): boolean => (spec.type === 'alertmanager' ? !pushed(spec) : OPERATORS.some((o) => o.type === spec.type) && !!spec.inCluster && !spec.machines);

/** List every object of an operator's kinds (all pages). An optional kind this version lacks stays out. */
export async function listOperator(kube: KubeApi, op: Pick<OperatorInfo, 'title' | 'group' | 'version' | 'plurals' | 'optional'>, who = 'core'): Promise<Lists> {
  const out: Lists = {};
  for (const p of op.plurals) {
    const items: Obj[] = [];
    let cont = '';
    let absent = false;
    do {
      const r = await kube.get(`/apis/${op.group}/${op.version}/${p}?limit=500${cont ? `&continue=${encodeURIComponent(cont)}` : ''}`);
      // an optional kind this version lacks (or core may not read) stays out: "none" would be a claim
      if ((r.status === 404 || r.status === 403) && op.optional?.includes(p)) { absent = true; break; }
      if (r.status === 404) throw new Error(`${op.title} is not installed in this cluster`);
      if (r.status === 403) throw new Error(`${who} may not read ${p}.${op.group}: apply the output of "dop operators access"`);
      if (r.status !== 200) throw new Error(`the Kubernetes API answered ${r.status} for ${p}`);
      const b = r.body as { items?: Obj[]; metadata?: { continue?: string } };
      items.push(...(b.items ?? []));
      cont = b.metadata?.continue ?? '';
    } while (cont);
    if (!absent) out[p] = items;
  }
  return out;
}

/** At most this many objects of one source come in one push from a poller pod. */
const MAX_PUSHED_OBJECTS = 20_000;

/** Resolved alerts are kept 30 days, then forgotten. */
const KEEP_RESOLVED_MS = 30 * 86_400_000;
/** A firing alert's finding is written again at most every five minutes when nothing in it changed. */
const REWRITE_MS = 5 * 60_000;
const durMs = (d: string | undefined, dflt: number) => { const m = /^(\d+)(s|m|h)$/.exec(d ?? ''); return m ? Math.max(15_000, Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h']) : dflt; };

export class SourceReader {
  private readonly states = new Map<string, SourceState>();
  private next = 0;
  private nextMachines = 0;
  /** Run now (SPEC §11.1.2): sources read at the next tick whatever their interval. */
  private readonly forced = new Set<string>();
  /** What the last cluster read of an SKT source with machines found, kept between two cluster reads. */
  private readonly clusterPoints = new Map<string, MapPoint[]>();
  private seen = '';
  /** What the last read of each source listed, by plural: the dashboards are made from it (dashboards.ts). */
  private readonly listed = new Map<string, { at: number; lists: Lists }>();
  /** When each Alertmanager source is read next, and the hosts it had alerts on (for the map). */
  private readonly amNext = new Map<string, number>();
  private readonly amHosts = new Map<string, Map<string, Seen>>();
  /** What each pushed Alertmanager source has firing (kept until a resolved push), and when its last webhook came. */
  private readonly amPushed = new Map<string, Map<string, Alert>>();
  private readonly amPushAt = new Map<string, number>();
  /** The address each polled Alertmanager source was last read at (its own UI is linked from its dashboard). */
  private readonly amUrl = new Map<string, string>();
  /** Datadog sources: the ETag cache of the last read, and how many reads failed in a row (they slow the next down). */
  private readonly ddCache = new Map<string, DdCache>();
  private readonly ddFails = new Map<string, number>();
  /** What each operator source last read in other clusters, through their agents: source → cluster → read. */
  private readonly remote = new Map<string, Map<string, RemoteRead>>();
  /** The last Ward score written to the history, and the last fact about it, by source and cluster. */
  private readonly scoreAt = new Map<string, { at: number; sig: string }>();
  private readonly factSig = new Map<string, string>();
  /** Since when this core takes machine reports: while it was down none could come, so a silence counts from here. */
  private readonly upSince: number;
  constructor(private readonly o: SourceReaderOptions) { this.upSince = this.now(); }

  /** The cluster core runs in, by name (facts, the score history). */
  get ownCluster(): string { return this.o.ownCluster || 'this-cluster'; }

  /** Every cluster's objects of a source as last read: the own cluster (no `cluster`) and those read through their agents. */
  clusterObjects(source: string): { cluster?: string; at: number; lists: Lists }[] {
    const out: { cluster?: string; at: number; lists: Lists }[] = [];
    const own = this.listed.get(source);
    if (own) out.push({ at: own.at, lists: own.lists });
    for (const [cluster, x] of this.remote.get(source) ?? []) if (x.lists) out.push({ cluster, at: x.at, lists: x.lists });
    return out;
  }

  /** The clusters a source reads through agents, and how the last read of each went. */
  remoteClusters(source: string): { cluster: string; ok: boolean; at: number; error?: string }[] {
    return [...(this.remote.get(source) ?? [])].map(([cluster, x]) => ({ cluster, ok: x.ok, at: x.at, ...(x.error ? { error: x.error } : {}) }));
  }

  private now(): number { return (this.o.now ?? Date.now)(); }
  state(source: string): SourceState | undefined { return this.states.get(source); }
  /** The address a polled Alertmanager source was last read at (by core or for a poller pod); never its sign-in. */
  alertmanagerUrl(source: string): string | undefined { return this.amUrl.get(source); }
  /** The objects of a source as last read, or undefined when its cluster was never read. */
  objects(source: string): { at: number; lists: Lists } | undefined { return this.listed.get(source); }
  /** The store and workspace this reader writes to (for the machines' history). */
  get store(): StateStore { return this.o.store; }
  get workspace(): string { return this.o.workspace; }

  private async lists(op: OperatorInfo): Promise<Lists> {
    if (!this.o.kube) throw new Error('core does not run in a Kubernetes cluster, or its pod has no service account token');
    return listOperator(this.o.kube, op);
  }

  /** Is this source read by a poller pod now (DOP_POLLERS=external, and a pod is there)? */
  private external(name: string, spec: Source['spec']): boolean {
    return !!this.o.pollerHub && remoteable(spec) && !this.o.pollerHub.inline('sources', `source:${name}`);
  }

  /** The sources a poller pod may read for core: on, and of a kind it can read. Alertmanager sign-ins included. */
  remoteSources(): RemoteSource[] {
    const out: RemoteSource[] = [];
    for (const e of this.o.catalogue().operatorsOf(this.o.workspace).filter((x) => x.kind === 'Source')) {
      const spec = (e.resource as Source).spec;
      if (this.o.catalogue().isOff(e) || !remoteable(spec)) continue;
      const mark = JSON.stringify(spec);
      if (spec.type === 'alertmanager') {
        const cfg = spec.alertmanager ?? {};
        let am: AlertmanagerAuth | undefined;
        try {
          if (spec.credential) am = this.o.alertmanager?.(spec.credential, `source ${e.name}`);
          else if (cfg.url) am = { url: cfg.url };
        } catch { am = undefined; }
        // no address or no stored connection yet: core reads it itself and shows why it cannot
        if (!am) continue;
        this.amUrl.set(e.name, am.url);
        out.push({ id: `source:${e.name}`, source: e.name, everyMs: durMs(cfg.pollEvery, 60_000), mark, alertmanager: am });
      } else {
        const op = OPERATORS.find((x) => x.type === spec.type)!;
        out.push({ id: `source:${e.name}`, source: e.name, everyMs: this.o.everyMs ?? 5 * 60_000, mark, kube: { title: op.title, group: op.group, version: op.version, plurals: op.plurals, ...(op.optional ? { optional: op.optional } : {}) } });
      }
    }
    return out;
  }

  /** A source a poller pod may push for: on, and of a kind it reads. */
  private remoteSpec(name: string): Source['spec'] {
    const e = this.o.catalogue().operatorsOf(this.o.workspace).find((x) => x.kind === 'Source' && x.name === name);
    const spec = (e?.resource as Source | undefined)?.spec;
    if (!e || !spec || !remoteable(spec)) throw new PushRefused('unknown', `no source "${name}" a poller pod reads`);
    if (this.o.catalogue().isOff(e)) throw new PushRefused('off', `source ${name} is off`);
    return spec;
  }

  /** The objects a poller pod listed for an operator source: judged here exactly as a read of core. */
  takeLists(name: string, raw: unknown, ms?: number): { objects: number; findings: number } {
    const spec = this.remoteSpec(name);
    const op = OPERATORS.find((x) => x.type === spec.type)!;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('lists: one list of objects per kind');
    const l: Lists = {};
    let n = 0;
    for (const p of op.plurals) {
      const v = (raw as Record<string, unknown>)[p];
      if (v === undefined && op.optional?.includes(p)) continue;
      if (!Array.isArray(v)) throw new Error(`lists: no list of ${p}`);
      n += v.length;
      if (n > MAX_PUSHED_OBJECTS) throw new Error(`lists: more than ${MAX_PUSHED_OBJECTS} objects`);
      l[p] = v.filter((x): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x));
    }
    const st = this.applyLists(name, op, l, this.now() - (ms ?? 0));
    return { objects: st.objects, findings: st.findings };
  }

  /** The firing alerts a poller pod read from an Alertmanager (its API answer, checked again here). */
  takeAlerts(name: string, raw: unknown, ms?: number): { firing: number } {
    const spec = this.remoteSpec(name);
    const st = this.applyAlerts(name, spec, parseAlerts(raw), this.now() - (ms ?? 0));
    return { firing: st.firing ?? 0 };
  }

  /** A read of a poller pod that failed: its findings stay, the Pollers page and the map say why. */
  takeError(name: string, error: string, ms?: number): void {
    const spec = this.remoteSpec(name);
    const t0 = this.now() - (ms ?? 0);
    if (spec.type === 'alertmanager') this.alertsFailed(name, error, t0);
    else this.listsFailed(name, OPERATORS.find((x) => x.type === spec.type)!, { name, spec }, error, t0);
  }

  /** Is it installed here? undefined when core cannot tell. */
  async installed(type: OperatorType): Promise<boolean | undefined> {
    const op = OPERATORS.find((x) => x.type === type)!;
    if (!this.o.kube) return undefined;
    try { const s = (await this.o.kube.get(`/apis/${op.group}/${op.version}`)).status; return s === 200 ? true : s === 404 ? false : undefined; } catch { return undefined; }
  }

  /** Read every source that is on, every five minutes (reports of machines every minute), and at once after a switch. Findings that are gone are closed. */
  async tick(): Promise<string[]> {
    const entries = this.o.catalogue().operatorsOf(this.o.workspace).filter((e) => e.kind === 'Source');
    const sources = entries.map((e) => ({ name: e.name, spec: (e.resource as Source).spec, off: this.o.catalogue().isOff(e) }));
    this.o.pollers?.replaceGroup('sources', entries.map((e) => {
      const spec = (e.resource as Source).spec;
      const op = OPERATORS.find((x) => x.type === spec.type);
      const amr = alertSource(spec);
      const dd = spec.type === 'datadog';
      const push = pushed(spec);
      const who = alertTitle(spec.type);
      return {
        id: `source:${e.name}`, name: `${amr ? who : op?.title ?? spec.type} ${e.name}`,
        service: push ? `${who} webhook` : dd ? 'Datadog monitors API' : amr ? 'Alertmanager API' : spec.machines ? (spec.inCluster ? 'skt-agent reports and Kubernetes API' : 'skt-agent reports')
          : op?.agent && spec.clusters?.length ? (spec.inCluster ? 'Kubernetes API and DOP Cluster Agent' : 'DOP Cluster Agent') : 'Kubernetes API',
        kind: 'operator-read' as const, unit: amr ? 'alert' : 'object', everyMs: push ? null : amr ? durMs(alertCfg(spec).pollEvery, 60_000) : spec.machines ? 60_000 : this.o.everyMs ?? 5 * 60_000,
        ...(push ? { every: `pushed by ${who}` } : {}),
        link: { href: `#config/Source/${encodeURIComponent(e.name)}${e.workspace ? '' : '/shared'}`, label: `Source ${e.name}` }, perRun: 'look' as const, perItem: 'object' as const,
        does: dd
          ? `${push ? 'Takes the notifications Datadog\'s Webhooks integration posts' : 'Reads the monitors in Alert, Warn or No Data from Datadog'}, keeps those its match and exclude rules let through, and makes each monitor (each group of a multi-alert one) a finding in Improve and a point on the Fleet map. A monitor that recovers is marked resolved, and opens again when it triggers again. Read-only: nothing is muted or changed in Datadog.`
          : amr
          ? 'Reads the alerts that fire now from Alertmanager, keeps those its match and exclude rules let through, and makes each one a finding in Improve and a point on the Fleet map. An alert that stops firing is marked resolved, and opens again when it fires again.'
          : `Reads the objects of ${op?.title ?? spec.type} (${op ? op.plurals.join(', ') : 'its resources'})${spec.machines ? ' and the reports its agents on plain machines send' : ''}, and turns what is wrong into findings in Improve and points on the Fleet map. A finding that is gone is closed.`,
        saves: amr ? 'Alerts are sorted, deduplicated and resolved by code; no alert is read by a model to decide whether it is new.' : 'Code reads and judges the objects by fixed rules; no object is summarised for a model to look at.',
        calls: dd ? (push ? [] : [{ method: 'GET', path: '/api/v1/monitor?group_states=alert,warn,no data&with_downtimes=true&page=<n>&page_size=200', note: 'every look, all pages; If-None-Match when the answer had an ETag; waits while the rate limit says so' }])
          : amr ? [{ method: 'GET', path: '/api/v2/alerts?active=true&silenced=false&inhibited=false', note: 'every look' }] : [
          ...(op && spec.inCluster ? op.plurals.map((p) => ({ method: 'GET', path: `/apis/${op.group}/${op.version}/${p}?limit=500`, note: 'every read, all pages' })) : []),
          ...(spec.machines ? [{ method: 'SQL', path: 'the last report of every machine in the store', note: 'skt-agent sends them to core; nothing is asked' }] : []),
          ...(op?.agent ? (spec.clusters ?? []).flatMap((c) => op.plurals.map((p) => ({ method: 'GET', path: `/apis/${op.group}/${op.version}/${p}?limit=500`, note: `in cluster ${c}, through its DOP Cluster Agent` }))) : []),
        ],
        // a pushed source has nothing to ask; the others are read at the next tick (or by their pod, at its next heartbeat)
        ...(push ? {} : { runNow: () => { this.forced.add(e.name); } }),
        state: () => {
          const now = this.o.catalogue().operatorsOf(this.o.workspace).find((x) => x.kind === 'Source' && x.name === e.name);
          if (!now || this.o.catalogue().isOff(now)) return { on: false, why: 'switched off in Settings' };
          const sp = (now.resource as Source).spec;
          if (!alertSource(sp) && !sp.inCluster && !sp.machines && !(operatorOf(sp.type)?.agent && sp.clusters?.length)) return { on: false, why: 'not read: only operators in the cluster core runs in can be read (inCluster: true)' };
          const st = this.states.get(e.name);
          if (st?.stale) return { on: true, why: st.stale, warn: true };
          return st && !st.ok ? { on: true, why: st.note ?? 'the last read failed' } : { on: true };
        },
      };
    }));
    const mark = JSON.stringify(sources);
    const changed = mark !== this.seen;
    const due = changed || this.now() >= this.next;
    const machinesDue = due || this.now() >= this.nextMachines;
    // a pushed source reads nothing: each tick only says whether its pushes stopped, and forgets old resolved alerts
    for (const s of sources) if (!s.off && pushed(s.spec)) this.pushState(s.name, s.spec, true);
    // Run now: these are read in this tick whatever their interval
    const forced = new Set([...this.forced].filter((n) => sources.some((s) => s.name === n && !s.off)));
    this.forced.clear();
    const am = sources.filter((s) => !s.off && alertSource(s.spec) && !pushed(s.spec) && (changed || forced.has(s.name) || this.now() >= (this.amNext.get(s.name) ?? 0)));
    const forcedRead = sources.some((s) => forced.has(s.name) && !alertSource(s.spec));
    if (!machinesDue && !am.length && !forcedRead) return [];
    this.seen = mark;
    const errors: string[] = [];
    const { store, workspace } = this.o;
    for (const gone of [...this.states.keys()].filter((n) => !sources.some((s) => s.name === n && !s.off))) { this.states.delete(gone); this.remote.delete(gone); this.amNext.delete(gone); this.amHosts.delete(gone); this.amPushed.delete(gone); this.amPushAt.delete(gone); this.amUrl.delete(gone); this.listed.delete(gone); this.ddCache.delete(gone); this.ddFails.delete(gone); }
    if (changed) {
      // an Alertmanager source that is off or gone takes its open and resolved alerts with it; filed ones stay
      const amLive = new Set(sources.filter((s) => !s.off && alertSource(s.spec)).map((s) => s.name));
      // a changed source reads afresh: no 304 on the old settings, no slow-down for old failures
      for (const s of sources) { this.ddCache.delete(s.name); this.ddFails.delete(s.name); }
      for (const f of [...store.listFindings({ workspace, status: 'open' }), ...store.listFindings({ workspace, status: 'resolved' })]) if (f.kind === 'alert' && !amLive.has(String(f.data.source))) store.closeFinding(f.id);
    }
    for (const s of am) await (s.spec.type === 'datadog' ? this.readDatadog(s.name, s.spec, errors) : this.readAlertmanager(s.name, s.spec, errors));
    if (!machinesDue && !forcedRead) return errors;
    if (due) this.next = this.now() + (this.o.everyMs ?? 5 * 60_000);
    if (machinesDue) this.nextMachines = this.now() + 60_000;
    const viaAgent = (spec: Source['spec']) => !!operatorOf(spec.type)?.agent && !!spec.clusters?.length;
    const live = new Set(sources.filter((s) => !s.off && (s.spec.inCluster || s.spec.machines || viaAgent(s.spec))).map((s) => s.name));
    // a source that is off or gone takes its open findings with it
    for (const f of store.listFindings({ workspace, status: 'open' })) if (f.kind === 'source' && !live.has(String(f.data.source))) store.closeFinding(f.id);
    for (const s of sources) {
      if (s.off || alertSource(s.spec)) continue;
      const op = OPERATORS.find((x) => x.type === s.spec.type);
      const go = due || forced.has(s.name);
      if (!machinesDue && !go) continue;
      if (!go && !s.spec.machines) continue;
      if (op?.type === 'skt' && s.spec.machines) { await this.readMachines(s.name, s.spec, go, errors); continue; }
      if (op && !s.spec.inCluster && viaAgent(s.spec)) continue;   // read below, through the agents only
      if (!op || !s.spec.inCluster) { this.states.set(s.name, { ok: false, at: this.now(), objects: 0, findings: 0, note: 'not read yet: only operators in the cluster core runs in can be read (inCluster: true)', points: op ? unreadClusters(s) : [] }); continue; }
      if (this.external(s.name, s.spec)) continue;
      const before = this.states.get(s.name);
      const t0 = this.now();
      try {
        this.applyLists(s.name, op, await this.lists(op), t0);
      } catch (e) {
        const note = (e as Error).message;
        this.listsFailed(s.name, op, s, note, t0);
        if (before?.note !== note) errors.push(`${s.name}: ${note}`);
      }
    }
    // FinOps and Ward in other clusters: through the DOP Cluster Agent of each cluster the source names
    for (const s of sources) {
      const op = operatorOf(s.spec.type);
      if (s.off || !(due || forced.has(s.name)) || !op?.agent || !viaAgent(s.spec)) continue;
      await this.readRemote(s.name, s.spec, op, errors);
      this.mergeRemote(s.name, s.spec);
      if (s.spec.type === 'finops') this.placement(s.name);
    }
    return errors;
  }

  /** Each cluster a source names, through its agent: findings of that cluster, its points, its objects for the dashboards. */
  private async readRemote(name: string, spec: Source['spec'], op: OperatorInfo, errors: string[]): Promise<void> {
    const hub = this.o.clusters;
    const named = spec.clusters ?? [];
    let r = this.remote.get(name);
    if (!r) { r = new Map(); this.remote.set(name, r); }
    for (const gone of [...r.keys()].filter((c) => !named.includes(c))) {
      r.delete(gone);
      for (const f of this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' })) if (f.kind === 'source' && f.data.source === name && f.data.cluster === gone) this.o.store.closeFinding(f.id);
    }
    for (const c of named) {
      const before = r.get(c);
      if (!hub || !hub.has(c)) {
        const why = hub ? `no cluster ${c} is joined through the DOP Cluster Agent (Settings → Infrastructure → Servers & clusters → + Add cluster)` : 'this devops-operator reads no other cluster (DOP_CLUSTER_AGENTS=off)';
        r.set(c, { at: this.now(), ok: false, error: why, ...(before?.lists ? { lists: before.lists } : {}), points: [unread(name, op.type, c, why)] });
        if (before?.error !== why) errors.push(`${name} (${c}): ${why}`);
        continue;
      }
      try {
        const l = await listOperator(hub.kube(c, { by: 'core' }, true), op, `the DOP Cluster Agent of ${c}`);
        this.writeFindings(name, READ[op.type](l, c), c);
        const note = setup(op.type, l);
        r.set(c, { at: this.now(), ok: true, lists: l, ...(note ? { error: note } : {}), points: pointsOf(op.type, name, l, this.now(), c) });
        if (op.type === 'ward') this.securityRead(name, c, l);
        if (op.type === 'finops') this.costRead(name, c, l);
      } catch (e) {
        let note = (e as Error).message;
        if (/not on the agent's list/.test(note)) note += ': update the DOP Cluster Agent of this cluster to 0.1.1 or later';
        // a failed look keeps the findings and the objects last read
        r.set(c, { at: this.now(), ok: false, error: note, ...(before?.lists ? { lists: before.lists } : {}), points: [unread(name, op.type, c, note)] });
        if (before?.error !== note) errors.push(`${name} (${c}): ${note}`);
      }
    }
  }

  /** The points of the clusters read through agents (or grey with why), and kubeconfig clusters not read. */
  private otherPoints(name: string, s: { name: string; spec: Source['spec'] }): MapPoint[] {
    const r = this.remote.get(name);
    const agent = !!operatorOf(s.spec.type)?.agent;
    return [...(agent && r ? [...r.values()].flatMap((x) => x.points) : []), ...unreadClusters(s, agent && r ? (c) => r.has(c) : undefined)];
  }

  /** FinOps across the clusters of one source: the cheapest place for new work (dop's reading, $0), or none. */
  private placement(name: string): void {
    const { store, workspace } = this.o;
    const read = this.clusterObjects(name).flatMap((x) => { const c = mainCost(x.lists as never); return c ? [{ cluster: x.cluster ?? this.ownCluster, cost: c }] : []; });
    const found = finopsPlacement(read);
    const key = `source:${name}:placement`;
    if (found) { store.upsertFinding({ ...found, workspace, kind: 'source', key, data: { ...found.data, source: name } }); return; }
    const have = store.listFindings({ workspace }).find((f) => f.key === key);
    if (have && have.status === 'open') store.closeFinding(have.id);
  }

  /** The state of a source after its agents' clusters were read: alone, or next to its own cluster's. */
  private mergeRemote(name: string, spec: Source['spec']): void {
    const reads = [...(this.remote.get(name)?.entries() ?? [])];
    const points = this.otherPoints(name, { name, spec });
    const bad = reads.find(([, x]) => !x.ok);
    const why = reads.find(([, x]) => x.error);
    const note = why ? `${why[0]}: ${why[1].error}` : undefined;
    const objects = reads.reduce((n, [, x]) => n + (x.ok && x.lists ? Object.values(x.lists).reduce((a, y) => a + y.length, 0) : 0), 0);
    if (spec.inCluster) {
      const own = this.states.get(name);
      if (own) this.states.set(name, { ...own, points: [...(own.points ?? []).filter((p) => p.cluster === 'own' || p.cluster === 'unread:own'), ...points], ...(!own.note && note ? { note } : {}) });
      return;
    }
    const findings = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((f) => f.kind === 'source' && f.data.source === name).length;
    const before = this.states.get(name);
    const st: SourceState = { ok: reads.some(([, x]) => x.ok), at: this.now(), objects, findings, ...(note ? { note } : {}), points };
    this.states.set(name, st);
    if (!before || before.findings !== st.findings || before.ok !== st.ok) this.o.store.audit({ actor: 'core', kind: 'source.read', data: { workspace: this.o.workspace, source: name, objects, findings, clusters: reads.map(([c]) => c) } });
    this.o.pollers?.report(`source:${name}`, bad && !st.ok ? { ok: false, error: note ?? 'not read' } : { ok: true, read: objects, byCode: objects });
  }

  /** Findings of one source in one cluster (undefined: the own one): Ward's keep when they changed; gone ones close. */
  private writeFindings(name: string, found: Found[], cluster: string | undefined): void {
    const { store, workspace } = this.o;
    const now = this.now();
    const have = new Map(store.listFindings({ workspace }).filter((f) => f.kind === 'source' && f.data.source === name).map((f) => [f.key, f]));
    const keys = new Set<string>();
    for (const f of found) {
      const key = `source:${name}:${f.key}`;
      keys.add(key);
      store.upsertFinding({ ...f, workspace, kind: 'source', key, data: stampChange({ ...f.data, source: name }, have.get(key), now) });
    }
    for (const f of have.values()) if (f.status === 'open' && !keys.has(f.key) && (f.data.cluster ?? undefined) === cluster) store.closeFinding(f.id);
  }

  /** Ward's score of a cluster: into the history (changed, or hourly) and into the knowledge as a fact on the cluster. */
  private securityRead(source: string, cluster: string | undefined, l: Lists): void {
    const s = securityOf(l);
    if (!s) return;
    const cl = cluster ?? this.ownCluster;
    const k = `${source}\0${cl}`;
    const sig = JSON.stringify([s.score, s.counts.critical, s.counts.high, s.counts.medium, s.counts.low, s.counts.info, s.checks]);
    const now = this.now();
    const last = this.scoreAt.get(k);
    if (!last || last.sig !== sig || now - last.at >= SCORE_EVERY_MS) {
      this.scoreAt.set(k, { at: now, sig });
      this.o.store.audit({ actor: 'core', kind: 'source.score', data: { workspace: this.o.workspace, source, cluster: cl, ...(cluster ? {} : { own: true }), score: s.score, counts: s.counts, checks: s.checks } });
    }
    const know = this.o.know?.();
    if (!know || s.score === null || this.factSig.get(k) === sig) return;
    const node = clusterNode(cl);
    const text = securityFact(cl, s, now);
    const lead = `Security score of cluster ${cl} is `;
    const plain = (t: string) => t.replace(/ \(Ward Operator, [^)]*\)/, '');
    try {
      const old = know.listFacts({ nodes: [node], status: ['confirmed'], limit: 200 }).find((f) => f.text.startsWith(lead));
      if (!old || plain(old.text) !== plain(text)) know.addFact({ node, text, status: 'confirmed', source: { kind: 'import', by: `source:${source}`, note: 'Ward Operator score, read by code' }, ...(old ? { replaces: old.id } : {}) });
      this.factSig.set(k, sig);
    } catch { /* the knowledge is a convenience: the score stays in the history */ }
  }

  /** FinOps' monthly cost of a cluster into the history (changed by more than a cent, or hourly): the trend of its tile. */
  private costRead(source: string, cluster: string | undefined, l: Lists): void {
    const c = mainCost(l);
    if (!c) return;
    const cl = cluster ?? this.ownCluster;
    const k = `cost\0${source}\0${cl}`;
    const sig = JSON.stringify([c.currency, c.monthly.total.toFixed(2), c.monthly.idle.toFixed(2)]);
    const now = this.now();
    const last = this.scoreAt.get(k);
    if (last && last.sig === sig && now - last.at < SCORE_EVERY_MS) return;
    this.scoreAt.set(k, { at: now, sig });
    this.o.store.audit({ actor: 'core', kind: 'source.cost', data: { workspace: this.o.workspace, source, cluster: cl, ...(cluster ? {} : { own: true }), currency: c.currency, monthly: c.monthly.total, idle: c.monthly.idle, priced: c.priced } });
  }

  /** What a read of an operator's objects found: findings, the map, the state. */
  private applyLists(name: string, op: OperatorInfo, l: Lists, t0: number): SourceState {
    const { store, workspace } = this.o;
    const s = { name, spec: (this.o.catalogue().operatorsOf(workspace).find((x) => x.kind === 'Source' && x.name === name)?.resource as Source | undefined)?.spec ?? ({ type: op.type } as Source['spec']) };
    const before = this.states.get(name);
    this.listed.set(name, { at: this.now(), lists: l });
    const found = READ[op.type](l);
    this.writeFindings(name, found, undefined);
    if (op.type === 'ward') this.securityRead(name, undefined, l);
    if (op.type === 'finops') this.costRead(name, undefined, l);
    const note = setup(op.type, l);
    const st = { ok: true, at: this.now(), objects: Object.values(l).reduce((n, x) => n + x.length, 0), findings: found.length, ...(note ? { note } : {}), points: [...pointsOf(op.type, name, l, this.now()), ...this.otherPoints(name, s)] };
    this.states.set(name, st);
    if (!before || before.findings !== st.findings || !before.ok) store.audit({ actor: 'core', kind: 'source.read', data: { workspace, source: name, objects: st.objects, findings: st.findings } });
    this.o.pollers?.report(`source:${name}`, { ok: true, read: st.objects, byCode: st.objects, ms: this.now() - t0 });
    return st;
  }

  /** A read that failed: its old findings stay, a failed look says nothing about them. */
  private listsFailed(name: string, op: OperatorInfo, s: { name: string; spec: Source['spec'] }, note: string, t0: number): void {
    const before = this.states.get(name);
    this.o.pollers?.report(`source:${name}`, { ok: false, error: note, ms: this.now() - t0 });
    this.states.set(name, { ok: false, at: this.now(), objects: 0, findings: before?.findings ?? 0, note, points: [unread(name, op.type, 'own', note), ...this.otherPoints(name, s)] });
  }

  /** The alert findings of one Alertmanager source, by key. */
  private alertFindings(name: string): Map<string, Finding> {
    return new Map(this.o.store.listFindings({ workspace: this.o.workspace }).filter((f) => f.kind === 'alert' && f.data.source === name).map((f) => [f.key, f]));
  }

  /** A firing alert: its finding is new, reopened, or written again (at most every five minutes when nothing changed). */
  private fire(name: string, a: Alert, have: Map<string, Finding>, now: number): void {
    const { store, workspace } = this.o;
    const f = alertFinding(name, a);
    const key = `alert:${name}:${f.key}`;
    const cur = have.get(key);
    const same = cur && cur.status !== 'resolved' && cur.data.state === 'firing' && cur.title === f.title && cur.figure === f.figure && cur.proposal === f.proposal && JSON.stringify(cur.data) === JSON.stringify(f.data);
    if (same && now - cur.last < REWRITE_MS) return;
    const r = store.upsertFinding({ workspace, kind: 'alert', key, title: f.title, figure: f.figure, data: f.data, proposal: f.proposal, hours: null });
    have.set(key, r.finding);
    if (r.change === 'new' || r.change === 'reopened' || (cur && cur.data.state !== 'firing')) store.audit({ actor: 'core', kind: 'source.alert', data: { workspace, source: name, alert: f.data.alert, fingerprint: a.fingerprint, ...(f.data.host ? { host: f.data.host } : {}), change: r.change === 'new' ? 'firing' : 'firing again' } });
  }

  /** An alert that stopped firing: an open finding becomes resolved; a filed or dismissed one keeps its status. */
  private settle(name: string, f: Finding, now: number): void {
    const { store, workspace } = this.o;
    store.resolveFinding(f.id, { ...f.data, state: 'resolved', resolvedAt: new Date(now).toISOString() });
    store.audit({ actor: 'core', kind: 'source.alert', data: { workspace, source: name, alert: f.data.alert, fingerprint: f.data.fingerprint, ...(f.data.host ? { host: f.data.host } : {}), change: 'resolved' } });
  }

  /** The firing alerts of a pushed source; after a restart they come back from its findings. */
  private pushedAlerts(name: string): Map<string, Alert> {
    let m = this.amPushed.get(name);
    if (!m) {
      m = new Map();
      for (const f of this.alertFindings(name).values()) if (f.data.state === 'firing') { const a = alertOf(f); if (a) m.set(a.fingerprint, a); }
      this.amPushed.set(name, m);
    }
    return m;
  }

  /** When the last webhook came; after a restart, the last good run on the Pollers page. */
  pushedAt(name: string): number | undefined {
    const at = this.amPushAt.get(name);
    if (at !== undefined) return at;
    const last = this.o.store.pollerStats(new Date(this.now()).toISOString().slice(0, 10)).find((c) => c.component === `source:${name}`)?.last;
    return last?.ok ? last.at : undefined;
  }

  /**
   * A webhook of a pushed Alertmanager source (receive: true), parsed already: each alert goes through the same mapping as a
   * polled one. A webhook only says what changed in its group, so a firing alert stays firing until a resolved push says
   * otherwise; alerts of other groups are not touched. match and exclude apply as when polled.
   */
  receive(name: string, alerts: PushedAlert[], type: 'alertmanager' | 'datadog' = 'alertmanager'): { firing: number; resolved: number; left: number } {
    const e = this.o.catalogue().operatorsOf(this.o.workspace).find((x) => x.kind === 'Source' && x.name === name);
    const spec = (e?.resource as Source | undefined)?.spec;
    if (!e || !spec || !pushed(spec) || spec.type !== type) throw new PushRefused('unknown', `no ${type} source "${name}" with receive: true`);
    if (this.o.catalogue().isOff(e)) throw new PushRefused('off', `source ${name} is off`);
    const now = this.now();
    const cfg = alertCfg(spec);
    const pass = new Set(filterAlerts(alerts.map((x) => x.alert), { ...(cfg.match ? { match: cfg.match } : {}), ...(cfg.exclude ? { exclude: cfg.exclude } : {}) }));
    const live = this.pushedAlerts(name);
    const have = this.alertFindings(name);
    let firing = 0, resolved = 0;
    for (const p of alerts) {
      if (!pass.has(p.alert)) continue;
      const key = `alert:${name}:${p.alert.fingerprint}`;
      if (p.status === 'firing') { this.fire(name, p.alert, have, now); live.set(p.alert.fingerprint, p.alert); firing++; continue; }
      live.delete(p.alert.fingerprint);
      resolved++;
      const f = have.get(key);
      if (f && f.data.state === 'firing') { this.settle(name, f, now); have.delete(key); }
    }
    this.amPushAt.set(name, now);
    // every alert pushed is settled by code (finding, map point or left out by match/exclude); none goes to the model
    this.o.pollers?.report(`source:${name}`, { ok: true, read: alerts.length, byCode: alerts.length });
    this.pushState(name, spec, false);
    return { firing, resolved, left: alerts.length - firing - resolved };
  }

  /** A webhook core could not read (not JSON, not version 4): the Pollers row shows it; findings stay as they are. */
  pushFailed(name: string, why: string): void { this.o.pollers?.report(`source:${name}`, { ok: false, error: why }); }

  /** The state of a pushed source: its firing alerts on the map, and stale when no push came for longer than staleAfter. */
  private pushState(name: string, spec: Source['spec'], sweep: boolean): void {
    const cfg = alertCfg(spec);
    const now = this.now();
    if (sweep) for (const f of this.alertFindings(name).values()) if (f.status === 'resolved' && f.data.state !== 'firing' && now - f.last > KEEP_RESOLVED_MS) this.o.store.closeFinding(f.id);
    const at = this.pushedAt(name);
    const live = [...this.pushedAlerts(name).values()];
    const hosts = this.amHosts.get(name) ?? new Map<string, Seen>();
    this.amHosts.set(name, hosts);
    // stale says the pipe may be broken, not that the alerts are over: nothing is resolved for it
    const stale = at === undefined ? `no push yet: point the webhook of ${spec.type === 'datadog' ? 'Datadog (its Webhooks integration)' : 'the Alertmanager'} at this source` : now - at > staleMs(cfg, spec.type) ? `no push since ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : undefined;
    this.states.set(name, { ok: true, at: at ?? now, objects: live.length, findings: live.length, firing: live.length, points: alertPoints(name, live, hosts, now, undefined, spec.type === 'datadog' ? 'datadog' : 'alertmanager'), ...(at !== undefined ? { pushedAt: at } : {}), ...(stale ? { stale } : {}) });
  }

  /**
   * An Alertmanager: its firing alerts become findings (one per fingerprint) and points on the map (one per host).
   * An alert that stopped firing resolves its finding; firing again reopens it. A failed read changes no finding.
   */
  private async readAlertmanager(name: string, spec: Source['spec'], errors: string[]): Promise<void> {
    const now = this.now();
    const cfg: NonNullable<Source['spec']['alertmanager']> = spec.alertmanager ?? {};
    this.amNext.set(name, now + durMs(cfg.pollEvery, 60_000));
    if (this.external(name, spec)) return;
    const before = this.states.get(name);
    try {
      let auth: AlertmanagerAuth;
      if (spec.credential) {
        if (!this.o.alertmanager) throw new Error('this core has no connections to read the credential from');
        auth = this.o.alertmanager(spec.credential, `source ${name}`);
      } else if (cfg.url) auth = { url: cfg.url };
      else throw new Error('no address: set credential (an alertmanager-auth Credential) or alertmanager.url');
      this.amUrl.set(name, auth.url);
      this.applyAlerts(name, spec, await fetchAlerts(this.o.fetch ?? ((u, i) => fetch(u, i)), auth), now);
    } catch (e) {
      // its findings stay as they are: a failed look says nothing about the alerts
      const note = (e as Error).message;
      this.alertsFailed(name, note, now);
      if (before?.note !== note) errors.push(`${name}: ${note}`);
    }
  }

  /**
   * Datadog: its monitors in Alert, Warn or No Data become findings exactly as an Alertmanager's alerts (one per monitor
   * and group). Polite to its API: an ETag answer is asked again with If-None-Match, the rate-limit headers decide the
   * next call when no calls are left, and failed reads slow down (twice the interval each time, at most 15 minutes).
   * A failed read changes no finding.
   */
  private async readDatadog(name: string, spec: Source['spec'], errors: string[]): Promise<void> {
    const now = this.now();
    const cfg = spec.datadog ?? {};
    const every = durMs(cfg.pollEvery, 60_000);
    this.amNext.set(name, now + every);
    const before = this.states.get(name);
    try {
      if (!spec.credential) throw new Error('no sign-in: set credential (a datadog-auth Credential), or receive: true for the webhook');
      if (!this.o.datadog) throw new Error('this core has no connections to read the credential from');
      const auth = this.o.datadog(spec.credential, `source ${name}`);
      const r = await fetchMonitors(this.o.fetch ?? ((u, i) => fetch(u, i)), auth, { states: (cfg.states ?? []) as DatadogState[], ...(cfg.monitorTags?.length ? { monitorTags: cfg.monitorTags } : {}), cache: this.ddCache.get(name), now: () => this.now() });
      this.ddCache.set(name, r.cache);
      this.ddFails.delete(name);
      if (r.waitUntil && r.waitUntil > this.now() + every) this.amNext.set(name, r.waitUntil);
      this.applyAlerts(name, spec, r.alerts, now);
      if (r.notModified) { const st = this.states.get(name); if (st) st.note = [st.note, 'unchanged since the last read (304)'].filter(Boolean).join('; '); }
    } catch (e) {
      const note = (e as Error).message;
      const fails = (this.ddFails.get(name) ?? 0) + 1;
      this.ddFails.set(name, fails);
      // a rate limit names its time; any other failure waits twice as long each time, at most 15 minutes (refused keys: 15 at once)
      const wait = e instanceof DatadogRateLimited ? Math.max(e.until - this.now(), every) : e instanceof DatadogRefused ? Math.max(every, 15 * 60_000) : Math.min(every * 2 ** (fails - 1), Math.max(every, 15 * 60_000));
      this.amNext.set(name, this.now() + wait);
      this.alertsFailed(name, note, now, 'datadog');
      if (before?.note !== note) errors.push(`${name}: ${note}`);
    }
  }

  /** The firing alerts read from an Alertmanager (here or by a poller pod): findings, the map, the state. */
  private applyAlerts(name: string, spec: Source['spec'], all: Alert[], t0: number): SourceState {
    const { store, workspace } = this.o;
    const now = this.now();
    const cfg = alertCfg(spec);
    const before = this.states.get(name);
    const alerts = filterAlerts(all, { ...(cfg.match ? { match: cfg.match } : {}), ...(cfg.exclude ? { exclude: cfg.exclude } : {}) });
    const have = this.alertFindings(name);
    const firing = new Set<string>();
    for (const a of alerts) {
      const key = `alert:${name}:${a.fingerprint}`;
      if (firing.has(key)) continue;
      firing.add(key);
      this.fire(name, a, have, now);
    }
    for (const [key, f] of have) {
      if (firing.has(key)) continue;
      if (f.data.state === 'firing') this.settle(name, f, now);
      else if (f.status === 'resolved' && now - f.last > KEEP_RESOLVED_MS) store.closeFinding(f.id);
    }
    const hosts = this.amHosts.get(name) ?? new Map<string, Seen>();
    this.amHosts.set(name, hosts);
    const st: SourceState = { ok: true, at: now, objects: all.length, findings: firing.size, firing: firing.size, points: alertPoints(name, alerts, hosts, now, undefined, spec.type === 'datadog' ? 'datadog' : 'alertmanager'),
      ...(all.length > alerts.length ? { note: `${all.length - alerts.length} of ${all.length} firing alerts left out by match and exclude` } : {}) };
    this.states.set(name, st);
    if (!before || before.findings !== st.findings || !before.ok) store.audit({ actor: 'core', kind: 'source.read', data: { workspace, source: name, objects: st.objects, findings: st.findings } });
    // every alert read is settled by code (finding, map point or left out by match/exclude); none goes to the model
    this.o.pollers?.report(`source:${name}`, { ok: true, read: all.length, byCode: all.length, ms: this.now() - t0 });
    return st;
  }

  /** A read of an Alertmanager that failed: its findings stay, the map shows it grey with the reason. */
  private alertsFailed(name: string, note: string, t0: number, type?: string): void {
    const before = this.states.get(name);
    const label = { id: `${name}:cluster:alertmanager`, name, cluster: `unread:alertmanager:${name}`, clusterLabel: `${alertTitle(type)} ${name}`, kind: 'cluster' as const, operator: 'alertmanager' as const, state: 'unread' as const };
    this.o.pollers?.report(`source:${name}`, { ok: false, error: note, ms: this.now() - t0 });
    this.states.set(name, { ok: false, at: this.now(), objects: 0, findings: before?.findings ?? 0, note, points: [{ ...label, facts: [['Why it is grey', note]] }] });
  }

  /** The machines of an SKT source as they last reported, every minute. */
  machines(source: string): Machine[] {
    const now = this.now();
    return this.o.store.listMachines(this.o.workspace, source).map((x) => ({ ...storedMachine(x.node, x.report), at: x.at, ...(now - Math.max(x.at, this.upSince) > STALE_MS ? { stale: true } : {}) }));
  }

  /** SKT from the reports of its machines, and from its objects too when it also runs in this cluster (every five minutes). */
  private async readMachines(name: string, spec: Source['spec'], due: boolean, errors: string[]): Promise<void> {
    const { store, workspace } = this.o;
    const before = this.states.get(name);
    const mine = (key: string) => /:(symptoms|disabled|kept|silent)$/.test(key);
    const t = this.now();
    try {
      const machines = this.machines(name);
      const found = machineFindings(machines);
      let cluster = { objects: before?.objects ?? 0, findings: (before?.findings ?? 0) - (before?.machines ? machineFindings(before.machines).length : 0), note: before?.note };
      const fresh = spec.inCluster && (due || !before?.ok);
      if (fresh) {
        try {
          const l = await this.lists(OPERATORS.find((x) => x.type === 'skt')!);
          this.listed.set(name, { at: this.now(), lists: l });
          const k = kernel(l);
          found.push(...k);
          cluster = { objects: Object.values(l).reduce((n, x) => n + x.length, 0), findings: k.length, note: setup('skt', l) };
          this.clusterPoints.set(name, pointsOf('skt', name, l, this.now()));
        } catch (e) { cluster = { objects: 0, findings: 0, note: `machines read; the cluster not: ${(e as Error).message}` }; this.clusterPoints.set(name, [unread(name, 'skt', 'own', (e as Error).message)]); }
      }
      if (!spec.inCluster) cluster = { objects: 0, findings: 0, note: undefined };
      const keys = new Set<string>();
      for (const f of found) {
        const key = `source:${name}:${f.key}`;
        keys.add(key);
        store.upsertFinding({ ...f, workspace, kind: 'source', key, data: { ...f.data, source: name } });
      }
      // between two cluster reads only the findings of the machines are known again
      // a machine that reports again: its silence is resolved, not deleted, so the next silence reopens the same finding
      // (and its ticket or draft) instead of making a new one; a resolved silence is forgotten after 30 days
      for (const f of store.listFindings({ workspace, status: 'open' })) {
        if (f.kind !== 'source' || f.data.source !== name || keys.has(f.key) || !(fresh || !spec.inCluster || mine(f.key))) continue;
        if (f.key.endsWith(':silent')) store.resolveFinding(f.id, { ...f.data, state: 'resolved', resolvedAt: new Date(t).toISOString() });
        else store.closeFinding(f.id);
      }
      for (const f of store.listFindings({ workspace, status: 'resolved' })) if (f.kind === 'source' && f.data.source === name && f.key.endsWith(':silent') && !keys.has(f.key) && f.last < t - KEEP_RESOLVED_MS) store.closeFinding(f.id);
      const note = cluster.note ?? (machines.length ? undefined : 'no machine has reported yet: give one a token (dop admin api machine add) and set report: in its skt-agent configuration');
      const points = [...machinePoints(name, machines), ...(spec.inCluster ? this.clusterPoints.get(name) ?? [] : []), ...unreadClusters({ name, spec })];
      const st: SourceState = { ok: true, at: this.now(), objects: cluster.objects, findings: machineFindings(machines).length + Math.max(0, cluster.findings), machines, points, ...(note ? { note } : {}) };
      this.states.set(name, st);
      if (!before || before.findings !== st.findings || !before.ok) store.audit({ actor: 'core', kind: 'source.read', data: { workspace, source: name, machines: machines.length, objects: st.objects, findings: st.findings } });
      const read = machines.length + (fresh ? cluster.objects : 0);
      this.o.pollers?.report(`source:${name}`, { ok: true, read, byCode: read });
    } catch (e) {
      const note = (e as Error).message;
      this.o.pollers?.report(`source:${name}`, { ok: false, error: note });
      this.states.set(name, { ok: false, at: this.now(), objects: 0, findings: before?.findings ?? 0, note, ...(before?.machines ? { machines: before.machines } : {}) });
      if (before?.note !== note) errors.push(`${name}: ${note}`);
    }
  }
}
