/**
 * Flow scan (SPEC §5.11.1): where tickets wait, who they wait on, what comes back. Code over the state store, no
 * tokens. A threshold turns a figure into a finding; one finding per key, updated while it persists, and a dismissed
 * one stays quiet for 30 days unless its figure doubles (the store does that part).
 */
import { createHash } from 'node:crypto';
import type { Catalogue } from '@devops-operator/resources';
import type { AuditRow, Finding, FindingInput, StateStore } from '@devops-operator/state';

const H = 3_600_000;
const DAY = 86_400_000;

export interface FlowThresholds {
  /** Median approval wait, hours. */
  approvalWaitHours: number;
  /** Share of approvals on one person. */
  approverShare: number;
  /** The same blocker this many times in the window. */
  blockerRepeats: number;
  /** Reopened tickets in the window. */
  reworkCount: number;
  /** A theme up by more than this share against the previous window (and at least `themeMin` tasks). */
  themeRise: number;
  themeMin: number;
  /** A theme with at least this many tasks in the window is recurring work, rising or not. */
  recurringMin: number;
}

export const FLOW_THRESHOLDS: FlowThresholds = {
  approvalWaitHours: 2, approverShare: 0.5, blockerRepeats: 3, reworkCount: 3, themeRise: 0.5, themeMin: 3, recurringMin: 5,
};

export interface FlowScanResult {
  /** The window looked at, days. */
  days: number;
  at: number;
  findings: { finding: Finding; change: 'new' | 'updated' | 'quiet' | 'reopened' }[];
  /** The figures, also when below every threshold. */
  figures: { approvals: number; medianWaitHours: number | null; topApprover: { name: string; share: number } | null; blocked: number; reopened: number };
}

function* rows(store: StateStore, from: number): Generator<AuditRow> {
  let seq = 0;
  for (;;) {
    const page = store.auditRows(seq, 1000);
    if (!page.length) return;
    for (const r of page) if (r.at >= from) yield r;
    seq = page[page.length - 1]!.seq + 1;
  }
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const r1 = (n: number) => Math.round(n * 10) / 10;
/** A blocker's reason without numbers, ids and case, so "quota 3/4 on proj-a12" and "quota 4/4 on proj-b7" meet. */
const blockerShape = (s: string) => s.toLowerCase().replace(/[0-9a-f]{7,}/g, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 120);
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 10);

