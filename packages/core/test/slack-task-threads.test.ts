/**
 * A task's Slack thread (SPEC §7.1), wired: the thread a task is named in becomes its thread (or its card in
 * Intake spec.taskThreads), replies there reach the task without the key, also after a restart (the binding is a
 * `slack.thread` audit row, no table of its own); the outbox posts to the thread only for tasks that have one; the
 * buttons and `stop` in the thread act as the clicker; the task page's Reply box makes a draft a person sends.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { memState as mem, stateIn as reopen } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, Daemon, DEFAULT_STYLE, Operator, Outbox, ScriptedModel, SlackService,
  type ApprovalPort, type ModelPort, type SlackFetch, type SlackLogin, type Tracker, type WsLike,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const memState = (): StateStore => mem() as unknown as StateStore;
const stateIn = (root: string): StateStore => reopen(root) as unknown as StateStore;

class Ws implements WsLike {
  sent: string[] = []; closed = false; on: Record<string, ((e: { data?: unknown }) => void)[]> = {};
  send(d: string) { this.sent.push(d); }
  close() { this.closed = true; }
  addEventListener(t: string, f: (e: { data?: unknown }) => void) { (this.on[t] ??= []).push(f); }
  emit(e: Record<string, unknown>) { for (const f of this.on.message!) f({ data: JSON.stringify({ envelope_id: `e${this.sent.length}`, ...e }) }); }
  say(event: Record<string, unknown>) { this.emit({ type: 'events_api', payload: { event: { type: 'message', channel: 'C1', user: 'U1', ...event } } }); }
}

/** Slack's Web API as far as these tests go: every call kept, posts get a ts. */
function fakeSlack() {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  let seq = 0;
  const fetch: SlackFetch = async (url, init) => {
    const method = url.split('/').pop()!;
    const args = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ method, args });
    const j: Record<string, unknown> | undefined = method === 'chat.postMessage' ? { ts: `1800000000.${String(++seq).padStart(4, '0')}` } : {
      'auth.test': { user_id: 'UBOT' }, 'apps.connections.open': { url: 'wss://x' },
      'users.conversations': { channels: [{ id: 'C1', name: 'devops' }, { id: 'C9', name: 'ops-tasks' }] },
      'usergroups.list': { usergroups: [{ id: 'S1', handle: 'platform-lead', users: ['U_LEAD'] }] },
      'conversations.replies': { messages: [] }, 'conversations.history': { messages: [] }, 'chat.getPermalink': { permalink: 'https://s/p' },
      'chat.postEphemeral': {},
    }[method];
    return { status: 200, headers: { get: () => null }, json: async () => (j ? { ok: true, ...j } : { ok: false, error: 'unknown_method' }) };
  };
  return { calls, fetch, posts: () => calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.args) };
}

const noModel = { complete: async () => { throw new Error('no model in this test'); } } as unknown as ModelPort;
const flush = () => new Promise((r) => setTimeout(r, 20));

function service(store: StateStore, o: { spec?: Partial<SlackLogin['spec']>; ops?: ApprovalPort; writes?: () => boolean } = {}) {
  const sl = fakeSlack();
  const sockets: Ws[] = [];
  const login: SlackLogin = { name: 'ops', version: '1', enabled: () => true, spec: { type: 'slack', channels: 'auto', coordinator: 'c', sort: 'mentions', ...o.spec }, tokens: async () => ({ botToken: 'xoxb-1', appToken: 'xapp-1' }) };
  const svc = new SlackService({
    store, workspace: 'acme', logins: () => [login], model: noModel, modelId: () => 'h', writes: o.writes ?? (() => true), fetch: sl.fetch, ws: () => { const w = new Ws(); sockets.push(w); return w; },
    openTasks: () => store.listTasks({ workspace: 'acme' }).map((t) => ({ key: t.key, title: t.title })), ...(o.ops ? { ops: o.ops } : {}),
  });
  return { svc, sl, sockets };
}

function tasks(store: StateStore) {
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'The build host disk is full', state: 'Executing' });
  store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'Rotate the deploy key', state: 'Executing' });
  store.audit({ task: 'PLAT-1', actor: 'jira:platform-jira', kind: 'ticket', data: { key: 'PLAT-1', title: 'The build host disk is full', body: 'CI fails.' } });
}

