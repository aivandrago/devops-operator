/**
 * Suggested answers on the question card of a step's ask (ask-suggest.ts suggestAsk): a draft is made once and cached
 * (a redraw, a second viewer and parallel requests cost one model call), the chat's model and the chat's cap per reply,
 * the step and the task's log are sources, a question it cannot tell stays empty with its why, nothing is ever sent by
 * core, the person's switch and the Policy's lock, the "used" record, and the API (a person only: never an API token,
 * also not for sending the answers).
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { addAsk, ApiServer, ApiTokens, AskSuggester, ASK_DRAFT_SYSTEM, makeRedactor, Operator, type AgentRequest, type AskSuggestOptions, type ModelPort } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co, owners: [maria] }`,
  `${H('Service', 'mcp-gw')}spec: { title: MCP gateway, team: platform, environments: [staging] }`,
].join('\n---\n');

const QUESTIONS = [
  { id: 'q1', text: 'Should the 27-file change be split into two pull requests?', node: 'service:mcp-gw' },
  { id: 'q2', text: 'If so, which files go into the first pull request?', node: 'service:mcp-gw' },
  { id: 'q3', text: 'Who reviews the second pull request?', node: 'service:mcp-gw' },
];

type Answer = { question: number; found: boolean; answer: string; confidence?: string; sources: string[]; why: string };
/** A model that answers through answer_questions; `wait` holds it until released (to see parallel requests). */
function fakeModel(answers: (req: AgentRequest) => Answer[], o: { ok?: false } = {}) {
  const reqs: AgentRequest[] = [];
  let release: () => void = () => undefined;
  let hold: Promise<void> | null = null;
  const port: ModelPort = {
    structured: async () => { throw new Error('not used'); },
    agent: async (req) => {
      reqs.push(req);
      if (hold) await hold;
      if (o.ok !== false) await req.tools.find((t) => t.name === 'answer_questions')!.run({ answers: JSON.stringify(answers(req)) }, new AbortController().signal);
      return { ok: o.ok ?? true, text: '', usage: { costUsd: 0.02, model: req.model }, denied: [], ...(o.ok === false ? { error: 'budget' as const } : {}) };
    },
  };
  return { port, reqs, holdOn: () => { hold = new Promise((r) => { release = r; }); }, release: () => { release(); hold = null; } };
}
const ref = (prompt: string, label: string) => new RegExp(`\\[([A-Z]\\d+)\\] ${label}`).exec(prompt)![1]!;
const good = (req: AgentRequest): Answer[] => [
  { question: 1, found: true, answer: 'Yes: the repository allows at most 20 files per pull request, so 27 files need two.', confidence: 'high', sources: [/\[(F\d+)\]/.exec(req.prompt)![1]!], why: 'the 20-file limit of the repository' },
  { question: 2, found: true, answer: 'The 14 files under packages/core go first, the rest second.', confidence: 'medium', sources: [ref(req.prompt, 'step build of MCP-22')], why: 'the step groups them by package' },
  { question: 3, found: false, answer: '', sources: [], why: 'no fact names a reviewer for the gateway' },
];

function world(answers = good, opts: Partial<AskSuggestOptions> = {}, o: { lockPolicy?: boolean; ok?: false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-askcard-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'asks.yaml'), YAML);
  if (o.lockPolicy) writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('  wip: 3\n', '  wip: 3\n  chat: { suggestAnswers: false }\n'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const know = store.knowledge('acme');
  store.upsertTask({ key: 'MCP-22', workspace: 'acme', title: 'Add the MCP tool list to the gateway', state: 'Executing', requester: 'lee' });
  store.audit({ task: 'MCP-22', actor: 'intake', kind: 'ticket', data: { title: 'Tool list', body: 'Add the tool list endpoint to the MCP gateway.' } });
  store.audit({ task: 'MCP-22', actor: 'core', kind: 'task.service', data: { service: 'mcp-gw', why: 'test' } });
  store.addPlan('MCP-22', [{ id: 'build', do: 'Write the change: 27 files, 14 under packages/core and 13 under packages/cli', tier: 'W1' }]);
  store.audit({ task: 'MCP-22', actor: 'core', kind: 'repo.checkout', data: { repo: 'acme/mcp-gw', files: 27 } });
  const fact = know.addFact({ node: 'service:mcp-gw', text: 'Pull requests to acme/mcp-gw may change at most 20 files.', status: 'confirmed', source: { kind: 'person', by: 'maria' } });
  const ask = addAsk(store, { task: 'MCP-22', kind: 'step', step: 'build', by: 'task-agent', questions: QUESTIONS }, makeRedactor());
  const m = fakeModel(answers, o.ok === false ? { ok: false } : {});
  const sg = new AskSuggester({ store, know, workspace: 'acme', catalogue: () => cat, model: m.port, configured: () => 'claude-sonnet-5-5', chatModel: () => 'claude-sonnet-5-5', usdPerReply: () => 2, ...opts });
  return { dir, cat, store, know, fact, ask, sg, m };
}

