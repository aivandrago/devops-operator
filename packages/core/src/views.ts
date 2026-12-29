/**
 * The dashboard's overview pages (SPEC §11): Day, Fleet and Improve. All three are read from the state store (audit,
 * tasks, watches) and the catalogue in force; nothing here calls a model.
 */
import type { Catalogue } from '@devops-operator/resources';
import type { AuditRow, Finding, StateStore, Task, TaskState } from '@devops-operator/state';
import { findingSeverity } from './autofile.js';
import { TOPICS, topicOfTheme, topicsOfFinding, type Topic } from './topics.js';
import { auditSince } from './audit-scan.js';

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
  /** The bars over the timeline: events on this profile's tickets per `bucketMs`, oldest first, the last one ends now. */
  bucketMs: number;
  buckets: number[];
  /** When the audit history begins, if later than `from`: the window shows what exists from there. */
  since?: number;
}

const LANE: Partial<Record<TaskState, LaneKind>> = {
  New: 'queued', Triaged: 'work', Planned: 'work', Executing: 'work', Verifying: 'work',
  Clarifying: 'you', AwaitingApproval: 'you', Blocked: 'blocked', NeedsPlaybook: 'you', Waiting: 'you',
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
  'approval.approved': (d) => `approved ${String(d.step)}${d.solo ? ', self-approved (solo owner)' : ''}`,
  'approval.rejected': (d) => `rejected ${String(d.step)}${d.comment ? `: ${String(d.comment)}` : ''}`,
  'watch.added': (d) => `waits on ${String(d.kind ?? 'a watch')}`,
  'step.retry': (d) => `retry ${String(d.step)}`,
  'step.replan': (d) => `plan ${String(d.step)} again for ${String(d.apply)}; ${String(d.apply)} needs a new approval`,
  'ask.replied': () => 'replied in Slack',
  'config.saved': (d) => `${String(d.kind)}/${String(d.name)} saved`,
  'config.deleted': (d) => `${String(d.kind)}/${String(d.name)} deleted`,
};

export function dayView(store: StateStore, o: { workspace: string; cat: Catalogue; rangeMs: number; bucketMs?: number; me: string; now?: number }): DayView {
  const now = o.now ?? Date.now();
  const from = now - o.rangeMs;
  // whole bars that end now: 24 hourly ones for 24 h, 28 of 6 hours for 7 days, 30 daily ones for 30 days
  const bucketMs = Math.max(60_000, Math.min(o.rangeMs, o.bucketMs ?? 3_600_000));
  const buckets = new Array<number>(Math.max(1, Math.ceil(o.rangeMs / bucketMs))).fill(0);
  let first: number | undefined;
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
    first ??= r.at;
    if (r.task && !tasks.has(r.task)) continue;
    if (r.at >= from && r.at <= now && r.task) {
      const i = buckets.length - 1 - Math.floor((now - r.at) / bucketMs);
      if (i >= 0) buckets[i]!++;
    }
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
  return { from, to: now, groups: [{ operator: 'devops-operator', lanes }], yours, log: log.slice(-200).reverse(), bucketMs, buckets, ...(first !== undefined && first > from ? { since: first } : {}) };
}

export interface FleetView {
  operators: { kind: string; name: string; type: string; enabled: boolean; shared: boolean; waiting: string[] }[];
  watches: { id: number; task: string; step?: string; kind: string; nextAt: number; deadline: number; attempts: number; errors: number; since: number }[];
  workers: { task: string; title: string; state: TaskState; agent?: string; since: number }[];
  counts: Partial<Record<TaskState, number>>;
  /** Events on this profile's tickets per quarter of an hour, the last 8 hours, oldest first. */
  activity: number[];
  agents: { name: string; model?: string; working: number }[];
}

/** What happened on this profile's tickets, per quarter of an hour over the last 8 hours, oldest first. */
function activity(store: StateStore, mine: Set<string>, now: number): number[] {
  const out = new Array<number>(32).fill(0);
  // 32 slots of 15 min: only the rows of the last 8 h are read, not the whole chain
  for (const r of auditSince(store, now - 32 * 900_000)) {
    const i = 31 - Math.floor((now - r.at) / 900_000);
    if (r.task && mine.has(r.task) && i >= 0 && i < 32) out[i]!++;
  }
  return out;
}

