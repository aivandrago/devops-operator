import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, Decisions, Operator, ScriptedModel, WorkBoard, WorkError, type Runner } from '../src/index.js';
import { namedIn } from '../src/work.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('the work board (SPEC §5.16): rules', () => {
  const make = () => {
    let t = 1_000_000;
    const store = memState({ now: () => t });
    return { store, now: () => t, tick: (ms: number) => { t += ms; }, w: new WorkBoard({ store, workspace: 'acme', now: () => t }) };
  };

  it('checks what is reported: title, status, https links (kind guessed), redacted text', () => {
    const { w, store } = make();
    const bad = (a: Record<string, unknown>, msg: RegExp) => expect(() => w.start('mcp:dev', { title: 't', ...a })).toThrow(msg);
    bad({ title: '' }, /title is needed/);
    bad({ status: 'sleeping' }, /status is one of running/);
    bad({ links: ['http://example.com/x'] }, /https only/);
    bad({ links: ['https://user:pw@example.com/x'] }, /without a user or password/);
    bad({ links: [{ url: 'https://example.com', kind: 'video' }] }, /kind is one of/);
    bad({ links: Array.from({ length: 11 }, (_, i) => `https://e.com/${i}`) }, /at most 10/);
    bad({ parent: 99 }, /no work item 99/);
    bad({ decision: 5 }, /no decision 5/);
    const r = w.start('mcp:dev', { title: 'Nav reorder', kind: 'feature', repo: 'acme/dop', product: 'dop', progress: 'token=abcdef1234567 set',
      links: ['https://git.example.com/acme/dop/pulls/145', { url: 'https://dop.example.com', kind: 'live', label: 'live' }] });
    expect(r.created).toBe(true);
    expect(r.item).toMatchObject({ status: 'running', product: 'dop', kind: 'feature', createdBy: 'mcp:dev', duration: 0,
      links: [{ kind: 'pr', url: 'https://git.example.com/acme/dop/pulls/145' }, { kind: 'live', url: 'https://dop.example.com/', label: 'live' }] });
    expect(r.item.progress).toMatch(/REDACTED/);
    expect(store.auditOf(['work.started'])[0]).toMatchObject({ actor: 'mcp:dev', data: { id: r.item.id, title: 'Nav reorder', status: 'running', links: 2 } });
  });

  it('a key makes starting idempotent; only the starter changes an item; history keeps every change', () => {
    const { w, store, tick } = make();
    const a = w.start('mcp:dev', { title: 'Ward v0.1', key: 'ward-28' });
    expect(w.start('mcp:dev', { title: 'other', key: 'ward-28' })).toMatchObject({ created: false, item: { id: a.item.id, title: 'Ward v0.1' } });
    expect(w.start('mcp:other', { title: 'Ward v0.1', key: 'ward-28' }).created).toBe(true);
    expect(() => w.update('mcp:other', a.item.id, { progress: 'x' })).toThrow(/only the work it started/);
    expect(() => w.update('mcp:dev', a.item.id, {})).toThrow(/nothing to change/);
    tick(60_000);
    w.update('mcp:dev', 'ward-28', { status: 'waiting-ci', progress: 'PR #28 opened', links: ['https://git.example.com/acme/ward/pulls/28'] });
    tick(60_000);
    // the same URL again replaces the link (new label), no duplicate
    w.update('mcp:dev', a.item.id, { progress: 'CI green', links: [{ url: 'https://git.example.com/acme/ward/pulls/28', label: '#28 green' }] });
    tick(60_000);
    const done = w.done('mcp:dev', a.item.id, { progress: 'merged and live', links: [{ url: 'https://ward.example.com', kind: 'live' }] });
    expect(done).toMatchObject({ status: 'done', finished: expect.any(Number), duration: 180_000, progress: 'merged and live' });
    expect(done.links.map((l) => l.label ?? l.kind)).toEqual(['#28 green', 'live']);
    tick(600_000);
    expect(w.get(a.item.id).duration).toBe(180_000); // stopped at the end
    const h = w.get(a.item.id).history!;
    expect(h.map((e) => [e.status ?? '', e.progress ?? ''])).toEqual([['running', ''], ['waiting-ci', 'PR #28 opened'], ['', 'CI green'], ['done', 'merged and live']]);
    expect(store.auditOf(['work.started', 'work.updated', 'work.done']).map((r) => r.kind)).toEqual(['work.started', 'work.started', 'work.updated', 'work.updated', 'work.done']);
    expect(() => w.done('mcp:dev', a.item.id, { outcome: 'maybe' })).toThrow(WorkError);
  });

  it('waiting-owner points to a decision; leaving that status forgets it; filters by group, product, words', () => {
    const { w, store } = make();
    const d = new Decisions({ store, workspace: 'acme', defaults: () => [] }).ask('mcp:dev', { title: 'Fee', question: 'Who pays?', allowText: true });
    const a = w.start('mcp:dev', { title: 'Client portal', product: 'hyperhands' });
    w.start('mcp:dev', { title: 'SKT gain', product: 'skt', status: 'waiting-ci' });
    const waiting = w.update('mcp:dev', a.item.id, { status: 'waiting-owner', decision: d.decision.id });
    expect(waiting).toMatchObject({ decision: d.decision.id, waitsFor: { id: d.decision.id, title: 'Fee', status: 'open' } });
    expect(w.update('mcp:dev', a.item.id, { status: 'running' }).decision).toBeUndefined();
    expect(w.list({ group: 'waiting' }).map((x) => x.title)).toEqual(['SKT gain']);
    expect(w.list({ group: 'active', product: 'hyperhands' }).map((x) => x.title)).toEqual(['Client portal']);
    expect(w.list({ group: 'all', q: 'portal' })).toHaveLength(1);
    expect(w.products()).toEqual(['hyperhands', 'skt']);
    expect(() => w.list({ group: 'later' })).toThrow(/status is one of/);
    const child = w.start('mcp:dev', { title: 'Portal docs', parent: a.item.id });
    expect(child.item).toMatchObject({ parent: a.item.id, parentTitle: 'Client portal' });
  });
});

