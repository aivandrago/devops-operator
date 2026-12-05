/**
 * The dashboard's overview pages (SPEC §11): Day, Fleet and Improve. All three are read from the state store (audit,
 * tasks, watches) and the catalogue in force; nothing here calls a model.
 */
import type { Catalogue } from '@devops-operator/resources';
import type { AuditRow, StateStore, Task, TaskState } from '@devops-operator/state';

export type LaneKind = 'work' | 'watch' | 'you' | 'blocked' | 'queued';

export interface Segment { kind: LaneKind; from: number; to: number | null; note?: string }

export interface DayLane { key: string; title: string; agent?: string; segments: Segment[]; done?: number; failed?: number }

export interface DayView {
  from: number;
  to: number;
  /** One group per operator. devops-operator's own tasks today; the sources' lanes come with their data (M7). */
  groups: { operator: string; lanes: DayLane[] }[];
  /** Approvals, rejections and sends by the person asking, in the window. */
  yours: { at: number; task: string | null; text: string }[];
  log: { at: number; task: string | null; actor: string; text: string }[];
}

const LANE: Partial<Record<TaskState, LaneKind>> = {
  New: 'queued', Triaged: 'work', Planned: 'work', Executing: 'work', Verifying: 'work',
  Clarifying: 'you', AwaitingApproval: 'you', Blocked: 'blocked',
};

/** Every audit row, oldest first, in pages. */
function* rows(store: StateStore): Generator<AuditRow> {
  let from = 0;
  for (;;) {
    const page = store.auditRows(from, 1000);
    if (!page.length) return;
    yield* page;
    from = page[page.length - 1]!.seq + 1;
  }
}

/** Cut the intervals out of a segment: the parts of a working segment when a watch was not waiting. */
function subtract(s: Segment, cuts: { from: number; to: number }[], now: number): Segment[] {
  let parts: Segment[] = [s];
  for (const c of cuts) {
    parts = parts.flatMap((p) => {
      const end = p.to ?? now;
      if (c.to <= p.from || c.from >= end) return [p];
      const out: Segment[] = [];
      if (c.from > p.from) out.push({ ...p, to: c.from });
      if (c.to < end) out.push({ ...p, from: c.to });
      return out;
    });
  }
  return parts;
}

const TEXT: Record<string, (d: Record<string, unknown>) => string> = {
  'task.state': (d) => `${String(d.from ?? '')} → ${String(d.to)}${d.reason ? `: ${String(d.reason)}` : ''}`,
  'approval.requested': (d) => `asks to approve ${String(d.step)} (${String(d.tier)})`,
  'approval.approved': (d) => `approved ${String(d.step)}`,
  'approval.rejected': (d) => `rejected ${String(d.step)}${d.comment ? `: ${String(d.comment)}` : ''}`,
  'watch.added': (d) => `waits on ${String(d.kind ?? 'a watch')}`,
  'step.retry': (d) => `retry ${String(d.step)}`,
  'ask.replied': () => 'replied in Slack',
  'config.saved': (d) => `${String(d.kind)}/${String(d.name)} saved`,
  'config.deleted': (d) => `${String(d.kind)}/${String(d.name)} deleted`,
};

export function dayView(store: StateStore, o: { workspace: string; cat: Catalogue; rangeMs: number; me: string; now?: number }): DayView {
  const now = o.now ?? Date.now();
  const from = now - o.rangeMs;
  const tasks = new Map(store.listTasks({ workspace: o.workspace }).map((t) => [t.key, t]));
  const agentOf = (t: Task) => {
    const pb = o.cat.ofKind('Playbook').find((e) => e.name === t.playbook && (!e.workspace || e.workspace === o.workspace));
    return (pb?.resource?.spec as { agent?: string } | undefined)?.agent;
  };
  // each task's states over time, from the audit chain
  const open = new Map<string, Segment>();
  const segs = new Map<string, Segment[]>();
  const ends = new Map<string, { done?: number; failed?: number }>();
  const yours: DayView['yours'] = [];
  const log: DayView['log'] = [];
  for (const r of rows(store)) {
    if (r.task && !tasks.has(r.task)) continue;
    if (r.at >= from) {
      const text = TEXT[r.kind]?.(r.data as Record<string, unknown>);
      if (text) log.push({ at: r.at, task: r.task, actor: r.actor, text: text ?? r.kind });
      if (r.actor === o.me && text) yours.push({ at: r.at, task: r.task, text });
    }
    if (r.kind !== 'task.state' || !r.task) continue;
    const d = r.data as { to: TaskState; reason?: string };
    const cur = open.get(r.task);
    if (cur) cur.to = r.at;
    open.delete(r.task);
    const kind = LANE[d.to];
    if (kind) {
      const s: Segment = { kind, from: r.at, to: null, ...(d.reason ? { note: d.reason } : {}) };
      open.set(r.task, s);
      segs.set(r.task, [...(segs.get(r.task) ?? []), s]);
    } else if (d.to === 'Done') ends.set(r.task, { done: r.at });
    else if (d.to === 'Failed') ends.set(r.task, { failed: r.at });
  }
  const lanes: DayLane[] = [];
  for (const [key, list] of segs) {
    const t = tasks.get(key)!;
    const watches = store.listWatches({ task: key }).map((w) => ({ from: w.created, to: w.ended ?? now, kind: w.kind }));
    const out: Segment[] = [];
    for (const s of list) {
      if (s.kind !== 'work') { out.push(s); continue; }
      out.push(...subtract(s, watches, now));
      for (const w of watches) {
        const a = Math.max(w.from, s.from);
        const b = Math.min(w.to, s.to ?? now);
        if (b > a) out.push({ kind: 'watch', from: a, to: b === now && (s.to === null) ? null : b, note: `${w.kind} · 0 tokens` });
      }
    }
    const inWindow = out.filter((s) => (s.to ?? now) > from).map((s) => ({ ...s, from: Math.max(s.from, from) }));
    const end = ends.get(key);
    const ended = end && (end.done ?? end.failed ?? 0) >= from;
    if (!inWindow.length && !ended) continue;
    const agent = agentOf(t);
    lanes.push({ key, title: t.title, ...(agent ? { agent } : {}), segments: inWindow.sort((a, b) => a.from - b.from), ...(ended ? end : {}) });
  }
  lanes.sort((a, b) => (a.segments[0]?.from ?? a.done ?? a.failed ?? 0) - (b.segments[0]?.from ?? b.done ?? b.failed ?? 0));
  return { from, to: now, groups: [{ operator: 'devops-operator', lanes }], yours, log: log.slice(-200).reverse() };
}

