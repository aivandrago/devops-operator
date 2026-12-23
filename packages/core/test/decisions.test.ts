import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { STATE_SCHEMA, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, DecisionError, Decisions, Operator, ScriptedModel, type Runner } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('decisions (SPEC §5.15): rules', () => {
  const make = (defaults: string[] = ['platform-lead']) => {
    const store = new SqliteStateStore(':memory:');
    return { store, d: new Decisions({ store, workspace: 'acme', defaults: () => defaults }) };
  };
  const two = [{ label: 'Yes', recommended: true }, { label: 'No' }];

  it('checks what is asked: 0 or 2–4 options, exactly one recommended, free text without options, no seat answers', () => {
    const { d } = make();
    const bad = (a: Record<string, unknown>, msg: RegExp) => expect(() => d.ask('mcp:helper', { title: 't', question: 'q', ...a } as never)).toThrow(msg);
    bad({ options: [{ label: 'only', recommended: true }] }, /2 to 4/);
    bad({ options: [1, 2, 3, 4, 5].map((n) => ({ label: `o${n}`, recommended: n === 1 })) }, /2 to 4/);
    bad({}, /allow_text/);
    bad({ options: [{ label: 'a' }, { label: 'b' }] }, /exactly one option is recommended/);
    bad({ options: [{ label: 'a', recommended: true }, { label: 'b', recommended: true }] }, /exactly one/);
    bad({ options: [{ label: 'Same', recommended: true }, { label: 'same' }] }, /same label/);
    bad({ options: two, urgency: 'whenever' }, /urgency/);
    bad({ options: two, answerers: ['mcp:other'] }, /never answers/);
    bad({ options: two, answerers: ['hyperhands:service'] }, /never answers/);
    bad({ options: two, due: 'next week' }, /due is an ISO date/);
    bad({ title: '', options: two }, /title is needed/);
    const r = d.ask('mcp:helper', { title: 'Fee', question: 'Who pays?', options: two, due: '2027-01-10', tags: ['pricing', 'pricing'], product: 'hyperhands' });
    expect(r.created).toBe(true);
    expect(r.decision).toMatchObject({ status: 'open', urgency: 'medium', allowText: false, tags: ['pricing'], product: 'hyperhands', createdBy: 'mcp:helper', due: Date.parse('2027-01-10'),
      options: [{ id: '1', label: 'Yes', recommended: true }, { id: '2', label: 'No' }], mayAnswer: ['owner', 'platform-lead'] });
    const free = d.ask('mcp:helper', { title: 'Pilot', question: 'Terms?', allowText: true });
    expect(free.decision.options).toEqual([]);
  });

  it('a key makes asking idempotent; the defaults are owner + W1 approvers + solo owner, else anyone', () => {
    const { d, store } = make();
    const a = d.ask('mcp:helper', { title: 't', question: 'q', options: two, key: 'k1' });
    const b = d.ask('mcp:helper', { title: 'other', question: 'other', options: two, key: 'k1' });
    expect(b).toMatchObject({ created: false, decision: { id: a.decision.id, title: 't' } });
    expect(d.ask('mcp:other', { title: 't', question: 'q', options: two, key: 'k1' }).created).toBe(true); // another asker's key
    expect(store.auditOf(['decision.asked'])).toHaveLength(2);
    expect(make([]).d.answerers({ answerers: [] })).toEqual([]);
    expect(make(['platform-lead', 'alice', 'mcp:x']).d.answerers({ answerers: [] })).toEqual(['owner', 'platform-lead', 'alice']);
    expect(d.answerers({ answerers: ['cfo'] })).toEqual(['cfo']);
  });

  it('who may answer: a person in the dashboard with the role; never a seat, an API token or the asker', () => {
    const { d, store } = make();
    const x = store.getDecision(d.ask('mcp:helper', { title: 't', question: 'q', options: two }).decision.id)!;
    expect(d.whyNot(x, 'mcp:claude', ['mcp:claude'], true)).toMatch(/never by an MCP token or the Hyperhands service/);
    expect(d.whyNot(x, 'hyperhands:service', [], true)).toMatch(/never by an MCP token/);
    expect(d.whyNot(x, 'ann', ['ann', 'mcp:role'], true)).toMatch(/never by an MCP token/);
    expect(d.whyNot(x, 'ann', ['ann', 'platform-lead'], false)).toMatch(/in the dashboard/);
    expect(d.whyNot(x, 'helper', ['helper', 'platform-lead'], true)).toMatch(/asked this question/);
    expect(d.whyNot(x, 'bob', ['bob'], true)).toMatch(/owner, platform-lead may/);
    expect(d.whyNot(x, 'ann', ['ann', 'platform-lead'], true)).toBeUndefined();
    expect(d.whyNot(x, 'olga', ['olga', 'owner'], true)).toBeUndefined();
    expect(() => d.answer(x.id, 'mcp:claude', ['mcp:claude'], true, { option: '1' })).toThrow(DecisionError);
    expect(store.auditOf(['decision.refused'])[0]).toMatchObject({ actor: 'mcp:claude', data: { id: x.id } });
    expect(() => d.answer(x.id, 'ann', ['ann', 'platform-lead'], true, {})).toThrow(/pick an option/);
    expect(() => d.answer(x.id, 'ann', ['ann', 'platform-lead'], true, { text: 'my words' })).toThrow(/takes one of its options/);
    expect(() => d.answer(x.id, 'ann', ['ann', 'platform-lead'], true, { option: '9' })).toThrow(/no option 9/);
    const done = d.answer(x.id, 'ann', ['ann', 'platform-lead'], true, { option: 'No' });
    expect(done).toMatchObject({ status: 'answered', answer: { option: '2' }, chosen: 'No', answeredBy: 'ann' });
    expect(() => d.answer(x.id, 'ann', ['ann', 'platform-lead'], true, { option: '1' })).toThrow(/answered already/);
    expect(store.auditOf(['decision.answered'])[0]!.data).toMatchObject({ id: x.id, option: '2', label: 'No', asker: 'mcp:helper' });
  });

  it('wait: resolves at the next change, or after the time given', async () => {
    const { d } = make();
    const t0 = Date.now();
    expect(await d.until(() => undefined, 0.2)).toBeUndefined();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    const id = d.ask('mcp:helper', { title: 't', question: 'q', options: two }).decision.id;
    const waiting = d.until(() => { const x = d.get(id); return x.status === 'open' ? undefined : x; }, 10);
    setTimeout(() => d.answer(id, 'ann', ['ann', 'platform-lead'], true, { option: '1' }), 50);
    const t1 = Date.now();
    expect((await waiting)!.status).toBe('answered');
    expect(Date.now() - t1).toBeLessThan(2000);
    const ac = new AbortController();
    const stopped = d.until(() => undefined, 10, ac.signal);
    ac.abort();
    expect(await stopped).toBeUndefined();
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-dec-'));
  const store = new SqliteStateStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(EXAMPLES);
  expect(catalogue.ok).toBe(true);
  const op = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'dec-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const lead = tokens.add('ann', ['platform-lead']);
  const bob = tokens.add('bob');
  const helperPerson = tokens.add('helper', ['platform-lead']);
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const asker = mcpTokens.add('helper', ['scope:decisions:ask', 'scope:decisions:read'], 'dopmcp_');
  const other = mcpTokens.add('other', ['scope:decisions:ask', 'scope:decisions:read'], 'dopmcp_');
  const reader = mcpTokens.add('claude', ['scope:tasks:read', 'scope:decisions:read'], 'dopmcp_');
  const tasksOnly = mcpTokens.add('tasks', ['scope:tasks:read'], 'dopmcp_');
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, mcpTokens, pollMs: 20 });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, o: { token?: string; body?: unknown; cookie?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.cookie ? { Cookie: o.cookie, 'X-DOP': '1' } : {}), ...(o.body ? { 'Content-Type': 'application/json' } : {}) }, ...(o.body ? { body: JSON.stringify(o.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : null) as Record<string, unknown> };
  };
  const session = async (token: string) => (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })).headers.get('set-cookie')!.split(';')[0]!;
  let id = 0;
  const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
    const res = ((await r.json()) as { result: { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> } }).result;
    return { isError: !!res.isError, text: res.content[0]!.text, data: res.structuredContent as Record<string, unknown> & { decision: { id: number }; decisions: { id: number; status: string }[]; cursor: number } };
  };
  const list = async (token: string) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/list' }) });
    return ((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
  };
  return { store, port, lead, bob, helperPerson, asker, other, reader, tasksOnly, call, session, tool, list };
}

