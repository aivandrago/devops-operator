import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  EgressProxy, Operator, ScriptedModel, WorkerPool, alwaysBlocked, diagnose, hostMatches, makeRedactor, patternCovered, taskEgress,
  type ContainerSpec, type DockerPort, type EgressDenial, type ExecRequest,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('egress patterns', () => {
  it('matches hosts and wildcard subdomains, not the apex', () => {
    expect(hostMatches('api.github.com', 'api.github.com')).toBe(true);
    expect(hostMatches('API.GitHub.com.', 'api.github.com')).toBe(true);
    expect(hostMatches('sts.eu-west-1.amazonaws.com', '*.amazonaws.com')).toBe(true);
    expect(hostMatches('amazonaws.com', '*.amazonaws.com')).toBe(false);
    expect(hostMatches('evilamazonaws.com', '*.amazonaws.com')).toBe(false);
    expect(hostMatches('github.com.evil.io', 'github.com')).toBe(false);
  });
  it('keeps a tool\'s egress inside the workspace\'s', () => {
    expect(patternCovered('sts.amazonaws.com', ['*.amazonaws.com'])).toBe(true);
    expect(patternCovered('*.s3.amazonaws.com', ['*.amazonaws.com'])).toBe(true);
    expect(patternCovered('*.amazonaws.com', ['sts.amazonaws.com'])).toBe(false);
    expect(patternCovered('*.googleapis.com', ['*.amazonaws.com'])).toBe(false);
  });
  it('a task gets its tools\' hosts within the workspace, from the examples', () => {
    const cat = loadCatalogue(EXAMPLES);
    expect(taskEgress(cat, 'acme', ['terraform-cli', 'github-mcp', 'aws-cli'])).toEqual({
      allow: ['*.amazonaws.com', 'api.github.com', 'github.com', 'registry.terraform.io', 'releases.hashicorp.com'],
      outside: ['*.googleapis.com'],
    });
    expect(taskEgress(cat, 'globex', ['aws-cli']).allow).toEqual([]); // globex never allowed AWS
  });
  it('never reaches loopback, link-local or multicast', () => {
    for (const ip of ['127.0.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', '::ffff:169.254.169.254', '224.0.0.1']) expect(alwaysBlocked(ip)).toBe(true);
    for (const ip of ['10.0.0.5', '52.94.236.248', '2606:4700::1111']) expect(alwaysBlocked(ip)).toBe(false);
  });
  it('a 403 from the proxy is a cause only a person can fix', () => {
    expect(diagnose("curl: (56) CONNECT tunnel failed, response 403")).toMatchObject({ cause: 'egress-denied' });
    expect(diagnose("egress: pypi.org is not in the task's egress allow-list")).toMatchObject({ cause: 'egress-denied', resource: 'pypi.org' });
  });
});

