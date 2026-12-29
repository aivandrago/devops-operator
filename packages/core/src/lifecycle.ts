/**
 * The task state machine (SPEC §7). Every move is checked against this table and written to the audit.
 *
 * New → Triaged → (Clarifying) → Planned → (AwaitingApproval) → Executing → Verifying → Done
 *                      ↘ Blocked (needs a human) ↙              ↘ Failed
 *
 * Two states wait for a person without being failures: NeedsPlaybook (nothing fits, not even a built-in fallback
 * playbook: a person picks one, investigates read-only or drafts a new one) and Waiting (a question went unanswered past
 * its expiry: paused, an answer resumes it).
 */
import type { StateStore, Task, TaskState } from '@devops-operator/state';

export const TRANSITIONS: Record<TaskState, TaskState[]> = {
  New: ['Triaged', 'Clarifying', 'Blocked', 'NeedsPlaybook', 'Failed'],
  Triaged: ['Planned', 'Clarifying', 'Blocked', 'NeedsPlaybook', 'Failed'],
  Clarifying: ['Triaged', 'Blocked', 'NeedsPlaybook', 'Waiting', 'Failed'],
  Planned: ['AwaitingApproval', 'Executing', 'Blocked', 'Failed', 'Planned'],
  AwaitingApproval: ['Executing', 'Planned', 'Blocked', 'Failed', 'Triaged'], // Triaged: a person changed the playbook before any change ran
  Executing: ['AwaitingApproval', 'Verifying', 'Planned', 'Blocked', 'Failed'],
  Verifying: ['Done', 'Executing', 'Blocked', 'Failed'],
  Done: [],
  Blocked: ['New', 'Triaged', 'Planned', 'Failed'],   // New: triage again, when it blocked before a plan
  NeedsPlaybook: ['New', 'Triaged', 'Failed'],         // New: triage again; Triaged: a person picked the playbook
  Waiting: ['Clarifying', 'Triaged', 'Blocked', 'NeedsPlaybook', 'Failed'], // an answer resumes it where it waited
  Failed: [],
};

export const TERMINAL: TaskState[] = ['Done', 'Failed'];

export class TransitionError extends Error {
  constructor(readonly from: TaskState, readonly to: TaskState, key: string) {
    super(`${key}: cannot move from ${from} to ${to}`);
    this.name = 'TransitionError';
  }
}

export function canMove(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Move a task to a new state, or throw. A move to the same state is a no-op (no audit row) unless the table allows it. */
export function move(store: StateStore, key: string, to: TaskState, actor: string, reason: string): Task {
  const t = store.getTask(key);
  if (!t) throw new Error(`task ${key} not found`);
  if (t.state === to && !canMove(to, to)) return t;
  if (!canMove(t.state, to)) throw new TransitionError(t.state, to, key);
  const out = store.setTaskState(key, to);
  store.audit({ task: key, actor, kind: 'task.state', data: { from: t.state, to, reason } });
  // the time per state, for the estimates (SPEC §5.10.18): a figure, never a reason for the move to fail
  try { store.taskTimeMove(key, t.state, to, reason.startsWith('stopped by') ? { stopped: true } : {}); } catch { /* the estimate misses one sample */ }
  return out;
}
