/**
 * A small Docker Engine API client (SPEC §4, §9): only what core needs to run a worker, over a unix socket or TCP.
 * In a deployment core never holds the Docker socket itself; it talks to the restricted docker-proxy (§4), which
 * refuses everything but these calls for our image and labels.
 */
import http from 'node:http';
import type { Duplex } from 'node:stream';

export interface ContainerSpec {
  name: string;
  image: string;
  cmd: string[];
  user: string;
  workdir: string;
  labels: Record<string, string>;
  env?: string[];
  /** tmpfs mounts: path -> options (e.g. "rw,size=512m,mode=1777"). */
  tmpfs: Record<string, string>;
  network: string;
  memoryBytes?: number;
  nanoCpus?: number;
  pidsLimit?: number;
  /** Pods only: the pod is stopped after this many seconds (activeDeadlineSeconds). */
  deadlineSeconds?: number;
  /** Pods only: /etc/hosts entries (hostAliases), so a name resolves to the address core checked. */
  hostAliases?: { ip: string; hostnames: string[] }[];
  /** Pods only: what this pod asks for, instead of the pool's default requests. */
  requests?: { cpu: string; memory: string };
  /** Pods only: the app.kubernetes.io/name label (default devops-operator-worker). */
  app?: string;
  /** A native dop's local folders (local-mounts.ts): host:container:ro|rw[,z]. Never set otherwise (the docker-proxy refuses binds). */
  binds?: string[];
  /** Rootless Podman: keep-id, so the files keep their owner. */
  userns?: string;
  /** More security options (label=disable for the whole home under SELinux). */
  securityOpt?: string[];
}

export interface ExecRequest {
  argv: string[];
  env?: string[];
  user?: string;
  workdir?: string;
  stdin?: string | Buffer;
  signal?: AbortSignal;
  /** Output as it comes (the session screen); the result still has all of it. Optional for a port: without it the output comes at the end. */
  onOutput?: (stream: 'stdout' | 'stderr', chunk: Buffer) => void;
}

export interface ExecResult { code: number | null; stdout: Buffer; stderr: Buffer }

/** A long-running exec with its stdin open: bytes both ways until either side ends (the ssh agent relay). */
export interface AttachedExec {
  write(b: Buffer): void;
  /** Close stdin: the command sees EOF. */
  end(): void;
  onStdout(cb: (b: Buffer) => void): void;
  /** Resolves when the stream ends, with what the command wrote to stderr. */
  closed: Promise<string>;
}

/** Docker's stdout/stderr framing, as a stream: chunks may split frames anywhere. */
export class Demuxer {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly out: (b: Buffer) => void, private readonly err: (b: Buffer) => void) {}
  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 8) {
      const size = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + size) return;
      const body = this.buf.subarray(8, 8 + size);
      (this.buf[0] === 2 ? this.err : this.out)(body);
      this.buf = this.buf.subarray(8 + size);
    }
  }
}

/** The calls a worker needs. `DockerApi` is the real one; tests may give a fake. */
export interface DockerPort {
  create(spec: ContainerSpec): Promise<string>;
  start(id: string): Promise<void>;
  exec(id: string, req: ExecRequest): Promise<ExecResult>;
  /** A long-running exec with stdin open (optional: only the ssh agent relay needs it). */
  attach?(id: string, req: Omit<ExecRequest, 'stdin'>): Promise<AttachedExec>;
  remove(id: string): Promise<void>;
  /** Containers with all these labels (running or not). */
  list(labels: Record<string, string>): Promise<{ id: string; labels: Record<string, string> }[]>;
  inspect(id: string): Promise<{ running: boolean; user: string; readonlyRootfs: boolean; capDrop: string[]; network: string } | undefined>;
  /** Several pools (placement.ts): core's egress proxy as this worker reaches it, when not the pool's default. */
  egressUrl?(id: string): string | undefined;
  /** Several pools: the pool that holds this worker, for the session screen. */
  poolOf?(id: string): string;
}

export class DockerError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'DockerError';
  }
}

export interface DockerApiOptions {
  /** e.g. /var/run/docker.sock, or the docker-proxy socket. */
  socketPath?: string;
  /** Or a TCP endpoint, e.g. http://docker-proxy:2375. */
  url?: string;
  /** API version; default: agreed with the engine on first use (1.44 where it can, else what the engine allows). */
  version?: string;
}

/** Demultiplex Docker's stdout/stderr stream (8-byte frame headers) when the exec has no TTY. */
export function demux(buf: Buffer): { stdout: Buffer; stderr: Buffer } {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const kind = buf[i]!;
    const size = buf.readUInt32BE(i + 4);
    const chunk = buf.subarray(i + 8, i + 8 + size);
    (kind === 2 ? err : out).push(chunk);
    i += 8 + size;
  }
  return { stdout: Buffer.concat(out), stderr: Buffer.concat(err) };
}

const num = (v: string) => { const [a, b] = v.split('.').map(Number); return (a ?? 0) * 1000 + (b ?? 0); };

