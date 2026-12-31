/**
 * My sign-ins (SPEC §7.2.4): a person's own Jira (OAuth 2.0 3LO) and Slack (user token) sign-in, so what they send from
 * dop goes out under their name. Connect → callback → stored encrypted in the connections store, theirs alone (never
 * listed, tested, deleted or read by a Credential); refreshed by itself; Remove revokes where the provider can. Send
 * uses it only on the person's own click; without one it goes as dop and says so; a refused token is one clear error
 * and the draft waits (never a quiet send as dop). A comment posted with the person's token is still dop's own: the
 * full read and the comment reader do not hear it back. The providers are mocked.
 */
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { join } from 'node:path';
import { memConnections, memState as mem } from '../../state/test/stores.js';
import {
  ConnectionService, Daemon, JiraClient, Outbox, OutboxError, PersonSignins, SlackIntake, SlackThreads, SlackWeb, commentSender, jiraTracker, signinName,
  type FetchLike, type SigninFetch, type SlackFetch, type Tracker,
} from '../src/index.js';

const memState = (): StateStore => mem() as unknown as StateStore;
const KEY = Buffer.alloc(32, 7);
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const SITE = 'https://acme.atlassian.net';
const CLOUD = '11111111-2222-3333-4444-555555555555';

type Call = { url: string; method: string; auth: string; body: string };
const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

/** Atlassian and Slack as far as these tests go: every call kept; `refresh` answers the refresh grant. */
function providers(o: { refresh?: 'ok' | 'invalid_grant'; revoke?: boolean } = {}) {
  const calls: Call[] = [];
  let n = 0;
  const fetch: SigninFetch = async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
    calls.push({ url, method: init?.method ?? 'GET', auth, body });
    if (url === 'https://auth.atlassian.com/oauth/token') {
      const b = JSON.parse(body) as Record<string, string>;
      if (b.client_secret !== 'atl-secret') return json(401, { error: 'access_denied' });
      if (b.grant_type === 'authorization_code') return b.code === 'good-code' ? json(200, { access_token: 'atl-access-1', refresh_token: 'atl-refresh-1', expires_in: 3600, scope: 'write:jira-work read:jira-user offline_access' }) : json(403, { error: 'invalid_grant' });
      if (o.refresh === 'invalid_grant') return json(403, { error: 'invalid_grant' });
      n++;
      return json(200, { access_token: `atl-access-${n + 1}`, refresh_token: `atl-refresh-${n + 1}`, expires_in: 3600 });
    }
    if (url === 'https://api.atlassian.com/oauth/token/accessible-resources') return json(200, [{ id: CLOUD, url: SITE, name: 'acme', scopes: ['write:jira-work'] }]);
    if (url === `https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3/myself`) return json(200, { accountId: 'acc-ann', displayName: 'Ann Smith' });
    if (url === 'https://slack.com/api/oauth.v2.access') {
      const b = new URLSearchParams(body);
      if (b.get('code') !== 'good-code') return json(200, { ok: false, error: 'invalid_code' });
      return json(200, { ok: true, team: { id: 'T1', name: 'Acme' }, authed_user: { id: 'U_ANN', access_token: 'xoxp-ann', scope: 'chat:write,users:read', token_type: 'user' } });
    }
    if (url === 'https://slack.com/api/users.info') return json(200, { ok: true, user: { profile: { real_name: 'Ann Smith' } } });
    if (url === 'https://slack.com/api/auth.revoke') return json(200, o.revoke === false ? { ok: false, error: 'invalid_auth' } : { ok: true, revoked: true });
    return json(404, { error: 'not here' });
  };
  return { calls, fetch };
}