const context = (store: StateStore, task: string) => store.auditOf(['slack.context'], { task }).map((r) => (r.data as { text: string }).text);

describe('a task\'s Slack thread', () => {
  it('the thread a task is named in is its thread: a reply without the key reaches it, also after a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-mem-'));
    let store = stateIn(root);
    tasks(store);
    const a = service(store);
    await a.svc.tick();
    a.sockets[0]!.say({ ts: '5.1', text: 'PLAT-1 failed again tonight' });
    await flush();
    a.sockets[0]!.say({ ts: '5.2', thread_ts: '5.1', user: 'U2', text: 'it is the docker cache again' });
    await flush();
    expect(context(store, 'PLAT-1')).toEqual(['PLAT-1 failed again tonight', 'it is the docker cache again']);
    expect(store.auditOf(['slack.thread'])).toMatchObject([{ task: 'PLAT-1', actor: 'slack:U1', data: { channel: 'C1', ts: '5.1', how: 'key', intake: 'ops' } }]);
    // a reply in another thread without a key reaches nothing
    a.sockets[0]!.say({ ts: '6.2', thread_ts: '6.1', text: 'unrelated' });
    await flush();
    expect(context(store, 'PLAT-2')).toEqual([]);
    // the outbox may post there now; PLAT-2 has no thread
    const port = a.svc.threads()!.threads;
    expect([port.covers('PLAT-1'), port.covers('PLAT-2')]).toEqual([true, false]);
    expect(port.blocked('PLAT-2')).toMatch(/no Slack thread/);
    expect(await port.reply({ key: 'PLAT-1', title: 't', state: 'Executing' }, 'PLAT-1:report:1', 'Done: the cache is pruned.')).toBe('posted');
    expect(a.sl.posts()).toEqual([expect.objectContaining({ channel: 'C1', thread_ts: '5.1', text: 'Done: the cache is pruned.' })]);
    await a.svc.close();
    store.close();

    // restart: a new process, the same profile
    store = stateIn(root);
    const b = service(store);
    await b.svc.tick();
    b.sockets[0]!.say({ ts: '5.3', thread_ts: '5.1', user: 'U3', text: 'and the runner too' });
    await flush();
    expect(context(store, 'PLAT-1').at(-1)).toBe('and the runner too');
    expect(b.svc.threads()!.threads.covers('PLAT-1')).toBe(true);
    // the first thread stays the task's: naming it elsewhere adds context, binds nothing
    b.sockets[0]!.say({ ts: '7.1', text: 'see PLAT-1' });
    await flush();
    expect(store.auditOf(['slack.thread'])).toHaveLength(1);
    await b.svc.close();
  });

  it('with taskThreads every task gets its card in that channel; dry-run posts nothing', async () => {
    const store = memState();
    tasks(store);
    let writes = true;
    const a = service(store, { spec: { taskThreads: '#ops-tasks' }, writes: () => writes });
    await a.svc.tick();
    const port = a.svc.threads()!.threads;
    expect(port.covers('PLAT-2')).toBe(true);
    await port.reply({ key: 'PLAT-2', title: 'Rotate the deploy key', state: 'Executing' }, 'PLAT-2:q:1', 'Which key?');
    const [card, reply] = a.sl.posts();
    expect(card).toMatchObject({ channel: 'C9', text: 'PLAT-2: Rotate the deploy key (Executing)' });
    expect(reply).toMatchObject({ channel: 'C9', thread_ts: '1800000000.0001', text: 'Which key?' });
    expect(store.auditOf(['slack.thread'])).toMatchObject([{ task: 'PLAT-2', data: { channel: 'C9', ts: '1800000000.0001', how: 'card' } }]);
    writes = false;
    expect(port.blocked('PLAT-2')).toMatch(/dry-run/);
    await expect(port.reply({ key: 'PLAT-2', title: 't', state: 'x' }, 'PLAT-2:q:2', 'again')).rejects.toThrow('dry-run');
    expect(a.sl.posts()).toHaveLength(2);
    await a.svc.close();
  });

  it('the buttons and `stop` in the thread act as the clicker, who alone is told', async () => {
    const store = memState();
    tasks(store);
    const did: string[] = [];
    const ops: ApprovalPort = {
      approve: (key, step, by, decision, _c, roles) => { if (!roles?.includes('platform-lead')) throw new Error(`${by} may not approve ${step}`); did.push(`${decision} ${key}/${step} by ${by}`); },
      stop: async (key, by, reason) => { did.push(`stop ${key} by ${by}: ${reason}`); },
    };
    const a = service(store, { ops });
    await a.svc.tick();
    const value = JSON.stringify({ task: 'PLAT-1', step: 'prune', v: 1 });
    const click = (user: string, action: string) => a.sockets[0]!.emit({ type: 'interactive', payload: { type: 'block_actions', user: { id: user }, channel: { id: 'C1' }, actions: [{ action_id: action, value }] } });
    click('U_LEAD', 'dop.approve');
    await flush();
    click('U_OTHER', 'dop.approve');
    await flush();
    expect(did).toEqual(['approved PLAT-1/prune by slack:U_LEAD']);
    const told = a.sl.calls.filter((c) => c.method === 'chat.postEphemeral').map((c) => [c.args.user, c.args.text]);
    expect(told).toEqual([['U_LEAD', 'PLAT-1/prune approved'], ['U_OTHER', 'Not done: slack:U_OTHER may not approve prune']]);
    // `stop` in the task's thread
    a.sockets[0]!.say({ ts: '8.1', text: 'PLAT-1 is ours' });
    await flush();
    a.sockets[0]!.say({ ts: '8.2', thread_ts: '8.1', user: 'U_LEAD', text: 'stop' });
    await flush();
    expect(did.at(-1)).toBe('stop PLAT-1 by slack:U_LEAD: stop typed in its Slack thread');
    await a.svc.close();
  });

  it('the loop drafts for the thread only of tasks that have one; Send posts it there', async () => {
    const store = memState();
    tasks(store);
    const a = service(store);
    await a.svc.tick();
    a.sockets[0]!.say({ ts: '5.1', text: 'is PLAT-1 done yet?' });
    await flush();
    const outbox = new Outbox({ store, workspace: 'acme', policy: () => ({ auto: [], notifyApprovals: false, style: DEFAULT_STYLE }) });
    for (const task of ['PLAT-1', 'PLAT-2']) store.audit({ task, actor: 'reporter', kind: 'report', data: { outcome: 'done', summary: 'Pruned.', links: [] } });
    const d = new Daemon({ operator: {} as never, store, outbox, slack: () => a.svc.threads() });
    expect((await d.flush()).errors).toEqual([]);
    const drafts = outbox.list({ status: 'draft' }).filter((x) => x.where.via === 'slack-thread');
    expect(drafts.map((x) => x.task)).toEqual(['PLAT-1']);
    await outbox.send(drafts[0]!.id, 'ann');
    expect(a.sl.posts().at(-1)).toMatchObject({ channel: 'C1', thread_ts: '5.1' });
    await a.svc.close();
    // no Slack connected: the draft says why it cannot go
    const e = new Daemon({ operator: {} as never, store, outbox: new Outbox({ store, workspace: 'acme' }), slack: () => undefined });
    expect(e.outbox.blockedWhy(drafts[0]!)).toBe('Slack is not connected');
  });
});