describe('suggested answers on a question card', () => {
  it('drafts once with the chat\'s model and its cap; the step and the log are sources; a redraw and a second viewer get the cache', async () => {
    const w = world();
    const r = await w.sg.suggestAsk('lee', w.ask.id, { auto: true });
    expect(w.m.reqs).toHaveLength(1);
    const req = w.m.reqs[0]!;
    expect(req.model).toBe('claude-sonnet-5-5'); // the chat's model
    expect(req.maxBudgetUsd).toBe(0.5); // askUsd: below the chat's $2 per reply
    expect(req.system).toBe(ASK_DRAFT_SYSTEM);
    expect(req.system).toContain('"Yes" or "No" first (in Russian "Да" or "Нет")');
    expect(req.system).toContain('consistently with that answer');
    expect(req.prompt).toContain('The questions the task\'s agent asked in step build:');
    expect(req.prompt).toMatch(/\[T2\] step build of MCP-22\nStep build: Write the change: 27 files/);
    expect(req.prompt).toMatch(/\[T3\] recent log of MCP-22\n- .* repo\.checkout \(core\)/);
    expect(req.prompt).toMatch(/\[R\d+\] Policy default limits\n/);
    expect(r).toMatchObject({ ask: w.ask.id, task: 'MCP-22', auto: true, cached: false, model: 'claude-sonnet-5-5', costUsd: 0.02 });
    expect(r.answers.map((a) => [a.id, a.status])).toEqual([['q1', 'proposed'], ['q2', 'proposed'], ['q3', 'open']]);
    expect(r.answers[0]!.answer).toMatch(/^Yes: /);
    expect(r.answers[1]!.sources).toEqual([{ ref: 'T2', kind: 'task', label: 'step build of MCP-22', link: '#task/MCP-22' }]);
    // empty when unsure, with why
    expect(r.answers[2]).toMatchObject({ status: 'open', answer: '', why: 'no fact names a reviewer for the gateway', sources: [] });
    // the redraw, another person: the same draft, no model call
    const again = await w.sg.suggestAsk('lee', w.ask.id, { auto: true });
    const other = await w.sg.suggestAsk('anna', w.ask.id, { auto: true });
    expect(again).toMatchObject({ id: r.id, cached: true });
    expect(other).toMatchObject({ id: r.id, cached: true });
    expect(w.sg.cached(w.ask.id)).toMatchObject({ id: r.id, cached: true });
    expect(w.m.reqs).toHaveLength(1);
    // a press drafts again (billed again, a new id)
    const press = await w.sg.suggestAsk('lee', w.ask.id);
    expect(press.id).not.toBe(r.id);
    expect(w.m.reqs).toHaveLength(2);
    expect(w.store.auditOf(['ask.suggested'], { task: 'MCP-22' }).map((x) => (x.data as { auto: boolean }).auto)).toEqual([true, false]);
    // nothing was sent: the ask is still open, no answer row
    expect(w.store.auditOf(['ask.answered'], { task: 'MCP-22' })).toEqual([]);
    // the audit never holds an answer text
    expect(JSON.stringify(w.store.auditOf(['ask.suggested'], { task: 'MCP-22' }))).not.toContain('packages/core go first');
  });

  it('parallel auto requests make one model call; the cap is the chat\'s per reply when it is lower', async () => {
    const w = world(good, { usdPerReply: () => 0.1 });
    w.m.holdOn();
    const p = [w.sg.suggestAsk('lee', w.ask.id, { auto: true }), w.sg.suggestAsk('anna', w.ask.id, { auto: true }), w.sg.suggestAsk('lee', w.ask.id, { auto: true })];
    await new Promise((r) => setTimeout(r, 10));
    w.m.release();
    const out = await Promise.all(p);
    expect(new Set(out.map((x) => x.id)).size).toBe(1);
    expect(w.m.reqs).toHaveLength(1);
    expect(w.m.reqs[0]!.maxBudgetUsd).toBe(0.1);
    expect(w.sg.cardState('lee')).toMatchObject({ show: true, on: true, auto: true, usd: 0.1, model: 'claude-sonnet-5-5' });
  });

  it('a failed auto draft is not tried again at once; a press tries; the cap stop is said in words', async () => {
    const w = world(good, {}, { ok: false });
    await expect(w.sg.suggestAsk('lee', w.ask.id, { auto: true })).rejects.toMatchObject({ status: 409, message: 'it reached its cost limit ($0.50) before answering' });
    await expect(w.sg.suggestAsk('lee', w.ask.id, { auto: true })).rejects.toMatchObject({ status: 409 });
    expect(w.m.reqs).toHaveLength(1);
    await expect(w.sg.suggestAsk('lee', w.ask.id)).rejects.toMatchObject({ status: 409 });
    expect(w.m.reqs).toHaveLength(2);
  });

  it('the person\'s switch and the Policy\'s lock stop the auto drafts; the button still drafts', async () => {
    const w = world();
    expect(w.sg.setting('lee')).toEqual({ on: true, mine: null, byDefault: true, locked: false, why: null });
    w.sg.set('lee', false);
    expect(w.sg.cardState('lee')).toMatchObject({ auto: false, on: true, autoWhy: expect.stringContaining('you switched it off') });
    await expect(w.sg.suggestAsk('lee', w.ask.id, { auto: true })).rejects.toMatchObject({ status: 409 });
    expect(w.m.reqs).toHaveLength(0);
    expect(w.sg.cardState('anna').auto).toBe(true); // per person
    await w.sg.suggestAsk('lee', w.ask.id);
    expect(w.m.reqs).toHaveLength(1);
    expect(() => w.sg.set('hyperhands:seat-1', true)).toThrow(/a person only/);
    const locked = world(good, {}, { lockPolicy: true });
    expect(locked.sg.setting('lee')).toMatchObject({ on: false, locked: true, why: 'the Policy of this profile turns it off (chat.suggestAnswers: false)' });
    expect(locked.sg.cardState('lee').auto).toBe(false);
    await expect(locked.sg.suggestAsk('lee', locked.ask.id, { auto: true })).rejects.toMatchObject({ status: 409 });
  });

  it('refuses: no model, the kill switch, an answered ask, a person\'s ask; too many auto drafts', async () => {
    const none = world(good, { model: undefined });
    expect(none.sg.cardState('lee')).toMatchObject({ show: false, on: false, auto: false });
    const w = world();
    w.store.addDeny('workspace:acme', 'stop (anna)');
    await expect(w.sg.suggestAsk('lee', w.ask.id, { auto: true })).rejects.toMatchObject({ status: 409, message: 'the kill switch is on' });
    w.store.removeDeny('workspace:acme');
    await expect(w.sg.suggestAsk('lee', 999_999)).rejects.toMatchObject({ status: 404 });
    const person = addAsk(w.store, { task: 'MCP-22', kind: 'person', by: 'anna', questions: [{ id: 'q1', text: 'Who owns the gateway?', node: 'service:mcp-gw' }] }, makeRedactor());
    await expect(w.sg.suggestAsk('lee', person.id, { auto: true })).rejects.toMatchObject({ status: 409 });
    const capped = world(good, { limits: { autoPer10Min: 1 } });
    await capped.sg.suggestAsk('lee', capped.ask.id, { auto: true });
    const second = addAsk(capped.store, { task: 'MCP-22', kind: 'step', step: 'build', by: 'task-agent', questions: [{ id: 'q1', text: 'Which branch?', node: 'service:mcp-gw' }] }, makeRedactor());
    await expect(capped.sg.suggestAsk('lee', second.id, { auto: true })).rejects.toMatchObject({ status: 429 });
  });

  it('records whether the answers sent came from the draft: unchanged, edited, cleared (never the text)', async () => {
    const w = world();
    const r = await w.sg.suggestAsk('lee', w.ask.id, { auto: true });
    w.sg.usedAsk('lee', w.ask.id, r.id, { q1: r.answers[0]!.answer, q2: 'Only the core files first.', q3: 'maria' });
    w.sg.usedAsk('lee', w.ask.id, r.id, { q1: r.answers[0]!.answer }); // once only
    w.sg.usedAsk('lee', w.ask.id, 'not-a-draft', { q1: 'x' });
    const rows = w.store.auditOf(['ask.suggestion.used'], { task: 'MCP-22' }).map((x) => x.data);
    expect(rows).toEqual([{ workspace: 'acme', suggestion: r.id, ask: w.ask.id, as: 'edited', unchanged: 1, edited: 1, cleared: 0, kept: 0.5 }]);
    expect(JSON.stringify(rows)).not.toContain('core files');
    // all cleared: nothing came from the draft, nothing recorded
    const w2 = world();
    const r2 = await w2.sg.suggestAsk('lee', w2.ask.id, { auto: true });
    w2.sg.usedAsk('lee', w2.ask.id, r2.id, { q3: 'maria' });
    expect(w2.store.auditOf(['ask.suggestion.used'], { task: 'MCP-22' })).toEqual([]);
  });
});

