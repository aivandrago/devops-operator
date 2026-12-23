/**
 * Contract with the Slack Web API and Socket Mode, as documented at docs.slack.dev: every request is checked for its
 * exact URL, method, headers and JSON body, and the answers have the shape Slack sends (recorded from the docs'
 * examples). The service itself is only reached by the scripts in docs/integration-tests.md.
 */
import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import {
  SlackError, SlackIntake, SlackReplier, SlackService, SlackThreads, SlackWeb, SocketMode,
  type ModelPort, type SlackFetch, type WsLike,
} from '../src/index.js';

const BOT = 'xoxb\x2d1111-2222-contractbottoken';
const APP = 'xapp\x2d1-A0001-3333-contractapptoken';
const API = 'https://slack.com/api';

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }
type Answer = { status?: number; headers?: Record<string, string>; json: unknown };

/** Slack as a list of answers per method; every request is recorded as it was sent. */
function slack(answers: Record<string, Answer[] | ((body: Record<string, unknown>) => Answer)>) {
  const calls: Call[] = [];
  const f: SlackFetch = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const m = url.slice(API.length + 1);
    const a = answers[m];
    const ans = typeof a === 'function' ? a(body) : a?.shift() ?? { json: { ok: false, error: 'unknown_method' } };
    const h = ans.headers ?? {};
    return { status: ans.status ?? 200, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, json: async () => ans.json };
  };
  return { f, calls };
}
const headers = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' });

describe('Slack Web API: the request', () => {
  it('POST https://slack.com/api/<method>, the token as a bearer header only, the arguments as a JSON object', async () => {
    const s = slack({ 'auth.test': [{ json: { ok: true, url: 'https://example.slack.com/', team: 'Example', user: 'dop-bot', team_id: 'T0001', user_id: 'U0BOT', bot_id: 'B0001', is_enterprise_install: false } }] });
    const web = new SlackWeb(async () => BOT, { fetch: s.f });
    expect(await web.call('auth.test')).toMatchObject({ user_id: 'U0BOT' });
    expect(s.calls).toEqual([{ url: `${API}/auth.test`, method: 'POST', headers: headers(BOT), body: {} }]);
    expect(JSON.stringify(s.calls[0]!.body)).not.toContain('xoxb'); // Slack refuses a token in the JSON body
  });
});

describe('Slack Web API: errors', () => {
  it('ok:false with HTTP 200 is an error with Slack\'s code, not retried, and never carries the token', async () => {
    for (const code of ['invalid_auth', 'not_authed', 'token_revoked', 'missing_scope', 'not_in_channel', 'channel_not_found']) {
      const s = slack({ 'chat.postMessage': [{ json: { ok: false, error: code, ...(code === 'missing_scope' ? { needed: 'chat:write', provided: 'channels:read' } : {}) } }] });
      const e = await new SlackWeb(async () => BOT, { fetch: s.f, sleep: async () => {} }).call('chat.postMessage', { channel: 'C1', text: 'x' }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SlackError);
      expect((e as SlackError).code).toBe(code);
      expect((e as SlackError).message).toBe(`Slack chat.postMessage: ${code}`);
      expect((e as SlackError).message).not.toContain(BOT);
      expect(s.calls).toHaveLength(1);
    }
  });

  it('429: waits Retry-After seconds (at most 120), else 1, 2, 4 s; after the fifth 429 the error is "ratelimited"', async () => {
    const limited = (ra?: string): Answer => ({ status: 429, ...(ra ? { headers: { 'retry-after': ra } } : {}), json: { ok: false, error: 'ratelimited' } });
    let s = slack({ 'conversations.history': [limited('30'), limited('600'), { json: { ok: true, messages: [], has_more: false } }] });
    let slept: number[] = [];
    await new SlackWeb(async () => BOT, { fetch: s.f, sleep: async (ms) => { slept.push(ms); } }).call('conversations.history', { channel: 'C1' });
    expect(slept).toEqual([30_000, 120_000]);
    expect(s.calls).toHaveLength(3);
    expect(new Set(s.calls.map((c) => JSON.stringify(c.body)))).toEqual(new Set([JSON.stringify({ channel: 'C1' })])); // the same request again

    s = slack({ 'conversations.history': [limited(), limited(), limited(), limited(), limited()] });
    slept = [];
    const e = await new SlackWeb(async () => BOT, { fetch: s.f, sleep: async (ms) => { slept.push(ms); } }).call('conversations.history', { channel: 'C1' }).catch((x: unknown) => x);
    expect(slept).toEqual([1000, 2000, 4000, 8000]);
    expect(s.calls).toHaveLength(5);
    expect((e as SlackError).code).toBe('ratelimited');
  });
});

