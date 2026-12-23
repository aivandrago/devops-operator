/**
 * Egress allow-list (SPEC §4, §9): a worker has no route out; HTTP(S) goes through this proxy, which lets a task reach
 * only the hosts its tools need, within its workspace's ceiling. A refused host is reported (audited by core) and the
 * command fails with a 403 from the proxy, which diagnose() turns into "add the host to the ToolServer's egress".
 *
 * A task authenticates with its own token (Proxy-Authorization: Basic task:token), minted by core per task and gone
 * with it. Loopback, link-local (cloud metadata) and other always-blocked addresses are refused even for an allowed
 * name, so DNS cannot be used to reach them.
 */
import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { Catalogue } from '@devops-operator/resources';
import { modelsInForce } from './model-router.js';

// ---------------------------------------------------------------- patterns

/** "api.github.com" matches itself; "*.amazonaws.com" matches any subdomain (not the apex). Case-insensitive. */
export function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const p = pattern.toLowerCase();
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

export function hostAllowed(host: string, patterns: string[]): boolean {
  return patterns.some((p) => hostMatches(host, p));
}

/** Is everything `inner` allows also allowed by `outer`? Used to keep a tool's egress inside the workspace's. */
export function patternCovered(inner: string, outer: string[]): boolean {
  if (!inner.startsWith('*.')) return hostAllowed(inner, outer);
  const suffix = inner.slice(2).toLowerCase();
  return outer.some((o) => o.toLowerCase() === inner.toLowerCase() || (o.startsWith('*.') && suffix.endsWith(o.slice(1).toLowerCase())));
}

/**
 * The APIs of hosted AI models (SPEC §5.1.1). Under `models.localOnly` no task reaches them, whatever its ToolServers
 * allow: a tool cannot be used to send the prompt's data out instead.
 */
const MODEL_API_HOSTS: RegExp[] = [
  /(^|\.)anthropic\.com$/, /(^|\.)claude\.ai$/, /(^|\.)openai\.com$/, /\.openai\.azure\.com$/, /\.services\.ai\.azure\.com$/, /(^|\.)cognitiveservices\.azure\.com$/,
  /^generativelanguage\.googleapis\.com$/, /(^|-)aiplatform\.googleapis\.com$/, /^bedrock(-runtime|-agent-runtime)?(-fips)?\.[a-z0-9-]+\.amazonaws\.com$/,
  /(^|\.)mistral\.ai$/, /(^|\.)cohere\.(ai|com)$/, /(^|\.)groq\.com$/, /(^|\.)together\.(ai|xyz)$/, /(^|\.)openrouter\.ai$/, /(^|\.)deepseek\.com$/,
  /(^|\.)x\.ai$/, /(^|\.)fireworks\.ai$/, /(^|\.)perplexity\.ai$/, /^api-inference\.huggingface\.co$/, /(^|\.)replicate\.com$/,
];
export function modelApiHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return MODEL_API_HOSTS.some((r) => r.test(h));
}
/** Does an allow-list pattern name a hosted model API (exactly, or a wildcard that is one, e.g. *.openai.com)? */
const patternIsModelApi = (p: string) => modelApiHost(p.startsWith('*.') ? p.slice(2) : p);

/**
 * The hosts a task may reach: the egress of the agent's ToolServers, kept only where the workspace's egress covers
 * them. Returns what is allowed and what the workspace refuses (shown by `validate` and the UI).
 */
export function taskEgress(cat: Catalogue, workspace: string, toolServers: string[]): { allow: string[]; outside: string[]; localOnly?: true } {
  const ws = cat.ofKind('Workspace').find((e) => e.name === workspace)?.resource?.spec as { egress?: string[] } | undefined;
  const localOnly = modelsInForce(cat, workspace).localOnly;
  const ceiling = (ws?.egress ?? []).filter((p) => !(localOnly && patternIsModelApi(p)));
  const allow = new Set<string>();
  const outside = new Set<string>();
  for (const name of toolServers) {
    const ts = cat.ofKind('ToolServer').find((e) => e.name === name && (!e.workspace || e.workspace === workspace))?.resource?.spec as { egress?: string[] } | undefined;
    for (const p of ts?.egress ?? []) (patternCovered(p, ceiling) && !(localOnly && patternIsModelApi(p)) ? allow : outside).add(p.toLowerCase());
  }
  return { allow: [...allow].sort(), outside: [...outside].sort(), ...(localOnly ? { localOnly: true as const } : {}) };
}

// ---------------------------------------------------------------- addresses that are never reachable

