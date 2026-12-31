import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClusterError, StateError, profileFile } from '@devops-operator/state';
import { run } from '../src/main.js';
import { defaultGateways, serve, strayGuard } from '../src/serve.js';
import { localHost, stepAt, totp } from '@devops-operator/core';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('sign-in by environment', () => {
  const ENV = ['DOP_TOKEN', 'DOP_TOKEN_NAME', 'DOP_TOKEN_ROLES'];
  async function up(env: Record<string, string>, data = join(mkdtempSync(join(tmpdir(), 'dop-env-')), 'data')) {
    for (const k of ENV) delete process.env[k];
    Object.assign(process.env, env);
    const ac = new AbortController();
    const err: string[] = [];
    let port = 0;
    let done!: Promise<number>;
    await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', EXAMPLES, '--data', data, '--ws', 'acme', '--model', 'none'], { out: () => undefined, err: (s) => err.push(s) }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); void done.then(() => r()); });
    const inherited = process.env.DOP_TOKEN;
    for (const k of ENV) delete process.env[k];
    const url = `http://127.0.0.1:${port}`;
    const me = async (t: string) => { const r = await fetch(`${url}/api/me`, { headers: { Authorization: `Bearer ${t}` } }); return r.ok ? r.json() : r.status; };
    const signIn = (token: string, h: Record<string, string> = {}) => fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify({ token }) });
    return { port, err: err.join('\n'), inherited, data, me, signIn, url, stop: async () => { ac.abort(); return done; }, done };
  }

  it('DOP_TOKEN signs in under its name and roles, is never printed or stored, and is not inherited by commands', async () => {
    const token = 'a'.repeat(20) + 'B'.repeat(20);
    const s = await up({ DOP_TOKEN: token, DOP_TOKEN_NAME: 'dana', DOP_TOKEN_ROLES: 'platform-lead, sre' });
    expect(await s.me(token)).toEqual({ name: 'dana', roles: ['platform-lead', 'sre'], workspace: 'acme', build: expect.objectContaining({ version: expect.any(String) }), licence: { mode: 'off' }, solo: { on: false, owner: null, you: false }, approvals: { twoPerson: true, from: 'default', you: false, stepUp: false }, prefs: false });
    expect(await s.me(`${token}x`)).toBe(401);
    expect((await fetch(`${s.url}/api/tasks`)).status).toBe(401);
    expect(s.err).toContain('the token in DOP_TOKEN, as dana');
    expect(s.err).not.toContain(token);
    expect(s.inherited).toBeUndefined();

    // strangers' wrong tries lock out guessing, not the owner; behind TLS the cookie is Secure
    for (let i = 0; i < 21; i++) await s.signIn('wrong');
    expect((await s.signIn('wrong')).status).toBe(429);
    const ok = await s.signIn(token, { 'X-Forwarded-Proto': 'https' });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict; .*; Secure$/);
    await s.stop();
    for (const f of readdirSync(join(s.data, 'acme'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) expect(readFileSync(join(f.parentPath, f.name)).includes(token), f.name).toBe(false);
  }, 20_000);

  it('without DOP_TOKEN and without anyone set up, each start makes a long token and prints it once', async () => {
    const a = await up({});
    const t1 = /\n {2}(dop_\S{43})\n/.exec(a.err)![1]!;
    expect(await a.me(t1)).toMatchObject({ name: 'admin' });
    await a.stop();
    const b = await up({}, a.data);
    const t2 = /\n {2}(dop_\S{43})\n/.exec(b.err)![1]!;
    expect(t2).not.toBe(t1);
    expect(await b.me(t1)).toBe(401);
    await b.stop();
  }, 20_000);

  it('a short token is refused, and the server does not start', async () => {
    const s = await up({ DOP_TOKEN: 'hunter2' });
    expect(s.port).toBe(0);
    expect(await s.done).toBe(2);
    expect(s.err).toContain('32 to 512');
    expect(s.err).not.toContain('hunter2');
  }, 20_000);
});

