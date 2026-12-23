/**
 * The database runner (SPEC §5.10.13): psql and mysql run in a short-lived container or pod per call, never in core.
 * With a fake Docker and a fake cluster: the stdin protocol, nothing secret in the spec, argv or env of the runner, the
 * pod's hardening and deadline, the per-run egress policy, and that everything is removed after the call.
 */
import { describe, expect, it } from 'vitest';
import {
  DB_RUN_LABEL, DB_RUNNER_ENTRY, DbRunner, DbService, LABEL_WS, checkCreate, pickApiVersion, egressPolicy, podManifest, readCommand, runnerInput, targetOf, writeCommand,
  type ContainerSpec, type DockerPort, type ExecRequest, type ExecResult,
} from '../src/index.js';

const LOGIN = { user: 'app_rw', password: 'rw-Secret-77', readUser: 'app_ro', readPassword: 'ro-Secret-42', ca: '-----BEGIN CERTIFICATE-----\nCA-PEM\n-----END CERTIFICATE-----\n', clientCert: 'CERT-PEM-9', clientKey: 'KEY-PEM-SECRET-5' };
const SECRETS = ['rw-Secret-77', 'ro-Secret-42', 'KEY-PEM-SECRET-5', 'CERT-PEM-9', 'CA-PEM'];
const pg = { ...targetOf({ type: 'postgres', db: { host: 'db.example.com', database: 'shop' }, tools: [] } as never), hostaddr: '192.0.2.10' };
const my = { ...targetOf({ type: 'mysql', db: { host: 'db.example.com', port: 3307, database: 'shop' }, tools: [] } as never), hostaddr: '192.0.2.11' };

/** The runner's stdin, decoded as dop-db-run reads it. */
function decode(input: Buffer) {
  const text = input.toString('utf8');
  const lines = text.split('\n');
  let i = 0;
  const next = () => lines[i++]!;
  const d = (s: string) => Buffer.from(s, 'base64').toString('utf8');
  const head = next();
  const timeout = Number(next());
  const max = Number(next());
  const files: Record<string, string> = {};
  for (let n = Number(next()); n > 0; n--) { const k = next(); files[k] = d(next()); }
  const env: string[] = [];
  for (let n = Number(next()); n > 0; n--) env.push(d(next()));
  const argv: string[] = [];
  for (let n = Number(next()); n > 0; n--) argv.push(d(next()));
  return { head, timeout, max, files, env, argv, stdin: lines.slice(i).join('\n') };
}

/** A fake Docker (or, with `namespace`, a fake cluster with NetworkPolicies) that records everything. */
function fake(o: { kube?: boolean; exec?: (req: ExecRequest) => Promise<ExecResult> } = {}) {
  const log: string[] = [];
  const specs: ContainerSpec[] = [];
  const execs: ExecRequest[] = [];
  const live = new Set<string>();
  const policies = new Map<string, Record<string, unknown>>();
  const port: DockerPort & { namespace?: string; createPolicy?: unknown } = {
    ...(o.kube ? { namespace: 'hypersurgery-workers' } : {}),
    create: async (s) => { specs.push(s); live.add(s.name); log.push(`create ${s.name}`); return s.name; },
    start: async (id) => { log.push(`start ${id}`); },
    exec: async (id, req) => { execs.push(req); log.push(`exec ${id}`); return o.exec ? o.exec(req) : { code: 0, stdout: Buffer.from('a\n1\n'), stderr: Buffer.alloc(0) }; },
    remove: async (id) => { live.delete(id); log.push(`remove ${id}`); },
    list: async () => [...live].map((id) => ({ id, labels: { [LABEL_WS]: 'acme', [DB_RUN_LABEL]: 'x' } })),
    inspect: async () => undefined,
  };
  const pol = {
    createPolicy: async (m: Record<string, unknown>) => { const n = (m.metadata as { name: string }).name; policies.set(n, m); log.push(`policy ${n}`); },
    deletePolicy: async (n: string) => { policies.delete(n); log.push(`unpolicy ${n}`); },
    listPolicies: async () => [...policies.keys()],
  };
  const runner = new DbRunner({ port, image: 'dop-db-runner@sha256:abc', workspace: 'acme', network: 'bridge', ...(o.kube ? { policies: pol } : {}) });
  return { runner, log, specs, execs, live, policies };
}