describe('egress proxy (local)', () => {
  let target: net.Server;
  let tport = 0;
  let web: http.Server;
  let wport = 0;
  const denied: EgressDenial[] = [];
  const proxy = new EgressProxy({
    allowLoopback: true,
    onDenied: (d) => denied.push(d),
    resolve: async (h) => (h === 'meta.allowed.test' ? ['169.254.169.254'] : ['127.0.0.1']),
  });
  let pport = 0;
  let token = '';

  beforeAll(async () => {
    target = net.createServer((s) => s.end('hello from the target\n'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', () => r()));
    tport = (target.address() as net.AddressInfo).port;
    web = http.createServer((_q, s) => { s.end('plain http ok'); });
    await new Promise<void>((r) => web.listen(0, '127.0.0.1', () => r()));
    wport = (web.address() as net.AddressInfo).port;
    await proxy.listen({ port: 0, host: '127.0.0.1' });
    pport = proxy.address()!.port;
    token = proxy.grant({ task: 'PLAT-1', workspace: 'acme', hosts: ['api.allowed.test', 'meta.allowed.test', 'web.allowed.test'], ports: [tport, wport] } as never);
  });
  afterAll(async () => { await proxy.close(); target.close(); web.close(); });

  const connect = (host: string, auth?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: pport, method: 'CONNECT', path: `${host}:${tport}`, headers: auth ? { 'Proxy-Authorization': `Basic ${Buffer.from(auth).toString('base64')}` } : {} });
    req.on('connect', (res, sock, head) => {
      let body = head.toString('utf8'); // bytes that came with the CONNECT answer
      sock.on('data', (d) => { body += d; });
      sock.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      sock.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });

  it('lets a task reach its hosts', async () => {
    expect(await connect('api.allowed.test', `PLAT-1:${token}`)).toEqual({ status: 200, body: 'hello from the target\n' });
  });
  it('refuses other hosts, other tokens, and blocked addresses behind an allowed name', async () => {
    expect((await connect('evil.test', `PLAT-1:${token}`)).status).toBe(403);
    expect((await connect('api.allowed.test', 'PLAT-1:wrong')).status).toBe(407);
    expect((await connect('api.allowed.test')).status).toBe(407);
    expect((await connect('meta.allowed.test', `PLAT-1:${token}`)).status).toBe(403);
    expect(denied.map((d) => d.why)).toEqual([
      "evil.test is not in the task's egress allow-list", 'no task token', 'no task token', 'meta.allowed.test resolves only to blocked addresses',
    ]);
    expect(denied[0]).toMatchObject({ task: 'PLAT-1', workspace: 'acme', host: 'evil.test' });
  });
  it('plain HTTP goes through the same check', async () => {
    const get = (host: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: pport, method: 'GET', path: `http://${host}:${wport}/x`, headers: { 'Proxy-Authorization': `Basic ${Buffer.from(`PLAT-1:${token}`).toString('base64')}` } }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      });
      req.on('error', reject); req.end();
    });
    expect(await get('web.allowed.test')).toEqual({ status: 200, body: 'plain http ok' });
    expect((await get('other.test')).status).toBe(403);
  });
  it('a revoked task reaches nothing', async () => {
    proxy.revoke('PLAT-1', 'acme');
    expect((await connect('api.allowed.test', `PLAT-1:${token}`)).status).toBe(407);
  });
});

describe('a refused host is in the task\'s audit', () => {
  it('records egress.denied for its own workspace only', () => {
    const store = new SqliteStateStore(':memory:');
    const op = new Operator({ store, catalogue: loadCatalogue(EXAMPLES), model: new ScriptedModel({}), workspace: 'acme' });
    op.recordEgressDenial({ task: 'PLAT-1', workspace: 'acme', host: 'pypi.org', port: 443, why: "pypi.org is not in the task's egress allow-list" });
    op.recordEgressDenial({ task: 'G-1', workspace: 'globex', host: 'x.org', port: 443, why: 'no' });
    const rows = store.auditRows(0, 100).filter((r) => r.kind === 'egress.denied');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ task: 'PLAT-1', actor: 'egress-proxy', data: { host: 'pypi.org', port: 443 } });
  });
});

describe('the worker pool hands the task its proxy, and takes it back', () => {
  it('HTTPS_PROXY with the task token, redacted, revoked at the end', async () => {
    const execs: ExecRequest[] = [];
    const containers = new Map<string, ContainerSpec>();
    const docker: DockerPort = {
      async create(s) { containers.set('c1', s); return 'c1'; }, async start() {},
      async exec(_i, r) { execs.push(r); return { code: 0, stdout: Buffer.from((r.env ?? []).join('\n')), stderr: Buffer.alloc(0) }; },
      async remove(id) { containers.delete(id); }, async list() { return [...containers.entries()].map(([id, s]) => ({ id, labels: s.labels })); }, async inspect() { return undefined; },
    };
    // no live DNS in a unit test: a lookup on a busy CI runner can fail now and then (the real network is the e2e below)
    const proxy = new EgressProxy({ resolve: async () => ['192.0.2.10'] });
    const pool = new WorkerPool({ docker, workspace: 'acme', image: 'x', network: 'dop-acme-egress', egress: { proxy, url: 'http://dop-egress:3128' } });
    const r = await pool.run('PLAT-1', ['curl', 'https://api.github.com'], { redact: makeRedactor(), grant: { egress: ['api.github.com'] } });
    const env = execs[0]!.env!;
    const proxyLine = env.find((e) => e.startsWith('HTTPS_PROXY='))!;
    expect(proxyLine).toMatch(/^HTTPS_PROXY=http:\/\/PLAT-1:[A-Za-z0-9_-]{32}@dop-egress:3128$/);
    const token = proxyLine.split(':')[2]!.split('@')[0]!;
    expect(r.stdout).not.toContain(token);
    expect(containers.get('c1')!.network).toBe('dop-acme-egress');
    expect(await proxy.decide({ task: 'PLAT-1', workspace: 'acme', hosts: ['api.github.com'] }, 'api.github.com', 443)).toMatchObject({ ok: true, ip: '192.0.2.10' });
    await pool.release('PLAT-1');
    expect(proxy.grant({ task: 'PLAT-1', workspace: 'acme', hosts: [] })).not.toBe(token); // the old token is gone
  });
});

