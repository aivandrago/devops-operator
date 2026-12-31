/**
 * Why a task is not moving (owner 2026-12-29: "I should never just wait for a task without understanding why it
 * stopped"). For every task that has not ended, one answer from the task's own record, code only and $0:
 *
 * - `waitingOn`: a person (an answer, an approval, a budget, a playbook, a grant, a decision), dop itself (a free slot,
 *   a lock another core holds, the model's quota window, a retry it runs by itself), something outside (a check, a
 *   ticket's status, an address it probes), or nothing (it works);
 * - `reason`: the cause in one plain sentence; `since`: when it began waiting (or last moved);
 * - `nextAction`: what moves it on, with the dashboard address or the API call and who may press it; `also`: other ways;
 * - `eta`: when dop waits on something it knows the time of (the next check, the quota window, the daily budget);
 * - `stalled`: a task that should be working (Executing, Verifying, …) with no audit row and no worker output for
 *   longer than the Policy's `spec.stalls.after` (default 15 minutes), with what it was last doing.
 *
 * The same answer is the banner of the task page, the line of its Inbox row, a row of Needs you when a person must act
 * (one per task) and the words of MCP get_task and task_status ("stopped because …, press …").
 */
import type { Task, TaskState } from '@devops-operator/state';
import type { TaskFailure } from './failures.js';
import type { FixPlan } from './autofix.js';
import type { QuestionWait } from './question-reminders.js';

export type WaitingOn = 'person' | 'dop' | 'external' | 'nothing';

/** A button of the banner: a dashboard address, or the API call it makes (POST), and who may press it. */
export interface WhyAction {
  id: 'answer' | 'approve' | 'retry' | 'check-again' | 'raise-budget' | 'raise-task-budget' | 'pick-playbook' | 'investigate' | 'grant' | 'approve-fix' | 'rerun-fix'
    | 'fix' | 'send' | 'source-on' | 'kill-switch' | 'open-session' | 'stop' | 'resume';
  label: string;
  href: string;
  api?: { method: 'POST'; path: string; body?: Record<string, unknown> };
  /** Names or roles that may press it; empty: any person signed in to the profile. */
  who: string[];
  /** Who may press it, in words ("platform-lead", "the requester mira", "anyone signed in"). */
  whoText: string;
}

export interface TaskWhy {
  task: string;
  state: TaskState;
  waitingOn: WaitingOn;
  /** The finer cause: question, paused, approval, budget-day, budget-task, verify-failed, queued, lock, quota, watch, stalled, working, … */
  code: string;
  /** One plain sentence, no trailing full stop. */
  reason: string;
  /** When it began to wait, or when it last moved (epoch ms). */
  since: number;
  nextAction: WhyAction | null;
  also: WhyAction[];
  /** dop knows when this ends or is looked at again. */
  eta: { at: number; what: string } | null;
  /** It should be working and nothing happened for this long. */
  stalled: { minutes: number; last: string; lastAt: number } | null;
  /** What dop is doing (a working task): the step and its words, the newest activity. */
  working: { step: string | null; doing: string; lastAt: number } | null;
  /** The banner's words: "Stopped: …", "Waiting: …", "Stalled: …", "dop is working: …". */
  headline: string;
}

/** One audit row of the task, as the record holds it (oldest first). */
export interface WhyRow { seq: number; at: number; actor: string; kind: string; data: unknown }

/** Everything the answer reads: the caller collects it from the store, the operator and the run loop. */
export interface WhyInput {
  task: Pick<Task, 'key' | 'state' | 'title' | 'updated' | 'requester' | 'playbook'>;
  now: number;
  plan: { version: number; steps: { id: string; tier: string; do: string }[] } | null;
  steps: { step: string; state: string; result?: unknown; updated?: number }[];
  /** The task's newest audit rows, oldest first (80 is plenty). */
  rows: WhyRow[];
  failure?: TaskFailure | null;
  fix?: FixPlan | null;
  /** The question dop asked the requester (Clarifying, Waiting), with its reminders and pause. */
  question?: QuestionWait | null;
  /** Open asks of its steps (Before I start, ask_person, Ask a person). */
  asks?: { id: number; step?: string; to?: string[]; at: number; questions: { text: string }[] }[];
  /** Sign-ins its steps could not get. */
  access?: { credential: string; error?: string; at: number }[];
  /** Messages that wait for a person's Send. */
  drafts?: { id: number; kind: string }[];
  /** Its watches that still wait (a step sleeps on them). */
  watches?: { id: number; step?: string; kind: string; status: string; nextAt: number; deadline: number; what?: string }[];
  /** The rule of the step that waits for approval. */
  approval?: { step: string; tier?: string; approvers: string[]; fourEyes: boolean } | null;
  /** The playbooks a person may pick (NeedsPlaybook, or blocked before its plan). */
  playbookChoice?: { reason: string } | null;
  killed?: { reason: string } | null;
  /** The run loop: is it at work on this task now, how many run and how many may. */
  run?: { running: boolean; size: number; wip: number };
  /** The claim of a step another core holds. */
  claim?: { step: string; owner: string; leaseUntil: number } | null;
  /** The worker's screen: when it last wrote, and its step. */
  session?: { updated: number; step?: string; ended?: number } | null;
  /** Machine time left of its estimate (p50), when known. */
  remainingMs?: number | null;
  /** Minutes without progress after which a working task counts as stalled. */
  stallMinutes: number;
  budgets?: { usdPerTask?: number; usdPerDay?: number };
  /** "Raise this task's budget by $N" (task-budget.ts): N, when the Policy sets a budget per task. */
  raiseUsd?: number;
}

