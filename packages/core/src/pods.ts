/**
 * Workers as Kubernetes pods (SPEC §4, §5.10.4): the same `DockerPort` the worker pool uses, so core runs a task's
 * commands in one short-lived pod per task when it runs inside a cluster, where there is no Docker.
 *
 * - One pod per task in the workers namespace, with the workspace and task labels (values made label-safe; the
 *   originals ride along as annotations).
 * - Hardened like the Docker worker: non-root, read-only root filesystem, no capabilities, no privilege escalation,
 *   seccomp RuntimeDefault, no service account token, requests and limits; /work and /tmp are memory-backed emptyDirs.
 * - Nothing secret in the pod spec: grants reach the pod per command, through the exec stream (stdin), never through
 *   the spec, the exec URL (which API servers may log) or a Secret.
 * - Commands run through the exec API over a WebSocket (channel.k8s.io v5, or v4). Kubernetes exec has no env, working
 *   folder or user, so a small sh prelude reads them from stdin first; the rest of stdin is the command's own.
 * - The network is a NetworkPolicy of the namespace (only core's egress proxy and DNS), so inspect says "egress-only".
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import type { AttachedExec, ContainerSpec, DockerPort, ExecRequest, ExecResult } from './docker.js';

export const WORKER_NAMESPACE_DEFAULT = 'hypersurgery-workers';
/** The worker pods' network, as inspect reports it: the namespace's NetworkPolicy lets them reach only the egress proxy. */
export const POD_NETWORK = 'egress-only';
const CONTAINER = 'worker';
const SA = '/var/run/secrets/kubernetes.io/serviceaccount';

/** Where the Kubernetes API is, and how core proves who it is. */
export interface KubeEndpoint {
  /** e.g. https://10.43.0.1:443 (or http://127.0.0.1:port in tests). */
  url: string;
  ca?: Buffer;
  /** Read per call: the kubelet renews the service account token on disk. */
  token?: () => string;
}

/** The API of the cluster core runs in, with its own service account; undefined outside a cluster. */
export function inClusterEndpoint(env: NodeJS.ProcessEnv = process.env, dir = SA): KubeEndpoint | undefined {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host || !existsSync(`${dir}/token`)) return undefined;
  const h = host.includes(':') ? `[${host}]` : host;
  return { url: `https://${h}:${env.KUBERNETES_SERVICE_PORT ?? 443}`, ca: readFileSync(`${dir}/ca.crt`), token: () => readFileSync(`${dir}/token`, 'utf8').trim() };
}

export class KubeError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'KubeError';
  }
}

// ------------------------------------------------------------------------------------------------ labels

const LABEL_VALUE = /^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/;

/** A label value Kubernetes accepts: the value itself when it is valid, else a readable part and a short hash. */
export function labelValue(v: string): string {
  if (v.length <= 63 && LABEL_VALUE.test(v)) return v;
  const h = createHash('sha256').update(v).digest('hex').slice(0, 10);
  const s = v.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 50).replace(/[^A-Za-z0-9]+$/, '');
  return s ? `${s}-${h}` : h;
}

/** A pod name: DNS-1123, at most 63 characters, with a random end so a pod still being deleted never collides. */
export function podName(base: string): string {
  const s = base.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-+/, '').slice(0, 56).replace(/-+$/, '');
  return `${s || 'dop'}-${randomBytes(3).toString('hex')}`;
}

/** Docker-style size ("512m", "1g", "1024k", bytes) to a Kubernetes quantity. */
function quantity(size: string): string {
  const m = /^(\d+)([kmg])?b?$/i.exec(size.trim());
  if (!m) return size;
  const unit = { k: 'Ki', m: 'Mi', g: 'Gi' }[(m[2] ?? '').toLowerCase() as 'k' | 'm' | 'g'] ?? '';
  return `${m[1]}${unit}`;
}