describe('the Reply box of a task', () => {
  it('a person\'s text becomes a draft to the ticket or the Slack thread, sent by a person; refused for tokens', async () => {
    const store = memState();
    tasks(store);
    const posted: { key: string; once: string; text: string }[] = [];
    const t: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async (key, once, text) => { posted.push({ key, once, text }); return 'posted'; }, transition: async () => 'moved' };
    const sl = service(store);
    await sl.svc.tick();
    sl.sockets[0]!.say({ ts: '5.1', text: 'PLAT-1 again' });
    await flush();
    const cat = loadCatalogue(EXAMPLES);
    const model = new ScriptedModel({});
    const outbox = new Outbox({ store, workspace: 'acme', policy: () => ({ auto: ['summary', 'status-note'], notifyApprovals: 'auto', style: DEFAULT_STYLE }) });
    new Daemon({ operator: {} as never, store, outbox, trackers: [t], slack: () => sl.svc.threads() });
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
    const dir = mkdtempSync(join(tmpdir(), 'dop-reply-'));
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann');
    const person = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, noAuth: { name: 'ann', roles: [] }, trackers: () => [t], trackersWrite: () => true, outbox, slackThreads: () => sl.svc.threads()?.threads });
    const viaToken = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, trackers: () => [t], trackersWrite: () => true, outbox, slackThreads: () => sl.svc.threads()?.threads });
    const p1 = (await person.listen(0)).port, p2 = (await viaToken.listen(0)).port;
    const call = async (port: number, method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'X-DOP': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: (await r.json()) as Record<string, any> };
    };
    try {
      const view = (await call(p1, 'GET', '/api/tasks/PLAT-1')).json;
      expect(view.reply).toEqual([
        { id: 'ticket', label: 'Jira comment on PLAT-1', target: 'jira', blocked: null },
        { id: 'slack', label: 'the Slack thread of PLAT-1', target: 'slack', blocked: null },
      ]);
      // PLAT-2: no ticket of a tracker, no thread
      expect((await call(p1, 'GET', '/api/tasks/PLAT-2')).json.reply).toEqual([]);
      expect((await call(p1, 'POST', '/api/tasks/PLAT-2/reply', { target: 'slack', text: 'hi' })).status).toBe(400);
      // a token is refused, to write and to send
      expect((await call(p2, 'POST', '/api/tasks/PLAT-1/reply', { target: 'ticket', text: 'From a token' })).status).toBe(403);
      // the person writes: a draft, never sent by itself (even with every kind on auto)
      const j = (await call(p1, 'POST', '/api/tasks/PLAT-1/reply', { target: 'ticket', text: 'We prune the cache tonight at 22:00.' })).json;
      expect(j).toMatchObject({ kind: 'reply', status: 'draft', author: 'ann', target: 'jira', where: { via: 'comment', label: 'PLAT-1' }, text: 'We prune the cache tonight at 22:00.', source: 'person' });
      // a double click is the same draft
      expect((await call(p1, 'POST', '/api/tasks/PLAT-1/reply', { target: 'ticket', text: 'We prune the cache tonight at 22:00.' })).json.id).toBe(j.id);
      expect(posted).toEqual([]);
      expect((await call(p2, 'POST', `/api/outbox/${j.id}/send`, {})).status).toBe(403);
      expect((await call(p1, 'POST', `/api/outbox/${j.id}/send`, {})).json).toMatchObject({ status: 'sent', sentBy: 'ann' });
      expect(posted).toEqual([{ key: 'PLAT-1', once: j.once, text: 'We prune the cache tonight at 22:00.' }]);
      expect(store.auditOf(['outbox.sent'], { task: 'PLAT-1' }).at(-1)).toMatchObject({ actor: 'ann', data: { kind: 'reply', sentText: 'We prune the cache tonight at 22:00.' } });
      // to the Slack thread, in a Done task too
      store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'The build host disk is full', state: 'Done' });
      const s = (await call(p1, 'POST', '/api/tasks/PLAT-1/reply', { target: 'slack', text: 'Closed, thanks all.' })).json;
      expect(s).toMatchObject({ target: 'slack', where: { via: 'slack-thread' }, status: 'draft' });
      expect((await call(p1, 'POST', `/api/outbox/${s.id}/send`, {})).json.status).toBe('sent');
      expect(sl.sl.posts().at(-1)).toMatchObject({ channel: 'C1', thread_ts: '5.1', text: 'Closed, thanks all.' });
      // both show under Messages sent of the task
      expect((await call(p1, 'GET', '/api/tasks/PLAT-1')).json.outbox.filter((x: { kind: string; status: string }) => x.kind === 'reply' && x.status === 'sent')).toHaveLength(2);
    } finally { await person.close(); await viaToken.close(); await sl.svc.close(); }
  });
});
