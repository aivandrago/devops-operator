/**
 * More budget for one task (owner 2026-12-29): "raise this task's budget by $N". The Policy's `budgets.usdPerTask` stays
 * as it is for every other task; this one task may spend that much more. Only a person raises it (the API checks: signed
 * in with a one-time code or a terminal a person signed in; never a token, MCP, an agent or a seat), each raise is at
 * most RAISE_MAX_USD and all of them together at most RAISE_TOTAL_MAX_USD, and each is an audit row
 * (`task.budget.raised`), which is also where the sum is read from, so it reads the same in both state stores.
 *
 * The task budget in force (operator.overBudget, the policy gate of its steps) is usdPerTask + the raises. The chat may
 * only draft a raise as a card (chat-budget.ts); the click is the person's.
 */
import type { StateStore } from '@devops-operator/state';

/** The most one raise adds, and all raises of one task together, in USD. */
export const RAISE_MAX_USD = 20;
export const RAISE_TOTAL_MAX_USD = 100;

export class TaskBudgetError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** What the raises of one task add to the Policy's task budget, in USD (0 when none). */
export function taskBudgetExtra(store: StateStore, task: string): number {
  // no task, no raises (an empty key must not read the raises of every task)
  if (!task) return 0;
  let sum = 0;
  for (const r of store.auditOf(['task.budget.raised'], { task })) sum += Number((r.data as { usd?: number }).usd) || 0;
  return Math.round(sum * 100) / 100;
}

/** The task budget in force for one task: the Policy's usdPerTask plus its raises; undefined when the Policy sets none. */
export function taskBudgetOf(store: StateStore, task: string, usdPerTask: number | undefined): number | undefined {
  return usdPerTask === undefined ? undefined : Math.round((usdPerTask + taskBudgetExtra(store, task)) * 100) / 100;
}

/** Record one raise (the caller checked it is a person). Returns the budget before and after. */
export function raiseTaskBudget(store: StateStore, i: { task: string; usd: number; by: string; usdPerTask: number | undefined; why?: string; via: string; chat?: string; card?: string }): { before: number | undefined; after: number | undefined; extra: number } {
  const usd = Math.round(Number(i.usd) * 100) / 100;
  if (!Number.isFinite(usd) || usd <= 0) throw new TaskBudgetError(400, 'usd: how much more, in USD, above 0');
  if (usd > RAISE_MAX_USD) throw new TaskBudgetError(400, `usd: at most $${RAISE_MAX_USD} at a time`);
  const extra = taskBudgetExtra(store, i.task);
  if (extra + usd > RAISE_TOTAL_MAX_USD) throw new TaskBudgetError(409, `${i.task} has $${extra} more already: at most $${RAISE_TOTAL_MAX_USD} more in all; raise the Policy's budget instead`);
  const before = taskBudgetOf(store, i.task, i.usdPerTask);
  store.audit({ task: i.task, actor: i.by, kind: 'task.budget.raised', data: { usd, before: before ?? null, after: before === undefined ? null : Math.round((before + usd) * 100) / 100, via: i.via, ...(i.why ? { why: i.why.slice(0, 300) } : {}), ...(i.chat ? { chat: i.chat } : {}), ...(i.card ? { card: i.card } : {}) } });
  return { before, after: taskBudgetOf(store, i.task, i.usdPerTask), extra: Math.round((extra + usd) * 100) / 100 };
}