function ids(user: string): { runAsUser: number; runAsGroup: number } {
  const [u, g] = user.split(':');
  const runAsUser = Number(u);
  const runAsGroup = Number(g ?? u);
  if (!Number.isInteger(runAsUser) || !Number.isInteger(runAsGroup)) throw new Error(`a worker pod runs as numeric uid:gid, not "${user}"`);
  if (runAsUser === 0) throw new Error('a worker pod never runs as root');
  return { runAsUser, runAsGroup };
}

export interface KubePodsOptions {
  endpoint: KubeEndpoint;
  namespace?: string;
  /** IfNotPresent (default), Always or Never: an image imported into the node needs IfNotPresent or Never. */
  pullPolicy?: 'IfNotPresent' | 'Always' | 'Never';
  /** The docker-registry Secret (in the pods' namespace) a private registry needs. */
  pullSecret?: string;
  /** What each pod asks for; limits come from the worker pool (memory, CPUs). */
  requests?: { cpu: string; memory: string };
  /** How long a new pod may take to run (image pull included). Default 180 s. */
  startTimeoutMs?: number;
  pollMs?: number;
}

/** The pod spec of one worker: everything a reviewer needs to see in one place. Exported for tests and docs. */
export function podManifest(s: ContainerSpec, o: { namespace: string; pullPolicy: string; pullSecret?: string; requests: { cpu: string; memory: string } }): Record<string, unknown> {
  const { runAsUser, runAsGroup } = ids(s.user);
  const labels: Record<string, string> = { 'app.kubernetes.io/name': s.app ?? 'devops-operator-worker', 'app.kubernetes.io/managed-by': 'devops-operator' };
  for (const [k, v] of Object.entries(s.labels)) labels[k] = labelValue(v);
  const volumes: Record<string, unknown>[] = [];
  const mounts: Record<string, unknown>[] = [];
  Object.entries(s.tmpfs).forEach(([path, opts], i) => {
    const name = path === '/work' ? 'work' : path === '/tmp' ? 'tmp' : `scratch-${i}`;
    const size = /(?:^|,)size=([^,]+)/.exec(opts)?.[1];
    volumes.push({ name, emptyDir: { medium: 'Memory', ...(size ? { sizeLimit: quantity(size) } : {}) } });
    mounts.push({ name, mountPath: path });
  });
  const limits: Record<string, string> = {};
  if (s.memoryBytes) limits.memory = `${Math.round(s.memoryBytes / (1024 * 1024))}Mi`;
  if (s.nanoCpus) limits.cpu = `${Math.max(1, Math.round(s.nanoCpus / 1e6))}m`;
  const env = (s.env ?? []).map((e) => { const i = e.indexOf('='); return { name: e.slice(0, i), value: e.slice(i + 1) }; });
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: s.name, namespace: o.namespace, labels, annotations: { ...s.labels } },
    spec: {
      restartPolicy: 'Never',
      ...(s.deadlineSeconds ? { activeDeadlineSeconds: s.deadlineSeconds } : {}),
      ...(s.hostAliases?.length ? { hostAliases: s.hostAliases } : {}),
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      ...(o.pullSecret ? { imagePullSecrets: [{ name: o.pullSecret }] } : {}),
      hostNetwork: false, hostPID: false, hostIPC: false,
      terminationGracePeriodSeconds: 5,
      securityContext: { runAsNonRoot: true, runAsUser, runAsGroup, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{
        name: CONTAINER,
        image: s.image,
        imagePullPolicy: o.pullPolicy,
        command: s.cmd,
        workingDir: s.workdir,
        env,
        securityContext: {
          runAsNonRoot: true, runAsUser, runAsGroup,
          allowPrivilegeEscalation: false, privileged: false, readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' },
        },
        resources: { requests: { ...(s.requests ?? o.requests) }, limits },
        volumeMounts: mounts,
      }],
      volumes,
    },
  };
}

// ------------------------------------------------------------------------------------------------ the exec prelude