describe('waiting-owner is actionable or stale (owner 2026-12-22)', () => {
  const make = () => {
    const store = memState();
    const proposals = new Map<number, string>([[67, 'proposed'], [68, 'proposed']]);
    const w = new WorkBoard({ store, workspace: 'acme', proposal: (id) => proposals.get(id) });
    return { store, proposals, w };
  };

  it('names: proposals, task keys, issues and PRs in the text', () => {
    expect(namedIn('owner: approve proposals #67/#68 + host sudo lines for #22')).toEqual({ proposals: [67, 68], keys: [], issues: [] });
    expect(namedIn('proposal 12, then PLAT-7; see issue #5 and acme/web#9, review PR #3')).toMatchObject({ proposals: [12], keys: ['PLAT-7', 'acme/web#9'],
      issues: [{ n: 5, pr: false }, { n: 3, pr: true }, { n: 9, repo: 'acme/web', pr: false }] });
  });

  it('waiting-owner without anything to act on is refused; a decision, a proposal, a task, an issue each make it valid', () => {
    const { w, store } = make();
    const refused = /waiting-owner needs something the person can act on.*ask_decision/;
    expect(() => w.start('mcp:dev', { title: 'Mirror', status: 'waiting-owner', progress: 'owner: please look' })).toThrow(refused);
    // a PR link alone is not something to decide (most items carry their PR); a proposal that does not exist neither
    expect(() => w.start('mcp:dev', { title: 'Mirror', status: 'waiting-owner', links: ['https://git.example.com/acme/dop/pulls/5'] })).toThrow(refused);
    expect(() => w.start('mcp:dev', { title: 'Mirror', status: 'waiting-owner', progress: 'approve proposal #99' })).toThrow(refused);
    const a = w.start('mcp:dev', { title: 'Sudo lines', key: 'a' }).item;
    expect(() => w.update('mcp:dev', a.id, { status: 'waiting-owner', progress: 'owner: host sudo lines for #22' })).toThrow(refused);
    expect(w.get(a.id).status).toBe('running');
    const p = w.update('mcp:dev', a.id, { status: 'waiting-owner', progress: 'owner: approve proposals #67/#68' });
    expect(p).toMatchObject({ needsOwner: 'actionable', covered: true, refs: { proposals: [{ id: 67, pending: true }, { id: 68, pending: true }], tasks: [], issues: [] } });
    store.upsertTask({ key: 'PLAT-7', workspace: 'acme', title: 'Rotate', state: 'AwaitingApproval' });
    expect(w.start('mcp:dev', { title: 'Rotate', status: 'waiting-owner', progress: 'approve the step of PLAT-7' }).item).toMatchObject({ needsOwner: 'actionable', refs: { tasks: [{ key: 'PLAT-7', pending: true }] } });
    const i = w.start('mcp:dev', { title: 'Review', status: 'waiting-owner', progress: 'please review PR #5', links: ['https://git.example.com/acme/dop/pulls/4'] }).item;
    // an issue is not looked up: it waits until a person closes it, and Needs you counts it on its own (not covered)
    expect(i).toMatchObject({ needsOwner: 'actionable', refs: { issues: [{ label: 'PR #5', url: 'https://git.example.com/acme/dop/pulls/5' }] } });
    expect(i.covered).toBe(false);
    const d = new Decisions({ store, workspace: 'acme', defaults: () => [] }).ask('mcp:dev', { title: 'Fee', question: 'Who pays?', allowText: true });
    expect(w.start('mcp:dev', { title: 'Fee', status: 'waiting-owner', decision: d.decision.id }).item).toMatchObject({ needsOwner: 'actionable', refs: { decision: { id: d.decision.id, pending: true } } });
    // an update keeps the decision it had: no reference needed again
    const f = w.start('mcp:dev', { title: 'Fee 2', key: 'f', decision: d.decision.id }).item;
    expect(w.update('mcp:dev', f.id, { status: 'waiting-owner' }).needsOwner).toBe('actionable');
  });

  it('stale once everything named is decided; a person closes it (done or not needed), kept in its history; never a seat', () => {
    const { w, store, proposals } = make();
    const a = w.start('mcp:dev', { title: 'Sudo lines', status: 'waiting-owner', progress: 'owner: approve proposals #67/#68 + host sudo lines for #22', links: ['https://git.example.com/acme/dop/pulls/4'] }).item;
    proposals.set(67, 'running');
    expect(w.get(a.id).needsOwner).toBe('actionable');
    proposals.set(68, 'rejected');
    const v = w.get(a.id);
    expect(v).toMatchObject({ needsOwner: 'stale', refs: { proposals: [{ id: 67, status: 'running', pending: false }, { id: 68, status: 'rejected', pending: false }] } });
    expect(v.covered).toBeUndefined();
    expect(w.list({ group: 'active' }).map((x) => w.view(x).needsOwner)).toEqual(['stale']);
    expect(() => w.close('mcp:dev', a.id, {})).toThrow(/may not close work/);
    expect(() => w.close('ann', a.id, { outcome: 'later' })).toThrow(/outcome is done or not-needed/);
    const closed = w.close('ann', a.id, { outcome: 'not-needed', comment: 'done by hand' });
    expect(closed).toMatchObject({ status: 'done', progress: 'Not needed by ann: done by hand', finished: expect.any(Number) });
    expect(closed.needsOwner).toBeUndefined();
    expect(w.get(a.id).history!.at(-1)).toMatchObject({ by: 'ann', status: 'done', progress: 'Not needed by ann: done by hand' });
    expect(store.auditOf(['work.closed'])[0]).toMatchObject({ actor: 'ann', data: { id: a.id, outcome: 'not-needed', comment: 'done by hand', reporter: 'mcp:dev' } });
    expect(() => w.close('ann', a.id, {})).toThrow(/is done already/);
    const b = w.start('mcp:dev', { title: 'B', status: 'waiting-owner', progress: 'issue #3' }).item;
    expect(w.close('ann', b.id, {}).progress).toBe('Marked done by ann');
  });

  it('a person closes an item at any open status and undoes it: back to the status (and decision) it had; audited; never a seat', () => {
    const { w, store } = make();
    const run = w.start('mcp:dev', { title: 'Run', key: 'r' }).item;
    const ci = w.start('mcp:dev', { title: 'CI', key: 'c', status: 'waiting-ci' }).item;
    const bl = w.start('mcp:dev', { title: 'Blocked', key: 'b', status: 'blocked', progress: 'no runner' }).item;
    const d = new Decisions({ store, workspace: 'acme', defaults: () => [] }).ask('mcp:dev', { title: 'Fee', question: 'Who pays?', allowText: true });
    const wo = w.start('mcp:dev', { title: 'Fee', key: 'f', status: 'waiting-owner', decision: d.decision.id }).item;
    expect(w.close('ann', run.id, {})).toMatchObject({ status: 'done', progress: 'Marked done by ann' });
    expect(w.close('ann', ci.id, { outcome: 'not-needed' })).toMatchObject({ status: 'done', progress: 'Not needed by ann' });
    expect(w.close('ann', bl.id, { outcome: 'not-needed', comment: 'runner gone for good' }).progress).toBe('Not needed by ann: runner gone for good');
    expect(w.close('ann', wo.id, {}).status).toBe('done');
    expect(store.auditOf(['work.closed']).map((r) => [r.actor, (r.data as { from: string }).from, (r.data as { outcome: string }).outcome])).toEqual([
      ['ann', 'running', 'done'], ['ann', 'waiting-ci', 'not-needed'], ['ann', 'blocked', 'not-needed'], ['ann', 'waiting-owner', 'done']]);
    // Undo: each goes back as it was, the waiting-owner one with its decision
    expect(() => w.reopen('mcp:dev', run.id)).toThrow(/may not reopen work/);
    expect(w.reopen('bob', run.id)).toMatchObject({ status: 'running', progress: 'Reopened by bob' });
    expect(w.reopen('ann', ci.id).status).toBe('waiting-ci');
    expect(w.reopen('ann', bl.id).status).toBe('blocked');
    expect(w.reopen('ann', wo.id)).toMatchObject({ status: 'waiting-owner', decision: d.decision.id, needsOwner: 'actionable' });
    expect(store.auditOf(['work.reopened']).map((r) => [r.actor, (r.data as { status: string }).status])).toEqual([['bob', 'running'], ['ann', 'waiting-ci'], ['ann', 'blocked'], ['ann', 'waiting-owner']]);
    expect(w.get(run.id).history!.map((e) => e.status ?? '-')).toEqual(['running', 'done', 'running']);
    // only a person's close is undone: not an open item, not one its reporter ended
    expect(() => w.reopen('ann', run.id)).toThrow(/was not closed from the board/);
    w.done('mcp:dev', ci.id, { progress: 'merged' });
    expect(() => w.reopen('ann', ci.id)).toThrow(/was not closed from the board/);
    // the reporter still ends its own item as before
    expect(w.done('mcp:dev', run.id, {}).status).toBe('done');
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-work-'));
  const store = memState();
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(EXAMPLES);
  expect(catalogue.ok).toBe(true);
  const op = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'work-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const lead = tokens.add('ann', ['platform-lead']);
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const reporter = mcpTokens.add('dev-board', ['scope:work:report'], 'dopmcp_');
  const other = mcpTokens.add('other', ['scope:work:report'], 'dopmcp_');
  const reader = mcpTokens.add('claude', ['scope:tasks:read'], 'dopmcp_');
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, mcpTokens, pollMs: 20 });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, o: { token?: string; body?: unknown; cookie?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.cookie ? { Cookie: o.cookie, 'X-DOP': '1' } : {}), ...(o.body ? { 'Content-Type': 'application/json' } : {}) }, ...(o.body ? { body: JSON.stringify(o.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : null) as Record<string, unknown> };
  };
  const session = async (token: string) => (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })).headers.get('set-cookie')!.split(';')[0]!;
  let id = 0;
  const rpc = async (token: string, method: string, params?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }) });
    return ((await r.json()) as { result: Record<string, unknown> }).result;
  };
  const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const res = (await rpc(token, 'tools/call', { name, arguments: args })) as { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };
    return { isError: !!res.isError, text: res.content[0]!.text, data: res.structuredContent as Record<string, unknown> & { item: { id: number; status: string }; items: { id: number; title: string }[]; id: number; status: string } };
  };
  const list = async (token: string) => ((await rpc(token, 'tools/list')) as { tools: { name: string }[] }).tools.map((t) => t.name).sort();
  return { store, lead, reporter, other, reader, call, session, tool, list };
}