describe('serve + api tokens', () => {
  it('a token, the API over a running loop, approve to Done, clean stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-serve-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'node group resized (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];

    expect((await cli('api', 'token', 'add', ...common)).code).toBe(2);
    const t = await cli('api', 'token', 'add', 'platform-lead', ...common);
    expect(t.code).toBe(0);
    const token = t.out.split('\n')[0]!;
    expect(token).toMatch(/^dop_/);
    expect((await cli('api', 'token', 'ls', ...common)).out).toContain('platform-lead');

    expect((await cli('task', 'new', 'PLAT-7', 'Resize', ...common)).out).toContain('waiting for approval of step apply');

    const ac = new AbortController();
    const out: string[] = [];
    let port = 0;
    const listening = new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '100ms', ...common], { out: (s) => out.push(s), err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }).then((c) => out.push(`exit ${c}`)); });
    await listening;
    const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(((await get('/api/tasks')) as unknown as { key: string; state: string }[]).map((x) => [x.key, x.state])).toEqual([['PLAT-7', 'AwaitingApproval']]);
    const a = await fetch(`http://127.0.0.1:${port}/api/tasks/PLAT-7/approve`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(a.status).toBe(202);
    let state = '';
    for (let i = 0; i < 50 && state !== 'Done'; i++) {
      state = ((await get('/api/tasks/PLAT-7')).task as { state: string }).state;
      if (state !== 'Done') await new Promise((r) => setTimeout(r, 100));
    }
    expect(state).toBe('Done');

    // sign-in with a one-time code: the link once, a code once, refusals audited
    expect(await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()).toEqual({ code: false, signIn: true });
    const u = await cli('api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common);
    const secret = /secret=([A-Z2-7]+)/.exec(u.out)![1]!;
    expect(u.out).toContain("add this link to anna's authenticator app");
    expect((await cli('api', 'user', 'ls', ...common)).out).toContain('anna (platform-lead)');
    expect(await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()).toEqual({ code: true, signIn: true });
    const signIn = (body: unknown) => fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await signIn({ name: 'anna', code: '000000' })).status).toBe(401);
    const code = totp(secret, stepAt(Date.now()));
    const ok = await signIn({ name: 'anna', code });
    expect(ok.status).toBe(200);
    const cookie = ok.headers.get('set-cookie')!.split(';')[0]!;
    expect(await (await fetch(`http://127.0.0.1:${port}/api/me`, { headers: { Cookie: cookie } })).json()).toMatchObject({ name: 'anna', roles: ['platform-lead'] });
    const again = await signIn({ name: 'anna', code });
    expect(again.status).toBe(401);
    expect(((await again.json()) as { error: string }).error).toContain('used already');
    const audit = (await cli('audit', 'export', join(dir, 'data', 'acme'))).out;
    expect(audit).toContain('api.signin');
    expect(audit).not.toContain(secret);
    expect(audit).not.toContain(code);
    expect((await cli('api', 'user', 'rm', 'anna', ...common)).out).toContain('user anna removed');
    ac.abort();
    for (let i = 0; i < 50 && !out.includes('exit 0'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(out[0]).toContain('API on http://127.0.0.1:');
    expect(out).toContain('exit 0');
    expect((await cli('api', 'token', 'rm', 'platform-lead', ...common)).code).toBe(0);
  }, 30_000);
});

/** A request with any Host header (fetch does not let a page or a test choose it). */
function raw(port: number, path: string, o: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: { host: o.host ?? `127.0.0.1:${port}`, ...o.headers } }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