describe('the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('POST /api/questions/<id>/suggest and the Inbox: a person only; the cache comes with the card; only a person sends', async () => {
    const w = world();
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const lee = tokens.add('lee', ['platform-lead']);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.m.port, workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, askSuggester: w.sg } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: lee }) })).headers.get('set-cookie')!.split(';')[0]!;
    const call = async (method: string, path: string, o: { body?: unknown; cookie?: string; token?: string }) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'X-DOP': '1', 'Content-Type': 'application/json', ...(o.cookie ? { Cookie: o.cookie } : {}), ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}) }, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const card = async (o: { cookie?: string; token?: string }) => ((await call('GET', '/api/inbox', o)).body.questions as any[]).find((q) => q.id === w.ask.id);
    expect((await card({ cookie })).suggest).toMatchObject({ show: true, on: true, auto: true, usd: 0.5, model: 'claude-sonnet-5-5' });
    expect((await card({ cookie })).suggestion).toBeUndefined();
    expect((await card({ token: lee })).suggest).toBeUndefined();
    expect((await call('POST', `/api/questions/${w.ask.id}/suggest`, { token: lee, body: { auto: true } })).status).toBe(403);
    expect(w.m.reqs).toEqual([]);
    const r = await call('POST', `/api/questions/${w.ask.id}/suggest`, { cookie, body: { auto: true } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ ask: w.ask.id, auto: true, cached: false });
    // the next Inbox has the draft on the card: a redraw makes no request and no model call
    expect((await card({ cookie })).suggestion).toMatchObject({ id: r.body.id, cached: true });
    expect((await call('GET', '/api/tasks/MCP-22', { cookie })).body.questions[0].suggestion).toMatchObject({ id: r.body.id });
    expect(w.m.reqs).toHaveLength(1);
    // the switch
    expect((await call('GET', '/api/questions/suggest/setting', { cookie })).body).toMatchObject({ on: true, mine: null, you: true });
    expect((await call('POST', '/api/questions/suggest/setting', { token: lee, body: { on: false } })).status).toBe(403);
    expect((await call('POST', '/api/questions/suggest/setting', { cookie, body: { on: false } })).body).toMatchObject({ on: false, mine: false });
    expect((await card({ cookie })).suggest.auto).toBe(false);
    await call('POST', '/api/questions/suggest/setting', { cookie, body: { on: true } });
    // an API token never sends the answers; the person sends the edited draft, and its use is recorded
    const answers = { q1: r.body.answers[0].answer, q2: 'The core files first.' };
    expect((await call('POST', `/api/questions/${w.ask.id}/answer`, { token: lee, body: { answers } })).status).toBe(403);
    expect(w.store.auditOf(['ask.answered'], { task: 'MCP-22' })).toEqual([]);
    const sent = await call('POST', `/api/questions/${w.ask.id}/answer`, { cookie, body: { answers, suggestion: r.body.id } });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.answers.map((x: { q: string; text: string }) => [x.q, x.text])).toEqual([['q1', answers.q1], ['q2', 'The core files first.']]);
    expect(w.store.auditOf(['ask.suggestion.used'], { task: 'MCP-22' }).map((x) => x.data)).toEqual([{ workspace: 'acme', suggestion: r.body.id, ask: w.ask.id, as: 'edited', unchanged: 1, edited: 1, cleared: 0, kept: 0.5 }]);
    // answered: no more drafts for it
    expect((await call('POST', `/api/questions/${w.ask.id}/suggest`, { cookie, body: { auto: true } })).status).toBe(409);
  });
});
