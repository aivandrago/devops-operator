/**
 * Open answers and duplicate questions (SPEC §5.6.20): near-duplicates are asked once ("What is the repo?" next to
 * "Which repository holds the rule?"), and stored ones collapse in every view; a person may send some answers and
 * leave the others open: dop decides them (the triage is told, it does not ask them again, its assumption is recorded
 * on the task and read by the plan) or asks them again later (kept open with the next round). The API never refuses
 * an answer for being partly open; asking everything again later sends nothing.
 */
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  ApiServer, ApiTokens, Operator, ScriptedModel, OPEN_TEXT, askedOf, asksSame, composeAnswers, dedupeQuestions, partialAnswers, questionsNow,
  type StructuredRequest, type TriageAnswer,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('duplicate questions', () => {
  it('collapses near-duplicates, keeps the one that says more, leaves different ones', () => {
    expect(asksSame('What is the repo?', 'Which repository holds the DiskSpaceHigh alert rule?')).toBe(true);
    expect(asksSame('What is the environment?', 'Which environment: staging or production?')).toBe(true);
    expect(asksSame('Who approves the cleanup?', 'Which window is safe while CI runs?')).toBe(false);
    expect(dedupeQuestions([
      'What is the repo?',
      'Who approves the cleanup, and in which window?',
      'Which repository holds the DiskSpaceHigh alert rule?',
      'Who approves the cleanup?',
      'Should log rotation be part of this ticket?',
    ])).toEqual([
      'Which repository holds the DiskSpaceHigh alert rule?',
      'Who approves the cleanup, and in which window?',
      'Should log rotation be part of this ticket?',
    ]);
  });

  it('numbered answers with gaps are open ones; a text that is not numbered answers them together', () => {
    expect(partialAnswers('1. acme/infra\n3. after 18:00', 3)).toEqual(['acme/infra', '', 'after 18:00']);
    expect(partialAnswers('1. a\n2. [open: your answer]\n3. ?', 3)).toEqual(['a', '', '']);
    expect(partialAnswers('just do it', 3)).toBeNull();
    expect(partialAnswers('1. only one', 1)).toBeNull();
    const c = composeAnswers(['Q1?', 'Q2?', 'Q3?'], ['a', '', 'c'], 'decide');
    expect(c).toEqual({ text: `1. a\n2. ${OPEN_TEXT.decide}\n3. c`, open: ['Q2?'], answered: 2 });
    expect(composeAnswers(['Q1?'], ['yes'], 'later').text).toBe('yes');
  });
});

/** A task triaged by a scripted coordinator: `rounds[i]` is the i-th triage answer; the prompts are kept. */
function world(rounds: Partial<TriageAnswer>[]) {
  const cat = loadCatalogue(EXAMPLES);
  const store = new SqliteStateStore(':memory:');
  const prompts: string[] = [];
  let n = 0;
  const model = new ScriptedModel({
    structured: {
      triage: (req: StructuredRequest) => { prompts.push(req.prompt); const r = rounds[Math.min(n++, rounds.length - 1)]!; return { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [], questions: [], tags: [], ...r }; },
      plan: (req: StructuredRequest) => { prompts.push(`PLAN ${req.prompt}`); return { steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: id })), risks: [], rollback: 'nothing' }; },
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: () => ({ calls: [], text: 'ok' }),
  });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't', runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
  store.upsertTask({ key: 'FIX-3', workspace: 'acme', title: 'Find what fills the disk and add runbook_url', state: 'New', requester: 'lee' });
  store.audit({ task: 'FIX-3', actor: 'intake', kind: 'ticket', data: { title: 'Disk on the build pool', body: 'The pool is full again; add a runbook_url to the disk rule.' } });
  return { cat, store, op, prompts };
}

/** What the ticket states (the triage fills it): only the repo is missing, and core asks for it. */
const STATED = [{ name: 'environment', value: 'staging' }, { name: 'change', value: 'runbook_url' }];
const ALL = [{ name: 'repo', value: 'acme/infra' }, ...STATED];
const ASKED = ['Which repository holds the DiskSpaceHigh alert rule?', 'Which window is safe for the cleanup while CI runs?', 'Should log rotation be part of this ticket?'];