describe('serve --no-auth', () => {
  it('in the core container, the default gateway counts as this machine (the host\'s published port arrives from it)', () => {
    const route = [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
      'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
      'eth1\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    ].join('\n');
    expect(defaultGateways(route)).toEqual(['172.18.0.1']);
    // no default route, or one without a gateway: loopback only
    expect(defaultGateways(route.split('\n').filter((l) => !l.includes('010012AC')).join('\n'))).toEqual([]);
    expect(defaultGateways('Iface\tDestination\tGateway\tFlags\neth0\t00000000\t00000000\t0001')).toEqual([]);
    expect(defaultGateways('')).toEqual([]);
  });

  it('acts as one local name, answers only to localhost, writes still need X-DOP', async () => {
    expect(['localhost:8770', '127.0.0.1', '[::1]:9', 'LOCALHOST'].map(localHost)).toEqual([true, true, true, true]);
    expect(['evil.example', '127.0.0.1.evil.example:8770', '', undefined].map((h) => localHost(h))).toEqual([false, false, false, false]);

    const dir = mkdtempSync(join(tmpdir(), 'dop-noauth-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'done (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    // not on an address other machines reach
    const refused: string[] = [];
    expect(await serve(['--listen', '0.0.0.0:0', '--no-auth', ...common], { out: () => undefined, err: (s) => refused.push(s) })).toBe(2);
    expect(refused.join('\n')).toContain('--no-auth only listens on 127.0.0.1');

    expect((await cli('task', 'new', 'PLAT-7', 'Resize', ...common)).out).toContain('waiting for approval of step apply');
    const ac = new AbortController();
    const err: string[] = [];
    let port = 0;
    const done = new Promise<number>((r) => {
      void serve(['--listen', '127.0.0.1:0', '--every', '100ms', '--no-auth', '--as', 'anna', '--roles', 'platform-lead', ...common],
        { out: () => undefined, err: (s) => err.push(s) }, { signal: ac.signal, onListen: (p) => { port = p; } }).then(r);
    });
    for (let i = 0; i < 100 && !port; i++) await new Promise((r) => setTimeout(r, 20));
    expect(err.join('\n')).toContain('no sign-in: everyone on this machine acts as anna (platform-lead)');
    expect(err.join('\n')).toContain('other user accounts on this computer reach 127.0.0.1 too');
    expect(JSON.parse((await raw(port, '/api/session')).body)).toEqual({ code: false, signIn: false });
    expect(JSON.parse((await raw(port, '/api/me')).body)).toMatchObject({ name: 'anna', roles: ['platform-lead'] });
    // a broken escape in the path is an answer, never the end of core
    for (const bad of ['/%ff', '/%', '/w/acme/%ff', '/index%ff.html']) expect((await raw(port, bad)).status).toBeLessThan(500);
    expect((await raw(port, '/api/session')).status).toBe(200);
    // DNS rebinding: a page on another name that resolves to 127.0.0.1
    expect((await raw(port, '/api/me', { host: 'evil.example:8770' })).status).toBe(403);
    // a cross-site form cannot set X-DOP
    expect((await raw(port, '/api/tasks/PLAT-7/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
    expect((await raw(port, '/api/tasks/PLAT-7/approve', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dop': '1' }, body: '{}' })).status).toBe(202);
    let state = '';
    for (let i = 0; i < 50 && state !== 'Done'; i++) {
      state = (JSON.parse((await raw(port, '/api/tasks/PLAT-7')).body) as { task: { state: string } }).task.state;
      if (state !== 'Done') await new Promise((r) => setTimeout(r, 100));
    }
    expect(state).toBe('Done');
    ac.abort();
    expect(await done).toBe(0);
  }, 30_000);
});

describe('machine tokens', () => {
  it('only for an skt source with machines: true, shown once, stored hashed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-mtok-'));
    cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
    writeFileSync(join(dir, 'agents', 'servers.yaml'), '---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: servers, workspace: acme }\nspec: { type: skt, machines: true }\n');
    const common = ['--agents', join(dir, 'agents'), '--data', join(dir, 'data'), '--ws', 'acme'];
    const ok = await cli('api', 'machine', 'add', 'servers', 'web-1', ...common);
    expect(ok.code).toBe(0);
    const token = ok.out.split('\n')[0]!;
    expect(token).toMatch(/^dop_/);
    expect(ok.out).toContain('/w/acme/api/skt/report');
    expect(profileFile(join(dir, 'data', 'acme', 'machine-tokens.json')).read()).not.toContain(token);
    expect((await cli('api', 'machine', 'ls', ...common)).out).toContain('servers.web-1');
    expect((await cli('api', 'machine', 'add', 'skt-staging', 'web-1', ...common)).err).toContain('no skt source "skt-staging" with machines: true');
    expect((await cli('api', 'machine', 'rm', 'servers', 'web-1', ...common)).code).toBe(0);
  });
});

describe('source tokens (pushed Alertmanager)', () => {
  it('made once, rotated, revoked from the CLI; serve takes the token on the webhook path and nowhere else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-stok-'));
    cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
    writeFileSync(join(dir, 'agents', 'infra-alerts.yaml'), '---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: infra-alerts, workspace: acme }\nspec: { type: alertmanager, alertmanager: { receive: true } }\n');
    const common = ['--agents', join(dir, 'agents'), '--data', join(dir, 'data'), '--ws', 'acme'];
    const made = await cli('source', 'token', 'infra-alerts', ...common);
    expect(made.code).toBe(0);
    const first = made.out.split('\n')[0]!;
    expect(first).toMatch(/^dopam_/);
    expect(made.out).toContain('/api/sources/infra-alerts/alertmanager');
    expect(made.out).toContain('credentials_file: /etc/alertmanager/devops-operator.token');
    expect(profileFile(join(dir, 'data', 'acme', 'source-tokens.json')).read()).not.toContain(first);
    // it is not printed again: only its hash is kept
    const again = await cli('source', 'token', 'infra-alerts', ...common);
    expect(again).toMatchObject({ code: 1, err: expect.stringContaining('--rotate') });
    expect(again.out + again.err).not.toContain(first);
    const rotated = await cli('source', 'token', 'infra-alerts', '--rotate', ...common);
    const token = rotated.out.split('\n')[0]!;
    expect(token).not.toBe(first);
    expect((await cli('source', 'tokens', ...common)).out).toContain('infra-alerts');
    expect((await cli('source', 'token', 'skt-staging', ...common)).err).toContain('no alertmanager or datadog source "skt-staging" with receive: true');

    const ac = new AbortController();
    let port = 0;
    const done = serve(['--listen', '127.0.0.1:0', '--every', '30s', ...common, '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; } });
    for (let i = 0; i < 100 && !port; i++) await new Promise((r) => setTimeout(r, 20));
    const hook = (t: string, path = '/api/sources/infra-alerts/alertmanager') => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ version: '4', status: 'firing', receiver: 'devops-operator', alerts: [] }) });
    expect((await hook(first)).status).toBe(401);                                 // rotated away
    expect((await hook(token)).status).toBe(200);
    expect((await hook(token, '/w/acme/api/sources/infra-alerts/alertmanager')).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/api/me`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await cli('source', 'token', 'infra-alerts', '--revoke', ...common)).code).toBe(0);
    expect((await hook(token)).status).toBe(401);
    ac.abort();
    expect(await done).toBe(0);
  }, 30_000);
});

describe('pollers in their own processes (DOP_POLLERS=external)', () => {
  it('core makes one token per group, serves the internal API on its own port, and a poller process beats with its own token only', async () => {
    const { statSync } = await import('node:fs');
    const { poller } = await import('../src/pollers.js');
    const root = mkdtempSync(join(tmpdir(), 'dop-pollers-cli-'));
    const dir = join(root, 'pollers');
    const keep = { DOP_POLLERS: process.env.DOP_POLLERS, DOP_POLLER_TOKENS_DIR: process.env.DOP_POLLER_TOKENS_DIR };
    Object.assign(process.env, { DOP_POLLERS: 'external', DOP_POLLER_TOKENS_DIR: dir, DOP_TOKEN: 'k'.repeat(40) });
    const ac = new AbortController();
    const out: string[] = [];
    const err: string[] = [];
    let port = 0;
    const done = serve(['--listen', '127.0.0.1:0', '--internal-listen', '127.0.0.1:0', '--every', '1s', '--agents', EXAMPLES, '--data', join(root, 'data'), '--ws', 'acme', '--model', 'none'],
      { out: (s) => out.push(s), err: (s) => err.push(s) }, { signal: ac.signal, onListen: (p) => { port = p; } });
    try {
      for (let i = 0; i < 100 && !out.some((l) => l.startsWith('internal API')); i++) await new Promise((r) => setTimeout(r, 50));
      const inner = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out.find((l) => l.startsWith('internal API'))!)![0];
      for (const f of ['intakes', 'sources', 'receiver']) expect(statSync(join(dir, f)).mode & 0o777, f).toBe(0o600);
      expect(err.join('\n')).not.toContain(readFileSync(join(dir, 'intakes'), 'utf8').trim());
      // the dashboard's port refuses the internal API; the sources token may not run intakes
      const beat = (url: string, file: string, groups: string[]) => fetch(`${url}/api/internal/pollers/beat`, { method: 'POST', headers: { Authorization: `Bearer ${readFileSync(join(dir, file), 'utf8').trim()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ pod: 'x', groups }) });
      expect((await beat(`http://127.0.0.1:${port}`, 'intakes', ['intakes'])).status).toBe(404);
      expect((await beat(inner, 'sources', ['intakes'])).status).toBe(403);
      expect((await beat(inner, 'receiver', ['intakes'])).status).toBe(403);
      const perr: string[] = [];
      expect(await poller(['--core', inner, '--token-file', join(dir, 'sources'), '--group', 'intakes', '--pod', 'wrong-0'], { out: () => undefined, err: (s) => perr.push(s) })).toBe(1);
      expect(perr.join('\n')).toMatch(/403/);
      // the intakes process beats; the Pollers page shows it
      const pac = new AbortController();
      const running = poller(['--core', inner, '--token-file', join(dir, 'intakes'), '--group', 'intakes', '--pod', 'pollers-intakes'], { out: () => undefined, err: () => undefined }, { signal: pac.signal });
      let pods: { pod: string; groups: string[] }[] = [];
      for (let i = 0; i < 100 && !pods.length; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const v = await (await fetch(`http://127.0.0.1:${port}/api/pollers`, { headers: { Authorization: `Bearer ${'k'.repeat(40)}` } })).json() as { placement: { mode: string; pods: typeof pods } };
        expect(v.placement.mode).toBe('external');
        pods = v.placement.pods;
      }
      expect(pods).toEqual([expect.objectContaining({ pod: 'pollers-intakes', groups: ['intakes'] })]);
      pac.abort();
      expect(await running).toBe(0);
    } finally {
      ac.abort();
      await done;
      for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      delete process.env.DOP_TOKEN;
    }
  }, 30_000);

  it('poller and receiver refuse bad arguments', async () => {
    expect((await cli('poller', '--core', 'http://core:8771', '--group', 'probes', '--token-file', '/nonexistent')).err).toMatch(/credential checks stay in core/);
    expect((await cli('poller', '--core', 'nope')).code).toBe(2);
    expect((await cli('poller', '--core', 'http://core:8771', '--token-file', '/nonexistent')).err).toMatch(/no token file/);
    expect((await cli('receiver', '--core', 'http://core:8771')).err).toMatch(/--token-file/);
  });

  it('api token add-poller makes a scoped token, shown once; ls lists it', async () => {
    const data = join(mkdtempSync(join(tmpdir(), 'dop-addp-')), 'data');
    const a = await cli('api', 'token', 'add-poller', 'edge', '--receiver', '--no-pollers', '--agents', EXAMPLES, '--data', data);
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/^doppl_\S{32}/);
    expect(a.out).toContain('(receiver)');
    const b = await cli('api', 'token', 'add-poller', 'pods', '--groups', 'sources', '--agents', EXAMPLES, '--data', data);
    expect(b.out).toContain('(pollers, group:sources)');
    expect((await cli('api', 'token', 'add-poller', 'x', '--groups', 'probes', '--agents', EXAMPLES, '--data', data)).code).toBe(2);
    // one token per part by default (SPEC §5.22.7): a token for every group is asked for by name
    const none = await cli('api', 'token', 'add-poller', 'x', '--agents', EXAMPLES, '--data', data);
    expect(none.code).toBe(2);
    expect(none.err).toMatch(/name the group this token runs: --groups intakes\|sources\|checks/);
    expect((await cli('api', 'token', 'add-poller', 'x', '--all-groups', '--groups', 'sources', '--agents', EXAMPLES, '--data', data)).code).toBe(2);
    const lap = await cli('api', 'token', 'add-poller', 'lap', '--all-groups', '--agents', EXAMPLES, '--data', data);
    expect(lap.code).toBe(0);
    expect(lap.out).toContain('(pollers)');
    expect(lap.out).toContain('It opens every group');
    const ls = await cli('api', 'token', 'ls', '--agents', EXAMPLES, '--data', data);
    expect(ls.out).toContain('poller tokens:');
    expect(ls.out).toContain('edge (receiver)');
    expect(ls.out).not.toContain(a.out.split('\n')[0]!);
    expect((await cli('api', 'token', 'rm-poller', 'edge', '--agents', EXAMPLES, '--data', data)).code).toBe(0);
  });
});

