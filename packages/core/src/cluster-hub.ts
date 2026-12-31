/**
 * Other clusters through the DOP Cluster Agent (SPEC §5.10.16): a read-only agent in another cluster connects OUT to
 * dop, sends its inventory and events, and answers allow-listed read queries. This is dop's side:
 *
 * - Joining: a person asks for a code (`add`); `install/<code>` spends it once and answers the manifest, with a new
 *   Ed25519 identity key whose public half only is kept here.
 * - Every agent call is signed (`dca1\n METHOD\n call\n time\n nonce\n sha256(body)`): `hello` with the identity key
 *   (it registers a session key for 24 h), `poll` and `report` with the session key. Time ± 5 min, a nonce once.
 * - Queries: `kube(name)` is a KubeApi whose GETs go to the agent; core checks the path with the same allow-list the
 *   agent has, waits at most 20 s, and audits every query (`cluster.query`, `cluster.refused`).
 * - State: in the profile's store (StateStore listClusters / putCluster, schema 29): one record per cluster (each change
 *   of the list with its audit row in the same transaction, fenced by the writer lease) and the last inventory and
 *   events of each (written at most once a minute per cluster). Nothing secret is in them: public keys, hashes of
 *   codes, the redacted picture. The files of builds before (`clusters.json`, `clusters/<name>.json` beside the
 *   profile) are taken in once by the writer at its start and kept, renamed `*.imported-<date>` (importFiles).
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomInt, timingSafeEqual, verify } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { KnowledgeStore, StateStore } from '@devops-operator/state';
import type { KubeApi } from './k8s.js';
import { makeRedactor } from './redact.js';

export const CLUSTER_CODE_MS = 30 * 60_000;
export const CLUSTER_SESSION_MS = 24 * 3_600_000;
export const CLUSTER_SILENT_MS = 3 * 60_000;
export const CLUSTER_QUERY_MS = 20_000;
const POLL_MS = 25_000;
const SKEW_MS = 5 * 60_000;
const MAX_EVENTS = 300;
const AGENT_NS = 'dop-cluster-agent';
const CODE_ABC = 'BCDFGHJKLMNPQRSTVWXZ';
export const CLUSTER_NAME = /^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$/;
const NS = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const SYSTEM_NS = new Set(['kube-system', 'kube-public', 'kube-node-lease', 'local-path-storage', AGENT_NS]);

export const DEFAULT_AGENT_IMAGE = 'registry.hypersurgery.dev/public/dop-cluster-agent:0.1.2';

// ------------------------------------------------------------------ the allow-list (the agent's, internal/agent/allow.go)
interface Res { group: string; version: string; plural: string; namespaced: boolean }
const R = (group: string, version: string, plural: string, namespaced: boolean): Res => ({ group, version, plural, namespaced });
export const AGENT_RESOURCES: Res[] = [
  R('', 'v1', 'pods', true), R('', 'v1', 'nodes', false), R('', 'v1', 'namespaces', false), R('', 'v1', 'services', true), R('', 'v1', 'endpoints', true),
  R('', 'v1', 'events', true), R('', 'v1', 'configmaps', true), R('', 'v1', 'persistentvolumeclaims', true), R('', 'v1', 'persistentvolumes', false),
  R('', 'v1', 'replicationcontrollers', true),
  R('apps', 'v1', 'deployments', true), R('apps', 'v1', 'replicasets', true), R('apps', 'v1', 'statefulsets', true), R('apps', 'v1', 'daemonsets', true),
  R('batch', 'v1', 'jobs', true), R('batch', 'v1', 'cronjobs', true), R('networking.k8s.io', 'v1', 'ingresses', true), R('networking.k8s.io', 'v1', 'networkpolicies', true),
  R('autoscaling', 'v2', 'horizontalpodautoscalers', true), R('policy', 'v1', 'poddisruptionbudgets', true),
  R('metrics.k8s.io', 'v1beta1', 'pods', true), R('metrics.k8s.io', 'v1beta1', 'nodes', false),
  // the reports of FinOps Operator and Ward Operator (cluster-scoped, read-only like the rest; 0.1.1)
  R('finops.hypersurgery.dev', 'v1alpha1', 'costreports', false), R('finops.hypersurgery.dev', 'v1alpha1', 'pricebooks', false), R('finops.hypersurgery.dev', 'v1alpha1', 'nodeinventories', false),
  R('ward.hypersurgery.dev', 'v1alpha1', 'securityreports', false), R('ward.hypersurgery.dev', 'v1alpha1', 'securityfindings', false),
];
const LOG_PARAMS = new Set(['container', 'tailLines', 'limitBytes', 'sinceSeconds', 'previous', 'timestamps']);
const LIST_PARAMS = new Set(['limit', 'labelSelector', 'fieldSelector', 'continue']);

/** What a path reads, or why it may not: the same rules as the agent, checked before core asks. */
export function checkAgentPath(raw: string, scope: string[] = []): { ok: true; verb: 'get' | 'list' | 'logs' | 'version'; resource?: string; namespace?: string } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  if (raw === '/version') return { ok: true, verb: 'version' };
  let u: URL;
  try { u = new URL(raw, 'http://x'); } catch { return no('not an API path'); }
  if (u.host !== 'x' || !raw.startsWith('/') || raw.startsWith('//')) return no('not an API path');
  if (/\/\/|\/\.\.?(\/|$)|\/$|%/.test(u.pathname)) return no('a path with empty, dot or escaped parts');
  let seg = u.pathname.slice(1).split('/');
  let group = '', version = '';
  if (seg[0] === 'api' && seg[1] === 'v1' && seg.length >= 3) { version = 'v1'; seg = seg.slice(2); }
  else if (seg[0] === 'apis' && seg.length >= 4) { group = seg[1]!; version = seg[2]!; seg = seg.slice(3); }
  else return no('only paths under /api/v1 and /apis/<group>/<version>');
  let ns: string | undefined;
  if (seg[0] === 'namespaces' && seg.length >= 3) { ns = seg[1]!; seg = seg.slice(2); if (!NS.test(ns)) return no('a namespace name'); }
  const plural = seg[0]!;
  if (plural === 'secrets' || plural === 'serviceaccounts') return no(`${plural} are never read by the cluster agent`);
  const r = AGENT_RESOURCES.find((x) => x.group === group && x.version === version && x.plural === plural);
  if (!r) return no(`${plural} (${group || 'core'}/${version}) is not on the agent's list of readable kinds`);
  if (ns && !r.namespaced) return no(`${plural} have no namespace`);
  if (seg.length > 3) return no('a path with too many parts');
  const log = seg.length === 3;
  if (log && (seg[2] !== 'log' || r.plural !== 'pods' || r.group !== '')) return no(`the only subresource read is pods/log, not ${plural}/${seg[2]}`);
  const name = seg[1];
  if (name !== undefined && !/^[a-z0-9]([-a-z0-9.:]{0,251}[a-z0-9])?$/.test(name)) return no('an object name');
  if (name !== undefined && r.namespaced && !ns) return no(`a ${plural.replace(/s$/, '')} needs its namespace`);
  if (scope.length && r.namespaced && (!ns || !scope.includes(ns))) return no(ns ? `namespace ${ns} is outside the agent's scope (${scope.join(', ')})` : `the agent reads only the namespaces ${scope.join(', ')}: name one`);
  for (const [k] of u.searchParams) {
    if (k === 'watch' || k === 'follow') return no(`${k} is not allowed: the agent reads, it does not stream`);
    if (!(log ? LOG_PARAMS : LIST_PARAMS).has(k)) return no(`parameter ${k} is not allowed${log ? ' on a log read' : ''}`);
  }
  return { ok: true, verb: log ? 'logs' : name ? 'get' : 'list', resource: plural, ...(ns ? { namespace: ns } : {}) };
}

