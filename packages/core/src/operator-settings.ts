import { HOME_NAMESPACE } from './operators.js';
/**
 * The settings of our other operators (SPEC §5.11.2): the objects that configure each one, shown as they are, and a
 * change to one of them proposed as a cluster change (SPEC §5.10.11). Core never writes here: a change becomes a
 * task with one W1 step that a second person approves; core then sends it (dry run first) with its service account,
 * only into a namespace the kubernetes ToolServer's `changes` allow. Without `changes` the page shows what would be
 * applied, and nothing more.
 *
 * SKT on plain machines keeps its settings in a file on each machine (/etc/skt/config.yaml): shown read-only, from
 * what the machine reports; there is no path to write it.
 */
import { decideSettingsChange } from '@devops-operator/policy';
import { parseOne, toYaml, type ToolServer } from '@devops-operator/resources';
import type { ClusterChange, Tier } from '@devops-operator/state';
import { changeServer } from './cluster-changes.js';
import type { KubeApi } from './k8s.js';
import { OPERATORS, type Lists, type Machine, type OperatorType } from './operators.js';

export interface SettingsKind { type: OperatorType; kind: string; plural: string; editable: boolean; note: string }

export const SETTINGS_KINDS: SettingsKind[] = [
  { type: 'skt', kind: 'TuningPolicy', plural: 'tuningpolicies', editable: true, note: 'One pool of nodes: its mode, the parameters SKT may change, the canary and the guard that rolls a change back.' },
  { type: 'alert', kind: 'AlertScope', plural: 'alertscopes', editable: true, note: 'One Prometheus (and its Alertmanager): where the rules come from and the thresholds of each verdict.' },
  { type: 'alert', kind: 'AlertRule', plural: 'alertrules', editable: false, note: 'Alert Operator writes each AlertRule from a PrometheusRule. Change the PrometheusRule where it is kept (its repository), not here.' },
  { type: 'subnet', kind: 'NetworkScope', plural: 'networkscopes', editable: true, note: 'The cloud accounts and regions Subnet Operator reads, and the tags it expects.' },
  { type: 'finops', kind: 'CostReport', plural: 'costreports', editable: false, note: 'What FinOps Operator reports and how often: the period, the sampling interval and how cost is grouped (team, service). Shown read-only: change it where its manifest is kept.' },
  { type: 'finops', kind: 'PriceBook', plural: 'pricebooks', editable: false, note: 'Prices of nodes FinOps cannot price itself (bare metal, VMs, rented servers), the currency and the USD rate. Shown read-only: prices change through their repository.' },
  { type: 'ward', kind: 'SecurityReport', plural: 'securityreports', editable: false, note: 'Ward writes one report, "cluster": the score and the counts. It has no settings here; checks are switched with annotations on the objects (ward.hypersurgery.dev/ignore).' },
];
const READ_ONLY_SHOWN = 50;
const MAX_SPEC = 64 * 1024;

interface Obj { metadata?: { name?: string; namespace?: string; uid?: string; generation?: number }; spec?: Record<string, unknown> }

export interface SettingsObject { kind: string; plural: string; name: string; namespace: string | null; editable: boolean; uid: string; generation: number; spec: Record<string, unknown>; yaml: string }
export interface ChangesState { on: boolean; server?: string; why: string }
export interface SettingsView {
  type: OperatorType;
  kinds: { kind: string; plural: string; editable: boolean; note: string; count: number | null; shown: number }[];
  objects: SettingsObject[];
  changes: ChangesState;
  /** SKT on plain machines: their settings file, read-only. */
  machines: { node: string; mode: string; disabled: boolean; file: string; note: string }[];
  /** When the objects were listed; null when the cluster was not read. */
  at: number | null;
  /** SKT: the parameters a TuningPolicy may allow, with what the nodes and machines run now. */
  params?: SktParamInfo[];
}

