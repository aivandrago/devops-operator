import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KubeError, KubePods, LABEL_TASK, LABEL_WS, WorkerPool, WsParser, execHeader, exitCode, labelValue, makeRedactor, podManifest, podName, wsFrame,
  type ContainerSpec,
} from '../src/index.js';

type Pod = { metadata: { name: string; labels: Record<string, string>; annotations: Record<string, string> }; spec: Record<string, unknown>; status: Record<string, unknown> };

/**
 * A fake Kubernetes API: pods in memory, access reviews, NetworkPolicies, and the exec API over a WebSocket that runs
 * the command for real on this machine (sh, base64, head, timeout), so the exec prelude is tested as it runs in a pod.
 */
class FakeKube {
  pods = new Map<string, Pod>();
  private steps = new Map<string, Record<string, unknown>[]>();
  calls: { method: string; path: string; body?: unknown }[] = [];
  execPaths: string[] = [];
  /** v5 or v4: what the server picks. */
  protocol = 'v5.channel.k8s.io';
  denied: string[] = [];
  policies: string[] | 'forbidden' = ['workers-egress-only'];
  /** Pod states the next GETs of a new pod walk through before Running. */
  startStates: Record<string, unknown>[] = [];
  /** Where "/work" really is on this machine. */
  work = mkdtempSync(join(tmpdir(), 'dop-kube-work-'));
  execStatus: number | undefined;
  server: http.Server;
  token = 'sa-token';
  children: ChildProcessWithoutNullStreams[] = [];

