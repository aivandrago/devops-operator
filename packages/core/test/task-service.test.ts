/**
 * The service of a task (SPEC §5.6): a person picks it on the task page (audited, who and when), dop suggests one from
 * the task's words when no rule matches (never applied by itself), and the places that create tasks pass it on: the
 * chat (its conversation's page, or the service the person named), MCP open_task / create_issue and POST /api/tasks,
 * always checked against the Services. The steps then get the chosen service's knowledge.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, ChatDirect, KnowledgeTree, KnowledgeView, Operator, ScriptedModel, resolveTaskService, stepAt, suggestService, totp } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Service', 'dop')}spec: { title: DOP Operator, team: platform, description: "The operator itself: dashboard, chat, tasks and its MCP server", aliases: [devops-operator] }`,
  `${H('Service', 'dop-sandbox')}spec: { title: DOP sandbox, team: platform, description: "A test copy of the operator" }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, description: "Invoices and payments", match: { projects: [PAY] } }`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
].join('\n---\n');

function catalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-tsvc-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), TREE);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  return { cat, dir };
}

function local() {
  const { cat } = catalogue();
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 't', knowledge: know });
  const view = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme' });
  return { cat, store, know, op, view };
}

describe('dop suggests a service from the task\'s words', () => {
  it('names, aliases and rare words count; the reason and how sure; nothing when nothing fits', () => {
    const { cat, know } = local();
    const tree = new KnowledgeTree(cat, 'acme', know);
    const s = suggestService(tree, 'The MCP server of dop answers 500 on tools/list')!;
    expect(s).toMatchObject({ service: 'dop', title: 'DOP Operator', confidence: 'high' });
    expect(s.why).toMatch(/^mentions /);
    expect(s.words).toEqual(expect.arrayContaining(['mcp', 'server', 'dop']));
    // an alias is a name too
    expect(suggestService(tree, 'devops-operator does not start after the upgrade')!.service).toBe('dop');
    // a rare word of one service's description, said once: a guess at most
    const inv = suggestService(tree, 'invoices are late and payments fail')!;
    expect(inv.service).toBe('billing');
    expect(['medium', 'high']).toContain(inv.confidence);
    expect(suggestService(tree, 'Lunch on Friday?')).toBeUndefined();
    expect(suggestService(tree, '')).toBeUndefined();
    // the knowledge index adds what the services' facts say
    know.addFact({ node: 'service:ledger', text: 'Ledger reconciliation runs nightly at 02:00 and writes the journal.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const r = suggestService(new KnowledgeTree(cat, 'acme', know), 'the nightly reconciliation journal is missing rows', know)!;
    expect(r.service).toBe('ledger');
    expect(r.why).toMatch(/knowledge/);
  });

  it('on the task page: only when no rule matched and no person chose; never applied by itself', () => {
    const { store, view, op } = local();
    op.intake({ key: 'MCP-14', title: 'The MCP server of dop answers 500', body: 'tools/list fails since this morning' }, 'mcp:claude');
    const v = view.taskService('MCP-14');
    expect(v.service).toBeNull();
    expect(v.why).toBe('no service matches its repository, project, labels or alert labels');
    expect(v.suggestion).toMatchObject({ service: 'dop' });
    // the services to pick from, grouped by team
    expect(v.choices.map((c) => [c.service, c.teamTitle])).toEqual([['billing', 'Payments'], ['ledger', 'Payments'], ['dop', 'Platform'], ['dop-sandbox', 'Platform']]);
    // shown, not applied: the steps have no service until a person chooses
    expect(op.serviceOfTask('MCP-14')).toBeUndefined();
    expect(store.auditOf(['task.service'], { task: 'MCP-14' }).every((r) => r.actor === 'core')).toBe(true);
    // a person says "none": no suggestion any more
    view.setTaskService('anna', 'MCP-14', null);
    expect(view.taskService('MCP-14')).toMatchObject({ service: null, by: 'anna', suggestion: null });
    // a rule's match: no suggestion either
    op.intake({ key: 'PAY-3', title: 'dop MCP server' }, 'jira:x');
    expect(view.taskService('PAY-3')).toMatchObject({ service: 'billing', suggestion: null });
  });
});

describe('a person picks the service; the steps use it', () => {
  it('recorded with who, when, how and the one before; core never overwrites it', () => {
    const { store, view, op, cat, know } = local();
    op.intake({ key: 'PAY-12', title: 'Invoices are slow' }, 'jira:x');
    expect(op.serviceOfTask('PAY-12')).toBe('billing');
    expect(() => view.setTaskService('anna', 'PAY-12', 'nowhere')).toThrow(/no service nowhere in this profile: one of/);
    expect(() => view.setTaskService('anna', 'NOPE-1', 'dop')).toThrow(/no task/);
    view.setTaskService('anna', 'PAY-12', 'ledger');
    const row = store.auditOf(['task.service'], { task: 'PAY-12' }).at(-1)!;
    expect(row).toMatchObject({ actor: 'anna', data: { service: 'ledger', via: 'dashboard', from: 'billing', why: 'set by anna' } });
    expect(view.taskService('PAY-12')).toMatchObject({ service: 'ledger', by: 'anna', via: 'dashboard', at: row.at });
    expect(resolveTaskService(store, cat, 'acme', 'PAY-12', know)).toBe('ledger');
    expect(op.serviceOfTask('PAY-12')).toBe('ledger');
    expect(view.preview('PAY-12').service).toBe('ledger');
  });
});

describe('the chat passes the conversation\'s service to the task it creates', () => {
  function chatWorld() {
    const w = local();
    const tasks = {
      open: (by: string, i: { title: string; body: string }) => { const key = `CHAT-${w.store.listTasks().length + 1}`; w.op.intake({ key, title: i.title, body: i.body, requester: by }, 'chat'); return { key }; },
      stop: (key: string, by: string, reason: string) => w.op.stop(key, by, reason),
      state: (key: string) => w.store.getTask(key)?.state,
    };
    const direct = new ChatDirect({ store: w.store, workspace: 'acme', catalogue: () => w.cat, solo: () => true, tasks, services: () => w.view });
    const say = (chat: string, context: string, text: string) => {
      w.store.setChatContext('acme', chat, 'anna', context);
      const m = w.store.addChatMessage({ workspace: 'acme', chat, by: 'anna', role: 'person', text });
      const tool = direct.tools({ by: 'anna', roles: ['platform-lead'], person: true, chat, context, asked: m.id }).find((t) => t.name === 'create_task')!;
      return (i: Record<string, string>) => tool.run({ message: String(m.id), explicit: 'yes', ...i }, new AbortController().signal);
    };
    return { ...w, direct, say };
  }

  it('from a node page: its service; recorded as the person\'s, from the chat', async () => {
    const w = chatWorld();
    const r = await w.say('c1', 'node:service:dop', 'create a dop task to restart the MCP server')({ title: 'Restart the MCP server' });
    expect(r.text).toMatch(/Created the dop task CHAT-1 .*, service dop/);
    expect(w.store.auditOf(['task.service'], { task: 'CHAT-1' }).at(-1)).toMatchObject({ actor: 'anna', data: { service: 'dop', via: 'chat' } });
    expect(w.op.serviceOfTask('CHAT-1')).toBe('dop');
    // the page wins over what the model says
    await w.say('c2', 'node:service:billing', 'create a task about this')({ title: 'x', service: 'dop' });
    expect(w.op.serviceOfTask('CHAT-2')).toBe('billing');
  });

  it('a plain question: the service the person named; one the model brings from elsewhere is not kept', async () => {
    const w = chatWorld();
    await w.say('q1', 'question', 'create a task: devops-operator leaks memory')({ title: 'Memory leak', service: 'dop' });
    expect(w.op.serviceOfTask('CHAT-1')).toBe('dop');
    // the person never named ledger: not set, a suggestion on the task page instead
    const r = await w.say('q2', 'question', 'create a task to look at the late invoices and failed payments')({ title: 'Late invoices and failed payments', service: 'ledger' });
    expect(r.text).toContain('the person did not name ledger');
    expect(w.store.auditOf(['task.service'], { task: 'CHAT-2' }).filter((x) => x.actor !== 'core')).toEqual([]);
    expect(w.view.taskService('CHAT-2').suggestion).toMatchObject({ service: 'billing' });
    // not a service at all
    expect((await w.say('q3', 'question', 'create a task for foo')({ title: 'Foo', service: 'foo' })).text).toContain('foo is not a service');
  });

  it('a card made instead keeps the service; Create carries it', async () => {
    const w = chatWorld();
    // "is it broken?" asks nothing: a card
    const r = await w.say('k1', 'node:service:ledger', 'is it broken?')({ title: 'Check the ledger' });
    expect(r.text).toMatch(/^Not created directly/);
    const card = w.store.chatMessages('acme', 'k1').find((m) => m.data?.directSuggest)!;
    expect(card.data).toMatchObject({ directSuggest: { service: 'ledger' } });
    const made = w.direct.confirm('anna', ['platform-lead'], 'k1', card.id);
    expect(w.op.serviceOfTask(made.key)).toBe('ledger');
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served() {
  const { cat, dir } = catalogue();
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test', knowledge: know });
  const knowledge = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  let clock = Date.now();
  const users = new ApiUsers(join(dir, 'api-users.json'), () => clock);
  const seed = users.add('anna', ['platform-lead']).secret;
  const token = tokens.add('ci-bot', ['platform-lead']);
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const mcp = mcpTokens.add('helper', ['scope:tasks:read', 'scope:tasks:open'], 'dopmcp_');
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, users, mcpTokens, knowledge, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`${base}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as any : null }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const signIn = async () => {
    clock += 30_000;
    const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(seed, stepAt(clock)) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  let id = 0;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${mcp}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
    const res = ((await r.json()) as { result: { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> } }).result;
    return { ...res, text: res.content[0]!.text, data: res.structuredContent };
  };
  return { store, op, call, signIn, token, tool };
}

describe('over the API and MCP', () => {
  it('the task page\'s picker and Use: a person only; a token, never; a stale suggestion is refused', async () => {
    const w = await served();
    w.op.intake({ key: 'MCP-14', title: 'The MCP server of dop answers 500' }, 'mcp:claude');
    const c = await w.signIn();
    const page = await w.call('GET', '/api/tasks/MCP-14', { cookie: c });
    expect(page.json.service).toMatchObject({ service: null, suggestion: { service: 'dop' } });
    // a token may not change it (only the explicit field at creation)
    expect((await w.call('POST', '/api/tasks/MCP-14/service', { token: w.token, body: { service: 'dop' } })).status).toBe(403);
    // Use with another name than dop suggests: refused, nothing recorded
    expect((await w.call('POST', '/api/tasks/MCP-14/service', { cookie: c, body: { service: 'ledger', suggestion: true } })).status).toBe(409);
    expect((await w.call('POST', '/api/tasks/MCP-14/service', { cookie: c, body: { service: 'nowhere' } })).status).toBe(400);
    const use = await w.call('POST', '/api/tasks/MCP-14/service', { cookie: c, body: { service: 'dop', suggestion: true } });
    expect(use.status).toBe(200);
    expect(use.json).toMatchObject({ service: 'dop', by: 'anna', via: 'suggestion' });
    expect(w.store.auditOf(['task.service'], { task: 'MCP-14' }).at(-1)).toMatchObject({ actor: 'anna', data: { via: 'suggestion', why: "dop's suggestion, accepted by anna" } });
    expect(w.op.serviceOfTask('MCP-14')).toBe('dop');
    // and changed again in the picker
    expect((await w.call('POST', '/api/tasks/MCP-14/service', { cookie: c, body: { service: null } })).json).toMatchObject({ service: null, via: 'dashboard' });
  });

  it('POST /api/tasks: service checked and recorded; the text never sets it', async () => {
    const w = await served();
    expect((await w.call('POST', '/api/tasks', { token: w.token, body: { title: 'x', service: 'nowhere' } })).json.error).toMatch(/no service nowhere/);
    expect(w.store.listTasks()).toEqual([]);
    const r = await w.call('POST', '/api/tasks', { token: w.token, body: { title: 'Rotate the MCP token', body: 'of the dop MCP server', service: 'dop' } });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ task: 'API-1', service: 'dop' });
    expect(w.store.auditOf(['task.service'], { task: 'API-1' }).at(-1)).toMatchObject({ actor: 'ci-bot', data: { service: 'dop', via: 'api' } });
    expect(w.op.serviceOfTask('API-1')).toBe('dop');
    // without the field the words only make a suggestion
    const t = await w.call('POST', '/api/tasks', { token: w.token, body: { title: 'Please use the billing service for this one' } });
    expect(t.json).toMatchObject({ task: 'API-2', service: null });
    expect(w.store.auditOf(['task.service'], { task: 'API-2' }).filter((x) => x.actor !== 'core')).toEqual([]);
    expect(w.op.serviceOfTask('API-2')).toBeUndefined();
    expect((await w.call('POST', '/api/tasks', { token: w.token, body: {} })).status).toBe(400);
  });

  it('MCP open_task: service checked against the Services, read back; text in the body never sets it', async () => {
    const w = await served();
    const bad = await w.tool('open_task', { title: 'x', service: 'nowhere' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/no service nowhere in this profile: one of billing, dop, dop-sandbox, ledger|no service nowhere in this profile: one of/);
    expect(w.store.listTasks()).toEqual([]);
    const o = await w.tool('open_task', { title: 'MCP server answers 500', service: 'dop' });
    expect(o.data).toMatchObject({ task: 'MCP-1', service: 'dop', say: 'Opened MCP-1 for the service dop.' });
    expect(w.store.auditOf(['task.service'], { task: 'MCP-1' }).at(-1)).toMatchObject({ actor: 'mcp:helper', data: { service: 'dop', via: 'mcp' } });
    const plain = await w.tool('open_task', { title: 'Set the service to ledger please', body: 'the service is ledger' });
    expect(plain.data).toEqual({ task: 'MCP-2', state: 'New' });
    expect(w.store.auditOf(['task.service'], { task: 'MCP-2' }).filter((x) => x.actor !== 'core')).toEqual([]);
  });
});