export type SktGroup = 'network' | 'cpu' | 'memory' | 'disk' | 'files';
export const SKT_GROUPS: { id: SktGroup; name: string }[] = [
  { id: 'network', name: 'Network' }, { id: 'cpu', name: 'CPU and interrupts' }, { id: 'memory', name: 'Memory' }, { id: 'disk', name: 'Disk' }, { id: 'files', name: 'Files and processes' },
];
/**
 * The parameters SKT can tune (its tier A catalogue plus the disk and memory keys of the machine agent): what each
 * does, the kernel's usual default, and how much can go wrong when it is set badly. `def` is the upstream default;
 * "by RAM" and the like when the kernel works it out per machine.
 */
export const SKT_PARAMS: { key: string; group: SktGroup; meaning: string; def: string; risk: 'low' | 'medium' | 'high' }[] = [
  { key: 'net.core.somaxconn', group: 'network', meaning: 'Longest accept queue of a listening socket', def: '4096', risk: 'low' },
  { key: 'net.ipv4.tcp_max_syn_backlog', group: 'network', meaning: 'Half-open connections kept while the handshake runs', def: 'by RAM (128–1024)', risk: 'low' },
  { key: 'net.netfilter.nf_conntrack_max', group: 'network', meaning: 'Connections the firewall can track at once', def: 'by RAM', risk: 'medium' },
  { key: 'net.ipv4.ip_local_port_range', group: 'network', meaning: 'Ports for outgoing connections', def: '32768 60999', risk: 'medium' },
  { key: 'net.ipv4.tcp_tw_reuse', group: 'network', meaning: 'Reuse TIME_WAIT sockets for new outgoing connections', def: '2', risk: 'low' },
  { key: 'net.ipv4.tcp_rmem', group: 'network', meaning: 'TCP receive buffer: min, default, max (bytes)', def: '4096 131072 6291456', risk: 'medium' },
  { key: 'net.ipv4.tcp_wmem', group: 'network', meaning: 'TCP send buffer: min, default, max (bytes)', def: '4096 16384 4194304', risk: 'medium' },
  { key: 'net.ipv4.tcp_mem', group: 'network', meaning: 'Memory all TCP sockets may use (pages: low, pressure, high)', def: 'by RAM', risk: 'high' },
  { key: 'net.core.rmem_max', group: 'network', meaning: 'Largest receive buffer a socket may ask for', def: '212992', risk: 'low' },
  { key: 'net.core.wmem_max', group: 'network', meaning: 'Largest send buffer a socket may ask for', def: '212992', risk: 'low' },
  { key: 'net.ipv4.tcp_slow_start_after_idle', group: 'network', meaning: 'Start slow again after a connection was idle', def: '1', risk: 'low' },
  { key: 'net.ipv4.tcp_congestion_control', group: 'network', meaning: 'How TCP reacts to loss and delay (cubic, bbr)', def: 'cubic', risk: 'medium' },
  { key: 'net.core.default_qdisc', group: 'network', meaning: 'Queueing discipline of new network devices', def: 'pfifo_fast', risk: 'medium' },
  { key: 'net.core.netdev_max_backlog', group: 'cpu', meaning: 'Packets queued per CPU before the kernel drops them', def: '1000', risk: 'low' },
  { key: 'net.core.netdev_budget', group: 'cpu', meaning: 'Packets one softirq round may handle', def: '300', risk: 'low' },
  { key: 'net.core.netdev_budget_usecs', group: 'cpu', meaning: 'Time one softirq round may take (µs)', def: '2000', risk: 'low' },
  { key: 'vm.dirty_background_bytes', group: 'memory', meaning: 'Dirty pages before writing back starts in the background', def: '0 (10% of RAM)', risk: 'medium' },
  { key: 'vm.dirty_bytes', group: 'memory', meaning: 'Dirty pages before a writing process must wait', def: '0 (20% of RAM)', risk: 'high' },
  { key: 'vm.min_free_kbytes', group: 'memory', meaning: 'Memory the kernel keeps free for itself', def: 'by RAM', risk: 'high' },
  { key: 'vm.max_map_count', group: 'memory', meaning: 'Memory map areas one process may have', def: '65530', risk: 'low' },
  { key: 'queue/scheduler', group: 'disk', meaning: 'I/O scheduler of the disk', def: 'mq-deadline or none', risk: 'medium' },
  { key: 'queue/read_ahead_kb', group: 'disk', meaning: 'How far the disk reads ahead (KiB)', def: '128', risk: 'low' },
  { key: 'queue/nr_requests', group: 'disk', meaning: 'Requests queued per disk queue', def: 'by device', risk: 'low' },
  { key: 'fs.inotify.max_user_watches', group: 'files', meaning: 'Files one user may watch for changes', def: 'by RAM (8192+)', risk: 'low' },
  { key: 'fs.inotify.max_user_instances', group: 'files', meaning: 'Change watchers one user may open', def: '128', risk: 'low' },
  { key: 'fs.file-max', group: 'files', meaning: 'Open files on the whole machine', def: 'by RAM', risk: 'low' },
  { key: 'kernel.pid_max', group: 'files', meaning: 'Highest process id: processes and threads at once', def: '32768', risk: 'low' },
];
export interface SktParamInfo {
  key: string; group: SktGroup; meaning: string; def: string; risk: 'low' | 'medium' | 'high';
  /** What the nodes and machines run now where SKT set it: the most common value, on how many of them. */
  now: { value: string; on: number; of: number } | null;
  /** The value before SKT changed it, from a node's snapshot or a machine's report. */
  original: string | null;
  /** The newest value a detector recommends, and why. */
  proposed: { value: string; why: string } | null;
}

