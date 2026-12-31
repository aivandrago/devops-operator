/**
 * Archived conversations (SPEC §5.10.8, owner 2026-12-31): the list leaves out a conversation archived by hand, and a
 * finished task's once nothing is unread, waiting or running and it was quiet for spec.chat.keepDoneDays (default 3);
 * decided on every read. Archive and Unarchive are a person's own; GET /api/chat?archived=1 gives the ones left out.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, ApiUsers, ChatService, KEEP_DONE_DAYS, Operator, ScriptedModel, chatTextsByTask, stepAt, totp, type SshCard } from '../src/index.js';

const DAY = 86_400_000;
const T0 = Date.now();

function world(days?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chat-archive-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  if (days !== undefined) {
    const f = join(dir, 'workspaces.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('  policy: default\n', `  policy: default\n  chat: { keepDoneDays: ${days} }\n`));
  }
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  let clock = T0;
  const store = memState({ now: () => clock });
  const model = new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'It is done.' }) });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, now: () => clock });
  /** A conversation with a question and its answer, read. */
  const mk = (id: string, context: string, by = 'anna') => {
    store.addChatMessage({ workspace: 'acme', chat: id, by, role: 'person', text: `about ${context}` });
    store.setChatContext('acme', id, by, context);
    const a = store.addChatMessage({ workspace: 'acme', chat: id, by, role: 'agent', text: 'an answer' });
    store.markChatSeen('acme', id, a.id);
    return id;
  };
  const task = (key: string, state: string, more: Record<string, unknown> = {}) => store.upsertTask({ key, workspace: 'acme', title: key, state: state as 'Done', ...more });
  const shown = (by = 'anna') => chat.list(by).chats.map((c) => c.id).sort();
  const hidden = (by = 'anna') => chat.list(by, undefined, { archived: true }).chats.map((c) => [c.id, c.archived]).sort();
  return { dir, cat, store, chat, mk, task, shown, hidden, model, at: (t: number) => { clock = t; }, now: () => clock };
}

