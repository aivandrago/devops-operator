/**
 * kubeconfig minter (SPEC §9.1.3).
 *
 * - `eks:` / `gke:`: a kubeconfig without a static token. The cluster's endpoint and CA come from the cloud API with the
 *   task's minted session (`via`), and the `exec` plugin makes a token of minutes from that session.
 * - `in-cluster`: the cluster core itself runs in. Core asks the TokenRequest API, with its own service account, for a
 *   token of one named ServiceAccount (`kubeServiceAccount: <namespace>/<name>`) that lives `ttl` (10 min at least, as
 *   Kubernetes requires). The worker gets a kubeconfig with that token, the API at `https://kubernetes.default.svc`
 *   and the cluster's CA; its egress grant gets that host for as long as it holds the credential. Such a token cannot
 *   be revoked early: it expires. Core may mint only for the ServiceAccounts its RBAC names (`tokenRequestManifest`).
 */
import type { MintContext, Minted, Minter } from './broker.js';
import type { ExecFn } from './minters.js';
import { KubeError, KubePods, type KubeEndpoint } from './pods.js';
import { HOME_NAMESPACE } from './operators.js';

export interface ClusterInfo { server: string; caData: string }

export type ParsedCluster = { kind: 'eks'; name: string } | { kind: 'gke'; project: string; location: string; name: string } | { kind: 'in-cluster' };

export function parseCluster(c: string): ParsedCluster {
  if (c === 'in-cluster') return { kind: 'in-cluster' };
  if (c.startsWith('eks:')) return { kind: 'eks', name: c.slice(4) };
  const m = /^gke:([^/]+)\/([^/]+)\/([^/]+)$/.exec(c);
  if (m) return { kind: 'gke', project: m[1]!, location: m[2]!, name: m[3]! };
  throw new Error(`cluster must be eks:<name>, gke:<project>/<location>/<name> or in-cluster, not ${c}`);
}

/** The API server as worker pods reach it (through core's egress proxy; the name is in the API server's certificate). */
export const IN_CLUSTER_SERVER = 'https://kubernetes.default.svc';
/** Kubernetes refuses a TokenRequest shorter than 10 minutes. */
export const MIN_TOKEN_SECONDS = 600;
const MAX_TOKEN_SECONDS = 3600;

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** `<namespace>/<name>` of a ServiceAccount, checked as Kubernetes would. Never kube-system. */
export function parseServiceAccount(s: string): { namespace: string; name: string } {
  const [namespace, name, ...rest] = s.split('/');
  if (rest.length || !namespace || !name || !DNS_LABEL.test(namespace) || !DNS_SUBDOMAIN.test(name)) throw new Error(`kubeServiceAccount must be <namespace>/<name> of a ServiceAccount, not "${s}"`);
  if (namespace === 'kube-system') throw new Error('kubeServiceAccount: never a ServiceAccount of kube-system');
  return { namespace, name };
}

/** The token's lifetime in seconds: `ttl`, 10 minutes by default and at least, 1 hour at most. */
export function tokenSeconds(ttl: string | undefined): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(ttl ?? '10m');
  if (!m) throw new Error(`ttl must look like 10m or 1h, not ${ttl}`);
  const s = Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
  return Math.min(Math.max(s, MIN_TOKEN_SECONDS), MAX_TOKEN_SECONDS);
}

/** Who a service account token says it is (`system:serviceaccount:<ns>:<name>`), read without checking it. */
function tokenSubject(token: string): string | undefined {
  try { return (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: string }).sub; } catch { return undefined; }
}

/** YAML for one cluster, one user with a bearer token, one context (JSON, which kubectl and Terraform read as YAML). */
export function tokenKubeconfigYaml(name: string, info: ClusterInfo, token: string): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name, cluster: { server: info.server, 'certificate-authority-data': info.caData } }],
    users: [{ name: 'devops-operator', user: { token } }],
    contexts: [{ name, context: { cluster: name, user: 'devops-operator' } }],
    'current-context': name,
  }, null, 2) + '\n';
}

/**
 * The RBAC that lets core mint tokens of these ServiceAccounts (`<namespace>/<name>`) and no others: one Role per
 * namespace with `create` on `serviceaccounts/token`, limited by `resourceNames`, bound to core's service account.
 */