export interface FleetView {
  operators: { kind: string; name: string; type: string; enabled: boolean; shared: boolean; waiting: string[] }[];
  watches: { id: number; task: string; step?: string; kind: string; nextAt: number; deadline: number; attempts: number; errors: number; since: number }[];
  workers: { task: string; title: string; state: TaskState; agent?: string; since: number }[];
  counts: Partial<Record<TaskState, number>>;
  agents: { name: string; model?: string; working: number }[];
}

export function fleetView(store: StateStore, o: { workspace: string; cat: Catalogue; operators: FleetView['operators'] }): FleetView {
  const tasks = store.listTasks({ workspace: o.workspace });
  const counts: Partial<Record<TaskState, number>> = {};
  for (const t of tasks) counts[t.state] = (counts[t.state] ?? 0) + 1;
  const agentOf = (t: Task) => (o.cat.ofKind('Playbook').find((e) => e.name === t.playbook)?.resource?.spec as { agent?: string } | undefined)?.agent;
  const working = tasks.filter((t) => ['Triaged', 'Planned', 'Executing', 'Verifying'].includes(t.state));
  const mine = new Set(tasks.map((t) => t.key));
  return {
    operators: o.operators,
    watches: store.listWatches({ status: 'active' }).filter((w) => mine.has(w.task))
      .map((w) => ({ id: w.id, task: w.task, ...(w.step ? { step: w.step } : {}), kind: w.kind, nextAt: w.nextAt, deadline: w.deadline, attempts: w.attempts, errors: w.errors, since: w.created })),
    workers: working.map((t) => { const a = agentOf(t); return { task: t.key, title: t.title, state: t.state, ...(a ? { agent: a } : {}), since: t.updated }; }),
    counts,
    agents: o.cat.ofKind('Agent').filter((e) => !e.workspace || e.workspace === o.workspace).map((e) => {
      const model = (e.resource?.spec as { model?: string } | undefined)?.model;
      return { name: e.name, ...(model ? { model } : {}), working: working.filter((t) => agentOf(t) === e.name).length };
    }),
  };
}

export interface ImproveRow {
  /** A playbook that keeps being run, or a tag that keeps coming back. */
  what: string;
  kind: 'playbook' | 'tag';
  tasks: number;
  perMonth: number;
  /** People's hours a month it would take by hand (the playbook's manualMinutes); null when nobody said. */
  hoursPerMonth: number | null;
  done: number;
  failed: number;
}

export function improveView(store: StateStore, o: { workspace: string; cat: Catalogue; days: number; now?: number }): { days: number; rows: ImproveRow[] } {
  const now = o.now ?? Date.now();
  const since = now - o.days * 86_400_000;
  const month = (n: number) => Math.round((n * 30 / o.days) * 10) / 10;
  const tasks = store.listTasks({ workspace: o.workspace }).filter((t) => t.created >= since);
  const minutes = (pb: string) => (o.cat.ofKind('Playbook').find((e) => e.name === pb)?.resource?.spec as { manualMinutes?: number } | undefined)?.manualMinutes;
  const byPb = new Map<string, Task[]>();
  for (const t of tasks) if (t.playbook) byPb.set(t.playbook, [...(byPb.get(t.playbook) ?? []), t]);
  const rows: ImproveRow[] = [...byPb].map(([pb, list]) => {
    const m = minutes(pb);
    return {
      what: pb, kind: 'playbook', tasks: list.length, perMonth: month(list.length),
      hoursPerMonth: m === undefined ? null : Math.round(month(list.length) * m / 6) / 10,
      done: list.filter((t) => t.state === 'Done').length, failed: list.filter((t) => t.state === 'Failed').length,
    };
  });
  for (const t of store.tagCounts(now - since)) {
    if (t.tasks < 2) continue;
    rows.push({ what: t.tag, kind: 'tag', tasks: t.tasks, perMonth: month(t.tasks), hoursPerMonth: null, done: 0, failed: 0 });
  }
  rows.sort((a, b) => (b.hoursPerMonth ?? -1) - (a.hoursPerMonth ?? -1) || b.tasks - a.tasks || a.what.localeCompare(b.what));
  return { days: o.days, rows };
}