const WORKING: TaskState[] = ['New', 'Triaged', 'Planned', 'Executing', 'Verifying'];
const ENDED: TaskState[] = ['Done', 'Failed'];

/** The default and the bounds of `spec.stalls.after`. */
export const STALL_DEFAULT_MIN = 15;

/** "15m", "2h" → minutes; the default for anything else. */
export function stallMinutesOf(after: string | undefined): number {
  const m = /^([1-9][0-9]{0,3})(m|h|d)$/.exec(after ?? '');
  if (!m) return STALL_DEFAULT_MIN;
  return Number(m[1]) * { m: 1, h: 60, d: 1440 }[m[2] as 'm' | 'h' | 'd'];
}

const clip = (s: string, n = 220) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const noDot = (s: string) => s.replace(/[.\s]+$/, '');
const many = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const enc = encodeURIComponent;
const anyone = 'anyone signed in';
const whoWords = (who: string[]) => (who.length ? who.join(' or ') : anyone);

/** The newest row of these kinds. */
const lastOf = (rows: WhyRow[], kinds: string[]) => { for (let i = rows.length - 1; i >= 0; i--) if (kinds.includes(rows[i]!.kind)) return rows[i]; return undefined; };
const dataOf = <T>(r: WhyRow | undefined) => (r?.data ?? {}) as T;

/** Rows that are no progress of the task itself (a person's comment, the learn step, a later analysis). */
const QUIET = new Set(['ticket.comment', 'knowledge.learn', 'knowledge.recheck', 'knowledge.recheck.start', 'task.failure', 'task.autofix', 'task.why.notice', 'chat.answer.drafted',
  'question.reminder', 'question.escalated', 'triage.offered', 'mcp.control', 'pr.merged']);

/** What an audit row says the task was doing, in a few words. */
export function doingOf(r: WhyRow): string {
  const d = (r.data ?? {}) as Record<string, unknown>;
  const step = typeof d.step === 'string' ? ` (step ${d.step})` : '';
  switch (r.kind) {
    case 'task.state': return `moved to ${String(d.to ?? '?')}${d.reason ? `: ${clip(String(d.reason), 120)}` : ''}`;
    case 'step.context': return `gathering the context of a step${step}`;
    case 'knowledge.search': return `searching the knowledge${d.query ? ` for "${clip(String(d.query), 60)}"` : ''}${step}`;
    case 'model.usage': return `a model call${d.what ? ` (${clip(String(d.what), 60)})` : ''}`;
    case 'step.start': case 'step.started': return `starting a step${step}`;
    case 'step.done': return `finished a step${step}`;
    case 'repo.checkout': return `checking out ${String(d.repo ?? 'the repository')}`;
    case 'worker.start': case 'worker.started': return 'starting its worker';
    case 'watch.probe': return 'checking what it waits on';
    case 'tool.call': return `calling ${String(d.tool ?? 'a tool')}${step}`;
    default: return `${r.kind.replace(/[._]/g, ' ')}${step}`;
  }
}

/** The daily budget renews at the next UTC midnight. */
const nextUtcDay = (now: number) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); };

/**
 * The answer for one task, or null for a task that ended. Pure: everything it reads is in `x`.
 */
