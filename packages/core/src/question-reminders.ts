/**
 * Unanswered questions never fail a task by themselves (SPEC §7.4). For every question dop asked a person (a Clarifying
 * task, or a plan step that waits for its ask) the loop, code only and no tokens:
 *
 * - reminds at the Policy's `spec.questions.remind` waits (default 1 h, 8 h, 24 h after the question): an audit row
 *   `question.reminder`, which the Inbox counts and shows, the bell rings for (a production or staging task), and the
 *   outbox turns into a reminder on the ticket or the Slack thread when that channel is configured;
 * - asks a second person or role after `escalate.after` (default 24 h) when `escalate.to` is set (`question.escalated`);
 * - after `expire` (default 72 h; `never` keeps it waiting) a Clarifying task moves to Waiting: paused, not failed, and
 *   resumed by an answer. A step's ask stays where it is (the step already waits without tokens); the expiry is written.
 *
 * Each happens once per question: a new round of questions starts the clock again.
 */
import type { StateStore } from '@devops-operator/state';
import type { Policy } from '@devops-operator/resources';
import { move } from './lifecycle.js';
import { questionsNow, type TaskQuestions } from './task-questions.js';

export type QuestionSettings = NonNullable<Policy['spec']['questions']>;
export const DEFAULT_REMIND = ['1h', '8h', '24h'];
export const DEFAULT_ESCALATE_AFTER = '24h';
export const DEFAULT_EXPIRE = '72h';

/** "30m", "8h", "3d" in ms; undefined for anything else. */
export function waitMs(s: string | undefined): number | undefined {
  const m = /^([1-9][0-9]{0,3})(m|h|d)$/.exec(s ?? '');
  return m ? Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'] : undefined;
}

/** The plan in force: the Policy's, else the defaults. */
export function questionPlan(q: QuestionSettings | undefined): { remind: { after: string; ms: number }[]; escalate?: { after: string; ms: number; to: string[] }; expire?: { after: string; ms: number } } {
  const remind = (q?.remind ?? DEFAULT_REMIND).map((after) => ({ after, ms: waitMs(after)! })).filter((x) => x.ms).sort((a, b) => a.ms - b.ms);
  const ea = q?.escalate?.after ?? DEFAULT_ESCALATE_AFTER;
  const escalate = q?.escalate?.to?.length ? { after: ea, ms: waitMs(ea)!, to: q.escalate.to } : undefined;
  const ex = q?.expire ?? DEFAULT_EXPIRE;
  const expire = ex === 'never' ? undefined : { after: ex, ms: waitMs(ex)! };
  return { remind, ...(escalate?.ms ? { escalate } : {}), ...(expire?.ms ? { expire } : {}) };
}

/** What the Inbox shows of one question's wait. */
export interface QuestionWait {
  task: string;
  title: string;
  kind: TaskQuestions['kind'];
  step?: string;
  questions: string[];
  /** When it was asked; its age is now − at. */
  at: number;
  reminders: number;
  lastReminder?: number;
  nextReminder?: number;
  escalatedTo?: string[];
  /** When the task pauses (a Clarifying task), or paused. */
  expires?: number;
  /** The task paused: Waiting. */
  paused?: boolean;
  env?: string;
}

const sameRound = (q: { at: number; ask?: number }) => (r: { data: unknown }) => {
  const d = r.data as { at?: number; ask?: number };
  return d.at === q.at && (d.ask ?? undefined) === (q.ask ?? undefined);
};

/**
 * How far the round's reminders went: the highest reminder number written, not how many rows there are. A core that
 * was down jumps to the newest due reminder (n 3 as its first row), and a count would then see 1 < 3 and write n 3
 * again on every tick until there were three rows.
 */
const remindedUpTo = (rows: { data: unknown }[]): number => rows.reduce((m, r) => Math.max(m, Number((r.data as { n?: number }).n) || 0), 0);

