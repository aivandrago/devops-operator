/**
 * Why a task failed (SPEC §5.10.21): the rules over recorded failure shapes (one per category, and the live-like records
 * of a playbook that failed 12 times in 13 runs, names changed), the stop after a block, the fix links; the analyzer's
 * loop (the first turn classifies the old failures by the rules only, a new unsure one gets one capped model call),
 * the summary per playbook and per agent, and the API, MCP and chat answers.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, ChatService, FailureAnalyzer, Operator, ScriptedModel, classifyFailure, denialCause, failureLine, type FailureRecord, type Script, type StructuredRequest } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const LIVE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/failures-live.json'), 'utf8')) as FailureRecord[];

/** A record built from rows: the moves, blocks and results a failure leaves. */
function rec(key: string, state: 'Failed' | 'Blocked', rows: [kind: string, data: Record<string, unknown>, actor?: string][], steps: FailureRecord['steps'] = []): FailureRecord {
  return { task: { key, state, updated: 1000 + rows.length }, steps, audit: rows.map(([kind, data, actor], i) => ({ seq: i + 1, at: 1000 + i, actor: actor ?? 'core', kind, data })) };
}
const blocked = (reason: string, from = 'Executing'): [string, Record<string, unknown>] => ['task.state', { from, to: 'Blocked', reason }];
const stop = (by: string, reason: string, from = 'Blocked'): [string, Record<string, unknown>, string][] => [['task.state', { from, to: 'Failed', reason: `stopped by ${by}: ${reason}` }, by], ['task.stopped', { from, reason }, by]];

