/**
 * My sign-ins over HTTP (SPEC §7.2.4): a person signed in to the dashboard lists, connects and removes their own
 * sign-ins; an API token (Bearer), MCP and agents get 403. The provider sends the browser back to
 * /signin-callback/<service> (no cookie comes along: the one-time state says whose it is), which opens My sign-ins with
 * what came of it. Send on a card uses the person's own sign-in only from their session; a refused one answers 409 with
 * `signin`, and `as: dop` sends as dop. Atlassian is mocked.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { memConnections, memState as mem } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, ConnectionService, JiraClient, Operator, Outbox, PersonSignins, ScriptedModel, commentSender, jiraTracker, type FetchLike, type SigninFetch } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const SITE = 'https://acme.atlassian.net';
const CLOUD = '11111111-2222-3333-4444-555555555555';
const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const servers: ApiServer[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

async function setup() {
  const store = mem() as unknown as StateStore;
  const connections = memConnections('acme', () => Buffer.alloc(32, 3));
  const cat = loadCatalogue(EXAMPLES);
  const conns = new ConnectionService({ connections, store, workspace: 'acme', catalogue: () => cat });
  conns.save({ name: 'jira-app', provider: 'jira-oauth-app', fields: { clientId: 'atl-client-1', clientSecret: 'atl-secret' } }, 'admin', ['platform-lead']);
  const atl: SigninFetch = async (url, init) => {
    if (url === 'https://auth.atlassian.com/oauth/token') return JSON.parse(String(init?.body)).code === 'good' ? json(200, { access_token: 'atl-access', refresh_token: 'atl-refresh', expires_in: 3600 }) : json(403, { error: 'invalid_grant' });
    if (url.endsWith('/accessible-resources')) return json(200, [{ id: CLOUD, url: SITE, name: 'acme' }]);
    if (url.endsWith('/myself')) return json(200, { accountId: 'acc-ann', displayName: 'Ann Smith' });
    return json(404, {});
  };
  const signins = new PersonSignins({ connections, store, workspace: 'acme', fetch: atl });
  let personStatus = 201;
  const posted: string[] = [];
  const jf: FetchLike = async (url, init) => {
    const ok = (v: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(v) });
    if (init.method === 'GET') return ok({ comments: [], total: 0 });
    const person = url.startsWith('https://api.atlassian.com/');
    if (person && personStatus !== 201) return ok({ errorMessages: ['expired'] }, personStatus);
    posted.push(person ? 'person' : 'bot');
    return ok({ id: String(200 + posted.length) }, 201);
  };
  const tracker = jiraTracker(new JiraClient({ site: SITE, auth: async () => 'svc@acme.io:t', fetch: jf }), { source: 'jira:platform-jira', jql: 'project = PLAT', once: store, fetch: jf });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'disk', state: 'Executing' });
  store.audit({ task: 'PLAT-1', actor: 'jira:platform-jira', kind: 'ticket', data: { key: 'PLAT-1', title: 'disk' } });
  const outbox = new Outbox({ store, workspace: 'acme', signins: () => signins });
  outbox.handle('comment', commentSender(() => [tracker]));
  const dir = mkdtempSync(join(tmpdir(), 'dop-si-api-'));
  const tokens = new ApiTokens(join(dir, 't.json'));
  const token = tokens.add('ann', ['platform-lead']);
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} } as never), workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, connections: conns, trackers: () => [tracker], trackersWrite: () => true, outbox, signins, oauthIssuer: 'https://dop.example.com' } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  servers.push(api);
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  const cookie = String(login.headers.get('set-cookie')).split(';')[0]!;
  const as = (how: 'cookie' | 'bearer') => (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
    method, redirect: 'manual', headers: { ...(how === 'cookie' ? { Cookie: cookie, 'X-DOP': '1' } : { Authorization: `Bearer ${token}` }), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { store, base, me: as('cookie'), tokenCall: as('bearer'), outbox, posted, setStatus: (n: number) => { personStatus = n; } };
}

describe('My sign-ins over HTTP', () => {
  it('a person connects through the callback; a token, MCP or an agent gets 403', async () => {
    const s = await setup();
    for (const [m, p] of [['GET', '/api/me/signins'], ['POST', '/api/me/signins/jira/start'], ['POST', '/api/me/signins/jira/remove']] as const) {
      const r = await s.tokenCall(m, p, m === 'POST' ? {} : undefined);
      expect(r.status, p).toBe(403);
      expect(((await r.json()) as { error: string }).error).toMatch(/never an API token, MCP or an agent/);
    }
    const l = await (await s.me('GET', '/api/me/signins')).json() as { signins: { service: string; ready: boolean; connected: boolean }[]; callbacks: Record<string, string>; canSetUp: boolean };
    expect(l.callbacks).toEqual({ jira: 'https://dop.example.com/signin-callback/jira', slack: 'https://dop.example.com/signin-callback/slack' });
    expect(l.signins.map((x) => [x.service, x.ready, x.connected])).toEqual([['jira', true, false], ['slack', false, false]]);
    expect(l.canSetUp).toBe(true);
    const st = await (await s.me('POST', '/api/me/signins/jira/start', {})).json() as { url: string };
    const state = new URL(st.url).searchParams.get('state')!;
    expect(new URL(st.url).searchParams.get('redirect_uri')).toBe('https://dop.example.com/signin-callback/jira');
    // Atlassian sends the browser back: no cookie, the state alone; a wrong state opens the page with the error
    const bad = await fetch(`${s.base}/signin-callback/jira?code=good&state=nope`, { redirect: 'manual' });
    expect(bad.status).toBe(302);
    const loc = bad.headers.get('location')!;
    expect(loc.startsWith('/w/acme/#connections/mine?')).toBe(true);
    expect(Object.fromEntries(new URLSearchParams(loc.split('?')[1]))).toMatchObject({ signin: 'jira', error: expect.stringMatching(/^this sign-in link is unknown/) });
    const ok = await fetch(`${s.base}/signin-callback/jira?code=good&state=${state}`, { redirect: 'manual' });
    expect(ok.headers.get('location')).toBe('/w/acme/#connections/mine?signin=jira&connected=1');
    const after = await (await s.me('GET', '/api/me/signins')).json() as { signins: { connected: boolean; account: string }[] };
    expect(after.signins[0]).toMatchObject({ connected: true, account: 'Ann Smith' });
    expect(JSON.stringify(after)).not.toContain('atl-access');
    // never in the connections list, not even for the admin
    const conns = await (await s.me('GET', '/api/connections')).json() as { connections: { name: string }[] };
    expect(conns.connections.map((c) => c.name)).toEqual(['jira-app']);
    expect((await s.me('POST', '/api/me/signins/jira/remove', {})).status).toBe(200);
  });

  it('Send: as the person from their session, as dop from a token; a refused token is 409 with `signin`, then "send as dop"', async () => {
    const s = await setup();
    const st = await (await s.me('POST', '/api/me/signins/jira/start', {})).json() as { url: string };
    await fetch(`${s.base}/signin-callback/jira?code=good&state=${new URL(st.url).searchParams.get('state')}`, { redirect: 'manual' });
    const q = (once: string) => s.outbox.queue({ workspace: 'acme', once, target: 'jira', where: { via: 'comment', source: 'jira:platform-jira', label: 'PLAT-1' }, kind: 'status-note', task: 'PLAT-1', facts: { note: 'pruning tonight' }, author: 'core' });
    const a = (await q('PLAT-1:a')).draft;
    const view = await (await s.me('GET', `/api/outbox/${a.id}`)).json() as { signin: string; signinFailed: boolean };
    expect([view.signin, view.signinFailed]).toEqual(['jira', false]);
    const r = await (await s.me('POST', `/api/outbox/${a.id}/send`, {})).json() as { status: string; sentAs: { as: string; account: string } };
    expect(r).toMatchObject({ status: 'sent', sentAs: { as: 'person', account: 'Ann Smith' } });
    const b = (await q('PLAT-1:b')).draft;
    expect(await (await s.tokenCall('POST', `/api/outbox/${b.id}/send`, {})).json()).toMatchObject({ status: 'sent', sentAs: { as: 'dop', why: 'not-personal' } });
    expect(s.posted).toEqual(['person', 'bot']);
    s.setStatus(401);
    const c = (await q('PLAT-1:c')).draft;
    const fail = await s.me('POST', `/api/outbox/${c.id}/send`, {});
    expect(fail.status).toBe(409);
    expect(await fail.json()).toMatchObject({ signin: 'jira', error: expect.stringMatching(/^Your Jira sign-in no longer works/) });
    expect(await (await s.me('GET', `/api/outbox/${c.id}`)).json()).toMatchObject({ status: 'draft', signinFailed: true });
    expect(s.posted).toEqual(['person', 'bot']);
    expect(await (await s.me('POST', `/api/outbox/${c.id}/send`, { as: 'dop' })).json()).toMatchObject({ status: 'sent', sentAs: { as: 'dop', why: 'chosen' } });
    expect(s.posted).toEqual(['person', 'bot', 'bot']);
  });
});
