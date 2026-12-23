import { HOME_NAMESPACE } from './operators.js';
/**
 * Reading the cluster core runs in (ToolServer `type: kubernetes`, SPEC §5.10.7): lists, one object, logs and events.
 * Only GET calls, only the kinds below. Secrets and ConfigMaps are not among them, and literal env values are masked, so a
 * password written into a pod does not reach the model. What core may really read is decided by RBAC in the cluster.
 */
import type { AgentTool } from './model.js';
import type { KubeApi } from './k8s.js';

interface Obj { metadata?: { name?: string; namespace?: string; creationTimestamp?: string; annotations?: Record<string, string>; managedFields?: unknown }; spec?: any; status?: any; [k: string]: any }
interface Kind { group: string; version: string; plural: string; namespaced: boolean; row?: (o: Obj) => string }

const conds = (o: Obj, type: string) => ((o.status?.conditions ?? []) as { type: string; status: string }[]).find((c) => c.type === type)?.status;
const images = (o: Obj) => ((o.spec?.template?.spec?.containers ?? []) as { image: string }[]).map((c) => c.image).join(', ');
const pod = (o: Obj) => {
  const cs = (o.status?.containerStatuses ?? []) as { ready: boolean; restartCount: number; state?: any; lastState?: any }[];
  const why = cs.map((c) => c.state?.waiting?.reason ?? c.state?.terminated?.reason).find(Boolean) ?? o.status?.reason;
  const last = cs.map((c) => c.lastState?.terminated?.reason).find(Boolean);
  return `${o.status?.phase ?? '?'}${why ? ` (${why})` : ''}, ready ${cs.filter((c) => c.ready).length}/${o.spec?.containers?.length ?? 0}, restarts ${cs.reduce((n, c) => n + c.restartCount, 0)}${last ? ` (last: ${last})` : ''}, node ${o.spec?.nodeName ?? 'none'}`;
};
const apps = (plural: string, row: (o: Obj) => string): Kind => ({ group: 'apps', version: 'v1', plural, namespaced: true, row });
const core = (plural: string, namespaced: boolean, row?: (o: Obj) => string): Kind => ({ group: '', version: 'v1', plural, namespaced, ...(row ? { row } : {}) });