/**
 * Run by `sh -c` in the pod, before the command: reads the env (base64 lines), the working folder and what stdin is
 * from its stdin, then execs the command. Mode "-" leaves stdin to the command (a stream), "x" gives it none, a
 * number gives it exactly that many bytes (EOF after them, whatever the exec protocol can close).
 */
export const EXEC_PRELUDE = 'IFS= read -r n || exit 125; while [ "$n" -gt 0 ]; do IFS= read -r l || exit 125; export "$(printf %s "$l" | base64 -d)" || exit 125; n=$((n-1)); done; IFS= read -r w || exit 125; IFS= read -r m || exit 125; cd "$w" || exit 125; case "$m" in -) exec "$@";; x) exec "$@" </dev/null;; *) head -c "$m" | "$@";; esac';

/** The bytes sent first on stdin: env, working folder, stdin mode. */
export function execHeader(env: string[], workdir: string, mode: '-' | 'x' | number): Buffer {
  const lines = [String(env.length), ...env.map((e) => Buffer.from(e).toString('base64')), workdir, String(mode)];
  return Buffer.from(`${lines.join('\n')}\n`);
}

// ------------------------------------------------------------------------------------------------ WebSocket (RFC 6455)

/** A minimal WebSocket client: binary messages, ping/pong, close. Enough for the exec API, no dependency. */
export interface WsConn {
  protocol: string;
  send(b: Buffer): void;
  close(): void;
  onMessage(cb: (b: Buffer) => void): void;
  closed: Promise<void>;
}

export function wsFrame(opcode: number, payload: Buffer, mask = true): Buffer {
  const len = payload.length;
  const head: number[] = [0x80 | opcode];
  const m = mask ? 0x80 : 0;
  let ext = Buffer.alloc(0);
  if (len < 126) head.push(m | len);
  else if (len < 65536) { head.push(m | 126); ext = Buffer.alloc(2); ext.writeUInt16BE(len); }
  else { head.push(m | 127); ext = Buffer.alloc(8); ext.writeBigUInt64BE(BigInt(len)); }
  if (!mask) return Buffer.concat([Buffer.from(head), ext, payload]);
  const key = randomBytes(4);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i]! ^ key[i & 3]!;
  return Buffer.concat([Buffer.from(head), ext, key, body]);
}

/** Parses frames from a byte stream; chunks may split frames anywhere. */
export class WsParser {
  private buf: Buffer = Buffer.alloc(0);
  private frag: Buffer[] = [];
  constructor(private readonly on: (opcode: number, data: Buffer) => void) {}
  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const fin = (this.buf[0]! & 0x80) !== 0;
      const op = this.buf[0]! & 0x0f;
      const masked = (this.buf[1]! & 0x80) !== 0;
      let len = this.buf[1]! & 0x7f;
      let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const keyOff = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let data = Buffer.from(this.buf.subarray(off, off + len));
      if (masked) { const k = this.buf.subarray(keyOff, keyOff + 4); for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ k[i & 3]!; }
      this.buf = this.buf.subarray(off + len);
      if (op >= 8) { this.on(op, data); continue; }       // control frames come whole, even between fragments
      if (op !== 0) this.frag = [];
      this.frag.push(data);
      if (!fin) continue;
      data = Buffer.concat(this.frag);
      this.frag = [];
      this.on(op === 0 ? 2 : op, data);
    }
  }
}

