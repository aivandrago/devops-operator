/**
 * Why a task is not moving (task-why.ts, owner 2026-12-29): one answer per cause (questions, the pause, approvals, no
 * playbook, budgets, a failed check, permissions, a source that is off, retries used up, dop's own waits: a slot, a
 * lock, the quota window, a check outside), stall detection with the Policy's threshold, the notice once per wait (and
 * the quiet hours), the words for MCP, and the API: the task view, the task list, Needs you (one row per task) and
 * get_task / task_status.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, inQuiet, move, stallMinutesOf, taskWhy, whySay, WhyNotices, type McpActor, type Script, type TaskFailure, type TaskWhy, type WhyInput } from '../src/index.js';

const NOW = Date.UTC(2026, 11, 29, 14, 30);
const MIN = 60_000;

/** A record of a task as the store would give it: the fields each case changes on top. */
function input(o: Partial<WhyInput> & { state: WhyInput['task']['state'] }): WhyInput {
  const { state, ...rest } = o;
  return {
    task: { key: 'T-1', state, title: 'A task', updated: NOW - 5 * MIN, requester: 'mira', playbook: 'code-change' },
    now: NOW, plan: null, steps: [], rows: [{ seq: 1, at: NOW - 5 * MIN, actor: 'core', kind: 'task.state', data: { from: 'New', to: state, reason: 'moved' } }],
    run: { running: false, size: 0, wip: 3 }, stallMinutes: 15, ...rest,
  };
}
const failure = (o: Partial<TaskFailure>): TaskFailure => ({
  task: 'T-1', state: 'Blocked', category: 'tool', code: 'x', title: 't', why: 'w', fix: { text: 'fix it', where: 'Spend', href: '#settings/finance/spend' }, evidence: [], also: [],
  by: 'rules', confidence: 'high', playbook: 'code-change', agent: 'developer', updated: NOW - 5 * MIN, at: NOW, ...o,
});

