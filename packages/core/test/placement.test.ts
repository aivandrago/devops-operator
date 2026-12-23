import { describe, expect, it } from 'vitest';
import {
  PlacedPorts, WorkerPool, capacityFlag, cpuCores, makeRedactor, memBytes, poolStatus, LABEL_TASK,
  type ContainerSpec, type DockerPort, type ExecRequest, type KubePods,
} from '../src/index.js';

/** A fake pool: records creates, can refuse to create or to start. */
class FakePort implements DockerPort {
  containers = new Map<string, { spec: ContainerSpec; running: boolean }>();
  execs: { id: string; req: ExecRequest }[] = [];
  failCreate = false;
  failStart = false;
  private n = 0;
  constructor(readonly prefix: string) {}
  async create(spec: ContainerSpec) { if (this.failCreate) throw new Error('quota exceeded'); const id = `${this.prefix}${++this.n}`; this.containers.set(id, { spec, running: false }); return id; }
  async start(id: string) { if (this.failStart) throw new Error('ImagePullBackOff'); this.containers.get(id)!.running = true; }
  async exec(id: string, req: ExecRequest) { this.execs.push({ id, req }); return { code: 0, stdout: Buffer.from(`ran in ${id}`), stderr: Buffer.alloc(0) }; }
  async remove(id: string) { this.containers.delete(id); }
  async list(labels: Record<string, string>) { return [...this.containers.entries()].filter(([, c]) => Object.entries(labels).every(([k, v]) => c.spec.labels[k] === v)).map(([id, c]) => ({ id, labels: c.spec.labels })); }
  async inspect(id: string) { const c = this.containers.get(id); return c ? { running: c.running, user: c.spec.user, readonlyRootfs: true, capDrop: ['ALL'], network: 'egress-only' } : undefined; }
}

const spec = (task: string): ContainerSpec => ({ name: `dop-${task}`, image: 'toolbox', cmd: ['sleep'], user: '10001:10001', workdir: '/work', labels: { [LABEL_TASK]: task }, env: [], tmpfs: {}, network: 'egress-only' });

function setup(accept = true, max = 2) {
  const local = new FakePort('l');
  const remote = new FakePort('r');
  const events: string[] = [];
  let ok = accept;
  const placed = new PlacedPorts({
    local, remotes: [{ name: 'pool-2', port: remote, max, egressUrl: 'http://10.200.0.2:3128', accepts: async () => ({ ok, reason: ok ? 'free' : 'host busy' }) }],
    onPlace: (e) => events.push(`${e.task}:${e.pool}:${e.why}`),
  });
  return { local, remote, placed, events, setAccept: (v: boolean) => { ok = v; } };
}