/** Loopback, link-local (169.254/16 is cloud metadata), unspecified, multicast; IPv4 and IPv6. */
export function alwaysBlocked(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return a === 127 || a === 0 || (a === 169 && b === 254) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return alwaysBlocked(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fe80:') || v.startsWith('ff');
}

// ---------------------------------------------------------------- the proxy

export interface EgressGrant { task: string; workspace: string; hosts: string[]; ports?: number[] }
export interface EgressDenial { task?: string; workspace?: string; host: string; port: number; why: string }

export interface EgressProxyOptions {
  /** Extra addresses to refuse (e.g. the worker network's own range); always on top of `alwaysBlocked`. */
  blocked?: (ip: string) => boolean;
  /** For tests only: let loopback through. */
  allowLoopback?: boolean;
  /** Called on every refusal, so core can audit it. */
  onDenied?: (d: EgressDenial) => void;
  /** Is local only on for this workspace now (SPEC §5.1.1)? Then hosted model APIs are refused even when allowed. */
  localOnly?: (workspace: string) => boolean;
  resolve?: (host: string) => Promise<string[]>;
  connectTimeoutMs?: number;
}

const DEFAULT_PORTS = [443];

export class EgressProxy {
  private readonly grants = new Map<string, EgressGrant>();
  private server?: http.Server;
  constructor(private readonly o: EgressProxyOptions = {}) {}

  /** Register a task; returns its token. Registering again replaces the hosts and keeps the token. */
  grant(g: EgressGrant, token?: string): string {
    const existing = [...this.grants.entries()].find(([, v]) => v.task === g.task && v.workspace === g.workspace)?.[0];
    const t = token ?? existing ?? randomBytes(24).toString('base64url');
    if (existing && existing !== t) this.grants.delete(existing);
    this.grants.set(t, { ...g, hosts: g.hosts.map((h) => h.toLowerCase()) });
    return t;
  }

  revoke(task: string, workspace: string): void {
    for (const [t, g] of this.grants) if (g.task === task && g.workspace === workspace) this.grants.delete(t);
  }

  private who(req: http.IncomingMessage): EgressGrant | undefined {
    const h = req.headers['proxy-authorization'];
    const m = typeof h === 'string' ? /^Basic\s+(.+)$/i.exec(h) : null;
    if (!m) return undefined;
    const [, token] = Buffer.from(m[1]!, 'base64').toString('utf8').split(/:(.*)/s);
    return token ? this.grants.get(token) : undefined;
  }

  /** The decision for host:port and the address to connect to, or why not. */
  async decide(g: EgressGrant | undefined, host: string, port: number): Promise<{ ok: true; ip: string } | { ok: false; why: string }> {
    if (!g) return { ok: false, why: 'no task token' };
    if (!(g.ports ?? DEFAULT_PORTS).includes(port)) return { ok: false, why: `port ${port} is not allowed` };
    if (!hostAllowed(host, g.hosts)) return { ok: false, why: `${host} is not in the task's egress allow-list` };
    if (modelApiHost(host) && this.o.localOnly?.(g.workspace)) return { ok: false, why: `${host} is a hosted AI model API and local only is on: no data leaves for a model outside your network` };
    let ips: string[];
    if (net.isIP(host)) ips = [host];
    else {
      try { ips = this.o.resolve ? await this.o.resolve(host) : (await lookup(host, { all: true })).map((a) => a.address); } catch { return { ok: false, why: `${host} does not resolve` }; }
    }
    const blocked = (ip: string) => (alwaysBlocked(ip) && !(this.o.allowLoopback && (ip === '127.0.0.1' || ip === '::1'))) || (this.o.blocked?.(ip) ?? false);
    const ip = ips.find((a) => !blocked(a));
    if (!ip) return { ok: false, why: `${host} resolves only to blocked addresses` };
    return { ok: true, ip };
  }

  private denied(g: EgressGrant | undefined, host: string, port: number, why: string): void {
    this.o.onDenied?.({ ...(g ? { task: g.task, workspace: g.workspace } : {}), host, port, why });
  }

  listen(addr: { port: number; host?: string } | { path: string }): Promise<http.Server> {
    const server = http.createServer((req, res) => {
      // plain HTTP through the proxy (absolute URI); HTTPS uses CONNECT below
      void (async () => {
        let u: URL;
        try { u = new URL(req.url ?? ''); } catch { res.writeHead(400); res.end('absolute URL required'); return; }
        if (u.protocol !== 'http:') { res.writeHead(400); res.end('only http here; use CONNECT for https'); return; }
        const g = this.who(req);
        const port = Number(u.port || 80);
        const d = await this.decide(g, u.hostname, port);
        if (!d.ok) { this.denied(g, u.hostname, port, d.why); res.writeHead(g ? 403 : 407, { 'Proxy-Authenticate': 'Basic realm="devops-operator egress"' }); res.end(`egress: ${d.why}\n`); return; }
        const headers = { ...req.headers };
        delete headers['proxy-authorization'];
        delete headers['proxy-connection'];
        const up = http.request({ host: d.ip, port, method: req.method, path: u.pathname + u.search, headers: { ...headers, host: u.host }, timeout: this.o.connectTimeoutMs ?? 15_000 }, (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        });
        up.on('error', (e) => { if (!res.headersSent) res.writeHead(502); res.end(`egress: ${e.message}\n`); });
        req.pipe(up);
      })();
    });
    server.on('connect', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
      void (async () => {
        const [host, p] = (req.url ?? '').split(/:(?=\d+$)/);
        const port = Number(p);
        const g = this.who(req);
        if (!host || !port) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
        const d = await this.decide(g, host, port);
        if (!d.ok) {
          this.denied(g, host, port, d.why);
          sock.end(g ? `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\negress: ${d.why}\n` : 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="devops-operator egress"\r\n\r\n');
          return;
        }
        const up = net.connect({ host: d.ip, port, timeout: this.o.connectTimeoutMs ?? 15_000 }, () => {
          up.setTimeout(0);
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) up.write(head);
          up.pipe(sock);
          sock.pipe(up);
        });
        const close = () => { up.destroy(); sock.destroy(); };
        up.on('timeout', () => { sock.end('HTTP/1.1 504 Gateway Timeout\r\n\r\n'); up.destroy(); });
        up.on('error', () => { if (!sock.destroyed) sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
        sock.on('error', close);
      })().catch(() => sock.destroy());
    });
    this.server = server;
    if ('path' in addr && existsSync(addr.path)) unlinkSync(addr.path);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      if ('path' in addr) server.listen(addr.path, () => resolve(server));
      else server.listen(addr.port, addr.host ?? '0.0.0.0', () => resolve(server));
    });
  }

  address(): net.AddressInfo | undefined {
    const a = this.server?.address();
    return a && typeof a === 'object' ? a : undefined;
  }

  close(): Promise<void> {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