export function wsConnect(ep: KubeEndpoint, path: string, protocols: string[], signal?: AbortSignal): Promise<WsConn> {
  const u = new URL(ep.url);
  const tls = u.protocol === 'https:';
  const key = randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Protocol': protocols.join(', '),
      ...(ep.token ? { Authorization: `Bearer ${ep.token()}` } : {}),
    };
    const opts = { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || (tls ? 443 : 80)), method: 'GET', path, headers, ...(ep.ca ? { ca: ep.ca } : {}) };
    const req = tls ? https.request(opts) : http.request(opts);
    const onAbort = () => req.destroy(new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('upgrade', (res, sock: Duplex, head: Buffer) => {
      signal?.removeEventListener('abort', onAbort);
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (res.headers['sec-websocket-accept'] !== accept) { sock.destroy(); reject(new KubeError(0, 'exec: the API server answered with a wrong WebSocket accept')); return; }
      const protocol = String(res.headers['sec-websocket-protocol'] ?? '');
      const subs: ((b: Buffer) => void)[] = [];
      let sentClose = false;
      const closed = new Promise<void>((done) => { sock.on('close', () => done()); sock.on('end', () => { sock.end(); done(); }); sock.on('error', () => done()); });
      const send = (op: number, b: Buffer) => { if (!sock.destroyed && sock.writable) sock.write(wsFrame(op, b)); };
      const parser = new WsParser((op, data) => {
        if (op === 2 || op === 1) for (const cb of subs) cb(data);
        else if (op === 9) send(10, data);
        else if (op === 8) { if (!sentClose) { sentClose = true; send(8, data.subarray(0, 2)); } sock.end(); }
      });
      sock.on('data', (c: Buffer) => parser.push(c));
      if (head.length) setImmediate(() => parser.push(head));
      signal?.addEventListener('abort', () => sock.destroy(), { once: true });
      resolve({
        protocol,
        send: (b) => send(2, b),
        close: () => { if (!sentClose) { sentClose = true; const c = Buffer.alloc(2); c.writeUInt16BE(1000); send(8, c); } setTimeout(() => sock.destroy(), 2000).unref(); },
        onMessage: (cb) => { subs.push(cb); },
        closed,
      });
    });
    req.on('response', (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        let msg = Buffer.concat(parts).toString('utf8');
        try { msg = (JSON.parse(msg) as { message?: string }).message ?? msg; } catch { /* plain text */ }
        reject(new KubeError(res.statusCode ?? 0, `exec: ${res.statusCode} ${msg.trim()}`));
      });
    });
    req.on('error', (e) => reject(signal?.aborted ? new Error('aborted') : e));
    req.end();
  });
}

/** The exit code from the exec API's status channel (3): a metav1.Status. */
export function exitCode(status: string): number | null {
  if (!status.trim()) return null;
  let s: { status?: string; reason?: string; message?: string; details?: { causes?: { reason?: string; message?: string }[] } };
  try { s = JSON.parse(status); } catch { throw new KubeError(0, `exec: ${status.trim()}`); }
  if (s.status === 'Success') return 0;
  const c = s.details?.causes?.find((x) => x.reason === 'ExitCode');
  if (s.reason === 'NonZeroExitCode' && c?.message !== undefined) return Number(c.message);
  throw new KubeError(0, `exec: ${s.message ?? s.reason ?? status.trim()}`);
}

// ------------------------------------------------------------------------------------------------ the port

type Pod = {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: { securityContext?: { runAsUser?: number; runAsGroup?: number }; containers?: { securityContext?: { runAsUser?: number; runAsGroup?: number; readOnlyRootFilesystem?: boolean; capabilities?: { drop?: string[] } } }[] };
  status?: { phase?: string; reason?: string; message?: string; containerStatuses?: { state?: { running?: unknown; waiting?: { reason?: string; message?: string }; terminated?: { reason?: string; exitCode?: number } } }[] };
};

/** Reasons a pod will not start on its own: stop waiting and say why. */
const STUCK = ['ErrImagePull', 'ImagePullBackOff', 'InvalidImageName', 'ErrImageNeverPull', 'CreateContainerConfigError', 'CreateContainerError', 'CrashLoopBackOff', 'RunContainerError'];

export class KubePods implements DockerPort {
  readonly namespace: string;
  private readonly users = new Map<string, string>();
  constructor(private readonly o: KubePodsOptions) {
    this.namespace = o.namespace ?? WORKER_NAMESPACE_DEFAULT;
  }