function world(o: Parameters<typeof providers>[0] & { now?: () => number } = {}) {
  const store = memState();
  const connections = memConnections('acme', () => KEY, o.now ? { now: o.now } : {});
  const cat = loadCatalogue(EXAMPLES);
  const svc = new ConnectionService({ connections, store, workspace: 'acme', catalogue: () => cat });
  // the workspace admin stored the two OAuth apps
  svc.save({ name: 'jira-app', provider: 'jira-oauth-app', fields: { clientId: 'atl-client-1', clientSecret: 'atl-secret' } }, 'admin', ['platform-lead']);
  svc.save({ name: 'slack-app', provider: 'slack-oauth-app', fields: { clientId: '123.456', clientSecret: 'slack-secret' } }, 'admin', ['platform-lead']);
  const p = providers(o);
  const si = new PersonSignins({ connections, store, workspace: 'acme', fetch: p.fetch, ...(o.now ? { now: o.now } : {}) });
  return { store, connections, svc, si, ...p };
}

async function connect(si: PersonSignins, person: string, service: 'jira' | 'slack', code = 'good-code') {
  const { url } = si.start(person, service, `https://dop.example.com/signin-callback/${service}`);
  const state = new URL(url).searchParams.get('state')!;
  return si.callback(service, state, code);
}

