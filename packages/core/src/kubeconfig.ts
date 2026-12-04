/**
 * kubeconfig minter (SPEC §9.1.3): a kubeconfig without a static token. The cluster's endpoint and CA come from the
 * cloud API with the task's minted session (`via`), and the `exec` plugin makes a token of minutes from that session.
 */
import type { MintContext, Minted, Minter } from './broker.js';
import type { ExecFn } from './minters.js';

export interface ClusterInfo { server: string; caData: string }

export function parseCluster(c: string): { kind: 'eks'; name: string } | { kind: 'gke'; project: string; location: string; name: string } {
  if (c.startsWith('eks:')) return { kind: 'eks', name: c.slice(4) };
  const m = /^gke:([^/]+)\/([^/]+)\/([^/]+)$/.exec(c);
  if (m) return { kind: 'gke', project: m[1]!, location: m[2]!, name: m[3]! };
  throw new Error(`cluster must be eks:<name> or gke:<project>/<location>/<name>, not ${c}`);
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

export function kubeconfig(exec: ExecFn): Minter {
  return {
    type: 'kubeconfig',
    async mint(ctx: MintContext): Promise<Minted> {
      const { spec } = ctx;
      if (!spec.cluster || !spec.via) throw new Error(`${ctx.name}: kubeconfig needs cluster and via`);
      const c = parseCluster(spec.cluster);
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
        env: { ...env, KUBECONFIG: '~/.kube/devops-operator' },
        files: { ...(session.files ?? {}), 'kube/config': kubeconfigYaml(name, info, plugin) },
        // the session's secrets are already registered by the broker when it minted `via`
        secrets: [],
        expiresAt: session.expiresAt,
        revoke: { via: spec.via, cluster: spec.cluster },
      };
    },
    // nothing of its own to revoke: the token comes from the `via` session, which has its own lease
    async revoke(l): Promise<string> {
      return `no static token; the session ${(l.revoke as { via: string }).via} is revoked with its own lease`;
    },
  };
}
