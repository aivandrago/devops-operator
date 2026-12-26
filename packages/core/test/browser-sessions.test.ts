/**
 * Browser sessions (browser-sessions.ts, owner 2026-12-25): a dashboard session opened with the person's one-time code
 * lasts 30 days from its last use, 90 days at most; one opened with a token 12 hours. Signing out, removing the person
 * and "Sign out my other browsers" end it at once; a restart of core keeps it (hashed ids only).
 */
import { cpSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, Operator, ScriptedModel, Sessions, Settings, codeSessionDays, stepAt, totp } from '../src/index.js';

const DAY = 86_400_000;
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('Sessions', () => {
  it('a code grant slides 30 days from its last use and ends 90 days after the sign-in; a token grant ends after 12 hours', () => {
    const s = new Sessions();
    const t0 = 1_800_000_000_000;
    const sess = { who: new Map([['acme', s.grant({ name: 'anna', roles: [], code: true }, t0)], ['ops', s.grant({ name: 'anna', roles: [], th: 'ab' }, t0)]]), until: 0 };
    s.put('sid-1', sess, t0);
    expect(s.get('sid-1')).toBe(sess);
    expect([...s.byId.keys()][0]).toBe(Sessions.key('sid-1'));   // never the id itself
    expect(s.maxAge(sess, t0)).toBe(90 * 86_400);
    // the token grant: 12 hours, not moved on by use
    expect(s.use(sess, 'ops', t0 + 11 * 3_600_000)).toBeTruthy();
    expect(s.use(sess, 'ops', t0 + 13 * 3_600_000)).toBeUndefined();
    expect(sess.who.has('ops')).toBe(false);
    // the code grant: used every 29 days it lives on, up to the cap
    let t = t0;
    for (let i = 0; i < 3; i++) { t += 29 * DAY; expect(s.use(sess, 'acme', t), `day ${(t - t0) / DAY}`).toBeTruthy(); }
    expect(s.use(sess, 'acme', t0 + 89 * DAY)).toBeTruthy();
    expect(s.use(sess, 'acme', t0 + 90 * DAY + 1)).toBeUndefined();
    expect(s.byId.size).toBe(0);
  });

  it('unused for more than 30 days, a code grant ends', () => {
    const s = new Sessions();
    const sess = { who: new Map([['acme', s.grant({ name: 'anna', roles: [], code: true }, 0)]]), until: 0 };
    s.put('x', sess, 0);
    expect(s.alive(sess, sess.who.get('acme'), 30 * DAY)).toBe(true);
    expect(s.use(sess, 'acme', 30 * DAY + 1)).toBeUndefined();
  });

  it('DOP_CODE_SESSION_DAYS: 1–90 days, else 30; the cap is never shorter than the days', () => {
    expect(codeSessionDays(undefined)).toBe(30);
    expect(codeSessionDays('7')).toBe(7);
    expect(codeSessionDays('0')).toBe(30);
    expect(codeSessionDays('91')).toBe(30);
    expect(codeSessionDays('x')).toBe(30);
    expect(new Sessions({ codeDays: 7 }).codeMs).toBe(7 * DAY);
    expect(new Sessions({ codeDays: 90 }).capMs).toBe(90 * DAY);
  });

  it('kept in a 600 file with hashed ids only, read back after a restart; ended grants are not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-bs-'));
    const path = join(dir, 'browser-sessions.json');
    const now = Date.now();
    const a = new Sessions({ path, now: () => now });
    a.put('the-cookie-value', { who: new Map([['acme', a.grant({ name: 'anna', roles: ['lead'], code: true }, now)]]), until: 0 }, now);
    a.put('old-token', { who: new Map([['acme', a.grant({ name: 'ci', roles: [], th: 'ab' }, now - DAY)]]), until: 0 }, now);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).not.toContain('the-cookie-value');
    const b = new Sessions({ path, now: () => now + DAY });
    expect(b.get('the-cookie-value')?.who.get('acme')).toMatchObject({ name: 'anna', code: true });
    expect(b.get('old-token')).toBeUndefined();
    b.endPerson('acme', 'anna');
    expect(new Sessions({ path }).get('the-cookie-value')).toBeUndefined();
  });
});