describe('why a task is not moving: one answer per cause', () => {
  it('a task that ended has none', () => {
    expect(taskWhy(input({ state: 'Done' }))).toBeNull();
    expect(taskWhy(input({ state: 'Failed' }))).toBeNull();
  });

  it('Clarifying: dop asked the requester; Answer, the reminders, when it pauses', () => {
    const w = taskWhy(input({ state: 'Clarifying', question: { task: 'T-1', title: 't', kind: 'clarify', questions: ['Which repository keeps it?'], at: NOW - 3 * 3_600_000, reminders: 2, expires: NOW + 60 * MIN } }))!;
    expect(w).toMatchObject({ waitingOn: 'person', code: 'question', since: NOW - 3 * 3_600_000 });
    expect(w.reason).toBe('dop asked a question: "Which repository keeps it?" and waits for the requester mira (reminded 2 times)');
    expect(w.nextAction).toMatchObject({ id: 'answer', label: 'Answer', who: ['mira'], whoText: 'the requester mira', href: '#inbox/jobs/T-1' });
    expect(w.eta).toEqual({ at: NOW + 60 * MIN, what: 'it pauses then, unanswered (not failed)' });
    expect(w.headline).toMatch(/^Stopped: dop asked a question/);
  });

  it('Waiting: the question went unanswered past its expiry, paused not failed', () => {
    const w = taskWhy(input({ state: 'Waiting', question: { task: 'T-1', title: 't', kind: 'clarify', questions: ['a', 'b', 'c'], at: NOW - 80 * 3_600_000, reminders: 3, paused: true },
      rows: [{ seq: 2, at: NOW - 8 * 3_600_000, actor: 'core', kind: 'question.expired', data: { after: '72h' } }] }))!;
    expect(w).toMatchObject({ waitingOn: 'person', code: 'paused' });
    expect(w.reason).toBe('dop asked 3 questions and nobody answered in 72h: paused, not failed; an answer from the requester mira resumes it');
    expect(w.nextAction!.id).toBe('answer');
  });

  it('AwaitingApproval: the step, its tier, who approves (four eyes), Approve with the step', () => {
    const w = taskWhy(input({ state: 'AwaitingApproval', plan: { version: 1, steps: [{ id: 'fix', tier: 'W1', do: 'restart the unit' }] }, steps: [{ step: 'fix', state: 'awaiting-approval' }],
      approval: { step: 'fix', tier: 'W1', approvers: ['platform-lead'], fourEyes: true } }))!;
    expect(w.reason).toBe('step fix (W1) waits for approval by platform-lead, a second person (not its requester): restart the unit');
    expect(w.nextAction).toMatchObject({ id: 'approve', who: ['platform-lead'], api: { method: 'POST', path: '/api/tasks/T-1/approve', body: { step: 'fix' } } });
  });

  it('NeedsPlaybook (and blocked before its plan): Pick a playbook, or investigate read-only', () => {
    for (const state of ['NeedsPlaybook', 'Blocked'] as const) {
      const w = taskWhy(input({ state, playbookChoice: { reason: 'no playbook fits the ticket' } }))!;
      expect(w).toMatchObject({ waitingOn: 'person', code: 'no-playbook', reason: 'no playbook fits: no playbook fits the ticket' });
      expect(w.nextAction).toMatchObject({ id: 'pick-playbook', label: 'Pick a playbook' });
      expect(w.also.map((a) => a.id)).toEqual(['investigate']);
    }
  });

  it('the daily budget spent (CHAT-1): Raise the daily budget, then Retry; it renews at 00:00 UTC', () => {
    const w = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [{ id: 'plan', tier: 'R', do: 'plan' }] },
      failure: failure({ category: 'budget', code: 'budget-spent', why: 'The budget is spent: daily budget of $10 is spent' }) }))!;
    expect(w).toMatchObject({ waitingOn: 'person', code: 'budget-day' });
    expect(w.reason).toBe('the daily model budget of $10 is spent; it does not go on by itself, even tomorrow');
    expect(w.nextAction).toMatchObject({ id: 'raise-budget', label: 'Raise the daily budget', href: '#settings/finance/spend' });
    expect(w.also[0]).toMatchObject({ id: 'retry', api: { path: '/api/tasks/T-1/retry' } });
    expect(w.eta!.at).toBe(Date.UTC(2026, 11, 30));
    // it ran out on an earlier day: the budget renewed, Retry is the button now
    const old = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [] }, failure: failure({ category: 'budget', code: 'budget-spent', why: 'daily budget of $10 is spent' }),
      rows: [{ seq: 1, at: Date.UTC(2026, 11, 27, 17, 54), actor: 'core', kind: 'task.state', data: { to: 'Blocked', reason: 'daily budget of $10 is spent' } }] }))!;
    expect(old.reason).toBe('the daily model budget of $10 ran out on 2026-12-27; it has renewed since, but a blocked task does not go on by itself');
    expect(old.nextAction).toMatchObject({ id: 'retry', label: 'Retry' });
    expect(old.also.map((a) => a.id)).toEqual(['raise-budget']);
  });

  it("the task's own budget spent: Raise budget for this task", () => {
    const w = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [] }, failure: failure({ category: 'budget', code: 'budget-spent', why: 'task budget of $2 is spent' }) }))!;
    expect(w).toMatchObject({ code: 'budget-task', reason: "this task's budget of $2 is spent" });
    expect(w.nextAction!.label).toBe('Raise budget for this task');
    expect(w.eta).toBeNull();
    // with the Policy's budget per task: the button raises this task's budget right there (task-budget.ts)
    const r = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [] }, raiseUsd: 2, failure: failure({ category: 'budget', code: 'budget-spent', why: 'task budget of $2 is spent' }) }))!;
    expect(r.nextAction).toMatchObject({ id: 'raise-task-budget', label: "Raise this task's budget by $2", api: { method: 'POST', path: '/api/tasks/T-1/budget', body: { usd: 2 } } });
  });

  it('the check after the change failed with every step done (MCP-15): Check again; a dismissed re-plan says why', () => {
    const plan = { version: 2, steps: [{ id: 'read', tier: 'R', do: 'read' }, { id: 'pr', tier: 'W0', do: 'open a PR' }] };
    const w = taskWhy(input({ state: 'Blocked', plan, steps: [{ step: 'read', state: 'done' }, { step: 'pr', state: 'done' }],
      failure: failure({ category: 'plan', code: 'verify-failed', why: 'The result did not pass verification: PR #67 has a file the plan left out' }),
      fix: { task: 'T-1', category: 'plan', code: 'verify-failed', failureAt: 1, action: 'replan', safe: false, text: 'Plan again', status: 'dismissed', reason: 'step pr wrote already: a person decides', attempt: 0, by: 'rules', actor: 'mira', at: NOW } }))!;
    expect(w.reason).toBe('the check after the change failed: PR #67 has a file the plan left out; step pr wrote already: a person decides');
    expect(w.nextAction).toMatchObject({ id: 'check-again', label: 'Check again', api: { path: '/api/tasks/T-1/retry' } });
    // a drafted re-plan (live OPS-3): Check again first, Re-run with fix beside it
    const d = taskWhy(input({ state: 'Blocked', plan, steps: [{ step: 'read', state: 'done' }, { step: 'pr', state: 'done' }],
      failure: failure({ category: 'plan', code: 'verify-failed', why: 'The result did not pass verification: not a confirmed pass' }),
      fix: { task: 'T-1', category: 'plan', code: 'verify-failed', failureAt: 1, action: 'replan', safe: false, text: 'Plan again', status: 'drafted', reason: 'step pr wrote already: a person decides', attempt: 0, by: 'rules', actor: 'dop-autofix', at: NOW } }))!;
    expect(d.nextAction!.id).toBe('check-again');
    expect(d.also.map((a) => a.id)).toEqual(['rerun-fix', 'fix', 'stop']);
  });

  it("a tool call that needs a person's approval (OPS-4): open the playbook the fix names, Retry beside it", () => {
    const w = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [{ id: 'measure', tier: 'R', do: 'measure' }] }, steps: [{ step: 'measure', state: 'failed' }],
      failure: failure({ category: 'permission', code: 'needs-approval', why: "A tool call needs a person's approval (step measure): Only partly measured", fix: { text: 'The agent tried a write that needs a person: make it a plan step with an approval in the playbook.', where: 'playbook ops-disk-space', href: '#config/Playbook/ops-disk-space/shared/edit' } }) }))!;
    expect(w.reason).toMatch(/^A tool call needs a person's approval \(step measure\): Only partly measured\. The agent tried a write/);
    expect(w.nextAction).toMatchObject({ id: 'fix', label: 'Open playbook ops-disk-space', href: '#config/Playbook/ops-disk-space/shared/edit' });
    expect(w.also.map((a) => a.id)).toEqual(['retry', 'stop']);
  });

  it('a fix that waits for approval comes first; dop running a fix is its own turn', () => {
    const base = input({ state: 'Blocked', plan: { version: 1, steps: [] }, failure: failure({ category: 'tool', code: 'missing-tool', why: 'A tool is not granted' }) });
    const fx = { task: 'T-1', category: 'tool' as const, code: 'missing-tool', failureAt: 1, action: 'config' as const, safe: false, text: 'Grant agent developer the tool', attempt: 0, by: 'rules' as const, actor: 'dop-autofix', at: NOW - MIN };
    expect(taskWhy({ ...base, fix: { ...fx, status: 'proposed', proposal: 4 } })!.nextAction).toMatchObject({ id: 'approve-fix', api: { path: '/api/failures/T-1/fix', body: { action: 'approve' } } });
    const run = taskWhy({ ...base, fix: { ...fx, status: 'applied' } })!;
    expect(run).toMatchObject({ waitingOn: 'dop', code: 'autofix', nextAction: null });
    expect(run.headline).toMatch(/^Waiting: dop is running it again with a fix/);
  });

  it('retries used up: the same cause came back, a person decides', () => {
    const w = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [] }, failure: failure({ category: 'infra', code: 'network', why: 'A network or API error' }),
      fix: { task: 'T-1', category: 'infra', code: 'network', failureAt: 1, action: 'retry', safe: true, text: 'Retry', status: 'stopped', attempt: 1, by: 'rules', actor: 'dop-autofix', at: NOW } }))!;
    expect(w).toMatchObject({ code: 'retries-exhausted', waitingOn: 'person' });
    expect(w.reason).toMatch(/dop already ran it again once and the same cause came back/);
  });

  it('a repository the connection lacks: Grant read on it', () => {
    const w = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [] }, failure: failure({ category: 'permission', code: 'repo-scope', why: 'The repository is not in the connection',
      fix: { text: 'add it', where: 'Connections', href: '#connect', action: 'add-repo', addRepo: { agent: 'developer', via: 'gitea', repo: 'owner/ops', write: false } } }) }))!;
    expect(w.nextAction).toMatchObject({ id: 'grant', label: 'Grant read on owner/ops' });
  });

  it('a source that is off: not an error, it goes on by itself', () => {
    const w = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [] }, rows: [{ seq: 1, at: NOW - MIN, actor: 'core', kind: 'task.state', data: { to: 'Blocked', reason: 'source skt is off (Settings → Infrastructure → Operators): step a needs skt' } }] }))!;
    expect(w).toMatchObject({ code: 'source-off', reason: 'the source skt is off and a step needs it; it goes on by itself when the source is on again' });
    expect(w.nextAction!.label).toBe('Turn skt on');
  });

  it('dop waits on itself: a free slot, a lock another core holds, the quota window; no button', () => {
    const q = taskWhy(input({ state: 'Planned', run: { running: false, size: 3, wip: 3 } }))!;
    expect(q).toMatchObject({ waitingOn: 'dop', code: 'queued', nextAction: null, reason: 'queued: 3 tasks run now and the Policy lets 3 run at a time; it starts when one ends' });
    const l = taskWhy(input({ state: 'Executing', claim: { step: 'read', owner: 'core-7', leaseUntil: NOW + 10 * MIN } }))!;
    expect(l).toMatchObject({ waitingOn: 'dop', code: 'lock', eta: { at: NOW + 10 * MIN } });
    const quota = taskWhy(input({ state: 'Executing', steps: [{ step: 'read', state: 'waiting', result: { quota: 'model quota exceeded' }, updated: NOW - 2 * MIN }],
      watches: [{ id: 3, step: 'read', kind: 'until', status: 'active', nextAt: NOW + 12 * MIN, deadline: NOW + 72 * MIN }] }))!;
    expect(quota).toMatchObject({ waitingOn: 'dop', code: 'quota', eta: { at: NOW + 12 * MIN, what: 'it resumes by itself' } });
    expect(quota.headline).toMatch(/^Waiting: step read sleeps until the model's quota window opens/);
  });

  it("a check outside (CI, a ticket's status): external, the next look and when it gives up", () => {
    const w = taskWhy(input({ state: 'Executing', steps: [{ step: 'ci', state: 'waiting', updated: NOW - 4 * MIN }],
      watches: [{ id: 9, step: 'ci', kind: 'github-checks', status: 'active', nextAt: NOW + MIN, deadline: NOW + 60 * MIN, what: 'the checks of owner/repo@abc' }] }))!;
    expect(w).toMatchObject({ waitingOn: 'external', code: 'watch', reason: 'step ci waits on the checks of owner/repo@abc; no tokens until it ends', nextAction: null });
    expect(w.eta!.at).toBe(NOW + MIN);
  });

  it("a step's open ask, a sign-in that failed, the kill switch: a person", () => {
    expect(taskWhy(input({ state: 'Executing', asks: [{ id: 5, step: 'plan', to: ['sre'], at: NOW - MIN, questions: [{ text: 'Which host?' }] }] }))!)
      .toMatchObject({ waitingOn: 'person', code: 'ask', reason: 'step plan asks sre: "Which host?"', nextAction: { api: { path: '/api/questions/5/answer' } } });
    expect(taskWhy(input({ state: 'Executing', access: [{ credential: 'gitea-ro', error: '401', at: NOW - MIN }] }))!).toMatchObject({ code: 'access', nextAction: { id: 'grant', label: 'Grant access' } });
    expect(taskWhy(input({ state: 'Executing', killed: { reason: 'owner' } }))!).toMatchObject({ code: 'kill-switch', nextAction: { label: 'Turn the kill switch off' } });
  });

  it('a message that waits for its Send is said beside the reason', () => {
    const w = taskWhy(input({ state: 'Executing', run: { running: true, size: 1, wip: 3 }, drafts: [{ id: 1, kind: 'comment' }] }))!;
    expect(w.also.map((a) => a.label)).toContain('Send the message');
  });
});

