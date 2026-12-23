import { HOME_NAMESPACE } from './operators.js';
/**
 * Changes in the cluster core runs in (SPEC §5.10.11): rollout-restart, scale and rollout-undo, as plan steps that a
 * person approves and core makes itself, with its pod's service account. No model, no kubectl, no worker.
 *
 * - `planChange` reads the object and writes what will change, before → after. That text is what is approved.
 * - `makeChange` checks the change again against the server's `changes`, sends it with `?dryRun=All` first, then for
 *   real (unless only the dry run is wanted), and waits until the rollout is done or the timeout ends.
 * - Only namespaced apps/v1 objects, only in the namespaces the kubernetes ToolServer lists. RBAC in the cluster is
 *   the second fence: a Role per namespace (dop operators access changes).
 */
import { decideChange } from '@devops-operator/policy';
import type { ToolServer } from '@devops-operator/resources';
import type { ClusterChange, Tier } from '@devops-operator/state';
import type { KubeApi } from './k8s.js';

export interface ChangeInput {
  action: string;
  kind: string;
  namespace: string;
  name: string;
  replicas?: number;
}

export interface KubeObject { metadata?: { name?: string; uid?: string; generation?: number; annotations?: Record<string, string>; labels?: Record<string, string>; ownerReferences?: { uid: string }[] }; spec?: any; status?: any }

export const RESTARTED_AT = 'kubectl.kubernetes.io/restartedAt';
const REVISION = 'deployment.kubernetes.io/revision';
const PLURAL = { deployment: 'deployments', statefulset: 'statefulsets', daemonset: 'daemonsets' } as const;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export const objectPath = (c: Pick<ClusterChange, 'kind' | 'namespace' | 'name'>): string => `/apis/apps/v1/namespaces/${c.namespace}/${PLURAL[c.kind as keyof typeof PLURAL]}/${c.name}`;
const what = (c: Pick<ClusterChange, 'kind' | 'namespace' | 'name'>) => `${c.kind} ${c.namespace}/${c.name}`;

/** The one kubernetes server that allows changes, or the named one. */
export function changeServer(servers: Record<string, ToolServer['spec']>, name?: string): [string, ToolServer['spec']] {
  if (name) {
    const s = servers[name];
    if (!s || s.type !== 'kubernetes') throw new Error(`"${name}" is not a kubernetes tool server here`);
    return [name, s];
  }
  const all = Object.entries(servers).filter(([, s]) => s.type === 'kubernetes' && s.changes);
  if (!all.length) throw new Error('no kubernetes tool server allows changes (spec.changes)');
  if (all.length > 1) throw new Error(`several kubernetes tool servers allow changes (${all.map(([n]) => n).join(', ')}): name one`);
  return all[0]!;
}

/** The timeout of the check after a change. */
export function changeTimeoutMs(spec: ToolServer['spec']): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(spec.changes?.timeout ?? '');
  return m ? Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's']! : DEFAULT_TIMEOUT_MS;
}

async function read(kube: KubeApi, path: string): Promise<KubeObject> {
  const r = await kube.get(path);
  const said = (r.body as { message?: string } | undefined)?.message;
  if (r.status === 403) throw new Error(`core may not read ${path}: give it the Role of dop operators access changes`);
  if (r.status === 404) throw new Error(`not found: ${path}`);
  if (r.status !== 200) throw new Error(`the Kubernetes API answered ${r.status}${said ? `: ${said}` : ''}`);
  return r.body as KubeObject;
}

const images = (tpl: any): Map<string, string> => new Map(((tpl?.spec?.containers ?? []) as { name: string; image: string }[]).map((c) => [c.name, c.image]));