export const KINDS: Record<string, Kind> = {
  pod: core('pods', true, pod),
  node: core('nodes', false, (o) => `Ready ${conds(o, 'Ready') ?? '?'}${['MemoryPressure', 'DiskPressure', 'PIDPressure'].filter((t) => conds(o, t) === 'True').map((t) => `, ${t}`).join('')}${o.spec?.unschedulable ? ', cordoned' : ''}, cpu ${o.status?.allocatable?.cpu}, memory ${o.status?.allocatable?.memory}, ${o.status?.nodeInfo?.kubeletVersion}`),
  namespace: core('namespaces', false, (o) => o.status?.phase ?? ''),
  service: core('services', true, (o) => `${o.spec?.type}, ${o.spec?.clusterIP}, ports ${((o.spec?.ports ?? []) as { port: number; targetPort: unknown }[]).map((p) => `${p.port}→${String(p.targetPort)}`).join(', ')}`),
  persistentvolumeclaim: core('persistentvolumeclaims', true, (o) => `${o.status?.phase}, ${o.status?.capacity?.storage ?? o.spec?.resources?.requests?.storage ?? '?'}, class ${o.spec?.storageClassName ?? 'default'}`),
  persistentvolume: core('persistentvolumes', false, (o) => `${o.status?.phase}, ${o.spec?.capacity?.storage}, ${o.spec?.claimRef ? `claim ${o.spec.claimRef.namespace}/${o.spec.claimRef.name}` : 'no claim'}`),
  deployment: apps('deployments', (o) => `ready ${o.status?.readyReplicas ?? 0}/${o.spec?.replicas ?? 1}, ${images(o)}`),
  statefulset: apps('statefulsets', (o) => `ready ${o.status?.readyReplicas ?? 0}/${o.spec?.replicas ?? 1}, ${images(o)}`),
  daemonset: apps('daemonsets', (o) => `ready ${o.status?.numberReady ?? 0}/${o.status?.desiredNumberScheduled ?? 0}, ${images(o)}`),
  replicaset: apps('replicasets', (o) => `ready ${o.status?.readyReplicas ?? 0}/${o.spec?.replicas ?? 1}, ${images(o)}`),
  job: { group: 'batch', version: 'v1', plural: 'jobs', namespaced: true, row: (o) => `succeeded ${o.status?.succeeded ?? 0}, failed ${o.status?.failed ?? 0}, active ${o.status?.active ?? 0}` },
  cronjob: { group: 'batch', version: 'v1', plural: 'cronjobs', namespaced: true, row: (o) => `${o.spec?.schedule}${o.spec?.suspend ? ', suspended' : ''}, last ${o.status?.lastScheduleTime ?? 'never'}` },
  ingress: { group: 'networking.k8s.io', version: 'v1', plural: 'ingresses', namespaced: true, row: (o) => ((o.spec?.rules ?? []) as { host?: string }[]).map((r) => r.host ?? '*').join(', ') },
  networkpolicy: { group: 'networking.k8s.io', version: 'v1', plural: 'networkpolicies', namespaced: true },
  horizontalpodautoscaler: { group: 'autoscaling', version: 'v2', plural: 'horizontalpodautoscalers', namespaced: true, row: (o) => `${o.status?.currentReplicas ?? '?'} replicas (${o.spec?.minReplicas ?? 1}–${o.spec?.maxReplicas}) of ${o.spec?.scaleTargetRef?.kind}/${o.spec?.scaleTargetRef?.name}` },
  poddisruptionbudget: { group: 'policy', version: 'v1', plural: 'poddisruptionbudgets', namespaced: true, row: (o) => `disruptions allowed ${o.status?.disruptionsAllowed ?? '?'}` },
  podusage: { group: 'metrics.k8s.io', version: 'v1beta1', plural: 'pods', namespaced: true, row: (o) => ((o.containers ?? []) as { name: string; usage: { cpu: string; memory: string } }[]).map((c) => `${c.name}: cpu ${c.usage.cpu}, memory ${c.usage.memory}`).join('; ') },
  nodeusage: { group: 'metrics.k8s.io', version: 'v1beta1', plural: 'nodes', namespaced: false, row: (o) => `cpu ${o.usage?.cpu}, memory ${o.usage?.memory}` },
};

/** The tool names a kubernetes ToolServer may declare. */
export const KUBE_TOOLS = ['list', 'get', 'describe', 'logs', 'events'];

/** The rights these tools need: read, and no Secrets or ConfigMaps. */
export function clusterReaderManifest(serviceAccount = 'dop-core', namespace = HOME_NAMESPACE): string {
  const groups = new Map<string, Set<string>>();
  for (const k of Object.values(KINDS)) groups.set(k.group, (groups.get(k.group) ?? new Set()).add(k.plural));
  groups.get('')!.add('pods/log').add('events');
  const rules = [...groups].map(([g, r]) => `  - { apiGroups: ["${g}"], resources: [${[...r].join(', ')}], verbs: [get, list] }`).join('\n');
  return `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: dop-read-cluster }
rules:
${rules}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: dop-read-cluster }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: dop-read-cluster }
subjects: [{ kind: ServiceAccount, name: ${serviceAccount}, namespace: ${namespace} }]
`;
}

const MAX = 20_000;
const cut = (s: string) => (s.length > MAX ? `${s.slice(0, MAX)}\n… [cut: ${s.length - MAX} more characters; ask for less]` : s);
const NAME = /^[a-z0-9]([-a-z0-9.:]{0,251}[a-z0-9])?$/;