describe('worker placement over a remote pool', () => {
  it('puts at most `max` workers in the remote pool, the rest locally', async () => {
    const { local, remote, placed } = setup();
    const ids = await Promise.all(['A', 'B', 'C', 'D'].map((t) => placed.create(spec(t))));
    expect(remote.containers.size).toBe(2);
    expect(local.containers.size).toBe(2);
    expect(ids.filter((i) => placed.poolOf(i) === 'pool-2')).toHaveLength(2);
    expect(placed.counts()).toEqual({ 'pool-2': 2 });
    // a remote worker was started in create; starting it again does nothing there
    for (const id of ids) await placed.start(id);
    expect([...local.containers.values()].every((c) => c.running)).toBe(true);
    // a slot frees when its worker goes
    await placed.remove(ids.find((i) => placed.poolOf(i) === 'pool-2')!);
    const e = await placed.create(spec('E'));
    expect(placed.poolOf(e)).toBe('pool-2');
  });

  it('routes exec, inspect and the egress address by worker', async () => {
    const { local, remote, placed } = setup();
    const r = await placed.create(spec('A'));
    const l = await placed.create(spec('B'));
    await placed.create(spec('C'));
    const l2 = await placed.create(spec('D'));
    expect(placed.poolOf(r)).toBe('pool-2');
    expect(placed.poolOf(l2)).toBe('local');
    await placed.exec(r, { argv: ['true'] });
    await placed.exec(l2, { argv: ['true'] });
    expect(remote.execs.map((x) => x.id)).toEqual([r]);
    expect(local.execs.map((x) => x.id)).toEqual([l2]);
    expect(placed.egressUrl(r)).toBe('http://10.200.0.2:3128');
    expect(placed.egressUrl(l2)).toBeUndefined();
    expect((await placed.inspect(l))?.running).toBe(true);   // remote: started in create
    expect((await placed.inspect(l2))?.running).toBe(false); // local: not started yet
  });

  it('goes local while the pool does not accept, and back when it does', async () => {
    const { remote, placed, events, setAccept } = setup(false);
    const a = await placed.create(spec('A'));
    expect(placed.poolOf(a)).toBe('local');
    expect(events).toContain('A:pool-2:skipped: host busy');
    setAccept(true);
    expect(placed.poolOf(await placed.create(spec('B')))).toBe('pool-2');
    expect(remote.containers.size).toBe(1);
  });

  it('a remote pod that cannot start is removed, the task runs locally, the pool rests a while', async () => {
    let t = 1_000;
    const local = new FakePort('l');
    const remote = new FakePort('r');
    remote.failStart = true;
    const placed = new PlacedPorts({ local, remotes: [{ name: 'pool-2', port: remote, max: 2, accepts: async () => ({ ok: true, reason: '' }) }], backoffMs: 60_000, now: () => t });
    const a = await placed.create(spec('A'));
    expect(placed.poolOf(a)).toBe('local');
    expect(remote.containers.size).toBe(0);
    remote.failStart = false;
    expect(placed.poolOf(await placed.create(spec('B')))).toBe('local'); // resting
    t += 61_000;
    expect(placed.poolOf(await placed.create(spec('C')))).toBe('pool-2');
    expect(placed.counts()['pool-2']).toBe(1); // the failed slot was not kept
  });

  it('lists both pools; a pool that does not answer is left out instead of failing', async () => {
    const { local, remote, placed } = setup();
    await placed.create(spec('A'));
    await placed.create(spec('B'));
    await placed.create(spec('C'));
    expect((await placed.list({ [LABEL_TASK]: 'C' })).map((x) => x.id)).toEqual(['l1']);
    expect((await placed.list({})).length).toBe(3);
    remote.list = async () => { throw new Error('connect ECONNREFUSED'); };
    expect((await placed.list({})).map((x) => x.id)).toEqual(['l1']);
    // unknown leftovers (after a restart) are removed wherever they are
    local.containers.set('x9', { spec: spec('Z'), running: true });
    await placed.remove('x9');
    expect(local.containers.has('x9')).toBe(false);
  });

  it('the worker pool gives a remote worker the egress proxy at its own address and shows the pool', async () => {
    const { local, remote, placed } = setup();
    const egress = { grant: () => 'tok', revoke: () => undefined };
    const pool = new WorkerPool({ docker: placed, workspace: 'acme', image: 'toolbox', egress: { proxy: egress, url: 'http://dop-egress:3128' } });
    const shown: string[] = [];
    pool.onStart((_t, n) => shown.push(n));
    const redact = makeRedactor();
    for (const t of ['A', 'B', 'C']) await pool.run(t, ['curl', 'x'], { redact });
    const proxyOf = (execs: { req: ExecRequest }[]) => execs.map((e) => (e.req.env ?? []).find((x) => x.startsWith('HTTPS_PROXY='))).filter(Boolean);
    expect(proxyOf(remote.execs)).toEqual(['HTTPS_PROXY=http://A:tok@10.200.0.2:3128', 'HTTPS_PROXY=http://B:tok@10.200.0.2:3128']);
    expect(proxyOf(local.execs)).toEqual(['HTTPS_PROXY=http://C:tok@dop-egress:3128']);
    expect(shown).toEqual(['dop-acme-a (pool-2)', 'dop-acme-b (pool-2)', 'dop-acme-c']);
  });
});