export class QuestionReminders {
  constructor(private readonly o: { store: StateStore; workspace: string; settings: () => QuestionSettings | undefined; now?: () => number; log?: (s: string) => void }) {}
  private now(): number { return (this.o.now ?? Date.now)(); }

  /** Every question that waits now, with its reminders, escalation and expiry. */
  waits(): QuestionWait[] {
    const { store, workspace } = this.o;
    const plan = questionPlan(this.o.settings());
    const out: QuestionWait[] = [];
    for (const t of store.listTasks({ workspace, states: ['Clarifying', 'Executing', 'Waiting'] })) {
      const q = questionsNow(store, workspace, t.key);
      if (!q) continue;
      const same = sameRound(q);
      const rem = store.auditOf(['question.reminder'], { task: t.key }).filter(same);
      const esc = store.auditOf(['question.escalated'], { task: t.key }).filter(same).at(-1);
      const upTo = remindedUpTo(rem);
      const next = plan.remind[upTo];
      out.push({ task: t.key, title: t.title, kind: q.kind, ...(q.step ? { step: q.step } : {}), questions: q.questions.map((x) => x.text), at: q.at, reminders: upTo,
        ...(rem.length ? { lastReminder: rem.at(-1)!.at } : {}), ...(next ? { nextReminder: q.at + next.ms } : {}),
        ...(esc ? { escalatedTo: (esc.data as { to?: string[] }).to ?? [] } : {}),
        ...(plan.expire && q.kind === 'clarify' ? { expires: q.at + plan.expire.ms } : {}), ...(t.state === 'Waiting' ? { paused: true } : {}), ...(t.env ? { env: t.env } : {}) });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  /** One pass: the reminders, escalations and expiries that are due. Returns what it did, for the log. */
  tick(): { reminded: string[]; escalated: string[]; paused: string[] } {
    const { store, workspace } = this.o;
    const plan = questionPlan(this.o.settings());
    const now = this.now();
    const res = { reminded: [] as string[], escalated: [] as string[], paused: [] as string[] };
    for (const t of store.listTasks({ workspace, states: ['Clarifying', 'Executing'] })) {
      const q = questionsNow(store, workspace, t.key);
      if (!q) continue;
      const age = now - q.at;
      const same = sameRound(q);
      const base = { at: q.at, kind: q.kind, ...(q.ask !== undefined ? { ask: q.ask } : {}), ...(q.step ? { step: q.step } : {}), questions: q.questions.map((x) => x.text) };
      const sent = remindedUpTo(store.auditOf(['question.reminder'], { task: t.key }).filter(same));
      // only the newest due reminder: a core that was down for a day sends one, not three
      const due = plan.remind.filter((r) => age >= r.ms).length;
      if (due > sent) {
        const r = plan.remind[due - 1]!;
        store.audit({ task: t.key, actor: 'core', kind: 'question.reminder', data: { ...base, n: due, after: r.after, ageMs: age } });
        res.reminded.push(t.key);
      }
      if (plan.escalate && age >= plan.escalate.ms && !store.auditOf(['question.escalated'], { task: t.key }).some(same)) {
        store.audit({ task: t.key, actor: 'core', kind: 'question.escalated', data: { ...base, to: plan.escalate.to, after: plan.escalate.after, ageMs: age } });
        res.escalated.push(t.key);
      }
      if (plan.expire && age >= plan.expire.ms && !store.auditOf(['question.expired'], { task: t.key }).some(same)) {
        store.audit({ task: t.key, actor: 'core', kind: 'question.expired', data: { ...base, after: plan.expire.after, ageMs: age, paused: q.kind === 'clarify' } });
        if (q.kind === 'clarify') {
          move(store, t.key, 'Waiting', 'core', `no answer in ${plan.expire.after}: paused, not failed; an answer resumes it`);
          res.paused.push(t.key);
        }
      }
    }
    for (const k of res.reminded) this.o.log?.(`question reminder: ${k}`);
    for (const k of res.paused) this.o.log?.(`question unanswered past its expiry: ${k} is Waiting`);
    return res;
  }
}