function age(iso: string | undefined, now: number): string {
  const m = Math.floor((now - Date.parse(iso ?? '')) / 60_000);
  return !Number.isFinite(m) ? '?' : m < 60 ? `${m}m` : m < 2880 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

/** An object without noise and without literal env values. */
export function cleanObject(o: Obj): unknown {
  const walk = (x: unknown, key: string): unknown => {
    if (Array.isArray(x)) return x.map((y) => (key === 'env' && y && typeof y === 'object' && 'value' in y ? { ...y, value: '[hidden]' } : walk(y, '')));
    if (!x || typeof x !== 'object') return x;
    return Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'managedFields' && k !== 'kubectl.kubernetes.io/last-applied-configuration')
      .map(([k, y]) => [k, key === 'annotations' && typeof y === 'string' && y.length > 200 ? `${y.slice(0, 200)}…` : walk(y, k)]));
  };
  return walk(o, '');
}

const input = (props: Record<string, string>, required: string[]): AgentTool['schema'] => ({ type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, description]) => [k, { type: 'string' as const, description }])), required, additionalProperties: false });

/** One cluster an agent may read: the own one (core's service account) or another through its DOP Cluster Agent. */
export interface KubeTarget { server: string; label: string; kube?: KubeApi; remote?: boolean }

/**
 * The read tools, for an agent that was granted the kubernetes server `server`. With several `targets` (an agent
 * granted more than one kubernetes server) every tool takes a `cluster` argument naming one of them.
 */