type Rec = Record<string, unknown>;
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter((x): x is Rec => !!x && typeof x === 'object') : []);
/** A key as the agents report it, for the catalogue: without `sysctl:` and without the disk (`block/vda/queue/x` → `queue/x`). */
export const sktKey = (k: string) => k.replace(/^(sysctl|sysfs):/, '').replace(/^block\/[^/]+\/(queue\/)/, '$1');

function sktParams(lists: Lists | undefined, machines: Machine[]): SktParamInfo[] {
  const nts = (lists?.nodetuningstates ?? []) as { status?: Rec }[];
  const of = nts.length + machines.length;
  return SKT_PARAMS.map((p) => {
    const vals: string[] = [];
    let original: string | null = null, proposed: SktParamInfo['proposed'] = null;
    for (const n of nts) {
      const st = (n.status ?? {}) as Rec;
      const a = recs(st.applied).find((x) => sktKey(String(x.key ?? '')) === p.key);
      if (a) vals.push(String(a.value ?? ''));
      const o = recs(st.snapshot).find((x) => sktKey(String(x.key ?? '')) === p.key);
      if (o && original === null) original = String(o.original ?? '');
      const r = recs(st.recommendations).find((x) => sktKey(String(x.key ?? '')) === p.key);
      if (r && !proposed) proposed = { value: String(r.to ?? ''), why: String(r.reason ?? '') };
    }
    for (const m of machines) {
      const hd = m.held.find((x) => sktKey(x.key) === p.key);
      if (hd?.value !== undefined) vals.push(hd.value);
      if (hd?.original !== undefined && original === null) original = hd.original;
      const sg = m.suggested.find((x) => sktKey(x.key) === p.key);
      if (sg && !proposed) proposed = { value: sg.to, why: sg.reason };
    }
    const count = new Map<string, number>();
    for (const v of vals) count.set(v, (count.get(v) ?? 0) + 1);
    const top = [...count].sort((a, b) => b[1] - a[1])[0];
    return { ...p, now: top ? { value: top[0], on: top[1], of } : null, original, proposed };
  });
}

/** Whether this profile may make cluster changes at all, and through which kubernetes ToolServer. */
export function changesState(servers: Record<string, ToolServer['spec']>): ChangesState {
  try {
    const [server] = changeServer(servers);
    return { on: true, server, why: `changes go through the kubernetes tool server ${server}, as approved steps` };
  } catch (e) {
    const m = (e as Error).message;
    return { on: false, why: /no kubernetes tool server allows/.test(m) ? 'changes are off for this cluster: no kubernetes tool server has spec.changes' : m };
  }
}

