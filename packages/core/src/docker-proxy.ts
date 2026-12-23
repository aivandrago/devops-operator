/**
 * docker-proxy (SPEC §4, §9): the only way core reaches Docker. Core holds this proxy's socket, never the Docker socket,
 * so a bug or a prompt injection in core cannot start a privileged container, mount the host or touch other containers.
 *
 * Allowed, and nothing else:
 * - `GET /_ping`, `GET /version`;
 * - `POST /containers/create` for an allowed image, with our workspace label and the worker hardening
 *   (non-root user, read-only root, all capabilities dropped, no-new-privileges, no binds, mounts, devices or host
 *   namespaces, an allowed network); the db-runner image (sql_query's clients) also on the database networks, which a
 *   worker never joins;
 * - start, exec, inspect and remove of containers that carry our label; exec start/inspect of their execs;
 * - list, which Docker answers for every container, so the proxy adds our label filter.
 */
import { existsSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { LABEL_WS } from './worker.js';

export interface DockerProxyOptions {
  /** Upstream Docker: a unix socket path. */
  upstream: string;
  /** Allowed images: exact references, or prefixes ending in "@" or ":" (e.g. "ghcr.io/acme/toolbox@"). */
  images: string[];
  /** Networks a worker may join ("none" is always allowed). */
  networks?: string[];
  /** The db-runner images (same forms as `images`): allowed as well, and only they may join `dbNetworks`. */
  dbImages?: string[];
  /** Networks only a db-runner container may join: they reach the databases. */
  dbNetworks?: string[];
  /** Workspaces this proxy serves; their label value must be one of these. */
  workspaces: string[];
  log?: (line: string) => void;
}

type Verdict = { ok: true } | { ok: false; why: string };
const DENY = (why: string): Verdict => ({ ok: false, why });
const OK: Verdict = { ok: true };

interface CreateBody {
  Image?: string;
  User?: string;
  Labels?: Record<string, string>;
  HostConfig?: Record<string, unknown>;
  Volumes?: Record<string, unknown>;
  [k: string]: unknown;
}

/** Is this container spec one we would start ourselves? Pure, so it is tested directly. */
export function checkCreate(b: CreateBody, o: Pick<DockerProxyOptions, 'images' | 'networks' | 'workspaces' | 'dbImages' | 'dbNetworks'>): Verdict {
  const img = b.Image ?? '';
  const match = (list: string[]) => list.some((i) => (i.endsWith('@') || i.endsWith(':') ? img.startsWith(i) : img === i));
  const db = match(o.dbImages ?? []);
  if (!db && !match(o.images)) return DENY(`image ${img} is not allowed`);
  const ws = b.Labels?.[LABEL_WS];
  if (!ws || !o.workspaces.includes(ws)) return DENY('missing or foreign workspace label');
  const user = String(b.User ?? '');
  if (!user || /^(0|root)(:|$)/.test(user)) return DENY('a worker never runs as root');
  if (b.Volumes && Object.keys(b.Volumes).length) return DENY('volumes are not allowed');
  const h = (b.HostConfig ?? {}) as Record<string, unknown>;
  if (h.Privileged) return DENY('privileged is not allowed');
  if (h.ReadonlyRootfs !== true) return DENY('the root file system must be read-only');
  const drop = (h.CapDrop as string[] | undefined) ?? [];
  if (!drop.includes('ALL')) return DENY('all capabilities must be dropped');
  if (((h.CapAdd as string[] | undefined) ?? []).length) return DENY('no capability may be added');
  if (!((h.SecurityOpt as string[] | undefined) ?? []).includes('no-new-privileges')) return DENY('no-new-privileges is required');
  for (const k of ['Binds', 'Mounts', 'Devices', 'DeviceRequests', 'VolumesFrom', 'Links', 'ExtraHosts']) {
    const v = h[k];
    if (Array.isArray(v) ? v.length : v) return DENY(`${k} is not allowed`);
  }
  for (const k of ['PidMode', 'IpcMode', 'UTSMode', 'UsernsMode', 'CgroupnsMode']) {
    const v = String(h[k] ?? '');
    if (v === 'host' || v.startsWith('container:')) return DENY(`${k} ${v} is not allowed`);
  }
  const netw = String(h.NetworkMode ?? 'none');
  if (netw !== 'none' && !(o.networks ?? []).includes(netw) && !(db && (o.dbNetworks ?? []).includes(netw))) return DENY(`network ${netw} is not allowed${(o.dbNetworks ?? []).includes(netw) ? ' (only the db-runner joins it)' : ''}`);
  const sec = (h.SecurityOpt as string[] | undefined) ?? [];
  if (sec.some((s) => /unconfined/.test(s))) return DENY('unconfined profiles are not allowed');
  return OK;
}

const V = '(?:/v\\d+\\.\\d+)?';
const R = {
  ping: new RegExp(`^${V}/(_ping|version)$`),
  create: new RegExp(`^${V}/containers/create$`),
  list: new RegExp(`^${V}/containers/json$`),
  container: new RegExp(`^${V}/containers/([a-zA-Z0-9_.-]+)(?:/(start|exec|json))?$`),
  exec: new RegExp(`^${V}/exec/([a-f0-9]+)/(start|json)$`),
};

export class DockerProxy {
  private readonly ours = new Map<string, boolean>();
  private server?: http.Server;
  constructor(private readonly o: DockerProxyOptions) {}

  private up(method: string, path: string, body?: Buffer, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.o.upstream, method, path, headers: { ...headers, ...(body ? { 'Content-Length': body.length } : {}) } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(parts) }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  /** Does this container carry the label of a workspace we serve? Asked upstream once per id. */
  private async isOurs(id: string): Promise<boolean> {
    const c = this.ours.get(id);
    if (c !== undefined) return c;
    const r = await this.up('GET', `/containers/${encodeURIComponent(id)}/json`);
    if (r.status !== 200) return false;
    const info = JSON.parse(r.body.toString('utf8')) as { Id: string; Name: string; Config?: { Labels?: Record<string, string> } };
    const ok = this.o.workspaces.includes(info.Config?.Labels?.[LABEL_WS] ?? '');
    for (const k of [id, info.Id, info.Name.replace(/^\//, '')]) this.ours.set(k, ok);
    return ok;
  }

  private async execIsOurs(execId: string): Promise<boolean> {
    const r = await this.up('GET', `/exec/${execId}/json`);
    if (r.status !== 200) return false;
    return this.isOurs((JSON.parse(r.body.toString('utf8')) as { ContainerID: string }).ContainerID);
  }

  /** The decision for one request, before anything reaches Docker. */
  async decide(method: string, url: string, body: Buffer): Promise<Verdict & { path?: string }> {
    const u = new URL(url, 'http://proxy');
    const p = u.pathname;
    if (method === 'GET' && R.ping.test(p)) return { ok: true, path: url };
    if (method === 'POST' && R.create.test(p)) {
      let b: CreateBody;
      try { b = JSON.parse(body.toString('utf8') || '{}') as CreateBody; } catch { return DENY('bad JSON'); }
      const v = checkCreate(b, this.o);
      return v.ok ? { ok: true, path: url } : v;
    }
    if (method === 'GET' && R.list.test(p)) {
      // Docker lists everything; we add our label so other containers stay invisible
      let f: Record<string, string[]> = {};
      try { f = JSON.parse(u.searchParams.get('filters') ?? '{}') as Record<string, string[]>; } catch { return DENY('bad filters'); }
      const labels = (f.label ?? []).filter((l) => !l.startsWith(`${LABEL_WS}=`));
      const asked = (f.label ?? []).find((l) => l.startsWith(`${LABEL_WS}=`))?.split('=')[1];
      if (asked && !this.o.workspaces.includes(asked)) return DENY('foreign workspace');
      const wsl = asked ? [`${LABEL_WS}=${asked}`] : [LABEL_WS];
      f.label = [...labels, ...wsl];
      u.searchParams.set('filters', JSON.stringify(f));
      return { ok: true, path: u.pathname + u.search };
    }
    const c = R.container.exec(p);
    if (c) {
      const [, id, action] = c;
      const allowed = (method === 'POST' && (action === 'start' || action === 'exec')) || (method === 'GET' && action === 'json') || (method === 'DELETE' && !action);
      if (!allowed) return DENY(`${method} ${p} is not allowed`);
      if (!(await this.isOurs(id!))) return DENY('not a worker container');
      if (action === 'exec') {
        let b: { Privileged?: boolean; User?: string };
        try { b = JSON.parse(body.toString('utf8') || '{}') as typeof b; } catch { return DENY('bad JSON'); }
        if (b.Privileged) return DENY('privileged exec is not allowed');
        if (b.User && /^(0|root)(:|$)/.test(b.User)) return DENY('exec as root is not allowed');
      }
      return { ok: true, path: url };
    }
    const e = R.exec.exec(p);
    if (e && ((method === 'POST' && e[2] === 'start') || (method === 'GET' && e[2] === 'json'))) {
      return (await this.execIsOurs(e[1]!)) ? { ok: true, path: url } : DENY('not a worker exec');
    }
    return DENY(`${method} ${p} is not allowed`);
  }

  private deny(res: http.ServerResponse, method: string, url: string, why: string): void {
    this.o.log?.(`denied ${method} ${url}: ${why}`);
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: `docker-proxy: ${why}` }));
  }

  listen(path: string): Promise<http.Server> {
    const server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => {
        const body = Buffer.concat(parts);
        void (async () => {
          const v = await this.decide(req.method ?? 'GET', req.url ?? '/', body);
          if (!v.ok) return this.deny(res, req.method ?? '', req.url ?? '', v.why);
          const r = await this.up(req.method!, v.path!, body.length ? body : undefined, { 'Content-Type': req.headers['content-type'] ?? 'application/json' });
          if ((req.method === 'DELETE') && r.status < 300) for (const [k] of this.ours) if (req.url?.includes(k)) this.ours.delete(k);
          res.writeHead(r.status, { 'Content-Type': r.headers['content-type'] ?? 'application/json' });
          res.end(r.body);
        })().catch((err: Error) => { res.writeHead(502); res.end(JSON.stringify({ message: `docker-proxy: ${err.message}` })); });
      });
    });
    // exec start is hijacked into a raw stream: check it, then pipe bytes both ways
    server.on('upgrade', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
      void (async () => {
        const v = await this.decide(req.method ?? 'POST', req.url ?? '/', Buffer.alloc(0));
        if (!v.ok || !R.exec.test(new URL(req.url ?? '/', 'http://p').pathname)) {
          this.o.log?.(`denied upgrade ${req.method} ${req.url}: ${v.ok ? 'only exec start may stream' : v.why}`);
          sock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        const upstream = net.connect(this.o.upstream, () => {
          const lines = [`${req.method} ${req.url} HTTP/1.1`];
          for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
          upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
          if (head.length) upstream.write(head);
          upstream.pipe(sock);
          sock.pipe(upstream);
        });
        const close = () => { upstream.destroy(); sock.destroy(); };
        upstream.on('error', close);
        sock.on('error', close);
      })().catch(() => sock.destroy());
    });
    this.server = server;
    if (existsSync(path)) unlinkSync(path);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve(server));
    });
  }

  close(): Promise<void> {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