describe('db runner: the stdin protocol', () => {
  it('carries argv, env and files on stdin, base64 per line, file paths in the runner\'s tmpfs; the client\'s own stdin after', () => {
    const run = readCommand(my, LOGIN, ['SELECT 1'], 'm-1');
    const d = decode(runnerInput(run, { timeoutSec: 45, maxBytes: 4096 }));
    expect(d).toMatchObject({ head: 'dop-db-run 1', timeout: 45, max: 4096 });
    expect(d.files).toEqual({ ca: LOGIN.ca, cert: 'CERT-PEM-9', key: 'KEY-PEM-SECRET-5' });
    expect(d.env).toEqual(['MYSQL_PWD=ro-Secret-42']);
    expect(d.argv[0]).toBe('mysql');
    expect(d.argv).toContain('--ssl-ca=/tmp/dop/ca');
    expect(d.argv).toContain('--ssl-key=/tmp/dop/key');
    expect(d.argv.join(' ')).not.toContain('Secret');
    expect(d.stdin).toBe(run.stdin);
    // psql: the SQL in -c arguments (new lines kept), the password and file paths in env
    const w = decode(runnerInput(writeCommand(pg, LOGIN, { text: "UPDATE t SET a = 1\nWHERE b = 'x'", dml: true, transactional: true }, 3), { timeoutSec: 1, maxBytes: 10 }));
    expect(w.env).toContain('PGPASSWORD=rw-Secret-77');
    expect(w.env).toContain('PGSSLKEY=/tmp/dop/key');
    expect(w.env).toContain('PGHOSTADDR=192.0.2.10');
    expect(w.argv.find((a) => a.startsWith('DO '))).toContain("UPDATE t SET a = 1\nWHERE b = 'x'");
  });
});

