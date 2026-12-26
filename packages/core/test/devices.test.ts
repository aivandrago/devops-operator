import { cpSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { profileFile } from '@devops-operator/state';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, DeviceLogins, Operator, ScriptedModel, Settings, stepAt, totp, DEVICE_ACCESS_MS, DEVICE_REQUEST_MS, DEVICE_REFRESH_MS, DEVICE_MAX_MS, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('device sign-in: the requests and sessions', () => {
  const make = () => {
    let now = 1_800_000_000_000;
    const audit: { actor: string; kind: string; data: Record<string, unknown> }[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'dop-dev-'));
    const d = new DeviceLogins(join(dir, 'device-sessions.json'), { now: () => now, audit: (actor, kind, data) => audit.push({ actor, kind, data }) });
    return { d, audit, dir, tick: (ms: number) => { now += ms; }, at: () => now };
  };

  it('a code for the person, a secret for the terminal; confirmed once, the session is the person\'s, once', () => {
    const { d, audit, dir, tick } = make();
    const s = d.start('anna laptop', '198.51.100.7');
    expect(s.userCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(s.deviceCode).toMatch(/^dopc_/);
    expect(s).toMatchObject({ expiresIn: DEVICE_REQUEST_MS / 1000, interval: 5 });
    expect(d.look(s.userCode.toLowerCase().replace('-', ' '))).toMatchObject({ device: 'anna laptop', from: '198.51.100.7' });
    tick(5000);
    expect(d.poll(s.deviceCode, 'x')).toEqual({ status: 'pending', interval: 5 });
    tick(1000);
    expect(d.poll(s.deviceCode, 'x')).toMatchObject({ status: 'slow_down' });
    d.decide(s.userCode, 'anna', true);
    expect(() => d.decide(s.userCode, 'anna', true)).toThrow('confirmed already');
    tick(5000);
    const ok = d.poll(s.deviceCode, '198.51.100.7');
    expect(ok).toMatchObject({ status: 'ok', name: 'anna', device: 'anna laptop' });
    if (ok.status !== 'ok') throw new Error('no session');
    expect(ok.access).toMatch(/^dopd_/);
    expect(ok.refresh).toMatch(/^dopr_/);
    expect(() => d.poll(s.deviceCode, 'x')).toThrow('unknown device code');
    expect(d.verify(ok.access)).toMatchObject({ name: 'anna', device: 'anna laptop' });
    expect(d.verify(ok.refresh)).toBeUndefined();
    // hashes only, mode 600
    const file = join(dir, 'device-sessions.json');
    // a file beside state.db, or the profile's record in the record mode (profile-files.ts)
    if (profileFile(file).where === 'disk') expect(statSync(file).mode & 0o777).toBe(0o600);
    const raw = profileFile(file).read() ?? '';
    expect(raw).not.toContain(ok.access);
    expect(raw).not.toContain(ok.refresh);
    expect(audit.map((a) => a.kind)).toEqual(['device.approved', 'device.signin']);
  });

  it('a request ends after 10 minutes; a denied one gives nothing', () => {
    const { d, tick } = make();
    const a = d.start('one', 'x');
    tick(DEVICE_REQUEST_MS + 1);
    expect(() => d.look(a.userCode)).toThrow('no sign-in request');
    expect(() => d.decide(a.userCode, 'anna', true)).toThrow('no sign-in request');
    expect(d.poll(a.deviceCode, 'x')).toEqual({ status: 'expired' });
    const b = d.start('two', 'x');
    d.decide(b.userCode, 'anna', false);
    expect(d.poll(b.deviceCode, 'x')).toEqual({ status: 'denied' });
    expect(d.sessions()).toEqual([]);
  });

  it('refused names and too many requests', () => {
    const { d } = make();
    expect(() => d.start('', 'x')).toThrow('device:');
    expect(() => d.start('a\u001b[31mred', 'x')).toThrow('device:');
    for (let i = 0; i < 10; i++) d.start(`d${i}`, 'same');
    expect(() => d.start('d11', 'same')).toThrow('too many');
  });

  it('access ends after an hour; refresh gives a new pair and the old pair stops; a refresh used twice ends the session', () => {
    const { d, tick, audit } = make();
    const s = d.start('mac', 'x');
    d.decide(s.userCode, 'anna', true);
    const ok = d.poll(s.deviceCode, 'x');
    if (ok.status !== 'ok') throw new Error('no session');
    tick(DEVICE_ACCESS_MS + 1);
    expect(d.verify(ok.access)).toBeUndefined();
    const r = d.refresh(ok.refresh, 'y');
    expect(d.verify(r.access)).toMatchObject({ name: 'anna', lastFrom: 'y' });
    expect(() => d.refresh('nope', 'x')).toThrow('not a refresh token');
    // the old refresh token again: somebody has a copy, so the session ends for both
    expect(() => d.refresh(ok.refresh, 'z')).toThrow('used already');
    expect(d.verify(r.access)).toBeUndefined();
    expect(() => d.refresh(r.refresh, 'y')).toThrow('the session ended');
    expect(audit.at(-1)).toMatchObject({ kind: 'device.revoked', data: { why: expect.stringContaining('used twice') } });
  });

  it('a refresh token ends 30 days after its last use, the session 90 days after sign-in', () => {
    const { d, tick } = make();
    const s = d.start('mac', 'x');
    d.decide(s.userCode, 'anna', true);
    const ok = d.poll(s.deviceCode, 'x');
    if (ok.status !== 'ok') throw new Error('no session');
    tick(DEVICE_REFRESH_MS + 1);
    expect(() => d.refresh(ok.refresh, 'x')).toThrow('the session ended');
    const s2 = d.start('mac2', 'x');
    d.decide(s2.userCode, 'anna', true);
    const ok2 = d.poll(s2.deviceCode, 'x');
    if (ok2.status !== 'ok') throw new Error('no session');
    let rt = ok2.refresh;
    for (let t = 0; t < DEVICE_MAX_MS; t += 20 * 86_400_000) { tick(20 * 86_400_000); try { rt = d.refresh(rt, 'x').refresh; } catch { break; } }
    expect(() => d.refresh(rt, 'x')).toThrow('the session ended');
  });

  it('revoke: one\'s own, or anybody\'s for an approver; revokeAll for a removed person', () => {
    const { d } = make();
    const sign = (name: string) => { const s = d.start(`${name}-mac`, 'x'); d.decide(s.userCode, name, true); const ok = d.poll(s.deviceCode, 'x'); if (ok.status !== 'ok') throw new Error('x'); return ok; };
    const a = sign('anna');
    const b = sign('boris');
    expect(d.sessions('anna').map((x) => x.device)).toEqual(['anna-mac']);
    expect(() => d.revoke(a.session, 'boris')).toThrow('only their own');
    d.revoke(a.session, 'boris', true);
    expect(d.verify(a.access)).toBeUndefined();
    expect(d.revokeAll('boris', 'api', 'gone')).toBe(1);
    expect(d.verify(b.access)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- the API
const script: Script = {
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'prod', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'prod' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
};

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(o: { owner?: string; people?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-devapi-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c),
    operator: { resumeSource: (n, by) => op!.resumeSource(n, by), waitingOnSources: () => op!.waitingOnSources() } });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel(script), workspace: 'acme', runner: async () => ({ code: 0, signal: null, stdout: 'Plan: 0 to add, 1 to change, 0 to destroy.', stderr: '', truncated: false, timedOut: false, ms: 1 }), owner: 'test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  // the people's clock moves 30 s for every code typed: each code is a fresh one, as a person waits for the next
  let clock = Date.now();
  const users = new ApiUsers(join(dir, 'api-users.json'), () => clock);
  const seeds = new Map((o.people ?? ['anna']).map((n) => [n, users.add(n, n === 'carl' ? [] : ['platform-lead']).secret]));
  const devices = new DeviceLogins(join(dir, 'device-sessions.json'), { audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
  const service = tokens.add('anna', ['platform-lead']);
  const mcp = mcpTokens.add('bot', ['scope:decisions:ask', 'scope:decisions:read'], 'dopmcp_');
  api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens, users, devices, mcpTokens, ...(o.owner ? { soloOwner: o.owner } : {}), pollMs: 20 });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`${base}${path}`, { method,
      headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) },
      ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as any : null };
  };
  const code = (name: string) => { clock += 30_000; return totp(seeds.get(name)!, stepAt(clock)); };
  const signIn = async (name: string) => {
    const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: code(name) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  /** The whole device sign-in: start, the person confirms in the dashboard, the terminal polls. */
  const device = async (name: string, cookie?: string) => {
    const st = (await call('POST', '/api/device/start', { body: { device: `${name}-mac` } })).json;
    const c = cookie ?? await signIn(name);
    expect((await call('POST', '/api/device/approve', { cookie: c, body: { code: st.userCode } })).status).toBe(200);
    const t = (await call('POST', '/api/device/token', { body: { deviceCode: st.deviceCode } })).json;
    expect(t.status).toBe('ok');
    return t as { access: string; refresh: string; session: string; name: string };
  };
  return { dir, store, settings, op: op!, users, devices, call, signIn, device, service, mcp, code, base };
}

describe('device sign-in: the API', () => {
  it('start → the person sees it → confirms → the terminal polls and acts as the person', async () => {
    const w = await served();
    const st = await w.call('POST', '/api/device/start', { body: { device: 'anna mac' } });
    expect(st.status).toBe(200);
    expect((await w.call('POST', '/api/device/token', { body: { deviceCode: st.json.deviceCode } })).json).toEqual({ status: 'pending', interval: 5 });
    const c = await w.signIn('anna');
    expect((await w.call('GET', `/api/device/pending?code=${st.json.userCode}`, { cookie: c })).json).toMatchObject({ device: 'anna mac', code: st.json.userCode });
    expect((await w.call('POST', '/api/device/approve', { cookie: c, body: { code: st.json.userCode } })).json).toMatchObject({ status: 'approved' });
    const t = (await w.call('POST', '/api/device/token', { body: { deviceCode: st.json.deviceCode } })).json;
    expect(t).toMatchObject({ status: 'ok', name: 'anna', device: 'anna mac' });
    const me = await w.call('GET', '/api/me', { token: t.access });
    expect(me.json).toMatchObject({ name: 'anna', roles: ['platform-lead'], device: t.session });
    // the terminal writes without the dashboard's X-DOP header: it is no cookie
    expect((await w.call('GET', '/api/devices', { token: t.access })).json.devices).toHaveLength(1);
    expect(w.store.auditOf(['device.approved', 'device.signin']).map((r) => r.actor)).toEqual(['anna', 'anna']);
  });

  it('only a person signed in with a code confirms: not an API token, not an MCP token, not another terminal, not nobody', async () => {
    const w = await served();
    const st = (await w.call('POST', '/api/device/start', { body: { device: 'x' } })).json;
    expect((await w.call('POST', '/api/device/approve', { body: { code: st.userCode } })).status).toBe(401);
    expect((await w.call('POST', '/api/device/approve', { token: w.service, body: { code: st.userCode } })).status).toBe(403);
    expect((await w.call('POST', '/api/device/approve', { token: w.mcp, body: { code: st.userCode } })).status).toBe(401);
    expect((await w.call('GET', `/api/device/pending?code=${st.userCode}`, { token: w.service })).status).toBe(403);
    // a token's dashboard session (DOP_TOKEN in the browser) is no code either
    const tc = await fetch(`${w.base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: w.service }) });
    const tokenCookie = tc.headers.get('set-cookie')!.split(';')[0]!;
    expect((await w.call('POST', '/api/device/approve', { cookie: tokenCookie, body: { code: st.userCode } })).status).toBe(403);
    const other = await w.device('anna');
    expect((await w.call('POST', '/api/device/approve', { token: other.access, body: { code: st.userCode } })).status).toBe(403);
    expect((await w.call('POST', '/api/device/token', { body: { deviceCode: st.deviceCode } })).json.status).toBe('pending');
  });

  it('deny; a wrong device code; GET is refused; no device sign-in without people', async () => {
    const w = await served();
    const st = (await w.call('POST', '/api/device/start', { body: { device: 'x' } })).json;
    const c = await w.signIn('anna');
    await w.call('POST', '/api/device/deny', { cookie: c, body: { code: st.userCode } });
    expect((await w.call('POST', '/api/device/token', { body: { deviceCode: st.deviceCode } })).json).toEqual({ status: 'denied' });
    expect((await w.call('POST', '/api/device/token', { body: { deviceCode: 'dopc_nope' } })).status).toBe(400);
    expect((await w.call('GET', '/api/device/start')).status).toBe(405);
    await api!.close();
    const store = new SqliteStateStore(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'dop-devapi-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    const cat = loadCatalogue(dir);
    api = new ApiServer({ store, operator: new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', owner: 'test' }), catalogue: cat, workspace: 'acme', tokens: new ApiTokens(join(dir, 't.json')) });
    const { port } = await api.listen(0);
    expect((await fetch(`http://127.0.0.1:${port}/api/device/start`, { method: 'POST', body: '{"device":"x"}' })).status).toBe(404);
  });

  it('refresh rotates; revoke in Settings → Devices and logout end it at once; a removed person ends every device', async () => {
    const w = await served({ people: ['anna', 'boris', 'carl'] });
    const t = await w.device('anna');
    const r = (await w.call('POST', '/api/device/refresh', { body: { refresh: t.refresh } })).json;
    expect(r.access).toMatch(/^dopd_/);
    expect((await w.call('GET', '/api/me', { token: t.access })).status).toBe(401);
    expect((await w.call('GET', '/api/me', { token: r.access })).status).toBe(200);
    // carl (no W1 role) cannot end anna's device; anna can (and boris, a W1 approver, could: a lost laptop)
    const cd = await w.device('carl');
    expect((await w.call('GET', '/api/devices', { token: cd.access })).json).toMatchObject({ all: false, devices: [{ name: 'carl' }] });
    expect((await w.call('POST', `/api/devices/${t.session}/revoke`, { token: cd.access, body: {} })).status).toBe(403);
    const b = await w.device('boris');
    expect((await w.call('GET', '/api/devices', { token: b.access })).json.all).toBe(true);
    expect((await w.call('POST', `/api/devices/${t.session}/revoke`, { cookie: await w.signIn('anna'), body: {} })).status).toBe(200);
    expect((await w.call('GET', '/api/me', { token: r.access })).status).toBe(401);
    expect((await w.call('POST', '/api/device/refresh', { body: { refresh: r.refresh } })).status).toBe(401);
    // logout from the terminal
    expect((await w.call('POST', '/api/device/logout', { token: b.access, body: {} })).status).toBe(200);
    expect((await w.call('GET', '/api/me', { token: b.access })).status).toBe(401);
    // a person removed (api user rm): their terminals stop at the next request
    const b2 = await w.device('boris');
    w.users.remove('boris');
    expect((await w.call('GET', '/api/me', { token: b2.access })).status).toBe(401);
    expect((await w.call('POST', '/api/device/refresh', { body: { refresh: b2.refresh } })).status).toBe(401);
    expect(w.devices.sessions('boris')).toEqual([]);
  });

  it('a decision answered from a terminal counts as the person; an MCP token and an API token are refused', async () => {
    const w = await served();
    const d = (api as unknown as { decisions: { ask(by: string, a: object): { decision: { id: number } } } }).decisions.ask('mcp:bot', { title: 'Pick a region', question: 'Which region first?', options: [{ label: 'eu', recommended: true }, { label: 'us' }] }).decision;
    expect((await w.call('POST', `/api/decisions/${d.id}/answer`, { token: w.service, body: { option: 'eu' } })).status).toBe(403);
    expect((await w.call('POST', `/api/decisions/${d.id}/answer`, { token: w.mcp, body: { option: 'eu' } })).status).toBe(401);
    const t = await w.device('anna');
    const ib = (await w.call('GET', '/api/inbox', { token: t.access })).json;
    expect(ib.decisions.map((x: { id: number }) => x.id)).toEqual([d.id]);
    const ok = await w.call('POST', `/api/decisions/${d.id}/answer`, { token: t.access, body: { option: 'eu' } });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ status: 'answered', answeredBy: 'anna', chosen: 'eu' });
    expect((await w.call('POST', `/api/decisions/${d.id}/answer`, { token: t.access, body: { option: 'us', change: true } })).json).toMatchObject({ chosen: 'us', revision: 2 });
  });

  it('a W1 self-approval from a terminal needs the typed name AND a fresh one-time code', async () => {
    const w = await served({ owner: 'anna' });
    const t = await w.device('anna');
    expect((await w.call('GET', '/api/me', { token: t.access })).json.solo).toEqual({ on: true, owner: 'anna', you: true });
    const { id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna', 'try it') as { id: number };
    const path = `/api/settings/proposals/${id}/approve`;
    expect((await w.call('POST', path, { token: t.access, body: {} })).json.error).toContain('a second person');
    const noCode = await w.call('POST', path, { token: t.access, body: { solo: true, confirm: 'alert-prom-staging' } });
    expect(noCode.status).toBe(403);
    expect(noCode.json.error).toContain('fresh one-time code');
    expect((await w.call('POST', path, { token: t.access, body: { solo: true, confirm: 'alert-prom-staging', totp: '000000' } })).json.error).toContain('wrong one-time code');
    expect((await w.call('POST', path, { token: t.access, body: { solo: true, confirm: 'wrong-name', totp: w.code('anna') } })).json.error).toContain('to confirm');
    // the dashboard's one button is the dashboard's only: a terminal still types the name (owner 2026-12-25)
    expect((await w.call('POST', path, { token: t.access, body: { solo: true, totp: w.code('anna') } })).json.error).toContain('type "alert-prom-staging"');
    // the API token of the same name never self-approves, code or not
    expect((await w.call('POST', path, { token: w.service, body: { solo: true, confirm: 'alert-prom-staging', totp: w.code('anna') } })).json.error).toContain('not a token');
    const ok = await w.call('POST', path, { token: t.access, body: { solo: true, confirm: 'alert-prom-staging', totp: w.code('anna') } });
    expect(ok.status).toBe(200);
    expect(w.store.auditOf(['config.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { solo: true, self: true } });
  });

  it('a four-eyes step of a task: the same from a terminal; another person\'s plain approval needs no code', async () => {
    const w = await served({ owner: 'anna' });
    const t = await w.device('anna');
    w.op.intake({ key: 'PLAT-9', title: 'resize prod', requester: 'anna' });
    const out = await w.op.run('PLAT-9') as { step: string };
    expect((await w.call('POST', '/api/tasks/PLAT-9/approve', { token: t.access, body: {} })).status).toBe(403);
    expect((await w.call('POST', '/api/tasks/PLAT-9/approve', { token: t.access, body: { solo: true, confirm: out.step } })).status).toBe(403);
    expect((await w.call('POST', '/api/tasks/PLAT-9/approve', { token: t.access, body: { solo: true, confirm: out.step, totp: w.code('anna') } })).status).toBe(202);
    await api!.idle();
    expect(w.store.auditOf(['approval.approved'], { task: 'PLAT-9' }).at(-1)).toMatchObject({ actor: 'anna', data: { solo: true } });
  });

  it('audit last=N and the session tail', async () => {
    const w = await served();
    for (let i = 0; i < 30; i++) w.store.audit({ actor: 'x', kind: 'test.row', data: { i } });
    const t = await w.device('anna');
    const rows = (await w.call('GET', '/api/audit?last=5', { token: t.access })).json;
    expect(rows).toHaveLength(5);
    const all = (await w.call('GET', '/api/audit?after=0&limit=1000', { token: t.access })).json;
    expect(rows.at(-1).seq).toBe(all.at(-1).seq);
  });
});
