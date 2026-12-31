/**
 * "Allow all for this task" on a command card (SPEC §5.10.17, Allow all for this task, owner request 2026-12-31): a person approves the command
 * and lets the next W1 commands of the same task (or the same conversation, when it is about no task) run without a
 * card, within narrow limits. Safe by default:
 *
 * - W1 (or W0) only, and never a command that always asks (policy sshAlwaysAsk: it removes or stops something, changes
 *   access, reads a secret), a command an "always ask" permission rule names, or one that needs a second person;
 * - only on the targets (ssh server/host) approved in this task: a new host asks once, and its card offers to add it;
 * - it ends with the task (Done, Failed), after Policy `approvals.taskGrantHours` (default 4, at most 24), or when a
 *   person presses End; a kill switch stops every command anyway (the chat and the tasks do not run then);
 * - only a person signed in with a one-time code creates or extends it (the API refuses tokens, MCP and agents), and
 *   only while the two-person rule is off: with it on, the button is not offered (a second person approves each one);
 * - every command run under it is audited as `approval.granted_by_task` with the allowance id, and says so in the chat.
 *
 * Kept in the audit chain (made, extended, ended): nothing else to store, and the chain is the record anyway.
 */
import { randomUUID } from 'node:crypto';
import { sshAlwaysAsk, type Decision } from '@devops-operator/policy';
import type { Policy, SshSpec } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { sameWorkspace } from './profile-rename.js';

export const ALLOWANCE_MADE = 'approval.task_grant';
export const ALLOWANCE_EXTENDED = 'approval.task_grant_extended';
export const ALLOWANCE_ENDED = 'approval.task_grant_ended';
export const ALLOWANCE_USED = 'approval.granted_by_task';
export const ALLOWANCE_DEFAULT_HOURS = 4;
export const ALLOWANCE_MAX_HOURS = 24;
const HOUR = 3_600_000;
/** Task states after which an allowance holds no more. */
const ENDED_STATES = new Set(['Done', 'Failed']);

export class AllowanceError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** One host an allowance covers. */
export interface AllowanceTarget { server: string; host: string; production: boolean }

export interface TaskAllowance {
  id: string;
  /** `task:<key>` or `chat:<id>` (permissions.ts grantScope). */
  scope: string;
  task?: string;
  by: string;
  at: number;
  until: number;
  /** The highest tier it covers: always W1. */
  tier: 'W1';
  targets: AllowanceTarget[];
  /** Ended early: by whom, when, why (End, the task ended). */
  ended?: { by: string; at: number; why: string };
}

/** The hours an allowance holds: the Policy's approvals.taskGrantHours, else 4; never more than 24. */
export function allowanceHours(policy: Policy['spec'] | undefined): number {
  const h = policy?.approvals?.taskGrantHours;
  return typeof h === 'number' && Number.isFinite(h) && h > 0 ? Math.min(h, ALLOWANCE_MAX_HOURS) : ALLOWANCE_DEFAULT_HOURS;
}

/** Every allowance of this workspace from the audit (the last day), oldest first. */
export function allowances(store: StateStore, workspace: string, now = Date.now()): TaskAllowance[] {
  const rows = store.auditOf([ALLOWANCE_MADE, ALLOWANCE_EXTENDED, ALLOWANCE_ENDED], { sinceMs: Math.min(now, Date.now()) - (ALLOWANCE_MAX_HOURS + 1) * HOUR });
  const byId = new Map<string, TaskAllowance>();
  for (const r of rows) {
    const d = r.data as { workspace?: string; id?: string; scope?: string; task?: string; until?: number; target?: AllowanceTarget; why?: string; at?: number };
    if (!d.id || !sameWorkspace(workspace, d.workspace)) continue;
    if (r.kind === ALLOWANCE_MADE && d.scope && typeof d.until === 'number' && d.target) {
      byId.set(d.id, { id: d.id, scope: d.scope, ...(d.task ? { task: d.task } : {}), by: r.actor, at: d.at ?? r.at, until: d.until, tier: 'W1', targets: [d.target] });
      continue;
    }
    const a = byId.get(d.id);
    if (!a) continue;
    if (r.kind === ALLOWANCE_EXTENDED && d.target && !a.targets.some((t) => t.server === d.target!.server && t.host === d.target!.host)) a.targets.push(d.target);
    if (r.kind === ALLOWANCE_ENDED && !a.ended) a.ended = { by: r.actor, at: d.at ?? r.at, why: d.why ?? 'ended' };
  }
  return [...byId.values()];
}

/** Why an allowance holds no more (ended, expired, its task ended), or undefined while it holds. */
export function allowanceOver(store: StateStore, a: TaskAllowance, now = Date.now()): string | undefined {
  if (a.ended) return `ended by ${a.ended.by} (${a.ended.why})`;
  if (now >= a.until) return 'its hours are over';
  if (a.task) {
    const t = store.getTask(a.task);
    if (t && ENDED_STATES.has(t.state)) return `task ${a.task} is ${t.state}`;
  }
  return undefined;
}

/** The allowance in force for a task or conversation (`scope`), or undefined. */
export function activeAllowance(store: StateStore, workspace: string, scope: string, now = Date.now()): TaskAllowance | undefined {
  return allowances(store, workspace, now).filter((a) => a.scope === scope && !allowanceOver(store, a, now)).at(-1);
}