export function tokenRequestManifest(serviceAccounts: string[], coreServiceAccount = 'dop-core', namespace = HOME_NAMESPACE): string {
  const byNs = new Map<string, string[]>();
  for (const s of serviceAccounts) {
    const { namespace: ns, name } = parseServiceAccount(s);
    byNs.set(ns, [...new Set([...(byNs.get(ns) ?? []), name])]);
  }
  if (!byNs.size) throw new Error('name at least one ServiceAccount as <namespace>/<name>');
  const role = 'dop-mint-tokens';
  const out: string[] = [];
  for (const [ns, names] of [...byNs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out.push(`# core (${namespace}/${coreServiceAccount}) may mint short tokens of ${names.map((n) => `${ns}/${n}`).join(', ')} and nothing else
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: ${role}, namespace: ${ns} }
rules:
  - { apiGroups: [""], resources: [serviceaccounts/token], verbs: [create], resourceNames: [${names.sort().join(', ')}] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: ${coreServiceAccount === 'dop-core' ? role : `${role}-${coreServiceAccount}`}, namespace: ${ns} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: ${role} }
subjects: [{ kind: ServiceAccount, name: ${coreServiceAccount}, namespace: ${namespace} }]
`);
  }
  return out.join('---\n');
}

/** May core mint a token of this ServiceAccount? A SelfSubjectAccessReview: nothing is minted. */
export async function canMintToken(endpoint: KubeEndpoint, serviceAccount: string): Promise<{ allowed: boolean; reason?: string }> {
  const { namespace, name } = parseServiceAccount(serviceAccount);
  const r = await new KubePods({ endpoint }).call<{ status?: { allowed?: boolean; reason?: string } }>('POST', '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
    apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
    spec: { resourceAttributes: { namespace, verb: 'create', resource: 'serviceaccounts', subresource: 'token', name } },
  }, [200, 201]);
  return { allowed: !!r.status?.allowed, ...(r.status?.reason ? { reason: r.status.reason } : {}) };
}

export interface KubeconfigOptions {
  /** The cluster core runs in (`in-cluster`): its API and core's own service account; undefined outside a cluster. */
  inCluster?: () => KubeEndpoint | undefined;
  /** The API as workers reach it. Default https://kubernetes.default.svc. */
  server?: string;
}

async function mintInCluster(ctx: MintContext, o: KubeconfigOptions): Promise<Minted> {
  const { spec } = ctx;
  if (spec.via) throw new Error(`${ctx.name}: an in-cluster kubeconfig rides on no other credential: leave out via`);
  if (!spec.kubeServiceAccount) throw new Error(`${ctx.name}: an in-cluster kubeconfig needs kubeServiceAccount: <namespace>/<name>`);
  const sa = parseServiceAccount(spec.kubeServiceAccount);
  const ep = o.inCluster?.();
  if (!ep?.token || !ep.ca) throw new Error(`${ctx.name}: core does not run in a cluster with a service account, so it cannot mint for ${spec.kubeServiceAccount}`);
  // a worker never gets core's own identity, whatever RBAC says
  if (tokenSubject(ep.token()) === `system:serviceaccount:${sa.namespace}:${sa.name}`) throw new Error(`${ctx.name}: ${spec.kubeServiceAccount} is core's own service account: name one made for the workers`);
  const seconds = tokenSeconds(spec.ttl);
  const path = `/api/v1/namespaces/${encodeURIComponent(sa.namespace)}/serviceaccounts/${encodeURIComponent(sa.name)}/token`;
  let r: { status?: { token?: string; expirationTimestamp?: string } };
  try {
    r = await new KubePods({ endpoint: ep }).call('POST', path, { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { expirationSeconds: seconds } }, [200, 201]);
  } catch (e) {
    if (e instanceof KubeError && e.status === 403) throw new Error(`${ctx.name}: core may not mint tokens of ${spec.kubeServiceAccount}: apply \`dop kube token-manifest ${spec.kubeServiceAccount}\``);
    if (e instanceof KubeError && e.status === 404) throw new Error(`${ctx.name}: no ServiceAccount ${spec.kubeServiceAccount}`);
    throw e;
  }
  const token = r.status?.token;
  if (!token) throw new Error(`${ctx.name}: the TokenRequest answer has no token`);
  const exp = Date.parse(r.status?.expirationTimestamp ?? '');
  const server = o.server ?? IN_CLUSTER_SERVER;
  const host = new URL(server).hostname;
  return {
    env: { KUBECONFIG: '~/.dop/kube/config', KUBE_CONFIG_PATH: '~/.dop/kube/config' },
    files: { 'kube/config': tokenKubeconfigYaml('in-cluster', { server, caData: ep.ca.toString('base64') }, token) },
    secrets: [token],
    egress: [host],
    expiresAt: Number.isFinite(exp) ? exp : ctx.now() + seconds * 1000,
    revoke: { serviceAccount: spec.kubeServiceAccount },
  };
}