export function settingsView(type: OperatorType, listed: { at: number; lists: Lists } | undefined, servers: Record<string, ToolServer['spec']>, machines: Machine[] = []): SettingsView {
  const kinds = SETTINGS_KINDS.filter((k) => k.type === type);
  const objects: SettingsObject[] = [];
  const out: SettingsView['kinds'] = [];
  for (const k of kinds) {
    const items = (listed?.lists[k.plural] as Obj[] | undefined);
    const shown = items ? (k.editable ? items : items.slice(0, READ_ONLY_SHOWN)) : [];
    out.push({ kind: k.kind, plural: k.plural, editable: k.editable, note: k.note, count: items ? items.length : null, shown: shown.length });
    for (const o of shown) {
      const spec = (o.spec && typeof o.spec === 'object' ? o.spec : {}) as Record<string, unknown>;
      objects.push({ kind: k.kind, plural: k.plural, name: o.metadata?.name ?? '?', namespace: o.metadata?.namespace ?? null, editable: k.editable, uid: o.metadata?.uid ?? '', generation: o.metadata?.generation ?? 0, spec, yaml: toYaml(spec) });
    }
  }
  return {
    type, kinds: out, objects, changes: changesState(servers), at: listed?.at ?? null, ...(type === 'skt' ? { params: sktParams(listed?.lists, machines) } : {}),
    machines: type === 'skt' ? machines.map((m) => ({ node: m.node, mode: m.disabled ? 'switched off' : m.mode, disabled: m.disabled, file: '/etc/skt/config.yaml',
      note: `Edit /etc/skt/config.yaml on ${m.node} (mode, allow, bounds, guard) and restart skt-agent there; devops-operator only reads what the machine reports and never writes to it.` })) : [],
  };
}

// ---------------------------------------------------------------- what would change
type Flat = Map<string, string>;
function flatten(v: unknown, path: string, out: Flat): Flat {
  if (Array.isArray(v)) {
    if (v.every((x) => x === null || typeof x !== 'object')) out.set(path, JSON.stringify(v));
    else v.forEach((x, i) => flatten(x, `${path}[${i}]`, out));
  } else if (v && typeof v === 'object') {
    const e = Object.entries(v as Record<string, unknown>);
    if (!e.length) out.set(path, '{}');
    for (const [k, x] of e) flatten(x, path ? `${path}.${k}` : k, out);
  } else if (v !== undefined) out.set(path, JSON.stringify(v));
  return out;
}
const shownValue = (s: string) => (s.length > 120 ? `${s.slice(0, 117)}...` : s);

/** What changes from one spec to the other, one line per field: `spec.mode: "observe" → "canary"`; lists of values item by item. */
export function specDiff(before: unknown, after: unknown): string[] {
  const a = flatten(before, 'spec', new Map()), b = flatten(after, 'spec', new Map());
  const out: string[] = [];
  for (const k of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(k), y = b.get(k);
    if (x === y) continue;
    const xs = x?.startsWith('[') ? JSON.parse(x) as unknown[] : undefined, ys = y?.startsWith('[') ? JSON.parse(y) as unknown[] : undefined;
    if (xs && ys) {
      for (const v of ys) if (!xs.some((z) => JSON.stringify(z) === JSON.stringify(v))) out.push(`${k}: + ${shownValue(JSON.stringify(v))}`);
      for (const v of xs) if (!ys.some((z) => JSON.stringify(z) === JSON.stringify(v))) out.push(`${k}: − ${shownValue(JSON.stringify(v))}`);
      if (!out.some((l) => l.startsWith(`${k}:`))) out.push(`${k}: order ${shownValue(x!)} → ${shownValue(y!)}`);
    } else out.push(`${k}: ${x === undefined ? '(not set)' : shownValue(x)} → ${y === undefined ? '(removed)' : shownValue(y)}`);
  }
  return out;
}