describe('the list leaves out finished task conversations (the automatic rule)', () => {
  it('a finished or gone task, nothing unread, waiting or running, quiet for 3 days: out; open tasks and questions stay', () => {
    const w = world();
    expect(w.chat.keepDoneDays()).toBe(KEEP_DONE_DAYS);
    w.task('OPS-1', 'Done'); w.task('OPS-2', 'Failed'); w.task('OPS-3', 'Failed', { stopped: true }); w.task('OPS-4', 'Executing'); w.task('OPS-5', 'Blocked');
    for (const [id, ctx] of [['done', 'task:OPS-1'], ['failed', 'task:OPS-2'], ['stopped', 'task:OPS-3'], ['open', 'task:OPS-4'], ['blocked', 'task:OPS-5'], ['gone', 'task:OPS-404'], ['q', 'question']] as const) w.mk(id, ctx);
    const all = ['blocked', 'done', 'failed', 'gone', 'open', 'q', 'stopped'];
    w.at(T0 + 3 * DAY - 1);
    expect(w.shown()).toEqual(all);
    expect(w.chat.list('anna').older).toEqual({});
    w.at(T0 + 3 * DAY);
    expect(w.shown()).toEqual(['blocked', 'open', 'q']);
    expect(w.hidden()).toEqual([['done', 'done'], ['failed', 'done'], ['gone', 'done'], ['stopped', 'done']]);
    const l = w.chat.list('anna');
    expect(l).toMatchObject({ keepDoneDays: 3, older: { tasks: 4 } });
    // the group counts are of the rows shown
    expect(l.chats.filter((c) => c.group === 'tasks').map((c) => c.id).sort()).toEqual(['blocked', 'open']);
    // the search still finds them: it reads the store, not this list
    expect([...chatTextsByTask(w.store, 'acme', 'anna').keys()].sort()).toEqual(['OPS-1', 'OPS-2', 'OPS-3', 'OPS-4', 'OPS-404', 'OPS-5']);
  });

  it('an unread answer, a waiting command card, the task coming back or new activity: in the list again', () => {
    const w = world();
    w.task('OPS-1', 'Done'); w.task('OPS-2', 'Done'); w.task('OPS-3', 'Failed');
    w.mk('a', 'task:OPS-1'); w.mk('b', 'task:OPS-2'); w.mk('c', 'task:OPS-3');
    w.at(T0 + 4 * DAY);
    expect(w.shown()).toEqual([]);
    // unread: a new answer (also new activity)
    w.store.addChatMessage({ workspace: 'acme', chat: 'a', by: 'anna', role: 'agent', text: 'one more thing' });
    expect(w.shown()).toEqual(['a']);
    expect(w.chat.get('a', 'anna').archived).toBeNull(); // read now, but the activity is new
    w.at(T0 + 7 * DAY);
    expect(w.shown()).toEqual([]);
    // a command card that waits for a person (read, so nothing is unread)
    const card = { id: 'card-1', server: 's', host: 'h', user: 'u', address: 'h', argv: ['true'], why: 'w', tier: 'W0', env: null, production: false, fourEyes: false, approvers: [], requester: 'anna', reason: 'r', at: Date.now() } as SshCard;
    const m = w.store.addChatMessage({ workspace: 'acme', chat: 'b', by: 'anna', role: 'agent', text: 'run this?', data: { ssh: card } });
    w.store.markChatSeen('acme', 'b', m.id);
    w.at(T0 + 20 * DAY);
    expect(w.chat.list('anna').chats.find((c) => c.id === 'b')).toMatchObject({ waiting: 1, archived: null });
    // the task comes back (a retry): its conversation is in the list
    w.task('OPS-3', 'Executing');
    expect(w.shown()).toEqual(['b', 'c']);
  });

  it('keepDoneDays 0: out at once once read; while an answer is being made it stays', async () => {
    const w = world(0);
    expect(w.chat.keepDoneDays()).toBe(0);
    w.task('OPS-1', 'Done');
    w.mk('a', 'task:OPS-1');
    expect(w.shown()).toEqual([]);
    expect(w.hidden()).toEqual([['a', 'done']]);
    w.chat.ask('anna', 'anything left?', 'a');
    expect(w.chat.list('anna').chats.find((c) => c.id === 'a')).toMatchObject({ running: true, archived: null });
    await w.chat.idle();
    expect(w.chat.list('anna').chats.find((c) => c.id === 'a')).toMatchObject({ unread: 1, archived: null });
    // opened and read: out again, and its header says so
    expect(w.chat.get('a', 'anna').archived).toBe('done');
    expect(w.shown()).toEqual([]);
  });

  it('a task of another profile with the same key is not this one: gone, so finished', () => {
    const w = world();
    w.store.upsertTask({ key: 'OPS-9', workspace: 'globex', title: 'theirs', state: 'Executing' });
    w.mk('x', 'task:OPS-9');
    w.at(T0 + 3 * DAY);
    expect(w.hidden()).toEqual([['x', 'done']]);
  });
});

