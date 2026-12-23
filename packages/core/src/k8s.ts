/**
 * The Kubernetes API of the cluster core itself runs in, with the pod's own service account. Only what core needs:
 * list objects of other operators, patch one named Secret, and the approved changes (restart, scale, roll back).
 * What it may really do is decided by RBAC there.
 */
import { existsSync, readFileSync } from 'node:fs';
import { request, type Agent } from 'node:https';

export interface KubeApi {
  /** A GET on an API path, e.g. /apis/alerts.hypersurgery.dev/v1/alertrules. The body is parsed JSON, or the text of a log. */
  get(path: string): Promise<{ status: number; body: unknown }>;
  mergePatch(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** A JSON patch (RFC 6902): replaces one part exactly, with a `test` first when the caller wants no surprise. */
  jsonPatch?(path: string, ops: unknown[]): Promise<{ status: number; body: unknown }>;
}

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';
const MAX = 32 * 1024 * 1024;

/**
 * The API of the own cluster, or undefined when core does not run in one or got no service account. `agent`: how to
 * connect (a poller pod in DOP_POLLER_EGRESS=proxy mode tunnels through core's egress proxy; TLS stays end to end).
 */
export function inCluster(env: NodeJS.ProcessEnv = process.env, dir = SA, agent?: Agent): KubeApi | undefined {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host || !existsSync(`${dir}/token`)) return undefined;
  const ca = readFileSync(`${dir}/ca.crt`);
  const call = (method: string, path: string, body?: unknown, type = 'application/merge-patch+json') => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    // the kubelet renews the token on disk, so it is read for each call
    const headers: Record<string, string> = { Authorization: `Bearer ${readFileSync(`${dir}/token`, 'utf8').trim()}`, Accept: 'application/json' };
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data !== undefined) { headers['Content-Type'] = type; headers['Content-Length'] = String(Buffer.byteLength(data)); }
    const r = request({ host, port: Number(env.KUBERNETES_SERVICE_PORT ?? 443), method, path, headers, ca, timeout: 20_000, ...(agent ? { agent } : {}) }, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => { size += d.length; if (size > MAX) r.destroy(new Error('the answer is larger than 32 MiB')); else parts.push(d); });
      res.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); let j: unknown = text; if (/json/.test(res.headers['content-type'] ?? '')) { try { j = JSON.parse(text); } catch { j = undefined; } } resolve({ status: res.statusCode ?? 0, body: j }); });
      res.on('error', reject);
    });
    r.on('timeout', () => r.destroy(new Error('the Kubernetes API did not answer in 20 s')));
    r.on('error', reject);
    r.end(data);
  });
  return { get: (p) => call('GET', p), mergePatch: (p, b) => call('PATCH', p, b), jsonPatch: (p, ops) => call('PATCH', p, ops, 'application/json-patch+json') };
}