describe('task threads: conversations.history / replies and chat.postMessage', () => {
  it('looks for the card on every page (cursor), then posts it with metadata; a reply looks in the thread first', async () => {
    const s = slack({
      'conversations.history': [
        { json: { ok: true, messages: [{ type: 'message', user: 'U1', text: 'hello', ts: '1700000001.000200' }], has_more: true, pin_count: 0, response_metadata: { next_cursor: 'bmV4dF90czoxNzAw' } } },
        { json: { ok: true, messages: [{ type: 'message', user: 'U2', text: 'older', ts: '1700000000.000100' }], has_more: false, pin_count: 0, response_metadata: { next_cursor: '' } } },
      ],
      'chat.postMessage': (b) => ({ json: { ok: true, channel: 'C_OPS', ts: b.thread_ts ? '1700000003.000400' : '1700000002.000300', message: { type: 'message', bot_id: 'B0001', text: b.text, ts: '1700000002.000300' } } }),
      'conversations.replies': [{ json: { ok: true, messages: [{ type: 'message', bot_id: 'B0001', text: 'PLAT-1: t (Planned)', ts: '1700000002.000300', thread_ts: '1700000002.000300', reply_count: 0 }], has_more: false } }],
    });
    const t = new SlackThreads(new SlackWeb(async () => BOT, { fetch: s.f }), 'C_OPS', new SqliteStateStore(':memory:'));
    const card = { key: 'PLAT-1', title: 't', state: 'Planned' };
    expect(await t.reply(card, 'PLAT-1:plan:v1', 'Plan v1')).toBe('posted');

    expect(s.calls.map((c) => c.url.slice(API.length + 1))).toEqual(['conversations.history', 'conversations.history', 'chat.postMessage', 'conversations.replies', 'chat.postMessage']);
    for (const c of s.calls) expect(c.headers).toEqual(headers(BOT));
    expect(s.calls[0]!.body).toEqual({ channel: 'C_OPS', include_all_metadata: true, limit: 200 });
    expect(s.calls[1]!.body).toEqual({ channel: 'C_OPS', include_all_metadata: true, limit: 200, cursor: 'bmV4dF90czoxNzAw' });
    expect(s.calls[2]!.body).toEqual({
      channel: 'C_OPS', text: 'PLAT-1: t (Planned)', blocks: expect.any(Array), unfurl_links: false,
      metadata: { event_type: 'devops_operator', event_payload: { task: 'PLAT-1', once: 'PLAT-1:card' } },
    });
    expect(s.calls[3]!.body).toEqual({ channel: 'C_OPS', ts: '1700000002.000300', include_all_metadata: true, limit: 200 });
    expect(s.calls[4]!.body).toEqual({
      channel: 'C_OPS', text: 'Plan v1', thread_ts: '1700000002.000300', unfurl_links: false,
      metadata: { event_type: 'devops_operator', event_payload: { task: 'PLAT-1', once: 'PLAT-1:plan:v1' } },
    });
    // Block Kit: only types Slack knows, text objects with a type
    for (const b of (s.calls[2]!.body as { blocks: unknown }).blocks as { type: string; text?: { type: string }; elements?: { type: string }[] }[]) {
      expect(['section', 'context']).toContain(b.type);
      if (b.text) expect(b.text.type).toBe('mrkdwn');
      for (const el of b.elements ?? []) expect(el.type).toBe('mrkdwn');
    }
  });

  it('finds the card again by the metadata Slack returns with include_all_metadata', async () => {
    const s = slack({
      'conversations.history': [{ json: { ok: true, has_more: false, messages: [{ type: 'message', subtype: 'bot_message', bot_id: 'B0001', text: 'PLAT-2: t (Planned)', ts: '1700000005.000100', metadata: { event_type: 'devops_operator', event_payload: { task: 'PLAT-2', once: 'PLAT-2:card' } } }] } }],
    });
    const t = new SlackThreads(new SlackWeb(async () => BOT, { fetch: s.f }), 'C_OPS', new SqliteStateStore(':memory:'));
    expect(await t.thread({ key: 'PLAT-2', title: 't', state: 'Planned' })).toBe('1700000005.000100');
    expect(s.calls).toHaveLength(1); // nothing posted
  });
});