describe('the work board over MCP and the API', () => {
  it('scope work:report lists and runs the six tools only; a reporter approves and answers nothing', async () => {
    const w = await world();
    expect(await w.list(w.reporter)).toEqual(['list_work', 'work_done', 'work_log', 'work_messages', 'work_start', 'work_update']);
    expect(await w.list(w.reader)).toEqual(['get_task', 'list_tasks']);
    expect((await w.tool(w.reader, 'work_start', { title: 'x' })).text).toMatch(/lacks the scope work:report/);
    // the reporter's token is no API token: approvals and answers refuse it
    expect((await w.call('POST', '/api/tasks/PLAT-1/approve', { token: w.reporter, body: { step: 'apply' } })).status).toBe(401);
    expect((await w.call('POST', '/api/decisions/1/answer', { token: w.reporter, body: { option: '1' } })).status).toBe(401);
    expect((await w.tool(w.reporter, 'approve_step', { task: 'PLAT-1' })).text).toMatch(/nothing is approved/);
  });

  it('start → update → done; idempotent by key; the Inbox and /api/work show it with its history', async () => {
    const w = await world();
    const s = await w.tool(w.reporter, 'work_start', { title: 'Nav reorder', kind: 'feature', product: 'dop', repo: 'acme/dop', key: 'nav-145', links: ['https://git.example.com/acme/dop/pulls/145'] });
    expect(s.isError).toBe(false);
    const id = s.data.item.id;
    expect(s.data).toMatchObject({ created: true, item: { id, status: 'running', links: [{ kind: 'pr' }] } });
    expect((await w.tool(w.reporter, 'work_start', { title: 'Nav reorder', key: 'nav-145' })).data).toMatchObject({ created: false, item: { id } });
    expect((await w.tool(w.other, 'work_update', { id, progress: 'mine' })).text).toMatch(/only the work it started/);
    expect((await w.tool(w.reporter, 'work_update', { progress: 'x' })).text).toMatch(/id .* or key/);
    expect((await w.tool(w.reporter, 'work_update', { key: 'nav-145', status: 'waiting-ci', progress: 'CI running' })).data).toMatchObject({ id, status: 'waiting-ci', progress: 'CI running' });
    const ann = await w.session(w.lead);
    const ib = (await w.call('GET', '/api/inbox', { cookie: ann })).json as { work: { active: { id: number; status: string }[]; ended: unknown[] } };
    expect(ib.work.active.map((x) => [x.id, x.status])).toEqual([[id, 'waiting-ci']]);
    expect((await w.tool(w.reporter, 'work_done', { id, progress: 'merged, live', links: [{ url: 'https://dop.example.com', kind: 'live' }] })).data).toMatchObject({ id, status: 'done' });
    const after = (await w.call('GET', '/api/inbox', { cookie: ann })).json as { work: { active: unknown[]; ended: { id: number }[] } };
    expect(after.work.active).toEqual([]);
    expect(after.work.ended.map((x) => x.id)).toEqual([id]);
    const board = (await w.call('GET', '/api/work?status=done&product=dop', { cookie: ann })).json as { items: { id: number }[]; products: string[]; counts: Record<string, number> };
    expect(board).toMatchObject({ items: [{ id }], products: ['dop'], counts: { active: 0, done: 1, all: 1 } });
    expect(((await w.call('GET', '/api/work?status=active', { cookie: ann })).json.items as unknown[]).length).toBe(0);
    expect((await w.call('GET', '/api/work?status=later', { cookie: ann })).status).toBe(400);
    const one = (await w.call('GET', `/api/work/${id}`, { cookie: ann })).json as { history: { status?: string }[] };
    expect(one.history.map((e) => e.status ?? '-')).toEqual(['running', 'waiting-ci', 'done']);
    expect((await w.call('GET', '/api/work/999', { cookie: ann })).status).toBe(404);
    expect((await w.tool(w.reporter, 'list_work', { status: 'all', mine: true })).data.items.map((x) => x.id)).toEqual([id]);
    expect((await w.tool(w.other, 'list_work', { status: 'all', mine: true })).data.items).toEqual([]);
    expect(w.store.auditOf(['work.started', 'work.updated', 'work.done']).map((r) => `${r.kind} ${r.actor}`)).toEqual(['work.started mcp:dev-board', 'work.updated mcp:dev-board', 'work.done mcp:dev-board']);
  }, 30_000);

  it('waiting-owner over MCP needs a reference; the Inbox shows the decision to answer; a person closes a stale item; list_work says stale', async () => {
    const w = await world();
    const refused = await w.tool(w.reporter, 'work_start', { title: 'Mirror', status: 'waiting-owner', progress: 'owner: look at it' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(/waiting-owner needs something the person can act on.*ask_decision/);
    const d = new Decisions({ store: w.store, workspace: 'acme', defaults: () => [] }).ask('mcp:coordinator', { title: 'Publish?', question: 'Publish the mirror now?', options: [{ label: 'Publish', recommended: true }, { label: 'Wait' }] });
    const id = (await w.tool(w.reporter, 'work_start', { title: 'Mirror', key: 'm', status: 'waiting-owner', decision: d.decision.id })).data.item.id;
    const ann = await w.session(w.lead);
    type Item = { id: number; needsOwner?: string; act?: { decision?: { id: number; options: unknown[] } } };
    const ib = (await w.call('GET', '/api/inbox', { cookie: ann })).json as { work: { active: Item[] } };
    expect(ib.work.active[0]).toMatchObject({ id, needsOwner: 'actionable', covered: true, act: { decision: { id: d.decision.id, options: [{ id: '1' }, { id: '2' }] }, proposals: [], approvals: [] } });
    expect((await w.call('GET', '/api/work', { cookie: ann })).json.counts).toMatchObject({ you: 1, stale: 0 });
    // the person answers: nothing is left to decide, the board stops counting it and the reporter hears "stale"
    expect((await w.call('POST', `/api/decisions/${d.decision.id}/answer`, { cookie: ann, body: { option: '1' } })).status).toBe(200);
    expect((await w.call('GET', '/api/work', { cookie: ann })).json.counts).toMatchObject({ you: 0, stale: 1 });
    const listed = (await w.tool(w.reporter, 'list_work', { status: 'waiting' })).data.items as unknown as { id: number; needsOwner: string }[];
    expect(listed).toMatchObject([{ id, needsOwner: 'stale' }]);
    expect((await w.call('POST', `/api/work/${id}/close`, { token: w.reporter, body: {} })).status).toBe(401);
    const closed = await w.call('POST', `/api/work/${id}/close`, { cookie: ann, body: { outcome: 'not-needed', comment: 'published by hand' } });
    expect(closed).toMatchObject({ status: 200, json: { id, status: 'done', progress: 'Not needed by ann: published by hand' } });
    expect((await w.call('POST', `/api/work/${id}/close`, { cookie: ann, body: {} })).status).toBe(409);
    expect((await w.call('POST', '/api/work/999/close', { cookie: ann, body: {} })).status).toBe(404);
    expect((await w.tool(w.reporter, 'list_work', { status: 'done' })).data.items).toMatchObject([{ id, status: 'done', progress: 'Not needed by ann: published by hand' }]);
  }, 30_000);

  it('close and Undo from the board at any open status: a person signed in only (API and MCP tokens 403/401); the reporter still ends its own', async () => {
    const w = await world();
    const run = (await w.tool(w.reporter, 'work_start', { title: 'Nav', key: 'n' })).data.item.id;
    const ci = (await w.tool(w.reporter, 'work_start', { title: 'Docs', key: 'd', status: 'waiting-ci' })).data.item.id;
    const ann = await w.session(w.lead);
    // an API token (the coordinator's, a script's) and an MCP token never close or reopen from here
    expect((await w.call('POST', `/api/work/${run}/close`, { token: w.lead, body: {} })).status).toBe(403);
    expect((await w.call('POST', `/api/work/${run}/close`, { token: w.reporter, body: {} })).status).toBe(401);
    const closed = await w.call('POST', `/api/work/${run}/close`, { cookie: ann, body: { outcome: 'not-needed', comment: 'merged into #12' } });
    expect(closed).toMatchObject({ status: 200, json: { id: run, status: 'done', progress: 'Not needed by ann: merged into #12' } });
    expect(((await w.call('GET', '/api/inbox', { cookie: ann })).json as { work: { ended: { id: number }[] } }).work.ended.map((x) => x.id)).toEqual([run]);
    expect((await w.call('POST', `/api/work/${run}/reopen`, { token: w.lead, body: {} })).status).toBe(403);
    expect((await w.call('POST', `/api/work/${run}/reopen`, { cookie: ann, body: {} })).json).toMatchObject({ id: run, status: 'running' });
    expect((await w.call('POST', `/api/work/${run}/reopen`, { cookie: ann, body: {} })).status).toBe(409);
    expect(w.store.auditOf(['work.closed', 'work.reopened']).map((r) => `${r.kind} ${r.actor}`)).toEqual(['work.closed ann', 'work.reopened ann']);
    expect(w.store.auditOf(['work.closed'])[0]).toMatchObject({ data: { id: run, from: 'running', outcome: 'not-needed', comment: 'merged into #12', reporter: 'mcp:dev-board' } });
    // agents close their own items through MCP as now
    expect((await w.tool(w.reporter, 'work_done', { id: ci, progress: 'merged' })).data).toMatchObject({ id: ci, status: 'done' });
    expect((await w.tool(w.reporter, 'work_update', { id: run, status: 'waiting-ci', progress: 'PR merged' })).data).toMatchObject({ id: run, status: 'waiting-ci' });
  }, 30_000);

  it('the kill switch does not stop a report (it runs nothing)', async () => {
    const w = await world();
    w.store.addDeny('workspace:acme', 'test');
    expect((await w.tool(w.reporter, 'work_start', { title: 'still reported' })).isError).toBe(false);
  });
});