describe('the rules, one recorded shape per category', () => {
  it('tool: a step the agent blocked because a tool server is not granted (the comment step of an issue)', () => {
    const r = rec('acme/site#186', 'Failed', [
      ['step.blocked', { step: 'report', by: 'agent', outcome: 'blocked', reason: 'I couldn\'t comment on #186. My tools can read issues but can\'t post comments, and the only tool server I tried ("gitea") isn\'t granted to me.' }],
      blocked('step report blocked: I couldn\'t comment on #186.'), ...stop('gitea:dop-site', 'the issue was closed'),
    ], [{ step: 'report', state: 'failed', result: { outcome: 'blocked', denied: [{ tool: 'run', reason: 'tool server "gitea" is not granted to this agent' }] } }]);
    const f = classifyFailure(r, { agent: 'task-default', playbook: 'code-change' })!;
    expect(f).toMatchObject({ category: 'tool', code: 'missing-tool', state: 'Failed', by: 'rules', confidence: 'high', ended: { by: 'gitea:dop-site', reason: 'the issue was closed', from: 'Blocked' } });
    expect(f.why).toBe('A tool the step needs is not granted (step report): I couldn\'t comment on #186.');
    expect(f.fix).toEqual({ text: expect.stringContaining('(it tried gitea)'), where: 'Agent task-default → tool servers', href: '#settings/ai/agents/task-default' });
    expect(f.evidence.map((e) => [e.kind, e.step, e.seq ?? e.tool])).toEqual([['audit', 'report', 1], ['tool', 'report', 'run']]);
    expect(f.also).toEqual([{ category: 'human', code: 'stopped' }]);
  });
  it('permission: the tools refused to read a file (a rule), and a refusal of a deny rule', () => {
    const r = rec('MCP-11', 'Blocked', [
      ['step.blocked', { step: 'change', by: 'agent', outcome: 'blocked', reason: 'I made no change. The tools refuse to read or search repo/ui/index.html ("refused: cannot read"), and every edit depends on that file.' }],
      blocked('step change blocked: I made no change.'),
    ]);
    expect(classifyFailure(r)).toMatchObject({ category: 'permission', code: 'refused', fix: { href: '#settings/access/rules/permissions' } });
    expect(denialCause('tier X: matches deny rule "rm -rf *" of sandbox')).toEqual({ category: 'permission', code: 'refused', server: undefined });
    expect(denialCause('not declared by gitea-dop: undeclared tools are never offered')).toEqual({ category: 'tool', code: 'undeclared-tool', server: 'gitea-dop' });
    expect(denialCause('task budget of $2 is spent')).toEqual({ category: 'budget', code: 'budget-spent' });
  });
  it('context: no playbook fits, and a checkout of the wrong branch', () => {
    expect(classifyFailure(rec('OPS-3', 'Failed', [blocked('no playbook fits', 'New'), ...stop('coordinator', 'stale alert')]))).toMatchObject({ category: 'context', code: 'no-playbook', fix: { href: '#task/OPS-3', action: 'investigate' } });
    const wrong = classifyFailure(rec('MCP-2', 'Blocked', [
      ['step.blocked', { step: 'read', by: 'agent', outcome: 'blocked', reason: 'The checkout is incomplete, so I wrote no plan and made no change. repo/ has 25 files and no packages/ folder, so packages/core/src does not exist.' }],
      blocked('step read blocked: The checkout is incomplete'),
    ]), { agent: 'task-default', playbook: 'code-change', playbookShared: false })!;
    expect(wrong).toMatchObject({ category: 'context', code: 'wrong-checkout', fix: { where: 'playbook code-change', href: '#config/Playbook/code-change/edit' } });
    expect(wrong.why).toBe('The checkout is the wrong branch or incomplete (step read): The checkout is incomplete, so I wrote no plan and made no change.');
  });
  it('plan: verification failed with changes outside the plan; a plan that named no real branch', () => {
    const v = classifyFailure(rec('MCP-6', 'Blocked', [['verify', { pass: false, text: 'FAIL: the pull request has changes outside the plan, and the plan\'s SPEC.md edit is missing.\n\nmore' }, 'task-agent'], blocked('verification failed', 'Verifying')]))!;
    expect(v).toMatchObject({ category: 'plan', code: 'edits-outside-plan' });
    expect(v.why).toBe('The change went outside its plan: the pull request has changes outside the plan, and the plan\'s SPEC.md edit is missing.');
    expect(v.evidence.map((e) => e.seq)).toEqual([2, 1]);
    expect(classifyFailure(rec('MCP-8', 'Blocked', [blocked('step read: "the default branch (not master)" is not a branch, tag or commit', 'Planned')]))).toMatchObject({ category: 'plan', code: 'bad-ref' });
  });
  it('infra: the work folder lost its checkout; a model error; a worker that cannot start', () => {
    const r = rec('MCP-7', 'Blocked', [['step.blocked', { step: 'change', by: 'agent', reason: 'I couldn\'t make the change because /work/repo isn\'t in my work folder. This matches an older note where the checkout is incomplete.' }], blocked('step change blocked: …')]);
    expect(classifyFailure(r)).toMatchObject({ category: 'infra', code: 'checkout-missing', fix: { href: '#settings/infrastructure/workers' } });
    expect(classifyFailure(rec('X-1', 'Blocked', [blocked('step change stopped: execution')]))).toMatchObject({ category: 'infra', code: 'model-error' });
    expect(classifyFailure(rec('X-2', 'Blocked', [blocked('step change: a step core runs needs workers: this install runs commands on the core host')]))).toMatchObject({ category: 'infra', code: 'worker' });
    expect(classifyFailure(rec('X-3', 'Blocked', [blocked('step read: checkout of acme/shop: connect ECONNREFUSED 10.0.0.1:443')]))).toMatchObject({ category: 'infra', code: 'network' });
  });
  it('budget: the task budget is spent; the step ran out of turns', () => {
    expect(classifyFailure(rec('X-4', 'Blocked', [blocked('task budget of $2 is spent')]))).toMatchObject({ category: 'budget', code: 'budget-spent', fix: { href: '#settings/finance/spend' } });
    expect(classifyFailure(rec('X-5', 'Blocked', [blocked('step change stopped: max-turns')]))).toMatchObject({ category: 'budget', code: 'max-turns' });
  });
  it('human: a question nobody answered, a rejected step, a plain stop', () => {
    expect(classifyFailure(rec('OPS-1', 'Failed', [['task.state', { from: 'New', to: 'Clarifying', reason: 'questions for the requester' }, 'coordinator'], ['question', { questions: ['Which host?'] }, 'coordinator'], ...stop('owner', 'stopped from the dashboard', 'Clarifying')])))
      .toMatchObject({ category: 'human', code: 'question-unanswered', why: expect.stringContaining('Which host?') });
    expect(classifyFailure(rec('X-6', 'Failed', [blocked('apply rejected by lee', 'AwaitingApproval'), ...stop('lee', 'not now')]))).toMatchObject({ category: 'human', code: 'rejected', evidence: [{ step: 'apply' }] });
    const s = classifyFailure(rec('X-7', 'Failed', stop('lee', 'not needed any more', 'Executing')))!;
    expect(s).toMatchObject({ category: 'human', code: 'stopped', also: [], fix: { href: null } });
  });
  it('bug: dop itself threw', () => {
    expect(classifyFailure(rec('X-8', 'Blocked', [blocked('step plan: TypeError: Cannot read properties of undefined (reading \'steps\')')]))).toMatchObject({ category: 'bug', code: 'exception' });
  });
  it('an agent block no rule knows is unsure (low): the model may be asked', () => {
    const f = classifyFailure(rec('X-9', 'Blocked', [['step.blocked', { step: 'change', by: 'agent', reason: 'Something odd happened and I stopped.' }], blocked('step change blocked: odd')]))!;
    expect(f).toMatchObject({ category: 'plan', code: 'agent-blocked', confidence: 'low' });
    expect(classifyFailure({ ...rec('X-10', 'Blocked', []), task: { key: 'X-10', state: 'Done', updated: 1 } })).toBeUndefined();
  });
});

