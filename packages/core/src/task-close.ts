/**
 * Closing a failed or blocked task (owner 2026-12-30, after the triage of 60 Failed tasks): a person says why it needs
 * nothing more (obsolete, done another way, a duplicate of another task, won't do) and the task leaves the Failed count,
 * the default lists and Why tasks fail; it stays under the Closed filter, and Undo brings it back.
 *
 * No state schema of its own: the marker is the task's newest audit row of `task.closed` / `task.close.undone` (the
 * audit is the record, one row per task, also in bulk). A blocked task is stopped first (it ends Failed, its
 * credentials are revoked, as Stop does); Undo takes the marker away, a stopped task stays Failed.
 *
 * Only a person does it (the API checks): an API token, an MCP client or an agent never closes a task.
 */
import type { StateStore, Task } from '@devops-operator/state';

export const CLOSE_REASONS = ['obsolete', 'done-another-way', 'duplicate', 'wont-do'] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];
/** How the dashboard, the chat and the audit say each reason. */
export const CLOSE_REASON_TEXT: Record<CloseReason, string> = { obsolete: 'obsolete', 'done-another-way': 'done another way', duplicate: 'duplicate', 'wont-do': 'won\'t do' };
/** At most this many tasks in one bulk call. */
export const CLOSE_BULK_MAX = 200;

export interface TaskClosed {
  by: string;
  reason: CloseReason;
  /** duplicate: the task it repeats. */
  duplicateOf?: string;
  comment?: string;
  /** The state it was closed in (Blocked: it was stopped first). */
  from: Task['state'];
  at: number;
}

export const CLOSE_KINDS = ['task.closed', 'task.close.undone'];

/** "closed by lee: duplicate of MCP-3" — one line for a row, the chat and the voice. */
export function closedLine(c: TaskClosed): string {
  const why = c.reason === 'duplicate' && c.duplicateOf ? `duplicate of ${c.duplicateOf}` : CLOSE_REASON_TEXT[c.reason] ?? c.reason;
  return `closed by ${c.by}: ${why}${c.comment ? ` (${c.comment})` : ''}`;
}

const closedFrom = (row: { actor: string; at: number; data: unknown }): TaskClosed => {
  const d = (row.data ?? {}) as Partial<TaskClosed> & { duplicateOf?: string };
  return { by: row.actor, reason: (CLOSE_REASONS as readonly string[]).includes(String(d.reason)) ? d.reason as CloseReason : 'obsolete', ...(d.duplicateOf ? { duplicateOf: String(d.duplicateOf) } : {}),
    ...(d.comment ? { comment: String(d.comment) } : {}), from: (d.from ?? 'Failed') as Task['state'], at: row.at };
};

/** The closed tasks of a workspace by key (the newest close or undo of each task wins). */
export function closedTasks(store: StateStore, workspace: string): Map<string, TaskClosed> {
  const out = new Map<string, TaskClosed>();
  for (const r of store.auditOf(CLOSE_KINDS)) {
    if (!r.task) continue;
    const d = (r.data ?? {}) as { workspace?: string };
    if (d.workspace && d.workspace !== workspace) continue;
    if (r.kind === 'task.closed') out.set(r.task, closedFrom(r)); else out.delete(r.task);
  }
  return out;
}

/** One task's close, or undefined. */
export function closedOf(store: StateStore, key: string): TaskClosed | undefined {
  const r = store.auditOf(CLOSE_KINDS, { task: key }).at(-1);
  return r && r.kind === 'task.closed' ? closedFrom(r) : undefined;
}

export class TaskCloseError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'TaskCloseError'; }
}

export interface CloseInput { reason: string; duplicateOf?: string; comment?: string; bulk?: boolean }
export interface CloseResult { task: string; ok: boolean; closed?: TaskClosed | null; error?: string }

export interface TaskCloserOptions {
  store: StateStore;
  workspace: string;
  /** Stop a blocked task first (Operator.stop). */
  stop: (key: string, by: string, reason: string) => Promise<unknown>;
}