const ASK = { title: 'Card fee', question: 'Кто платит комиссию?', context: 'See https://example.com/fees', options: [{ label: 'Включить в цену', description: 'we', recommended: true }, { label: 'Клиент сверху' }], allow_text: true, urgency: 'high', tags: ['pricing'] };

describe('decisions over MCP and the API', () => {
  it('scopes: tools are listed and run only with decisions:ask / decisions:read; no tool answers', async () => {
    const w = await world();
    expect(await w.list(w.asker)).toEqual(['ask_decision', 'cancel_decision', 'get_decision', 'list_decisions']);
    expect(await w.list(w.reader)).toEqual(['get_decision', 'get_task', 'list_decisions', 'list_tasks']);
    expect(await w.list(w.tasksOnly)).toEqual(['get_task', 'list_tasks']);
    const refused = await w.tool(w.reader, 'ask_decision', ASK);
    expect(refused).toMatchObject({ isError: true, text: 'mcp:claude lacks the scope decisions:ask for ask_decision' });
    expect((await w.tool(w.tasksOnly, 'list_decisions')).text).toMatch(/lacks the scope decisions:read/);
    const answer = await w.tool(w.asker, 'answer_decision', { id: 1, option: '1' });
    expect(answer).toMatchObject({ isError: true });
    expect(answer.text).toMatch(/nothing is approved, answered, run/);
    expect(w.store.listDecisions({ workspace: 'acme' })).toHaveLength(0);
    expect(w.store.auditOf(['mcp.call']).map((r) => (r.data as { outcome: string }).outcome)).toEqual(['refused', 'refused', 'unknown']);
  });

  it('ask → the Inbox of a person who may answer → answered in the dashboard → the asker reads it; a waiting get returns at once', async () => {
    const w = await world();
    const asked = await w.tool(w.asker, 'ask_decision', { ...ASK, key: 'fee' });
    expect(asked.isError).toBe(false);
    const id = asked.data.decision.id;
    expect(asked.data).toMatchObject({ created: true, decision: { id, status: 'open', createdBy: 'mcp:helper', urgency: 'high', mayAnswer: ['owner', 'platform-lead'] } });
    expect((await w.tool(w.asker, 'ask_decision', { ...ASK, key: 'fee' })).data).toMatchObject({ created: false, decision: { id } });
    const bad = await w.tool(w.asker, 'ask_decision', { ...ASK, options: [{ label: 'x' }, { label: 'y' }] });
    expect(bad).toMatchObject({ isError: true, text: 'exactly one option is recommended' });

    // the Inbox: ann (platform-lead) sees it as hers; bob (no role) does not; the count is in the profile switcher
    const ann = await w.session(w.lead);
    const bob = await w.session(w.bob);
    const ib = (await w.call('GET', '/api/inbox', { cookie: ann })).json;
    expect((ib.decisions as { id: number; you: boolean }[]).map((d) => [d.id, d.you])).toEqual([[id, true]]);
    expect((await w.call('GET', '/api/inbox', { cookie: bob })).json).toMatchObject({ decisions: [], decisionsOthers: 1 });
    expect(((await w.call('GET', '/api/profiles', { cookie: ann })).json as unknown as { need: number }[])[0]!.need).toBe(1);

    // the asker waits; an MCP token, an API token, bob and the asker's own person token cannot answer
    const waiting = w.tool(w.asker, 'get_decision', { id, wait_seconds: 20 });
    expect((await w.call('POST', `/api/decisions/${id}/answer`, { token: w.asker, body: { option: '1' } })).status).toBe(401);
    expect((await w.call('POST', `/api/decisions/${id}/answer`, { token: w.lead, body: { option: '1' } }))).toMatchObject({ status: 403, json: { error: expect.stringMatching(/in the dashboard/) } });
    expect((await w.call('POST', `/api/decisions/${id}/answer`, { cookie: bob, body: { option: '1' } }))).toMatchObject({ status: 403, json: { error: expect.stringMatching(/may not answer/) } });
    const helper = await w.session(w.helperPerson);
    expect((await w.call('POST', `/api/decisions/${id}/answer`, { cookie: helper, body: { option: '1' } }))).toMatchObject({ status: 403, json: { error: expect.stringMatching(/asked this question/) } });
    const t0 = Date.now();
    const ok = await w.call('POST', `/api/decisions/${id}/answer`, { cookie: ann, body: { option: '1', text: 'включаем в цену' } });
    expect(ok).toMatchObject({ status: 200, json: { status: 'answered', chosen: 'Включить в цену', answeredBy: 'ann', answer: { option: '1', text: 'включаем в цену' } } });
    const got = await waiting;
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(got.data).toMatchObject({ id, status: 'answered', chosen: 'Включить в цену', answeredBy: 'ann', answeredAt: expect.any(Number) });
    expect((await w.call('POST', `/api/decisions/${id}/answer`, { cookie: ann, body: { option: '2' } })).status).toBe(409);
    // after the answer: out of Needs you, in the last day's decided, in the history
    const after = (await w.call('GET', '/api/inbox', { cookie: ann })).json;
    expect(after.decisions).toEqual([]);
    expect((after.decided as { id: number }[]).map((d) => d.id)).toEqual([id]);
    expect(((await w.call('GET', '/api/decisions?status=answered&tag=pricing', { cookie: ann })).json.decisions as unknown[]).length).toBe(1);
    expect(((await w.call('GET', '/api/decisions?q=nothing-like-this', { cookie: ann })).json.decisions as unknown[]).length).toBe(0);
    expect(w.store.auditOf(['decision.asked', 'decision.answered', 'decision.refused']).map((r) => `${r.kind} ${r.actor}`)).toEqual([
      'decision.asked mcp:helper', 'decision.refused ann', 'decision.refused bob', 'decision.refused helper', 'decision.answered ann']);
  }, 30_000);

  it('list_decisions with since + wait_seconds waits for the next change; cancel only one\'s own', async () => {
    const w = await world();
    const first = await w.tool(w.asker, 'list_decisions', { status: 'all' });
    expect(first.data.decisions).toEqual([]);
    const cursor = first.data.cursor;
    const waiting = w.tool(w.reader, 'list_decisions', { since: cursor, wait_seconds: 20 });
    await new Promise((r) => setTimeout(r, 100));
    const id = (await w.tool(w.asker, 'ask_decision', ASK)).data.decision.id;
    const got = await waiting;
    expect(got.data.decisions.map((d) => d.id)).toEqual([id]);
    expect(got.data.cursor).toBeGreaterThan(cursor);
    expect((await w.tool(w.reader, 'list_decisions', { since: got.data.cursor })).data.decisions).toEqual([]);
    expect((await w.tool(w.reader, 'list_decisions', { wait_seconds: 5 })).text).toMatch(/needs since/);

    const theirs = await w.tool(w.other, 'cancel_decision', { id, reason: 'mine now' });
    expect(theirs).toMatchObject({ isError: true });
    expect(theirs.text).toMatch(/only its own decisions/);
    expect((await w.tool(w.reader, 'cancel_decision', { id })).text).toMatch(/lacks the scope decisions:ask/);
    const own = await w.tool(w.asker, 'cancel_decision', { id, reason: 'not needed any more' });
    expect(own.data).toMatchObject({ id, status: 'cancelled', cancelledBy: 'mcp:helper', cancelReason: 'not needed any more' });
    expect((await w.tool(w.asker, 'get_decision', { id })).data).toMatchObject({ status: 'cancelled' });
    expect(w.store.auditOf(['decision.cancelled'])).toHaveLength(1);
    // a person who may answer sets one aside from the dashboard
    const id2 = (await w.tool(w.asker, 'ask_decision', { ...ASK, title: 'second' })).data.decision.id;
    const ann = await w.session(w.lead);
    expect((await w.call('POST', `/api/decisions/${id2}/cancel`, { cookie: ann, body: { reason: 'решено иначе' } })).json).toMatchObject({ status: 'cancelled', cancelledBy: 'ann' });
  }, 30_000);
});

