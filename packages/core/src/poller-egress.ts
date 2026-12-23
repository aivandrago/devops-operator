/**
 * Poller pods through core's egress proxy (SPEC §11.1.1, DOP_POLLER_EGRESS=proxy). A NetworkPolicy cannot name hosts,
 * so the pods' policy allows only core (its internal port and its egress proxy) and DNS; the proxy lets each pod reach
 * only the hosts of what core assigned to it, as it does for a task's worker.
 *
 * - `pollerEgressHosts`: core's side, the allow-list of one assignment (built by core, never by the pod).
 * - `tunnelAgent` / `proxyFetch`: the pod's side, a fetch and an https.Agent whose every connection goes through the
 *   proxy (CONNECT for https, an absolute URI for plain http), with the pod's own proxy sign-in.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { RemoteIntake } from './tracker.js';
import type { RemoteSource } from './operators.js';
import type { RemoteCheck } from './watches.js';

const defaultPort = (u: URL) => Number(u.port || (u.protocol === 'http:' ? 80 : 443));

function hostOf(url: string | undefined): { host: string; port: number } | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
    return { host: u.hostname.replace(/^\[|\]$/g, '').toLowerCase(), port: defaultPort(u) };
  } catch { return undefined; }
}

/**
 * The hosts and ports one poller pod may reach: the trackers of its intakes (the Jira site, Linear's API, the Gitea of
 * the connection), the Alertmanagers of its sources and the Kubernetes API when it lists operators, and the targets of
 * its waits (the GitHub API or Jira of the sign-in, the URL of an http wait). DNS waits ask the resolver, not the proxy.
 */
export function pollerEgressHosts(a: { intakes: RemoteIntake[]; sources: RemoteSource[]; checks: RemoteCheck[] }, kube?: { host: string; port: number }): { hosts: string[]; ports: number[] } {
  const hosts = new Set<string>();
  const ports = new Set<number>();
  const add = (x: { host: string; port: number } | undefined) => { if (x) { hosts.add(x.host); ports.add(x.port); } };
  for (const i of a.intakes) {
    const t = i.spec.type;
    if (t === 'jira') add(hostOf(String(i.spec.site ?? '')));
    else if (t === 'linear') add({ host: 'api.linear.app', port: 443 });
    else if (t === 'gitea') { try { add(hostOf((JSON.parse(i.auth) as { url?: string }).url)); } catch { /* not read: no host */ } }
  }
  for (const s of a.sources) {
    if (s.alertmanager) add(hostOf(s.alertmanager.url));
    else if (s.kube && kube) add(kube);
  }
  for (const c of a.checks) {
    const spec = c.spec as Record<string, string>;
    if (c.kind === 'http') add(hostOf(spec.url));
    else if (c.kind === 'github-checks') add(hostOf(c.signIn?.base ?? 'https://api.github.com'));
    else if (c.kind === 'jira-status') add(hostOf(c.signIn?.base));
  }
  return { hosts: [...hosts].sort(), ports: [...ports].sort((x, y) => x - y) };
}

/** Where the proxy is and how this pod signs in to it (Proxy-Authorization: Basic user:token). */
export interface ProxyRoute { url: string; user: string; token: string }

const proxyAuth = (p: ProxyRoute) => `Basic ${Buffer.from(`${p.user}:${p.token}`).toString('base64')}`;
const MAX = 32 * 1024 * 1024;

/** The proxy's refusal, with its reason ("egress: x is not in the task's egress allow-list"). */
async function refusal(res: http.IncomingMessage, target: string): Promise<Error> {
  const parts: Buffer[] = [];
  let n = 0;
  await new Promise<void>((r) => {
    res.on('data', (d: Buffer) => { if (n < 600) { parts.push(d); n += d.length; } });
    res.on('end', r); res.on('error', () => r()); res.on('close', r);
  });
  const why = Buffer.concat(parts).toString('utf8').trim().slice(0, 300);
  return new Error(`the egress proxy refused ${target}: HTTP ${res.statusCode}${why ? ` ${why}` : ''}`);
}