// ---------------------------------------------------------------- over the API
const servers: ApiServer[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

function world(o: { sessions?: Sessions; now: () => number; dir?: string }) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'dop-bs-api-'));
  if (!o.dir) cpSync(EXAMPLES, dir, { recursive: true });
  const store = new SqliteStateStore(':memory:');
  const settings = new Settings({ config: new ConfigStore(':memory:'), store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  const op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const users = new ApiUsers(join(dir, 'api-users.json'));
  return { dir, store, settings, op, tokens, users, sessions: o.sessions ?? new Sessions() };
}

async function serve(w: ReturnType<typeof world>, now: () => number, workspace = 'acme') {
  const api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.settings.catalogue, settings: w.settings, workspace, tokens: w.tokens, users: w.users, sessions: w.sessions, soloOwner: 'anna', now, pollMs: 20 });
  servers.push(api);
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as Record<string, unknown> : null, cookie: r.headers.get('set-cookie') };
  };
  return { api, call };
}

describe('a dashboard session opened with the code (owner 2026-12-25)', () => {
  it('lives 30 days from its last use, 90 at most: approvals in between need no code again; a token\'s session ends after 12 hours', async () => {
    let t = Date.now();
    const w = world({ now: () => t });
    const seed = w.users.add('anna', ['platform-lead']).secret;
    const token = w.tokens.add('ci-bot', ['platform-lead']);
    const { call } = await serve(w, () => t);
    const signed = await call('POST', '/api/session', { body: { name: 'anna', code: totp(seed, stepAt(Date.now())) } });
    expect(signed.status).toBe(200);
    expect(signed.cookie).toContain(`Max-Age=${90 * 86_400}`);
    const c = signed.cookie!.split(';')[0]!;
    const tok = (await call('POST', '/api/session', { body: { token } })).cookie!;
    expect(tok).toContain(`Max-Age=${12 * 3600}`);
    const tc = tok.split(';')[0]!;
    // a day later the token's browser is signed out; the person's is not
    t += DAY;
    expect((await call('GET', '/api/me', { cookie: tc })).status).toBe(401);
    expect((await call('GET', '/api/me', { cookie: c })).json).toMatchObject({ name: 'anna', solo: { on: true, you: true } });
    // own changes weeks apart, one button each, no code: each use moves the end on (day 50 is past 30 from the sign-in)
    t += 25 * DAY;
    const one = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    expect((await call('POST', `/api/settings/proposals/${one.id}/approve`, { cookie: c, body: { solo: true } })).status).toBe(200);
    t += 25 * DAY;
    const d = structuredClone(w.settings.resource('Agent', 'terraform-specialist').doc) as { spec: { tools: { allow: string[] }[] } };
    d.spec.tools[0]!.allow.push('apply');
    const two = w.settings.save({ doc: d as never }, 'anna', 'let it apply') as { id: number };
    const r = await call('POST', `/api/settings/proposals/${two.id}/approve`, { cookie: c, body: { solo: true } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(w.store.auditOf(['config.approved']).filter((e) => (e.data as { solo?: boolean; self?: boolean }).solo && (e.data as { self?: boolean }).self).length).toBe(2);
    t += 25 * DAY;
    expect((await call('GET', '/api/me', { cookie: c })).status).toBe(200);
    // the cap: 90 days after the sign-in it ends, used or not
    t += 15 * DAY;
    expect((await call('GET', '/api/me', { cookie: c })).status).toBe(401);
  });

  it('unused for 31 days it ends', async () => {
    let t = Date.now();
    const w = world({ now: () => t });
    const seed = w.users.add('anna', ['platform-lead']).secret;
    const { call } = await serve(w, () => t);
    const c = (await call('POST', '/api/session', { body: { name: 'anna', code: totp(seed, stepAt(Date.now())) } })).cookie!.split(';')[0]!;
    t += 29 * DAY;
    expect((await call('GET', '/api/me', { cookie: c })).status).toBe(200);
    t += 31 * DAY;
    expect((await call('GET', '/api/me', { cookie: c })).status).toBe(401);
  });

  it('a token\'s browser is asked for the code once: then it is a 30-day code session and approves without a code', async () => {
    let t = Date.now();
    const w = world({ now: () => t });
    const seed = w.users.add('anna', ['platform-lead']).secret;
    const token = w.tokens.add('anna', ['platform-lead']);
    const { call } = await serve(w, () => t);
    const tc = (await call('POST', '/api/session', { body: { token } })).cookie!.split(';')[0]!;
    const { id } = w.settings.set('Source', 'alert-prom-staging', true, 'anna') as { id: number };
    expect((await call('POST', `/api/settings/proposals/${id}/approve`, { cookie: tc, body: { solo: true } })).status).toBe(403);
    // the code in the same browser (the dashboard's step-up sends the old cookie along)
    const up = await call('POST', '/api/session', { cookie: tc, body: { name: 'anna', code: totp(seed, stepAt(Date.now())) } });
    const c = up.cookie!.split(';')[0]!;
    expect((await call('GET', '/api/me', { cookie: tc })).status).toBe(401);   // the old id is gone
    t += 20 * DAY;
    expect((await call('POST', `/api/settings/proposals/${id}/approve`, { cookie: c, body: { solo: true } })).status).toBe(200);
  });

  it('per profile: signing in to a second profile in the same browser keeps the first one\'s code session', async () => {
    let t = Date.now();
    const sessions = new Sessions();
    const a = world({ now: () => t, sessions });
    const b = world({ now: () => t, sessions });
    const seed = a.users.add('anna', ['platform-lead']).secret;
    const token = b.tokens.add('ci-bot', ['platform-lead']);
    const one = await serve(a, () => t);
    const two = await serve(b, () => t, 'ops');
    const c = (await one.call('POST', '/api/session', { body: { name: 'anna', code: totp(seed, stepAt(Date.now())) } })).cookie!.split(';')[0]!;
    // the browser goes to the other profile and signs in there with a token: a new id, holding both
    const both = (await two.call('POST', '/api/session', { cookie: c, body: { token } })).cookie!.split(';')[0]!;
    expect((await two.call('GET', '/api/me', { cookie: both })).json).toMatchObject({ name: 'ci-bot' });
    expect((await one.call('GET', '/api/me', { cookie: both })).json).toMatchObject({ name: 'anna', solo: { you: true } });
    // the token grant there ends after 12 hours; the code grant here lives on
    t += 20 * DAY;
    expect((await two.call('GET', '/api/me', { cookie: both })).status).toBe(401);
    expect((await one.call('GET', '/api/me', { cookie: both })).json).toMatchObject({ name: 'anna' });
    expect(sessions.get(both.split('=')[1]!)!.who.has('ops')).toBe(false);
  });

  it('a restart of core keeps it; signing out, removing the person and "Sign out my other browsers" end it at once', async () => {
    let t = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'dop-bs-restart-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    const path = join(dir, 'browser-sessions.json');
    const w = world({ now: () => t, dir, sessions: new Sessions({ path, now: () => t }) });
    const seed = w.users.add('anna', ['platform-lead']).secret;
    let step = stepAt(Date.now()) - 2;   // three codes: the step before, now and after
    const code = () => totp(seed, ++step);
    let s1 = await serve(w, () => t);
    const signIn = async () => (await s1.call('POST', '/api/session', { body: { name: 'anna', code: code() } })).cookie!.split(';')[0]!;
    const [b1, b2, b3] = [await signIn(), await signIn(), await signIn()];
    await s1.api.close();
    t += 3 * DAY;
    // a new core process: the same file, the same cookies
    const w2 = world({ now: () => t, dir, sessions: new Sessions({ path, now: () => t }) });
    s1 = await serve(w2, () => t);
    expect((await s1.call('GET', '/api/me', { cookie: b1 })).json).toMatchObject({ name: 'anna' });
    // sign out: that browser only
    expect((await s1.call('DELETE', '/api/session', { cookie: b1 })).json).toMatchObject({ signedOut: true });
    expect((await s1.call('GET', '/api/me', { cookie: b1 })).status).toBe(401);
    expect((await s1.call('GET', '/api/me', { cookie: b2 })).status).toBe(200);
    // the other browsers, from b2: b3 ends, b2 stays
    expect((await s1.call('POST', '/api/session/others', { cookie: b2, body: {} })).json).toMatchObject({ ended: 1 });
    expect((await s1.call('GET', '/api/me', { cookie: b3 })).status).toBe(401);
    expect((await s1.call('GET', '/api/me', { cookie: b2 })).status).toBe(200);
    expect(w2.store.auditOf(['api.signout']).at(-1)).toMatchObject({ actor: 'anna', data: { others: 1 } });
    // a token never ends browsers this way
    const token = w2.tokens.add('anna', ['platform-lead']);
    expect((await s1.call('POST', '/api/session/others', { token, body: {} })).status).toBe(403);
    // the person removed: ended at once
    w2.users.remove('anna');
    expect((await s1.call('GET', '/api/me', { cookie: b2 })).status).toBe(401);
  });
});