describe('working, and stalled', () => {
  const plan = { version: 1, steps: [{ id: 'research', tier: 'R', do: 'find why the checkout lost its files' }] };
  it('dop is working: the step, its words, the last activity, the estimate', () => {
    const w = taskWhy(input({ state: 'Executing', plan, steps: [{ step: 'research', state: 'running' }], run: { running: true, size: 1, wip: 3 }, remainingMs: 6 * MIN,
      rows: [{ seq: 1, at: NOW - 6 * MIN, actor: 'core', kind: 'task.state', data: { to: 'Executing' } }, { seq: 2, at: NOW - 2 * MIN, actor: 'task-agent', kind: 'knowledge.search', data: { query: 'checkout', step: 'research' } }] }))!;
    expect(w).toMatchObject({ waitingOn: 'nothing', code: 'working', stalled: null, reason: 'step research: find why the checkout lost its files' });
    expect(w.working).toEqual({ step: 'research', doing: 'step research: find why the checkout lost its files', lastAt: NOW - 2 * MIN });
    expect(w.headline).toBe('dop is working: step research: find why the checkout lost its files');
    expect(w.eta).toEqual({ at: NOW + 6 * MIN, what: 'done around then (estimate)' });
  });

  it('no audit row and no worker output for longer than the threshold: stalled, with what it was last doing', () => {
    const rows = [{ seq: 1, at: NOW - 60 * MIN, actor: 'core', kind: 'task.state', data: { to: 'Executing' } }, { seq: 2, at: NOW - 40 * MIN, actor: 'task-agent', kind: 'knowledge.search', data: { query: 'old master', step: 'research' } },
      // a person's comment and the learn step are no progress of the task
      { seq: 3, at: NOW - 5 * MIN, actor: 'mira', kind: 'ticket.comment', data: {} }];
    const w = taskWhy(input({ state: 'Executing', plan, steps: [{ step: 'research', state: 'running' }], run: { running: true, size: 1, wip: 3 }, rows }))!;
    expect(w).toMatchObject({ waitingOn: 'dop', code: 'stalled', since: NOW - 40 * MIN });
    expect(w.stalled).toEqual({ minutes: 40, last: 'searching the knowledge for "old master" (step research)', lastAt: NOW - 40 * MIN });
    expect(w.headline).toBe('Stalled: no progress for 40 min while step research: find why the checkout lost its files; last it was searching the knowledge for "old master" (step research)');
    expect(w.nextAction!.id).toBe('open-session');
    expect(w.also.map((a) => a.id)).toEqual(['stop']);
    // the worker's screen still writes: not stalled
    expect(taskWhy(input({ state: 'Executing', plan, steps: [{ step: 'research', state: 'running' }], run: { running: true, size: 1, wip: 3 }, rows, session: { updated: NOW - MIN, step: 'research' } }))!.stalled).toBeNull();
    // the Policy's threshold: 1h
    expect(taskWhy(input({ state: 'Executing', plan, steps: [{ step: 'research', state: 'running' }], run: { running: true, size: 1, wip: 3 }, rows, stallMinutes: stallMinutesOf('1h') }))!.stalled).toBeNull();
  });

  it('stallMinutesOf: m, h, d, and 15 for anything else', () => {
    expect(stallMinutesOf(undefined)).toBe(15);
    expect(stallMinutesOf('30m')).toBe(30);
    expect(stallMinutesOf('2h')).toBe(120);
    expect(stallMinutesOf('1d')).toBe(1440);
    expect(stallMinutesOf('soon')).toBe(15);
  });
});