/** The ReplicaSets of a deployment by revision, newest first. */
async function revisions(kube: KubeApi, dep: KubeObject, namespace: string): Promise<{ revision: number; rs: KubeObject }[]> {
  const ml = (dep.spec?.selector?.matchLabels ?? {}) as Record<string, string>;
  const sel = Object.entries(ml).map(([k, v]) => `${k}=${v}`).join(',');
  const b = await read(kube, `/apis/apps/v1/namespaces/${namespace}/replicasets?limit=500${sel ? `&labelSelector=${encodeURIComponent(sel)}` : ''}`) as { items?: KubeObject[] };
  return (b.items ?? []).filter((rs) => rs.metadata?.ownerReferences?.some((o) => o.uid === dep.metadata?.uid))
    .map((rs) => ({ revision: Number(rs.metadata?.annotations?.[REVISION]), rs })).filter((x) => Number.isInteger(x.revision) && x.revision > 0)
    .sort((a, b) => b.revision - a.revision);
}

const readyLine = (kind: ClusterChange['kind'], o: KubeObject) => kind === 'daemonset'
  ? `${o.status?.numberReady ?? 0} of ${o.status?.desiredNumberScheduled ?? 0} pods ready now`
  : `${o.status?.readyReplicas ?? 0} of ${o.spec?.replicas ?? 1} pods ready now`;

/**
 * Check a proposed change and say exactly what it does. Throws when it is not allowed or makes no sense
 * (scale to the same count, nothing to roll back to).
 */
export async function planChange(kube: KubeApi | undefined, server: string, spec: ToolServer['spec'], input: ChangeInput, o: { ask?: boolean } = {}): Promise<{ change: ClusterChange; tier: Tier; reason: string; title: string }> {
  const d = decideChange(spec.changes, input);
  if (!d.ok) throw new Error(d.reason);
  if (!kube) throw new Error('core does not run in a Kubernetes cluster, or its pod has no service account token');
  const c = { kind: input.kind as ClusterChange['kind'], namespace: input.namespace, name: input.name };
  const obj = await read(kube, objectPath(c));
  const diff: string[] = [];
  let toRevision: number | undefined;
  let title: string;
  if (input.action === 'rollout-restart') {
    title = `Restart ${what(c)}`;
    diff.push(`${what(c)}: every pod is replaced, as its rollout strategy says (${readyLine(c.kind, obj)})`,
      `pod template annotation ${RESTARTED_AT}: ${obj.spec?.template?.metadata?.annotations?.[RESTARTED_AT] ?? 'none'} → the time of the change`);
  } else if (input.action === 'scale') {
    const now = obj.spec?.replicas ?? 1;
    if (now === input.replicas) throw new Error(`${what(c)} already has ${now} replicas`);
    title = `Scale ${what(c)} to ${input.replicas}`;
    diff.push(`${what(c)}: replicas ${now} → ${input.replicas}`);
  } else {
    if (obj.spec?.paused) throw new Error(`${what(c)} is paused: resume it before a roll back`);
    const cur = Number(obj.metadata?.annotations?.[REVISION]);
    const revs = await revisions(kube, obj, c.namespace);
    const prev = revs.find((r) => r.revision < cur) ?? revs.find((r) => r.revision !== cur);
    if (!prev) throw new Error(`${what(c)} has no earlier revision to go back to`);
    toRevision = prev.revision;
    title = `Roll back ${what(c)} to revision ${toRevision}`;
    diff.push(`${what(c)}: revision ${Number.isInteger(cur) ? cur : '?'} → the pod template of revision ${toRevision} (as kubectl rollout undo)`);
    const a = images(obj.spec?.template);
    const b = images(prev.rs.spec?.template);
    for (const n of new Set([...a.keys(), ...b.keys()])) if (a.get(n) !== b.get(n)) diff.push(`container ${n}: ${a.get(n) ?? 'none'} → ${b.get(n) ?? 'none'}`);
    if (diff.length === 1) diff.push('the images stay the same; other parts of the pod template go back');
  }
  const change: ClusterChange = {
    action: input.action as ClusterChange['action'], server, ...c, env: d.env, diff,
    ...(input.action === 'scale' ? { replicas: input.replicas! } : {}), ...(toRevision ? { toRevision } : {}), ...(o.ask ? { ask: true } : {}),
  };
  return { change, tier: d.tier, reason: d.reason, title };
}