describe('db runner: Docker', () => {
  it('one hardened container per call: nothing secret in its spec or the exec request, the login only on stdin; removed after', async () => {
    const f = fake();
    const r = await f.runner.exec(readCommand(pg, LOGIN, ['SELECT 1'], 'm'), { timeoutMs: 30_000, maxBytes: 1 << 20, dest: { host: 'db.example.com', ip: '192.0.2.10', port: 5432 } });
    expect(r).toEqual({ code: 0, stdout: 'a\n1\n', stderr: '', truncated: false, timedOut: false });
    expect(f.log).toEqual([`create ${f.specs[0]!.name}`, `start ${f.specs[0]!.name}`, `exec ${f.specs[0]!.name}`, `remove ${f.specs[0]!.name}`]);
    const s = f.specs[0]!;
    expect(s).toMatchObject({ image: 'dop-db-runner@sha256:abc', user: '10002:10002', network: 'bridge', env: ['LANG=C.UTF-8'], cmd: ['sleep', String(30 + 120)], pidsLimit: 64 });
    expect(Object.keys(s.tmpfs)).toEqual(['/tmp']);
    expect(s.labels).toMatchObject({ [LABEL_WS]: 'acme', [DB_RUN_LABEL]: expect.stringMatching(/^[0-9a-f]{12}$/) });
    const ex = f.execs[0]!;
    expect(ex.argv).toEqual([DB_RUNNER_ENTRY]);
    expect(ex.env).toBeUndefined();
    const visible = JSON.stringify({ spec: s, argv: ex.argv, env: ex.env, user: ex.user, workdir: ex.workdir });
    for (const x of SECRETS) expect(visible).not.toContain(x);
    expect(decode(Buffer.from(ex.stdin!)).env).toContain('PGPASSWORD=ro-Secret-42');
    expect(f.live.size).toBe(0);
  });

  it('caps the output; a call past its time is stopped and the container removed; a failed start says so', async () => {
    const big = fake({ exec: async () => ({ code: 141, stdout: Buffer.alloc(5000, 'x'), stderr: Buffer.alloc(0) }) });
    const r = await big.runner.exec(readCommand(pg, LOGIN, ['SELECT 1'], 'm'), { timeoutMs: 1000, maxBytes: 4096 });
    expect(r).toMatchObject({ truncated: true, code: 141 });
    expect(r.stdout.length).toBe(4096);
    expect(decode(Buffer.from(big.execs[0]!.stdin!)).max).toBe(4096);

    const slow = fake({ exec: (req) => new Promise((_, reject) => req.signal!.addEventListener('abort', () => reject(new Error('aborted')))) });
    const t = await slow.runner.exec(readCommand(pg, LOGIN, ['SELECT pg_sleep(60)'], 'm'), { timeoutMs: 10, maxBytes: 100 });
    expect(t).toMatchObject({ timedOut: true, code: null });
    expect(slow.live.size).toBe(0);

    const caller = new AbortController();
    const stopped = fake({ exec: (req) => new Promise((_, reject) => req.signal!.addEventListener('abort', () => reject(new Error('aborted')))) });
    const p = stopped.runner.exec(readCommand(pg, LOGIN, ['SELECT 1'], 'm'), { timeoutMs: 60_000, maxBytes: 100, signal: caller.signal });
    setTimeout(() => caller.abort(), 5);
    expect(await p).toMatchObject({ timedOut: false, code: null, stderr: 'aborted' });
    expect(stopped.live.size).toBe(0);

    const f = fake();
    (f.runner as unknown as { o: { port: DockerPort } }).o.port.start = async () => { throw new Error('ErrImagePull'); };
    const s = await f.runner.exec(readCommand(pg, LOGIN, ['SELECT 1'], 'm'), { timeoutMs: 1000, maxBytes: 100 });
    expect(s.stderr).toBe('the database runner did not run: ErrImagePull');
    expect(f.live.size).toBe(0);
  }, 20_000);

  it('speaks the Docker API version the engine takes (Docker 29 refuses below 1.44, Docker 24 tops at 1.43)', () => {
    expect(pickApiVersion({ ApiVersion: '1.52', MinAPIVersion: '1.44' })).toBe('1.44');
    expect(pickApiVersion({ ApiVersion: '1.47', MinAPIVersion: '1.24' })).toBe('1.44');
    expect(pickApiVersion({ ApiVersion: '1.43', MinAPIVersion: '1.12' })).toBe('1.43');
    expect(pickApiVersion({ ApiVersion: '1.60', MinAPIVersion: '1.50' })).toBe('1.50');
    expect(pickApiVersion({})).toBe('1.44');
  });

  it('the docker-proxy lets the db-runner image join the database network, and no worker', () => {
    const O = { images: ['toolbox@'], networks: ['dop-workers'], workspaces: ['acme'], dbImages: ['dop-db-runner@'], dbNetworks: ['bridge'] };
    const spec = (Image: string, NetworkMode: string) => ({ Image, User: '10002:10002', Labels: { [LABEL_WS]: 'acme' }, HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], NetworkMode, Tmpfs: { '/tmp': 'rw' } } });
    expect(checkCreate(spec('dop-db-runner@sha256:abc', 'bridge'), O)).toEqual({ ok: true });
    expect(checkCreate(spec('dop-db-runner@sha256:abc', 'none'), O)).toEqual({ ok: true });
    expect(checkCreate(spec('toolbox@sha256:1', 'bridge'), O)).toEqual({ ok: false, why: 'network bridge is not allowed (only the db-runner joins it)' });
    expect(checkCreate(spec('dop-db-runner@sha256:abc', 'host'), O)).toMatchObject({ ok: false });
    expect(checkCreate({ ...spec('dop-db-runner@sha256:abc', 'bridge'), User: '0' }, O)).toMatchObject({ ok: false });
  });
});