/** The API version to speak: 1.44 where the engine takes it, else its minimum or its maximum. */
export function pickApiVersion(engine: { ApiVersion?: string; MinAPIVersion?: string }): string {
  const want = '1.44';
  if (engine.MinAPIVersion && num(engine.MinAPIVersion) > num(want)) return engine.MinAPIVersion;
  if (engine.ApiVersion && num(engine.ApiVersion) < num(want)) return engine.ApiVersion;
  return want;
}

export class DockerApi implements DockerPort {
  private readonly base: { socketPath?: string; host?: string; port?: number };
  private v?: Promise<string>;
  /** The prefix once agreed (exec start streams after an exec create, which agreed it). */
  private vs = '/v1.44';
  constructor(o: DockerApiOptions = {}) {
    if (o.url) {
      const u = new URL(o.url);
      this.base = { host: u.hostname, port: Number(u.port || 2375) };
    } else this.base = { socketPath: o.socketPath ?? '/var/run/docker.sock' };
    if (o.version) this.v = Promise.resolve(`/v${o.version}`);
  }

  /**
   * The version prefix, agreed once with the engine (GET /version): 1.44 where the engine takes it, else its minimum
   * (Docker 29 refuses anything below 1.44) or its maximum (Docker 24 speaks up to 1.43).
   */
  private prefix(): Promise<string> {
    this.v ??= new Promise<string>((resolve) => {
      // the engine did not say: 1.44 for this call, and ask again next time
      const fallback = () => { this.v = undefined; resolve('/v1.44'); };
      const req = http.request({ ...this.base, method: 'GET', path: '/version', timeout: 10_000 }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          try { resolve(`/v${pickApiVersion(JSON.parse(Buffer.concat(parts).toString('utf8')) as { ApiVersion?: string; MinAPIVersion?: string })}`); } catch { fallback(); }
        });
      });
      req.on('timeout', () => req.destroy());
      req.on('error', fallback);
      req.end();
    });
    return this.v.then((v) => { this.vs = v; return v; });
  }

  private async call<T>(method: string, path: string, body?: unknown, expect: number[] = [200, 201, 204]): Promise<T> {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const v = await this.prefix();
    return new Promise((resolve, reject) => {
      const req = http.request({ ...this.base, method, path: v + path, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          if (!expect.includes(res.statusCode ?? 0)) {
            let msg = text;
            try { msg = (JSON.parse(text) as { message?: string }).message ?? text; } catch { /* plain text */ }
            reject(new DockerError(res.statusCode ?? 0, `docker ${method} ${path}: ${res.statusCode} ${msg.trim()}`));
            return;
          }
          if (!text) { resolve(undefined as T); return; }
          try { resolve(JSON.parse(text) as T); } catch { resolve(text as T); }
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async create(s: ContainerSpec): Promise<string> {
    const r = await this.call<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(s.name)}`, {
      Image: s.image,
      Cmd: s.cmd,
      User: s.user,
      WorkingDir: s.workdir,
      Labels: s.labels,
      Env: s.env ?? [],
      AttachStdin: false, AttachStdout: false, AttachStderr: false, Tty: false, OpenStdin: false,
      HostConfig: {
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges', ...(s.securityOpt ?? [])],
        ...(s.binds?.length ? { Binds: s.binds } : {}),
        ...(s.userns ? { UsernsMode: s.userns } : {}),
        Privileged: false,
        Tmpfs: s.tmpfs,
        NetworkMode: s.network,
        ...(s.memoryBytes ? { Memory: s.memoryBytes, MemorySwap: s.memoryBytes } : {}),
        ...(s.nanoCpus ? { NanoCpus: s.nanoCpus } : {}),
        ...(s.pidsLimit ? { PidsLimit: s.pidsLimit } : {}),
        AutoRemove: false,
        Init: true,
      },
    });
    return r.Id;
  }

  async start(id: string): Promise<void> {
    await this.call('POST', `/containers/${id}/start`, undefined, [204, 304]);
  }

  async remove(id: string): Promise<void> {
    await this.call('DELETE', `/containers/${id}?force=true&v=true`, undefined, [204, 404]);
  }

  async list(labels: Record<string, string>): Promise<{ id: string; labels: Record<string, string> }[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: Object.entries(labels).map(([k, v]) => `${k}=${v}`) }));
    const r = await this.call<{ Id: string; Labels: Record<string, string> }[]>('GET', `/containers/json?all=true&filters=${filters}`);
    return r.map((c) => ({ id: c.Id, labels: c.Labels ?? {} }));
  }

  async inspect(id: string) {
    try {
      const r = await this.call<{ State: { Running: boolean }; Config: { User: string }; HostConfig: { ReadonlyRootfs: boolean; CapDrop: string[] | null; NetworkMode: string } }>('GET', `/containers/${id}/json`);
      return { running: r.State.Running, user: r.Config.User, readonlyRootfs: r.HostConfig.ReadonlyRootfs, capDrop: r.HostConfig.CapDrop ?? [], network: r.HostConfig.NetworkMode };
    } catch (e) {
      if (e instanceof DockerError && e.status === 404) return undefined;
      throw e;
    }
  }

  async exec(id: string, q: ExecRequest): Promise<ExecResult> {
    const ex = await this.call<{ Id: string }>('POST', `/containers/${id}/exec`, {
      Cmd: q.argv,
      Env: q.env ?? [],
      ...(q.user ? { User: q.user } : {}),
      ...(q.workdir ? { WorkingDir: q.workdir } : {}),
      AttachStdin: q.stdin !== undefined, AttachStdout: true, AttachStderr: true, Tty: false,
    });
    const on = q.onOutput;
    const live = on ? new Demuxer((b) => on('stdout', b), (b) => on('stderr', b)) : undefined;
    const raw = await this.stream(`/exec/${ex.Id}/start`, { Detach: false, Tty: false }, q.stdin, q.signal, live ? (c) => { try { live.push(c); } catch { /* the screen only */ } } : undefined);
    const { stdout, stderr } = demux(raw);
    const info = await this.call<{ ExitCode: number | null; Running: boolean }>('GET', `/exec/${ex.Id}/json`);
    return { code: info.Running ? null : info.ExitCode, stdout, stderr };
  }

  async attach(id: string, q: Omit<ExecRequest, 'stdin'>): Promise<AttachedExec> {
    const ex = await this.call<{ Id: string }>('POST', `/containers/${id}/exec`, {
      Cmd: q.argv, Env: q.env ?? [], ...(q.user ? { User: q.user } : {}), ...(q.workdir ? { WorkingDir: q.workdir } : {}),
      AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false,
    });
    const data = Buffer.from(JSON.stringify({ Detach: false, Tty: false }));
    const v = await this.prefix();
    const sock = await new Promise<Duplex>((resolve, reject) => {
      const req = http.request({ ...this.base, method: 'POST', path: `${v}/exec/${ex.Id}/start`, headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Connection: 'Upgrade', Upgrade: 'tcp' } });
      req.on('upgrade', (_res, s, head) => { if (head.length) s.unshift(head); resolve(s); });
      req.on('response', (res) => {
        const e: Buffer[] = [];
        res.on('data', (c: Buffer) => e.push(c));
        res.on('end', () => reject(new DockerError(res.statusCode ?? 0, `docker exec attach: ${res.statusCode} ${Buffer.concat(e).toString('utf8').trim()}`)));
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    });
    const outs: ((b: Buffer) => void)[] = [];
    const errs: Buffer[] = [];
    const dm = new Demuxer((b) => { for (const cb of outs) cb(b); }, (b) => { if (errs.length < 64) errs.push(b); });
    sock.on('data', (c: Buffer) => dm.push(c));
    q.signal?.addEventListener('abort', () => sock.destroy(), { once: true });
    const closed = new Promise<string>((resolve) => {
      const done = () => resolve(Buffer.concat(errs).toString('utf8'));
      sock.on('end', done);
      sock.on('close', done);
      sock.on('error', done);
    });
    return {
      write: (b) => { if (!sock.destroyed) sock.write(b); },
      end: () => { if (!sock.destroyed) sock.end(); },
      onStdout: (cb) => { outs.push(cb); },
      closed,
    };
  }

  /** POST that Docker hijacks into a raw stream: write stdin (if any), half-close, read to the end. */
  private stream(path: string, body: unknown, stdin: string | Buffer | undefined, signal?: AbortSignal, onData?: (c: Buffer) => void): Promise<Buffer> {
    const data = Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const parts: Buffer[] = [];
      let sock: Duplex | undefined;
      const onAbort = () => { sock?.destroy(); req.destroy(new Error('aborted')); };
      const req = http.request({ ...this.base, method: 'POST', path: this.vs + path, headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Connection: 'Upgrade', Upgrade: 'tcp' } });
      const collect = (s: Duplex | http.IncomingMessage, head?: Buffer) => {
        if (!(s instanceof http.IncomingMessage)) sock = s;
        if (head?.length) { parts.push(head); onData?.(head); }
        s.on('data', (c: Buffer) => { parts.push(c); onData?.(c); });
        s.on('end', () => { signal?.removeEventListener('abort', onAbort); resolve(Buffer.concat(parts)); });
        s.on('close', () => { signal?.removeEventListener('abort', onAbort); resolve(Buffer.concat(parts)); });
        s.on('error', reject);
        // stdin only on the hijacked socket; then half-close, so the command sees EOF
        if (stdin !== undefined && sock) { sock.write(stdin); sock.end(); }
      };
      req.on('upgrade', (_res, s, head) => collect(s, head));
      req.on('response', (res) => {
        if ((res.statusCode ?? 0) >= 300) {
          const e: Buffer[] = [];
          res.on('data', (c: Buffer) => e.push(c));
          res.on('end', () => reject(new DockerError(res.statusCode ?? 0, `docker exec start: ${res.statusCode} ${Buffer.concat(e).toString('utf8').trim()}`)));
          return;
        }
        collect(res);
      });
      req.on('error', (e) => { if (!signal?.aborted) reject(e); else reject(new Error('aborted')); });
      signal?.addEventListener('abort', onAbort, { once: true });
      req.write(data);
      req.end();
    });
  }
}