export interface ChangeRun {
  /** Send only the dry run: autonomy dry-run. */
  dryRunOnly: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ChangeResult {
  ok: boolean;
  /** Only the server-side dry run was sent. */
  dryRun: boolean;
  text: string;
  /** What was sent, for the audit. */
  sent?: { path: string; type: 'merge' | 'json'; body: unknown };
}

/** The rollout state of an object, as kubectl rollout status reads it. */
export function rolloutState(kind: ClusterChange['kind'], o: KubeObject): { done: boolean; failed?: boolean; text: string } {
  const s = o.status ?? {};
  if ((s.observedGeneration ?? 0) < (o.metadata?.generation ?? 0)) return { done: false, text: 'the controller has not seen the change yet' };
  if (kind === 'deployment') {
    const want = o.spec?.replicas ?? 1;
    const stuck = ((s.conditions ?? []) as { type: string; reason?: string }[]).find((x) => x.type === 'Progressing' && x.reason === 'ProgressDeadlineExceeded');
    if (stuck) return { done: false, failed: true, text: 'the rollout exceeded its progress deadline' };
    if ((s.updatedReplicas ?? 0) < want) return { done: false, text: `${s.updatedReplicas ?? 0} of ${want} pods updated` };
    if ((s.replicas ?? 0) > (s.updatedReplicas ?? 0)) return { done: false, text: `${(s.replicas ?? 0) - (s.updatedReplicas ?? 0)} old pods are still terminating` };
    if ((s.availableReplicas ?? 0) < (s.updatedReplicas ?? 0)) return { done: false, text: `${s.availableReplicas ?? 0} of ${s.updatedReplicas ?? 0} updated pods available` };
    return { done: true, text: `${s.availableReplicas ?? 0} of ${want} pods updated and available` };
  }
  if (kind === 'statefulset') {
    const want = o.spec?.replicas ?? 1;
    if ((s.replicas ?? 0) !== want) return { done: false, text: `${s.replicas ?? 0} pods, ${want} wanted` };
    if ((s.readyReplicas ?? 0) < want) return { done: false, text: `${s.readyReplicas ?? 0} of ${want} pods ready` };
    if ((o.spec?.updateStrategy?.type ?? 'RollingUpdate') === 'RollingUpdate' && s.updateRevision && s.currentRevision !== s.updateRevision) return { done: false, text: `${s.updatedReplicas ?? 0} of ${want} pods at the new revision` };
    return { done: true, text: `${s.readyReplicas ?? 0} of ${want} pods ready` };
  }
  const want = s.desiredNumberScheduled ?? 0;
  if ((s.updatedNumberScheduled ?? 0) < want) return { done: false, text: `${s.updatedNumberScheduled ?? 0} of ${want} pods updated` };
  if ((s.numberAvailable ?? 0) < want) return { done: false, text: `${s.numberAvailable ?? 0} of ${want} pods available` };
  return { done: true, text: `${s.numberAvailable ?? 0} of ${want} pods updated and available` };
}

/** Make an approved change: checked again, dry run first, then for real, then wait until the rollout is done. */
export async function makeChange(kube: KubeApi | undefined, spec: ToolServer['spec'] | undefined, c: ClusterChange, run: ChangeRun): Promise<ChangeResult> {
  if (!spec || spec.type !== 'kubernetes') throw new Error(`the kubernetes tool server ${c.server} is gone`);
  // the server's list may have changed since the step was approved: it counts as it is now
  const d = decideChange(spec.changes, c);
  if (!d.ok) throw new Error(d.reason);
  if (!kube) throw new Error('core does not run in a Kubernetes cluster, or its pod has no service account token');
  const now = run.now ?? Date.now;
  const path = objectPath(c);
  const obj = await read(kube, path);
  let sent: NonNullable<ChangeResult['sent']>;
  if (c.action === 'rollout-restart') {
    sent = { path, type: 'merge', body: { spec: { template: { metadata: { annotations: { [RESTARTED_AT]: new Date(now()).toISOString() } } } } } };
  } else if (c.action === 'scale') {
    sent = { path: `${path}/scale`, type: 'merge', body: { spec: { replicas: c.replicas } } };
  } else {
    if (obj.spec?.paused) throw new Error(`${what(c)} is paused: resume it before a roll back`);
    const to = (await revisions(kube, obj, c.namespace)).find((r) => r.revision === c.toRevision);
    if (!to) throw new Error(`revision ${c.toRevision} of ${what(c)} is gone: propose the roll back again`);
    const template = structuredClone(to.rs.spec?.template ?? {}) as { metadata?: { labels?: Record<string, string> } };
    // the controller adds the hash itself; kubectl rollout undo drops it the same way
    if (template.metadata?.labels) delete template.metadata.labels['pod-template-hash'];
    // `test`: the very object that was approved, not one deleted and made again under its name
    sent = { path, type: 'json', body: [{ op: 'test', path: '/metadata/uid', value: obj.metadata?.uid }, { op: 'replace', path: '/spec/template', value: template }] };
  }
  const send = async (dry: boolean) => {
    const p = `${sent.path}${dry ? '?dryRun=All' : ''}`;
    if (sent.type === 'json' && !kube.jsonPatch) throw new Error('this Kubernetes client cannot send a JSON patch');
    const r = sent.type === 'json' ? await kube.jsonPatch!(p, sent.body as unknown[]) : await kube.mergePatch(p, sent.body);
    const said = (r.body as { message?: string } | undefined)?.message;
    if (r.status === 403) throw new Error(`core may not change ${what(c)}: its Role in ${c.namespace} does not allow it (dop operators access changes)`);
    if (r.status < 200 || r.status > 299) throw new Error(`the Kubernetes API ${dry ? 'refused the dry run' : 'refused the change'} (${r.status})${said ? `: ${said}` : ''}`);
  };
  await send(true);
  if (run.dryRunOnly) return { ok: true, dryRun: true, sent, text: `dry-run: the API accepted it, nothing was written. ${c.diff.join('; ')}` };
  await send(false);

  const timeout = run.timeoutMs ?? changeTimeoutMs(spec);
  const sleep = run.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = now() + timeout;
  let st = { done: false, text: 'not looked at yet' } as ReturnType<typeof rolloutState>;
  for (;;) {
    if (run.signal?.aborted) return { ok: false, dryRun: false, sent, text: `changed, then stopped while waiting: ${st.text}` };
    st = rolloutState(c.kind, await read(kube, path));
    if (st.done) return { ok: true, dryRun: false, sent, text: `changed: ${c.diff[0]}. Rollout done: ${st.text}` };
    if (st.failed) return { ok: false, dryRun: false, sent, text: `changed, but ${st.text}: look at the pods and events` };
    if (now() >= end) return { ok: false, dryRun: false, sent, text: `changed, but not done after ${Math.round(timeout / 1000)} s: ${st.text}` };
    await sleep(run.pollMs ?? 5_000);
  }
}

/** The rights for the changes: a Role per namespace, bound to core's service account. Nothing cluster-wide. */
export function clusterChangesManifest(namespaces: string[], serviceAccount = 'dop-core', namespace = HOME_NAMESPACE): string {
  return namespaces.map((ns) => `apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: dop-changes, namespace: ${ns} }
rules:
  # read before and after, restart (a patch of the pod template), roll back (a patch of the deployment)
  - { apiGroups: [apps], resources: [deployments, statefulsets, daemonsets], verbs: [get, patch] }
  # scale
  - { apiGroups: [apps], resources: [deployments/scale, statefulsets/scale], verbs: [get, patch] }
  # roll back: the revisions of a deployment
  - { apiGroups: [apps], resources: [replicasets], verbs: [get, list] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: dop-changes, namespace: ${ns} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: dop-changes }
subjects: [{ kind: ServiceAccount, name: ${serviceAccount}, namespace: ${namespace} }]
`).join('---\n');
}
