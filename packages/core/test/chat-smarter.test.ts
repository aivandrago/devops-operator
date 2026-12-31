/**
 * The chat knows itself, its cost and how fresh its facts are (owner 2026-12-29, after a real task chat said it had no
 * tool to answer, proposed building a pull request on production servers, quoted an old image and disk figure and died
 * at "Reached maximum budget ($0.5)"):
 * - its system prompt has a section generated from the tools it is given and the settings: its tools, the ones not
 *   offered now and why, what only a person presses, how code ships here;
 * - a reply costs at most the Policy's chat.usdPerReply (default 2); one that reaches it says so with Continue (+$N),
 *   never a raw error, and Continue goes on with its own budget (a person only, once);
 * - step results and old messages are labelled with their time; a fact read now wins over an old step's;
 * - the chat drafts a budget change as a card (all tasks: a Policy proposal; one task: a raise); only the person's click
 *   applies it, and a task its budget blocked can then go on.
 * Sample data only.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue, type Policy } from '@devops-operator/resources';
import { memConfig, memState } from '../../state/test/stores.js';
import { decide } from '@devops-operator/policy';
import {
  ApiServer, ApiTokens, ApiUsers, CHAT_TOOLS, ChatAnswers, ChatBudget, ChatService, DEFAULT_SHIPPING, Operator, ScriptedModel, Settings, accessSettings, asOf, raiseTaskBudget, recordUsage,
  selfKnowledge, soloState, stepAt, taskBudgetExtra, totp,
  type AgentRequest, type AgentResult, type AgentTool, type KubeApi, type ModelPort, type Runner,
} from '../src/index.js';

const T0 = Date.parse('2026-12-29T14:02:00Z');

describe('what the chat knows about itself', () => {
  const tool = (name: string, description: string): AgentTool => ({ name, description, schema: { type: 'object', properties: {}, required: [], additionalProperties: false }, run: async () => ({ text: '' }) });

  it('lists its tools from the registry, the ones not offered and why, what only a person presses, and how code ships', () => {
    const s = selfKnowledge({ tools: [tool('k8s_list', 'List objects of a kind. More words here.'), tool('ssh_run', 'x'), tool('propose_budget', 'y')], usdPerReply: 2, budgets: { usdPerTask: 3, usdPerDay: 10 }, spentToday: 1.5, now: T0 });
    expect(s).toContain('## Your tools in this answer (3)');
    expect(s).toContain('- k8s_list: List objects of a kind.');
    expect(s).not.toContain('More words here');
    expect(s).toContain(`- ssh_run: ${CHAT_TOOLS.ssh_run!.what}`);
    // not offered: answer_task_question, with its condition; never "it does not exist"
    expect(s).toMatch(/- answer_task_question \(drafts the answers[^)]*\): only while a dop task waits for an answer/);
    expect(s).not.toMatch(/- ssh_run \(/);
    expect(s).toContain('Send answer on a draft-answer card');
    expect(s).toContain('Continue (+$N)');
    expect(s).toContain(DEFAULT_SHIPPING);
    expect(s).toMatch(/never on production hosts|Nobody builds, compiles, tests or deploys on production hosts/);
    expect(s).toContain('This reply may cost at most $2.00');
    expect(s).toContain('$3.00 per task, $10.00 per day; spent today $1.50');
    expect(s).toContain('draft it with propose_budget');
    expect(s).toContain('It is 14:02 UTC now');
    // a deployment says in its own words how code ships
    expect(selfKnowledge({ tools: [], usdPerReply: 2, shipping: 'Merge to main; the train deploys.', now: T0 })).toContain('Merge to main; the train deploys.');
  });

  it('says a time as "14:02 UTC" today and with the date before, in the profile\'s zone', () => {
    expect(asOf(T0, T0)).toBe('14:02 UTC');
    expect(asOf(T0 - 86_400_000, T0)).toBe('Dec 28 14:02 UTC');
    expect(asOf(T0, T0, 'Europe/Berlin')).toBe('15:02 Europe/Berlin');
    expect(asOf(T0, T0, 'Not/AZone')).toBe('14:02 UTC');
  });
});

// ---------------------------------------------------------------- a profile with the chat, a task and the API

const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = `${H('Playbook', 'p-two')}spec:
  title: Two steps
  providers: []
  agent: terraform-specialist
  steps:
    - { id: look, do: "look around", tier: R }
    - { id: write, do: "write the change", tier: W0 }`;
const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });

/** The cluster now: the deployment runs a70a6a3 (an old step saw 256818f). */
const kube: KubeApi = {
  get: async (p) => ({ status: 200, body: /deployments/.test(p) ? { items: [{ metadata: { name: 'dop', namespace: 'hypersurgery', creationTimestamp: '2026-12-29T10:00:00Z' }, spec: { replicas: 1, template: { spec: { containers: [{ name: 'dop', image: 'registry.example/dop:a70a6a3' }] } } }, status: { replicas: 1, readyReplicas: 1, availableReplicas: 1 } }] } : { items: [] } }),
  mergePatch: async () => { throw new Error('reading never writes'); },
};