describe('intake: users.conversations, usergroups.list, chat.getPermalink', () => {
  it('pages the bot\'s channels with the cursor and sends the documented arguments', async () => {
    const s = slack({
      'users.conversations': [
        { json: { ok: true, channels: [{ id: 'C_OPS', name: 'ops', is_channel: true, is_private: false, is_archived: false }], response_metadata: { next_cursor: 'dGVhbTpDMDYxRkE1UEI=' } } },
        { json: { ok: true, channels: [{ id: 'G_SEC', name: 'sec', is_channel: true, is_private: true, is_archived: false }], response_metadata: { next_cursor: '' } } },
      ],
      'usergroups.list': [{ json: { ok: true, usergroups: [{ id: 'S0SRE', team_id: 'T0001', is_usergroup: true, name: 'SRE', handle: 'sre', date_delete: 0, user_count: 2 }] } }],
      'chat.getPermalink': [{ json: { ok: true, channel: 'C_OPS', permalink: 'https://example.slack.com/archives/C_OPS/p1700000010000100' } }],
    });
    const store = new SqliteStateStore(':memory:');
    const intake = new SlackIntake({
      web: new SlackWeb(async () => BOT, { fetch: s.f }), store, workspace: 'acme', botUserId: 'U0BOT', openTasks: () => [],
      spec: { type: 'slack', mode: 'socket', channels: 'auto', mentions: ['@sre', '@devops'], coordinator: 'coordinator' },
    });
    expect(await intake.refresh()).toEqual({ channels: [{ id: 'C_OPS', name: 'ops' }, { id: 'G_SEC', name: 'sec' }], groups: ['sre'], missingGroups: ['devops'] });
    const r = await intake.route({ channel: 'C_OPS', user: 'U_USER', ts: '1700000010.000100', text: '<!subteam^S0SRE|@sre> is the VPN down?' });
    expect(r).toMatchObject({ kind: 'ask', why: 'group', ask: { link: 'https://example.slack.com/archives/C_OPS/p1700000010000100' } });
    expect(s.calls.map((c) => [c.url.slice(API.length + 1), c.body])).toEqual([
      ['users.conversations', { types: 'public_channel,private_channel', exclude_archived: true, limit: 200 }],
      ['users.conversations', { types: 'public_channel,private_channel', exclude_archived: true, limit: 200, cursor: 'dGVhbTpDMDYxRkE1UEI=' }],
      ['usergroups.list', { include_disabled: false }],
      ['chat.getPermalink', { channel: 'C_OPS', message_ts: '1700000010.000100' }],
    ]);
  });

  it('a refused permalink (missing scope) still makes the ask, without a link', async () => {
    const s = slack({
      'users.conversations': [{ json: { ok: true, channels: [{ id: 'C_OPS', name: 'ops' }], response_metadata: { next_cursor: '' } } }],
      'chat.getPermalink': [{ json: { ok: false, error: 'missing_scope', needed: 'channels:history' } }],
    });
    const intake = new SlackIntake({
      web: new SlackWeb(async () => BOT, { fetch: s.f }), store: new SqliteStateStore(':memory:'), workspace: 'acme', botUserId: 'U0BOT', openTasks: () => [],
      spec: { type: 'slack', mode: 'socket', channels: 'auto', coordinator: 'coordinator' },
    });
    await intake.refresh();
    const r = await intake.route({ channel: 'C_OPS', user: 'U_USER', ts: '1700000011.000100', text: 'hi <@U0BOT>' });
    expect(r).toMatchObject({ kind: 'ask', why: 'bot-mention' });
    expect((r as { ask: { link?: string } }).ask.link).toBeUndefined();
  });
});

