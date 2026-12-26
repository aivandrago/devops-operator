/**
 * People (owner 2026-12-22): the people who sign in with a code live in config.db with their seeds encrypted; an admin
 * adds, changes and removes them in the dashboard at once (no second person), never a token or a seat; the last admin
 * stays; an invite link works once and for 24 hours and shows the seed only then; no seed in any answer, log or audit.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, PeopleStore, SqliteStateStore, profileFile } from '@devops-operator/state';
import { ApiServer, ApiTokens, INVITE_TTL, Operator, People, ScriptedModel, Settings, stepAt, totp, unbase32, type Runner } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const KEY = randomBytes(32);

function people(o: { db?: DatabaseSync; legacy?: string; key?: Buffer; now?: () => number } = {}) {
  const db = o.db ?? new DatabaseSync(':memory:');
  const store = new PeopleStore(db, 'acme', () => o.key ?? KEY, o.now ? { now: o.now } : {});
  return { db, store, p: new People({ store, ...(o.legacy ? { legacyPath: o.legacy } : {}), ...(o.now ? { now: o.now } : {}) }) };
}
const code = (secret: string, at = Date.now()) => totp(secret, stepAt(at));

describe('People: the store', () => {
  it('the seed is encrypted at rest, opens only with the key, and signs in once per code', () => {
    const { db, p } = people();
    const { secret, uri } = p.add('anna', ['platform-lead'], 'devops-operator acme', 'anna@example.com');
    expect(unbase32(secret).length).toBe(20);
    expect(uri).toContain(`secret=${secret}`);
    const raw = JSON.stringify(db.prepare('SELECT * FROM people').all(), (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
    expect(raw).not.toContain(secret);
    expect(p.list()).toEqual([{ name: 'anna', roles: ['platform-lead'], email: 'anna@example.com', created: expect.any(Number), seeded: expect.any(Number) }]);
    const c = code(secret);
    expect(p.verify('anna', c)).toEqual({ ok: true, name: 'anna', roles: ['platform-lead'] });
    expect(p.verify('anna', c)).toEqual({ ok: false, why: 'reused' });
    expect(p.get('anna')!.lastSignIn).toBeGreaterThan(0);
    // another key opens nothing
    const other = new People({ store: new PeopleStore(db, 'acme', () => randomBytes(32)) });
    expect(() => other.verify('anna', code(secret))).toThrow('another key');
    // five misses lock the name
    for (let i = 0; i < 5; i++) expect(p.verify('anna', '000000').ok).toBe(false);
    expect(p.verify('anna', code(secret, Date.now() + 30_000))).toEqual({ ok: false, why: 'locked' });
  });

  it('the older file is taken in when it changes (a newer seed too), kept for an older image, and a person removed here leaves it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-people-'));
    const legacy = join(dir, 'api-users.json');
    writeFileSync(legacy, JSON.stringify([{ name: 'anna', secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', roles: ['platform-lead'], created: 1 }, { name: 'boris', secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXQ', created: 2 }]), { mode: 0o600 });
    const db = new DatabaseSync(':memory:');
    const { p } = people({ db, legacy });
    expect(p.list().map((x) => [x.name, x.roles])).toEqual([['anna', ['platform-lead']], ['boris', []]]);
    expect(p.verify('anna', code('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP')).ok).toBe(true);
    p.remove('boris');
    // the file, or the profile's record in the record mode (profile-files.ts)
    expect((JSON.parse(profileFile(legacy).read() ?? '[]') as { name: string }[]).map((x) => x.name)).toEqual(['anna']);
    // a second start reads nothing again: boris is not back
    const again = people({ db, legacy }).p;
    expect(again.list().map((x) => x.name)).toEqual(['anna']);
    expect(profileFile(legacy).exists()).toBe(true);
    // the command line gives anna a new seed in the file: taken in on the next look
    profileFile(legacy).write(JSON.stringify([{ name: 'anna', secret: 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU', roles: ['platform-lead'], created: Date.now() + 1000 }]));
    expect(again.verify('anna', code('KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU')).ok).toBe(true);
  });

  it('an invite works once and for 24 hours; a new one gives a new seed and ends the old link', () => {
    let now = Date.now();
    const { p } = people({ now: () => now });
    const first = p.add('anna', ['platform-lead']).secret;
    const a = p.invite('anna');
    expect(a.expires).toBe(now + INVITE_TTL);
    expect(p.get('anna')!.invite).toBe(a.expires);
    const b = p.invite('anna');
    expect(p.redeem(a.token)).toEqual({ why: 'unknown' });
    const r = p.redeem(b.token) as { name: string; secret: string; uri: string };
    expect(r.name).toBe('anna');
    expect(r.secret).not.toBe(first);
    expect(r.uri).toContain(r.secret);
    expect(p.verify('anna', code(first)).ok).toBe(false);
    expect(p.redeem(b.token)).toEqual({ why: 'unknown' });
    const c = p.invite('anna');
    now += INVITE_TTL + 1;
    expect(p.redeem(c.token)).toEqual({ why: 'expired' });
    expect(p.redeem(c.token)).toEqual({ why: 'unknown' });
    expect(p.redeem('short')).toEqual({ why: 'unknown' });
  });
});

// ---------------------------------------------------------------- the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-people-api-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c),
    operator: { resumeSource: (n, by) => op!.resumeSource(n, by), waitingOnSources: () => op!.waitingOnSources() } });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) }), workspace: 'acme', runner, owner: 'test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const users = new People({ store: new PeopleStore(new DatabaseSync(':memory:'), 'acme', () => KEY) });
  const seeds = new Map<string, string>([['anna', users.add('anna', ['platform-lead']).secret], ['vera', users.add('vera', ['developer']).secret]]);
  const lead = tokens.add('lead-token', ['platform-lead']);
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const mcp = mcpTokens.add('claude', ['platform-lead', 'scope:read']);
  api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens, mcpTokens, users, pollMs: 20 });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) },
      ...(x.body ? { body: JSON.stringify(x.body) } : {}),
    });
    const text = await r.text();
    return { status: r.status, text, json: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  const signIn = async (name: string, secret = seeds.get(name)!) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: totp(secret, stepAt(Date.now())) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  const tokenCookie = async (token: string) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  return { store, users, call, signIn, tokenCookie, lead, mcp, seeds };
}

describe('People: the API', () => {
  it('only a person signed in with a code who holds a W1 role manages people; tokens, MCP and other roles get 403', async () => {
    const w = await served();
    const add = { name: 'boris', roles: ['developer'] };
    expect((await w.call('POST', '/api/people', { token: w.lead, body: add })).status).toBe(403);
    // an MCP token is no sign-in anywhere but /api/mcp, and no MCP tool touches people
    expect([401, 403]).toContain((await w.call('POST', '/api/people', { token: w.mcp, body: add })).status);
    expect((await w.call('POST', '/api/session', { body: { token: w.mcp } })).status).not.toBe(200);
    expect((await w.call('POST', '/api/people', { cookie: await w.tokenCookie(w.lead), body: add })).status).toBe(403);
    const vera = await w.signIn('vera');
    expect((await w.call('POST', '/api/people', { cookie: vera, body: add })).status).toBe(403);
    expect((await w.call('POST', '/api/people/anna/remove', { cookie: vera, body: {} })).status).toBe(403);
    expect((await w.call('GET', '/api/people', { cookie: vera })).json).toMatchObject({ manage: false, people: [{ name: 'vera' }] });
    expect(w.users.list().map((x) => x.name)).toEqual(['anna', 'vera']);
    const anna = await w.signIn('anna');
    const made = await w.call('POST', '/api/people', { cookie: anna, body: { ...add, email: 'boris@example.com' } });
    expect(made.status).toBe(200);
    expect(made.json!.link).toMatch(/\/w\/acme\/#invite\/[A-Za-z0-9_-]{40,}$/);
    expect((await w.call('POST', '/api/people', { cookie: anna, body: add })).status).toBe(409);
    const list = (await w.call('GET', '/api/people', { cookie: anna })).json as { manage: boolean; people: { name: string; email?: string; invite?: number }[]; roles: string[] };
    expect(list.manage).toBe(true);
    expect(list.people.find((x) => x.name === 'boris')).toMatchObject({ email: 'boris@example.com', invite: expect.any(Number) });
    expect(list.roles).toContain('platform-lead');
    // vera sees herself only, never someone's e-mail
    expect((await w.call('GET', '/api/people', { cookie: vera })).text).not.toContain('boris@');
    // a role change and a removal, at once and audited
    expect((await w.call('POST', '/api/people/boris', { cookie: anna, body: { roles: ['platform-lead'] } })).status).toBe(200);
    expect(w.users.get('boris')!.roles).toEqual(['platform-lead']);
    expect((await w.call('POST', '/api/people/boris/remove', { cookie: anna, body: {} })).json).toMatchObject({ removed: true });
    expect(w.users.get('boris')).toBeUndefined();
    expect(w.store.auditOf(['people.add', 'people.role', 'people.remove']).map((r) => [r.kind, r.actor, (r.data as { name: string }).name])).toEqual([['people.add', 'anna', 'boris'], ['people.role', 'anna', 'boris'], ['people.remove', 'anna', 'boris']]);
  });

  it('the last admin can be neither removed nor demoted; a removed person\'s session ends', async () => {
    const w = await served();
    const anna = await w.signIn('anna');
    expect((await w.call('POST', '/api/people/anna', { cookie: anna, body: { roles: ['developer'] } })).status).toBe(409);
    expect((await w.call('POST', '/api/people/anna/remove', { cookie: anna, body: {} })).status).toBe(409);
    const vera = await w.signIn('vera');
    expect((await w.call('GET', '/api/me', { cookie: vera })).status).toBe(200);
    expect((await w.call('POST', '/api/people/vera/remove', { cookie: anna, body: {} })).status).toBe(200);
    expect((await w.call('GET', '/api/me', { cookie: vera })).status).toBe(401);
    // with a second admin, anna may step down
    await w.call('POST', '/api/people', { cookie: anna, body: { name: 'gleb', roles: ['platform-lead'] } });
    expect((await w.call('POST', '/api/people/anna', { cookie: anna, body: { roles: ['developer'] } })).status).toBe(200);
  });

  it('an invite opens once without sign-in and shows the seed only then; no seed in answers, logs or audit', async () => {
    const w = await served();
    const anna = await w.signIn('anna');
    const made = await w.call('POST', '/api/people', { cookie: anna, body: { name: 'boris', roles: ['developer'] } });
    const token = String(made.json!.link).split('#invite/')[1]!;
    const listed = (await w.call('GET', '/api/people', { cookie: anna })).text;
    const opened = await w.call('POST', '/api/invite', { body: { token } });
    expect(opened.status).toBe(200);
    const secret = String(opened.json!.secret);
    expect(opened.json).toMatchObject({ name: 'boris', uri: expect.stringContaining(`secret=${secret}`) });
    expect((await w.call('POST', '/api/invite', { body: { token } })).status).toBe(404);
    // the seed signs boris in
    expect((await w.signIn('boris', secret)).length).toBeGreaterThan(0);
    // a new link: the old seed and link stop working
    const again = await w.call('POST', '/api/people/boris/invite', { cookie: anna, body: {} });
    expect(again.status).toBe(200);
    expect(w.users.verify('boris', totp(secret, stepAt(Date.now()) + 1)).ok).toBe(false);
    const audit = JSON.stringify(w.store.auditTail(500));
    for (const s of [secret, token, String(again.json!.link).split('#invite/')[1]!]) {
      expect(audit).not.toContain(s);
      expect(listed).not.toContain(s);
    }
    expect(made.text).not.toContain(secret);
  });
});