export function kubeTools(o: { server: string; kube?: KubeApi; redact: (s: string) => string; now?: () => number; targets?: KubeTarget[]; remote?: boolean }): AgentTool[] {
  const now = () => (o.now ?? Date.now)();
  const targets: KubeTarget[] = o.targets?.length ? o.targets : [{ server: o.server, label: o.server, ...(o.kube ? { kube: o.kube } : {}), ...(o.remote ? { remote: true } : {}) }];
  const many = targets.length > 1;
  const pickTarget = (i: Record<string, string>) => {
    if (!many) return targets[0]!;
    const t = targets.find((x) => x.label === (i.cluster ?? '').trim());
    if (!t) throw new Error(`name the cluster: one of ${targets.map((x) => x.label).join(', ')}`);
    return t;
  };
  const kindOf = (s: string): Kind => {
    const k = s.trim().toLowerCase();
    const hit = KINDS[k] ?? KINDS[k.replace(/s$/, '')] ?? Object.values(KINDS).find((x) => x.plural === k && x.group !== 'metrics.k8s.io');
    if (!hit) throw new Error(`kind "${s}" cannot be read here (one of ${Object.keys(KINDS).join(', ')})`);
    return hit;
  };
  const safe = (what: string, s: string | undefined) => { if (s !== undefined && s !== '' && !NAME.test(s)) throw new Error(`"${s}" is not a valid ${what}`); return s || undefined; };
  const path = (k: Kind, ns?: string, name?: string) => `${k.group ? `/apis/${k.group}` : '/api'}/${k.version}${k.namespaced && ns ? `/namespaces/${ns}` : ''}/${k.plural}${name ? `/${name}` : ''}`;
  const getOn = async (cur: KubeTarget, p: string) => {
    if (!cur.kube) throw new Error(cur.remote ? `cluster ${cur.label} is not connected through a DOP Cluster Agent` : 'core does not run in a Kubernetes cluster, or its pod has no service account token');
    const r = await cur.kube.get(p);
    const said = (r.body as { message?: string } | undefined)?.message;
    if (r.status === 403) throw new Error(cur.remote ? `the DOP Cluster Agent of ${cur.label} may not read this: its roles do not allow it (it never reads Secrets)` : 'core may not read this: its cluster role does not allow it (dop operators access cluster)');
    if (r.status === 404 && p.startsWith('/apis/metrics.k8s.io/')) throw new Error('current cpu and memory use is not known: the cluster has no metrics-server');
    if (r.status === 404) throw new Error(said ?? 'not found');
    if (r.status !== 200) throw new Error(`the Kubernetes API answered ${r.status}${said ? `: ${said}` : ''}`);
    return r.body;
  };
  const clusterArg = many ? { cluster: `which cluster: ${targets.map((x) => x.label).join(', ')}` } : {};
  type Get = (p: string) => Promise<unknown>;
  const tool = (name: string, description: string, schema: AgentTool['schema'], f: (i: Record<string, string>, get: Get) => Promise<string>): AgentTool => ({
    name: `k8s_${name}`, description: many ? `${description} Several clusters: name one in "cluster".` : description,
    schema: many ? { ...schema, properties: { ...schema.properties, ...Object.fromEntries(Object.entries(clusterArg).map(([k, d]) => [k, { type: 'string' as const, description: d }])) }, required: [...(schema.required ?? []), 'cluster'] } : schema,
    toCall: () => ({ server: o.server, kind: 'mcp', tool: name }),
    run: async (i) => {
      try {
        const t = pickTarget(i as Record<string, string>);
        return { text: cut(o.redact(await f(i as Record<string, string>, (p) => getOn(t, p)))) };
      } catch (e) { return { text: o.redact((e as Error).message), isError: true }; }
    },
  });
  return [
    tool('list', `List objects of one kind with their state, one per line. Kinds: ${Object.keys(KINDS).join(', ')} (podusage and nodeusage give current cpu and memory).`,
      input({ kind: 'the kind, e.g. pod', namespace: 'one namespace; all when left out', labels: 'a label selector, e.g. app=web' }, ['kind']), async (i, get) => {
        const k = kindOf(i.kind!);
        const b = await get(`${path(k, safe('namespace', i.namespace))}?limit=500${i.labels ? `&labelSelector=${encodeURIComponent(i.labels)}` : ''}`) as { items?: Obj[]; metadata?: { continue?: string } };
        const rows = (b.items ?? []).map((x) => `${x.metadata?.namespace ? `${x.metadata.namespace}/` : ''}${x.metadata?.name}: ${k.row ? `${k.row(x)}, ` : ''}age ${age(x.metadata?.creationTimestamp, now())}`);
        return rows.length ? `${rows.length} ${k.plural}${b.metadata?.continue ? ' (there are more: narrow it down)' : ''}\n${rows.join('\n')}` : `no ${k.plural}${i.namespace ? ` in ${i.namespace}` : ''}`;
      }),
    tool('get', 'One object in full, as JSON. Values of environment variables are hidden.',
      input({ kind: 'the kind', name: 'its name', namespace: 'its namespace, for kinds that have one' }, ['kind', 'name']), async (i, get) => {
        const k = kindOf(i.kind!);
        if (k.namespaced && !i.namespace) throw new Error(`a ${i.kind} needs its namespace`);
        return JSON.stringify(cleanObject(await get(path(k, safe('namespace', i.namespace), safe('name', i.name))) as Obj), null, 1);
      }),
    tool('describe', 'One object in short, like kubectl describe: what it is, its state and conditions, its containers, and the recent events about it.',
      input({ kind: 'the kind', name: 'its name', namespace: 'its namespace, for kinds that have one' }, ['kind', 'name']), async (i, get) => {
        const k = kindOf(i.kind!);
        if (k.namespaced && !i.namespace) throw new Error(`a ${i.kind} needs its namespace`);
        const ns = safe('namespace', i.namespace);
        const x = cleanObject(await get(path(k, ns, safe('name', i.name))) as Obj) as Obj;
        const md = x.metadata ?? {};
        const lines = [`${i.kind} ${ns ? `${ns}/` : ''}${md.name}, age ${age(md.creationTimestamp, now())}`];
        if (k.row) lines.push(`State: ${k.row(x)}`);
        const labels = (md as { labels?: Record<string, string> }).labels;
        if (labels && Object.keys(labels).length) lines.push(`Labels: ${Object.entries(labels).map(([a, b]) => `${a}=${b}`).join(', ')}`);
        const cs = ((x.status?.conditions ?? []) as { type: string; status: string; reason?: string; message?: string }[]);
        if (cs.length) lines.push('Conditions:', ...cs.map((c) => `  ${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ''}${c.message ? `: ${String(c.message).slice(0, 200)}` : ''}`));
        const containers = (x.spec?.containers ?? x.spec?.template?.spec?.containers ?? []) as { name: string; image: string; resources?: unknown; ports?: { containerPort: number }[] }[];
        const statuses = new Map(((x.status?.containerStatuses ?? []) as { name: string; ready: boolean; restartCount: number; state?: Record<string, { reason?: string }> }[]).map((c) => [c.name, c]));
        if (containers.length) lines.push('Containers:', ...containers.map((c) => { const st = statuses.get(c.name); const state = st?.state ? Object.entries(st.state).map(([a, b]) => `${a}${b?.reason ? ` (${b.reason})` : ''}`).join(', ') : ''; return `  ${c.name}: ${c.image}${st ? `, ready ${st.ready}, restarts ${st.restartCount}${state ? `, ${state}` : ''}` : ''}${c.resources ? `, resources ${JSON.stringify(c.resources)}` : ''}`; }));
        if (x.spec?.nodeName) lines.push(`Node: ${x.spec.nodeName}`);
        try {
          const q = `involvedObject.name=${md.name}`;
          const ev = await get(`/api/v1${ns ? `/namespaces/${ns}` : ''}/events?limit=100&fieldSelector=${encodeURIComponent(q)}`) as { items?: Obj[] };
          const at = (e: Obj) => String(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? '');
          const rows = (ev.items ?? []).sort((a, c) => at(c).localeCompare(at(a))).slice(0, 15).map((e) => `  ${age(at(e), now())} ago, ${e.type} ${e.reason}: ${String(e.message ?? '').slice(0, 200)}${(e.count ?? 1) > 1 ? ` (${e.count}×)` : ''}`);
          lines.push(rows.length ? 'Events:' : 'Events: none in the last hour', ...rows);
        } catch (e) { lines.push(`Events: not read (${(e as Error).message})`); }
        return lines.join('\n');
      }),
    tool('logs', 'The last lines of a container log.',
      input({ namespace: 'the namespace', pod: 'the pod', container: 'the container, when the pod has several', previous: '"true": the run before the last restart', lines: 'how many lines, 100 when left out, at most 500' }, ['namespace', 'pod']), async (i, get) => {
        const n = Math.min(500, Math.max(1, Number.parseInt(i.lines ?? '', 10) || 100));
        const b = await get(`/api/v1/namespaces/${safe('namespace', i.namespace)}/pods/${safe('pod name', i.pod)}/log?tailLines=${n}&limitBytes=200000${i.container ? `&container=${safe('container name', i.container)}` : ''}${i.previous === 'true' ? '&previous=true' : ''}`);
        const s = typeof b === 'string' ? b : b === undefined ? '' : JSON.stringify(b);
        // the end of a log says more than its beginning
        return s.trim() ? (s.length > MAX ? `… [only the end]\n${s.slice(-MAX + 100)}` : s) : '(the log is empty)';
      }),
    tool('events', 'Recent events, newest first: why a pod does not start, what was killed, what cannot be scheduled.',
      input({ namespace: 'one namespace; all when left out', about: 'only events about the object with this name', warnings: '"true": only warnings' }, []), async (i, get) => {
        const ns = safe('namespace', i.namespace);
        const q = [i.about ? `involvedObject.name=${safe('name', i.about)}` : '', i.warnings === 'true' ? 'type=Warning' : ''].filter(Boolean).join(',');
        const b = await get(`/api/v1${ns ? `/namespaces/${ns}` : ''}/events?limit=500${q ? `&fieldSelector=${encodeURIComponent(q)}` : ''}`) as { items?: Obj[] };
        const at = (e: Obj) => String(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? '');
        const rows = (b.items ?? []).sort((a, c) => at(c).localeCompare(at(a))).slice(0, 60)
          .map((e) => `${age(at(e), now())} ago, ${e.type} ${e.reason}, ${e.involvedObject?.kind} ${e.involvedObject?.namespace ? `${e.involvedObject.namespace}/` : ''}${e.involvedObject?.name}: ${String(e.message ?? '').slice(0, 300)}${(e.count ?? 1) > 1 ? ` (${e.count}×)` : ''}`);
        return rows.length ? rows.join('\n') : 'no events (Kubernetes keeps them for about an hour)';
      }),
  ];
}