describe('the last guard of a serving core', () => {
  it('a store away that slips out of a timer or a promise is logged once a minute and the process goes on; anything else ends it', async () => {
    const said: string[] = [];
    const exits: number[] = [];
    // alone, as in a serving core: the test runner's own handlers out of the way while the events are sent
    const own = { u: process.listeners('uncaughtException'), r: process.listeners('unhandledRejection') };
    process.removeAllListeners('uncaughtException');
    process.removeAllListeners('unhandledRejection');
    const g = await strayGuard({ err: (x: string) => said.push(x) }, (c) => exits.push(c));
    try {
      process.emit('uncaughtException', new ClusterError('KURWA_DOWN', 'the cluster is away since 17:22:27 UTC (no answer in 3000 ms (getBodies))'), 'uncaughtException');
      process.emit('uncaughtException', new StateError('the store cannot be written: KURWA_TIMEOUT: the cluster did not answer txn in 3000 ms', 'io'), 'uncaughtException');
      process.emit('unhandledRejection', new ClusterError('KURWA_CONN', 'connection closed'), Promise.resolve());
      expect(exits).toEqual([]);
      expect(g.skipped()).toBe(3);
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/^store away: a background step skipped \(KURWA_DOWN: .*\); 1 since start$/);
      process.emit('uncaughtException', new TypeError('x is not a function'), 'uncaughtException');
      expect(exits).toEqual([1]);
      expect(said[1]).toContain('TypeError: x is not a function');
      process.emit('unhandledRejection', new Error('a bug in a promise'), Promise.resolve());
      expect(exits).toEqual([1, 1]);
    } finally {
      g.off();
      for (const f of own.u) process.on('uncaughtException', f as (e: Error) => void);
      for (const f of own.r) process.on('unhandledRejection', f as (r: unknown) => void);
    }
    expect(process.listenerCount('uncaughtException')).toBe(own.u.length);
  });
});