  /** A JSON call on the API. */
  call<T>(method: string, path: string, body?: unknown, expect: number[] = [200, 201, 202]): Promise<T> {
    const ep = this.o.endpoint;
    const u = new URL(ep.url);
    const tls = u.protocol === 'https:';
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = { Accept: 'application/json', ...(ep.token ? { Authorization: `Bearer ${ep.token()}` } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) };
      const opts = { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || (tls ? 443 : 80)), method, path, headers, timeout: 20_000, ...(ep.ca ? { ca: ep.ca } : {}) };
      const req = (tls ? https.request : http.request)(opts, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          if (!expect.includes(res.statusCode ?? 0)) {
            let msg = text;
            try { msg = (JSON.parse(text) as { message?: string }).message ?? text; } catch { /* plain text */ }
            reject(new KubeError(res.statusCode ?? 0, `kubernetes ${method} ${path.split('?')[0]}: ${res.statusCode} ${msg.trim()}`));
            return;
          }
          try { resolve((text ? JSON.parse(text) : undefined) as T); } catch { resolve(text as T); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('the Kubernetes API did not answer in 20 s')));
      req.on('error', reject);
      req.end(data);
    });
  }

  private pods(rest = ''): string { return `/api/v1/namespaces/${encodeURIComponent(this.namespace)}/pods${rest}`; }

  async create(s: ContainerSpec): Promise<string> {
    const name = podName(s.name);
    const manifest = podManifest({ ...s, name }, { namespace: this.namespace, pullPolicy: this.o.pullPolicy ?? 'IfNotPresent', ...(this.o.pullSecret ? { pullSecret: this.o.pullSecret } : {}), requests: this.o.requests ?? { cpu: '100m', memory: '128Mi' } });
    await this.call('POST', this.pods(), manifest, [201]);
    this.users.set(name, s.user);
    return name;
  }

  /** The pod is created running; this waits until it does, or says why it does not. */
  async start(id: string): Promise<void> {
    const until = Date.now() + (this.o.startTimeoutMs ?? 180_000);
    for (;;) {
      const p = await this.call<Pod>('GET', this.pods(`/${encodeURIComponent(id)}`));
      const st = p.status?.containerStatuses?.[0]?.state;
      if (p.status?.phase === 'Running' && st?.running) return;
      if (p.status?.phase === 'Failed' || p.status?.phase === 'Succeeded' || st?.terminated) throw new Error(`worker pod ${id} stopped: ${st?.terminated?.reason ?? p.status?.reason ?? p.status?.phase}`);
      const w = st?.waiting;
      if (w?.reason && STUCK.includes(w.reason)) throw new Error(`worker pod ${id} does not start: ${w.reason}${w.message ? `: ${w.message}` : ''}`);
      if (Date.now() > until) throw new Error(`worker pod ${id} did not start in time (${w?.reason ?? p.status?.phase ?? 'pending'})`);
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 500));
    }
  }

  async remove(id: string): Promise<void> {
    this.users.delete(id);
    await this.call('DELETE', this.pods(`/${encodeURIComponent(id)}?gracePeriodSeconds=0`), undefined, [200, 202, 404]);
  }

  async list(labels: Record<string, string>): Promise<{ id: string; labels: Record<string, string> }[]> {
    const sel = Object.entries(labels).map(([k, v]) => `${k}=${labelValue(v)}`).join(',');
    const r = await this.call<{ items: Pod[] }>('GET', this.pods(`?labelSelector=${encodeURIComponent(sel)}`));
    return (r.items ?? []).map((p) => {
      const l = { ...(p.metadata.labels ?? {}) };
      // the original values, where a label had to be shortened
      for (const k of Object.keys(l)) { const a = p.metadata.annotations?.[k]; if (a !== undefined && labelValue(a) === l[k]) l[k] = a; }
      return { id: p.metadata.name, labels: l };
    });
  }

  async inspect(id: string) {
    let p: Pod;
    try { p = await this.call<Pod>('GET', this.pods(`/${encodeURIComponent(id)}`)); } catch (e) {
      if (e instanceof KubeError && e.status === 404) return undefined;
      throw e;
    }
    const c = p.spec?.containers?.[0]?.securityContext ?? {};
    const pod = p.spec?.securityContext ?? {};
    const uid = c.runAsUser ?? pod.runAsUser;
    const gid = c.runAsGroup ?? pod.runAsGroup;
    return {
      running: p.status?.phase === 'Running',
      user: uid === undefined ? '' : gid === undefined ? String(uid) : `${uid}:${gid}`,
      readonlyRootfs: c.readOnlyRootFilesystem === true,
      capDrop: c.capabilities?.drop ?? [],
      network: POD_NETWORK,
    };
  }

  /** Kubernetes exec runs as the pod's user: another user cannot be had, so asking for one is an error. */
  private checkUser(id: string, user?: string): void {
    const own = this.users.get(id);
    if (user && own && user !== own && !(own.startsWith(`${user}:`) || user.startsWith(`${own}:`))) throw new Error(`worker pod ${id} runs as ${own}; a command cannot run as ${user}`);
  }

  private open(id: string, argv: string[], signal?: AbortSignal): Promise<WsConn> {
    const q = new URLSearchParams();
    for (const a of ['/bin/sh', '-c', EXEC_PRELUDE, 'dop-exec', ...argv]) q.append('command', a);
    for (const [k, v] of [['container', CONTAINER], ['stdin', 'true'], ['stdout', 'true'], ['stderr', 'true'], ['tty', 'false']] as const) q.append(k, v);
    return wsConnect(this.o.endpoint, this.pods(`/${encodeURIComponent(id)}/exec?${q.toString()}`), ['v5.channel.k8s.io', 'v4.channel.k8s.io'], signal);
  }

  async exec(id: string, req: ExecRequest): Promise<ExecResult> {
    this.checkUser(id, req.user);
    const stdin = req.stdin === undefined ? undefined : Buffer.from(req.stdin);
    const ws = await this.open(id, req.argv, req.signal);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let status = '';
    ws.onMessage((m) => {
      const ch = m[0];
      const d = m.subarray(1);
      if (ch === 1) { out.push(d); if (req.onOutput) try { req.onOutput('stdout', d); } catch { /* the screen only */ } }
      else if (ch === 2) { err.push(d); if (req.onOutput) try { req.onOutput('stderr', d); } catch { /* the screen only */ } }
      else if (ch === 3) status += d.toString('utf8');
    });
    const head = execHeader(req.env ?? [], req.workdir ?? '/work', stdin ? stdin.length : 'x');
    sendStdin(ws, stdin ? Buffer.concat([head, stdin]) : head);
    if (ws.protocol === 'v5.channel.k8s.io') ws.send(Buffer.from([255, 0])); // close stdin
    const aborted = new Promise<never>((_, reject) => {
      if (req.signal?.aborted) reject(new Error('aborted'));
      req.signal?.addEventListener('abort', () => { ws.close(); reject(new Error('aborted')); }, { once: true });
    });
    await Promise.race([ws.closed, aborted]);
    return { code: exitCode(status), stdout: Buffer.concat(out), stderr: Buffer.concat(err) };
  }

  async attach(id: string, req: Omit<ExecRequest, 'stdin'>): Promise<AttachedExec> {
    this.checkUser(id, req.user);
    const ws = await this.open(id, req.argv, req.signal);
    const outs: ((b: Buffer) => void)[] = [];
    const errs: Buffer[] = [];
    ws.onMessage((m) => {
      const d = m.subarray(1);
      if (m[0] === 1) for (const cb of outs) cb(d);
      else if (m[0] === 2 && errs.length < 64) errs.push(d);
    });
    req.signal?.addEventListener('abort', () => ws.close(), { once: true });
    sendStdin(ws, execHeader(req.env ?? [], req.workdir ?? '/work', '-'));
    const v5 = ws.protocol === 'v5.channel.k8s.io';
    return {
      write: (b) => sendStdin(ws, b),
      // v4 cannot close stdin alone: closing the stream ends the command's stdin as well
      end: () => { if (v5) ws.send(Buffer.from([255, 0])); else ws.close(); },
      onStdout: (cb) => { outs.push(cb); },
      closed: ws.closed.then(() => Buffer.concat(errs).toString('utf8')),
    };
  }

  private policies(rest = ''): string { return `/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(this.namespace)}/networkpolicies${rest}`; }

  /** Create a NetworkPolicy in the workers namespace (the database runner's egress to one address, while it runs). */
  async createPolicy(manifest: Record<string, unknown>): Promise<void> {
    await this.call('POST', this.policies(), { ...manifest, metadata: { ...(manifest.metadata as object), namespace: this.namespace } }, [201]);
  }

  async deletePolicy(name: string): Promise<void> {
    await this.call('DELETE', this.policies(`/${encodeURIComponent(name)}`), undefined, [200, 202, 404]);
  }

  /** The NetworkPolicies with all these labels (names). */
  async listPolicies(labels: Record<string, string>): Promise<string[]> {
    const sel = Object.entries(labels).map(([k, v]) => `${k}=${labelValue(v)}`).join(',');
    const r = await this.call<{ items?: { metadata: { name: string } }[] }>('GET', this.policies(`?labelSelector=${encodeURIComponent(sel)}`));
    return (r.items ?? []).map((x) => x.metadata.name);
  }

  /** Can core do what workers need here? The verbs it lacks, from a SelfSubjectAccessReview each. */
  async missingAccess(o: { db?: boolean } = {}): Promise<string[]> {
    const need: [string, string, string?, string?][] = [['create', 'pods'], ['get', 'pods'], ['list', 'pods'], ['delete', 'pods'], ['create', 'pods', 'exec'], ['get', 'pods', 'exec']];
    // the database runner: one NetworkPolicy per run, its egress to the database's address
    if (o.db) need.push(['create', 'networkpolicies', undefined, 'networking.k8s.io'], ['delete', 'networkpolicies', undefined, 'networking.k8s.io'], ['list', 'networkpolicies', undefined, 'networking.k8s.io']);
    const missing: string[] = [];
    for (const [verb, resource, subresource, group] of need) {
      const r = await this.call<{ status?: { allowed?: boolean } }>('POST', '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
        apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
        spec: { resourceAttributes: { namespace: this.namespace, verb, resource, ...(subresource ? { subresource } : {}), ...(group ? { group } : {}) } },
      }, [200, 201]);
      if (!r.status?.allowed) missing.push(`${verb} ${resource}${subresource ? `/${subresource}` : ''}`);
    }
    return missing;
  }

  /** The NetworkPolicies of the workers namespace (names), or undefined when core may not list them. */
  async networkPolicies(): Promise<string[] | undefined> {
    try {
      const r = await this.call<{ items?: { metadata: { name: string } }[] }>('GET', `/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(this.namespace)}/networkpolicies`);
      return (r.items ?? []).map((x) => x.metadata.name);
    } catch (e) {
      if (e instanceof KubeError && (e.status === 403 || e.status === 404)) return undefined;
      throw e;
    }
  }
}

/** Stdin as channel-0 messages, in pieces the API server takes. */
function sendStdin(ws: WsConn, b: Buffer): void {
  for (let i = 0; i < b.length || i === 0; i += 32 * 1024) {
    ws.send(Buffer.concat([Buffer.from([0]), b.subarray(i, i + 32 * 1024)]));
    if (!b.length) break;
  }
}
