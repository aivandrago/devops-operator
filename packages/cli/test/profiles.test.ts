import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const ENV = ['DOP_TOKEN', 'DOP_TOKEN_NAME', 'DOP_TOKEN_ROLES', 'DOP_STORE', 'DOP_STORE_CLUSTER', 'DOP_STORE_CLUSTER_NS'];
const cookie = (r: Response) => /dop_session=[^;]+/.exec(r.headers.get('set-cookie') ?? '')?.[0] ?? '';

describe('several profiles on one address', () => {
  let stop: (() => Promise<unknown>) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; for (const k of ENV) delete process.env[k]; });

  async function up(args: string[], env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'dop-pf-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--model', 'none'];
    const token = async (ws: string, name: string) => {
      const out: string[] = [];
      await run(['api', 'token', 'add', name, '--roles', 'platform-lead', '--ws', ws, ...common], { out: (s) => out.push(s), err: () => undefined });
      return out.join('\n').split('\n')[0]!;
    };
    const acme = await token('acme', 'anna');
    const globex = await token('globex', 'bob');
    Object.assign(process.env, env);
    const ac = new AbortController();
    const err: string[] = [];
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => {
      done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...args, '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (s) => err.push(s) }, { signal: ac.signal, onListen: r });
      void done.then(() => r(0));
    });
    stop = async () => { ac.abort(); return done; };
    const url = `http://127.0.0.1:${port}`;
    const get = (path: string, h: Record<string, string>) => fetch(url + path, { headers: h, redirect: 'manual' });
    const signIn = (base: string, t: string, c = '') => fetch(`${url}${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(c ? { Cookie: c } : {}) }, body: JSON.stringify({ token: t }) });
    return { acme, globex, get, signIn, url, err: () => err.join('\n'), done, port };
  }

  it('a person of one profile neither opens nor sees the other; a second sign-in adds it', async () => {
    const s = await up(['--ws', 'all']);
    const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
    expect((await s.get('/w/acme/api/tasks', bearer(s.acme))).status).toBe(200);
    for (const p of ['me', 'tasks', 'inbox', 'connections', 'config/resources', 'events']) expect((await s.get(`/w/globex/api/${p}`, bearer(s.acme))).status, p).toBe(401);

    const a = cookie(await s.signIn('/w/acme', s.acme));
    expect((await s.get('/w/globex/api/inbox', { Cookie: a })).status).toBe(401);
    const list = async (c: string, base = '/w/acme') => ((await (await s.get(`${base}/api/profiles`, { Cookie: c })).json()) as { name: string }[]).map((x) => x.name).sort();
    expect(await list(a)).toEqual(['acme']);

    const both = cookie(await s.signIn('/w/globex', s.globex, a));
    expect(both).not.toBe(a);
    expect(await list(both)).toEqual(['acme', 'globex']);
    expect(await (await s.get('/w/acme/api/me', { Cookie: both })).json()).toMatchObject({ name: 'anna', workspace: 'acme' });
    expect(await (await s.get('/w/globex/api/me', { Cookie: both })).json()).toMatchObject({ name: 'bob', workspace: 'globex' });
    expect((await s.get('/w/acme/api/me', { Cookie: a })).status).toBe(401);   // the old session id is gone

    expect((await s.get('/w/nobody/', {})).status).toBe(404);
    expect((await s.get('/w/acme', {})).headers.get('location')).toBe('/w/acme/');
    expect((await s.get('/w/acme/', {})).headers.get('content-type')).toContain('text/html');
  }, 20_000);

  it('the store\'s metrics and the operator pages answer only the profile of the address: no parameter reaches another', async () => {
    const s = await up(['--ws', 'all']);
    const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
    const metrics = async (path: string, h: Record<string, string>) => { const r = await s.get(path, h); return { status: r.status, body: r.status === 200 ? await r.json() as { workspace: string; store: Record<string, unknown> } : null }; };
    // anna (acme) is never answered for globex, by its address or by a parameter of her own
    for (const p of ['store/metrics', 'store/metrics?series=0', 'operators/summary', 'operators/infra-alerts/dashboard', 'profiles']) expect((await s.get(`/w/globex/api/${p}`, bearer(s.acme))).status, p).toBe(401);
    for (const q of ['profile=globex', 'workspace=globex', 'ns=globex', 'namespace=globex']) {
      const own = await metrics(`/w/acme/api/store/metrics?${q}`, bearer(s.acme));
      expect(own.status, q).toBe(200);
      expect(own.body!.workspace, q).toBe('acme');
      expect(JSON.stringify(own.body), q).not.toContain('globex');
    }
    const a = await metrics('/w/acme/api/store/metrics', bearer(s.acme)), g = await metrics('/w/globex/api/store/metrics', bearer(s.globex));
    expect([a.body!.workspace, g.body!.workspace]).toEqual(['acme', 'globex']);
    expect(JSON.stringify(g.body)).not.toContain('acme');
    // bob (globex) is never answered for acme
    for (const p of ['store/metrics', 'operators/summary']) expect((await s.get(`/w/acme/api/${p}`, bearer(s.globex))).status, p).toBe(401);
    // a browser signed in to acme only lists acme
    const c = cookie(await s.signIn('/w/acme', s.acme));
    expect(((await (await s.get('/w/acme/api/profiles', { Cookie: c })).json()) as { name: string }[]).map((x) => x.name)).toEqual(['acme']);
    expect((await s.get('/w/globex/api/store/metrics', { Cookie: c })).status).toBe(401);
  }, 20_000);

  it('DOP_TOKEN opens every profile at once, and a write lands only in the profile of its address', async () => {
    const t = 'z'.repeat(40);
    const s = await up(['--ws', 'acme,globex'], { DOP_TOKEN: t, DOP_TOKEN_NAME: 'owner', DOP_TOKEN_ROLES: 'platform-lead' });
    const c = cookie(await s.signIn('', t));
    const profiles = (await (await s.get('/api/profiles', { Cookie: c })).json()) as { name: string; need: number; colour: string }[];
    expect(profiles.map((p) => p.name)).toEqual(['acme', 'globex']);
    expect(profiles[0]!.colour).toMatch(/^#/);
    const post = await fetch(`${s.url}/w/globex/api/kill`, { method: 'POST', headers: { Cookie: c, 'X-DOP': '1', 'Content-Type': 'application/json' }, body: '{"on":true,"reason":"test"}' });
    expect(post.status).toBe(200);
    const killed = async (ws: string) => ((await (await s.get(`/w/${ws}/api/inbox`, { Cookie: c })).json()) as { killed: unknown }).killed;
    expect(await killed('globex')).toBeTruthy();
    expect(await killed('acme')).toBeNull();
    const fleet = (await (await s.get('/api/fleet', { Cookie: c })).json()) as { activity: number[]; spend: object; wip: number };
    expect(fleet).toMatchObject({ wip: 3, spend: { day: 0 } });
    expect(fleet.activity).toHaveLength(32);
  }, 20_000);

  it('an unknown profile, and several profiles with workers, are refused at the start', async () => {
    const s = await up(['--ws', 'acme,nope']);
    expect(await s.done).toBe(2);
    expect(s.err()).toContain('unknown workspace "nope"');
    const w = await up(['--ws', 'all', '--docker', '/nonexistent.sock']);
    expect(await w.done).toBe(2);
    expect(w.err()).toContain('one serve per profile');
  }, 20_000);

  it('DOP_STORE_CLUSTER_NS=none with several profiles is refused at the start, before anything opens', async () => {
    const s = await up(['--ws', 'acme,globex'], { DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: '127.0.0.1:9', DOP_STORE_CLUSTER_NS: 'none' });
    expect(await s.done).toBe(2);
    expect(s.err()).toContain('DOP_STORE=kurwa: DOP_STORE_CLUSTER_NS=none keeps the cluster\'s names without a profile prefix, so it holds one profile only, and 2 are open here (acme, globex)');
  }, 20_000);
});