/** Scan the last `days` (default 30) of a workspace's state and store the findings. */
export function flowScan(store: StateStore, o: {
  workspace: string; days?: number; now?: number; thresholds?: Partial<FlowThresholds>;
  /** A playbook's minutes by hand (its `manualMinutes`), for the hours a theme takes. */
  manualMinutes?: (playbook: string) => number | undefined;
}): FlowScanResult {
  const now = o.now ?? Date.now();
  const days = o.days ?? 30;
  const since = now - days * DAY;
  const t = { ...FLOW_THRESHOLDS, ...o.thresholds };
  const perMonth = (n: number) => n * 30 / days;
  const ours = new Set(store.listTasks({ workspace: o.workspace }).map((x) => x.key));

  const asked = new Map<string, number>();
  const waits: { task: string; hours: number }[] = [];
  const deciders = new Map<string, number>();
  const blockers = new Map<string, { reason: string; tasks: Set<string> }>();
  const reopened = new Set<string>();
  for (const r of rows(store, since)) {
    if (!r.task || !ours.has(r.task)) continue;
    const d = (r.data ?? {}) as Record<string, unknown>;
    if (r.kind === 'approval.requested') asked.set(`${r.task}/${String(d.step)}`, r.at);
    else if (r.kind === 'approval.approved' || r.kind === 'approval.rejected') {
      const k = `${r.task}/${String(d.step)}`;
      const at = asked.get(k);
      if (at !== undefined) { waits.push({ task: r.task, hours: (r.at - at) / H }); asked.delete(k); }
      deciders.set(r.actor, (deciders.get(r.actor) ?? 0) + 1);
    } else if (r.kind === 'task.state') {
      if (d.to === 'Blocked' && typeof d.reason === 'string' && d.reason) {
        const shape = blockerShape(d.reason);
        const b = blockers.get(shape) ?? { reason: d.reason, tasks: new Set<string>() };
        b.tasks.add(r.task);
        blockers.set(shape, b);
      }
      if ((d.from === 'Done' || d.from === 'Failed') && d.to !== 'Done' && d.to !== 'Failed') reopened.add(r.task);
    }
  }

  const found: FindingInput[] = [];
  const base = { workspace: o.workspace, kind: 'bottleneck' as const };
  const medianWait = waits.length ? median(waits.map((w) => w.hours)) : null;
  if (medianWait !== null && waits.length >= 3 && medianWait > t.approvalWaitHours) {
    const total = waits.reduce((s, w) => s + w.hours, 0);
    found.push({
      ...base, key: 'approval-wait', figure: r1(medianWait),
      title: `Approvals wait ${r1(medianWait)} h (median of ${waits.length})`,
      data: { median: r1(medianWait), approvals: waits.length, tasks: [...new Set(waits.map((w) => w.task))].slice(0, 20) },
      proposal: 'Add a second approver for the steps that wait longest, or lower the tier of read-only steps in stage; keep four-eyes on prod.',
      hours: r1(perMonth(total)),
    });
  }
  const decisions = [...deciders.values()].reduce((s, n) => s + n, 0);
  const top = [...deciders].sort((a, b) => b[1] - a[1])[0];
  const topShare = top && decisions ? top[1] / decisions : 0;
  if (top && decisions >= 4 && topShare > t.approverShare) {
    found.push({
      ...base, key: 'approver-share', figure: Math.round(topShare * 100) / 100,
      title: `${Math.round(topShare * 100)}% of approvals on one person`,
      data: { approver: top[0], decisions, share: Math.round(topShare * 100) / 100 },
      proposal: `Name a second approver next to ${top[0]} in the Policy, so approvals do not wait on one person.`,
      hours: null,
    });
  }
  for (const [shape, b] of blockers) {
    if (b.tasks.size < t.blockerRepeats) continue;
    found.push({
      ...base, key: `blocker:${short(shape)}`, figure: b.tasks.size,
      title: `Blocked ${b.tasks.size}× on the same thing: ${b.reason.slice(0, 80)}`,
      data: { reason: b.reason, tasks: [...b.tasks].slice(0, 20) },
      proposal: 'Remove the blocker at its source: a standing role or quota, an owner who answers, or a playbook step that checks it first.',
      hours: null,
    });
  }
  if (reopened.size >= t.reworkCount) {
    found.push({
      ...base, key: 'rework', figure: reopened.size,
      title: `${reopened.size} tickets reopened after Done or Failed`,
      data: { tasks: [...reopened].slice(0, 20) },
      proposal: 'Look at what the reopened tickets share (the same tests, image or service) and fix that root cause.',
      hours: null,
    });
  }
  // themes (SPEC §5.11): a tag that keeps coming back, or rises against the window before
  const tasksByKey = new Map(store.listTasks({ workspace: o.workspace }).map((x) => [x.key, x]));
  const cur = new Map<string, Set<string>>();
  const before = new Map<string, Set<string>>();
  for (const x of store.taskTags(since - days * DAY)) {
    if (!ours.has(x.task) || x.at > now) continue;
    const m = x.at >= since ? cur : before;
    m.set(x.tag, (m.get(x.tag) ?? new Set<string>()).add(x.task));
  }
  for (const [tag, set] of cur) {
    if (tag === 'other') continue;
    const n = set.size;
    const prev = before.get(tag)?.size ?? 0;
    const rising = n >= t.themeMin && n > prev * (1 + t.themeRise);
    const recurring = n >= t.recurringMin;
    if (!rising && !recurring) continue;
    const keys = [...set];
    const pbs = new Map<string, number>();
    let minutes = 0;
    let timed = 0;
    for (const k of keys) {
      const pb = tasksByKey.get(k)?.playbook;
      if (!pb) continue;
      pbs.set(pb, (pbs.get(pb) ?? 0) + 1);
      const m = o.manualMinutes?.(pb);
      if (m !== undefined) { minutes += m; timed++; }
    }
    const top = [...pbs].sort((a, b) => b[1] - a[1])[0];
    const rise = prev ? (n - prev) / prev : null;
    const what = recurring ? `came back ${n}× in ${days} days` : `${n} tasks`;
    found.push({
      workspace: o.workspace, kind: 'theme', key: `theme:${tag}`, figure: n,
      title: `Theme "${tag}" ${what}${rising ? (rise === null ? ', new' : `, up ${Math.round(rise * 100)}%`) : ''}`,
      data: { tag, count: n, previous: prev, ...(top ? { playbook: top[0] } : {}), tasks: keys.slice(0, 20) },
      proposal: themeProposal(tag, n, top && top[1] * 2 > n ? top[0] : undefined),
      hours: timed ? r1(perMonth(minutes / 60)) : null,
    });
  }

  const results = found.map((f) => store.upsertFinding(f));
  // a finding of the scan whose cause is gone is closed; a dismissed or ticketed one stays (and Source findings are
  // the source reader's)
  const live = new Set(found.map((f) => f.key));
  for (const f of store.listFindings({ workspace: o.workspace, status: 'open' })) {
    if ((f.kind === 'bottleneck' || f.kind === 'theme') && !live.has(f.key)) store.closeFinding(f.id);
  }

  return {
    days, at: now,
    findings: results,
    figures: {
      approvals: waits.length, medianWaitHours: medianWait === null ? null : r1(medianWait),
      topApprover: top ? { name: top[0], share: Math.round(topShare * 100) / 100 } : null,
      blocked: [...blockers.values()].reduce((s, b) => s + b.tasks.size, 0), reopened: reopened.size,
    },
  };
}