export function taskWhy(x: WhyInput): TaskWhy | null {
  const t = x.task;
  if (ENDED.includes(t.state)) return null;
  const k = enc(t.key);
  const taskHref = `#task/${k}`;
  const sessionHref = `#inbox/tasks/${k}`;
  const moved = lastOf(x.rows, ['task.state']);
  const movedAt = moved?.at ?? t.updated;
  const movedWhy = String(dataOf<{ reason?: string }>(moved).reason ?? '');
  const requester = t.requester ? [t.requester] : [];
  const reqWords = t.requester ? `the requester ${t.requester}` : anyone;

  const act = (a: Omit<WhyAction, 'whoText'> & { whoText?: string }): WhyAction => ({ ...a, whoText: a.whoText ?? whoWords(a.who) });
  const retry = (label = 'Retry', id: WhyAction['id'] = 'retry'): WhyAction => act({ id, label, href: taskHref, api: { method: 'POST', path: `/api/tasks/${k}/retry` }, who: x.approval?.approvers ?? [] });
  const stop = (): WhyAction => act({ id: 'stop', label: 'Stop task', href: taskHref, api: { method: 'POST', path: `/api/tasks/${k}/stop`, body: { reason: 'stopped from the banner' } }, who: [] });
  const answer = (who: string[], whoText?: string): WhyAction => act({ id: 'answer', label: 'Answer', href: sessionHref, api: { method: 'POST', path: `/api/tasks/${k}/answer` }, who, ...(whoText ? { whoText } : {}) });
  const send = (n: number): WhyAction => act({ id: 'send', label: n === 1 ? 'Send the message' : `Send the ${n} messages`, href: taskHref, who: [] });
  const out = (o: Omit<TaskWhy, 'task' | 'state' | 'headline' | 'also' | 'eta' | 'stalled' | 'working'> & Partial<Pick<TaskWhy, 'also' | 'eta' | 'stalled' | 'working'>>): TaskWhy => {
    const r = noDot(o.reason);
    const also = [...(o.also ?? [])];
    // a message that waits for its Send is said beside any other reason, never instead of it
    if (x.drafts?.length && o.nextAction?.id !== 'send' && !also.some((a) => a.id === 'send')) also.push(send(x.drafts.length));
    const head = o.stalled ? `Stalled: ${r}` : o.waitingOn === 'nothing' ? `dop is working: ${r}` : o.waitingOn === 'person' ? `Stopped: ${r}` : `Waiting: ${r}`;
    return { task: t.key, state: t.state, also, eta: null, stalled: null, working: null, ...o, reason: r, headline: head };
  };

  // ---------------------------------------------------------------- a person must answer
  if (t.state === 'Clarifying' || t.state === 'Waiting') {
    const q = x.question;
    if (q && q.kind === 'clarify') {
      const n = q.questions.length;
      const asked = n === 1 ? `dop asked a question: "${clip(q.questions[0]!, 140)}"` : `dop asked ${many(n, 'question')}`;
      if (t.state === 'Waiting' || q.paused) {
        const exp = lastOf(x.rows, ['question.expired']);
        const after = String(dataOf<{ after?: string }>(exp).after ?? '');
        return out({ waitingOn: 'person', code: 'paused', reason: `${asked} and nobody answered${after ? ` in ${after}` : ''}: paused, not failed; an answer from ${reqWords} resumes it`,
          since: q.at, nextAction: answer(requester, reqWords) });
      }
      const rem = q.reminders ? ` (reminded ${q.reminders === 1 ? 'once' : `${q.reminders} times`})` : '';
      return out({ waitingOn: 'person', code: 'question', reason: `${asked} and waits for ${reqWords}${rem}`, since: q.at, nextAction: answer(requester, reqWords),
        eta: q.expires ? { at: q.expires, what: 'it pauses then, unanswered (not failed)' } : null });
    }
    if (t.state === 'Waiting') {
      return out({ waitingOn: 'person', code: 'paused', reason: movedWhy || 'paused until somebody answers on the ticket', since: movedAt, nextAction: answer(requester, reqWords) });
    }
    // Clarifying with no question written yet: triage is still at it, it counts as work below
  }

  // ---------------------------------------------------------------- a person must approve
  if (t.state === 'AwaitingApproval') {
    const a = x.approval;
    const step = a?.step ?? x.steps.find((s) => s.state === 'awaiting-approval')?.step ?? '?';
    const who = a?.approvers ?? [];
    const ps = x.plan?.steps.find((s) => s.id === step);
    const req = lastOf(x.rows, ['approval.requested']);
    return out({ waitingOn: 'person', code: 'approval', since: req?.at ?? movedAt,
      reason: `step ${step}${ps ? ` (${ps.tier})` : a?.tier ? ` (${a.tier})` : ''} waits for approval by ${whoWords(who)}${a?.fourEyes ? ', a second person (not its requester)' : ''}${ps ? `: ${clip(ps.do, 140)}` : ''}`,
      nextAction: act({ id: 'approve', label: 'Approve', href: taskHref, api: { method: 'POST', path: `/api/tasks/${k}/approve`, body: { step } }, who }) });
  }

  // ---------------------------------------------------------------- a person picks a playbook
  if (t.state === 'NeedsPlaybook' || (t.state === 'Blocked' && !x.plan && x.playbookChoice)) {
    return out({ waitingOn: 'person', code: 'no-playbook', since: movedAt, reason: `no playbook fits: ${clip(x.playbookChoice?.reason ?? (movedWhy || 'none of them matched the ticket'))}`,
      nextAction: act({ id: 'pick-playbook', label: 'Pick a playbook', href: taskHref, api: { method: 'POST', path: `/api/tasks/${k}/playbook` }, who: [] }),
      also: [act({ id: 'investigate', label: 'Investigate read-only', href: taskHref, api: { method: 'POST', path: `/api/tasks/${k}/investigate` }, who: [] })] });
  }

  // ---------------------------------------------------------------- blocked: the cause failures.ts named
  if (t.state === 'Blocked') return blocked(x, out, { act, retry, stop, taskHref, k, movedAt, movedWhy, requester, reqWords });

  // ---------------------------------------------------------------- working states: a person, dop, outside, or work
  if (x.killed && WORKING.concat(['Clarifying']).includes(t.state)) {
    return out({ waitingOn: 'person', code: 'kill-switch', since: movedAt, reason: `the kill switch is on (${clip(x.killed.reason, 120)}): nothing runs until a person turns it off`,
      nextAction: act({ id: 'kill-switch', label: 'Turn the kill switch off', href: '#inbox', who: [] }) });
  }
  const ask = (x.asks ?? []).at(-1);
  if (ask) {
    const who = ask.to ?? [];
    const q = ask.questions[0]?.text ?? '';
    return out({ waitingOn: 'person', code: 'ask', since: ask.at, reason: `${ask.step ? `step ${ask.step}` : 'dop'} asks ${who.length ? who.join(' or ') : 'a person'}${q ? `: "${clip(q, 140)}"` : ''}${ask.questions.length > 1 ? ` (+${ask.questions.length - 1} more)` : ''}`,
      nextAction: act({ id: 'answer', label: 'Answer', href: taskHref, api: { method: 'POST', path: `/api/questions/${ask.id}/answer` }, who }) });
  }
  if (x.access?.length) {
    const c = x.access[0]!;
    return out({ waitingOn: 'person', code: 'access', since: c.at, reason: `it could not sign in with ${c.credential}${c.error ? ` (${clip(c.error, 100)})` : ''}`,
      nextAction: act({ id: 'grant', label: 'Grant access', href: sessionHref, who: [] }) });
  }
  // a step that sleeps on a watch: the quota window, an answer, a check outside
  const waitingStep = x.steps.find((s) => s.state === 'waiting');
  const watch = (x.watches ?? []).filter((w) => w.status === 'active' && (!waitingStep || !w.step || w.step === waitingStep.step)).sort((a, b) => a.nextAt - b.nextAt)[0];
  if (watch) {
    const step = watch.step ?? waitingStep?.step;
    const quota = (waitingStep?.result as { quota?: string } | undefined)?.quota;
    if (watch.kind === 'until') {
      return out({ waitingOn: 'dop', code: quota ? 'quota' : 'timer', since: waitingStep?.updated ?? movedAt,
        reason: quota ? `step ${step} sleeps until the model's quota window opens (${clip(quota, 100)}); no tokens meanwhile` : `step ${step} sleeps until ${new Date(watch.nextAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
        nextAction: null, eta: { at: watch.nextAt, what: 'it resumes by itself' } });
    }
    if (watch.kind === 'pause') {
      // a person paused it (SPEC §5.13): it waits for a person's Resume, never counts as stalled or failed
      const pausedRow = lastOf(x.rows, ['task.paused']);
      const by = pausedRow?.actor;
      return out({ waitingOn: 'person', code: 'paused', since: pausedRow?.at ?? waitingStep?.updated ?? movedAt,
        reason: `${step === '(the check)' ? 'the check is' : `step ${step} is`} paused${by ? ` by ${by}` : ''}; it goes on when a person resumes it`,
        nextAction: act({ id: 'resume', label: 'Resume', href: taskHref, api: { method: 'POST', path: `/api/tasks/${k}/resume` }, who: [] }),
        also: [stop()], eta: { at: watch.deadline, what: 'it goes on by itself then' } });
    }
    if (watch.kind === 'answer') {
      return out({ waitingOn: 'person', code: 'ask', since: waitingStep?.updated ?? movedAt, reason: `step ${step} waits for a person's answer${watch.what ? ` (${clip(watch.what, 120)})` : ''}`,
        nextAction: act({ id: 'answer', label: 'Answer', href: taskHref, who: [] }), eta: { at: watch.deadline, what: 'it gives up waiting then' } });
    }
    return out({ waitingOn: 'external', code: 'watch', since: waitingStep?.updated ?? movedAt, reason: `step ${step} waits on ${watch.what ? clip(watch.what, 140) : `a ${watch.kind} check`}; no tokens until it ends`,
      nextAction: null, also: [act({ id: 'open-session', label: 'Open the session', href: sessionHref, who: [] })],
      eta: { at: watch.nextAt, what: `next look; it gives up at ${new Date(watch.deadline).toISOString().slice(0, 16).replace('T', ' ')} UTC` } });
  }
  if (x.claim && x.claim.leaseUntil > x.now && x.run && !x.run.running) {
    return out({ waitingOn: 'dop', code: 'lock', since: movedAt, reason: `step ${x.claim.step} is held by ${x.claim.owner} (another dop core); it goes on when that lock is released`,
      nextAction: null, eta: { at: x.claim.leaseUntil, what: 'the lock runs out then at the latest' } });
  }
  if (x.run && !x.run.running && x.run.size >= x.run.wip && WORKING.includes(t.state)) {
    return out({ waitingOn: 'dop', code: 'queued', since: movedAt, reason: `queued: ${many(x.run.size, 'task')} run now and the Policy lets ${x.run.wip} run at a time; it starts when one ends`, nextAction: null });
  }

  // ---------------------------------------------------------------- it works: what at, and is it stuck?
  const busy = [...x.rows].reverse().find((r) => !QUIET.has(r.kind));
  const lastAt = Math.max(busy?.at ?? 0, movedAt, x.session && !x.session.ended ? x.session.updated : 0);
  const running = x.steps.find((s) => s.state === 'running');
  const ps = running ? x.plan?.steps.find((s) => s.id === running.step) : undefined;
  const stage: Partial<Record<TaskState, string>> = { New: 'reading the ticket', Triaged: 'choosing how to do it', Clarifying: 'writing its questions', Planned: 'about to run the next step', Verifying: 'checking the result' };
  const doing = running ? `step ${running.step}${ps ? `: ${clip(ps.do, 140)}` : ''}` : stage[t.state] ?? `in ${t.state}`;
  const idle = x.now - lastAt;
  const lastWords = busy && busy.at >= lastAt - 1000 ? doingOf(busy) : x.session?.step ? `the worker's screen, step ${x.session.step}` : doingOf({ seq: 0, at: movedAt, actor: 'core', kind: 'task.state', data: dataOf(moved) });
  if (idle > x.stallMinutes * 60_000) {
    const min = Math.floor(idle / 60_000);
    return out({ waitingOn: 'dop', code: 'stalled', since: lastAt, reason: `no progress for ${min} min while ${doing}; last it was ${lastWords}`,
      stalled: { minutes: min, last: lastWords, lastAt }, working: { step: running?.step ?? null, doing, lastAt },
      nextAction: act({ id: 'open-session', label: 'Open the session', href: sessionHref, who: [] }), also: [stop()] });
  }
  return out({ waitingOn: 'nothing', code: 'working', since: movedAt, reason: doing, nextAction: null, working: { step: running?.step ?? null, doing, lastAt },
    eta: x.remainingMs && x.remainingMs > 0 ? { at: x.now + x.remainingMs, what: 'done around then (estimate)' } : null });
}