describe('the words for MCP and messages', () => {
  it('"stopped because …, since …. Next: press … (who): link"', () => {
    const w = taskWhy(input({ state: 'Blocked', plan: { version: 1, steps: [] }, failure: failure({ category: 'budget', code: 'budget-spent', why: 'daily budget of $10 is spent' }),
      rows: [{ seq: 1, at: NOW - 30 * MIN, actor: 'core', kind: 'task.state', data: { to: 'Blocked', reason: 'daily budget of $10 is spent' } }] }))!;
    expect(whySay(w, NOW, (hash) => `https://dop.example/#${hash}`)).toBe('T-1 stopped because the daily model budget of $10 is spent; it does not go on by itself, even tomorrow (since 14:00 UTC). Next: press Raise the daily budget (a person who may change the Policy (its approvers)): https://dop.example/#settings/finance/spend. The daily budget renews then (00:00 UTC); press Retry after: 2026-12-30 00:00 UTC.');
    const working = taskWhy(input({ state: 'Executing', run: { running: true, size: 1, wip: 3 } }))!;
    expect(whySay(working, NOW)).toBe('T-1 is working: in Executing (since 14:25 UTC).');
  });
});

describe('the notice: once per wait, the quiet hours', () => {
  const why = (o: Partial<TaskWhy> = {}): TaskWhy => ({ task: 'T-1', state: 'Blocked', waitingOn: 'person', code: 'budget-day', reason: 'the daily budget is spent', since: NOW - MIN, nextAction: null, also: [], eta: null, stalled: null, working: null, headline: 'Stopped: x', ...o });
  function notices(settings: { notify?: { slack?: string; quiet?: string; off?: boolean }; tz?: string }, now = { t: NOW }) {
    const store = new SqliteStateStore(':memory:');
    const sent: string[] = [];
    const n = new WhyNotices({ store, settings: () => settings, send: async (_c, to, text) => { sent.push(`${to}: ${text}`); return { ok: true }; }, now: () => now.t });
    return { store, n, sent };
  }

  it('a task that waits on a person is noticed once; the same wait never again; a new wait again', async () => {
    const { store, n, sent } = notices({ notify: { slack: 'C123' } });
    expect(await n.tick([why()])).toEqual({ noticed: ['T-1'], sent: ['T-1'], held: [] });
    expect(await n.tick([why()])).toEqual({ noticed: [], sent: [], held: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^C123: dop: T-1 stopped because the daily budget is spent/);
    expect(store.auditOf(['task.why.notice'], { task: 'T-1' })).toHaveLength(1);
    // a stall is noticed too; dop's own wait and plain work are not
    expect((await n.tick([why({ code: 'stalled', waitingOn: 'dop', stalled: { minutes: 20, last: 'x', lastAt: NOW } }), why({ task: 'T-2', waitingOn: 'dop', code: 'lock' }), why({ task: 'T-3', waitingOn: 'nothing', code: 'working' })])).noticed).toEqual(['T-1']);
    expect(store.auditOf(['task.why.notice']).map((r) => r.task)).toEqual(['T-1', 'T-1']);
  });

  it('inside the quiet hours: the row at once, Slack once they end; nothing at all when off; no channel: the dashboard only', async () => {
    const clock = { t: Date.UTC(2026, 11, 29, 23, 0) };
    const q = notices({ notify: { slack: 'C1', quiet: '22:00-08:00' } }, clock);
    expect(await q.n.tick([why()])).toEqual({ noticed: ['T-1'], sent: [], held: ['T-1'] });
    expect(q.sent).toEqual([]);
    clock.t = Date.UTC(2026, 11, 30, 9, 0);
    expect((await q.n.tick([why()])).sent).toEqual(['T-1']);
    expect((await q.n.tick([why()])).sent).toEqual([]);
    expect(q.sent).toHaveLength(1);
    const off = notices({ notify: { off: true, slack: 'C1' } });
    expect((await off.n.tick([why()])).noticed).toEqual([]);
    const none = notices({});
    expect(await none.n.tick([why()])).toEqual({ noticed: ['T-1'], sent: [], held: [] });
    expect(none.sent).toEqual([]);
  });

  it('inQuiet: over midnight, inside the day, in a time zone', () => {
    expect(inQuiet('22:00-08:00', Date.UTC(2026, 0, 1, 23, 30))).toBe(true);
    expect(inQuiet('22:00-08:00', Date.UTC(2026, 0, 1, 12, 0))).toBe(false);
    expect(inQuiet('12:00-13:00', Date.UTC(2026, 0, 1, 12, 30))).toBe(true);
    // 12:30 UTC is 15:30 in Moscow
    expect(inQuiet('15:00-16:00', Date.UTC(2026, 0, 1, 12, 30), 'Europe/Moscow')).toBe(true);
    expect(inQuiet(undefined, NOW)).toBe(false);
  });
});

// ---------------------------------------------------------------- the API
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-whyst-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  expect(readFileSync(join(dir, 'policy.yaml'), 'utf8')).toContain('prod:');
  const cat: Catalogue = loadCatalogue(dir);
  const store = new SqliteStateStore(':memory:');
  const script: Script = {
    structured: {
      triage: () => ({ summary: 'CI is red', environment: 'prod', playbook: 'p0-unknown', why: 'nothing else fits', inputs: [], questions: [], tags: [] }),
      plan: (req) => ({ steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: id })), risks: [], rollback: 'nothing' }),
      report: () => ({ outcome: 'done', summary: 'done', links: [] }),
    },
  };
  const clock = { t: Date.now() };
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', owner: 't', runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
  const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-whyst-t-')), 't.json'));
  const token = tokens.add('lee', []);
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, now: () => clock.t, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]);
  return { store, op, api, clock, token };
}
const actor = { name: 'ann', scopes: ['tasks:read'] } as unknown as McpActor;