  constructor() {
    this.server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => this.handle(req, res, parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : undefined));
    });
    this.server.on('upgrade', (req, sock, head) => this.upgrade(req, sock, head));
  }

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close() { for (const c of this.children) c.kill(); this.server.closeAllConnections(); this.server.close(); }

  private send(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: unknown) {
    const u = new URL(req.url!, 'http://x');
    this.calls.push({ method: req.method!, path: req.url!, body });
    if (req.headers.authorization !== `Bearer ${this.token}`) return this.send(res, 401, { message: 'Unauthorized' });
    if (u.pathname === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
      const a = (body as { spec: { resourceAttributes: { verb: string; resource: string; subresource?: string } } }).spec.resourceAttributes;
      const what = `${a.verb} ${a.resource}${a.subresource ? `/${a.subresource}` : ''}`;
      return this.send(res, 201, { status: { allowed: !this.denied.includes(what) } });
    }
    const np = /^\/apis\/networking\.k8s\.io\/v1\/namespaces\/([^/]+)\/networkpolicies$/.exec(u.pathname);
    if (np) return this.policies === 'forbidden' ? this.send(res, 403, { message: 'forbidden' }) : this.send(res, 200, { items: this.policies.map((name) => ({ metadata: { name } })) });
    const m = /^\/api\/v1\/namespaces\/([^/]+)\/pods(?:\/([^/]+))?$/.exec(u.pathname);
    if (!m) return this.send(res, 404, { message: 'no such path' });
    const name = m[2] && decodeURIComponent(m[2]);
    if (req.method === 'POST' && !name) {
      const p = body as Pod;
      if (this.pods.has(p.metadata.name)) return this.send(res, 409, { message: 'already exists' });
      this.pods.set(p.metadata.name, { ...p, status: { phase: 'Pending' } });
      this.steps.set(p.metadata.name, [...this.startStates]);
      return this.send(res, 201, p);
    }
    if (req.method === 'GET' && !name) {
      const sel = (u.searchParams.get('labelSelector') ?? '').split(',').filter(Boolean).map((x) => x.split('='));
      const items = [...this.pods.values()].filter((p) => sel.every(([k, v]) => p.metadata.labels[k!] === v));
      return this.send(res, 200, { items });
    }
    const p = name ? this.pods.get(name) : undefined;
    if (!p) return this.send(res, 404, { message: `pods "${name}" not found` });
    if (req.method === 'GET') {
      const steps = this.steps.get(name!) ?? [];
      p.status = steps.length ? steps.shift()! : { phase: 'Running', containerStatuses: [{ state: { running: { startedAt: 'now' } } }] };
      return this.send(res, 200, p);
    }
    if (req.method === 'DELETE') { this.pods.delete(name!); return this.send(res, 200, p); }
    return this.send(res, 405, { message: 'no' });
  }

  private upgrade(req: http.IncomingMessage, sock: Duplex, head: Buffer) {
    const u = new URL(req.url!, 'http://x');
    this.execPaths.push(req.url!);
    const m = /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/exec$/.exec(u.pathname);
    if (req.headers.authorization !== `Bearer ${this.token}`) { sock.end('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"message":"pods/exec is forbidden"}'); return; }
    if (!m || !this.pods.has(decodeURIComponent(m[2]!))) { sock.end('HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\n\r\n{"message":"pod not found"}'); return; }
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(/,\s*/);
    if (!offered.includes(this.protocol)) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${this.protocol}\r\n\r\n`);
    const argv = u.searchParams.getAll('command');
    const child = spawn(argv[0]!, argv.slice(1), { stdio: 'pipe' });
    this.children.push(child);
    let first = true;
    const out = (ch: number) => (b: Buffer) => { if (sock.writable) sock.write(wsFrame(2, Buffer.concat([Buffer.from([ch]), b]), false)); };
    child.stdout.on('data', out(1));
    child.stderr.on('data', out(2));
    child.stdin.on('error', () => undefined);
    child.on('close', (code) => {
      const c = this.execStatus ?? code ?? 1;
      const status = c === 0 ? { metadata: {}, status: 'Success' } : { metadata: {}, status: 'Failure', reason: 'NonZeroExitCode', message: `command terminated with non-zero exit code: ${c}`, details: { causes: [{ reason: 'ExitCode', message: String(c) }] } };
      out(3)(Buffer.from(JSON.stringify(status)));
      if (sock.writable) { sock.write(wsFrame(8, Buffer.from([0x03, 0xe8]), false)); sock.end(); }
    });
    const parser = new WsParser((op, data) => {
      if (op === 8) { child.stdin.end(); child.kill(); sock.end(); return; }
      if (op !== 2) return;
      if (data[0] === 255 && this.protocol === 'v5.channel.k8s.io') { if (data[1] === 0) child.stdin.end(); return; }
      if (data[0] !== 0) return;
      let b = data.subarray(1);
      // "/work" of the pod is a temporary folder here: rewrite the prelude's working-folder line once
      if (first) { first = false; b = Buffer.from(b.toString('latin1').replace(/\n\/work(\/[^\n]*)?\n/, (_x, rest: string | undefined) => `\n${this.work}${rest ?? ''}\n`), 'latin1'); }
      child.stdin.write(b);
    });
    sock.on('data', (c: Buffer) => parser.push(c));
    sock.on('error', () => child.kill());
    sock.on('close', () => child.kill());
    if (head.length) parser.push(head);
  }
}

const spec = (o: Partial<ContainerSpec> = {}): ContainerSpec => ({
  name: 'dop-acme-plat-1', image: 'toolbox:test', cmd: ['tail', '-f', '/dev/null'], user: '10001:10001', workdir: '/work',
  labels: { [LABEL_TASK]: 'PLAT-1', [LABEL_WS]: 'acme' }, env: ['HOME=/work', 'LANG=C.UTF-8'],
  tmpfs: { '/work': 'rw,nosuid,nodev,size=512m,mode=1777', '/tmp': 'rw,nosuid,nodev,size=256m,mode=1777' },
  network: 'none', memoryBytes: 1024 * 1024 * 1024, nanoCpus: 1e9, pidsLimit: 256, ...o,
});

let kube: FakeKube;
afterEach(() => kube?.close());

async function setup(o: { protocol?: string } = {}) {
  kube = new FakeKube();
  if (o.protocol) kube.protocol = o.protocol;
  const url = await kube.listen();
  const pods = new KubePods({ endpoint: { url, token: () => 'sa-token' }, namespace: 'dop-workers', pollMs: 5, startTimeoutMs: 2000 });
  return pods;
}

describe('worker pods: the pod spec', () => {
  it('is hardened: non-root, read-only root, no capabilities, no escalation, seccomp, no token, limits, memory emptyDirs', () => {
    const m = podManifest(spec(), { namespace: 'dop-workers', pullPolicy: 'IfNotPresent', requests: { cpu: '100m', memory: '128Mi' } }) as {
      metadata: { namespace: string; labels: Record<string, string> }; spec: Record<string, unknown> & { containers: Record<string, unknown>[]; volumes: unknown[] };
    };
    expect(m.metadata.namespace).toBe('dop-workers');
    expect(m.metadata.labels).toMatchObject({ [LABEL_TASK]: 'PLAT-1', [LABEL_WS]: 'acme', 'app.kubernetes.io/managed-by': 'devops-operator' });
    expect(m.spec).toMatchObject({
      restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false, hostNetwork: false, hostPID: false, hostIPC: false,
      securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
    });
    const c = m.spec.containers[0]!;
    expect(c).toMatchObject({
      name: 'worker', image: 'toolbox:test', imagePullPolicy: 'IfNotPresent', command: ['tail', '-f', '/dev/null'], workingDir: '/work',
      securityContext: { runAsNonRoot: true, allowPrivilegeEscalation: false, privileged: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
      resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1000m', memory: '1024Mi' } },
      volumeMounts: [{ name: 'work', mountPath: '/work' }, { name: 'tmp', mountPath: '/tmp' }],
    });
    expect(c.env).toEqual([{ name: 'HOME', value: '/work' }, { name: 'LANG', value: 'C.UTF-8' }]);
    expect(m.spec.volumes).toEqual([{ name: 'work', emptyDir: { medium: 'Memory', sizeLimit: '512Mi' } }, { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '256Mi' } }]);
    expect(JSON.stringify(m)).not.toMatch(/serviceAccountName|hostPath|secret/i);
    expect(() => podManifest(spec({ user: '0:0' }), { namespace: 'n', pullPolicy: 'Never', requests: { cpu: '1', memory: '1Mi' } })).toThrow('never runs as root');
    // a private registry: the pull Secret of the namespace, and only when one is named
    expect((podManifest(spec(), { namespace: 'n', pullPolicy: 'IfNotPresent', pullSecret: 'dop-pull', requests: { cpu: '1', memory: '1Mi' } }) as { spec: { imagePullSecrets?: unknown } }).spec.imagePullSecrets).toEqual([{ name: 'dop-pull' }]);
    expect((podManifest(spec(), { namespace: 'n', pullPolicy: 'IfNotPresent', requests: { cpu: '1', memory: '1Mi' } }) as { spec: Record<string, unknown> }).spec).not.toHaveProperty('imagePullSecrets');
  });

  it('makes label values and pod names Kubernetes accepts', () => {
    expect(labelValue('PLAT-1')).toBe('PLAT-1');
    const odd = labelValue('owner/repo#12');
    expect(odd).toMatch(/^owner-repo-12-[0-9a-f]{10}$/);
    expect(labelValue('owner/repo#13')).not.toBe(odd);
    expect(labelValue('x'.repeat(80)).length).toBeLessThanOrEqual(63);
    expect(labelValue('#')).toMatch(/^[0-9a-f]{10}$/);
    const n = podName('dop-acme-Owner_Repo.12');
    expect(n).toMatch(/^dop-acme-owner-repo-12-[0-9a-f]{6}$/);
    expect(podName('d'.repeat(200)).length).toBeLessThanOrEqual(63);
  });

  it('reads the exit code from the status channel', () => {
    expect(exitCode('{"status":"Success"}')).toBe(0);
    expect(exitCode('{"status":"Failure","reason":"NonZeroExitCode","details":{"causes":[{"reason":"ExitCode","message":"7"}]}}')).toBe(7);
    expect(exitCode('')).toBeNull();
    expect(() => exitCode('{"status":"Failure","reason":"InternalError","message":"container not found"}')).toThrow('container not found');
    expect(execHeader(['A=b c'], '/work', 'x').toString()).toBe(`1\n${Buffer.from('A=b c').toString('base64')}\n/work\nx\n`);
  });

  it('frames WebSocket messages both ways, split anywhere', () => {
    const got: [number, string][] = [];
    const p = new WsParser((op, d) => got.push([op, d.toString()]));
    const big = 'y'.repeat(70_000);
    const all = Buffer.concat([wsFrame(2, Buffer.from('hello')), wsFrame(2, Buffer.from(big), false), wsFrame(9, Buffer.from('p'))]);
    for (let i = 0; i < all.length; i += 777) p.push(all.subarray(i, i + 777));
    expect(got.map(([op, d]) => [op, d.length])).toEqual([[2, 5], [2, 70_000], [9, 1]]);
    expect(got[0]![1]).toBe('hello');
  });
});

describe('worker pods: the port against a fake Kubernetes API', () => {
  it('creates, waits for, lists, inspects and deletes a pod', async () => {
    const pods = await setup();
    kube.startStates = [{ phase: 'Pending', containerStatuses: [{ state: { waiting: { reason: 'ContainerCreating' } } }] }];
    const id = await pods.create(spec({ labels: { [LABEL_TASK]: 'owner/repo#12', [LABEL_WS]: 'acme' } }));
    expect(id).toMatch(/^dop-acme-plat-1-[0-9a-f]{6}$/);
    await pods.start(id);
    const created = kube.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/namespaces/dop-workers/pods')!;
    expect((created.body as { metadata: { name: string } }).metadata.name).toBe(id);

    expect(await pods.list({ [LABEL_WS]: 'acme' })).toEqual([{ id, labels: expect.objectContaining({ [LABEL_TASK]: 'owner/repo#12', [LABEL_WS]: 'acme' }) }]);
    expect(await pods.list({ [LABEL_TASK]: 'owner/repo#12' })).toHaveLength(1);
    expect(await pods.list({ [LABEL_TASK]: 'other' })).toEqual([]);
    expect(await pods.inspect(id)).toEqual({ running: true, user: '10001:10001', readonlyRootfs: true, capDrop: ['ALL'], network: 'egress-only' });

    await pods.remove(id);
    expect(kube.calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/v1/namespaces/dop-workers/pods/${id}?gracePeriodSeconds=0` });
    expect(await pods.inspect(id)).toBeUndefined();
    await pods.remove(id); // gone already: fine
  });

  it('says why a pod does not start', async () => {
    const pods = await setup();
    kube.startStates = [{ phase: 'Pending', containerStatuses: [{ state: { waiting: { reason: 'ErrImageNeverPull', message: 'image toolbox:test is not present' } } }] }];
    const id = await pods.create(spec());
    await expect(pods.start(id)).rejects.toThrow(/does not start: ErrImageNeverPull: image toolbox:test is not present/);
  });

  for (const protocol of ['v5.channel.k8s.io', 'v4.channel.k8s.io']) {
    it(`runs commands through exec (${protocol}): env, folder and stdin through the stream, exit codes, nothing secret in the URL`, async () => {
      const pods = await setup({ protocol });
      const id = await pods.create(spec());
      await pods.start(id);
      const r = await pods.exec(id, { argv: ['sh', '-c', 'printf "%s|%s|" "$TOKEN" "$(pwd)"; cat; echo oops >&2; exit 3'], env: ['TOKEN=s3cret value', 'X=1'], stdin: 'piped data\n', user: '10001:10001' });
      expect(r.code).toBe(3);
      expect(r.stdout.toString()).toBe(`s3cret value|${kube.work}|piped data\n`);
      expect(r.stderr.toString()).toBe('oops\n');

      const ok = await pods.exec(id, { argv: ['sh', '-c', 'cat; echo done'], workdir: '/work' });
      expect(ok).toMatchObject({ code: 0 });
      expect(ok.stdout.toString()).toBe('done\n'); // no stdin: EOF at once

      const big = 'z'.repeat(200_000);
      const b = await pods.exec(id, { argv: ['wc', '-c'], stdin: big });
      expect(b.stdout.toString().trim()).toBe('200000');

      expect(kube.execPaths.length).toBe(3);
      for (const p of kube.execPaths) {
        expect(decodeURIComponent(p)).not.toContain('s3cret');
        expect(p).toContain('container=worker');
      }
      await expect(pods.exec(id, { argv: ['true'], user: 'root' })).rejects.toThrow('cannot run as root');
    }, 20_000);

    it(`keeps an attached exec open both ways (${protocol})`, async () => {
      const pods = await setup({ protocol });
      const id = await pods.create(spec());
      await pods.start(id);
      const a = await pods.attach!(id, { argv: ['cat'] });
      const got: Buffer[] = [];
      a.onStdout((b) => got.push(b));
      a.write(Buffer.from('ping '));
      a.write(Buffer.from('pong'));
      for (let i = 0; i < 100 && Buffer.concat(got).length < 9; i++) await new Promise((r) => setTimeout(r, 20));
      expect(Buffer.concat(got).toString()).toBe('ping pong');
      a.end();
      await a.closed;
    }, 20_000);
  }

  it('refuses without access, and reports what is missing', async () => {
    const pods = await setup();
    kube.token = 'other';
    await expect(pods.create(spec())).rejects.toThrow(KubeError);
    kube.token = 'sa-token';
    const id = await pods.create(spec());
    kube.token = 'other';
    await expect(pods.exec(id, { argv: ['true'] })).rejects.toThrow(/exec: 403 pods\/exec is forbidden/);
    kube.token = 'sa-token';
    expect(await pods.missingAccess()).toEqual([]);
    kube.denied = ['create pods/exec', 'delete pods'];
    expect(await pods.missingAccess()).toEqual(['delete pods', 'create pods/exec']);
    expect(await pods.networkPolicies()).toEqual(['workers-egress-only']);
    kube.policies = 'forbidden';
    expect(await pods.networkPolicies()).toBeUndefined();
  });

  it('the worker pool runs a task in its own pod, writes the grant through stdin and deletes the pod at the end', async () => {
    const pods = await setup();
    kube.execStatus = undefined;
    const pool = new WorkerPool({ docker: pods, workspace: 'acme', image: 'toolbox:test', network: 'egress-only' });
    const redact = makeRedactor();
    const r = await pool.run('PLAT-9', ['sh', '-c', 'echo "$AWS_REGION $SECRET_TOKEN"'], { redact, grant: { env: { AWS_REGION: 'eu-west-1', SECRET_TOKEN: 'tok-123' }, secrets: ['tok-123'] } });
    expect(r).toMatchObject({ code: 0, stdout: 'eu-west-1 [REDACTED]\n' });
    expect(kube.pods.size).toBe(1);
    const pod = [...kube.pods.values()][0]!;
    expect(JSON.stringify(pod)).not.toContain('tok-123');
    expect(pod.metadata.labels).toMatchObject({ [LABEL_TASK]: 'PLAT-9', [LABEL_WS]: 'acme' });
    for (const p of kube.execPaths) expect(decodeURIComponent(p)).not.toContain('tok-123');

    // a pod left from a crash is removed on start; an active one stays
    await pool.release('PLAT-9');
    expect(kube.pods.size).toBe(0);
    await pods.create(spec({ labels: { [LABEL_TASK]: 'OLD-1', [LABEL_WS]: 'acme' } }));
    await pods.create(spec({ labels: { [LABEL_TASK]: 'OTHER-1', [LABEL_WS]: 'globex' } }));
    expect(await pool.reap(() => false)).toEqual(['OLD-1']);
    expect([...kube.pods.values()].map((p) => p.metadata.labels[LABEL_WS])).toEqual(['globex']);
  }, 20_000);
});