/** Every allowance in force in this workspace (for the Inbox and the task list). */
export function activeAllowances(store: StateStore, workspace: string, now = Date.now()): TaskAllowance[] {
  return allowances(store, workspace, now).filter((a) => !allowanceOver(store, a, now));
}

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
/** "W1 on db-1, db-2 until 21:00 UTC". */
export function allowanceLabel(a: TaskAllowance): string {
  return `${a.tier} on ${a.targets.map((t) => t.host).join(', ')} until ${hhmm(a.until)} UTC`;
}

export interface CoverInput {
  call: { kind: string; server: string; host?: string; argv?: string[] };
  decision: Decision;
  spec: SshSpec | undefined;
  /** The two-person rule in force now. */
  twoPerson: boolean;
}

/** Does this allowance let this command run without a card? `why` says why not. */
export function allowanceCovers(a: TaskAllowance, i: CoverInput): { ok: true } | { ok: false; why: string } {
  const d = i.decision;
  if (i.call.kind !== 'ssh' || !i.call.host || !i.call.argv) return { ok: false, why: 'it is not a server command' };
  if (d.verdict !== 'ask') return { ok: false, why: `it is ${d.verdict}` };
  if (d.tier !== 'W1' && d.tier !== 'W0') return { ok: false, why: `it is ${d.tier ?? 'X'}, above W1` };
  if (i.twoPerson || d.fourEyes) return { ok: false, why: 'the two-person rule is on: a second person approves it' };
  if (d.permission?.effect === 'ask') return { ok: false, why: `permission rule ${d.permission.id} always asks` };
  const always = sshAlwaysAsk(i.spec, i.call.argv);
  if (always) return { ok: false, why: `it always asks: ${always}` };
  if (!a.targets.some((t) => t.server === i.call.server && t.host === i.call.host)) return { ok: false, why: `${i.call.host} is not in the allowance (${a.targets.map((t) => t.host).join(', ')}): it asks once, and its card may add it` };
  return { ok: true };
}

export interface GrantInput {
  workspace: string;
  scope: string;
  task?: string;
  chat?: string;
  by: string;
  target: AllowanceTarget;
  hours: number;
  /** The card it was made from. */
  card?: string;
  now?: number;
}

/** Make an allowance for a scope, or add a host to the one in force there. Audited. */
export function grantAllowance(store: StateStore, g: GrantInput): TaskAllowance {
  const now = g.now ?? Date.now();
  const was = activeAllowance(store, g.workspace, g.scope, now);
  const base = { workspace: g.workspace, ...(g.chat ? { chat: g.chat } : {}), ...(g.card ? { card: g.card } : {}), at: now };
  if (was) {
    if (!was.targets.some((t) => t.server === g.target.server && t.host === g.target.host)) {
      store.audit({ ...(g.task ? { task: g.task } : {}), actor: g.by, kind: ALLOWANCE_EXTENDED, data: { ...base, id: was.id, target: g.target } });
      was.targets.push(g.target);
    }
    return was;
  }
  const hours = Math.min(Math.max(g.hours, 0), ALLOWANCE_MAX_HOURS);
  const id = `ta-${randomUUID().slice(0, 8)}`;
  const until = now + Math.round(hours * HOUR);
  store.audit({ ...(g.task ? { task: g.task } : {}), actor: g.by, kind: ALLOWANCE_MADE, data: { ...base, id, scope: g.scope, ...(g.task ? { task: g.task } : {}), until, tier: 'W1', target: g.target } });
  return { id, scope: g.scope, ...(g.task ? { task: g.task } : {}), by: g.by, at: now, until, tier: 'W1', targets: [g.target] };
}

/** End an allowance now (End on the card or the task header). Anyone signed in may end one: ending is always safe. */
export function endAllowance(store: StateStore, workspace: string, id: string, by: string, why = 'End pressed', now = Date.now()): TaskAllowance {
  const a = allowances(store, workspace, now).find((x) => x.id === id);
  if (!a) throw new AllowanceError(404, `no allowance ${id}`);
  const over = allowanceOver(store, a, now);
  if (over) throw new AllowanceError(409, `allowance ${id} holds no more: ${over}`);
  store.audit({ ...(a.task ? { task: a.task } : {}), actor: by, kind: ALLOWANCE_ENDED, data: { workspace, id, why, at: now } });
  a.ended = { by, at: now, why };
  return a;
}

/** A command ran under an allowance: the audit row, and the line the chat shows. */
export function allowanceUsed(store: StateStore, workspace: string, a: TaskAllowance, run: { actor: string; host: string; server: string; argv: string[]; chat?: string }): string {
  store.audit({ ...(a.task ? { task: a.task } : {}), actor: run.actor, kind: ALLOWANCE_USED, data: { workspace, allowance: a.id, by: a.by, server: run.server, host: run.host, argv: run.argv, ...(run.chat ? { chat: run.chat } : {}) } });
  return `Ran under ${a.by}'s task allowance (${allowanceLabel(a)}): \`${run.argv.join(' ')}\` on ${run.host}.`;
}

/** The allowance as the dashboard shows it: label, until, targets, and whether this viewer may end it. */
export function allowanceView(a: TaskAllowance): { id: string; by: string; until: number; tier: string; hosts: string[]; production: string[]; label: string; task?: string } {
  return { id: a.id, by: a.by, until: a.until, tier: a.tier, hosts: a.targets.map((t) => t.host), production: a.targets.filter((t) => t.production).map((t) => t.host), label: allowanceLabel(a), ...(a.task ? { task: a.task } : {}) };
}
