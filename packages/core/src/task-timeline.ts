/**
 * One timeline of a task (SPEC §5.6.23): everything that happened on it, from every place, in order. Read from what the
 * task page reads already (the task's audit rows, its plan and steps, its outbox); no table of its own.
 *
 * - The ticket: its creation (`ticket`) and the changes a whole read found (`ticket.full` after the first).
 * - Comments on the ticket (`ticket.comment`), each edit a version of its own, a deletion marked on the comment it
 *   removed and said as an item; the Markdown of a version (`ticket.comment.full`) joins the item of that version.
 * - The Slack thread (`slack.thread`, `slack.context`, `slack.maybe`) and files of both places (`ticket.attachment`,
 *   `slack.file`).
 * - dop's own work: the plan, its steps as they ended, approvals asked and given, questions and answers, what it
 *   assumed, changes of state; messages that went out (`outbox.sent`, by a person or by itself) or were dropped; alerts
 *   and findings that joined the task (`finding.task`, `oncall.task`).
 *
 * No duplicates: a comment the tracker gives back after dop sent it (the same text, to the same place, after the send)
 * is that sent message, not a comment of its own; the same Slack message heard twice is one item.
 */
import type { AuditRow, OutboxDraft, Plan, StepRecord, Task } from '@devops-operator/state';

export const TIMELINE_SOURCES = ['jira', 'slack', 'gitea', 'linear', 'github', 'dop', 'person'] as const;
export type TimelineSource = (typeof TIMELINE_SOURCES)[number];
export const TIMELINE_KINDS = ['ticket', 'comment', 'message', 'file', 'step', 'approval', 'question', 'status', 'sent', 'alert'] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];
export const TIMELINE_PAGE = 50;
export const TIMELINE_MAX = 500;
/** A text in one item is cut here (a comment's whole Markdown stays on the ticket). */
const TEXT_CAP = 16_000;

export interface TimelineFile {
  id: string; name: string; mime: string; size: number; stored: boolean; why?: string;
  /** Deleted where it was posted (Slack); a text file's text, capped; where to open it there (a Slack permalink). */
  deleted?: boolean; text?: string; link?: string;
}
export interface TimelineItem {
  /** Stable while the task lives: `a<seq>` for an audit row, `s<step>` for a step's end. */
  id: string;
  at: number;
  source: TimelineSource;
  kind: TimelineKind;
  /** Who: a person, an author in the tracker or Slack, or dop. */
  who: string;
  /** What happened, in a few words ("commented", "edited a comment", "moved to Executing"). */
  title: string;
  text?: string;
  /** The text as written in the tracker (Markdown), when the whole ticket was read. */
  markdown?: string;
  /** A comment: its id in the tracker; edited (a later version follows) or deleted there. */
  comment?: string;
  edited?: boolean;
  deleted?: boolean;
  file?: TimelineFile;
  /** A message sent: where it went (jira, slack…), its place, its outbox id; dropped instead of sent. */
  to?: string;
  where?: string;
  outbox?: number;
  discarded?: boolean;
  failed?: string;
  /** A message a person sent: as themselves (their own sign-in, `account` their name there) or as dop; `connect`: they have none for that service. */
  as?: 'person' | 'dop';
  account?: string;
  connect?: 'jira' | 'slack';
  /** Slack: a message only maybe about this task. */
  maybe?: boolean;
  /** A dashboard address to open (a finding). */
  href?: string;
  /** A state change: the state it moved to. */
  state?: string;
}

export interface TimelineInput {
  task: Task;
  /** Every audit row of the task, oldest first. */
  rows: readonly AuditRow[];
  plan?: Plan | null;
  steps?: readonly StepRecord[];
  outbox?: readonly OutboxDraft[];
}

export interface TimelineQuery {
  /** asc: oldest first (the newest last, as a chat); desc: the newest first. */
  order?: 'asc' | 'desc';
  /** Items older than this one (its id): the next page. */
  before?: string;
  limit?: number;
  sources?: readonly string[];
  kinds?: readonly string[];
}