/** What a person may write in the spec of each kind: the fields with a fixed set of values, checked before anything else. */
function checkSpec(kind: string, spec: Record<string, unknown>): string | undefined {
  const one = (path: string, v: unknown, ok: string[]) => (v === undefined || ok.includes(v as string) ? undefined : `${path} is one of ${ok.join(', ')}`);
  if (kind === 'TuningPolicy') {
    const canary = (spec.canary ?? {}) as Record<string, unknown>;
    return one('spec.mode', spec.mode, ['observe', 'canary', 'rollout']) ?? one('spec.approval', spec.approval, ['manual', 'auto'])
      ?? (spec.allow !== undefined && (!Array.isArray(spec.allow) || spec.allow.some((x) => typeof x !== 'string')) ? 'spec.allow is a list of parameter keys' : undefined)
      ?? (['nodes', 'percent'].some((k) => canary[k] !== undefined && (!Number.isInteger(canary[k]) || (canary[k] as number) < 0)) ? 'spec.canary.nodes and spec.canary.percent are whole numbers' : undefined)
      ?? (spec.nodeSelector === undefined ? 'spec.nodeSelector is required: the pool this policy is for' : undefined);
  }
  if (kind === 'AlertScope') return spec.prometheus === undefined ? 'spec.prometheus is required: the Prometheus the rules are read from' : undefined;
  return undefined;
}

export interface SettingsPlan {
  kind: string; name: string; namespace: string | null;
  /** One line per field that changes; empty when nothing would. */
  diff: string[];
  before: string; after: string;
  tier: Tier;
  changes: ChangesState;
  /** Whether it may become a proposal now; when not, why. */
  allowed: boolean; reason: string;
  /** The step a proposal would carry (when allowed). */
  change?: ClusterChange;
}

/**
 * Check a new spec for one of the operator's objects against what was last read, and say what would change. Nothing
 * is sent anywhere. `spec` is the whole new spec, or `yaml` its text.
 */