/** An https.Agent whose connections are CONNECT tunnels through the proxy; TLS (and its checks) stay end to end. */
export function tunnelAgent(p: ProxyRoute, timeoutMs = 15_000): https.Agent {
  const proxy = new URL(p.url);
  const agent = new https.Agent({ keepAlive: false });
  type Opts = tls.ConnectionOptions & { host?: string; port?: number | string; servername?: string };
  (agent as unknown as { createConnection: (o: Opts, cb: (e: Error | null, s?: net.Socket) => void) => undefined }).createConnection = (o, cb) => {
    const host = String(o.host ?? 'localhost').replace(/^\[|\]$/g, '');
    const port = Number(o.port ?? 443);
    const target = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
    let done = false;
    const once = (e: Error | null, s?: net.Socket) => { if (!done) { done = true; cb(e, s); } };
    const req = http.request({ host: proxy.hostname, port: defaultPort(proxy), method: 'CONNECT', path: target, headers: { Host: target, 'Proxy-Authorization': proxyAuth(p) }, timeout: timeoutMs });
    req.once('connect', (res, socket) => {
      req.setTimeout(0);
      if (res.statusCode !== 200) { socket.destroy(); once(new Error(`the egress proxy refused ${target}: HTTP ${res.statusCode}`)); return; }
      const servername = o.servername || (net.isIP(host) ? undefined : host);
      const { host: _h, port: _p, servername: _s, ...rest } = o;
      once(null, tls.connect({ ...rest, socket, host, ...(servername ? { servername } : {}) }));
    });
    // a refused CONNECT may come as a plain response
    req.once('response', (res) => { void refusal(res, target).then((e) => once(e)); });
    req.once('timeout', () => req.destroy(new Error(`the egress proxy did not answer in ${timeoutMs / 1000} s`)));
    req.once('error', (e) => once(e));
    req.end();
    return undefined;
  };
  return agent;
}

type Init = { method?: string; headers?: unknown; body?: unknown; signal?: AbortSignal | null; redirect?: string };

function headerList(h: unknown): Record<string, string> {
  if (!h) return {};
  if (typeof (h as Headers).forEach === 'function' && !(Array.isArray(h))) { const o: Record<string, string> = {}; (h as Headers).forEach((v, k) => { o[k] = v; }); return o; }
  if (Array.isArray(h)) return Object.fromEntries(h as [string, string][]);
  return { ...(h as Record<string, string>) };
}

/**
 * A fetch through the proxy: what the trackers, the Alertmanager reader and the probes call. Redirects are never
 * followed (each hop would have to be on the allow-list anyway); bodies are strings or bytes; answers at most 32 MiB.
 */
export function proxyFetch(p: ProxyRoute, timeoutMs = 30_000): (url: string, init?: Init) => Promise<Response> {
  const agent = tunnelAgent(p);
  const proxy = new URL(p.url);
  return (url, init = {}) => new Promise<Response>((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') { reject(new Error(`only http and https go through the egress proxy, not ${u.protocol}`)); return; }
    const b = init.body;
    if (b != null && typeof b !== 'string' && !(b instanceof Uint8Array)) { reject(new Error('a body through the egress proxy is a string or bytes')); return; }
    const headers = headerList(init.headers);
    const method = (init.method ?? 'GET').toUpperCase();
    if (b != null) headers['Content-Length'] = String(Buffer.byteLength(b as string | Uint8Array));
    const opts: https.RequestOptions = u.protocol === 'https:'
      ? { agent, host: u.hostname.replace(/^\[|\]$/g, ''), port: defaultPort(u), path: `${u.pathname}${u.search}`, method, headers: { Host: u.host, ...headers } }
      : { host: proxy.hostname, port: defaultPort(proxy), path: u.toString(), method, headers: { Host: u.host, ...headers, 'Proxy-Authorization': proxyAuth(p) } };
    const req = (u.protocol === 'https:' ? https : http).request(opts, (res) => {
      // plain http: the proxy's own refusal (403/407 with its reason)
      if (u.protocol === 'http:' && (res.statusCode === 403 || res.statusCode === 407) && res.headers['proxy-authenticate']) {
        void refusal(res, u.host).then(reject);
        return;
      }
      const parts: Buffer[] = [];
      let n = 0;
      res.on('data', (d: Buffer) => { n += d.length; if (n > MAX) req.destroy(new Error('the answer is larger than 32 MiB')); else parts.push(d); });
      res.on('error', reject);
      res.on('end', () => {
        const status = res.statusCode ?? 502;
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
        const nobody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
        try { resolve(new Response(nobody ? null : Buffer.concat(parts), { status: status < 200 || status > 599 ? 502 : status, headers: h })); } catch (e) { reject(e as Error); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${u.host} did not answer in ${timeoutMs / 1000} s`)));
    req.on('error', reject);
    const signal = init.signal;
    if (signal) {
      if (signal.aborted) { req.destroy(new Error('aborted')); return; }
      signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    }
    req.end(b ?? undefined);
  });
}