// ------------------------------------------------------------------ the manifest
/** The ClusterRole and Roles the agent gets: get, list, watch on the allow-list, nothing else (and no Secrets). */
export function agentRules(scoped: boolean): { cluster: { apiGroups: string[]; resources: string[]; verbs: string[] }[]; namespaced: { apiGroups: string[]; resources: string[]; verbs: string[] }[] } {
  const by = (pick: (r: Res) => boolean) => {
    const g = new Map<string, string[]>();
    for (const r of AGENT_RESOURCES.filter(pick)) g.set(r.group, [...(g.get(r.group) ?? []), r.plural]);
    const rules = [...g].map(([group, resources]) => ({ apiGroups: [group], resources, verbs: ['get', 'list', 'watch'] }));
    // logs are a subresource of pods, read with get
    if (AGENT_RESOURCES.filter(pick).some((r) => r.plural === 'pods' && r.group === '')) rules.push({ apiGroups: [''], resources: ['pods/log'], verbs: ['get'] });
    return rules;
  };
  return scoped ? { cluster: by((r) => !r.namespaced), namespaced: by((r) => r.namespaced) } : { cluster: by(() => true), namespaced: [] };
}

export interface ManifestInput { cluster: string; name: string; identity: string; url: string; image: string; namespaces: string[] }

/** The manifest of `install/<code>`: documents in JSON (which is YAML), for `kubectl apply -f`. */
export function agentManifest(m: ManifestInput): string {
  const labels = { 'app.kubernetes.io/name': 'dop-cluster-agent', 'app.kubernetes.io/part-of': 'dop' };
  const meta = (name: string, ns?: string) => ({ name, ...(ns ? { namespace: ns } : {}), labels });
  const rules = agentRules(m.namespaces.length > 0);
  const sa = { kind: 'ServiceAccount', name: 'dop-cluster-agent', namespace: AGENT_NS };
  const docs: unknown[] = [
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: AGENT_NS, labels: { ...labels, 'pod-security.kubernetes.io/enforce': 'restricted' } } },
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta('dop-cluster-agent', AGENT_NS), automountServiceAccountToken: true },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: meta('dop-cluster-agent-read'), rules: rules.cluster },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: meta('dop-cluster-agent-read'), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'dop-cluster-agent-read' }, subjects: [sa] },
    ...m.namespaces.flatMap((ns) => [
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: meta('dop-cluster-agent-read', ns), rules: rules.namespaced },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: meta('dop-cluster-agent-read', ns), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'dop-cluster-agent-read' }, subjects: [sa] },
    ]),
    // the agent only dials out (to dop and its own API server): nothing connects to it (SPEC §5.22.7)
    { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: meta('dop-cluster-agent-no-ingress', AGENT_NS), spec: { podSelector: {}, policyTypes: ['Ingress'] } },
    { apiVersion: 'v1', kind: 'Secret', metadata: meta('dop-cluster-agent-identity', AGENT_NS), type: 'Opaque', stringData: { cluster: m.cluster, identity: m.identity, url: m.url } },
    {
      apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta('dop-cluster-agent', AGENT_NS),
      spec: {
        replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: { 'app.kubernetes.io/name': 'dop-cluster-agent' } },
        template: {
          metadata: { labels },
          spec: {
            serviceAccountName: 'dop-cluster-agent', automountServiceAccountToken: true, enableServiceLinks: false,
            securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532, seccompProfile: { type: 'RuntimeDefault' } },
            containers: [{
              name: 'agent', image: m.image, imagePullPolicy: 'IfNotPresent', args: ['run'],
              env: [{ name: 'DCA_NAMESPACES', value: m.namespaces.join(',') }, ...(m.url.startsWith('http:') ? [{ name: 'DCA_ALLOW_HTTP', value: '1' }] : [])],
              resources: { requests: { cpu: '20m', memory: '64Mi' }, limits: { cpu: '200m', memory: '256Mi' } },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
              livenessProbe: { exec: { command: ['/dop-cluster-agent', 'health'] }, initialDelaySeconds: 120, periodSeconds: 60, failureThreshold: 3 },
              volumeMounts: [{ name: 'identity', mountPath: '/etc/dop-cluster-agent', readOnly: true }, { name: 'tmp', mountPath: '/tmp' }],
            }],
            volumes: [{ name: 'identity', secret: { secretName: 'dop-cluster-agent-identity', defaultMode: 0o440 } }, { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } }],
          },
        },
      },
    },
  ];
  return `# DOP Cluster Agent for cluster "${m.name}": read-only (get, list, watch; no Secrets), outbound to dop only.\n# Remove: kubectl delete namespace ${AGENT_NS}; kubectl delete clusterrole,clusterrolebinding dop-cluster-agent-read\n`
    + docs.map((d) => `---\n${JSON.stringify(d, null, 2)}\n`).join('');
}