function dockerWithNet(): boolean {
  try {
    accessSync('/var/run/docker.sock', constants.R_OK | constants.W_OK);
    for (const img of ['node:22-alpine', 'curlimages/curl:8.11.1']) {
      try { execFileSync('docker', ['image', 'inspect', img], { stdio: 'ignore' }); } catch { execFileSync('docker', ['pull', '-q', img], { stdio: 'ignore', timeout: 180_000 }); }
    }
    return true;
  } catch { return false; }
}

describe.runIf(process.env.DOP_EGRESS_E2E === '1' && dockerWithNet())('egress (real Docker, real network)', () => {
  it('a worker on the internal network reaches only its hosts, and only through the proxy', () => {
    const n = `dop-e2e-${process.pid}`;
    // the whole checkout, read-only: egress.js imports other modules of core, and they need node_modules (zod)
    const root = join(import.meta.dirname, '../../..');
    const sh = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const curl = (url: string, proxy: boolean) => {
      try {
        return sh(['run', '--rm', '--network', `${n}-int`, '--read-only', '--cap-drop', 'ALL', '--user', '10001',
          ...(proxy ? ['-e', 'HTTPS_PROXY=http://T:tok@egress:3128'] : []), 'curlimages/curl:8.11.1', '-sS', '-m', '10', '-o', '/dev/null', '-w', '%{http_code}', url]);
      } catch (e) { return `fail: ${String((e as { stderr?: string }).stderr ?? e).trim().split('\n').at(-1)}`; }
    };
    try {
      sh(['network', 'create', '--internal', `${n}-int`]);
      sh(['run', '-d', '--name', `${n}-proxy`, '-v', `${root}:/w:ro`, 'node:22-alpine', 'node', '-e',
        "import('/w/packages/core/dist/egress.js').then(async (m) => { const p = new m.EgressProxy({ onDenied: (d) => console.log('DENIED ' + d.host) }); p.grant({ task: 'T', workspace: 'w', hosts: ['api.github.com'] }, 'tok'); await p.listen({ port: 3128 }); console.log('ready'); })"]);
      sh(['network', 'connect', '--alias', 'egress', `${n}-int`, `${n}-proxy`]);
      for (let i = 0; i < 50 && !sh(['logs', `${n}-proxy`]).includes('ready'); i++) execFileSync('sleep', ['0.2']);
      // any HTTP status means the proxy opened the tunnel and TLS went through to the real host; GitHub itself may answer 403 (rate limit on shared IPs)
      expect(curl('https://api.github.com/zen', true)).toMatch(/^[1-5]\d\d$/);
      expect(curl('https://example.com/', true)).toMatch(/fail: .*403/);
      expect(curl('https://api.github.com/zen', false)).toMatch(/^fail/); // no route out without the proxy
      expect(sh(['logs', `${n}-proxy`])).toContain('DENIED example.com');
    } finally {
      try { sh(['rm', '-f', `${n}-proxy`]); } catch { /* gone */ }
      try { sh(['network', 'rm', `${n}-int`]); } catch { /* gone */ }
    }
  }, 300_000);
});