describe('the asking step and partial answers', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  async function serve(w: ReturnType<typeof world>) {
    const dir = mkdtempSync(join(tmpdir(), 'dop-open-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const lee = tokens.add('lee', ['platform-lead']);
    api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.cat, workspace: 'acme', tokens } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: lee }) })).headers.get('set-cookie')!.split(';')[0]!;
    return async (path: string, body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'X-DOP': '1', 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
  }

  it('asks "What is the repo?" once; dop decides the open one: not asked again, its assumption on the task', async () => {
    // round 1 misses the repo input (core adds "What is the repo?", a duplicate of the first); round 2 re-asks the
    // window it was left to decide (dropped) and states its choice
    const w = world([
      { inputs: STATED, questions: ASKED },
      { inputs: ALL, questions: ['Which window is safe for the cleanup?'], assumptions: ['Which window is safe for the cleanup while CI runs?: outside CI, weekdays after 18:00, the quietest time in the ticket'] },
    ]);
    const r = await w.op.run('FIX-3');
    expect(r.state).toBe('Clarifying');
    const stored = (w.store.auditOf(['question'], { task: 'FIX-3' }).at(-1)!.data as { questions: string[] }).questions;
    expect(stored).toEqual(ASKED);
    expect(stored.some((q) => q === 'What is the repo?')).toBe(false);
    expect(w.store.auditOf(['question.deduped'], { task: 'FIX-3' })).toHaveLength(1);

    const post = await serve(w);
    // the open one is sent (never a refusal), as "dop decides"
    const a = await post('/api/tasks/FIX-3/answer', { answers: ['acme/infra', '', 'Only decide it.'], open: 'decide', asked: askedOf(w.store, 'FIX-3')!.at });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.open).toBe(1);
    expect(a.body.note).toContain('1 open: dop decides');
    const c = w.store.auditOf(['ticket.comment'], { task: 'FIX-3' }).at(-1)!.data as { text: string; via: string };
    expect(c).toMatchObject({ via: 'dashboard', text: `1. acme/infra\n2. ${OPEN_TEXT.decide}\n3. Only decide it.` });
    expect(w.store.auditOf(['answer.open'], { task: 'FIX-3' }).at(-1)!.data).toMatchObject({ open: 'decide', questions: [ASKED[1]] });
    await api!.idle();

    // the triage went on: it was told what was left to it and the questions the numbers answer
    const tp = w.prompts.filter((p) => !p.startsWith('PLAN')).at(-1)!;
    expect(tp).toContain('The requester left these to you (dop decides)');
    expect(tp).toContain(`"${ASKED[1]}"`);
    expect(tp).toContain(`Your earlier questions to the requester (the numbers their answers use): 1. ${ASKED[0]} 2. ${ASKED[1]}`);
    // the decided one was not asked again: the task went on, and dop's choice is on the task
    expect(w.store.getTask('FIX-3')!.state).not.toBe('Clarifying');
    expect(w.store.auditOf(['question'], { task: 'FIX-3' })).toHaveLength(1);
    const as = w.store.auditOf(['task.assumption'], { task: 'FIX-3' });
    expect(as).toHaveLength(1);
    expect(as[0]!.data).toMatchObject({ questions: [ASKED[1]], assumptions: ['Which window is safe for the cleanup while CI runs?: outside CI, weekdays after 18:00, the quietest time in the ticket'] });
    // the plan reads it (it is in what people said about the ticket)
    expect(w.prompts.find((p) => p.startsWith('PLAN'))).toContain('weekdays after 18:00');
  });

  it('dop decides with no stated assumption: recorded as decided in the plan', async () => {
    const w = world([{ inputs: STATED, questions: ASKED }, { inputs: ALL }]);
    await w.op.run('FIX-3');
    const post = await serve(w);
    expect((await post('/api/tasks/FIX-3/answer', { answers: ['acme/infra', '', ''] })).status).toBe(200);
    await api!.idle();
    const d = w.store.auditOf(['task.assumption'], { task: 'FIX-3' })[0]!.data as { assumptions: string[] };
    expect(d.assumptions).toEqual([`${ASKED[1]}: no answer was given; dop decides it in the plan and states the choice in its step`, `${ASKED[2]}: no answer was given; dop decides it in the plan and states the choice in its step`]);
  });

  it('ask again later: the open ones stay open with the next round; all of them later sends nothing', async () => {
    const w = world([{ inputs: STATED, questions: ASKED }, { inputs: ALL, questions: ['Which change exactly: the runbook_url only, or the threshold too?'] }]);
    await w.op.run('FIX-3');
    const post = await serve(w);
    const none = await post('/api/tasks/FIX-3/answer', { answers: ['', '', ''], open: 'later' });
    expect(none.status).toBe(400);
    expect(none.body.error).toMatch(/nothing to send/);
    expect((await post('/api/tasks/FIX-3/answer', { answers: ['x'], open: 'sometime' })).status).toBe(400);
    const a = await post('/api/tasks/FIX-3/answer', { answers: ['acme/infra', 'after 18:00', ''], open: 'later' });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect((w.store.auditOf(['ticket.comment'], { task: 'FIX-3' }).at(-1)!.data as { text: string }).text).toBe(`1. acme/infra\n2. after 18:00\n3. ${OPEN_TEXT.later}`);
    await api!.idle();
    // the task went on with the answers given; it asks again, and the one left for later is with the new question
    expect(w.prompts.filter((p) => !p.startsWith('PLAN')).at(-1)).toContain('The requester answers these later');
    expect(w.store.getTask('FIX-3')!.state).toBe('Clarifying');
    expect(questionsNow(w.store, 'acme', 'FIX-3')!.questions.map((q) => q.text)).toEqual(['Which change exactly: the runbook_url only, or the threshold too?', ASKED[2]]);
    expect(w.store.auditOf(['task.assumption'], { task: 'FIX-3' })).toEqual([]);
  });

  it('stored duplicates collapse in every view: the answer fields follow the collapsed list', async () => {
    const w = world([{ questions: [] }]);
    w.store.upsertTask({ ...w.store.getTask('FIX-3')!, state: 'Clarifying' });
    w.store.audit({ task: 'FIX-3', actor: 'coordinator', kind: 'question', data: { questions: [...ASKED, 'Who approves?', 'What is the repo?'] } });
    expect(askedOf(w.store, 'FIX-3')!.questions).toEqual([...ASKED, 'Who approves?']);
    expect(questionsNow(w.store, 'acme', 'FIX-3')!.questions).toHaveLength(4);
  });
});