/** YAML for one cluster, one user with an exec plugin, one context. JSON is valid YAML, and kubectl reads it. */
export function kubeconfigYaml(name: string, info: ClusterInfo, exec: { command: string; args: string[] }): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name, cluster: { server: info.server, 'certificate-authority-data': info.caData } }],
    users: [{ name: 'devops-operator', user: { exec: { apiVersion: 'client.authentication.k8s.io/v1beta1', command: exec.command, args: exec.args, interactiveMode: 'Never', provideClusterInfo: false } } }],
    contexts: [{ name, context: { cluster: name, user: 'devops-operator' } }],
    'current-context': name,
  }, null, 2) + '\n';
}

export function kubeconfig(exec: ExecFn, o: KubeconfigOptions = {}): Minter {
  return {
    type: 'kubeconfig',
    async mint(ctx: MintContext): Promise<Minted> {
      const { spec } = ctx;
      if (spec.cluster === 'in-cluster') return mintInCluster(ctx, o);
      if (!spec.cluster || !spec.via) throw new Error(`${ctx.name}: kubeconfig needs cluster and via`);
      const c = parseCluster(spec.cluster);
      if (c.kind === 'in-cluster') throw new Error('unreachable');
      const session = await ctx.dependency(spec.via);
      const env = session.env ?? {};
      let info: ClusterInfo;
      let plugin: { command: string; args: string[] };
      if (c.kind === 'eks') {
        const region = env.AWS_REGION ?? spec.region;
        if (!region) throw new Error(`${ctx.name}: set region (on this credential or on ${spec.via})`);
        const r = await exec(['aws', 'eks', 'describe-cluster', '--name', c.name, '--region', region, '--output', 'json'], env);
        if (r.code !== 0) throw new Error(`describe-cluster failed: ${r.stderr.trim().slice(0, 300)}`);
        const cl = (JSON.parse(r.stdout) as { cluster: { endpoint: string; certificateAuthority: { data: string } } }).cluster;
        info = { server: cl.endpoint, caData: cl.certificateAuthority.data };
        plugin = { command: 'aws', args: ['eks', 'get-token', '--cluster-name', c.name, '--region', region, '--output', 'json'] };
      } else {
        const r = await exec(['gcloud', 'container', 'clusters', 'describe', c.name, '--location', c.location, '--project', c.project, '--format', 'json'], env);
        if (r.code !== 0) throw new Error(`clusters describe failed: ${r.stderr.trim().slice(0, 300)}`);
        const cl = JSON.parse(r.stdout) as { endpoint: string; masterAuth: { clusterCaCertificate: string } };
        info = { server: `https://${cl.endpoint}`, caData: cl.masterAuth.clusterCaCertificate };
        plugin = { command: 'gke-gcloud-auth-plugin', args: [] };
      }
      if (!info.server.startsWith('https://')) throw new Error(`${ctx.name}: the cluster endpoint is not https`);
      const name = c.kind === 'eks' ? c.name : `${c.project}_${c.location}_${c.name}`;
      return {
        env: { ...env, KUBECONFIG: '~/.dop/kube/config' },
        files: { ...(session.files ?? {}), 'kube/config': kubeconfigYaml(name, info, plugin) },
        // the session's secrets are already registered by the broker when it minted `via`
        secrets: [],
        expiresAt: session.expiresAt,
        revoke: { via: spec.via, cluster: spec.cluster },
      };
    },
    // eks/gke: nothing of its own to revoke, the token comes from the `via` session, which has its own lease.
    // in-cluster: a TokenRequest token cannot be revoked; it expires (10 minutes by default).
    async revoke(l): Promise<string> {
      const r = l.revoke as { via?: string; serviceAccount?: string };
      if (r.serviceAccount) return `the token of ${r.serviceAccount} cannot be revoked early: it expires at ${new Date(l.expires).toISOString()}`;
      return `no static token; the session ${r.via} is revoked with its own lease`;
    },
  };
}