describe('the API: task view, task list, Needs you, MCP', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  it('a step waiting for approval: the banner on the view and the list; MCP get_task and task_status say it', async () => {
    const w = world();
    api = w.api;
    w.op.intake({ key: 'ACME-1', title: 'CI is red on main' }, 'api');
    await w.op.run('ACME-1');
    const v = w.api.taskView('ACME-1');
    expect(v.task.state).toBe('AwaitingApproval');
    expect(v.why).toMatchObject({ waitingOn: 'person', code: 'approval', nextAction: { id: 'approve' } });
    expect(v.why!.headline).toMatch(/^Stopped: step \S+ \(W\d\) waits for approval by /);
    const { port } = await w.api.listen(0);
    const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${w.token}`, 'X-DOP': '1' } })).json() as Promise<Record<string, any>>;
    const list = await get('/api/tasks') as unknown as { key: string; why?: TaskWhy }[];
    expect(list.find((t) => t.key === 'ACME-1')!.why).toMatchObject({ code: 'approval' });
    expect((await get('/api/tasks/ACME-1')).why).toMatchObject({ code: 'approval' });
    // listed under Approvals already: not a second row of Needs you
    expect((await get('/api/inbox')).whyNeeds).toEqual([]);
    const t = w.api.mcpBackend().task('ACME-1') as { why: { waitingOn: string; say: string; nextAction: { label: string; link: string } } };
    expect(t.why.waitingOn).toBe('person');
    expect(t.why.nextAction.label).toBe('Approve');
    expect(t.why.say).toMatch(/^ACME-1 stopped because step \S+ \(W\d\) waits for approval by .*\. Next: press Approve \(/);
    // the approval is said in full already: the sentence is not said twice, the structured answer carries it
    const s = w.api.mcpBackend().voice!.status(actor, 'ACME-1') as { say: string; why: { code: string; say: string } };
    expect(s.say).not.toMatch(/stopped because/);
    expect(s.why.code).toBe('approval');
    expect(s.why.say).toMatch(/^ACME-1 stopped because step .* Next: press Approve/);
  });

  it('a working task that stalled: one row of Needs you for the task, the notice once', async () => {
    const w = world();
    api = w.api;
    w.op.intake({ key: 'ACME-2', title: 'Look at the disk' }, 'api');
    move(w.store, 'ACME-2', 'Triaged', 'core', 't');
    move(w.store, 'ACME-2', 'Planned', 'core', 't');
    move(w.store, 'ACME-2', 'Executing', 'core', 't');
    expect(w.api.whyOf('ACME-2')).toMatchObject({ code: 'working' });
    // nothing happened for an hour
    w.clock.t += 61 * MIN;
    const why = w.api.whyOf('ACME-2')!;
    expect(why).toMatchObject({ code: 'stalled', waitingOn: 'dop' });
    expect(why.stalled!.minutes).toBeGreaterThanOrEqual(60);
    const { port } = await w.api.listen(0);
    const ib = await (await fetch(`http://127.0.0.1:${port}/api/inbox`, { headers: { Authorization: `Bearer ${w.token}`, 'X-DOP': '1' } })).json() as { whyNeeds: { task: string; why: TaskWhy }[] };
    expect(ib.whyNeeds.map((x) => x.task)).toEqual(['ACME-2']);
    expect(ib.whyNeeds[0]!.why.headline).toMatch(/^Stalled: no progress for 6[01] min while reading the ticket|^Stalled: no progress for 6[01] min/);
    // task_status says it: "ACME-2 is stalled: no progress for …"
    expect((w.api.mcpBackend().voice!.status(actor, 'ACME-2') as { say: string }).say).toMatch(/ ACME-2 is stalled: no progress for 6[01] min while .* Next: press Open the session \(anyone signed in\): /);
    expect((await w.api.whyTick()).noticed).toEqual(['ACME-2']);
    expect((await w.api.whyTick()).noticed).toEqual([]);
    expect(w.store.auditOf(['task.why.notice'], { task: 'ACME-2' })[0]!.data).toMatchObject({ code: 'stalled', stalled: true, sent: false });
    // a Policy threshold of 2h: not stalled after 61 min
    expect(stallMinutesOf('2h')).toBe(120);
  });
});