// ------------------------------------------------------------------ state
export interface ClusterRecord {
  name: string;
  id: string;
  created: number;
  by: string;
  namespaces: string[];
  /** Where the agent reaches dop, when not at the address the install came from (a cluster with no internet, through a tunnel). */
  url?: string;
  /** The identity public key (SPKI DER, base64url) since install; the one before it until the new one says hello. */
  identity?: string;
  oldIdentity?: string;
  code?: { hash: string; until: number };
  installedAt?: number;
  session?: { key: string; until: number; at: number };
  firstHello?: number;
  lastSeen?: number;
  agent?: string;
  kubernetes?: string;
  platform?: string;
  removed?: number;
  removedBy?: string;
}

export interface AgentInventory {
  at: number; hash: string; kubernetes?: string;
  nodes: { name: string; ready: boolean; pressure?: string[]; cordoned?: boolean; roles?: string[]; cpu: string; memory: string; kubelet: string; os?: string; arch?: string }[];
  namespaces: string[];
  /** The environment label every node has alike (env, environment, app.kubernetes.io/environment); agents from 2026-12-21. */
  clusterEnv?: string;
  /** Namespace -> its environment label, for the namespaces that have one. */
  namespaceEnv?: Record<string, string>;
  workloads: { kind: string; namespace: string; name: string; ready: number; desired: number; images: string[]; app?: string }[];
  services: { namespace: string; name: string; type: string; ports: string[] }[];
  ingresses: { namespace: string; name: string; hosts: string[] }[];
  pods: Record<string, number>;
  notReady: { namespace: string; name: string; phase: string; reason?: string; restarts: number; node?: string }[];
  partial?: string[];
}
export interface AgentEvent { uid: string; at: string; type: string; reason: string; kind: string; namespace?: string; name: string; message: string; count?: number }

export type AgentState = 'waiting' | 'connected' | 'silent' | 'removed';

export interface ClusterView {
  name: string; state: AgentState; namespaces: string[]; created: number; by: string;
  codeUntil?: number; installedAt?: number; firstHello?: number; lastSeen?: number;
  agent?: string; kubernetes?: string; platform?: string; sessionUntil?: number;
  counts?: { nodes: number; ready: number; workloads: number; notReady: number; warnings: number };
}

export class ClusterError extends Error {
  /** `code`: a word the agent acts on; `refused` (403) is a definite no that a retry cannot change (SPEC §5.10.16). */
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

/**
 * The agent's identity is refused for good: the cluster is not known here, or the identity key does not verify on
 * hello. 403 with code `refused`; the agent (0.1.2+) ends itself on it. Clock skew, a nonce twice, a session key
 * dop no longer knows stay 401: those a retry or a new hello fixes.
 */
export const CLUSTER_REFUSED = 'refused';

interface Pending { id: string; path: string; at: number; resolve: (r: AgentResult) => void; timer: NodeJS.Timeout }
export interface AgentResult { id: string; answer?: { status: number; type?: string; body: string; truncated?: boolean }; refused?: string; error?: string; ms?: number }

/** What the hub uses of the profile's store. */
export type ClusterStore = Pick<StateStore, 'listClusters' | 'putCluster' | 'getClusterPicture' | 'putClusterPicture' | 'importClusters'>;

/** How often the last picture of one cluster is written at most (it is kept in memory in between, and at close). */
export const CLUSTER_PICTURE_MS = 60_000;

export interface ClusterHubOptions {
  /** Where the clusters are kept: the profile's store. */
  store: ClusterStore;
  /** clusters.json of the builds before, beside the profile (the pictures in clusters/ beside it): taken in once. */
  path: string;
  workspace: string;
  audit: (actor: string, kind: string, data: Record<string, unknown>) => void;
  /** The image the manifest pins (DOP_CLUSTER_AGENT_IMAGE). */
  image?: string;
  /** The knowledge of the profile: inventories feed the graph (SPEC §5.6.5). */
  know?: () => KnowledgeStore | undefined;
  now?: () => number;
  log?: (s: string) => void;
}

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const b64u = (b: Buffer) => b.toString('base64url');
function sameHex(a: string, b: string): boolean { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && x.length > 0 && timingSafeEqual(x, y); }
/** An Ed25519 public key from its raw 32 bytes (base64url). */
function rawKey(pub: string) {
  const raw = Buffer.from(pub, 'base64url');
  if (raw.length !== 32) throw new ClusterError(400, 'a session key is 32 bytes of Ed25519, base64url');
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
}
/** The text both sides sign (SPEC §5.10.16). */
export function canonical(method: string, call: string, at: string, nonce: string, body: Buffer | string): Buffer {
  return Buffer.from(`dca1\n${method}\n${call}\n${at}\n${nonce}\n${sha(typeof body === 'string' ? Buffer.from(body) : body)}`);
}

/** The DOP Cluster Agents of one profile. */
export class ClusterHub {
  private list: ClusterRecord[] = [];
  private readonly inv = new Map<string, { inventory?: AgentInventory; events: AgentEvent[]; learnedHash?: string }>();
  private readonly queues = new Map<string, { id: string; path: string }[]>();
  private readonly waiters = new Map<string, () => void>();
  private readonly pending = new Map<string, Pending>();
  private readonly nonces = new Map<string, number>();
  private readonly installs = new Map<string, number[]>();
  private readonly rotate = new Set<string>();
  private savedSeen = 0;
  private readonly picSaved = new Map<string, number>();
  private readonly picDirty = new Set<string>();
  private readonly redact = makeRedactor();

  constructor(private readonly o: ClusterHubOptions) {
    this.list = this.importFiles() ?? this.stored();
  }

  private stored(): ClusterRecord[] { return this.o.store.listClusters(this.o.workspace).map((r) => JSON.parse(r.record) as ClusterRecord); }
  private log(s: string): void { this.o.log?.(s); }