describe('My sign-ins: connect, keep, remove', () => {
  it('Jira: consent link with the scopes, callback stores the tokens for that person only; never listed, tested or read by a Credential', async () => {
    const { si, svc, store, connections, calls } = world();
    const { url } = si.start('ann', 'jira', 'https://dop.example.com/signin-callback/jira');
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://auth.atlassian.com/authorize');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ audience: 'api.atlassian.com', client_id: 'atl-client-1', scope: 'write:jira-work read:jira-user offline_access', redirect_uri: 'https://dop.example.com/signin-callback/jira', response_type: 'code', prompt: 'consent' });
    expect(u.searchParams.get('state')!.length).toBeGreaterThan(20);
    expect(await si.callback('jira', u.searchParams.get('state')!, 'good-code')).toEqual({ person: 'ann', account: 'Ann Smith' });
    // the code went to Atlassian with the same redirect, the secret never anywhere else
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ grant_type: 'authorization_code', code: 'good-code', redirect_uri: 'https://dop.example.com/signin-callback/jira' });
    expect(calls.filter((c) => c.body.includes('atl-secret')).map((c) => c.url)).toEqual(['https://auth.atlassian.com/oauth/token']);
    // a state is used once
    await expect(si.callback('jira', u.searchParams.get('state')!, 'good-code')).rejects.toThrow(/unknown or older than ten minutes/);
    const [jira, slack] = si.list('ann');
    expect(jira).toMatchObject({ service: 'jira', connected: true, state: 'ok', account: 'Ann Smith', where: [SITE], ready: true });
    expect(JSON.stringify(si.list('ann'))).not.toMatch(/atl-access|atl-refresh/);
    expect(slack).toMatchObject({ service: 'slack', connected: false, state: 'none', ready: true });
    expect(si.list('bob')[0]).toMatchObject({ connected: false });
    // the person's row is out of every list, test and Credential
    const name = signinName('jira', 'ann');
    expect(connections.get(name)?.secretFields.sort()).toEqual(['accessToken', 'refreshToken']);
    expect(svc.list().map((c) => c.name)).toEqual(['jira-app', 'slack-app']);
    expect(() => svc.remove(name, 'admin', ['platform-lead'])).toThrow(/no connection/);
    await expect(svc.check(name, 'admin')).rejects.toThrow(/no connection/);
    expect(() => svc.secret(name, 'atlassian-token', 'PLAT-1')).toThrow(/is not a shared connection/);
    expect(() => svc.secret('jira-app', 'atlassian-token', 'PLAT-1')).toThrow(/cannot use it/);
    expect(store.auditOf(['signin.connected'])).toMatchObject([{ actor: 'ann', data: { service: 'jira', account: 'Ann Smith', sites: [SITE] } }]);
  });

  it('refuses without the app, on a denied consent and a bad code; nothing is stored', async () => {
    const { si, connections, store } = world();
    const blank = new PersonSignins({ connections: memConnections('acme', () => KEY), store, workspace: 'acme' });
    expect(() => blank.start('ann', 'jira', 'https://x/signin-callback/jira')).toThrow(/sign-in app is not set up/);
    expect(blank.list('ann').map((x) => x.ready)).toEqual([false, false]);
    const s1 = new URL(si.start('ann', 'jira', 'https://x/cb').url).searchParams.get('state')!;
    await expect(si.callback('jira', s1, undefined, 'access_denied')).rejects.toThrow(/did not allow it/);
    await expect(connect(si, 'ann', 'slack', 'bad')).rejects.toThrow(/Slack refused it \(invalid_code\)/);
    expect(connections.get(signinName('jira', 'ann'))).toBeUndefined();
    expect(connections.get(signinName('slack', 'ann'))).toBeUndefined();
    expect(store.auditOf(['signin.failed']).map((r) => (r.data as { why: string }).why)).toEqual(['access_denied', 'Slack refused it (invalid_code)']);
  });

  it('refresh is by itself and rotates the refresh token; a refused refresh marks it to reconnect', async () => {
    let now = 1_800_000_000_000;
    const w = world({ now: () => now });
    await connect(w.si, 'ann', 'jira');
    const cred = w.si.credential('ann', 'jira')!;
    expect(await cred.token()).toBe('atl-access-1');
    now += 59 * 60_000; // two minutes before the end: refreshed first
    expect(await cred.token()).toBe('atl-access-2');
    const opened = w.connections.open(signinName('jira', 'ann'));
    expect(opened.secret).toEqual({ accessToken: 'atl-access-2', refreshToken: 'atl-refresh-2' });
    expect(JSON.parse(w.calls.filter((c) => c.url.endsWith('/oauth/token')).at(-1)!.body)).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'atl-refresh-1' });
    expect(w.store.auditOf(['signin.refreshed'])).toHaveLength(1);
    // the refresh token was revoked at Atlassian
    const bad = world({ now: () => now, refresh: 'invalid_grant' });
    await connect(bad.si, 'ann', 'jira');
    now += 60 * 60_000;
    await expect(bad.si.credential('ann', 'jira')!.token()).rejects.toThrow(/Your Jira sign-in no longer works/);
    expect(bad.si.list('ann')[0]).toMatchObject({ connected: true, state: 'reconnect' });
    expect(bad.store.auditOf(['signin.refused'])).toHaveLength(1);
  });

  it('Slack: user scopes only; Remove revokes at Slack, Jira is deleted with the note that Atlassian has no revoke call', async () => {
    const w = world();
    const { url } = w.si.start('ann', 'slack', 'https://dop.example.com/signin-callback/slack');
    const q = new URL(url).searchParams;
    expect(new URL(url).pathname).toBe('/oauth/v2/authorize');
    expect([q.get('user_scope'), q.get('scope')]).toEqual(['chat:write,users:read', null]);
    await w.si.callback('slack', q.get('state')!, 'good-code');
    expect(w.si.list('ann')[1]).toMatchObject({ connected: true, account: 'Ann Smith', where: ['Acme'] });
    expect(w.si.credential('ann', 'slack')).toMatchObject({ accountId: 'U_ANN' });
    const r = await w.si.remove('ann', 'slack');
    expect(r).toMatchObject({ removed: true, revoked: true });
    expect(w.calls.find((c) => c.url.endsWith('/auth.revoke'))?.auth).toBe('Bearer xoxp-ann');
    await connect(w.si, 'ann', 'jira');
    expect(await w.si.remove('ann', 'jira')).toMatchObject({ removed: true, revoked: false, note: expect.stringMatching(/Connected apps/) });
    expect(w.si.list('ann').map((x) => x.connected)).toEqual([false, false]);
    expect(w.store.auditOf(['signin.removed']).map((x) => x.data)).toMatchObject([{ service: 'slack', revoked: true }, { service: 'jira', revoked: false }]);
  });
});