describe('changing a decision (owner request 2026-12-19)', () => {
  const two = [{ label: 'Yes', recommended: true }, { label: 'No' }];
  const lead = ['ann', 'platform-lead'];
  const make = () => {
    const store = new SqliteStateStore(':memory:');
    return { store, d: new Decisions({ store, workspace: 'acme', defaults: () => ['platform-lead'] }) };
  };

  it('change the answer, reopen with a reason, undo "Not needed": revisions, changedAt and the history; audited', () => {
    const { d, store } = make();
    const id = d.ask('mcp:helper', { title: 't', question: 'q?', options: two, allowText: true }).decision.id;
    const first = d.answer(id, 'ann', lead, true, { option: '1' });
    expect(first).toMatchObject({ revision: 1, status: 'answered', chosen: 'Yes' });
    expect(first.changedAt).toBeUndefined();
    expect(() => d.answer(id, 'ann', lead, true, { option: '2' })).toThrow(/change the answer instead/);
    expect(() => d.answer(id, 'ann', lead, true, { option: '1', change: true })).toThrow(/the answer it has already/);
    expect(() => d.answer(id, 'bob', ['bob'], true, { option: '2', change: true })).toThrow(/may not answer/);
    expect(() => d.answer(id, 'mcp:claude', ['mcp:claude'], true, { option: '2', change: true })).toThrow(/never by an MCP token/);
    const second = d.answer(id, 'olga', ['olga', 'owner'], true, { option: '2', text: 'передумал', change: true });
    expect(second).toMatchObject({ revision: 2, status: 'answered', chosen: 'No', answeredBy: 'olga', answer: { option: '2', text: 'передумал' }, changedAt: expect.any(Number) });
    expect(second.history.map((e) => [e.revision, e.action, e.by, e.label ?? null])).toEqual([[1, 'answered', 'ann', 'Yes'], [2, 'answered', 'olga', 'No']]);
    expect(() => d.reopen(id, 'ann', lead, true, '')).toThrow(/reason is needed/);
    const open = d.reopen(id, 'ann', lead, true, 'wrong one');
    expect(open).toMatchObject({ status: 'open', revision: 3 });
    expect(open.answer).toBeUndefined();
    expect(open.history.at(-1)).toMatchObject({ action: 'reopened', by: 'ann', reason: 'wrong one' });
    expect(() => d.reopen(id, 'ann', lead, true, 'again')).toThrow(/open already/);
    expect(() => d.answer(id, 'ann', lead, true, { option: '1', change: true })).toThrow(/only an answered decision/);
    const cancelled = d.cancel(id, 'ann', 'later', (x) => d.whyNot(x, 'ann', lead, true));
    expect(cancelled).toMatchObject({ status: 'cancelled', revision: 4 });
    const back = d.reopen(id, 'ann', lead, true, '“Not needed” undone');
    expect(back).toMatchObject({ status: 'open', revision: 5 });
    expect(store.auditOf(['decision.answered', 'decision.changed', 'decision.reopened', 'decision.cancelled']).map((r) => r.kind)).toEqual(
      ['decision.answered', 'decision.changed', 'decision.reopened', 'decision.cancelled', 'decision.reopened']);
    expect(store.auditOf(['decision.changed'])[0]!.data).toMatchObject({ id, revision: 2, label: 'No', before: { by: 'ann', option: '1', label: 'Yes' } });
  });

  it('an answer that only repeats the question\'s own words is refused (the placeholder / context bug)', () => {
    const { d } = make();
    const ctx = 'Ответьте своими словами, по пунктам: цены, SLA, условия, кто операторы и поддержка, первые решения.';
    const id = d.ask('mcp:helper', { title: 'Pilot', question: 'Условия пилота?', context: ctx, allowText: true }).decision.id;
    for (const echo of [ctx, `  ${ctx.toUpperCase()}  `, ctx.replace(/\.$/, ''), 'Условия пилота?', 'Pilot', 'Your answer…', '   '])
      expect(() => d.answer(id, 'ann', lead, true, { text: echo }), echo).toThrow(/own words|write an answer/);
    expect(d.answer(id, 'ann', lead, true, { text: 'Цены: 500 €/мес; SLA 4 ч' })).toMatchObject({ status: 'answered', answer: { text: 'Цены: 500 €/мес; SLA 4 ч' } });
    expect(() => d.answer(id, 'ann', lead, true, { text: ctx, change: true })).toThrow(/own words/);
  });

  it('schema 21 on a state file of schema 20: decided ones get revision 1 and their outcome as history', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-dec-mig-'));
    const path = join(dir, 'state.db');
    const s1 = new SqliteStateStore(path);
    const d1 = new Decisions({ store: s1, workspace: 'acme', defaults: () => [] });
    const a = d1.ask('mcp:h', { title: 'a', question: 'a', options: two }).decision.id;
    const b = d1.ask('mcp:h', { title: 'b', question: 'b', allowText: true }).decision.id;
    const c = d1.ask('mcp:h', { title: 'c', question: 'c', options: two }).decision.id;
    d1.answer(a, 'ann', ['ann'], true, { option: '2' });
    d1.answer(b, 'ann', ['ann'], true, { text: 'words' });
    d1.cancel(c, 'ann', 'later', () => undefined);
    s1.db.exec('ALTER TABLE decisions DROP COLUMN history; ALTER TABLE decisions DROP COLUMN changed_at; ALTER TABLE decisions DROP COLUMN revision; PRAGMA user_version = 20;');
    s1.close();
    const s2 = new SqliteStateStore(path);
    expect(Number((s2.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(STATE_SCHEMA);
    expect(s2.getDecision(a)).toMatchObject({ revision: 1, history: [{ revision: 1, action: 'answered', by: 'ann', option: '2' }] });
    expect(s2.getDecision(b)!.history).toEqual([{ revision: 1, action: 'answered', by: 'ann', at: expect.any(Number), text: 'words' }]);
    expect(s2.getDecision(c)).toMatchObject({ revision: 1, history: [{ action: 'cancelled', reason: 'later' }] });
    expect(new Decisions({ store: s2, workspace: 'acme', defaults: () => [] }).answer(a, 'ann', ['ann'], true, { option: '1', change: true })).toMatchObject({ revision: 2, changedAt: expect.any(Number) });
    s2.close();
  });

  it('over MCP and the API: a changed answer comes back through since and after_revision; the asker cannot change or reopen', async () => {
    const w = await world();
    const id = (await w.tool(w.asker, 'ask_decision', ASK)).data.decision.id;
    const ann = await w.session(w.lead);
    await w.call('POST', `/api/decisions/${id}/answer`, { cookie: ann, body: { option: '1' } });
    const seen = await w.tool(w.asker, 'get_decision', { id });
    expect(seen.data).toMatchObject({ status: 'answered', revision: 1 });
    const cursor = (await w.tool(w.asker, 'list_decisions', { status: 'all' })).data.cursor;
    const waitingGet = w.tool(w.asker, 'get_decision', { id, wait_seconds: 20, after_revision: 1 });
    const waitingList = w.tool(w.reader, 'list_decisions', { since: cursor, wait_seconds: 20 });
    await new Promise((r) => setTimeout(r, 100));
    expect((await w.call('POST', `/api/decisions/${id}/answer`, { token: w.lead, body: { option: '2', change: true } })).status).toBe(403); // an API token
    const changed = await w.call('POST', `/api/decisions/${id}/answer`, { cookie: ann, body: { option: '2', text: 'клиент платит', change: true } });
    expect(changed).toMatchObject({ status: 200, json: { revision: 2, chosen: 'Клиент сверху', changedAt: expect.any(Number) } });
    expect((await waitingGet).data).toMatchObject({ revision: 2, chosen: 'Клиент сверху', answer: { option: '2', text: 'клиент платит' }, history: [{ revision: 1, label: 'Включить в цену' }, { revision: 2, label: 'Клиент сверху' }] });
    expect((await waitingList).data.decisions.map((d) => [d.id, (d as unknown as { revision: number }).revision])).toEqual([[id, 2]]);
    // the asker: no tool changes or reopens, and it cancels only while open
    expect((await w.tool(w.asker, 'cancel_decision', { id })).text).toMatch(/answered already/);
    expect((await w.tool(w.asker, 'reopen_decision', { id })).text).toMatch(/unknown tool/);
    expect((await w.call('POST', `/api/decisions/${id}/reopen`, { cookie: ann, body: {} })).status).toBe(400);
    expect((await w.call('POST', `/api/decisions/${id}/reopen`, { cookie: ann, body: { reason: 'передумал' } })).json).toMatchObject({ status: 'open', revision: 3 });
    expect(((await w.call('GET', '/api/inbox', { cookie: ann })).json.decisions as { id: number }[]).map((d) => d.id)).toEqual([id]);
    // the free-text echo is refused over the API too
    const id2 = (await w.tool(w.asker, 'ask_decision', { title: 'Pilot', question: 'Условия?', context: 'Ответьте своими словами.', allow_text: true })).data.decision.id;
    expect((await w.call('POST', `/api/decisions/${id2}/answer`, { cookie: ann, body: { text: 'Ответьте своими словами.' } }))).toMatchObject({ status: 400, json: { error: expect.stringMatching(/own words/) } });
  }, 30_000);
});