const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export class TaskCloser {
  constructor(private readonly o: TaskCloserOptions) {}

  private taskOf(key: string): Task {
    const t = this.o.store.getTask(key);
    if (!t || t.workspace !== this.o.workspace) throw new TaskCloseError(404, `no task ${key} in this profile`);
    return t;
  }

  /** Close one failed or blocked task with a reason; a blocked one is stopped first. Closing a closed one again is refused. */
  async close(key: string, by: string, i: CloseInput): Promise<TaskClosed> {
    const reason = String(i.reason ?? '') as CloseReason;
    if (!CLOSE_REASONS.includes(reason)) throw new TaskCloseError(400, `reason is one of ${CLOSE_REASONS.join(', ')}`);
    const dup = i.duplicateOf?.trim();
    if (reason === 'duplicate') {
      if (!dup) throw new TaskCloseError(400, 'a duplicate names the task it repeats (duplicateOf)');
      if (dup === key) throw new TaskCloseError(400, 'a task is no duplicate of itself');
      this.taskOf(dup);
    }
    const t = this.taskOf(key);
    if (t.state !== 'Failed' && t.state !== 'Blocked') throw new TaskCloseError(409, `${key} is ${t.state}: only a failed or blocked task is closed`);
    if (closedOf(this.o.store, key)) throw new TaskCloseError(409, `${key} is closed already`);
    const comment = i.comment ? clip(i.comment, 300) : undefined;
    const c: Omit<TaskClosed, 'by' | 'at'> = { reason, ...(reason === 'duplicate' ? { duplicateOf: dup! } : {}), ...(comment ? { comment } : {}), from: t.state };
    if (t.state === 'Blocked') await this.o.stop(key, by, closedLine({ ...c, by, at: 0 }).replace(/^closed by [^:]+: /, 'closed: '));
    this.o.store.audit({ task: key, actor: by, kind: 'task.closed', data: { workspace: this.o.workspace, ...c, ...(i.bulk ? { bulk: true } : {}) } });
    return closedOf(this.o.store, key)!;
  }

  /** Undo a close: the task is back in the lists (a task stopped by the close stays Failed). */
  undo(key: string, by: string, o: { bulk?: boolean } = {}): void {
    this.taskOf(key);
    const c = closedOf(this.o.store, key);
    if (!c) throw new TaskCloseError(409, `${key} is not closed`);
    this.o.store.audit({ task: key, actor: by, kind: 'task.close.undone', data: { workspace: this.o.workspace, reason: c.reason, closedBy: c.by, ...(o.bulk ? { bulk: true } : {}) } });
  }

  /** Several at once (bulk): each on its own, one audit row each; a refusal of one does not stop the others. */
  async closeMany(keys: string[], by: string, i: CloseInput): Promise<CloseResult[]> {
    const out: CloseResult[] = [];
    for (const k of bulkKeys(keys)) {
      try { out.push({ task: k, ok: true, closed: await this.close(k, by, { ...i, bulk: true }) }); } catch (e) { out.push({ task: k, ok: false, error: (e as Error).message }); }
    }
    return out;
  }
  undoMany(keys: string[], by: string): CloseResult[] {
    return bulkKeys(keys).map((k) => { try { this.undo(k, by, { bulk: true }); return { task: k, ok: true, closed: null }; } catch (e) { return { task: k, ok: false, error: (e as Error).message }; } });
  }
}

/** The keys of a bulk call: strings, no repeats, at most CLOSE_BULK_MAX. */
export function bulkKeys(keys: unknown): string[] {
  if (!Array.isArray(keys) || !keys.length) throw new TaskCloseError(400, 'tasks: a list of task keys');
  if (keys.length > CLOSE_BULK_MAX) throw new TaskCloseError(400, `at most ${CLOSE_BULK_MAX} tasks at once`);
  const out: string[] = [];
  for (const k of keys) {
    if (typeof k !== 'string' || !k.trim() || k.length > 200) throw new TaskCloseError(400, 'tasks: a list of task keys');
    if (!out.includes(k.trim())) out.push(k.trim());
  }
  return out;
}
