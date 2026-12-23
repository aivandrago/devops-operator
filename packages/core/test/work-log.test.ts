/**
 * The log of a work item (SPEC §5.16.1): append with redaction, the per-call and per-item limits (rotation), the sweep 30
 * days after the end; over MCP only the reporter's own item, scope work:report only, sampled audit; the dashboard reads
 * it and the event stream says `worklog`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ChatService, Operator, ScriptedModel, WorkBoard, type Runner } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const GH = `ghp_${'A1b2C3d4E5'.repeat(4)}`;

describe('work log: rules', () => {
  const make = () => {
    let t = 1_000_000;
    const store = new SqliteStateStore(':memory:', { now: () => t });
    return { store, tick: (ms: number) => { t += ms; }, now: () => t, w: new WorkBoard({ store, workspace: 'acme', now: () => t }) };
  };

  it('appends lines redacted, cut, without control codes; at never in the future; only by the reporter', () => {
    const { w, store, now } = make();
    const id = w.start('mcp:dev', { title: 'Nav', key: 'nav' }).item.id;
    const r = w.log('mcp:dev', 'nav', [
      { stream: 'step', text: 'Targeted tests' },
      { stream: 'cmd', text: `Push the branch · git push https://bot:${'x'.repeat(12)}@git.example.com/acme/dop.git` },
      { stream: 'out', text: '\x1b[32mexit 0\x1b[0m\r' },
      `token=${'s3cr3t'.repeat(3)} was set`,
      { stream: 'note', text: `use ${GH} now`, at: now() + 3_600_000 },
      { stream: 'note', text: 'y'.repeat(2500) },
      { stream: 'note', text: '-----BEGIN OPENSSH PRIVATE\x20KEY-----' }, { text: 'b3BlbnNzaC1rZXktdjEAAAAA' }, { text: '-----END OPENSSH PRIVATE KEY-----' },
      { text: 'after the key' },
    ]);
    expect(r).toMatchObject({ item: id, added: 10, dropped: 0 });
    const log = w.logOf(id);
    const texts = log.lines.map((l) => l.text);
    expect(log.lines.map((l) => l.stream)).toEqual(['step', 'cmd', 'out', 'note', 'note', 'note', 'note', 'note', 'note', 'note']);
    expect(texts[1]).toMatch(/bot:\[REDACTED:url-password\]@/);
    expect(texts[2]).toBe('exit 0');
    expect(texts[3]).toMatch(/token=\[REDACTED:assignment\]/);
    expect(texts[4]).toBe('use [REDACTED:github-token] now');
    expect(log.lines[4]!.at).toBe(now());
    expect(texts[5]).toHaveLength(2000);
    expect(texts.slice(6, 9)).toEqual(['[REDACTED:private-key]', '[REDACTED:private-key]', '[REDACTED:private-key]']);
    expect(texts[9]).toBe('after the key');
    expect(JSON.stringify(log)).not.toMatch(/s3cr3t|ghp_A1b2|b3BlbnNz|x{12}/);
    expect(w.get(id).lastLog).toMatchObject({ text: 'after the key', stream: 'note' });
    expect(() => w.log('mcp:other', id, ['x'])).toThrow(/only the work it started/);
    expect(() => w.log('mcp:dev', id, [])).toThrow(/a list of 1 to 200/);
    expect(() => w.log('mcp:dev', id, Array.from({ length: 201 }, () => 'x'))).toThrow(/at most 200 a call/);
    expect(() => w.log('mcp:dev', id, [{ stream: 'stderr', text: 'x' }])).toThrow(/stream is one of cmd, out, note, step/);
    expect(() => w.log('mcp:dev', id, [{ text: 5 }])).toThrow(/text a string/);
    expect(() => w.log('mcp:dev', 999, ['x'])).toThrow(/no work item 999/);
    // after: only newer lines
    expect(w.logOf(id, { after: log.lines[7]!.seq }).lines.map((l) => l.text)).toEqual(['[REDACTED:private-key]', 'after the key']);
    expect(store.workLogHeads(0)).toEqual([{ item: id, seq: log.last }]);
  });

  it('keeps the newest 5,000 lines and 2 MB of an item; other items keep theirs', () => {
    const { w } = make();
    const a = w.start('mcp:dev', { title: 'A' }).item.id;
    const b = w.start('mcp:dev', { title: 'B' }).item.id;
    w.log('mcp:dev', b, ['b1']);
    let dropped = 0;
    for (let k = 0; k < 26; k++) dropped += w.log('mcp:dev', a, Array.from({ length: 200 }, (_, i) => `line ${k * 200 + i}`)).dropped;
    const la = w.logOf(a);
    expect(la.total).toBe(5000);
    expect(dropped).toBe(200);
    expect(la.lines[0]!.text).toBe('line 200');
    expect(la.lines.at(-1)!.text).toBe('line 5199');
    // bytes: 2,000-character lines; 2 MB holds about a thousand of them
    for (let k = 0; k < 6; k++) w.log('mcp:dev', a, Array.from({ length: 200 }, (_, i) => `${k}.${i} ${'z'.repeat(1990)}`));
    const big = w.logOf(a);
    expect(big.total).toBeLessThan(1100);
    expect(big.total).toBeGreaterThan(900);
    expect(big.lines.at(-1)!.text.startsWith('5.199 ')).toBe(true);
    expect(w.logOf(b).lines.map((l) => l.text)).toEqual(['b1']);
  });

  it('the sweep deletes a log 30 days after its item ended, not before; a running item keeps it', () => {
    const { w, store, tick } = make();
    const a = w.start('mcp:dev', { title: 'A' }).item.id;
    const b = w.start('mcp:dev', { title: 'B' }).item.id;
    w.log('mcp:dev', a, ['a']); w.log('mcp:dev', b, ['b']);
    w.done('mcp:dev', a, {});
    tick(29 * 86_400_000);
    store.sweep();
    expect(w.logOf(a).total).toBe(1);
    tick(2 * 86_400_000);
    store.sweep();
    expect(w.logOf(a).total).toBe(0);
    expect(w.logOf(b).total).toBe(1);
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-worklog-'));
  const store = new SqliteStateStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(EXAMPLES);
  const op = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }), costUsd: 0 }), workspace: 'acme', runner, owner: 'work-log-test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const lead = tokens.add('ann', ['platform-lead']);
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const reporter = mcpTokens.add('dev-board', ['scope:work:report'], 'dopmcp_');
  const other = mcpTokens.add('other', ['scope:work:report'], 'dopmcp_');
  const reader = mcpTokens.add('claude', ['scope:tasks:read'], 'dopmcp_');
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, mcpTokens, pollMs: 20 });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const get = async (path: string, token: string) => { const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } }); return { status: r.status, json: await r.json().catch(() => null) as Record<string, unknown> }; };
  let n = 0;
  const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
    const res = ((await r.json()) as { result: { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> } }).result;
    return { isError: !!res.isError, text: res.content[0]!.text, data: res.structuredContent as Record<string, unknown> & { item: { id: number } } };
  };
  return { store, base, lead, reporter, other, reader, get, tool };
}

describe('work log over MCP, the API and the event stream', () => {
  it('work_log: scope work:report only, the reporter\'s own item only, sampled audit; GET /api/work/<id>/log; worklog event', async () => {
    const w = await world();
    const id = (await w.tool(w.reporter, 'work_start', { title: 'Nav', key: 'nav' })).data.item.id;
    expect((await w.tool(w.reader, 'work_log', { key: 'nav', lines: ['x'] })).text).toMatch(/lacks the scope work:report/);
    expect((await w.tool(w.other, 'work_log', { id, lines: ['x'] })).text).toMatch(/only the work it started/);
    // another reporter's key is its own namespace: no such item for it
    expect((await w.tool(w.other, 'work_log', { key: 'nav', lines: ['x'] })).text).toMatch(/no work item nav/);
    // the event stream, opened before the lines arrive
    const ac = new AbortController();
    const sse = await fetch(`${w.base}/api/events`, { headers: { Authorization: `Bearer ${w.lead}` }, signal: ac.signal });
    const reader = sse.body!.getReader();
    let got = '';
    const seen = (async () => { const dec = new TextDecoder(); for (;;) { const { value, done } = await reader.read(); if (done) return; got += dec.decode(value); if (/event: worklog/.test(got)) return; } })();
    await new Promise((r) => setTimeout(r, 60));
    const r1 = await w.tool(w.reporter, 'work_log', { key: 'nav', lines: [{ stream: 'step', text: 'Build' }, { stream: 'cmd', text: `Build · npm run build TOKEN=${'q'.repeat(20)}` }] });
    expect(r1).toMatchObject({ isError: false, data: { item: id, added: 2 } });
    await Promise.race([seen, new Promise((r) => setTimeout(r, 3000))]);
    ac.abort();
    expect(got).toMatch(/event: worklog\ndata: \{"item":\d+,"seq":\d+,"last":\{"at":\d+,"stream":"cmd","text":"Build · npm run build TOKEN=\[REDACTED:assignment\]"\}\}/);
    for (let i = 0; i < 4; i++) await w.tool(w.reporter, 'work_log', { id, lines: [`n${i}`] });
    const log = await w.get(`/api/work/${id}/log`, w.lead);
    expect(log.status).toBe(200);
    expect((log.json.lines as { text: string }[]).map((l) => l.text)).toEqual(['Build', 'Build · npm run build TOKEN=[REDACTED:assignment]', 'n0', 'n1', 'n2', 'n3']);
    expect(log.json).toMatchObject({ item: id, total: 6, cap: 5000 });
    const after = (log.json.lines as { seq: number }[])[3]!.seq;
    expect(((await w.get(`/api/work/${id}/log?after=${after}`, w.lead)).json.lines as { text: string }[]).map((l) => l.text)).toEqual(['n2', 'n3']);
    expect((await w.get(`/api/work/${id}/log?after=-1`, w.lead)).status).toBe(400);
    expect((await w.get('/api/work/999/log', w.lead)).status).toBe(404);
    // an MCP token is no dashboard token
    expect((await w.get(`/api/work/${id}/log`, w.reporter)).status).toBe(401);
    // the list shows the newest line on every item
    const items = (await w.get('/api/work?status=all', w.lead)).json.items as { id: number; lastLog?: { text: string } }[];
    expect(items.find((x) => x.id === id)!.lastLog).toMatchObject({ text: 'n3' });
    // five successful calls, one audit row (sampled); the refusals are each audited
    const audit = w.store.auditOf(['mcp.call']).filter((r) => (r.data as { tool?: string }).tool === 'work_log');
    expect(audit.filter((r) => (r.data as { outcome: string }).outcome === 'ok')).toHaveLength(1);
    expect(audit.filter((r) => (r.data as { outcome: string }).outcome !== 'ok')).toHaveLength(3);
  }, 30_000);
});

describe('messages to the reporter of a work item (SPEC §5.16.2)', () => {
  it('a person writes in the item\'s chat: stored on the item (history, Terminal, audit), no model call, nothing approved; the reporter reads it', async () => {
    const store = new SqliteStateStore(':memory:');
    let calls = 0;
    const model = new ScriptedModel({ structured: {}, agent: () => { calls++; return { calls: [], text: 'model answer' }; } });
    // no chat agent in this catalogue: a work item's chat still takes the message
    const chat = new ChatService({ store, workspace: 'acme', catalogue: () => loadCatalogue(join(EXAMPLES, '../sandbox')), model });
    const w = new WorkBoard({ store, workspace: 'acme' });
    const item = w.start('mcp:coordinator', { title: 'Mirror the site', key: 'mirror' }).item;
    const { id } = chat.ask('ann', 'go, publish it', undefined, `work:${item.id}`);
    const msgs = store.chatMessages('acme', id);
    expect(msgs.map((m) => m.role)).toEqual(['person', 'agent']);
    expect(msgs[1]!.text).toMatch(/^Sent to the agent working on this \(work item \d+, message 1\).*not an approval: decisions and approvals stay buttons\.$/);
    expect(calls).toBe(0);
    const got = w.messages('mcp:coordinator', 'mirror');
    expect(got).toMatchObject({ item: item.id, last: 1, messages: [{ id: 1, by: 'ann', text: 'go, publish it' }] });
    expect(w.messages('mcp:coordinator', 'mirror', 1).messages).toEqual([]);
    expect(() => w.messages('mcp:other', item.id)).toThrow(/only the work it started/);
    expect(w.get(item.id).history!.at(-1)).toMatchObject({ by: 'ann', progress: 'Message from ann: go, publish it' });
    expect(w.get(item.id).progress).toBeUndefined();
    expect(w.logOf(item.id).lines.at(-1)).toMatchObject({ stream: 'note', text: 'note from ann: go, publish it' });
    expect(store.auditOf(['work.message'])[0]).toMatchObject({ actor: 'ann', data: { id: item.id, reporter: 'mcp:coordinator', message: 1 } });
    // a message is redacted before it is kept (a secret pasted in the chat itself is refused there already)
    expect(w.message('ann', item.id, `use password=${'q'.repeat(10)}`).text).toBe('use password=[REDACTED:assignment]');
    // a seat never writes as a person; an item that is not there says so in the chat
    expect(() => w.message('mcp:coordinator', item.id, 'x')).toThrow(/may not send a message/);
    expect(() => chat.ask('ann', 'hello', undefined, 'work:999')).toThrow(/no such work/);
  });

  it('work_messages over MCP: scope work:report, own items only, since', async () => {
    const w = await world();
    const id = (await w.tool(w.reporter, 'work_start', { title: 'Nav', key: 'nav' })).data.item.id;
    new WorkBoard({ store: w.store, workspace: 'acme' }).message('ann', id, 'go');
    expect((await w.tool(w.reader, 'work_messages', { key: 'nav' })).text).toMatch(/lacks the scope work:report/);
    expect((await w.tool(w.other, 'work_messages', { id })).text).toMatch(/only the work it started/);
    const r = await w.tool(w.reporter, 'work_messages', { key: 'nav' });
    expect(r.data).toMatchObject({ item: id, last: 1, messages: [{ id: 1, by: 'ann', text: 'go' }] });
    expect((await w.tool(w.reporter, 'work_messages', { key: 'nav', since: 1 })).data).toMatchObject({ messages: [], last: 1 });
  }, 30_000);
});