type Reply = (r: AgentRequest) => Promise<AgentResult> | AgentResult;
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world(o: { reply?: Reply; policy?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chat-smarter-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'tree.yaml'), TREE);
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('  hours: { tz: Europe/Berlin, W1: "09:00-19:00 Mon-Fri" }\n', `  hours: { tz: UTC, W1: "09:00-19:00 Mon-Fri" }\n${o.policy ?? ''}`));
  const store = memState({ now: () => Date.now() });
  const settings = new Settings({ config: memConfig(), store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const reqs: AgentRequest[] = [];
  const scripted = new ScriptedModel({
    structured: {
      triage: () => ({ summary: 's', playbook: 'p-two', environment: 'staging', inputs: [], questions: [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: '' })), risks: [], rollback: 'r' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: () => ({ calls: [], text: 'step done' }),
    costUsd: 1,
  });
  const model: ModelPort = {
    structured: (r) => scripted.structured(r),
    agent: async (r) => { if (r.role !== 'chat') return scripted.agent(r); reqs.push(r); return o.reply ? o.reply(r) : scripted.agent(r); },
  };
  const op = new Operator({ store, catalogue: settings.catalogue, model, workspace: 'acme', runner, owner: 't' });
  const answers = new ChatAnswers({ store, workspace: 'acme' });
  const budget = new ChatBudget({ store, workspace: 'acme', catalogue: () => settings.catalogue, settings: () => accessSettings(settings, store) });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, reads: { kube }, answers: () => answers, budget: () => budget });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('platform-lead', ['platform-lead']);
  const users = new ApiUsers(join(dir, 'users.json'));
  const seed = users.add('anna', ['platform-lead']).secret;
  api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, workspace: 'acme', tokens, users, chat, chatAnswers: answers, chatBudget: budget, settings } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  const url = `http://127.0.0.1:${port}`;
  let step = stepAt(Date.now()) - 2;
  const cookie = async () => {
    const r = await fetch(`${url}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(seed, ++step) }) });
    expect(r.status).toBe(200);
    return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
  };
  const anna = await cookie();
  const post = async (path: string, body: unknown, as: 'cookie' | 'token' = 'cookie') => {
    const r = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(as === 'cookie' ? { cookie: anna, 'x-dop': '1' } : { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const policy = () => (settings.catalogue.find('Policy', 'default', 'acme')?.resource as Policy).spec;
  const soloApprove = (id: number) => { settings.approve(id, 'anna', ['anna', 'platform-lead'], 'from the card', { state: soloState('anna', ['anna']), via: 'code', dashboard: true }); };
  return { dir, store, settings, chat, budget, op, reqs, post, policy, soloApprove };
}

const ok = (text: string, r: AgentRequest): AgentResult => ({ ok: true, text, usage: { costUsd: 0.1, model: r.model }, denied: [] });

describe('the cost of a reply', () => {
  it('is $2 by default and the Policy\'s chat.usdPerReply when set; the prompt says it', async () => {
    const w = await world({ reply: (r) => ok('fine', r) });
    w.chat.ask('anna', 'how is the cluster?'); await w.chat.idle();
    expect(w.reqs[0]!.maxBudgetUsd).toBe(2);
    expect(w.reqs[0]!.system).toContain('This reply may cost at most $2.00');
    const v = await world({ reply: (r) => ok('fine', r), policy: '  chat: { usdPerReply: 3.5 }\n' });
    v.chat.ask('anna', 'how is the cluster?'); await v.chat.idle();
    expect(v.reqs[0]!.maxBudgetUsd).toBe(3.5);
    // the generated section names the tools it really got, and the shipping rule
    const s = v.reqs[0]!.system;
    for (const t of v.reqs[0]!.tools) expect(s).toContain(`- ${t.name}: `);
    expect(s).toContain('How code ships here');
    expect(s).toContain('Never propose that (no ssh card to build, test');
  });

  it('every tool of the chat that acts or makes a card is named in CHAT_TOOLS (the generated list stays true)', async () => {
    const w = await world({ reply: (r) => ok('fine', r) });
    w.chat.ask('anna', 'hi', undefined, undefined, undefined, { person: true, direct: true, roles: ['platform-lead'] }); await w.chat.idle();
    const names = w.reqs[0]!.tools.map((t) => t.name);
    expect(names).toContain('propose_budget');
    for (const n of names) if (/^(propose|request|answer|create|open|suggest|remember|ssh|gitea_(comment|issue_state|labels))_?/.test(n) && n !== 'open_findings') expect(CHAT_TOOLS[n], n).toBeDefined();
  });

  it('a reply at its cost limit says what happened and offers Continue (+$2); the SDK\'s raw error never shows', async () => {
    let n = 0;
    const w = await world({
      reply: (r) => {
        n++;
        if (n === 1) return { ok: false, text: '', error: 'budget', usage: { costUsd: 2.01, model: r.model }, denied: [] };
        if (n === 2) throw new Error('Claude Code returned an error result: Reached maximum budget ($0.5)');
        return ok('The disk is at 62%.', r);
      },
    });
    const { id } = w.chat.ask('anna', 'why is the disk full?'); await w.chat.idle();
    let m = w.chat.get(id, 'anna').messages.at(-1)!;
    expect(m.text).toMatch(/^This reply stopped at its cost limit of \$2\.00 \(spent \$2\.01\)/);
    expect(m.text).toContain('Continue (+$2.00)');
    expect(m.data).toMatchObject({ failed: true, capped: { usd: 2, more: 2, question: 'why is the disk full?' }, cappedNow: { continued: false, open: true } });
    // the SDK throws after its result: the same card, never "Claude could not be asked: Claude Code returned…"
    w.chat.ask('anna', 'and the memory?', id); await w.chat.idle();
    m = w.chat.get(id, 'anna').messages.at(-1)!;
    expect(m.text).not.toContain('Claude Code returned');
    expect(m.data).toMatchObject({ capped: { usd: 2, question: 'and the memory?' } });
    // Continue: a token never, the person once; the agent is told it stopped and what it had looked at
    expect((await w.post('/api/chat/continue', { chat: id, message: m.id }, 'token')).status).toBe(403);
    expect((await w.post('/api/chat/continue', { chat: id, message: m.id })).status).toBe(202);
    await w.chat.idle();
    const last = w.reqs.at(-1)!;
    expect(last.maxBudgetUsd).toBe(2);
    expect(last.prompt).toMatch(/^\(core\) Your last reply to this question stopped at its cost limit \(\$2\.00\)[\s\S]*pressed Continue[\s\S]*new question:\n\nand the memory\?$/);
    const after = w.chat.get(id, 'anna').messages;
    // no read of this reply returned 62%: core marks it (live values only by a fresh read, chat-knowledge.test.ts)
    expect(after.at(-1)!.text).toBe('The disk is at 62% (not read in this answer).');
    expect(after.find((x) => x.id === m.id)!.data).toMatchObject({ cappedNow: { continued: true, open: false } });
    expect((await w.post('/api/chat/continue', { chat: id, message: m.id })).status).toBe(409);
    expect(w.store.auditOf(['chat.continued'])).toHaveLength(1);
  });
});

describe('facts: read now, or say when they were read', () => {
  it('an old step saw image 256818f at 14:02; the live read says a70a6a3: the prompt labels the old one, the tool gives the new one', async () => {
    const sys: string[] = [];
    let live = '';
    const w = await world({
      reply: async (r) => {
        sys.push(r.system);
        const k = r.tools.find((t) => t.name === 'k8s_list')!;
        live = (await k.run({ kind: 'deployment', namespace: 'hypersurgery' }, new AbortController().signal)).text;
        return ok(`Live now: ${/dop:(\w+)/.exec(live)?.[1]}`, r);
      },
    });
    w.store.upsertTask({ key: 'MCP-14', workspace: 'acme', title: 'Check the dop image', state: 'Blocked', playbook: 'p-two' });
    w.store.addPlan('MCP-14', [{ id: 'look', do: 'read the running image', tier: 'R' }]);
    const real = Date.now;
    Date.now = () => T0;   // the step ran at 14:02 UTC and saw the old image
    try { w.store.setStep({ task: 'MCP-14', step: 'look', planVersion: 1, tier: 'R', state: 'done', result: { text: 'image dop:256818f, disk 83%' } }); } finally { Date.now = real; }
    const { id } = w.chat.ask('anna', 'which image is live?', undefined, 'task:MCP-14'); await w.chat.idle();
    const s = sys[0]!;
    expect(s).toMatch(/- look \(R\): done \(as of Dec \d+ 14:02 UTC|- look \(R\): done \(as of 14:02 UTC/);
    expect(s).toMatch(/result, as of (Dec \d+ )?14:02 UTC \(a past reading at (Dec \d+ )?14:02 UTC, do not quote as current: read it again before you state it as now\): .*dop:256818f/);
    expect(s).toContain('read it now with your tools');
    expect(s).toMatch(/When the two differ, the reading of now wins/);
    expect(live).toContain('a70a6a3');
    expect(w.chat.get(id, 'anna').messages.at(-1)!.text).toBe('Live now: a70a6a3');
    // the conversation so far carries each message's time
    w.chat.ask('anna', 'and the disk?', id); await w.chat.idle();
    expect(w.reqs.at(-1)!.prompt).toMatch(/They \(\d\d:\d\d UTC\): which image is live\?[\s\S]*You \(\d\d:\d\d UTC\): Live now: a70a6a3/);
  });
});

describe('budgets from the chat', () => {
  const draft = (input: Record<string, string>) => (r: AgentRequest): AgentResult | Promise<AgentResult> => (/raise|budget/i.test(r.prompt.split('new question').at(-1)!) && r.tools.some((t) => t.name === 'propose_budget')
    ? r.tools.find((t) => t.name === 'propose_budget')!.run(input, new AbortController().signal).then((o) => ok(`Card: ${o.text}`, r))
    : ok('ok', r));

  it('all tasks: the card shows before → after and the scope; nothing changes until Apply; Apply is a Policy proposal approved as the person may', async () => {
    const w = await world({ reply: draft({ scope: 'all', usdPerTask: '8', usdPerDay: '40', why: 'tasks of this week need more' }) });
    const { id } = w.chat.ask('anna', 'please raise the budgets', undefined, undefined, undefined, { person: true });
    await w.chat.idle();
    const [c] = w.budget.cards(id);
    expect(c!.state).toBe('waiting');
    expect(c!.card).toMatchObject({ scope: 'all', resource: { kind: 'Policy', name: 'default' }, tier: 'W1', changes: [
      { field: 'budgets.usdPerTask', label: 'Budget per task', before: 5, after: 8 }, { field: 'budgets.usdPerDay', label: 'Budget per day', before: 30, after: 40 }] });
    expect(c!.card.diff.join('\n')).toMatch(/usdPerTask: 8/);
    expect(w.chat.get(id, 'anna').messages.find((m) => m.data?.budgetProposal)!.text).toBe('Budget change for every task (the Policy): Budget per task: $5 → $8; Budget per day: $30 → $40. Nothing changes until you press Apply.');
    expect(w.policy().budgets).toEqual({ usdPerTask: 5, usdPerDay: 30 });
    // another person, a seat: never
    expect(() => w.budget.apply('bob', ['platform-lead'], id, c!.card.id, w.soloApprove)).toThrow(/only the person whose conversation/);
    const r = w.budget.apply('anna', ['platform-lead'], id, c!.card.id, w.soloApprove);
    expect(r).toMatchObject({ state: 'applied', proposal: expect.any(Number) });
    expect(w.policy().budgets).toEqual({ usdPerTask: 8, usdPerDay: 40 });
    expect(w.budget.cards(id)[0]!.state).toBe('applied');
    expect(() => w.budget.apply('anna', ['platform-lead'], id, c!.card.id, w.soloApprove)).toThrow(/applied already/);
  });

  it('a proposal nobody may approve on the card waits in the Inbox; the card says proposed', async () => {
    const w = await world({ reply: draft({ scope: 'all', usdPerReply: '4', why: 'longer chats' }) });
    const { id } = w.chat.ask('anna', 'raise the chat budget', undefined, undefined, undefined, { person: true }); await w.chat.idle();
    const c = w.budget.cards(id)[0]!;
    expect(c.card.changes).toEqual([{ field: 'chat.usdPerReply', label: 'Cost limit of one chat reply', before: 2, after: 4 }]);
    const r = w.budget.apply('anna', ['platform-lead'], id, c.card.id, () => { throw new Error('a second person approves W1'); });
    expect(r).toMatchObject({ state: 'proposed', why: 'a second person approves W1' });
    expect(w.policy().chat?.usdPerReply).toBeUndefined();
    expect(w.budget.cards(id)[0]!.state).toBe('proposed');
  });

  it('one task: "raise this task\'s budget by $N" is the person\'s own click, audited; then Retry of the budget block can go on', async () => {
    const w = await world({ reply: draft({ scope: 'task', add: '5', why: 'it needs one more run' }) });
    w.store.upsertTask({ key: 'MCP-14', workspace: 'acme', title: 'Check', state: 'Blocked', playbook: 'p-two' });
    w.store.audit({ task: 'MCP-14', actor: 'core', kind: 'task.state', data: { to: 'Blocked', reason: 'task budget of $5 is spent' } });
    recordUsage(w.store, { costUsd: 5.2, model: 'm' }, 'execute', 'MCP-14');
    expect(w.op.taskBudgetSpent('MCP-14')).toBe('task budget of $5 is spent');
    const { id } = w.chat.ask('anna', 'raise the budget of this task', undefined, 'task:MCP-14', undefined, { person: true }); await w.chat.idle();
    const c = w.budget.cards(id)[0]!;
    expect(c.card).toMatchObject({ scope: 'task', task: 'MCP-14', changes: [{ field: 'task', before: 5, after: 10 }] });
    expect(taskBudgetExtra(w.store, 'MCP-14')).toBe(0);
    expect(w.budget.apply('anna', ['platform-lead'], id, c.card.id, w.soloApprove)).toMatchObject({ state: 'applied', task: 'MCP-14', retry: true });
    expect(taskBudgetExtra(w.store, 'MCP-14')).toBe(5);
    expect(w.op.taskBudget('MCP-14')).toMatchObject({ usdPerTask: 5, extra: 5, inForce: 10 });
    expect(w.op.taskBudgetSpent('MCP-14')).toBeUndefined();
    expect(w.policy().budgets).toEqual({ usdPerTask: 5, usdPerDay: 30 });   // every other task keeps its budget
    expect(w.store.auditOf(['task.budget.raised'], { task: 'MCP-14' })[0]).toMatchObject({ actor: 'anna', data: { usd: 5, before: 5, after: 10, via: 'chat' } });
  });

  it('the API: a person raises a task\'s budget, a token never; the policy gate counts the raise', async () => {
    const w = await world();
    w.store.upsertTask({ key: 'MCP-9', workspace: 'acme', title: 'Check', state: 'Blocked', playbook: 'p-two' });
    w.store.audit({ task: 'MCP-9', actor: 'core', kind: 'task.state', data: { to: 'Blocked', reason: 'task budget of $5 is spent' } });
    recordUsage(w.store, { costUsd: 5.5, model: 'm' }, 'execute', 'MCP-9');
    expect((await w.post('/api/tasks/MCP-9/budget', { usd: 5 }, 'token')).status).toBe(403);
    expect((await w.post('/api/tasks/MCP-9/budget', { usd: 50 })).status).toBe(400);
    const r = await w.post('/api/tasks/MCP-9/budget', { usd: 5, via: 'inbox' });
    expect(r).toMatchObject({ status: 200, body: { task: 'MCP-9', before: 5, after: 10, retry: true } });
    const pol = w.policy();
    const agent = { role: 'task' as const, model: 'm', tools: [{ server: 'cluster', allow: ['list'] }] } as Parameters<typeof decide>[0]['agent'];
    const servers = { cluster: { type: 'kubernetes', tools: [{ name: 'list', tier: 'R' }] } } as unknown as Parameters<typeof decide>[0]['servers'];
    const call = { server: 'cluster', kind: 'mcp' as const, tool: 'list' };
    expect(decide({ policy: pol, agent, servers, call, env: 'staging', spentUsd: { task: 5.5 } }).reason).toBe('task budget of $5 is spent');
    expect(decide({ policy: pol, agent, servers, call, env: 'staging', spentUsd: { task: 5.5 }, extraUsdPerTask: taskBudgetExtra(w.store, 'MCP-9') }).verdict).toBe('allow');
    expect(() => raiseTaskBudget(w.store, { task: 'MCP-9', usd: 0, by: 'anna', usdPerTask: 5, via: 'x' })).toThrow(/above 0/);
  });
});