export interface TimelinePage {
  task: string;
  order: 'asc' | 'desc';
  items: TimelineItem[];
  /** Items older than the oldest one given (with the same filters). */
  more: number;
  /** The id to ask `before` for them. */
  cursor: string | null;
  /** Items with these filters, and every item of each source and kind (the chips' counts). */
  total: number;
  all: number;
  sources: Record<string, number>;
  kinds: Record<string, number>;
}

const DOP_ACTORS = new Set(['core', 'coordinator', 'task-agent', 'dop-oncall', 'auto', 'webhook', 'dop', 'learn', 'oncall']);
/** Who an actor is: a tracker or Slack (by its source prefix), dop itself, or a person. */
export function sourceOf(actor: string): TimelineSource {
  const pre = /^([a-z]+):/.exec(actor)?.[1];
  if (pre && (TIMELINE_SOURCES as readonly string[]).includes(pre) && pre !== 'dop' && pre !== 'person') return pre as TimelineSource;
  if (DOP_ACTORS.has(actor) || /^dop[-:]/.test(actor)) return 'dop';
  return 'person';
}
const TRACKER = new Set<TimelineSource>(['jira', 'gitea', 'linear', 'github']);
const NAME: Record<string, string> = { jira: 'Jira', gitea: 'Gitea', linear: 'Linear', github: 'GitHub', slack: 'Slack' };
const cap = (s: unknown) => { const t = String(s ?? ''); return t.length > TEXT_CAP ? `${t.slice(0, TEXT_CAP - 1)}…` : t; };
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const str = (x: unknown) => (typeof x === 'string' ? x : '');
const who = (actor: string) => (sourceOf(actor) === 'dop' ? 'dop' : actor.replace(/^(slack|jira|gitea|linear|github):/, ''));