type Out = (o: Omit<TaskWhy, 'task' | 'state' | 'headline' | 'also' | 'eta' | 'stalled' | 'working'> & Partial<Pick<TaskWhy, 'also' | 'eta' | 'stalled' | 'working'>>) => TaskWhy;
interface Ctx {
  act: (a: Omit<WhyAction, 'whoText'> & { whoText?: string }) => WhyAction;
  retry: (label?: string, id?: WhyAction['id']) => WhyAction;
  stop: () => WhyAction;
  taskHref: string; k: string; movedAt: number; movedWhy: string; requester: string[]; reqWords: string;
}

/** A blocked task: the cause failures.ts named (or the reason it moved with), and what moves it on. */
function blocked(x: WhyInput, out: Out, c: Ctx): TaskWhy {
  const { act, retry, stop, taskHref, k, movedAt, movedWhy } = c;
  const f = x.failure ?? null;
  const fx = x.fix ?? null;
  const why = clip(noDot(f?.why ?? movedWhy ?? 'blocked'), 240);
  const fixHref = f?.fix.href ?? taskHref;
  const fixAct = (label?: string): WhyAction | undefined => (f ? act({ id: 'fix', label: label ?? (f.fix.where ? `Open ${f.fix.where}` : 'Fix it'), href: fixHref, who: [] }) : undefined);
  const autofix: WhyAction[] = [];
  if (fx?.status === 'proposed') autofix.push(act({ id: 'approve-fix', label: 'Approve fix', href: taskHref, api: { method: 'POST', path: `/api/failures/${k}/fix`, body: { action: 'approve' } }, who: [], whoText: 'a person who may approve the change (two-person rule)' }));
  if (fx?.status === 'drafted' && (fx.action === 'retry' || fx.action === 'replan')) autofix.push(act({ id: 'rerun-fix', label: 'Re-run with fix', href: taskHref, api: { method: 'POST', path: `/api/failures/${k}/fix`, body: { action: 'rerun' } }, who: [] }));
  const since = movedAt;

  // a source a step needs is off: not an error, it goes on when the source is on again
  const off = /^source (\S+) is off/.exec(movedWhy);
  if (off) {
    return out({ waitingOn: 'person', code: 'source-off', since, reason: `the source ${off[1]} is off and a step needs it; it goes on by itself when the source is on again`,
      nextAction: act({ id: 'source-on', label: `Turn ${off[1]} on`, href: '#settings/infrastructure/operators', who: [] }) });
  }
  // dop runs a fix by itself: it is dop's turn, not a person's
  if (fx?.status === 'applied' || fx?.status === 'approved') {
    return out({ waitingOn: 'dop', code: 'autofix', since: fx.at, reason: `dop is running it again with a fix: ${clip(fx.text, 160)}`, nextAction: null });
  }
  // the same cause came back after dop ran it again: retries are used up, a person decides
  if (fx?.status === 'stopped') {
    return out({ waitingOn: 'person', code: 'retries-exhausted', since, reason: `${why}; dop already ran it again once and the same cause came back, so a person decides`,
      nextAction: fixAct() ?? retry(), also: [...(fixAct() ? [retry()] : []), stop()] });
  }
  const code = f?.code ?? 'blocked';
  if (f?.category === 'budget' && code === 'budget-spent') {
    const day = /daily budget/i.test(f.why) || /daily budget/i.test(movedWhy);
    const amount = /\$([\d.]+)/.exec(f.why)?.[1];
    // the day it ran out is over: the budget renewed, but a blocked task never goes on by itself
    if (day && since < nextUtcDay(x.now) - 86_400_000) {
      return out({ waitingOn: 'person', code: 'budget-day', since,
        reason: `the daily model budget${amount ? ` of $${amount}` : ''} ran out on ${new Date(since).toISOString().slice(0, 10)}; it has renewed since, but a blocked task does not go on by itself`,
        nextAction: retry(), also: [act({ id: 'raise-budget', label: 'Raise the daily budget', href: fixHref, who: [], whoText: 'a person who may change the Policy (its approvers)' })] });
    }
    return out({ waitingOn: 'person', code: day ? 'budget-day' : 'budget-task', since,
      reason: day ? `the daily model budget${amount ? ` of $${amount}` : ''} is spent; it does not go on by itself, even tomorrow` : `this task's budget${amount ? ` of $${amount}` : ''} is spent`,
      // one task's own budget: "Raise this task's budget by $N" (task-budget.ts) adds N for this task only, a person
      nextAction: !day && x.raiseUsd ? act({ id: 'raise-task-budget', label: `Raise this task's budget by $${x.raiseUsd}`, href: taskHref, api: { method: 'POST', path: `/api/tasks/${k}/budget`, body: { usd: x.raiseUsd } }, who: [], whoText: 'a person signed in with a code (never a token or an agent)' })
        : act({ id: 'raise-budget', label: day ? 'Raise the daily budget' : 'Raise budget for this task', href: fixHref, who: [], whoText: 'a person who may change the Policy (its approvers)' }),
      also: [retry(day ? 'Retry (after the budget is raised or tomorrow)' : 'Retry (after the budget is raised)')],
      ...(day ? { eta: { at: nextUtcDay(x.now), what: 'the daily budget renews then (00:00 UTC); press Retry after' } } : {}) });
  }
  if (f?.category === 'budget') {
    return out({ waitingOn: 'person', code, since, reason: why, nextAction: retry(), also: [...(fixAct() ? [fixAct()!] : []), stop()] });
  }
  if (code === 'verify-failed' || code === 'edits-outside-plan') {
    const allDone = !!x.plan && x.plan.steps.every((s) => x.steps.find((r) => r.step === s.id)?.state === 'done');
    // why dop did not plan it again by itself ("step pr wrote already: a person decides")
    const note = fx?.reason && (fx.status === 'dismissed' || fx.status === 'drafted') ? `; ${noDot(fx.reason)}` : '';
    // every step done: checking again runs nothing that writes; a re-plan with fix comes beside it
    const main = allDone ? retry('Check again', 'check-again') : autofix[0] ?? retry();
    return out({ waitingOn: 'person', code, since, reason: `the check after the change failed: ${why.replace(/^The result did not pass verification:\s*/i, '')}${note}`,
      nextAction: main, also: [...autofix.filter((a) => a !== main), ...(fixAct() ? [fixAct()!] : []), stop()] });
  }
  if (f?.fix.action === 'add-repo' && f.fix.addRepo) {
    const r = f.fix.addRepo;
    return out({ waitingOn: 'person', code, since, reason: why,
      nextAction: act({ id: 'grant', label: `Grant ${r.write ? 'write' : 'read'} on ${r.repo}`, href: fixHref, who: [], whoText: 'a person who may change connections' }), also: [retry()] });
  }
  if (f && (f.category === 'permission' || f.category === 'tool')) {
    const grant = /grant|allow|permission|access|sign-in|connection/i.test(f.fix.text) && f.category === 'permission' && code !== 'needs-approval';
    return out({ waitingOn: 'person', code, since, reason: `${why}${f.fix.text ? `. ${noDot(f.fix.text)}` : ''}`,
      nextAction: autofix[0] ?? (grant ? act({ id: 'grant', label: 'Grant access', href: fixHref, who: [] }) : fixAct()!), also: [...autofix.slice(1), retry(), stop()] });
  }
  if (f && f.category === 'human' && code === 'question-unanswered') {
    return out({ waitingOn: 'person', code, since, reason: why, nextAction: act({ id: 'answer', label: 'Answer', href: taskHref, who: c.requester, whoText: c.reqWords }), also: [retry()] });
  }
  if (f && f.category === 'infra') {
    return out({ waitingOn: 'person', code, since, reason: `${why}; dop did not run it again by itself`, nextAction: autofix[0] ?? retry(), also: [...(fixAct() ? [fixAct()!] : []), stop()] });
  }
  if (f) {
    return out({ waitingOn: 'person', code, since, reason: `${why}${f.fix.text ? `. ${noDot(f.fix.text)}` : ''}`, nextAction: autofix[0] ?? retry(), also: [...(fixAct() ? [fixAct()!] : []), stop()] });
  }
  return out({ waitingOn: 'person', code: 'blocked', since, reason: why || 'blocked; the record names no cause yet', nextAction: retry(), also: [stop()] });
}