describe('the live-like records (a playbook that failed 12 of 13 runs, names changed)', () => {
  const by = new Map(LIVE.map((r) => [r.task.key, classifyFailure(r, { agent: 'task-default', playbook: r.task.playbook ?? null })!]));
  it('every one is classified, by the rules, sure', () => {
    expect(LIVE).toHaveLength(15);
    for (const [k, f] of by) { expect(f, k).toBeTruthy(); expect(f.by).toBe('rules'); expect(f.confidence, k).toBe('high'); }
  });
  it('the cause is the block before the stop, not the stop', () => {
    expect(Object.fromEntries([...by].map(([k, f]) => [k, `${f.category}/${f.code}`]))).toEqual({
      'MCP-1': 'context/wrong-checkout', 'MCP-2': 'context/wrong-checkout', 'MCP-3': 'context/wrong-checkout',
      'MCP-5': 'plan/verify-failed', 'MCP-6': 'plan/edits-outside-plan', 'MCP-7': 'infra/checkout-missing', 'MCP-8': 'plan/bad-ref',
      'MCP-10': 'context/wrong-checkout', 'MCP-11': 'permission/refused', 'MCP-12': 'infra/work-lost',
      'acme/site#186': 'tool/missing-tool', 'acme/dop#168': 'tool/missing-tool',
      'MCP-4': 'context/no-playbook', 'OPS-1': 'human/question-unanswered', 'OPS-3': 'context/no-playbook',
    });
    const cc = [...by.values()].filter((f) => f.playbook === 'code-change');
    expect(cc).toHaveLength(12);
    const n: Record<string, number> = {};
    for (const f of cc) n[f.category] = (n[f.category] ?? 0) + 1;
    expect(n).toEqual({ context: 4, plan: 3, infra: 2, tool: 2, permission: 1 });
  });
  it('the other signals of the record are kept: refused tools of earlier steps, earlier blocks, the stop', () => {
    expect(by.get('MCP-5')!.also).toEqual(expect.arrayContaining([{ category: 'tool', code: 'undeclared-tool' }, { category: 'tool', code: 'missing-tool' }, { category: 'human', code: 'stopped' }]));
    expect(by.get('MCP-12')!.also).toEqual(expect.arrayContaining([{ category: 'tool', code: 'missing-tool' }, { category: 'infra', code: 'checkout-missing' }]));
    expect(by.get('MCP-10')!.also.map((a) => a.code)).toEqual(expect.arrayContaining(['missing-ticket', 'checkout-missing']));
    expect(by.get('MCP-11')!.also.map((a) => a.code)).toContain('needs-decision');
    expect(by.get('MCP-12')!.why).toMatch(/^A retry started from a fresh checkout and lost the edits \(step change\): The checkout is fresh/);
    expect(failureLine(by.get('acme/dop#168')!)).toMatch(/^missing tool: A tool the step needs is not granted \(step report\): I could not comment on issue #168\. Then gitea:\S+ stopped it: the issue was closed\.$/);
  });
});

// ---------------------------------------------------------------- the analyzer, over a store
function world(o: { script?: (r: StructuredRequest) => unknown; failures?: string } = {}) {
  const clock = { t: Date.UTC(2026, 11, 28, 12) };
  const store = memState({ now: () => clock.t });
  let cat = loadCatalogue(EXAMPLES);
  if (o.failures) {
    const dir = mkdtempSync(join(tmpdir(), 'dop-fail-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    const pol = join(dir, 'policy.yaml');
    writeFileSync(pol, readFileSync(pol, 'utf8').replace('spec:\n', `spec:\n  context: { failures: ${o.failures} }\n`));
    cat = loadCatalogue(dir);
  }
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({ structured: { report: (r) => { requests.push(r); return (o.script ?? (() => ({ category: 'context', why: 'The agent lacked the ticket text in step change.', fix: 'Put the ticket text in the task.' })))(r); } }, costUsd: 0.003 });
  const fa = new FailureAnalyzer({ store, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  /** A task of a playbook that blocked in a step with `reason` and was stopped by a person. */
  const failed = (key: string, playbook: string, reason: string, stopIt = true) => {
    store.upsertTask({ key, workspace: 'acme', title: `Task ${key}`, state: 'New', playbook });
    const mv = (from: string, to: string, why: string, actor = 'core') => { store.setTaskState(key, to as never); store.audit({ task: key, actor, kind: 'task.state', data: { from, to, reason: why } }); };
    mv('New', 'Triaged', `playbook ${playbook}`, 'coordinator'); mv('Triaged', 'Planned', 'plan v1', 'coordinator'); mv('Planned', 'Executing', 'step change');
    store.audit({ task: key, actor: 'core', kind: 'step.blocked', data: { step: 'change', by: 'agent', outcome: 'blocked', reason } });
    mv('Executing', 'Blocked', `step change blocked: ${reason.slice(0, 40)}`);
    if (stopIt) { mv('Blocked', 'Failed', 'stopped by lee: not needed', 'lee'); store.audit({ task: key, actor: 'lee', kind: 'task.stopped', data: { from: 'Blocked', reason: 'not needed' } }); }
  };
  return { store, cat, fa, requests, clock, failed };
}

describe('the analyzer', () => {
  it('the first turn classifies the failures from before, by the rules only, once; later ones as they come; an unsure new one gets one model call', async () => {
    const w = world();
    w.failed('acme/infra#1', 'p6-terraform-change', 'I could not comment on the issue: my Gitea tools only read.');
    w.failed('acme/infra#2', 'p6-terraform-change', 'Something odd happened and I stopped.');
    const first = await w.fa.tick();
    expect(first).toMatchObject({ backfilled: 2, classified: 0, explained: 0, errors: [] });
    expect(w.requests).toHaveLength(0);
    const rows = w.store.auditOf(['task.failure']);
    expect(rows.map((r) => [r.task, (r.data as { category: string }).category, (r.data as { by: string }).by])).toEqual([['acme/infra#1', 'tool', 'rules'], ['acme/infra#2', 'plan', 'rules']]);
    expect(w.store.auditOf(['task.failure.start'])[0]).toMatchObject({ data: { workspace: 'acme', backfilled: 2 } });
    expect((await w.fa.tick())).toMatchObject({ classified: 0, backfilled: 0 });
    // a new unsure failure: the rules say "plan, low", the model writes the why and the fix, within its cap
    w.clock.t += 60_000;
    w.failed('acme/infra#3', 'p6-terraform-change', 'Something else odd happened.');
    const t = await w.fa.tick();
    expect(t).toMatchObject({ classified: 1, explained: 1 });
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]).toMatchObject({ role: 'report', use: 'failure', model: 'claude-opus-5-6', maxBudgetUsd: 0.05 });
    expect(w.requests[0]!.prompt).toContain('step change blocked (agent): Something else odd happened.');
    const f = w.fa.of('acme/infra#3')!;
    expect(f).toMatchObject({ category: 'context', by: 'model', why: 'The agent lacked the ticket text in step change.', fix: { text: 'Put the ticket text in the task.' }, agent: 'terraform-specialist', playbook: 'p6-terraform-change' });
    expect(w.store.auditOf(['model.usage']).map((r) => (r.data as { what: string }).what)).toEqual(['failure']);
    expect(w.fa.spentToday()).toBe(0.003);
    // a sure one never asks the model
    w.failed('acme/infra#4', 'p6-terraform-change', 'I could not comment on the issue: my Gitea tools only read.');
    await w.fa.tick();
    expect(w.requests).toHaveLength(1);
    // a task that moves again (retried, blocked anew) is analysed again
    expect(w.fa.pending()).toEqual([]);
  });
  it('the daily cap and the switch: no model call once spent, none when explain is off; rules still run', async () => {
    const w = world({ failures: '{ usdPerDay: 0.005, usdPerItem: 0.004 }' });
    await w.fa.tick();
    w.failed('acme/infra#5', 'p6-terraform-change', 'Odd one.');
    w.failed('acme/infra#6', 'p6-terraform-change', 'Odd two.');
    await w.fa.tick();
    await w.fa.tick();
    expect(w.requests).toHaveLength(1);
    expect(w.fa.modelBlocked()).toMatch(/budget of today is spent/);
    expect(w.fa.of('acme/infra#6')).toMatchObject({ by: 'rules', confidence: 'low' });
    const off = world({ failures: '{ explain: false }' });
    await off.fa.tick();
    off.failed('acme/infra#7', 'p6-terraform-change', 'Odd three.');
    expect(await off.fa.tick()).toMatchObject({ classified: 1, explained: 0 });
    expect(off.requests).toHaveLength(0);
    expect(off.fa.modelBlocked()).toMatch(/off/);
    const none = world({ failures: '{ enabled: false }' });
    none.failed('acme/infra#8', 'p6-terraform-change', 'Odd four.');
    expect(await none.fa.tick()).toMatchObject({ classified: 0, backfilled: 0 });
  });
  it('the summary: per playbook and per agent, counts per category, the most common fixes; stops without a block are not a fix', async () => {
    const w = world();
    w.failed('acme/infra#11', 'p6-terraform-change', 'I could not comment on the issue: my Gitea tools only read.');
    w.failed('acme/infra#12', 'p6-terraform-change', 'I could not comment on the issue: my Gitea tools only read.');
    w.failed('acme/infra#13', 'p6-terraform-change', 'The checkout is incomplete: no packages/ folder.');
    w.failed('acme/ci#14', 'p5-red-ci', 'The tools refuse to read the file ("refused: cannot read").');
    w.failed('acme/ci#15', 'p5-red-ci', 'blocked but not stopped: refused: cannot read', false);
    await w.fa.tick();
    const s = w.fa.summary(30);
    expect(s).toMatchObject({ days: 30, failed: 4, blocked: 1, categories: { tool: 2, context: 1, permission: 1 } });
    expect(s.playbooks.map((r) => [r.name, r.agent, r.failed, r.top])).toEqual([['p6-terraform-change', 'terraform-specialist', 3, 'tool'], ['p5-red-ci', 'ci-fixer', 1, 'permission']]);
    expect(s.agents.map((r) => [r.name, r.failed, r.top, r.categories])).toEqual([['terraform-specialist', 3, 'tool', { tool: 2, context: 1 }], ['ci-fixer', 1, 'permission', { permission: 1 }]]);
    expect(s.fixes[0]).toMatchObject({ code: 'missing-tool', n: 2, href: '#settings/ai/agents/terraform-specialist' });
    expect(s.playbooks[0]!.fixes.map((x) => x.code)).toEqual(['missing-tool', 'wrong-checkout']);
    expect(s.model).toMatchObject({ on: true, usdPerDay: 0.05, spentToday: 0 });
    w.clock.t += 40 * 86_400_000;
    expect(w.fa.summary(30).failed).toBe(0);
  });
});

describe('the reasons (owner 2026-12-30: the Failures page says why, not only a category)', () => {
  it('one per cause, counted failed and blocked apart, with the one action and the newest examples; a recipe or an agent narrows it', async () => {
    const w = world();
    w.failed('acme/infra#21', 'p6-terraform-change', 'I could not comment on the issue: my Gitea tools only read.');
    w.clock.t += 1000;
    w.failed('acme/infra#22', 'p6-terraform-change', 'I could not comment on the issue: my Gitea tools only read.');
    w.failed('acme/infra#23', 'p6-terraform-change', 'The checkout is incomplete: no packages/ folder.', false);
    w.failed('acme/ci#24', 'p5-red-ci', 'The tools refuse to read the file ("refused: cannot read").');
    await w.fa.tick();
    const s = w.fa.summary(30);
    expect(s.scope).toBeNull();
    expect(s.reasons.map((r) => [r.code, r.n, r.failed, r.blocked, r.do])).toEqual([['missing-tool', 2, 2, 0, 'Grant the tool'], ['refused', 1, 1, 0, 'Allow it in Permissions'], ['wrong-checkout', 1, 0, 1, 'Name the right branch']]);
    const mt = s.reasons[0]!;
    expect(mt.examples.map((x) => x.task)).toEqual(['acme/infra#22', 'acme/infra#21']);
    expect(mt.examples[0]).toMatchObject({ title: 'Task acme/infra#22', state: 'Failed', why: expect.stringContaining('could not comment'), ended: { by: 'lee', reason: 'not needed' } });
    expect(mt.fix).toMatchObject({ href: '#settings/ai/agents/terraform-specialist' });
    // each row of Fail most carries its own top reasons
    expect(s.playbooks[0]).toMatchObject({ name: 'p6-terraform-change', reasons: [{ code: 'missing-tool', n: 2 }, { code: 'wrong-checkout', n: 1, blocked: 1 }] });
    expect(s.playbooks[0]!.builtin).toBeUndefined();
    const pb = w.fa.summary(30, { playbook: 'p6-terraform-change' });
    expect(pb).toMatchObject({ scope: { playbook: 'p6-terraform-change', agentOf: 'terraform-specialist' }, failed: 2, blocked: 1, categories: { tool: 2 } });
    expect(pb.reasons.map((r) => r.code)).toEqual(['missing-tool', 'wrong-checkout']);
    expect(w.fa.summary(30, { agent: 'ci-fixer' }).reasons.map((r) => r.code)).toEqual(['refused']);
    expect(w.fa.summary(30, { playbook: '' })).toMatchObject({ failed: 0, reasons: [] });
  });
  it('a built-in recipe (investigate): its row says built in, its fixes link the task, never an editor that does not exist; old stored links are made again', async () => {
    const w = world();
    w.failed('acme/ops#31', 'investigate', 'I stopped: a tool server I need ("gitea") isn\'t granted to me.');
    await w.fa.tick();
    const f = w.fa.of('acme/ops#31')!;
    expect(f.playbook).toBe('investigate');
    expect(f.fix.href).not.toMatch(/^#config\/Playbook/);
    const s = w.fa.summary(30);
    expect(s.playbooks.find((r) => r.name === 'investigate')).toMatchObject({ builtin: true, failed: 1 });
    expect(w.fa.summary(30, { playbook: 'investigate' }).scope).toMatchObject({ playbook: 'investigate', builtin: true });
    // a cause whose fix is the recipe's words: on a built-in one it is the task (its step log, its approvals)
    w.failed('acme/ops#32', 'investigate', 'Something odd happened and I stopped.');
    await w.fa.tick();
    expect(w.fa.of('acme/ops#32')!.fix).toMatchObject({ where: 'The task', href: '#task/acme%2Fops%2332' });
    // an analysis stored before: its editor link is replaced, its words stay
    const t = w.store.getTask('acme/ops#32')!;
    w.store.audit({ task: t.key, actor: 'core', kind: 'task.failure', data: { workspace: 'acme', ...f, task: t.key, code: 'verify-failed', category: 'plan', updated: t.updated, state: t.state, fix: { text: 'old words', where: 'playbook investigate', href: '#config/Playbook/investigate/shared/edit' } } });
    expect(w.fa.of(t.key)!.fix).toEqual({ text: 'old words', where: 'The task', href: '#task/acme%2Fops%2332' });
  });
});

// ---------------------------------------------------------------- API, MCP, chat
describe('the API, MCP and the chat', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('GET /api/tasks/<key> carries failure; GET /api/failures; MCP explain and task_status say why; the chat tool why_failed', async () => {
    const w = world();
    w.failed('MCP-14', 'p6-terraform-change', 'I could not comment on the issue: my Gitea tools only read.');
    await w.fa.tick();
    const dir = mkdtempSync(join(tmpdir(), 'dop-fail-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('lee', []);
    const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
    const reader = mcpTokens.add('claude', ['scope:tasks:read'], 'dopmcp_');
    const script: Script = { structured: {}, agent: () => ({ calls: [], text: 'ok' }) };
    const op = new Operator({ store: w.store, catalogue: w.cat, model: new ScriptedModel(script), workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, mcpTokens, failures: w.fa, now: () => w.clock.t, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const get = async (path: string) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${t}`, 'X-DOP': '1' } }); return { status: r.status, body: await r.json() as Record<string, any> }; };
    const v = (await get('/api/tasks/MCP-14')).body;
    expect(v.failure).toMatchObject({ task: 'MCP-14', category: 'tool', code: 'missing-tool', fix: { href: '#settings/ai/agents/terraform-specialist' }, ended: { by: 'lee', reason: 'not needed' } });
    const s = (await get('/api/failures')).body;
    expect(s).toMatchObject({ failed: 1, categories: { tool: 1 }, playbooks: [{ name: 'p6-terraform-change', agent: 'terraform-specialist' }] });
    expect((await get('/api/failures?days=12')).status).toBe(400);
    // one recipe's or one agent's failures with their reasons (the Failures page's filtered view)
    expect((await get('/api/failures?playbook=p6-terraform-change')).body).toMatchObject({ scope: { playbook: 'p6-terraform-change', agentOf: 'terraform-specialist' }, failed: 1, reasons: [{ code: 'missing-tool', n: 1, do: 'Grant the tool', examples: [{ task: 'MCP-14' }] }] });
    expect((await get('/api/failures?agent=ci-fixer')).body).toMatchObject({ scope: { agent: 'ci-fixer' }, failed: 0, reasons: [] });
    expect((await get('/api/failures?playbook=Bad%20Name')).status).toBe(400);
    let id = 0;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${reader}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
      const j = await r.json() as { result: { content: { text: string }[]; structuredContent?: Record<string, any> } };
      return { text: j.result.content[0]!.text, data: j.result.structuredContent ?? {} };
    };
    const ex = await tool('explain', { task: 'MCP-14' });
    expect(String(ex.data.say)).toMatch(/^task 14 failed\. missing tool: A tool the step needs is not granted \(step change\): I could not comment on the issue: my Gitea tools only read\. Then lee stopped it: not needed\. To fix: Grant agent terraform-specialist/);
    expect(ex.data.failure).toMatchObject({ category: 'tool', label: 'missing tool', where: 'Agent terraform-specialist → tool servers' });
    const st = await tool('task_status', { task: 'MCP-14' });
    expect(String(st.data.say)).toMatch(/failed .* ago\. Why: missing tool: /);
    expect(st.data.failure).toMatchObject({ category: 'tool' });
    // the chat agent's tools: why_failed, and the cause beside a failed ticket
    const chat = new ChatService({ store: w.store, workspace: 'acme', catalogue: () => w.cat, model: new ScriptedModel(script) });
    const tools = (chat as unknown as { tools(a: object): { name: string; run(i: Record<string, string>, s: AbortSignal): Promise<{ text: string; isError?: boolean }> }[] }).tools({ tools: [] });
    const why = tools.find((x) => x.name === 'why_failed')!;
    const out = await why.run({ task: 'MCP-14' }, new AbortController().signal);
    expect(out.text).toContain('cause: missing tool (missing-tool), by rules');
    expect(out.text).toContain('fix: Grant agent terraform-specialist');
    expect(out.text).toContain('evidence:\n- audit change');
    expect((await why.run({ task: 'NOPE-1' }, new AbortController().signal)).isError).toBe(true);
    expect((await tools.find((x) => x.name === 'tickets')!.run({}, new AbortController().signal)).text).toBe('MCP-14 Failed (cause: missing tool): Task MCP-14');
  });
});