  /**
   * The files of the builds before into the store, once: when clusters.json is there and the store has no cluster of
   * this profile, all of it (clusters and pictures) in one transaction with its audit row; then the files are renamed
   * (`clusters.json.imported-<date>`, `clusters.imported-<date>/`, read only) and kept. Only the writer holding its
   * lease does it; a reader, or a writer whose lease is lost on the way, changes nothing and leaves the files, and
   * reads the clusters from the file while the store has none. A store that has clusters already: its copy stands.
   * Answers the list to use when it is not the store's.
   */
  private importFiles(): ClusterRecord[] | undefined {
    const file = this.o.path;
    if (!existsSync(file)) return undefined;
    let list: ClusterRecord[];
    try {
      const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!Array.isArray(v) || !v.every((c) => c && typeof c === 'object' && typeof c.id === 'string' && typeof c.name === 'string')) throw new Error('not a list of clusters');
      list = v as ClusterRecord[];
    } catch (e) {
      this.log(`clusters: ${file} cannot be read (${(e as Error).message}); not taken into the store, left as it is`);
      return undefined;
    }
    const dir = join(dirname(file), 'clusters');
    const pictures: { name: string; picture: string }[] = [];
    for (const n of existsSync(dir) ? readdirSync(dir) : []) {
      const name = n.replace(/\.json$/, '');
      if (name === n || !CLUSTER_NAME.test(name)) continue;
      try { const t = readFileSync(join(dir, n), 'utf8'); JSON.parse(t); pictures.push({ name, picture: t }); } catch { /* a broken picture: the next report makes it again */ }
    }
    let got: 'imported' | 'had' | 'reader';
    try {
      got = this.o.store.importClusters(this.o.workspace, list.map((c) => ({ id: c.id, name: c.name, created: Number(c.created) || 0, record: JSON.stringify(c) })), pictures,
        { actor: 'core', kind: 'cluster.imported', data: { from: 'clusters.json', clusters: list.length, live: list.filter((c) => !c.removed).length, pictures: pictures.length } });
    } catch (e) {
      this.log(`clusters: ${file} was not taken into the store (${(e as Error).message}); the files stay, the next start tries again`);
      return this.stored().length ? undefined : list;
    }
    if (got === 'reader') return this.stored().length ? undefined : list;
    const day = new Date((this.o.now ?? Date.now)()).toISOString().slice(0, 10);
    const keep = (from: string) => {
      let to = `${from}.imported-${day}`;
      if (existsSync(to)) to = `${to}-${(this.o.now ?? Date.now)()}`;
      renameSync(from, to);
      return to;
    };
    const kept = keep(file);
    try { chmodSync(kept, 0o400); } catch { /* read only where the file system allows it */ }
    if (existsSync(dir)) keep(dir);
    this.log(got === 'imported' ? `clusters: ${list.length} cluster(s) and ${pictures.length} picture(s) taken into the store from ${file}; the file is kept as ${kept}` : `clusters: the store has the clusters already; ${file} is kept as ${kept}`);
    return undefined;
  }

  private get now(): number { return (this.o.now ?? Date.now)(); }
  private get image(): string { return this.o.image || DEFAULT_AGENT_IMAGE; }

  /**
   * One cluster's record into the store, with the audit row of the change in the same transaction (fenced by the
   * writer lease). Refused (a reader, a lost lease, the store away): the list is read again from the store and the
   * error goes to the caller.
   */
  private save(c: ClusterRecord, audit?: { actor: string; kind: string; data: Record<string, unknown> }): void {
    try {
      this.o.store.putCluster(this.o.workspace, { id: c.id, name: c.name, created: c.created, record: JSON.stringify(c) }, audit);
    } catch (e) {
      try { const again = this.stored(); if (again.length) this.list = again; } catch { /* the store away: the memory stays */ }
      throw e;
    }
  }
  /** A write of status only (last seen, an identity that came into use): refused, it is logged, the call goes on. */
  private saveQuiet(c: ClusterRecord, audit?: { actor: string; kind: string; data: Record<string, unknown> }): void {
    try { this.save(c, audit); } catch (e) { this.log(`cluster ${c.name}: not written to the store: ${(e as Error).message}`); }
  }
  private savePicture(name: string, force = false): void {
    if (!this.picDirty.has(name)) return;
    if (!force && this.now - (this.picSaved.get(name) ?? 0) < CLUSTER_PICTURE_MS) return;
    const x = this.invOf(name);
    try {
      this.o.store.putClusterPicture(this.o.workspace, name, JSON.stringify({ inventory: x.inventory, events: x.events, learnedHash: x.learnedHash }));
      this.picDirty.delete(name);
      this.picSaved.set(name, this.now);
    } catch (e) { this.log(`cluster ${name}: its picture was not written to the store: ${(e as Error).message}`); }
  }
  private invOf(name: string) {
    let x = this.inv.get(name);
    if (!x) {
      x = { events: [] };
      try { const t = this.o.store.getClusterPicture(this.o.workspace, name); if (t) Object.assign(x, JSON.parse(t)); } catch { /* a broken picture: start over */ }
      this.inv.set(name, x);
    }
    return x;
  }

  private live(name: string): ClusterRecord | undefined { return this.list.find((c) => c.name === name && !c.removed); }

  state(c: ClusterRecord): AgentState {
    if (c.removed) return 'removed';
    if (!c.lastSeen) return 'waiting';
    return this.now - c.lastSeen > CLUSTER_SILENT_MS ? 'silent' : 'connected';
  }

  view(c: ClusterRecord): ClusterView {
    const x = this.invOf(c.name);
    const i = x.inventory;
    const warnings = x.events.filter((e) => e.type === 'Warning' && this.now - Date.parse(e.at) < 3_600_000).length;
    return {
      name: c.name, state: this.state(c), namespaces: c.namespaces, created: c.created, by: c.by,
      ...(c.code && !c.installedAt ? { codeUntil: c.code.until } : {}), ...(c.installedAt ? { installedAt: c.installedAt } : {}), ...(c.firstHello ? { firstHello: c.firstHello } : {}),
      ...(c.lastSeen ? { lastSeen: c.lastSeen } : {}), ...(c.agent ? { agent: c.agent } : {}), ...(c.kubernetes ? { kubernetes: c.kubernetes } : {}), ...(c.platform ? { platform: c.platform } : {}),
      ...(c.session ? { sessionUntil: c.session.until } : {}),
      ...(i ? { counts: { nodes: i.nodes.length, ready: i.nodes.filter((n) => n.ready).length, workloads: i.workloads.length, notReady: i.notReady.length, warnings } } : {}),
    };
  }

