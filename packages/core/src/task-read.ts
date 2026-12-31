/**
 * get_task and list_tasks for a task's agent (owner 2026-12-30, after the triage of 60 Failed tasks): a follow-up (an
 * `-investigate` task, a theme task, a re-run) must read the dop tasks it is about (MCP-8, FIX-13, OPS-4), and before
 * this no tool read them ("none of my tools reads dop tasks").
 *
 * Read-only, this profile's workspace only, from the state store (no model, $0). Every text goes through the same
 * redaction as the API's answers to tokens (makeRedactor): a secret a ticket or a step result held is never shown.
 * Its own cap per task (`TASK_READ_CALLS`), counted apart from the knowledge searches; each call is an audit row
 * `task.read`.
 */
import type { StateStore, Task } from '@devops-operator/state';
import type { AgentTool } from './model.js';

/** Reads of other tasks one task may make (get_task and list_tasks together), apart from search_knowledge's cap. */
export const TASK_READ_CALLS = 40;
const STATES = ['New', 'Triaged', 'Clarifying', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying', 'Done', 'Blocked', 'Failed', 'NeedsPlaybook', 'Waiting'];

export interface TaskReadOptions {
  store: StateStore;
  workspace: string;
  /** The task whose agent reads (its reads are counted against its cap). */
  task: string;
  step: string;
  redact: (s: string) => string;
  cap?: number;
}

const clip = (s: unknown, n: number): string => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** One task as an agent reads it: the ticket, the plan's steps and how each ended, how the task moved and why it stopped. */
export function taskReadView(store: StateStore, t: Task, red: (s: string) => string): Record<string, unknown> {
  const r = (s: unknown, n: number) => red(clip(s, n));
  const ticket = store.auditOf(['ticket'], { task: t.key }).at(-1)?.data as { title?: string; body?: string; url?: string } | undefined;
  const plan = store.getPlan(t.key);
  const steps = plan ? store.getSteps(t.key, plan.version) : [];
  const rec = new Map(steps.map((s) => [s.step, s]));
  const resultOf = (x: unknown): string => {
    if (typeof x === 'string') return x;
    const o = (x ?? {}) as { reason?: string; text?: string };
    return o.reason || o.text || '';
  };
  const audit = store.auditOf(['task.state', 'task.stopped', 'step.blocked', 'ticket.comment', 'task.closed', 'task.close.undone', 'pr.opened', 'report'], { task: t.key });
  const of = (k: string) => audit.filter((x) => x.kind === k);
  const closed = audit.filter((x) => x.kind === 'task.closed' || x.kind === 'task.close.undone').at(-1);
  return {
    key: t.key, title: r(t.title, 300), state: t.state, playbook: t.playbook ?? null, env: t.env ?? null, requester: t.requester ?? null, created: iso(t.created), updated: iso(t.updated),
    ticket: ticket ? { title: r(ticket.title ?? t.title, 300), body: r(ticket.body ?? '', 4000), ...(ticket.url ? { url: ticket.url } : {}) } : null,
    plan: plan ? plan.steps.map((s) => ({ id: s.id, do: r(s.do, 300), tier: s.tier, state: rec.get(s.id)?.state ?? 'pending', ...(rec.get(s.id)?.result !== undefined ? { result: r(resultOf(rec.get(s.id)!.result), 800) } : {}) })) : null,
    moves: of('task.state').slice(-12).map((x) => { const d = x.data as { from?: string; to?: string; reason?: string }; return { at: iso(x.at), by: x.actor, from: d.from ?? null, to: d.to ?? null, reason: r(d.reason ?? '', 400) }; }),
    blocks: of('step.blocked').slice(-5).map((x) => { const d = x.data as { step?: string; reason?: string; by?: string }; return { at: iso(x.at), step: d.step ?? null, by: d.by ?? null, reason: r(d.reason ?? '', 600) }; }),
    ...(of('task.stopped').length ? { stopped: ((x) => ({ at: iso(x.at), by: x.actor, reason: r((x.data as { reason?: string }).reason ?? '', 300) }))(of('task.stopped').at(-1)!) } : {}),
    ...(closed?.kind === 'task.closed' ? { closed: { at: iso(closed.at), by: closed.actor, ...(closed.data as object) } } : {}),
    pullRequests: of('pr.opened').map((x) => (x.data as { url?: string }).url).filter(Boolean),
    comments: of('ticket.comment').slice(-10).map((x) => { const d = x.data as { author?: string; text?: string }; return { by: d.author ?? x.actor, at: iso(x.at), text: r(d.text ?? '', 1000) }; }),
    ...(of('report').length ? { report: r((of('report').at(-1)!.data as { summary?: string }).summary ?? '', 1500) } : {}),
  };
}

/** get_task and list_tasks: read-only, this workspace only, redacted, capped per task. */
export function taskReadTools(o: TaskReadOptions): AgentTool[] {
  const cap = o.cap ?? TASK_READ_CALLS;
  const used = () => o.store.auditOf(['task.read'], { task: o.task }).length;
  const s = (props: Record<string, string>, required: string[]): AgentTool['schema'] => ({ type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, d]) => [k, { type: 'string' as const, description: d }])), required, additionalProperties: false });
  const gate = (tool: string, what: string): string | undefined => {
    const n = used();
    if (n >= cap) return `refused: this task read other tasks ${n} times already (the cap is ${cap}). Go on with what you have.`;
    o.store.audit({ task: o.task, actor: 'task-agent', kind: 'task.read', data: { step: o.step, tool, what: clip(what, 200) } });
    return undefined;
  };
  const mine = (key: string) => { const t = o.store.getTask(key); return t && t.workspace === o.workspace ? t : undefined; };
  return [
    {
      name: 'get_task',
      description: 'Read another dop task of this profile (MCP-8, FIX-13, OPS-4, owner/repo#7): its ticket, its plan with how each step ended, how it moved and why it blocked, failed or was stopped, its comments and pull requests. Read-only, local, costs nothing; secrets are redacted.',
      schema: s({ key: 'the task key, e.g. MCP-8' }, ['key']),
      run: async (i) => {
        const key = String(i.key ?? '').trim();
        const no = gate('get_task', key);
        if (no) return { text: no, isError: true };
        const t = key ? mine(key) : undefined;
        if (!t) return { text: `no task ${key} in this profile`, isError: true };
        return { text: JSON.stringify(taskReadView(o.store, t, o.redact), null, 1) };
      },
    },
    {
      name: 'list_tasks',
      description: 'List the dop tasks of this profile, newest change first: key, title, state, playbook. Filter by state and by words in the key or title. Read-only, local, costs nothing.',
      schema: s({ state: `only tasks in this state (${STATES.join(', ')})`, q: 'words that the key or title holds', limit: 'at most this many, 1 to 100 (default 30)' }, []),
      run: async (i) => {
        const state = String(i.state ?? '').trim();
        if (state && !STATES.includes(state)) return { text: `state is one of ${STATES.join(', ')}`, isError: true };
        const no = gate('list_tasks', `${state} ${i.q ?? ''}`);
        if (no) return { text: no, isError: true };
        const words = String(i.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const limit = Math.max(1, Math.min(100, Number(i.limit) || 30));
        const xs = o.store.listTasks({ workspace: o.workspace, ...(state ? { states: [state as Task['state']] } : {}) })
          .filter((t) => words.every((w) => `${t.key} ${t.title}`.toLowerCase().includes(w)))
          .sort((a, b) => b.updated - a.updated);
        const rows = xs.slice(0, limit).map((t) => `${t.key} · ${t.state} · ${o.redact(clip(t.title, 160))}${t.playbook ? ` · ${t.playbook}` : ''} · updated ${iso(t.updated)}`);
        return { text: rows.length ? `${rows.join('\n')}${xs.length > limit ? `\n… and ${xs.length - limit} more` : ''}` : 'no task matches' };
      },
    },
  ];
}