describe('replies: chat.postMessage in the thread, chat.update, chat.delete', () => {
  it('sends, corrects and deletes with the documented arguments', async () => {
    const s = slack({
      'chat.postMessage': [{ json: { ok: true, channel: 'C_HELP', ts: '1700000021.000100', message: { text: 'x' } } }],
      'chat.update': [{ json: { ok: true, channel: 'C_HELP', ts: '1700000022.000100', text: 'fixed' } }],
      'chat.delete': [{ json: { ok: true, channel: 'C_HELP', ts: '1700000022.000100' } }],
    });
    const store = new SqliteStateStore(':memory:');
    const r = new SlackReplier({ web: new SlackWeb(async () => BOT, { fetch: s.f }), store, workspace: 'acme', model: {} as ModelPort, modelId: 'm', botUserId: 'U0BOT', spec: { type: 'slack', coordinator: 'coordinator' } });
    const a = store.addAsk({ workspace: 'acme', channel: 'C_HELP', thread: '1700000020.000100', ts: '1700000020.000100', user: 'U_USER', groups: [], text: 'q' }).ask;
    await r.send(a.id, 'tester', 'the answer');
    const b = store.addAsk({ workspace: 'acme', channel: 'C_HELP', thread: '1700000030.000100', ts: '1700000030.000100', user: 'U_USER', groups: [], text: 'q2' }).ask;
    store.setAskReply(b.id, { ts: '1700000022.000100', text: 'auto', by: 'bot', auto: true, at: 1 });
    await r.review(b.id, 'tester', 'corrected', 'fixed');
    await r.review(b.id, 'tester', 'deleted');
    expect(s.calls.map((c) => [c.url.slice(API.length + 1), c.body])).toEqual([
      ['chat.postMessage', { channel: 'C_HELP', thread_ts: '1700000020.000100', text: 'the answer', unfurl_links: false }],
      ['chat.update', { channel: 'C_HELP', ts: '1700000022.000100', text: 'fixed' }],
      ['chat.delete', { channel: 'C_HELP', ts: '1700000022.000100' }],
    ]);
  });
});

class Ws implements WsLike {
  static all: Ws[] = [];
  sent: string[] = [];
  private ls: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
  constructor(readonly url: string) { Ws.all.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.emit('close'); }
  addEventListener(t: string, fn: (ev: { data?: unknown }) => void) { (this.ls[t] ??= []).push(fn); }
  emit(t: string, data?: unknown) { for (const fn of this.ls[t] ?? []) fn({ data }); }
}