describe('the capacity flag and Fleet view of a remote pool', () => {
  const fakeKube = (routes: Record<string, unknown>, ns = 'workers') => ({
    namespace: ns,
    call: async (_m: string, path: string) => { const r = routes[path.split('?')[0]!]; if (r instanceof Error) throw r; if (r === undefined) throw new Error(`404 ${path}`); return r; },
  }) as unknown as KubePods;

  it('accepts only a fresh flag that says accept', async () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    const flag = (data: Record<string, string>) => capacityFlag(fakeKube({ '/api/v1/namespaces/workers/configmaps/dop-capacity': { data } }), { now: () => now, cacheMs: 0 })();
    expect(await flag({ accept: 'true', reason: 'free', updated: '2026-12-19T11:59:30Z' })).toEqual({ ok: true, reason: 'free' });
    expect(await flag({ accept: 'false', reason: 'CI running', updated: '2026-12-19T11:59:30Z' })).toEqual({ ok: false, reason: 'CI running' });
    expect((await flag({ accept: 'true', updated: '2026-12-19T11:50:00Z' })).ok).toBe(false);
    expect((await capacityFlag(fakeKube({}), { cacheMs: 0 })()).reason).toMatch(/does not answer/);
  });

  it('reads nodes, usage, task pods and the flag; a pool that does not answer shows its link down', async () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    const kube = fakeKube({
      '/api/v1/nodes': { items: [{ metadata: { name: 'n1' }, status: { capacity: { cpu: '4', memory: '8131012Ki' }, conditions: [{ type: 'Ready', status: 'True' }] } }] },
      '/apis/metrics.k8s.io/v1beta1/nodes': { items: [{ metadata: { name: 'n1' }, usage: { cpu: '250000000n', memory: '1048576Ki' } }] },
      '/api/v1/namespaces/workers/pods': { items: [{ metadata: { name: 'dop-acme-a-1x', labels: { [LABEL_TASK]: 'OPS-1' }, annotations: { [LABEL_TASK]: 'OPS-1', 'devops-operator.workspace': 'acme' } }, status: { phase: 'Running', startTime: '2026-12-19T11:58:00Z' } }] },
      '/api/v1/namespaces/workers/configmaps/dop-capacity': { data: { accept: 'false', reason: 'CI running (2.1 cores)', updated: '2026-12-19T11:59:45Z' } },
    });
    const v = await poolStatus(kube, { name: 'pool-2', server: 'https://x:6443', max: 2, used: 1, now: () => now });
    expect(v.link.ok).toBe(true);
    expect(v.nodes).toEqual([{ name: 'n1', ready: true, cpu: { cores: 4, used: 0.25 }, memory: { bytes: 8131012 * 1024, used: 1024 ** 3 } }]);
    expect(v.pods).toEqual([{ name: 'dop-acme-a-1x', task: 'OPS-1', workspace: 'acme', phase: 'Running', started: '2026-12-19T11:58:00Z' }]);
    expect(v.capacity).toEqual({ accept: false, reason: 'CI running (2.1 cores)', updated: '2026-12-19T11:59:45Z', stale: false });
    const down = await poolStatus(fakeKube({ '/api/v1/nodes': new Error('connect ECONNREFUSED') }), { name: 'pool-2', server: 'https://x', max: 2, used: 0 });
    expect(down.link).toEqual({ ok: false, error: 'connect ECONNREFUSED' });
  });

  it('parses Kubernetes quantities', () => {
    expect(cpuCores('250m')).toBe(0.25);
    expect(cpuCores('4')).toBe(4);
    expect(memBytes('8Gi')).toBe(8 * 1024 ** 3);
    expect(memBytes('500M')).toBe(5e8);
  });
});