/** "since 14:02 UTC" for words outside the dashboard (MCP, a message); the date too on another day. */
export function clockUtc(at: number, now: number): string {
  const d = new Date(at).toISOString();
  // the clock on the same UTC day, the date with it on another
  return d.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? `${d.slice(11, 16)} UTC` : `${d.slice(0, 10)} ${d.slice(11, 16)} UTC`;
}

/** The answer in a sentence or two for MCP and messages: "CHAT-1 stopped because …, since …. Next: … (who); link". */
export function whySay(w: TaskWhy, now: number, link?: (hash: string) => string): string {
  const verb = w.stalled ? 'is stalled' : w.waitingOn === 'person' ? 'stopped because' : w.waitingOn === 'nothing' ? 'is working:' : 'is waiting:';
  const reason = w.stalled ? `: ${w.reason}` : ` ${w.reason}`;
  const since = ` (since ${clockUtc(w.since, now)})`;
  const next = w.nextAction ? ` Next: press ${w.nextAction.label} (${w.nextAction.whoText})${link ? `: ${link(w.nextAction.href.replace(/^#/, ''))}` : ''}.` : '';
  const eta = w.eta ? ` ${w.eta.what.charAt(0).toUpperCase()}${w.eta.what.slice(1)}: ${clockUtc(w.eta.at, now)}.` : '';
  return `${w.task} ${verb}${reason}${since}.${next}${eta}`;
}

/** A person must act: the task belongs in Needs you (a stall too: somebody should look). */
export const needsPerson = (w: TaskWhy | null): boolean => !!w && (w.waitingOn === 'person' || !!w.stalled);

// ---------------------------------------------------------------- the notice, once
/** The Policy's `spec.stalls.notify`. */
export interface WhyNotifySettings { slack?: string; quiet?: string; off?: boolean }

/** Is `now` inside "HH:MM-HH:MM" in the time zone (over midnight too)? */
export function inQuiet(quiet: string | undefined, now: number, tz?: string): boolean {
  const m = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(quiet ?? '');
  if (!m) return false;
  let hm: number;
  try {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
    hm = Number(p.find((x) => x.type === 'hour')!.value) * 60 + Number(p.find((x) => x.type === 'minute')!.value);
  } catch { const d = new Date(now); hm = d.getUTCHours() * 60 + d.getUTCMinutes(); }
  const from = Number(m[1]) * 60 + Number(m[2]), to = Number(m[3]) * 60 + Number(m[4]);
  return from <= to ? hm >= from && hm < to : hm >= from || hm < to;
}

/** One row a notice writes: which wait of which task it was for. */
interface NoticeRow { task: string; code: string; since: number; sent: boolean; held?: string }

/**
 * The notice when a task starts to wait on a person, or stalls: an audit row `task.why.notice` once per task and wait
 * (the same code since the same time is the same wait), which the dashboard's live stream and Needs you show; and, when
 * the Policy names a Slack channel and the connected bot can write, one message there. Inside the quiet hours the
 * message is held and sent once they end (the row says `held: quiet`); a wait that ended meanwhile sends nothing.
 * dop's own waits (a free slot, a lock, the quota window) and outside checks write nothing: the banner says them.
 */
export class WhyNotices {
  constructor(private readonly o: {
    store: { audit: (e: { task?: string; actor: string; kind: string; data?: unknown }) => unknown; auditOf: (kinds: string[], o?: { sinceMs?: number; task?: string }) => { task?: string | null; at: number; data: unknown }[] };
    settings: () => { notify?: WhyNotifySettings; tz?: string };
    send?: (channel: 'slack', to: string, text: string) => Promise<{ ok: boolean; note?: string }>;
    canSend?: () => boolean;
    link?: (hash: string) => string | undefined;
    now?: () => number;
    log?: (s: string) => void;
  }) {}

  /** The notices of the last two weeks, by task (the newest last). */
  private written(now: number): Map<string, NoticeRow[]> {
    const by = new Map<string, NoticeRow[]>();
    for (const r of this.o.store.auditOf(['task.why.notice'], { sinceMs: now - 14 * 86_400_000 })) {
      const d = r.data as NoticeRow;
      if (!r.task) continue;
      const l = by.get(r.task) ?? [];
      l.push({ ...d, task: r.task });
      by.set(r.task, l);
    }
    return by;
  }

  /** One pass over the answers of every task that has not ended. Returns the tasks noticed now (and those sent). */
  async tick(whys: Iterable<TaskWhy>): Promise<{ noticed: string[]; sent: string[]; held: string[] }> {
    const now = (this.o.now ?? Date.now)();
    const st = this.o.settings();
    const res = { noticed: [] as string[], sent: [] as string[], held: [] as string[] };
    if (st.notify?.off) return res;
    const seen = this.written(now);
    const quiet = inQuiet(st.notify?.quiet, now, st.tz);
    const slack = st.notify?.slack && this.o.send && (this.o.canSend?.() ?? true) ? st.notify.slack : undefined;
    for (const w of whys) {
      if (!needsPerson(w)) continue;
      const rows = seen.get(w.task) ?? [];
      const same = rows.filter((r) => r.code === w.code && r.since === w.since);
      const text = `dop: ${whySay(w, now, this.o.link ? (hash) => this.o.link!(hash) ?? `#${hash}` : undefined)}`;
      if (!same.length) {
        // the first notice of this wait: the dashboard has it at once; Slack now, or when the quiet hours end
        const send = !!slack && !quiet;
        let ok = false;
        if (send) { try { ok = (await this.o.send!('slack', slack!, text)).ok; } catch (e) { this.o.log?.(`why notice ${w.task}: ${(e as Error).message}`); } }
        this.o.store.audit({ task: w.task, actor: 'core', kind: 'task.why.notice', data: { task: w.task, code: w.code, since: w.since, waitingOn: w.waitingOn, stalled: !!w.stalled, reason: w.reason, sent: ok, ...(slack && quiet ? { held: 'quiet' } : {}), ...(slack ? { channel: 'slack' } : {}) } });
        res.noticed.push(w.task);
        if (ok) res.sent.push(w.task);
        if (slack && quiet) res.held.push(w.task);
        continue;
      }
      // held for the quiet hours, still the same wait: sent once they are over
      if (slack && !quiet && same.some((r) => r.held === 'quiet') && !same.some((r) => r.sent)) {
        let ok = false;
        try { ok = (await this.o.send!('slack', slack, text)).ok; } catch (e) { this.o.log?.(`why notice ${w.task}: ${(e as Error).message}`); }
        if (ok) {
          this.o.store.audit({ task: w.task, actor: 'core', kind: 'task.why.notice', data: { task: w.task, code: w.code, since: w.since, waitingOn: w.waitingOn, stalled: !!w.stalled, reason: w.reason, sent: true, channel: 'slack', after: 'quiet' } });
          res.sent.push(w.task);
        }
      }
    }
    return res;
  }
}