/** The Jira of these tests: the service account (Basic) and the person's token (Bearer at api.atlassian.com). */
function jiraFake(o: { personStatus?: number } = {}) {
  const calls: Call[] = [];
  let id = 100;
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization ?? '', body: init.body ?? '' });
    const person = url.startsWith('https://api.atlassian.com/');
    const ok = (v: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(v) });
    if (init.method === 'GET' && /\/comment\?expand=properties/.test(url)) return ok({ comments: [], total: 0 });
    if (init.method === 'POST' && /\/comment$/.test(url)) {
      if (person && o.personStatus) return ok({ errorMessages: ['nope'] }, o.personStatus);
      return ok({ id: String(++id) }, 201);
    }
    return ok({}, 404);
  };
  return { calls, fetch };
}

async function sending(o: { personStatus?: number; connected?: boolean } = {}) {
  const w = world();
  if (o.connected !== false) await connect(w.si, 'ann', 'jira');
  const j = jiraFake(o);
  const client = new JiraClient({ site: SITE, auth: async () => 'bot@acme.io:svc-token', fetch: j.fetch, sleep: async () => undefined });
  const tracker = jiraTracker(client, { source: 'jira:platform-jira', jql: 'project = PLAT', once: w.store, fetch: j.fetch });
  w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'disk', state: 'Executing' });
  const outbox = new Outbox({ store: w.store, workspace: 'acme', signins: () => w.si });
  outbox.handle('comment', commentSender(() => [tracker]));
  const reply = async (once: string, author = 'ann') => (await outbox.queue({ workspace: 'acme', once, target: 'jira', where: { via: 'comment', source: 'jira:platform-jira', label: 'PLAT-1' }, kind: 'reply', task: 'PLAT-1', facts: {}, author, text: 'We will prune it tonight.' })).draft;
  const posts = () => j.calls.filter((c) => c.method === 'POST').map((c) => ({ via: c.url.startsWith('https://api.atlassian.com/') ? 'person' : 'bot', auth: c.auth.split(' ')[0] }));
  return { ...w, j, tracker, outbox, reply, posts };
}