  clusters(): ClusterView[] { return this.list.filter((c) => !c.removed).map((c) => this.view(c)).sort((a, b) => a.name.localeCompare(b.name)); }
  names(): string[] { return this.list.filter((c) => !c.removed).map((c) => c.name); }
  has(name: string): boolean { return !!this.live(name); }

  /** The last picture of a cluster: its inventory and recent events. */
  detail(name: string): { cluster: ClusterView; inventory?: AgentInventory; events: AgentEvent[] } | undefined {
    const c = this.live(name);
    if (!c) return undefined;
    const x = this.invOf(name);
    return { cluster: this.view(c), ...(x.inventory ? { inventory: x.inventory } : {}), events: x.events.slice(0, 100) };
  }

  // ---------------------------------------------------------------- joining
  /** A code for a new cluster, or a new identity for one that exists (the old one works until the new one says hello). */
  add(name: string, by: string, namespaces: string[] = [], url?: string): { name: string; code: string; until: number } {
    if (url !== undefined && !/^(https:\/\/[^\s/?#]+|http:\/\/(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?)(\/[A-Za-z0-9._~/-]*)?$/.test(url)) {
      throw new ClusterError(400, 'url: https://<host>[/path], or http:// to a private address (a tunnel inside the cluster)');
    }
    if (!CLUSTER_NAME.test(name)) throw new ClusterError(400, 'a cluster name is lower-case letters, digits and dashes, at most 32');
    if (name === 'own') throw new ClusterError(400, '"own" is the cluster dop runs in');
    const ns = [...new Set(namespaces.map((n) => n.trim()).filter(Boolean))];
    const bad = ns.find((n) => !NS.test(n));
    if (bad) throw new ClusterError(400, `"${bad}" is not a namespace name`);
    if (ns.length > 50) throw new ClusterError(400, 'at most 50 namespaces');
    const pick = () => Array.from({ length: 12 }, () => CODE_ABC[randomInt(CODE_ABC.length)]).join('');
    const raw = pick();
    const code = `DCA-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
    const until = this.now + CLUSTER_CODE_MS;
    let c = this.live(name);
    if (!c) {
      if (this.list.filter((x) => !x.removed).length >= 200) throw new ClusterError(409, 'at most 200 clusters per profile');
      c = { name, id: `c_${randomBytes(8).toString('hex')}`, created: this.now, by, namespaces: ns };
      this.list.push(c);
    } else c.namespaces = ns;
    if (url) c.url = url.replace(/\/+$/, ''); else delete c.url;
    c.code = { hash: sha(code), until };
    this.save(c, { actor: by, kind: 'cluster.code', data: { cluster: name, namespaces: ns, until: new Date(until).toISOString(), replaces: !!c.identity, ...(c.url ? { url: c.url } : {}) } });
    return { name, code, until };
  }

  /** The one command a person runs, for a code. */
  static command(base: string, code: string): string { return `kubectl apply -f ${base.replace(/\/+$/, '')}/api/cluster-agent/v1/install/${code}`; }

  /** GET install/<code>: spends the code, makes the identity key, answers the manifest. */
  install(code: string, from: string, url: string): string {
    const recent = (this.installs.get(from) ?? []).filter((t) => t > this.now - 10 * 60_000);
    if (recent.length >= 20) throw new ClusterError(429, 'too many tries; wait ten minutes');
    this.installs.set(from, [...recent, this.now]);
    const norm = code.trim().toUpperCase();
    const h = sha(norm);
    const c = this.list.find((x) => !x.removed && x.code && sameHex(x.code.hash, h));
    if (!c || !c.code) {
      this.o.audit('cluster-agent', 'cluster.refused', { why: 'unknown or used code', from });
      throw new ClusterError(410, 'this code is unknown or was used already: make a new one with dop cluster add <name>');
    }
    if (c.code.until < this.now) { delete c.code; this.saveQuiet(c); throw new ClusterError(410, 'this code has expired: make a new one with dop cluster add <name>'); }
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const seed = (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(-32);
    if (c.identity) c.oldIdentity = c.identity;
    c.identity = b64u(publicKey.export({ format: 'der', type: 'spki' }) as Buffer);
    c.installedAt = this.now;
    delete c.code;
    this.save(c, { actor: 'cluster-agent', kind: 'cluster.installed', data: { cluster: c.name, from, namespaces: c.namespaces, key: sha(c.identity).slice(0, 16) } });
    return agentManifest({ cluster: c.id, name: c.name, identity: b64u(seed), url: c.url ?? url, image: this.image, namespaces: c.namespaces });
  }

  /** Disconnect: the agent gets 410 from now on. */
  remove(name: string, by: string): void {
    const c = this.live(name);
    if (!c) throw new ClusterError(404, `no cluster ${name}`);
    c.removed = this.now; c.removedBy = by;
    delete c.session; delete c.code;
    this.save(c, { actor: by, kind: 'cluster.removed', data: { cluster: name } });
    this.waiters.get(c.id)?.();
    for (const p of [...this.pending.values()].filter((x) => x.id.startsWith(`${c.id}:`))) { clearTimeout(p.timer); this.pending.delete(p.id); p.resolve({ id: p.id, error: 'the cluster was removed' }); }
  }

  /** Make the agent register a new session key at its next poll. */
  rotateSession(name: string, by: string): void {
    const c = this.live(name);
    if (!c) throw new ClusterError(404, `no cluster ${name}`);
    this.rotate.add(c.id);
    this.waiters.get(c.id)?.();
    this.o.audit(by, 'cluster.key', { cluster: name, change: 'rotation asked' });
  }

  // ---------------------------------------------------------------- signed agent calls
  /** Checks the signature of an agent call; answers the record, or throws (401 retry, 403 `refused` for good, 410 removed). */
  verify(call: 'hello' | 'poll' | 'report', headers: Record<string, string | string[] | undefined>, body: Buffer): ClusterRecord {
    const hv = (k: string) => { const v = headers[k]; return typeof v === 'string' ? v : undefined; };
    const id = hv('x-dca-cluster'), kind = hv('x-dca-key'), at = hv('x-dca-time'), nonce = hv('x-dca-nonce'), sig = hv('x-dca-sig');
    if (!id || !kind || !at || !nonce || !sig) throw new ClusterError(401, 'an agent call is signed (X-DCA-Cluster, -Key, -Time, -Nonce, -Sig)');
    const c = this.list.find((x) => x.id === id);
    if (!c) throw new ClusterError(403, 'unknown cluster: this dop does not know the cluster id of the agent', CLUSTER_REFUSED);
    if (c.removed) throw new ClusterError(410, 'this cluster was removed in dop');
    const t = Number(at);
    if (!Number.isFinite(t) || Math.abs(this.now - t) > SKEW_MS) throw new ClusterError(401, 'the time of the call is more than 5 minutes off');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw new ClusterError(401, 'a nonce of 16 to 64 base64url characters');
    for (const [k, until] of this.nonces) if (until < this.now) this.nonces.delete(k);
    if (this.nonces.has(`${id}:${nonce}`)) throw new ClusterError(401, 'this nonce was used already');
    const text = canonical('POST', call, at, nonce, body);
    const s = Buffer.from(sig, 'base64url');
    let ok = false;
    if (call === 'hello') {
      if (kind !== 'identity') throw new ClusterError(401, 'hello is signed with the identity key');
      for (const k of [c.identity, c.oldIdentity]) {
        if (!k) continue;
        if (verify(null, text, createPublicKey({ key: Buffer.from(k, 'base64url'), format: 'der', type: 'spki' }), s)) {
          ok = true;
          if (k === c.identity && c.oldIdentity) { delete c.oldIdentity; this.saveQuiet(c, { actor: 'cluster-agent', kind: 'cluster.key', data: { cluster: c.name, change: 'new identity in use, the old one ended' } }); }
          break;
        }
      }
    } else {
      if (kind !== 'session') throw new ClusterError(401, `${call} is signed with the session key`);
      if (!c.session || c.session.until < this.now) throw new ClusterError(401, 'no session key: say hello');
      ok = verify(null, text, rawKey(c.session.key), s);
    }
    if (!ok) {
      this.o.audit('cluster-agent', 'cluster.refused', { cluster: c.name, why: `bad signature on ${call}` });
      // a bad identity signature is a revoked or foreign identity; a bad session signature is fixed by a new hello
      if (call === 'hello') throw new ClusterError(403, 'the signature does not verify with the identity of this cluster', CLUSTER_REFUSED);
      throw new ClusterError(401, 'the signature does not verify');
    }
    this.nonces.set(`${id}:${nonce}`, this.now + 2 * SKEW_MS);
    return c;
  }

  private seen(c: ClusterRecord): void {
    const was = this.state(c);
    c.lastSeen = this.now;
    if (was === 'silent') this.o.audit('cluster-agent', 'cluster.connected', { cluster: c.name, again: true });
    // lastSeen alone is written at most once a minute
    if (this.now - this.savedSeen > 60_000) { this.savedSeen = this.now; this.saveQuiet(c); }
  }

  hello(c: ClusterRecord, b: Record<string, unknown>): { name: string; sessionUntil: number; inventorySec: number; eventsSec: number } {
    const str = (k: string, max = 64) => (typeof b[k] === 'string' ? (b[k] as string).slice(0, max) : undefined);
    const key = str('sessionKey', 64);
    if (!key) throw new ClusterError(400, 'hello brings a sessionKey');
    rawKey(key);
    const first = !c.firstHello;
    c.session = { key, until: this.now + CLUSTER_SESSION_MS, at: this.now };
    c.firstHello ??= this.now;
    const agent = str('agent'), kube = str('kubernetes'), platform = str('platform');
    if (agent) c.agent = agent;
    if (kube) c.kubernetes = kube;
    if (platform) c.platform = platform;
    this.rotate.delete(c.id);
    c.lastSeen = this.now;
    this.save(c, { actor: 'cluster-agent', kind: 'cluster.key', data: { cluster: c.name, change: 'session key', key: sha(key).slice(0, 16) } });
    if (first) this.o.audit('cluster-agent', 'cluster.connected', { cluster: c.name, agent: c.agent, kubernetes: c.kubernetes, namespaces: c.namespaces });
    return { name: c.name, sessionUntil: c.session.until, inventorySec: 60, eventsSec: 15 };
  }

  /** The long poll: queries waiting for this cluster, or nothing after 25 s. */
  async poll(c: ClusterRecord, signal?: AbortSignal, waitMs = POLL_MS): Promise<{ queries: { id: string; path: string }[]; rotate?: boolean }> {
    this.seen(c);
    const take = () => {
      const q = this.queues.get(c.id) ?? [];
      this.queues.delete(c.id);
      return { queries: q, ...(this.rotate.has(c.id) ? { rotate: true } : {}) };
    };
    const now = take();
    if (now.queries.length || now.rotate) return now;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); if (this.waiters.get(c.id) === done) this.waiters.delete(c.id); resolve(); };
      const t = setTimeout(done, waitMs);
      this.waiters.get(c.id)?.(); // one poll at a time: an older one returns empty
      this.waiters.set(c.id, done);
      signal?.addEventListener('abort', done);
    });
    if (c.removed) throw new ClusterError(410, 'this cluster was removed in dop');
    return take();
  }

  report(c: ClusterRecord, b: Record<string, unknown>): { ok: true } {
    this.seen(c);
    const x = this.invOf(c.name);
    let changed = false;
    if (b.inventory && typeof b.inventory === 'object') {
      const i = b.inventory as AgentInventory;
      if (!Array.isArray(i.nodes) || !Array.isArray(i.workloads)) throw new ClusterError(400, 'an inventory has nodes and workloads');
      const clean = JSON.parse(this.redact(JSON.stringify(i))) as AgentInventory;
      clean.at = this.now;
      x.inventory = clean;
      changed = true;
      this.learn(c, clean);
    }
    if (Array.isArray(b.events) && b.events.length) {
      const evs = (b.events as AgentEvent[]).slice(0, 200).filter((e) => e && typeof e.uid === 'string')
        .map((e) => ({ uid: String(e.uid).slice(0, 64), at: String(e.at ?? '').slice(0, 40), type: String(e.type ?? '').slice(0, 20), reason: String(e.reason ?? '').slice(0, 80), kind: String(e.kind ?? '').slice(0, 40),
          ...(e.namespace ? { namespace: String(e.namespace).slice(0, 63) } : {}), name: String(e.name ?? '').slice(0, 253), message: this.redact(String(e.message ?? '')).slice(0, 320), ...(e.count ? { count: Number(e.count) || 1 } : {}) }));
      const byUid = new Map(x.events.map((e) => [e.uid, e]));
      for (const e of evs) byUid.set(e.uid, e);
      x.events = [...byUid.values()].sort((a, z) => z.at.localeCompare(a.at)).slice(0, MAX_EVENTS);
      changed = true;
    }
    if (changed) { this.picDirty.add(c.name); this.savePicture(c.name); }
    for (const r of Array.isArray(b.results) ? (b.results as AgentResult[]) : []) {
      if (!r || typeof r.id !== 'string') continue;
      const p = this.pending.get(r.id);
      if (!p || !r.id.startsWith(`${c.id}:`)) continue; // an answer for another cluster's query is dropped
      clearTimeout(p.timer);
      this.pending.delete(r.id);
      p.resolve(r);
    }
    return { ok: true };
  }

  // ---------------------------------------------------------------- queries
  /** A GET through the agent of `name`. `who`: for the audit. */
  async query(name: string, path: string, who: { by: string; task?: string; chat?: string } = { by: 'core' }, quiet = false): Promise<{ status: number; body: unknown }> {
    const c = this.live(name);
    if (!c) throw new Error(`no cluster ${name} in this profile`);
    const t0 = this.now;
    const safePath = path.replace(/([?&](?:labelSelector|fieldSelector|continue)=)[^&]*/g, '$1…');
    const chk = checkAgentPath(path, c.namespaces);
    if (!chk.ok) {
      this.o.audit(who.by, 'cluster.refused', { cluster: name, path: safePath, why: chk.why, by: 'core', ...(who.task ? { task: who.task } : {}) });
      throw new Error(`the cluster agent may not read this: ${chk.why}`);
    }
    const st = this.state(c);
    if (st !== 'connected') throw new Error(st === 'waiting' ? `the agent of cluster ${name} has not connected yet` : `the agent of cluster ${name} is silent (last call ${c.lastSeen ? `${Math.round((this.now - c.lastSeen) / 60_000)} min ago` : 'never'})`);
    const id = `${c.id}:${randomBytes(6).toString('hex')}`;
    const r = await new Promise<AgentResult>((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ id, error: `the cluster agent did not answer in ${CLUSTER_QUERY_MS / 1000} s` }); }, CLUSTER_QUERY_MS);
      this.pending.set(id, { id, path, at: t0, resolve, timer });
      this.queues.set(c.id, [...(this.queues.get(c.id) ?? []), { id, path }]);
      this.waiters.get(c.id)?.();
    });
    const ms = (this.o.now ?? Date.now)() - t0;
    const base = { cluster: name, verb: chk.verb, ...(chk.resource ? { resource: chk.resource } : {}), ...(chk.namespace ? { namespace: chk.namespace } : {}), path: safePath, ...(who.task ? { task: who.task } : {}), ...(who.chat ? { chat: who.chat } : {}), ms };
    if (r.refused) {
      this.o.audit(who.by, 'cluster.refused', { ...base, why: r.refused, by: 'agent' });
      throw new Error(`the cluster agent refused: ${r.refused}`);
    }
    if (r.error || !r.answer) {
      this.o.audit(who.by, 'cluster.query', { ...base, error: r.error ?? 'no answer' });
      throw new Error(r.error ?? 'the cluster agent gave no answer');
    }
    const a = r.answer;
    // core's own reads for Fleet → Workers (quiet) are audited only when they fail
    if (!quiet || a.status !== 200) this.o.audit(who.by, 'cluster.query', { ...base, status: a.status, bytes: a.body.length, ...(a.truncated ? { truncated: true } : {}) });
    const text = this.redact(a.body);
    let body: unknown = text;
    if (/json/.test(a.type ?? '')) { try { body = JSON.parse(text); } catch { body = text; } }
    return { status: a.status, body };
  }

  connected(name: string): boolean { const c = this.live(name); return !!c && this.state(c) === 'connected'; }

  /** A reader for poolStatus (placement.ts): GETs through the agent, by core, audited only when they fail. */
  reader(name: string, namespace: string): { namespace: string; call<T>(method: string, path: string, body?: unknown): Promise<T> } {
    return {
      namespace,
      call: async <T>(method: string, path: string) => {
        if (method !== 'GET') throw new Error('the DOP Cluster Agent is read-only');
        const r = await this.query(name, path, { by: 'core' }, true);
        if (r.status !== 200) throw new Error(`the API server answered ${r.status}`);
        return r.body as T;
      },
    };
  }

  /** The cluster as a KubeApi for the read tools: GETs only; anything else is refused here. */
  kube(name: string, who?: { by: string; task?: string; chat?: string }, quiet = false): KubeApi {
    return {
      get: (p) => this.query(name, p, who, quiet),
      mergePatch: async () => { throw new Error('the DOP Cluster Agent is read-only'); },
    };
  }

  // ---------------------------------------------------------------- knowledge (SPEC §5.6.5, without a model)
  private learn(c: ClusterRecord, i: AgentInventory): void {
    const know = this.o.know?.();
    if (!know) return;
    const x = this.invOf(c.name);
    const key = createHash('sha256').update(JSON.stringify([i.nodes.map((n) => n.name), i.workloads.map((w) => `${w.namespace}/${w.name}`)])).digest('hex').slice(0, 16);
    if (x.learnedHash === key) return;
    x.learnedHash = key;
    const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
    const source = { kind: 'cluster' as const, ref: c.name, title: `inventory of cluster ${c.name}`, at: this.now };
    const by = `cluster-agent:${c.name}`;
    const cl = `cluster:${slug(c.name)}`;
    const put = (i2: Parameters<KnowledgeStore['upsertLearned']>[0]) => { try { know.upsertLearned(i2); } catch (e) { this.o.log?.(`cluster ${c.name}: knowledge: ${(e as Error).message}`); } };
    put({ kind: 'node', type: 'cluster', name: slug(c.name), title: `cluster ${c.name}${i.kubernetes ? ` (Kubernetes ${i.kubernetes})` : ''}`, node: cl, status: 'accepted', confidence: 1, evidence: [`the DOP Cluster Agent of ${c.name} reports it`], source, by });
    for (const n of i.nodes.slice(0, 50)) {
      const h = `host:${slug(n.name)}`;
      if (!slug(n.name)) continue;
      put({ kind: 'node', type: 'host', name: slug(n.name), title: `node ${n.name}`, node: h, status: 'accepted', confidence: 1, evidence: [`node of cluster ${c.name}: ${n.cpu} cpu, ${n.memory} memory, kubelet ${n.kubelet}`], source, by });
      put({ kind: 'edge', type: 'edge', name: 'part-of', title: `node ${n.name} part-of cluster ${c.name}`, node: h, target: cl, rel: 'part-of', status: 'accepted', confidence: 1, evidence: [`the inventory of ${c.name} lists node ${n.name}`], source, by });
    }
    const apps = i.workloads.filter((w) => !SYSTEM_NS.has(w.namespace)).slice(0, 30);
    for (const w of apps) {
      const name = slug(w.app || w.name);
      if (!name) continue;
      const s = `service:${name}`;
      const why = `a ${w.kind} in namespace ${w.namespace} of cluster ${c.name}: is it a service of the team?`;
      put({ kind: 'node', type: 'service', name, title: w.app || w.name, node: s, status: 'review', confidence: 0.6, why, evidence: [`${w.kind} ${w.namespace}/${w.name}, images ${w.images.join(', ').slice(0, 200)}`], source, by });
      put({ kind: 'edge', type: 'edge', name: 'runs-on', title: `${w.app || w.name} runs-on cluster ${c.name}`, node: s, target: cl, rel: 'runs-on', status: 'review', confidence: 0.6, why, evidence: [`${w.kind} ${w.namespace}/${w.name}`], source, by });
    }
  }

  // ---------------------------------------------------------------- Fleet
  /** The clusters for Fleet → Clusters, in the shape of fleetClusters (fleet.ts). */
  fleet(): { name: string; title: string; read: boolean; state: 'ok' | 'attention' | 'fault' | 'unread'; why?: string; operators: never[]; nodes: { name: string; source: string; state: 'ok' | 'symptom' | 'error' | 'silent'; facts: [string, string][] }[]; scopes: never[]; hosts: string[]; agent: ClusterView & { workloads: AgentInventory['workloads']; notReady: AgentInventory['notReady']; warnings: AgentEvent[]; services: number; ingresses: string[]; pods: number; partial?: string[] } }[] {
    return this.list.filter((c) => !c.removed).map((c) => {
      const v = this.view(c);
      const x = this.invOf(c.name);
      const i = x.inventory;
      const silent = v.state !== 'connected';
      const nodes = (i?.nodes ?? []).map((n) => ({
        name: n.name, source: `agent:${c.name}`,
        state: (silent ? 'silent' : !n.ready ? 'error' : n.pressure?.length || n.cordoned ? 'symptom' : 'ok') as 'ok' | 'symptom' | 'error' | 'silent',
        facts: [['Ready', n.ready ? 'yes' : 'no'], ['CPU', n.cpu], ['Memory', n.memory], ['Kubelet', n.kubelet], ...(n.roles?.length ? [['Roles', n.roles.join(', ')]] : []), ...(n.pressure?.length ? [['Fault', n.pressure.join(', ')]] : []), ...(n.cordoned ? [['Cordoned', 'yes']] : [])] as [string, string][],
      }));
      const warnings = x.events.filter((e) => e.type === 'Warning').slice(0, 30);
      const recentWarn = warnings.filter((e) => this.now - Date.parse(e.at) < 3_600_000).length;
      const state = v.state === 'waiting' || !i ? 'unread' : silent ? 'attention' : nodes.some((n) => n.state === 'error') ? 'fault' : nodes.some((n) => n.state === 'symptom') || (i.notReady.length > 0) || recentWarn > 0 ? 'attention' : 'ok';
      const why = v.state === 'waiting' ? (v.installedAt ? 'installed, waiting for the agent to connect' : 'waiting for the agent: run the install command') : silent ? `the agent is silent since ${new Date(v.lastSeen!).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : state === 'fault' ? 'a node is not ready' : state === 'attention' ? [i!.notReady.length ? `${i!.notReady.length} pod${i!.notReady.length > 1 ? 's' : ''} not ready` : '', recentWarn ? `${recentWarn} warning${recentWarn > 1 ? 's' : ''} in the last hour` : '', nodes.some((n) => n.state === 'symptom') ? 'node pressure or cordoned' : ''].filter(Boolean).join(', ') : undefined;
      return {
        name: c.name, title: `Cluster ${c.name}`, read: !!i && v.state !== 'waiting', state, ...(why ? { why } : {}), operators: [], nodes, scopes: [], hosts: [],
        agent: { ...v, workloads: i?.workloads ?? [], notReady: i?.notReady ?? [], warnings, services: i?.services.length ?? 0, ingresses: (i?.ingresses ?? []).flatMap((g) => g.hosts).slice(0, 50), pods: Object.values(i?.pods ?? {}).reduce((a, b) => a + b, 0), ...(i?.partial?.length ? { partial: i.partial } : {}) },
      };
    });
  }

  /** Ends the waiting polls and queries (the server stops); the pictures not written yet go to the store. */
  close(): void {
    for (const n of [...this.picDirty]) this.savePicture(n, true);
    for (const w of [...this.waiters.values()]) w();
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve({ id: p.id, error: 'dop is stopping' }); }
    this.pending.clear();
  }
}
