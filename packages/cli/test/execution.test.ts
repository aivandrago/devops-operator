import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { doctor, podWorkerChecks } from '../src/doctor.js';
import { defaultKeyringSocket, executionConfig, TOOLBOX_DEFAULT, workersConfigured } from '../src/execution.js';
import { run } from '../src/main.js';
import { openWorkspaceState } from '@devops-operator/state';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the execution path: workers, egress, keyring', () => {
  afterEach(() => { delete process.env.DOP_DOCKER; delete process.env.DOP_WORKERS; });

  it('reads flags first, then env, with safe defaults', () => {
    expect(executionConfig({}, { XDG_RUNTIME_DIR: '/run/user/1000' })).toEqual({
      keyring: '/run/user/1000/devops-operator/keyring.sock', keyringExplicit: false, toolbox: TOOLBOX_DEFAULT, network: 'none',
    });
    expect(defaultKeyringSocket({ XDG_RUNTIME_DIR: '/x' })).toBe('/x/devops-operator/keyring.sock');
    const env = { DOP_DOCKER: '/run/dop-docker/docker.sock', DOP_WORKER_NETWORK: 'dop-workers', DOP_EGRESS: '0.0.0.0:3128', DOP_EGRESS_URL: 'http://core:3128', DOP_KEYRING: '/k.sock' };
    expect(executionConfig({}, env)).toMatchObject({
      docker: '/run/dop-docker/docker.sock', network: 'dop-workers', keyring: '/k.sock', keyringExplicit: true,
      egress: { listen: { host: '0.0.0.0', port: 3128 }, url: 'http://core:3128' },
    });
    expect(executionConfig({ 'worker-network': 'other' }, env)).toMatchObject({ network: 'other' });   // a flag wins
    expect(executionConfig({ egress: '0.0.0.0:3128' }, {})).toMatch(/go together/);
    expect(executionConfig({ egress: 'nope', 'egress-url': 'http://core:3128', docker: '/d' }, {})).toMatch(/host:port/);
    expect(executionConfig({ egress: ':3128', 'egress-url': 'http://core:3128' }, {})).toMatch(/give --docker or --workers kubernetes too/);
  });

  it('workers as pods: --workers kubernetes with a namespace, the egress proxy, no Docker', () => {
    const env = { DOP_WORKERS: 'kubernetes', DOP_EGRESS: '0.0.0.0:3128', DOP_EGRESS_URL: 'http://egress.dop.svc:3128' };
    expect(executionConfig({}, env)).toMatchObject({
      kubernetes: { namespace: 'hypersurgery-workers', pull: 'IfNotPresent' }, egress: { url: 'http://egress.dop.svc:3128' },
    });
    expect(executionConfig({ 'worker-namespace': 'w1', 'worker-pull': 'Never' }, env)).toMatchObject({ kubernetes: { namespace: 'w1', pull: 'Never' } });
    expect(executionConfig({}, env)).not.toHaveProperty('docker');
    expect(executionConfig({ docker: '/d' }, env)).toMatch(/leave out --docker/);
    expect(executionConfig({ workers: 'nomad' }, {})).toMatch(/docker or kubernetes/);
    expect(executionConfig({ workers: 'docker' }, {})).toMatch(/needs --docker/);
    expect(executionConfig({ 'worker-namespace': 'Bad_NS' }, env)).toMatch(/namespace name/);
    // the size of each worker: limits for both kinds, requests for pods only (a small cluster keeps room for its services)
    expect(executionConfig({}, { ...env, DOP_WORKER_CPUS: '0.75', DOP_WORKER_MEMORY: '1536', DOP_WORKER_REQUESTS: '250m,512Mi' })).toMatchObject({ size: { cpus: 0.75, memoryMb: 1536, requests: { cpu: '250m', memory: '512Mi' } } });
    expect(executionConfig({}, env)).not.toHaveProperty('size');
    expect(executionConfig({ 'worker-cpus': '0' }, env)).toMatch(/--worker-cpus is a number/);
    expect(executionConfig({ 'worker-memory': '1.5' }, env)).toMatch(/--worker-memory is MiB/);
    expect(executionConfig({ 'worker-requests': '1 cpu' }, env)).toMatch(/--worker-requests is cpu,memory/);
    expect(executionConfig({ 'worker-requests': '250m,512Mi', docker: '/d' }, {})).toMatch(/is for pods/);
    expect(executionConfig({ 'worker-pull': 'sometimes' }, env)).toMatch(/IfNotPresent, Never or Always/);
    expect(workersConfigured({ DOP_WORKERS: 'kubernetes' })).toBe(true);
    expect(workersConfigured({ DOP_DOCKER: '/d' })).toBe(true);
    expect(workersConfigured({})).toBe(false);
  });

  it('serve with pod workers refuses to start outside a cluster', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-exec-'));
    const r = await cli('serve', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none', '--listen', '127.0.0.1:0', '--workers', 'kubernetes');
    expect(r.code).toBe(2);
    expect(r.err).toContain('--workers kubernetes: core does not run in a cluster');
  });

  it('doctor reports the pod worker setup: access, NetworkPolicy, egress', async () => {
    let denied: string[] = [];
    let policies: string[] = ['workers-egress-only'];
    const srv = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url!.startsWith('/apis/authorization.k8s.io/')) {
          const a = JSON.parse(Buffer.concat(parts).toString()).spec.resourceAttributes as { verb: string; resource: string; subresource?: string; namespace: string };
          res.end(JSON.stringify({ status: { allowed: a.namespace === 'w1' && !denied.includes(`${a.verb} ${a.resource}${a.subresource ? `/${a.subresource}` : ''}`) } }));
        } else res.end(JSON.stringify({ items: policies.map((name) => ({ metadata: { name } })) }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const endpoint = { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
    try {
      let r = await podWorkerChecks('w1', 'IfNotPresent', 'toolbox:m8', 'http://egress:3128', {}, endpoint);
      expect(r).toEqual([
        ['ok', 'workers', 'pods of toolbox:m8 in namespace w1 (pull IfNotPresent): core may create, exec in and delete them'],
        ['ok', 'network', 'NetworkPolicy in w1: workers-egress-only'],
        ['ok', 'egress', 'workers use http://egress:3128'],
      ]);
      denied = ['create pods/exec']; policies = [];
      r = await podWorkerChecks('w1', 'IfNotPresent', 'toolbox:m8', undefined, {}, endpoint);
      expect(r[0]).toEqual(['fail', 'workers', 'pods in namespace w1: core may not create pods/exec (apply the workers Role and RoleBinding)']);
      expect(r[1]![0]).toBe('fail');
      expect(r[2]![0]).toBe('warn');
    } finally { srv.close(); }

    // outside a cluster, doctor says so
    const dir = mkdtempSync(join(tmpdir(), 'dop-exec-'));
    const out: string[] = [];
    await doctor(['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme'], { out: (s) => out.push(s), err: () => undefined }, { PATH: process.env.PATH, DOP_WORKERS: 'kubernetes' });
    expect(out.join('\n')).toMatch(/^fail workers +--workers kubernetes, but core does not run in a cluster/m);
  });

  it('serve refuses a keyring bridge that was named but is not there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-exec-'));
    const r = await cli('serve', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none', '--listen', '127.0.0.1:0', '--keyring', join(dir, 'missing.sock'));
    expect(r.code).toBe(2);
    expect(r.err).toContain('no keyring bridge at');
  });

  it('with workers configured, the CLI queues a ticket for serve and never runs commands on its host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-exec-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      agentCalls: { plan: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform fmt -check .' } }] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    process.env.DOP_DOCKER = '/run/dop-docker/docker.sock';
    expect((await cli('task', 'new', 'PLAT-7', 'Resize', ...common)).out).toBe('PLAT-7: queued; serve picks it up on its next tick');
    const ran = await cli('task', 'run', 'PLAT-7', ...common);
    expect(ran.code).toBe(0);
    const st = openWorkspaceState(join(dir, 'data'), 'acme');
    const cmd = st.auditRows(0, 1000).find((x) => x.kind === 'run');
    st.close();
    expect(cmd?.data).toMatchObject({ argv: ['terraform', 'fmt', '-check', '.'], code: 126, error: 'commands run only in workers: let serve run this ticket' });
  }, 20_000);

  it('with pod workers configured (DOP_WORKERS=kubernetes), the CLI never runs commands on its host either', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-exec-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      agentCalls: { plan: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform fmt -check .' } }] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    process.env.DOP_WORKERS = 'kubernetes';
    expect((await cli('task', 'new', 'PLAT-8', 'Resize', ...common)).out).toBe('PLAT-8: queued; serve picks it up on its next tick');
    expect((await cli('task', 'run', 'PLAT-8', ...common)).code).toBe(0);
    const st = openWorkspaceState(join(dir, 'data'), 'acme');
    const cmd = st.auditRows(0, 1000).find((x) => x.kind === 'run');
    st.close();
    expect(cmd?.data).toMatchObject({ code: 126, error: 'commands run only in workers: let serve run this ticket' });
  }, 20_000);
});