export function planSettings(o: { type: OperatorType; listed: { at: number; lists: Lists } | undefined; servers: Record<string, ToolServer['spec']>; kind: string; name: string; namespace?: string | null; spec?: unknown; yaml?: string }): SettingsPlan {
  const k = SETTINGS_KINDS.find((x) => x.type === o.type && x.kind === o.kind);
  if (!k) throw new Error(`${o.kind} is not a setting of this operator`);
  if (!k.editable) throw new Error(k.note);
  if (!o.listed) throw new Error('its cluster has not been read yet: nothing to change');
  const cur = (o.listed.lists[k.plural] as Obj[] | undefined ?? []).find((x) => x.metadata?.name === o.name && (x.metadata?.namespace ?? null) === (o.namespace ?? null));
  if (!cur) throw new Error(`no ${k.kind} ${o.namespace ? `${o.namespace}/` : ''}${o.name} in what was last read`);
  let spec = o.spec;
  if (o.yaml !== undefined) {
    const p = parseOne(o.yaml);
    if (p.error) throw new Error(p.error);
    spec = p.doc;
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('the spec is a mapping of its fields');
  if (JSON.stringify(spec).length > MAX_SPEC) throw new Error('the spec is larger than 64 KiB');
  const bad = checkSpec(k.kind, spec as Record<string, unknown>);
  if (bad) throw new Error(bad);
  const before = (cur.spec ?? {}) as Record<string, unknown>;
  const diff = specDiff(before, spec);
  const op = OPERATORS.find((x) => x.type === o.type)!;
  const ruleNs = cur.metadata?.namespace ?? op.namespace;
  const changes = changesState(o.servers);
  const base = { kind: k.kind, name: o.name, namespace: cur.metadata?.namespace ?? null, diff, before: toYaml(before), after: toYaml(spec), tier: 'W1' as Tier, changes };
  if (!diff.length) return { ...base, allowed: false, reason: 'nothing would change' };
  if (!changes.on) return { ...base, allowed: false, reason: `${changes.why}. This is what would be applied; nothing was written.` };
  const d = decideSettingsChange(o.servers[changes.server!]!.changes, ruleNs);
  if (!d.ok) return { ...base, allowed: false, reason: `${d.reason}. This is what would be applied; nothing was written.` };
  const path = `/apis/${op.group}/${op.version}/${cur.metadata?.namespace ? `namespaces/${cur.metadata.namespace}/` : ''}${k.plural}/${o.name}`;
  const change: ClusterChange = {
    action: 'operator-settings', server: changes.server!, kind: k.kind.toLowerCase() as ClusterChange['kind'], namespace: ruleNs, name: o.name, env: d.env,
    diff: [`${k.kind} ${o.name}: the spec is replaced (${diff.length} ${diff.length === 1 ? 'field' : 'fields'})`, ...diff], ask: true,
    settings: { path, uid: cur.metadata?.uid ?? '', generation: cur.metadata?.generation ?? 0, spec: spec as Record<string, unknown> },
  };
  return { ...base, tier: d.tier, allowed: true, reason: d.reason, change };
}

/** Send an approved settings change: checked again, the same object at the same generation, a dry run, then for real. */
export async function makeSettingsChange(kube: KubeApi | undefined, spec: ToolServer['spec'] | undefined, c: ClusterChange, dryRunOnly: boolean): Promise<{ ok: boolean; dryRun: boolean; text: string; sent: { path: string; type: 'json'; body: unknown } }> {
  if (!spec || spec.type !== 'kubernetes') throw new Error(`the kubernetes tool server ${c.server} is gone`);
  const d = decideSettingsChange(spec.changes, c.namespace);
  if (!d.ok) throw new Error(d.reason);
  if (!kube?.jsonPatch) throw new Error('core does not run in a Kubernetes cluster, or its pod has no service account token');
  const s = c.settings!;
  const r = await kube.get(s.path);
  if (r.status === 404) throw new Error(`${c.kind} ${c.name} is gone`);
  if (r.status === 403) throw new Error(`core may not read ${c.kind} ${c.name}: apply the output of "dop operators access settings"`);
  if (r.status !== 200) throw new Error(`the Kubernetes API answered ${r.status}`);
  const m = ((r.body ?? {}) as Obj).metadata ?? {};
  if (m.uid !== s.uid) throw new Error(`${c.kind} ${c.name} was deleted and made again since the change was proposed: propose it again`);
  if (m.generation !== s.generation) throw new Error(`the spec of ${c.kind} ${c.name} changed since the change was proposed: propose it again`);
  // `test`: the very object and spec that were approved, not whatever is there now
  const sent = { path: s.path, type: 'json' as const, body: [{ op: 'test', path: '/metadata/uid', value: s.uid }, { op: 'test', path: '/metadata/generation', value: s.generation }, { op: 'replace', path: '/spec', value: s.spec }] };
  const send = async (dry: boolean) => {
    const x = await kube.jsonPatch!(`${s.path}${dry ? '?dryRun=All' : ''}`, sent.body);
    const said = (x.body as { message?: string } | undefined)?.message;
    if (x.status === 403) throw new Error(`core may not change ${c.kind} ${c.name}: apply the output of "dop operators access settings"`);
    if (x.status < 200 || x.status > 299) throw new Error(`the Kubernetes API ${dry ? 'refused the dry run' : 'refused the change'} (${x.status})${said ? `: ${said}` : ''}`);
  };
  await send(true);
  if (dryRunOnly) return { ok: true, dryRun: true, sent, text: `dry-run: the API accepted it, nothing was written. ${c.diff.join('; ')}` };
  await send(false);
  return { ok: true, dryRun: false, sent, text: `changed: ${c.diff.join('; ')}` };
}

/** The rights for settings changes: get and patch on the three kinds, nothing else. */
export function settingsChangesManifest(serviceAccount = 'dop-core', namespace = HOME_NAMESPACE): string {
  const name = 'dop-operator-settings';
  const rules = OPERATORS.map((o) => [o, SETTINGS_KINDS.filter((k) => k.type === o.type && k.editable).map((k) => k.plural)] as const).filter(([, p]) => p.length)
    .map(([o, p]) => `  - { apiGroups: [${o.group}], resources: [${p.join(', ')}], verbs: [get, patch] }`).join('\n');
  return `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: ${name} }
rules:
${rules}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: ${name} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: ${name} }
subjects: [{ kind: ServiceAccount, name: ${serviceAccount}, namespace: ${namespace} }]
`;
}