describe('Archive and Unarchive by hand', () => {
  it('archived: out of the list until something new is said in it; Unarchive keeps it, also from the rule; both audited', () => {
    const w = world();
    w.task('OPS-1', 'Done');
    w.mk('q', 'question'); w.mk('t', 'task:OPS-1'); w.mk('o', 'question');
    w.at(T0 + 1000);
    expect(w.chat.archive('q', 'anna')).toEqual({ id: 'q', archived: 'hand' });
    expect(w.shown()).toEqual(['o', 't']);
    expect(w.hidden()).toEqual([['q', 'hand']]);
    expect(w.chat.list('anna').older).toEqual({ questions: 1 });
    expect(w.chat.get('q', 'anna').archived).toBe('hand');
    expect(w.store.auditOf(['chat.archived']).map((r) => [r.actor, r.data])).toEqual([['anna', { workspace: 'acme', chat: 'q' }]]);
    // something new said in it: back
    w.at(T0 + 2000);
    w.store.addChatMessage({ workspace: 'acme', chat: 'q', by: 'anna', role: 'agent', text: 'news' });
    expect(w.shown()).toEqual(['o', 'q', 't']);
    // archived again, then Unarchive (Undo)
    w.at(T0 + 3000);
    w.chat.archive('q', 'anna');
    expect(w.chat.unarchive('q', 'anna')).toEqual({ id: 'q', archived: null });
    expect(w.shown()).toEqual(['o', 'q', 't']);
    expect(w.store.auditOf(['chat.unarchived']).map((r) => r.data)).toEqual([{ workspace: 'acme', chat: 'q' }]);
    // a finished task's conversation the rule took out: Unarchive keeps it in the list, days later too
    w.at(T0 + 4 * DAY);
    expect(w.hidden()).toEqual([['t', 'done']]);
    expect(w.chat.unarchive('t', 'anna')).toEqual({ id: 't', archived: null });
    w.at(T0 + 40 * DAY);
    expect(w.shown()).toEqual(['o', 'q', 't']);
    // archived by hand again: the rule applies again after that
    w.chat.archive('t', 'anna');
    expect(w.shown()).toEqual(['o', 'q']);
    w.at(T0 + 40 * DAY + 1);
    w.store.addChatMessage({ workspace: 'acme', chat: 't', by: 'anna', role: 'person', text: 'one more question' });
    expect(w.shown()).toEqual(['o', 'q', 't']);
    w.at(T0 + 44 * DAY);
    expect(w.hidden()).toEqual([['t', 'done']]);
  });

  it('only the person\'s own conversation', () => {
    const w = world();
    w.mk('q', 'question', 'anna');
    expect(() => w.chat.archive('q', 'ben')).toThrow('no such chat');
    expect(() => w.chat.unarchive('q', 'ben')).toThrow('no such chat');
    expect(() => w.chat.archive('nope', 'anna')).toThrow('no such chat');
    expect(w.store.auditOf(['chat.archived', 'chat.unarchived'])).toEqual([]);
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('Archive and Unarchive: the API', () => {
  it('a person signed in with a code archives and unarchives; a token gets 403; ?archived=1 gives the ones left out', async () => {
    const w = world();
    w.mk('11111111-1111-4111-8111-111111111111', 'question', 'anna');
    const chat = '11111111-1111-4111-8111-111111111111';
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const users = new ApiUsers(join(w.dir, 'api-users.json'));
    const secret = users.add('anna', ['platform-lead']).secret;
    const service = tokens.add('anna', ['platform-lead']);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.model, workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, users, soloOwner: 'anna', chat: w.chat } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, x: { token?: string; cookie?: string } = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'X-DOP': '1', ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie } : {}), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) });
      const text = await r.text();
      return { status: r.status, json: (text ? JSON.parse(text) : null) as Record<string, any> };
    };
    const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(secret, stepAt(Date.now())) }) });
    const cookie = r.headers.get('set-cookie')!.split(';')[0]!;

    expect((await call('POST', `/api/chat/${chat}/archive`, { token: service })).status).toBe(403);
    expect((await call('POST', `/api/chat/${chat}/unarchive`, { token: service })).status).toBe(403);
    expect(w.store.auditOf(['chat.archived', 'chat.unarchived'])).toEqual([]);
    expect(await call('POST', `/api/chat/${chat}/archive`, { cookie })).toMatchObject({ status: 200, json: { id: chat, archived: 'hand' } });
    expect((await call('GET', '/api/chat', { cookie })).json).toMatchObject({ chats: [], older: { questions: 1 }, keepDoneDays: 3 });
    expect((await call('GET', '/api/chat?archived=1', { cookie })).json).toMatchObject({ chats: [{ id: chat, archived: 'hand' }] });
    // a token reads the same list (reading is not limited), it only may not change it
    expect((await call('GET', '/api/chat?archived=1', { token: service })).json.chats).toHaveLength(1);
    expect(await call('POST', `/api/chat/${chat}/unarchive`, { cookie })).toMatchObject({ status: 200, json: { archived: null } });
    expect((await call('GET', '/api/chat', { cookie })).json.chats.map((c: { id: string }) => c.id)).toEqual([chat]);
    expect(w.store.auditOf(['chat.archived', 'chat.unarchived']).map((x) => [x.kind, x.actor])).toEqual([['chat.archived', 'anna'], ['chat.unarchived', 'anna']]);
    expect((await call('POST', '/api/chat/22222222-2222-4222-8222-222222222222/archive', { cookie })).status).toBe(404);
  });
});