describe('a remote worker pool', () => {
  it('needs workers, the egress proxy and its egress address; max and name are checked', () => {
    const base = { DOP_WORKERS: 'kubernetes', DOP_EGRESS: '0.0.0.0:3128', DOP_EGRESS_URL: 'http://dop-egress:3128', DOP_REMOTE_WORKERS: '/op/remote' };
    expect(executionConfig({}, { ...base, DOP_REMOTE_WORKERS_EGRESS_URL: 'http://10.200.0.2:3128' })).toMatchObject({ remote: { dir: '/op/remote', max: 2, egressUrl: 'http://10.200.0.2:3128', name: 'remote', namespace: 'hypersurgery-workers' } });
    expect(executionConfig({ 'remote-max': '1', 'remote-name': 'pool-2' }, { ...base, DOP_REMOTE_WORKERS_EGRESS_URL: 'http://10.200.0.2:3128' })).toMatchObject({ remote: { max: 1, name: 'pool-2' } });
    expect(executionConfig({}, base)).toMatch(/--remote-egress-url/);
    expect(executionConfig({}, { DOP_WORKERS: 'kubernetes', DOP_REMOTE_WORKERS: '/op/remote', DOP_REMOTE_WORKERS_EGRESS_URL: 'http://x:3128' })).toMatch(/egress proxy/);
    expect(executionConfig({ 'remote-max': '0' }, { ...base, DOP_REMOTE_WORKERS_EGRESS_URL: 'http://x:3128' })).toMatch(/--remote-max/);
    expect(executionConfig({}, { DOP_REMOTE_WORKERS: '/op/remote' })).toMatch(/second pool/);
  });
});