describe('Send as the person', () => {
  it('the person\'s own click sends as them (Bearer at api.atlassian.com); the look for a post before is the service account\'s; the comment id is kept', async () => {
    const s = await sending();
    const d = await s.reply('PLAT-1:reply:a');
    expect(s.outbox.sendAs(d, 'ann', { personal: true }).as).toEqual({ as: 'person', service: 'jira', account: 'Ann Smith' });
    const sent = await s.outbox.send(d.id, 'ann', undefined, { personal: true });
    expect(sent.sentAs).toMatchObject({ as: 'person', account: 'Ann Smith' });
    expect(s.posts()).toEqual([{ via: 'person', auth: 'Bearer' }]);
    const post = s.j.calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3/issue/PLAT-1/comment`);
    expect(post.auth).toBe('Bearer atl-access-1');
    // dop's own mark is on it as on every comment of dop
    expect(JSON.parse(post.body).properties).toEqual([{ key: 'devops-operator', value: { once: 'PLAT-1:reply:a' } }]);
    expect(s.j.calls.find((c) => c.method === 'GET')!.auth).toMatch(/^Basic /);
    expect(s.store.auditOf(['outbox.sent']).at(-1)!.data).toMatchObject({ as: 'person', account: 'Ann Smith', service: 'jira', ref: '101' });
    expect(s.si.list('ann')[0].lastUsed).toBeDefined();
  });

  it('never a person\'s token without their own click: auto, a token or another person go as dop; "send as dop" goes as dop', async () => {
    const s = await sending();
    const a = await s.reply('PLAT-1:reply:b');
    // not a person's own session (an API token, MCP, an agent): dop
    await s.outbox.send(a.id, 'ann', undefined, {});
    const b = await s.reply('PLAT-1:reply:c', 'bob');
    await s.outbox.send(b.id, 'bob', undefined, { personal: true });
    const c = await s.reply('PLAT-1:reply:d');
    await s.outbox.send(c.id, 'ann', undefined, { personal: true, as: 'dop' });
    expect(s.posts()).toEqual([{ via: 'bot', auth: 'Basic' }, { via: 'bot', auth: 'Basic' }, { via: 'bot', auth: 'Basic' }]);
    expect(s.store.auditOf(['outbox.sent']).map((r) => [(r.data as { as: string }).as, (r.data as { asWhy: string }).asWhy])).toEqual([['dop', 'not-personal'], ['dop', 'not-connected'], ['dop', 'chosen']]);
    expect(s.outbox.sendAs(c, 'auto').as).toEqual({ as: 'dop', why: 'auto' });
    // a place with no person's sign-in (a Gitea comment) is dop's
    expect(s.outbox.sendAs({ ...c, target: 'gitea' }, 'ann', { personal: true }).as).toMatchObject({ as: 'dop', why: 'no-signin-here' });
  });

  it('an expired or revoked token: one clear error with its service, the draft waits, nothing goes out as dop', async () => {
    const s = await sending({ personStatus: 401 });
    const d = await s.reply('PLAT-1:reply:e');
    const e = await s.outbox.send(d.id, 'ann', undefined, { personal: true }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OutboxError);
    expect((e as OutboxError).signin).toBe('jira');
    expect((e as Error).message).toMatch(/^Your Jira sign-in no longer works \(Jira answered 401\): reconnect it in My sign-ins, or send as dop instead$/);
    expect(s.posts()).toEqual([{ via: 'person', auth: 'Bearer' }]);
    expect(s.outbox.get(d.id)).toMatchObject({ status: 'draft', error: expect.stringMatching(/^Your Jira sign-in/) });
    expect(s.si.list('ann')[0].state).toBe('reconnect');
    // the next try says it at once, without calling Jira; "as me" refuses rather than going as dop
    await expect(s.outbox.send(d.id, 'ann', undefined, { personal: true })).rejects.toThrow(/needs to be connected again/);
    expect(s.posts()).toHaveLength(1);
    // the person chose: send as dop instead
    await s.outbox.send(d.id, 'ann', undefined, { personal: true, as: 'dop' });
    expect(s.posts().at(-1)).toEqual({ via: 'bot', auth: 'Basic' });
    const dd = await s.reply('PLAT-1:reply:f', 'bob');
    await expect(s.outbox.send(dd.id, 'bob', undefined, { personal: true, as: 'me' })).rejects.toThrow(/connect your Jira in My sign-ins/);
  });

  it('a comment the person sent with their own token is dop\'s own: the full read does not hear it back', async () => {
    const s = await sending();
    const d = await s.reply('PLAT-1:reply:g');
    await s.outbox.send(d.id, 'ann', undefined, { personal: true });
    s.store.audit({ task: 'PLAT-1', actor: 'jira:platform-jira', kind: 'ticket', data: { key: 'PLAT-1', title: 'disk' } });
    const heard: string[] = [];
    // the ticket as Jira gives it: the person's comment (no property read back, e.g. a copy without it) and maria's
    const t: Tracker = { ...s.tracker, full: async () => ({ key: 'PLAT-1', summary: 'disk', description: '', attachments: [], url: `${SITE}/browse/PLAT-1`, comments: [
      { id: '101', author: 'Ann Smith', text: 'We will prune it tonight.', markdown: 'We will prune it tonight.', at: 1, own: false },
      { id: '102', author: 'maria', text: 'thanks', markdown: 'thanks', at: 2, own: false },
    ] }) };
    const daemon = new Daemon({ operator: { heard: (c: { id: string }) => { heard.push(c.id); return true; } } as never, store: s.store, trackers: [t], outbox: s.outbox });
    await daemon.syncTicket('jira:platform-jira', 'PLAT-1');
    expect(heard).toEqual(['102']);
  });
});

describe('Slack as the person', () => {
  function slack() {
    const calls: { method: string; auth: string; args: Record<string, unknown> }[] = [];
    let seq = 0;
    const fetch: SlackFetch = async (url, init) => {
      const method = url.split('/').pop()!;
      const args = JSON.parse(init.body) as Record<string, unknown>;
      calls.push({ method, auth: init.headers.Authorization ?? '', args });
      const j = method === 'chat.postMessage' ? { ok: true, ts: `1800000000.${String(++seq).padStart(4, '0')}` } : method === 'conversations.replies' ? { ok: true, messages: [] } : { ok: true };
      return { status: 200, headers: { get: () => null }, json: async () => j };
    };
    return { calls, fetch };
  }

  it('the reply goes with the person\'s token into the task\'s thread (the bot looks first); its push-back is not heard as their input', async () => {
    const store = memState();
    store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'disk', state: 'Executing' });
    store.audit({ task: 'PLAT-1', actor: 'slack:U1', kind: 'slack.thread', data: { channel: 'C1', ts: '5.1', how: 'key', intake: 'ops' } });
    const sl = slack();
    const bot = new SlackWeb(async () => 'xoxb-bot', { fetch: sl.fetch });
    const me = new SlackWeb(async () => 'xoxp-ann', { fetch: sl.fetch });
    const threads = new SlackThreads(bot, undefined, store, undefined);
    // the thread is known from the book (bound before)
    (threads as unknown as { threads: Map<string, unknown> }).threads.set('PLAT-1', { channel: 'C1', ts: '5.1' });
    let expected: string | undefined;
    const r = await threads.replyAs({ key: 'PLAT-1', title: 'disk', state: 'Executing' }, 'PLAT-1:reply:x', 'On it, pruning tonight.', me, (c, t) => { expected = `${c} ${t}`; });
    expect(r).toMatchObject({ status: 'posted', ts: '1800000000.0001', channel: 'C1' });
    expect(expected).toBe('C1 5.1');
    expect(sl.calls.map((c) => `${c.method} ${c.auth}`)).toEqual(['conversations.replies Bearer xoxb-bot', 'chat.postMessage Bearer xoxp-ann']);
    expect(sl.calls[1]!.args).toMatchObject({ channel: 'C1', thread_ts: '5.1', text: 'On it, pruning tonight.', metadata: { event_type: 'devops_operator', event_payload: { task: 'PLAT-1', once: 'PLAT-1:reply:x' } } });

    // Slack pushes it back: by its metadata, or as the post dop is making right now (before its ts is known)
    let pending = 1;
    const intake = new SlackIntake({ web: bot, store, workspace: 'acme', spec: { type: 'slack', channels: 'auto' } as never, botUserId: 'UBOT', openTasks: () => [{ key: 'PLAT-1', title: 'disk' }],
      taskOfThread: (ts) => (ts === '5.1' ? 'PLAT-1' : undefined), ownPost: (m) => (m.user === 'U_ANN' && m.thread_ts === '5.1' && pending > 0 ? (pending--, true) : false) });
    (intake as unknown as { channels: Map<string, string> }).channels.set('C1', 'devops');
    expect(await intake.route({ channel: 'C1', user: 'U_ANN', ts: '1800000000.0001', thread_ts: '5.1', text: 'On it, pruning tonight.' })).toEqual({ kind: 'ignored', why: 'sent from dop' });
    expect(await intake.route({ channel: 'C1', user: 'U_ANN', ts: '1800000000.0002', thread_ts: '5.1', text: 'x', metadata: { event_type: 'devops_operator' } })).toEqual({ kind: 'ignored', why: 'sent from dop' });
    // what the person then types in Slack themselves is heard as before
    expect(await intake.route({ channel: 'C1', user: 'U_ANN', ts: '1800000000.0003', thread_ts: '5.1', text: 'and the runner too' })).toMatchObject({ kind: 'context', task: 'PLAT-1' });
    expect(store.auditOf(['slack.context']).map((x) => (x.data as { text: string }).text)).toEqual(['and the runner too']);
  });
});