/** Every item of a task, oldest first (equal times: in the order they were written). */
export function timelineItems(x: TimelineInput): TimelineItem[] {
  const out: TimelineItem[] = [];
  const rows = x.rows;
  const asked = new Map<number, { id: string; text: string }[]>();
  const rich = new Map<string, string>();
  const heard = new Set<string>();
  const outboxById = new Map((x.outbox ?? []).map((d) => [d.id, d]));
  // what went out, to tell a comment the tracker gives back from one a person wrote there
  const sent: { at: number; to: string; text: string }[] = [];
  // a message cancelled, put back (Undo) and cancelled again is dropped once: its last cancel
  const dropped = new Map<number, number>();
  for (const r of rows) {
    const d = (r.data ?? {}) as Record<string, unknown>;
    if (r.kind === 'ask.asked') asked.set(r.seq, (Array.isArray(d.questions) ? d.questions : []) as { id: string; text: string }[]);
    if (r.kind === 'ticket.comment.full' && typeof d.version === 'string') rich.set(d.version, str(d.markdown));
    if (r.kind === 'ticket.comment') heard.add(str(d.version) || str(d.id));
    if (r.kind === 'outbox.discarded') dropped.set(Number(d.id), r.seq);
    if (r.kind === 'outbox.sent' && typeof d.sentText === 'string') sent.push({ at: r.at, to: str(d.target), text: norm(d.sentText) });
  }
  const echo = (at: number, to: 'tracker' | 'slack', text: string) => {
    const t = norm(text);
    return !!t && sent.some((s) => s.text === t && at >= s.at - 60_000 && at - s.at < 7 * 86_400_000 && (to === 'slack' ? s.to === 'slack' : s.to !== 'slack'));
  };
  const comments = new Map<string, TimelineItem[]>();
  const slackSeen = new Set<string>();
  const files = new Map<string, TimelineItem>();
  let ticketRead = false;
  let lastTicket: Record<string, unknown> | undefined;
  const add = (r: AuditRow, i: Omit<TimelineItem, 'id' | 'at' | 'who'> & { at?: number; who?: string }) => { const it: TimelineItem = { id: `a${r.seq}`, at: r.at, who: who(r.actor), ...i }; out.push(it); return it; };
  for (const r of rows) {
    const d = (r.data ?? {}) as Record<string, unknown>;
    const src = sourceOf(r.actor);
    const step = str(d.step);
    switch (r.kind) {
      case 'ticket': {
        const from = TRACKER.has(src) ? `in ${NAME[src]}` : r.actor === 'dashboard' ? 'from the dashboard' : '';
        add(r, { source: src === 'dop' ? 'dop' : r.actor === 'dashboard' ? 'person' : src, kind: 'ticket', ...(str(d.requester) ? { who: str(d.requester) } : {}), title: `opened the ticket${from ? ` ${from}` : ''}`, text: cap(d.title ?? x.task.title) });
        break;
      }
      case 'ticket.full': {
        // the first read is the description shown above the timeline; a later one that differs is a change in the tracker
        const prev = lastTicket;
        lastTicket = d;
        if (!ticketRead) { ticketRead = true; break; }
        const what = [prev && prev.status !== d.status && d.status ? `status ${str(d.status)}` : '', prev && prev.summary !== d.summary ? 'the title' : '', prev && prev.description !== d.description ? 'the description' : ''].filter(Boolean);
        if (!what.length) break;
        add(r, { source: TRACKER.has(src) ? src : 'jira', kind: 'ticket', who: NAME[src] ?? 'the tracker', title: `changed ${what.join(', ')}`, ...(prev && prev.summary !== d.summary ? { text: cap(d.summary) } : {}) });
        break;
      }
      case 'ticket.comment': {
        const id = str(d.id);
        const text = str(d.text);
        const at = typeof d.edited === 'number' ? d.edited : typeof d.at === 'number' ? d.at : r.at;
        if (TRACKER.has(src) && echo(at, 'tracker', text)) break;
        const version = str(d.version) || id;
        const md = rich.get(version);
        const before = id ? comments.get(id) : undefined;
        if (before?.length) for (const b of before) b.edited = true;
        const it = add(r, { at, source: TRACKER.has(src) ? src : 'person', kind: 'comment', who: str(d.author) || who(r.actor), title: before?.length ? 'edited a comment' : TRACKER.has(src) ? 'commented' : 'wrote on the task', text: cap(text), ...(md !== undefined ? { markdown: cap(md) } : {}), ...(id ? { comment: id } : {}) });
        if (id) comments.set(id, [...(before ?? []), it]);
        break;
      }
      case 'ticket.comment.full': {
        // a version no poll heard (the whole read came first): the item is made from it
        const id = str(d.id), version = str(d.version) || id;
        if (!id || heard.has(version)) break;
        const before = comments.get(id);
        if (before?.length) for (const b of before) b.edited = true;
        const at = typeof d.edited === 'number' ? d.edited : typeof d.at === 'number' ? d.at : r.at;
        const it = add(r, { at, source: TRACKER.has(src) ? src : 'jira', kind: 'comment', who: str(d.author) || who(r.actor), title: before?.length ? 'edited a comment' : 'commented', markdown: cap(d.markdown), comment: id });
        comments.set(id, [...(before ?? []), it]);
        break;
      }
      case 'ticket.comment.deleted': {
        const id = str(d.id);
        const of = comments.get(id) ?? [];
        for (const c of of) c.deleted = true;
        add(r, { source: TRACKER.has(src) ? src : 'jira', kind: 'comment', who: of[0]?.who ?? NAME[src] ?? 'the tracker', title: 'deleted a comment', ...(of.length ? { text: cap(of.at(-1)!.text ?? '') } : {}), comment: id, deleted: true });
        break;
      }
      case 'ticket.attachment': case 'slack.file': {
        const id = str(d.id);
        if (!id) break;
        const f: TimelineFile = { id, name: str(d.name) || 'file', mime: str(d.mime), size: Number(d.size ?? 0), stored: d.stored === true, ...(str(d.why) ? { why: str(d.why) } : {}), ...(d.deleted === true ? { deleted: true } : {}), ...(typeof d.text === 'string' ? { text: cap(d.text) } : {}), ...(/^https:\/\//.test(str(d.link)) ? { link: str(d.link) } : {}) };
        const key = `${r.kind}:${id}`;
        // the newest row of a file says how it stands now (kept, or why not): the item where it first came
        const had = files.get(key);
        if (had) { had.file = f; break; }
        files.set(key, add(r, { at: typeof d.created === 'number' ? d.created : r.at, source: r.kind === 'slack.file' ? 'slack' : TRACKER.has(src) ? src : 'jira', kind: 'file', who: str(d.author) || who(r.actor), title: r.kind === 'slack.file' ? 'posted a file in the thread' : 'added a file', file: f }));
        break;
      }
      case 'slack.thread':
        add(r, { source: 'slack', kind: 'status', who: who(r.actor), title: str(d.how) === 'named' || !d.how ? 'linked the Slack thread' : 'opened the Slack thread' });
        break;
      case 'slack.context': case 'slack.maybe': {
        const k = `${str(d.channel)}:${str(d.ts)}`;
        if (d.ts && slackSeen.has(k)) break;
        slackSeen.add(k);
        if (echo(r.at, 'slack', str(d.text))) break;
        add(r, { source: 'slack', kind: 'message', title: r.kind === 'slack.maybe' ? 'said in Slack, maybe about this task' : 'wrote in the thread', text: cap(d.text), ...(r.kind === 'slack.maybe' ? { maybe: true } : {}) });
        break;
      }
      case 'plan': {
        const n = x.plan && x.plan.version === d.version ? x.plan.steps.length : 0;
        add(r, { source: 'dop', kind: 'step', title: `planned${d.version ? ` v${String(d.version)}` : ''}${n ? `: ${n} step${n === 1 ? '' : 's'}` : ''}`, ...(n ? { text: x.plan!.steps.map((s) => `${s.id} (${s.tier}): ${s.do}`).join('\n') } : {}) });
        break;
      }
      case 'step.blocked': add(r, { source: 'dop', kind: 'step', title: `step ${step} is blocked`, text: cap(d.reason) }); break;
      case 'step.retry': add(r, { source: sourceOf(r.actor), kind: 'step', title: `retried step ${step}` }); break;
      case 'step.replan': case 'task.replan': add(r, { source: sourceOf(r.actor), kind: 'step', title: step ? `planned step ${step} again` : 'planned again', ...(d.reason ? { text: cap(d.reason) } : {}) }); break;
      case 'step.diagnosis': add(r, { source: 'dop', kind: 'step', title: `found why step ${step} failed`, text: cap([d.cause, d.fix].filter(Boolean).join(': ')) }); break;
      case 'step.core-run': add(r, { source: 'dop', kind: 'step', title: `ran step ${step}`, ...(d.summary ? { text: cap(d.summary) } : {}) }); break;
      case 'step.core-run.refused': add(r, { source: 'dop', kind: 'step', title: `did not run step ${step}`, text: cap(d.why ?? d.reason) }); break;
      case 'step.dry-run': add(r, { source: 'dop', kind: 'step', title: `step ${step}: dry run, nothing changed` }); break;
      case 'report': add(r, { source: 'dop', kind: 'step', title: 'reported', text: cap(d.summary ?? d.text ?? '') }); break;
      case 'approval.requested': add(r, { source: 'dop', kind: 'approval', title: `asked to approve step ${step}${d.tier ? ` (${str(d.tier)})` : ''}`, ...(Array.isArray(d.approvers) && d.approvers.length ? { text: `Who may approve: ${(d.approvers as string[]).join(', ')}${d.fourEyes ? ' (two people)' : ''}` } : {}) }); break;
      case 'approval.approved': case 'approval.rejected':
        add(r, { source: sourceOf(r.actor), kind: 'approval', title: `${r.kind === 'approval.approved' ? 'approved' : 'rejected'} step ${step}${d.solo ? ' (self-approved, solo owner)' : ''}`, ...(d.comment ? { text: cap(d.comment) } : {}) });
        break;
      case 'question':
        add(r, { source: 'dop', kind: 'question', title: 'asked the requester', text: cap(((d.questions as unknown[]) ?? []).map((q) => (typeof q === 'string' ? q : str((q as { text?: string }).text))).join('\n')) });
        break;
      case 'ask.asked': add(r, { source: sourceOf(r.actor), kind: 'question', title: `asked${step ? ` (step ${step})` : ''}`, text: cap((asked.get(r.seq) ?? []).map((q) => q.text).join('\n')) }); break;
      case 'ask.answered': {
        const qs = asked.get(Number(d.id)) ?? [];
        const ans = (Array.isArray(d.answers) ? d.answers : []) as { q: string; text: string }[];
        add(r, { source: sourceOf(r.actor), kind: 'question', title: 'answered', text: cap(ans.map((a) => { const q = qs.find((y) => y.id === a.q); return q ? `${q.text}\n→ ${a.text}` : a.text; }).join('\n')) });
        break;
      }
      case 'ask.cancelled': add(r, { source: sourceOf(r.actor), kind: 'question', title: 'withdrew a question' }); break;
      case 'question.reminder': add(r, { source: 'dop', kind: 'question', title: `reminded about its question${d.n ? ` (${String(d.n)})` : ''}` }); break;
      case 'question.escalated': add(r, { source: 'dop', kind: 'question', title: 'asked someone else too', ...(Array.isArray(d.to) ? { text: (d.to as string[]).join(', ') } : {}) }); break;
      case 'question.expired': add(r, { source: 'dop', kind: 'question', title: 'stopped waiting for an answer' }); break;
      case 'task.assumption': add(r, { source: 'dop', kind: 'question', title: 'assumed', text: cap(((d.assumptions as string[]) ?? []).join('\n')) }); break;
      case 'task.state':
        add(r, { source: sourceOf(r.actor), kind: 'status', title: `moved to ${str(d.to)}`, state: str(d.to), ...(d.reason ? { text: cap(d.reason) } : {}) });
        break;
      case 'task.stopped': add(r, { source: sourceOf(r.actor), kind: 'status', title: 'stopped the task', ...(d.reason ? { text: cap(d.reason) } : {}) }); break;
      case 'task.resume': add(r, { source: sourceOf(r.actor), kind: 'status', title: 'resumed the task' }); break;
      case 'task.rerun': add(r, { source: sourceOf(r.actor), kind: 'status', title: 'ran the task again' }); break;
      case 'task.retriage': add(r, { source: sourceOf(r.actor), kind: 'status', title: 'chose the playbook again' }); break;
      case 'task.followup': add(r, { source: sourceOf(r.actor), kind: 'status', title: `opened the follow-up ${str(d.task)}`, href: `#task/${encodeURIComponent(str(d.task))}` }); break;
      case 'task.budget.raised': add(r, { source: sourceOf(r.actor), kind: 'status', title: 'raised the budget', ...(d.usd ? { text: `+$${String(d.usd)}` } : {}) }); break;
      case 'task.needs-playbook': add(r, { source: 'dop', kind: 'status', title: 'needs a playbook' }); break;
      case 'triage.picked': case 'triage.fallback': add(r, { source: sourceOf(r.actor), kind: 'status', title: `chose the playbook ${str(d.playbook) || '(built-in)'}` }); break;
      case 'pr.merged': add(r, { source: 'dop', kind: 'status', title: 'its pull request was merged', ...(d.url ? { text: str(d.url) } : {}) }); break;
      case 'outbox.sent': {
        const auto = d.auto === true || r.actor === 'auto';
        const as = auto ? undefined : d.as === 'person' ? 'person' as const : d.as === 'dop' ? 'dop' as const : undefined;
        const connect = as === 'dop' && d.asWhy === 'not-connected' && (d.service === 'jira' || d.service === 'slack') ? d.service : undefined;
        add(r, { source: auto ? 'dop' : 'person', kind: 'sent', who: auto ? 'dop' : r.actor, title: `sent to ${NAME[str(d.target)] ?? str(d.target)}${auto ? ' by itself' : ''}`, text: cap(d.sentText), to: str(d.target), where: str(d.where), outbox: Number(d.id),
          ...(as ? { as } : {}), ...(as === 'person' && str(d.account) ? { account: str(d.account) } : {}), ...(connect ? { connect } : {}) });
        break;
      }
      case 'outbox.failed': add(r, { source: sourceOf(r.actor) === 'person' ? 'person' : 'dop', kind: 'sent', title: `could not send to ${NAME[str(d.target)] ?? str(d.target)}`, to: str(d.target), where: str(d.where), outbox: Number(d.id), failed: str(d.error) }); break;
      case 'outbox.discarded': {
        const o = outboxById.get(Number(d.id));
        // put back later (Undo): no longer dropped
        if ((o && o.status !== 'discarded') || dropped.get(Number(d.id)) !== r.seq) break;
        add(r, { source: 'person', kind: 'sent', title: 'dropped a message: not sent', ...(o ? { text: cap(o.text) } : {}), to: str(d.target), where: str(d.where), outbox: Number(d.id), discarded: true });
        break;
      }
      case 'finding.task': add(r, { source: sourceOf(r.actor), kind: 'alert', title: `joined the finding F${String(d.id)}`, ...(d.key ? { text: str(d.key) } : {}), href: `#inbox/findings/F${String(d.id)}` }); break;
      case 'oncall.task': add(r, { source: 'dop', kind: 'alert', title: `opened it on call${d.agent ? ` (${str(d.agent)})` : ''}`, ...(d.signal ? { text: `signal ${String(d.signal)}` } : {}) }); break;
      default: break;
    }
  }
  // a step's end, from the steps of the plan in force (they are no audit rows)
  if (x.plan && x.steps) {
    for (const s of x.steps) {
      if (s.planVersion !== x.plan.version || !['done', 'failed', 'skipped'].includes(s.state)) continue;
      const ps = x.plan.steps.find((p) => p.id === s.step);
      out.push({ id: `s${s.step}`, at: s.updated, source: 'dop', kind: 'step', who: 'dop', title: `step ${s.step} ${s.state === 'done' ? 'done' : s.state}`, ...(ps?.do ? { text: cap(ps.do) } : {}) });
    }
  }
  const seq = (i: TimelineItem) => (i.id.startsWith('a') ? Number(i.id.slice(1)) : Infinity);
  return out.sort((a, b) => a.at - b.at || seq(a) - seq(b));
}

/** One page of the timeline: the newest `limit` items older than `before`, with these filters, in the order asked. */
export function timelinePage(x: TimelineInput, q: TimelineQuery = {}): TimelinePage {
  const all = timelineItems(x);
  const sources: Record<string, number> = {}, kinds: Record<string, number> = {};
  for (const i of all) { sources[i.source] = (sources[i.source] ?? 0) + 1; kinds[i.kind] = (kinds[i.kind] ?? 0) + 1; }
  const ss = new Set((q.sources ?? []).filter(Boolean)), ks = new Set((q.kinds ?? []).filter(Boolean));
  const list = all.filter((i) => (!ss.size || ss.has(i.source)) && (!ks.size || ks.has(i.kind)));
  const limit = Math.max(1, Math.min(TIMELINE_MAX, Math.floor(q.limit ?? TIMELINE_PAGE) || TIMELINE_PAGE));
  const at = q.before ? list.findIndex((i) => i.id === q.before) : -1;
  const end = at >= 0 ? at : list.length;
  const start = Math.max(0, end - limit);
  const page = list.slice(start, end);
  const order = q.order === 'desc' ? 'desc' : 'asc';
  return { task: x.task.key, order, items: order === 'desc' ? page.reverse() : page, more: start, cursor: start > 0 && page.length ? (order === 'desc' ? page.at(-1)!.id : page[0]!.id) : null, total: list.length, all: all.length, sources, kinds };
}
