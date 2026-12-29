/**
 * What dop asks a person on one task now, in one shape (SPEC §5.6.20): the questions to the requester while the task is
 * Clarifying (or Waiting: paused past their expiry), or the questions a plan step waits for (an ask of the step's agent, Before I start, or Ask a person) while
 * the task runs. The dashboard, the chat's answer card and the MCP tool answer_question all read this, and all send
 * through the same answer path of the API (ApiServer.answerQuestions).
 */
import type { StateStore } from '@devops-operator/state';
import { askedOf } from './ask-suggest.js';
import { listAsks, type Ask } from './task-knowledge.js';

export interface TaskQuestions {
  task: string;
  /** clarify: the task is Clarifying (answered as a comment on the ticket); ask: a plan step waits for an ask. */
  kind: 'clarify' | 'ask';
  /** The ask's id (kind ask). */
  ask?: number;
  /** What made the ask: a step's agent, Before I start, a person. */
  askKind?: Ask['kind'];
  /** The step that waits (kind ask). */
  step?: string;
  questions: { id: string; text: string }[];
  /** When it was asked: a draft made for an older question is not sent to a newer one. */
  at: number;
}

const ENDED = new Set(['Done', 'Failed']);

/** The questions task `key` waits for now, or null when it asks nothing. A step that waits for its ask comes first. */
export function questionsNow(store: StateStore, workspace: string, key: string): TaskQuestions | null {
  const t = store.getTask(key);
  if (!t || t.workspace !== workspace || ENDED.has(t.state)) return null;
  // Waiting: the questions went unanswered past their expiry (SPEC §7.4); they are still the ones an answer resumes it with
  if (t.state === 'Clarifying' || t.state === 'Waiting') {
    const a = askedOf(store, key);
    if (a && a.questions.length) return { task: key, kind: 'clarify', questions: a.questions.map((text, i) => ({ id: String(i + 1), text })), at: a.at };
  }
  const open = listAsks(store, { task: key }).filter((a) => a.status === 'open');
  if (!open.length) return null;
  const plan = store.getPlan(key);
  const waiting = new Set(plan ? store.getSteps(key, plan.version).filter((s) => s.state === 'waiting').map((s) => s.step) : []);
  const a = [...open].reverse().find((x) => x.step && waiting.has(x.step)) ?? open.at(-1)!;
  return { task: key, kind: 'ask', ask: a.id, askKind: a.kind, ...(a.step ? { step: a.step } : {}), questions: a.questions.map((q) => ({ id: q.id, text: q.text })), at: a.at };
}

/** Is `q` still the question a draft was made for (the same ask, or the same Clarifying round)? */
export function sameQuestion(q: TaskQuestions | null, d: { kind: TaskQuestions['kind']; ask?: number; at: number }): boolean {
  if (!q || q.kind !== d.kind) return false;
  return d.kind === 'ask' ? q.ask === d.ask : q.at === d.at;
}

/**
 * One text for n questions as n answers: "1. … 2. …" (or "1) …") split by their numbers when each of 1..n is there;
 * otherwise the whole text answers the first question and the others stay empty (the agent reads them together).
 */
export function splitAnswers(text: string, n: number): string[] {
  const t = text.trim();
  if (n <= 1) return [t];
  const parts = new Map<number, string>();
  let cur = 0;
  const lead: string[] = [];
  for (const line of t.split('\n')) {
    const m = /^\s*(\d{1,2})[.)]\s+(.*)$/.exec(line);
    if (m && Number(m[1]) === cur + 1) { cur = Number(m[1]); parts.set(cur, m[2]!); continue; }
    if (cur) parts.set(cur, `${parts.get(cur)}\n${line}`);
    else lead.push(line);
  }
  if (cur === n && !lead.join('').trim()) return Array.from({ length: n }, (_, i) => parts.get(i + 1)!.trim());
  return [t, ...Array.from({ length: n - 1 }, () => '')];
}

/** n answers as one text for a ticket comment: numbered when there is more than one question. */
export function joinAnswers(answers: string[]): string {
  const a = answers.map((x) => x.trim());
  if (a.length <= 1) return a[0] ?? '';
  return a.map((x, i) => `${i + 1}. ${x || '(no answer)'}`).join('\n');
}

// ---------------------------------------------------------------- open answers and duplicate questions (SPEC §5.6.20)

/**
 * What happens to the questions a person leaves open when they send the others: `decide` (the default) lets dop pick
 * the safest choice and state its assumption on the task (a W1 step still waits for approval); `later` keeps them open:
 * dop goes on with what it has and asks them again when it needs them.
 */
export type OpenChoice = 'decide' | 'later';

/** The line an open question gets in the answer, as dop (the triage, the plan, a step's agent) reads it. */
export const OPEN_TEXT: Record<OpenChoice, string> = {
  decide: '(open: dop decides. No answer was given: pick the safest choice that fits the ticket and the knowledge, and state the assumption)',
  later: '(open: ask again later. Go on without it where you can, and ask it again when the task cannot go on without it)',
};

/** The choice as given by a client: `later`, else `decide`; anything else is refused. */
export function openChoiceOf(v: unknown): OpenChoice {
  if (v === undefined || v === null || v === '' || v === 'decide') return 'decide';
  if (v === 'later') return 'later';
  throw new Error('open is "decide" (dop decides the open ones) or "later" (ask them again later)');
}

/** An answer that is not one: empty, the draft's placeholder, "(no answer)", "?", an open marker. */
export function isOpenAnswer(s: string | undefined): boolean {
  const t = (s ?? '').trim();
  return !t || t === '?' || /^\(?no answer\)?$/i.test(t) || /^\[open[:\]]/i.test(t) || /^\(open: /i.test(t);
}

/**
 * Numbered answers with gaps: "1. … 3. …" for n questions gives [a, '', c]. Null when the text is not numbered that
 * way (a text before the first number, a number out of order or above n): then it answers the questions together.
 */
export function partialAnswers(text: string, n: number): string[] | null {
  const t = text.trim();
  if (n <= 1 || !t) return null;
  const parts = new Map<number, string>();
  let cur = 0;
  for (const line of t.split('\n')) {
    const m = /^\s*(\d{1,2})[.)]\s*(.*)$/.exec(line);
    if (m && Number(m[1]) > cur && Number(m[1]) <= n) { cur = Number(m[1]); parts.set(cur, m[2]!); continue; }
    if (!cur) { if (line.trim()) return null; continue; }
    parts.set(cur, `${parts.get(cur)}\n${line}`);
  }
  if (!cur) return null;
  return Array.from({ length: n }, (_, i) => { const a = (parts.get(i + 1) ?? '').trim(); return isOpenAnswer(a) ? '' : a; });
}

/**
 * The answers as one text for the task (Clarifying, as a ticket comment): one question answered is its answer as
 * written; else numbered, each open one with the line of the choice. `open`: the questions left open.
 */
export function composeAnswers(questions: string[], answers: string[], choice: OpenChoice): { text: string; open: string[]; answered: number } {
  const a = questions.map((_, i) => (isOpenAnswer(answers[i]) ? '' : answers[i]!.trim()));
  const open = questions.filter((_, i) => !a[i]);
  if (questions.length === 1 && a[0]) return { text: a[0], open, answered: 1 };
  const text = questions.length === 1 ? OPEN_TEXT[choice] : a.map((x, i) => `${i + 1}. ${x || OPEN_TEXT[choice]}`).join('\n');
  return { text, open, answered: a.filter(Boolean).length };
}

export { asksSame, dedupeQuestions, questionWords } from './question-dedupe.js';