/** The fixed proposal of a theme (SPEC §5.11: automate, change the process, or fix the root cause). */
function themeProposal(tag: string, n: number, playbook?: string): string {
  if (playbook) return `Automate "${tag}": ${n} tickets ran playbook ${playbook}. Offer it as self-service (a form or a Slack command that starts it with the inputs filled), or run it on a schedule, so nobody has to ask.`;
  return `Look at the ${n} "${tag}" tickets together: automate them (self-service or a scheduled playbook), change the process behind them (routing, ownership, a limit), or fix the root cause they share.`;
}

/** The draft a "Create ticket" files, after the human confirms it (W0). */
export function findingTicketDraft(f: Finding): { summary: string; description: string } {
  const tasks = Array.isArray(f.data.tasks) ? (f.data.tasks as string[]) : [];
  const figures = Object.entries(f.data).filter(([k]) => k !== 'tasks').map(([k, v]) => `- ${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return {
    summary: `[devops-operator] ${f.title}`.slice(0, 250),
    description: [
      `${f.kind === 'alert' ? `An alert of the ${f.data.provider === 'datadog' ? 'Datadog' : 'Alertmanager'} connected as ${String(f.data.source)}${f.data.state === 'resolved' ? `, resolved ${String(f.data.resolvedAt ?? '')}` : ', firing'}` : f.kind === 'source' ? `Reported by the operator connected as ${String(f.data.source)}` : 'Found by the flow scan'} (seen in ${f.seen} scan(s) since ${new Date(f.first).toISOString().slice(0, 10)}).`,
      '',
      'Figures:',
      ...figures,
      ...(f.hours !== null ? [`- hours a month (estimate): ${f.hours}`] : []),
      ...(tasks.length ? ['', `Tickets: ${tasks.join(', ')}`] : []),
      '',
      `Proposal: ${f.proposal}`,
    ].join('\n'),
  };
}

/** A ticket key a person may record for a finding: PLAT-12, owner/repo#12, or an https link. */
export const TICKET_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$|^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$|^https:\/\/\S+$/;

/** A playbook's minutes by hand, from its `manualMinutes` in the catalogue in force. */
export function playbookMinutes(cat: () => Catalogue): (playbook: string) => number | undefined {
  return (pb) => (cat().ofKind('Playbook').find((e) => e.name === pb)?.resource?.spec as { manualMinutes?: number } | undefined)?.manualMinutes;
}