describe('Socket Mode', () => {
  it('apps.connections.open with the app-level token; the URL Slack gives is opened; each envelope is acked by its id only', async () => {
    Ws.all = [];
    const url = 'wss://wss-primary.slack.com/link/?ticket=00000000-0000-0000-0000-000000000000&app_id=A0001';
    const s = slack({ 'apps.connections.open': [{ json: { ok: true, url } }] });
    const sm = new SocketMode(new SlackWeb(async () => APP, { fetch: s.f }), async () => {}, { ws: (u) => new Ws(u), sleep: async () => {} });
    await sm.start();
    expect(s.calls).toEqual([{ url: `${API}/apps.connections.open`, method: 'POST', headers: headers(APP), body: {} }]);
    expect(Ws.all[0]!.url).toBe(url);
    // the envelope as Slack documents it for events_api
    Ws.all[0]!.emit('message', JSON.stringify({
      envelope_id: '57d6a792-4d35-4d0b-b6aa-3361493e1caf', type: 'events_api', accepts_response_payload: false, retry_attempt: 0, retry_reason: '',
      payload: { token: 'verification', team_id: 'T0001', api_app_id: 'A0001', type: 'event_callback', event_id: 'Ev0001', event_time: 1700000000, event: { type: 'message', channel: 'C_OPS', user: 'U_USER', text: 'hi', ts: '1700000000.000100', channel_type: 'channel' } },
    }));
    await new Promise((r) => setTimeout(r, 0));
    expect(Ws.all[0]!.sent).toEqual(['{"envelope_id":"57d6a792-4d35-4d0b-b6aa-3361493e1caf"}']);
    sm.stop();
  });

  it('an app token without connections:write is an error with Slack\'s code', async () => {
    const s = slack({ 'apps.connections.open': [{ json: { ok: false, error: 'not_allowed_token_type' } }] });
    const sm = new SocketMode(new SlackWeb(async () => BOT, { fetch: s.f }), async () => {}, { ws: (u) => new Ws(u) });
    await expect(sm.start()).rejects.toMatchObject({ code: 'not_allowed_token_type' });
  });
});

describe('SlackService: which token goes where', () => {
  it('auth.test, users.conversations and usergroups.list with the bot token; apps.connections.open with the app token', async () => {
    Ws.all = [];
    const s = slack({
      'auth.test': [{ json: { ok: true, url: 'https://example.slack.com/', team: 'Example', user: 'dop-bot', team_id: 'T0001', user_id: 'U0BOT', bot_id: 'B0001' } }],
      'users.conversations': [{ json: { ok: true, channels: [{ id: 'C_OPS', name: 'ops' }], response_metadata: { next_cursor: '' } } }],
      'usergroups.list': [{ json: { ok: true, usergroups: [{ id: 'S0SRE', handle: 'sre' }] } }],
      'apps.connections.open': [{ json: { ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=t' } }],
    });
    const store = new SqliteStateStore(':memory:');
    const logs: string[] = [];
    const svc = new SlackService({
      store, workspace: 'acme', model: {} as ModelPort, modelId: () => 'm', openTasks: () => [], writes: () => false, fetch: s.f, ws: (u) => new Ws(u), log: (l) => logs.push(l),
      logins: () => [{ name: 'devops-slack', version: '1', enabled: () => true, spec: { type: 'slack', mode: 'socket', channels: 'auto', mentions: ['@sre'], coordinator: 'coordinator' }, tokens: async () => ({ botToken: BOT, appToken: APP }) }],
    });
    await svc.tick();
    expect(s.calls.map((c) => [c.url.slice(API.length + 1), c.headers.Authorization])).toEqual([
      ['auth.test', `Bearer ${BOT}`],
      ['users.conversations', `Bearer ${BOT}`],
      ['usergroups.list', `Bearer ${BOT}`],
      ['apps.connections.open', `Bearer ${APP}`],
    ]);
    expect(logs).toEqual(['slack devops-slack: reads 1 channel(s)']);
    expect(Ws.all).toHaveLength(1);
    await svc.close();
  });

  it('a refused bot token is reported by Slack\'s code and the connection is not opened', async () => {
    const s = slack({ 'auth.test': [{ json: { ok: false, error: 'invalid_auth' } }] });
    const logs: string[] = [];
    const svc = new SlackService({
      store: new SqliteStateStore(':memory:'), workspace: 'acme', model: {} as ModelPort, modelId: () => 'm', openTasks: () => [], writes: () => false, fetch: s.f, ws: (u) => new Ws(u), log: (l) => logs.push(l),
      logins: () => [{ name: 'devops-slack', version: '1', enabled: () => true, spec: { type: 'slack', coordinator: 'coordinator' }, tokens: async () => ({ botToken: BOT, appToken: APP }) }],
    });
    await svc.tick();
    expect(logs).toEqual(['slack devops-slack: Slack auth.test: invalid_auth']);
    expect(s.calls).toHaveLength(1);
    await svc.close();
  });
});