export function fleetView(store: StateStore, o: { workspace: string; cat: Catalogue; operators: FleetView['operators']; now?: number }): FleetView {
  const now = o.now ?? Date.now();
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
    activity: activity(store, new Set(tasks.map((t) => t.key)), now),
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

/** One word in Improve's tag cloud (SPEC §5.11): a theme of the tickets, or a finding of the flow scan or an operator. */
export interface CloudTag {
  /** `theme:<tag>`, or the finding's key. */
  key: string;
  label: string;
  /** theme, bottleneck, the operator type of a Source finding (skt, subnet, alert, …; `source` when unknown), or alertmanager. */
  group: string;
  /** How often: tickets with the theme in the window; for a finding, its tickets or its figure. */
  count: number;
  /** Its finding, if any: open, ticketed (`made` in the cloud) or dismissed. */
  finding?: { id: number; status: Finding['status']; ticket?: string };
  /**
   * Its topic in the shared vocabulary of the chat (topics.ts), for the colour and the topic filter. A free tag that
   * fits no topic is `other` and `free`: it still shows, greyed.
   */
  topic: string;
  free?: true;
}

/** The topic of a theme: the vocabulary's, or `other` and free when none fits. */
function themeTopic(tag: string): { topic: string; free?: true } {
  const t = topicOfTheme(tag);
  return t && t !== 'other' ? { topic: t } : { topic: 'other', free: true };
}

/** A finding's short name in the cloud. */
function cloudLabel(f: Finding): string {
  if (f.key === 'approval-wait') return 'approvals wait';
  if (f.key === 'approver-share') return 'one approver';
  if (f.key === 'rework') return 'reopened tickets';
  if (f.key.startsWith('blocker:')) return `blocked: ${String(f.data.reason ?? '').slice(0, 32)}`.trim();
  return f.title.length > 48 ? `${f.title.slice(0, 47)}…` : f.title;
}

/** The cloud: every theme of the window (`other` never), and every finding that is not a theme, with its group. */
export function improveCloud(store: StateStore, o: { workspace: string; cat: Catalogue; days: number; now?: number }): CloudTag[] {
  const findings = store.listFindings({ workspace: o.workspace });
  const of = (f: Finding | undefined) => (f ? { finding: { id: f.id, status: f.status, ...(f.ticket ? { ticket: f.ticket } : {}) } } : {});
  const out: CloudTag[] = [];
  const themes = new Set<string>();
  for (const t of store.tagCounts(o.days * 86_400_000)) {
    if (t.tag === 'other') continue;
    themes.add(t.tag);
    out.push({ key: `theme:${t.tag}`, label: t.tag, group: 'theme', count: t.tasks, ...of(findings.find((f) => f.key === `theme:${t.tag}`)), ...themeTopic(t.tag) });
  }
  for (const f of findings) {
    if (f.kind === 'theme') {
      const tag = String(f.data.tag ?? f.key.slice(6));
      if (!themes.has(tag)) out.push({ key: f.key, label: tag, group: 'theme', count: Math.max(1, Math.round(f.figure)), ...of(f), ...themeTopic(tag) });
      continue;
    }
    // an alert that stopped firing is no proposal: it is listed under Resolved alerts, not in the cloud
    if (f.status === 'resolved') continue;
    const type = f.kind === 'source' ? (o.cat.find('Source', String(f.data.source ?? ''), o.workspace)?.resource?.spec as { type?: string } | undefined)?.type ?? 'source' : f.kind === 'alert' ? 'alertmanager' : 'bottleneck';
    const tasks = Array.isArray(f.data.tasks) ? f.data.tasks.length : 0;
    const topic = topicsOfFinding(f, findingSeverity(f))[0];
    out.push({ key: f.key, label: cloudLabel(f), group: type, count: tasks || Math.max(1, Math.round(f.figure)), ...of(f), ...(topic && topic !== 'other' ? { topic } : { topic: 'other', free: true as const }) });
  }
  return out;
}

export function improveView(store: StateStore, o: { workspace: string; cat: Catalogue; days: number; now?: number }): { days: number; rows: ImproveRow[]; cloud: CloudTag[]; topics: readonly Topic[] } {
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
  return { days: o.days, rows, cloud: improveCloud(store, o), topics: TOPICS };
}