describe('db runner: Kubernetes', () => {
  it('a pod with a deadline and no token; a NetworkPolicy lets it reach only the database, made before and deleted after', async () => {
    const f = fake({ kube: true });
    const r = await f.runner.exec(readCommand(my, LOGIN, ['SELECT 1'], 'm'), { timeoutMs: 40_000, maxBytes: 1 << 20, dest: { host: 'db.example.com', ip: '192.0.2.11', port: 3307 } });
    expect(r.code).toBe(0);
    const s = f.specs[0]!;
    const run = s.labels[DB_RUN_LABEL]!;
    const policy = `dop-db-${run}`;
    expect(f.log).toEqual([`policy ${policy}`, `create ${s.name}`, `start ${s.name}`, `exec ${s.name}`, `remove ${s.name}`, `unpolicy ${policy}`]);
    expect(f.policies.size).toBe(0);
    // the policy as it was made
    expect(egressPolicy(policy, run, { host: 'db.example.com', ip: '192.0.2.11', port: 3307 }, 'acme')).toEqual({
      apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy',
      metadata: { name: policy, labels: { 'app.kubernetes.io/name': 'devops-operator-db-runner', 'app.kubernetes.io/managed-by': 'devops-operator', [LABEL_WS]: 'acme', [DB_RUN_LABEL]: run } },
      spec: { podSelector: { matchLabels: { [DB_RUN_LABEL]: run } }, policyTypes: ['Egress'], egress: [{ to: [{ ipBlock: { cidr: '192.0.2.11/32' } }], ports: [{ protocol: 'TCP', port: 3307 }] }] },
    });
    expect((egressPolicy('p', 'r', { host: 'h', ip: '2001:db8::5', port: 5432 }, 'acme').spec as { egress: { to: { ipBlock: { cidr: string } }[] }[] }).egress[0]!.to[0]!.ipBlock.cidr).toBe('2001:db8::5/128');
    // the pod: hardened, a deadline, the name resolving to the checked address, only an emptyDir for /tmp, small
    const pod = podManifest(s, { namespace: 'hypersurgery-workers', pullPolicy: 'IfNotPresent', requests: { cpu: '100m', memory: '128Mi' } }) as { metadata: { labels: Record<string, string> }; spec: Record<string, any> };
    expect(pod.metadata.labels).toMatchObject({ [DB_RUN_LABEL]: run, 'app.kubernetes.io/name': 'devops-operator-db-runner' });
    expect(pod.spec).toMatchObject({
      restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false, activeDeadlineSeconds: 40 + 120,
      hostAliases: [{ ip: '192.0.2.11', hostnames: ['db.example.com'] }],
      securityContext: { runAsNonRoot: true, runAsUser: 10002, runAsGroup: 10002, seccompProfile: { type: 'RuntimeDefault' } },
      volumes: [{ name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } }],
    });
    const c = pod.spec.containers[0];
    expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: { drop: ['ALL'] } });
    expect(c.resources).toEqual({ requests: { cpu: '50m', memory: '64Mi' }, limits: { memory: '256Mi', cpu: '500m' } });
    expect(c.env).toEqual([{ name: 'LANG', value: 'C.UTF-8' }]);
    for (const x of SECRETS) expect(JSON.stringify(pod)).not.toContain(x);
    expect(decode(Buffer.from(f.execs[0]!.stdin!)).env).toEqual(['MYSQL_PWD=ro-Secret-42']);
  });

  it('PostgreSQL by address needs no host alias; leftovers of a crash are reaped', async () => {
    const f = fake({ kube: true });
    await f.runner.exec(readCommand(pg, LOGIN, ['SELECT 1'], 'm'), { timeoutMs: 1000, maxBytes: 100, dest: { host: '192.0.2.10', ip: '192.0.2.10', port: 5432 } });
    expect(f.specs[0]!.hostAliases).toBeUndefined();
    f.live.add('dop-db-left');
    f.policies.set('dop-db-left', {});
    expect(await f.runner.reap()).toBe(2);
    expect(f.live.size + f.policies.size).toBe(0);
  });

  it('without a way to open its egress, it does not run', async () => {
    const f = fake({ kube: true });
    (f.runner as unknown as { o: { policies?: unknown } }).o.policies = undefined;
    const r = await f.runner.exec(readCommand(pg, LOGIN, ['SELECT 1'], 'm'), { timeoutMs: 1000, maxBytes: 100, dest: { host: 'db.example.com', ip: '192.0.2.10', port: 5432 } });
    expect(r.stderr).toMatch(/NetworkPolicies/);
    expect(f.specs).toEqual([]);
  });
});

describe('db service without a runner', () => {
  it('refuses PostgreSQL and MySQL: core runs no database client itself', async () => {
    const { SqliteStateStore } = await import('@devops-operator/state');
    const { loadCatalogue } = await import('@devops-operator/resources');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'dop-norunner-'));
    writeFileSync(join(dir, 'a.yaml'), `apiVersion: devops-operator/v1alpha1
kind: Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: default, egress: ["db.example.com"] }
---
apiVersion: devops-operator/v1alpha1
kind: ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
apiVersion: devops-operator/v1alpha1
kind: Policy
metadata: { name: default }
spec: { autonomy: assisted, approvers: { W1: [lead] } }
---
apiVersion: devops-operator/v1alpha1
kind: ToolServer
metadata: { name: db, workspace: acme }
spec: { type: postgres, credential: login, egress: ["db.example.com"], db: { host: db.example.com, database: shop }, tools: [{ name: read, tier: R }] }
---
apiVersion: devops-operator/v1alpha1
kind: Credential
metadata: { name: login, workspace: acme }
spec: { type: db-login, source: { store: login } }
---
apiVersion: devops-operator/v1alpha1
kind: Agent
metadata: { name: dba, workspace: acme }
spec: { role: task, model: m, instructions: dba.md, tools: [{ server: db, allow: ["read"] }] }
`);
    writeFileSync(join(dir, 'dba.md'), 'x\n');
    const cat = loadCatalogue(dir);
    expect(cat.invalid.map((e) => e.errors)).toEqual([]);
    const db = new DbService({ store: new SqliteStateStore(':memory:'), workspace: 'acme', catalogue: () => cat, login: () => LOGIN, resolve: async () => ['192.0.2.10'] });
    const agent = (cat.find('Agent', 'dba', 'acme')!.resource as { spec: never }).spec;
    const r = await db.tools(agent, { by: 'anna', task: 'T-1' })[0]!.run({ server: 'db', sql: 'SELECT 1', why: 't' }, new AbortController().signal);
    expect(r).toEqual({ text: expect.stringContaining('no database runner here: the operator sets DOP_DB_RUNNER'), isError: true });
  });
});

describe('dop-db-run (the entry script), here with bash and no database client', () => {
  const script = new URL('../../../images/db-runner/dop-db-run', import.meta.url).pathname;
  const runScript = async (input: Buffer) => {
    const { spawn } = await import('node:child_process');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-run-')), 'dop');
    return new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const c = spawn('bash', [script], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', DOP_DB_RUN_DIR: dir } });
      let stderr = '';
      c.stderr.on('data', (b: Buffer) => { stderr += b.toString('utf8'); });
      c.on('close', (code) => resolve({ code, stderr }));
      c.stdin.end(input);
    });
  };

  it('reads what core writes (every PG variable, files, argv) and then starts the client; refuses anything else', async () => {
    // psql is not installed here: the script got through the input and failed only at the client (not 125)
    const ok = await runScript(runnerInput(readCommand(pg, LOGIN, ['SELECT 1'], 'm'), { timeoutSec: 5, maxBytes: 1000 }));
    expect(ok.code).not.toBe(125);
    expect(ok.stderr).not.toContain('dop-db-run:');
    const bad = async (run: Parameters<typeof runnerInput>[0]) => runScript(runnerInput(run, { timeoutSec: 5, maxBytes: 1000 }));
    expect(await bad({ argv: ['psql'], env: { LD_PRELOAD: '/tmp/x.so' } })).toEqual({ code: 125, stderr: 'dop-db-run: only PG*, PSQL_HISTORY and MYSQL_PWD may be set, not LD_PRELOAD\n' });
    expect(await bad({ argv: ['bash', '-c', 'id'], env: {} })).toEqual({ code: 125, stderr: 'dop-db-run: not a database client: bash\n' });
    expect(await bad({ argv: ['psql'], env: {}, files: { '../../etc/x': 'y' } })).toMatchObject({ code: 125 });
    expect(await runScript(Buffer.from('something else\n'))).toEqual({ code: 125, stderr: 'dop-db-run: unknown input (not dop-db-run 1)\n' });
  });
});
