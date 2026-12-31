/**
 * The core loop (`dop server serve`): ticket intake (Jira, Linear), the operator on every active task, watches, and the outbox.
 *
 * What core has to say lands in the audit log first (questions, approval requests, reports, blocks, stops). The loop
 * turns each such row into drafts of the outbox (SPEC §7.2): one per place (the ticket, the task's Slack thread),
 * written in plain words by the model. A person sends them from Inbox → To send; only kinds the workspace lets go
 * alone are sent here. So a crash anywhere loses nothing (the next start reads the audit again; a row is drafted
 * once by its once key) and posts nothing twice (a post that happened just before a crash is found again by its once
 * key on the tracker comment or Slack message).
 */
import type { AuditRow, StateStore, TaskState } from '@devops-operator/state';
import type { TaskThreadPort } from './slack-service.js';
import type { JiraClient, JiraPoster } from './jira.js';
import { jiraTracker, pollTracker, takeTickets, type PolledTicket, type RemoteIntake, type TicketComment, type Tracker } from './tracker.js';
import type { Operator, Outcome } from './operator.js';
import { retryBlocks, type SlackThreads } from './slack.js';
import type { Watcher } from './watches.js';
import type { Broker, CredentialProbe } from './broker.js';
import type { Deliverer } from './deliver.js';
import type { SourceReader } from './operators.js';
import { flowScan } from './flowscan.js';
import { TaskRuns } from './runs.js';
import { expiryFollowUps } from './outputs.js';
import type { AutoFiler } from './autofile.js';
import type { PollerDef, PollerSink } from './pollers.js';
import { Outbox, commentSender, humanName, type QueueInput } from './outbox.js';
import type { OutboxKind } from '@devops-operator/state';
import { storeAway } from '@devops-operator/state';
import { sameWorkspace } from './profile-rename.js';
import { capText } from './jira.js';
import type { TicketMedia } from './ticket-media.js';

export interface DaemonOptions {
  operator: Operator;
  /** Why no new work is taken now (an ended licence: read-only), or undefined. */
  paused?: () => string | undefined;
  store: StateStore;
  jira?: {
    client: JiraClient;
    poster: JiraPoster;
    jql: string;
    /** seen source, e.g. jira:platform-jira */
    source: string;
    /** Status to move a done ticket to, e.g. "Done"; the ticket is left as it is when unset. */
    doneStatus?: string;
    /** Settings → Operators: no polling while this returns false (the Intake is off). */
    enabled?: () => boolean;
  };
  /** One tracker per intake. A function is asked on every tick, so an intake connected in the dashboard starts at once. */
  trackers?: Tracker[] | (() => Tracker[]);
  /** May core write to the trackers? False in dry-run: the plan is in the dashboard only (SPEC §12). */
  trackersWrite?: () => boolean;
  /**
   * The tasks' Slack threads. A function is asked each time (the Slack connection comes and goes with the dashboard);
   * `covers` says which tasks have a thread, `blocked` why it cannot be posted to now (both optional: every task).
   */
  slack?: SlackPort | (() => SlackPort | undefined);
  watcher?: Watcher;
  /** Credential health probes (SPEC §9.1.3): every credential is test-minted every `everyMs` (default 30 min). */
  probes?: { broker: Pick<Broker, 'probeAll'>; everyMs?: number };
  /** The daily flow scan (SPEC §5.11.1): code over the state, no tokens; once per `everyMs` (a day), also across restarts. */
  flowScan?: { workspace: string; everyMs?: number; manualMinutes?: (playbook: string) => number | undefined };
  /** Reads the other operators in the own cluster (SPEC §5.11.2). */
  sources?: Pick<SourceReader, 'tick'>;
  /** The Policy's auto-filing rule (SPEC §5.11.3): after each flow scan and each read that adds findings. */
  autoFile?: Pick<AutoFiler, 'run' | 'due'>;
  /** The docs import of the Service repositories (SPEC §5.6.3): each repository when its interval is up. */
  docs?: { tick(): Promise<{ errors: string[] }> };
  /** The learn step (SPEC §5.6.5): finished work becomes knowledge, a few pieces a tick, within its own daily budget. */
  learn?: { tick(): Promise<{ errors: string[] }> };
  /** The knowledge vacuum (SPEC §5.6.7): nightly and when thresholds trip, it tidies duplicates and stale learned items. */
  vacuum?: { tick(): Promise<unknown> };
  /** Why tasks failed (SPEC §5.10.21): each failed or blocked task gets its cause, by rules (a small model only when they are not sure). */
  failures?: { tick(): Promise<{ errors: string[] }> };
  /** On call (SPEC §5.21): the agents with a schedule make their rounds and page while they are on duty. */
  oncall?: { tick(): Promise<unknown> };
  /** Copies stored credentials into the Secrets of external agents. */
  deliverer?: Pick<Deliverer, 'tick'> & Partial<Pick<Deliverer, 'targets'>>;
  /** The Pollers page (SPEC §11.1): every code-only part of the loop reports its runs here. */
  pollers?: PollerSink;
  /** DOP_POLLERS=external: intakes a poller pod reads are skipped here, unless the hub says core runs them (no pod). */
  pollerHub?: { inline(group: 'intakes' | 'sources', id?: string): boolean };
  log?: (line: string) => void;
  now?: () => number;
  /**
   * Tickets run side by side, at most `runs.wip` at a time (default 3), one run per ticket. Share it with the API.
   * A tick waits up to `settleMs` for the runs it started (default: until they end); the rest go on in the background.
   */
  runs?: TaskRuns;
  settleMs?: number;
  /** The task's page on the dashboard (Workspace spec.dashboardUrl), added to every comment core writes on its ticket; none when it returns undefined. */
  taskLink?: (task: string) => string | undefined;
  /**
   * Where every message goes first (SPEC §7.2), shared with the API (Send) and the auto-filer. Without one the loop
   * keeps its own: nothing goes out alone, every message waits for a person.
   */
  outbox?: Outbox;
  /** The files of tickets (Jira attachments) kept for the task page; without it only their list is read. */
  media?: TicketMedia;
}

/** A verified webhook of an intake within this long: its comments are polled only every RELAXED_MS (the fallback). */
export const HOOK_HEALTHY_MS = 24 * 3_600_000;
export const RELAXED_MS = 15 * 60_000;

/** What one sync of a whole ticket did. */
export interface TicketSync { heard: number; comments: number; deleted: number; stored: number; skipped: number; errors: string[] }

export interface SlackPort { threads: Pick<SlackThreads, 'reply' | 'askApproval'> & { covers?(task: string): boolean; blocked?(task: string): string | undefined; replyAs?: TaskThreadPort['replyAs'] } }

/**
 * The ids of what was sent on a task from the outbox (a comment id, a Slack ts): a comment a person sent with their own
 * sign-in carries their name, so the read of the ticket knows it as dop's own by its id (and by its property).
 */
export function sentRefs(store: Pick<StateStore, 'auditOf'>, task: string): Set<string> {
  return new Set(store.auditOf(['outbox.sent'], { task }).map((r) => (r.data as { ref?: unknown }).ref).filter((x): x is string => typeof x === 'string' && !!x));
}

const OUTBOX = new Set(['question', 'question.reminder', 'question.escalated', 'question.expired', 'approval.requested', 'report', 'task.stopped', 'step.diagnosis', 'step.blocked', 'ticket.note']);
/** Audit rows that ask the task's open question (again): one open draft per task and step (Outbox `thread`). */
const QUESTION_ROWS = new Set(['question', 'question.reminder', 'question.escalated']);
const ACTIVE: TaskState[] = ['New', 'Triaged', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying'];

/** Comments are looked for from a little before the last look: clocks differ, and a tracker's index lags. */
const OVERLAP_MS = 2 * 60_000;

/** Which tickets' comments to read, from when (ms), and when core said so. */
export interface CommentPlan { firstLook: string[]; known: string[]; since: number; at: number }

export interface TickResult { /** Tickets the auto-filing rule filed in this tick. */ autoFiled?: string[]; picked: string[]; /** Tasks stopped because their issue was closed or lost its label. */ stopped?: string[]; /** Tickets with a new comment. */ heard?: string[]; ran: Record<string, Outcome['state']>; posted: string[]; errors: string[]; probes?: CredentialProbe[] }

export class Daemon {
  private cursor = 0;
  private nextProbe = 0;
  private nextScan = 0;
  /** The retention of worker sessions (Workspace spec.sessions.keepDays) is applied once an hour. */
  private nextSessionSweep = 0;
  private readonly nextPoll = new Map<string, number>();
  private readonly heardUntil = new Map<string, number>();
  /** Tickets whose comments were read in full by this process. */
  private readonly heardAll = new Set<string>();
  private readonly jira?: Tracker;
  private originsRead = false;
  private readonly clashed = new Set<string>();
  readonly runs: TaskRuns;
  readonly outbox: Outbox;
  private readonly origin = new Map<string, string>();
  /** When a verified webhook of each intake came last, and when its comments were last read by a poll. */
  private readonly hookAt = new Map<string, number>();
  private readonly commentsAt = new Map<string, number>();
  /** The whole-ticket syncs running, and those asked for again while one ran. */
  private readonly syncing = new Map<string, Promise<TicketSync | undefined>>();
  private readonly syncAgain = new Set<string>();
  private syncSlots = 2;
  private readonly syncWait: (() => void)[] = [];
  /** The loop's interval once `serve` runs: what "every tick" means on the Pollers page. */
  private loopMs: number | null = null;
  constructor(private readonly o: DaemonOptions) {
    this.runs = o.runs ?? new TaskRuns((k) => o.operator.run(k), { log: (s) => this.log(s) });
    this.outbox = o.outbox ?? new Outbox({ store: o.store });
    this.outbox.handle('comment', commentSender(() => this.trackers(), o.trackersWrite));
    this.outbox.handle('slack-thread', {
      blocked: (d) => { const s = this.slack(); return s ? (d.task ? s.threads.blocked?.(d.task) : undefined) : 'Slack is not connected'; },
      send: async (d, text, _by, as) => {
        const s = this.slack();
        if (!s || !d.task) throw new Error('Slack is not connected');
        const t = this.o.store.getTask(d.task);
        const once = d.once.replace(/^slack:/, '');
        const card = { key: d.task, title: t?.title ?? d.task, state: t?.state ?? '' };
        // a person's own sign-in: their reply under their name (never with the bot instead)
        if (as) {
          if (!s.threads.replyAs) throw new Error('this Slack connection cannot post as a person');
          const r = await s.threads.replyAs(card, once, text, as);
          return r.ts ? { ref: r.ts } : undefined;
        }
        const step = typeof d.facts.retry === 'string' ? d.facts.retry : undefined;
        await s.threads.reply(card, once, text, step ? retryBlocks(text, d.task, step) : undefined);
        return undefined;
      },
    });
    // Run now (SPEC §11.1.2): the loop wakes from its sleep; the poller asked is due already
    o.pollers?.onRun?.(() => this.wake());
    const j = o.jira;
    if (j) this.jira = jiraTracker(j.client, { source: j.source, jql: j.jql, once: o.store, poster: j.poster, ...(j.doneStatus ? { doneStatus: j.doneStatus } : {}), ...(j.enabled ? { enabled: j.enabled } : {}) });
  }

  private trackers(): Tracker[] {
    const t = typeof this.o.trackers === 'function' ? this.o.trackers() : this.o.trackers ?? [];
    return this.jira ? [this.jira, ...t] : t;
  }

  /** Where a ticket came from: the actor of its `ticket` audit row (an intake's source, or a person). */
  private originOf(key: string): string | undefined {
    if (!this.o.store.getTask(key)) return undefined;
    if (!this.origin.has(key)) {
      // once per process: from then on flush() reads every new row
      if (!this.originsRead) for (const r of this.o.store.auditRows(1, 1_000_000)) if (r.task && r.kind === 'ticket') this.origin.set(r.task, r.actor);
      this.originsRead = true;
    }
    return this.origin.get(key) ?? 'another source';
  }

  private log(s: string): void { this.o.log?.(s); }

  /** When a ticket that a poll no longer found but that is still open and selected may be asked about again. */
  private readonly stillUntil = new Map<string, number>();

  /**
   * A task whose ticket a poll no longer finds: core asks the tracker about that one ticket (a poll that came back
   * short must never stop work), and stops the task when the issue was closed or lost the intake's label. At most 5
   * tickets a pass; one still open and selected is asked again after 5 minutes.
   */
  async letGo(t: Pick<Tracker, 'source' | 'still'>, found: string[]): Promise<string[]> {
    if (!t.still) return [];
    const seen = new Set(found);
    const now = (this.o.now ?? Date.now)();
    const gone = this.o.store.listTasks().filter((x) => x.state !== 'Done' && x.state !== 'Failed' && !seen.has(x.key) && this.originOf(x.key) === t.source && (this.stillUntil.get(x.key) ?? 0) <= now).slice(0, 5);
    const stopped: string[] = [];
    for (const x of gone) {
      const s = await t.still(x.key);
      if (s.open && s.selected) { this.stillUntil.set(x.key, now + 5 * 60_000); continue; }
      const why = !s.open ? `the issue was closed${s.by ? ` by ${s.by}` : ''}` : 'the issue lost the intake\'s label';
      await this.o.operator.stop(x.key, t.source, why);
      this.stillUntil.delete(x.key);
      stopped.push(x.key);
      this.log(`${t.source}: ${x.key} stopped: ${why}`);
    }
    return stopped;
  }

  /** Which tickets of this tracker to read comments on, and from when; undefined when it has no open ticket. */
  commentPlan(t: Pick<Tracker, 'source' | 'comments'>): CommentPlan | undefined {
    if (!t.comments) return undefined;
    const open = this.o.store.listTasks().filter((x) => x.state !== 'Done' && x.state !== 'Failed' && this.originOf(x.key) === t.source);
    if (!open.length) return undefined;
    return {
      // a ticket seen for the first time (or after a restart): all of its comments, also those from before we took it
      firstLook: open.filter((x) => !this.heardAll.has(x.key)).map((x) => x.key),
      known: open.filter((x) => this.heardAll.has(x.key)).map((x) => x.key),
      since: (this.heardUntil.get(t.source) ?? OVERLAP_MS) - OVERLAP_MS,
      at: (this.o.now ?? Date.now)(),
    };
  }

  /** New comments on this tracker's open tickets. Plain code: no tokens, and no request when it has no open ticket. */
  private async listen(t: Tracker, now: number, res: TickResult): Promise<{ read: number; heard: number } | undefined> {
    const plan = this.commentPlan(t);
    if (!plan || !t.comments) return undefined;
    // the tracker's webhook says what changed: the poll is the fallback, at a slower pace (new tickets still look now)
    if (!plan.firstLook.length && !this.commentsDue(t.source, now)) return undefined;
    this.commentsAt.set(t.source, now);
    const got = [
      ...(plan.firstLook.length ? await t.comments(plan.firstLook, 0) : []),
      ...(plan.known.length ? await t.comments(plan.known, plan.since) : []),
    ];
    return this.heardFrom(t.source, { ...plan, at: now }, got, res);
  }

  /** The comments read for a plan (here or by a poller pod): core's own and ones seen already are dropped, the rest go to their task. */
  private heardFrom(source: string, plan: Pick<CommentPlan, 'firstLook' | 'at'>, got: TicketComment[], res?: TickResult): { read: number; heard: number } {
    const t = this.trackers().find((x) => x.source === source);
    const own = new Map<string, Set<string>>();
    const refs = new Map<string, Set<string>>();
    const fresh = new Set<string>();
    let heard = 0;
    for (const c of got) {
      if (t?.ownCommentId) {
        if (!own.has(c.key)) own.set(c.key, new Set(this.o.store.auditOf([...OUTBOX], { task: c.key }).map((r) => t.ownCommentId!(c.key, `${c.key}:${r.kind}:${r.seq}`))));
        if (own.get(c.key)!.has(c.id)) continue;
      }
      // a comment a person sent from dop with their own sign-in: dop's own too (its id was kept when it was posted)
      if (!refs.has(c.key)) refs.set(c.key, sentRefs(this.o.store, c.key));
      if (refs.get(c.key)!.has(c.id)) continue;
      // a pod may only speak for tickets of its own source
      if (this.originOf(c.key) !== source) continue;
      if (this.o.operator.heard(c, source)) { if (res) (res.heard ??= []).push(c.key); heard++; fresh.add(c.key); }
    }
    this.heardUntil.set(source, Math.max(this.heardUntil.get(source) ?? 0, plan.at));
    for (const k of plan.firstLook) { this.heardAll.add(k); fresh.add(k); }
    // a ticket with something new, or seen for the first time: the whole of it (rich text, every page, its files)
    for (const k of fresh) this.syncSoon(source, k);
    return { read: got.length, heard };
  }

  /** The trackers a poller pod may read for core: those with a remote form that are on now. */
  async remoteIntakes(): Promise<RemoteIntake[]> {
    const out: RemoteIntake[] = [];
    for (const t of this.trackers()) {
      if (!t.remote || !(t.enabled?.() ?? true)) continue;
      const r = await t.remote();
      const now = (this.o.now ?? Date.now)();
      let plan = this.commentPlan(t);
      if (plan && !plan.firstLook.length && !this.commentsDue(t.source, now)) plan = undefined;
      if (plan) this.commentsAt.set(t.source, now);
      out.push({ id: `intake:${t.source}`, source: t.source, ...r, everyMs: t.everyMs ?? this.loopMs ?? 30_000, ...(plan ? { comments: plan } : {}) });
    }
    return out;
  }

  /** Are this intake's comments due for a poll? Always, unless its webhook is healthy: then every RELAXED_MS. */
  private commentsDue(source: string, now: number): boolean {
    return !this.webhookHealthy(source, now) || now - (this.commentsAt.get(source) ?? 0) >= RELAXED_MS;
  }

  /** A verified webhook of this intake came within HOOK_HEALTHY_MS. */
  webhookHealthy(source: string, now = (this.o.now ?? Date.now)()): boolean {
    const at = this.hookAt.get(source);
    return at !== undefined && now - at < HOOK_HEALTHY_MS;
  }

  /**
   * A verified webhook of the tracker (Jira: comment_created, comment_updated, comment_deleted, issue_updated): the
   * ticket is read whole now. A ticket that is not an open task of this intake is left alone. Polling stays the
   * fallback; while webhooks come, at a slower pace.
   */
  webhook(source: string, key: string): { sync: boolean; why?: string } {
    this.hookAt.set(source, (this.o.now ?? Date.now)());
    const task = this.o.store.getTask(key);
    if (!task) return { sync: false, why: 'no task for this ticket' };
    if (this.originOf(key) !== source) return { sync: false, why: 'the ticket is not of this intake' };
    if (task.state === 'Done' || task.state === 'Failed') return { sync: false, why: 'its task has ended' };
    this.syncSoon(source, key);
    return { sync: true };
  }

  /** Sync a ticket in the background; one at a time per ticket, asked again while running: once more after it. */
  syncSoon(source: string, key: string): void {
    const t = this.trackers().find((x) => x.source === source);
    if (!t?.full) return;
    void this.syncTicket(source, key).catch((e) => this.log(`${source}: ${key}: ${(e as Error).message}`));
  }

  /** Every sync running now has ended (tests, a clean stop). */
  async syncsIdle(): Promise<void> {
    while (this.syncing.size) await Promise.allSettled([...this.syncing.values()]);
  }

  /**
   * Read the whole ticket and keep it for the task: the comments a person wrote are heard (as a poll would hear them,
   * so a poll later finds them known), each version's Markdown is kept for the page, a comment gone from the ticket is
   * marked deleted, the description is kept when it changed, the files are kept within their limits.
   */
  syncTicket(source: string, key: string): Promise<TicketSync | undefined> {
    const id = `${source}\0${key}`;
    const running = this.syncing.get(id);
    if (running) { this.syncAgain.add(id); return running; }
    const p = (async () => {
      let r: TicketSync | undefined;
      do {
        this.syncAgain.delete(id);
        // at most SYNC_SLOTS tickets are read at once: a restart with many open tickets is no burst on the tracker
        while (this.syncSlots <= 0) await new Promise<void>((ok) => this.syncWait.push(ok));
        this.syncSlots--;
        try { r = await this.syncOnce(source, key); } finally { this.syncSlots++; this.syncWait.shift()?.(); }
      } while (this.syncAgain.has(id));
      return r;
    })().finally(() => this.syncing.delete(id));
    this.syncing.set(id, p);
    return p;
  }

  private async syncOnce(source: string, key: string): Promise<TicketSync | undefined> {
    const t = this.trackers().find((x) => x.source === source);
    const task = this.o.store.getTask(key);
    if (!t?.full || !task || task.state === 'Done' || task.state === 'Failed' || this.originOf(key) !== source) return undefined;
    const store = this.o.store;
    const full = await t.full(key);
    const out: TicketSync = { heard: 0, comments: full.comments.length, deleted: 0, stored: 0, skipped: 0, errors: [] };
    const own = t.ownCommentId ? new Set(store.auditOf([...OUTBOX], { task: key }).map((r) => t.ownCommentId!(key, `${key}:${r.kind}:${r.seq}`))) : new Set<string>();
    for (const id of sentRefs(store, key)) own.add(id);
    const rows = store.auditOf(['ticket.comment', 'ticket.comment.full', 'ticket.comment.deleted'], { task: key }).filter((r) => r.actor === source);
    const rich = new Set(rows.filter((r) => r.kind === 'ticket.comment.full').map((r) => (r.data as { version?: string }).version));
    const gone = new Set(rows.filter((r) => r.kind === 'ticket.comment.deleted').map((r) => (r.data as { id?: string }).id));
    const had = new Set(rows.filter((r) => r.kind !== 'ticket.comment.deleted').map((r) => (r.data as { id?: string }).id));
    const now = new Set<string>();
    for (const c of full.comments) {
      now.add(c.id);
      if (c.own || own.has(c.id)) continue;
      if (this.o.operator.heard({ key, id: c.id, author: c.author, text: c.text, at: c.at, ...(c.edited ? { edited: c.edited } : {}) }, source)) out.heard++;
      const version = c.edited ? `${c.id}@${c.edited}` : c.id;
      if (!rich.has(version)) store.audit({ task: key, actor: source, kind: 'ticket.comment.full', data: { id: c.id, version, author: c.author, at: c.at, ...(c.edited ? { edited: c.edited } : {}), markdown: capText(c.markdown) } });
    }
    // a comment of the ticket that is gone now (a cut read cannot tell)
    if (!full.truncated) for (const cid of had) if (cid && !now.has(cid) && !gone.has(cid)) { store.audit({ task: key, actor: source, kind: 'ticket.comment.deleted', data: { id: cid } }); out.deleted++; }
    const desc = { summary: full.summary, description: full.description, url: full.url, ...(full.status ? { status: full.status } : {}), ...(full.updated ? { updated: full.updated } : {}), ...(full.truncated ? { truncated: true } : {}) };
    const last = store.auditOf(['ticket.full'], { task: key }).at(-1)?.data as typeof desc | undefined;
    if (!last || last.description !== desc.description || last.summary !== desc.summary || last.status !== desc.status) store.audit({ task: key, actor: source, kind: 'ticket.full', data: desc });
    if (this.o.media) {
      const files = await this.o.media.take(key, source, full.attachments, t.attachment ? (fid, max) => t.attachment!(fid, max) : async () => { throw new Error('this tracker gives no files'); });
      out.stored = files.stored.length; out.skipped = files.skipped.length; out.errors = files.errors;
      for (const e of files.errors) this.log(`${source}: ${key}: attachment ${e}`);
    }
    if (out.heard) this.wake();
    return out;
  }

  /** Tickets a poller pod found: the same as a poll here. */
  takeTickets(source: string, tickets: PolledTicket[], ms?: number): { picked: string[] } {
    const t = this.trackers().find((x) => x.source === source);
    if (!t) throw new Error(`no intake ${source}`);
    const r = takeTickets(t, tickets, this.o.operator, (k) => this.originOf(k));
    void this.letGo(t, r.keys).catch((e) => this.log(`${source}: ${(e as Error).message}`));
    this.o.pollers?.report(`intake:${source}`, { ok: true, read: r.found, byModel: r.picked.length, byCode: r.found - r.picked.length, ...(ms !== undefined ? { ms } : {}) });
    for (const c of r.clashes) if (!this.clashed.has(c)) { this.clashed.add(c); this.log(`${source}: ${c} already has a ticket with this key; not taken`); }
    if (r.picked.length) this.log(`${source}: ${r.picked.length} new ticket(s) from a poller pod`);
    return { picked: r.picked };
  }

  /** A read that failed in a poller pod: its row on the Pollers page shows it. */
  takeError(id: string, error: string, ms?: number): void {
    this.o.pollers?.report(id, { ok: false, error, ...(ms !== undefined ? { ms } : {}) });
  }

  /** Comments a poller pod read for the plan core gave it. */
  takeComments(source: string, plan: Pick<CommentPlan, 'firstLook' | 'at'>, got: TicketComment[], ms?: number): { heard: number } {
    if (!this.trackers().some((x) => x.source === source)) throw new Error(`no intake ${source}`);
    const r = this.heardFrom(source, { firstLook: plan.firstLook, at: Math.min(plan.at, (this.o.now ?? Date.now)()) }, got);
    this.o.pollers?.report(`comments:${source}`, { ok: true, read: r.read, byModel: r.heard, byCode: r.read - r.heard, ...(ms !== undefined ? { ms } : {}) });
    return { heard: r.heard };
  }

  /** The parts of the loop as the Pollers page lists them; asked on every tick, so a new intake shows at once. */
  private register(trackers: Tracker[]): void {
    const p = this.o.pollers;
    if (!p) return;
    const defs: Omit<PollerDef, 'group'>[] = [];
    for (const t of trackers) {
      const name = t.source.slice(t.source.indexOf(':') + 1);
      const state = () => { const why = t.off?.() ?? (t.enabled && !t.enabled() ? 'off' : undefined); return why ? { on: false, why } : { on: true }; };
      const link = t.settings ? { href: t.settings, label: `Intake ${name}` } : undefined;
      const every = t.everyMs ?? this.loopMs;
      defs.push({
        id: `intake:${t.source}`, name: `${t.name} intake ${name}`, service: t.name, kind: 'intake', unit: 'ticket', everyMs: every, state, perRun: 'look', perItem: 'ticket', ...(link ? { link } : {}),
        runNow: () => { this.nextPoll.delete(t.source); },
        does: `Asks ${t.name} for the tickets this intake selects. A ticket that already has a task here is left alone; only a new one goes on to triage, where the model reads it once.`,
        saves: 'Without it an agent would look at the tracker in a loop: one model turn per look, and every ticket\'s text read again to tell new from known.',
        calls: t.api?.poll ?? [],
      });
      // on with its intake; idle (it makes no request) while no ticket of it is open: the Pollers page and Health say so
      const listening = () => {
        const st = state();
        if (!st.on) return st;
        const n = this.o.store.listTasks().filter((x) => x.state !== 'Done' && x.state !== 'Failed' && this.originOf(x.key) === t.source).length;
        return { on: true, why: n ? `${n} open` : 'no ticket of it is open' };
      };
      if (t.comments) defs.push({
        id: `comments:${t.source}`, name: `${t.name} comments ${name}`, service: t.name, kind: 'comments', unit: 'comment', everyMs: every, every: 'with its intake, only while a ticket of it is open', state: listening, perRun: 'look', perItem: 'comment', ...(link ? { link } : {}),
        does: `Reads new and edited comments on the open tickets of this intake. Core's own comments and ones seen already are dropped by code; a new one from a person is passed to its task (an answer, an approval, a change of mind).`,
        saves: 'The model never reads comments to find out they are its own or old: it reads a comment only when a person wrote something new.',
        calls: t.api?.comments ?? [],
        // comments are read with their intake: one look at both; none while no ticket of it is open
        runNow: () => { this.nextPoll.delete(t.source); },
        runNowBlocked: () => (listening().why === 'no ticket of it is open' ? 'no ticket of this intake is open: comments are read only while one is' : undefined),
      });
    }
    p.replaceGroup('trackers', defs);
    if (this.o.flowScan) p.register({
      id: 'scan:flow', name: 'Flow scan', service: 'state store', kind: 'scan', unit: 'ticket', everyMs: this.o.flowScan.everyMs ?? 86_400_000, link: { href: '#inbox/findings', label: 'Patterns' }, perRun: 'look', perItem: 'task',
      does: 'Once a day (and on a click of Scan now in Inbox → Findings) goes through the history of every ticket of this profile: where work waited, what came back, which work repeats. What it finds becomes a finding in Inbox → Findings.',
      saves: 'The scan is arithmetic over the state: no ticket history is sent to a model to look for bottlenecks.',
      calls: [{ method: 'SQL', path: 'tasks, steps, approvals and audit of this profile in its store', note: 'no network call' }],
      runNow: () => { this.nextScan = 1; },
    });
    if (this.o.probes) p.register({
      id: 'probe:credentials', name: 'Credential checks', service: 'cloud and tracker APIs', kind: 'probe', unit: 'credential', everyMs: this.o.probes.everyMs ?? 30 * 60_000, link: { href: '#health', label: 'Health' }, perItem: 'credential',
      does: 'Tests every credential of this profile the way a task would use it: mints a short-lived credential from it and revokes it at once (or, where it cannot be minted, reads its root secret). A revoked or expired one shows in Health before a task needs it.',
      saves: 'No agent spends a turn on finding out that a token stopped working.',
      calls: [
        { method: 'MINT', path: 'the minter of its type: AWS STS AssumeRole, a GitHub App installation token, a scoped Bitbucket or Git token', note: 'one per credential' },
        { method: 'REVOKE', path: 'the same minter', note: 'right after, so nothing stays valid' },
      ],
      runNow: () => { this.nextProbe = 0; },
    });
    if (this.o.deliverer) {
      const d = this.o.deliverer;
      p.register({ id: 'sync:deliver', name: 'Credential delivery', service: 'Kubernetes API', kind: 'sync', unit: 'Secret', everyMs: this.loopMs, every: 'every loop tick; writes only when a credential changed', link: { href: '#settings', label: 'Settings' }, perItem: 'none',
        does: 'Copies the credentials an external agent (a ToolServer in the cluster) needs into its Kubernetes Secret, and again when one changes.',
        saves: 'Nothing a model would do: it is counted so a failed write can be seen here.',
        calls: [{ method: 'PATCH', path: '/api/v1/namespaces/{namespace}/secrets/{name}', note: 'merge patch, only when the value changed' }],
        state: () => (d.targets && !d.targets() ? { on: false, why: 'no ToolServer delivers a credential' } : { on: true }) });
    }
  }

  /** One pass. Safe to run again at any time; every part is idempotent. */
  private pausedSaid?: string;

  async tick(): Promise<TickResult> {
    const res: TickResult = { picked: [], ran: {}, posted: [], errors: [] };
    const paused = this.o.paused?.();
    if (paused !== this.pausedSaid) { this.pausedSaid = paused; if (paused) this.log(`no new work: ${paused}`); }
    if (paused) return res;
    const trackers = this.trackers();
    this.register(trackers);
    const pollers = this.o.pollers;
    for (const t of trackers) {
      const now = (this.o.now ?? Date.now)();
      if (!(t.enabled?.() ?? true) || now < (this.nextPoll.get(t.source) ?? 0)) continue;
      // a poller pod reads it (DOP_POLLERS=external): its results come over the internal API
      if (t.remote && this.o.pollerHub && !this.o.pollerHub.inline('intakes', `intake:${t.source}`)) continue;
      this.nextPoll.set(t.source, now + (t.everyMs ?? 0));
      const clock = this.o.now ?? Date.now;
      let t0 = clock();
      try {
        const r = await pollTracker(t, this.o.operator, (k) => this.originOf(k));
        res.picked.push(...r.picked);
        try { const gone = await this.letGo(t, r.keys); if (gone.length) res.stopped = [...(res.stopped ?? []), ...gone]; } catch (e) { res.errors.push(`${t.name.toLowerCase()} closed tickets: ${(e as Error).message}`); }
        // a new ticket goes on to triage (the model); one known already is settled here
        pollers?.report(`intake:${t.source}`, { ok: true, read: r.found, byModel: r.picked.length, byCode: r.found - r.picked.length, ms: clock() - t0 });
        for (const c of r.clashes) if (!this.clashed.has(c)) { this.clashed.add(c); this.log(`${t.source}: ${c} already has a ticket with this key; not taken`); }
      } catch (e) {
        res.errors.push(`${t.name.toLowerCase()} poll: ${(e as Error).message}`);
        pollers?.report(`intake:${t.source}`, { ok: false, error: (e as Error).message, ms: clock() - t0 });
      }
      t0 = clock();
      try {
        const c = await this.listen(t, now, res);
        if (c) pollers?.report(`comments:${t.source}`, { ok: true, read: c.read, byModel: c.heard, byCode: c.read - c.heard, ms: clock() - t0 });
      } catch (e) {
        res.errors.push(`${t.name.toLowerCase()} comments: ${(e as Error).message}`);
        pollers?.report(`comments:${t.source}`, { ok: false, error: (e as Error).message, ms: clock() - t0 });
      }
    }
    if (this.o.probes) {
      const now = (this.o.now ?? Date.now)();
      if (now >= this.nextProbe) {
        this.nextProbe = now + (this.o.probes.everyMs ?? 30 * 60_000);
        try {
          res.probes = await this.o.probes.broker.probeAll();
          // a credential that fails its test is a finding of the check, not a failed check
          pollers?.report('probe:credentials', { ok: true, read: res.probes.length, byCode: res.probes.length, ms: (this.o.now ?? Date.now)() - now });
          for (const p of res.probes.filter((x) => !x.ok)) this.log(`credential ${p.credential}: ${p.cause ?? 'failed'}: ${p.error}`);
        } catch (e) { res.errors.push(`probes: ${(e as Error).message}`); pollers?.report('probe:credentials', { ok: false, error: (e as Error).message }); }
      }
    }
    {
      const now = (this.o.now ?? Date.now)();
      const sessions = (this.o.operator as Partial<Pick<Operator, 'sessions'>>).sessions;
      if (sessions && now >= this.nextSessionSweep) {
        this.nextSessionSweep = now + 3_600_000;
        try { const n = sessions.cleanup(); if (n) this.log(`worker sessions: ${n} older than ${sessions.keepDays} days removed`); } catch (e) { res.errors.push(`session cleanup: ${(e as Error).message}`); }
      }
    }
    const tickStart = (this.o.now ?? Date.now)();
    let scanned = false;
    if (this.o.flowScan) {
      const now = (this.o.now ?? Date.now)();
      const every = this.o.flowScan.everyMs ?? 86_400_000;
      const ws = this.o.flowScan.workspace;
      // once a day per workspace, also across restarts: the last scan of core is in the audit
      if (this.nextScan === 0) {
        const last = this.o.store.auditOf(['flow.scan'], { sinceMs: now - every }).filter((r) => r.actor === 'core' && sameWorkspace(ws, (r.data as { workspace?: string } | undefined)?.workspace ?? ws)).pop();
        this.nextScan = last ? last.at + every : now;
      }
      if (now >= this.nextScan) {
        this.nextScan = now + every;
        try {
          const r = flowScan(this.o.store, { workspace: ws, now, ...(this.o.flowScan.manualMinutes ? { manualMinutes: this.o.flowScan.manualMinutes } : {}) });
          const fresh = r.findings.filter((x) => x.change === 'new' || x.change === 'reopened');
          this.o.store.audit({ actor: 'core', kind: 'flow.scan', data: { workspace: ws, findings: r.findings.length, new: fresh.length } });
          const tickets = this.o.store.listTasks({ workspace: ws }).length;
          pollers?.report('scan:flow', { ok: true, read: tickets, byCode: tickets, ms: (this.o.now ?? Date.now)() - now });
          for (const x of fresh) this.log(`finding: ${x.finding.title}`);
          scanned = true;
        } catch (e) { res.errors.push(`flow scan: ${(e as Error).message}`); pollers?.report('scan:flow', { ok: false, error: (e as Error).message }); }
      }
    }
    if (this.o.sources) {
      try { res.errors.push(...(await this.o.sources.tick()).map((x) => `source ${x}`)); } catch (e) { res.errors.push(`sources: ${(e as Error).message}`); }
    }
    if (this.o.docs) {
      try { res.errors.push(...(await this.o.docs.tick()).errors.map((x) => `docs ${x}`)); } catch (e) { res.errors.push(`docs: ${(e as Error).message}`); }
    }
    if (this.o.learn) {
      // in the background: a model call must not hold the loop; the learner runs one tick at a time on its own
      void this.o.learn.tick().then((r) => { for (const x of r.errors) this.o.log?.(x); }, (e: Error) => this.o.log?.(`learn: ${e.message}`));
    }
    if (this.o.vacuum) void this.o.vacuum.tick().catch((e: Error) => this.o.log?.(`vacuum: ${e.message}`));
    if (this.o.oncall) void this.o.oncall.tick().catch((e: Error) => this.o.log?.(`on call: ${e.message}`));
    if (this.o.failures) void this.o.failures.tick().then((r) => { for (const x of r.errors) this.o.log?.(x); }, (e: Error) => this.o.log?.(`failures: ${e.message}`));
    if (this.o.autoFile && (scanned || this.o.autoFile.due(tickStart))) {
      try { (res.autoFiled ??= []).push(...(await this.o.autoFile.run()).filed); } catch (e) { res.errors.push(`auto-filing: ${(e as Error).message}`); }
    }
    if (this.o.deliverer) {
      const d = await this.o.deliverer.tick();
      // only a tick that wrote or failed is a run worth showing: the others found nothing changed
      if (d.delivered.length || d.errors.length) pollers?.report('sync:deliver', { ok: !d.errors.length, read: d.delivered.length + d.errors.length, byCode: d.delivered.length, ...(d.errors.length ? { error: d.errors[0] } : {}) });
      for (const x of d.delivered) this.log(`credential delivered: ${x}`);
      res.errors.push(...d.errors.map((x) => `deliver ${x}`));
    }
    try {
      // access grants that end (P1): a note a week before, a removal ticket when the time is over; code, no tokens
      const x = expiryFollowUps(this.o.store, (t) => this.o.operator.intake(t, 'expiry'), (this.o.now ?? Date.now)());
      for (const k of x.opened) { res.picked.push(k); this.log(`access expired: removal ticket ${k}`); }
    } catch (e) { res.errors.push(`expiries: ${(e as Error).message}`); }
    if (this.o.watcher) {
      try { await this.o.watcher.tick(); } catch (e) { res.errors.push(`watches: ${(e as Error).message}`); }
    }
    try {
      // unanswered questions (SPEC §7.4): reminders, a second person, and the pause (Waiting) after the expiry; code, no tokens
      this.o.operator.questionReminders?.().tick();
    } catch (e) { res.errors.push(`questions: ${(e as Error).message}`); }
    const started: Promise<unknown>[] = [];
    for (const t of this.o.store.listTasks({ states: [...ACTIVE, 'Clarifying', 'Waiting'] })) {
      // waits for its requester: goes on once somebody wrote on the ticket (a Waiting task too: the answer resumes it)
      if ((t.state === 'Clarifying' || t.state === 'Waiting') && !this.o.operator.answered(t.key)) continue;
      if (this.runs.has(t.key)) continue;          // its agent is still at work
      if (this.runs.size >= this.runs.wip) break;  // the rest wait for a free slot (oldest first)
      started.push(this.runs.kick(t.key).then((o) => { if (o) res.ran[t.key] = o.state; }));
    }
    if (started.length) {
      const all = Promise.allSettled(started);
      if (this.o.settleMs === undefined) await all;
      else await Promise.race([all, new Promise((r) => setTimeout(r, this.o.settleMs))]);
    }
    await this.flush(res);
    for (const e of res.errors) this.log(`error: ${e}`);
    return res;
  }

  /** Post every outbox row not posted yet, in order. A failing row stops the flush; the next tick retries from it. */
  async flush(res: TickResult = { picked: [], ran: {}, posted: [], errors: [] }): Promise<TickResult> {
    for (;;) {
      const rows = this.o.store.auditRows(this.cursor + 1, 500);
      if (!rows.length) return res;
      for (const r of rows) {
        if (r.task && r.kind === 'ticket') this.origin.set(r.task, r.actor);
        if (r.task && OUTBOX.has(r.kind)) {
          try {
            const posted = await this.post(r);
            if (posted) res.posted.push(posted);
          } catch (e) {
            res.errors.push(`post ${r.task} ${r.kind}: ${(e as Error).message}`);
            return res;
          }
        }
        this.cursor = r.seq;
      }
    }
  }

  /** An outbox row of the audit becomes drafts: one for the ticket, one for the task's Slack thread. Kinds allowed alone go now. */
  private async post(r: AuditRow): Promise<string | undefined> {
    const task = r.task!;
    const onceKey = `${task}:${r.kind}:${r.seq}`;
    if (this.o.store.hasSeen('answer', onceKey)) return undefined;
    const m = message(r, this.o.store);
    let did = false;
    const origin = this.origin.get(task);
    const tracker = origin ? this.trackers().find((x) => x.source === origin) ?? (origin === 'jira' ? this.jira : undefined) : undefined;
    const t = this.o.store.getTask(task);
    const link = this.o.taskLink?.(task);
    // a question, its reminders and its second person are one thread: while its draft is unsent, they update it
    const thread = QUESTION_ROWS.has(r.kind) ? `question:${typeof (r.data as { step?: unknown }).step === 'string' ? (r.data as { step: string }).step : ''}` : undefined;
    const base = { workspace: t?.workspace ?? this.outbox.workspace ?? '', task, kind: m.kind, author: r.actor, context: context(this.o.store, task), ids: m.ids, ...(thread ? { thread } : {}) };
    const facts = { ...m.facts, ...(t?.title ? { ticket: t.title } : {}), ...(link ? { link } : {}) };
    const approvals = this.outbox.policy().notifyApprovals;
    // dry-run writes nothing to the trackers: the plan is in the dashboard only (SPEC §12), so no draft either
    if (tracker && (this.o.trackersWrite?.() ?? true) && (m.kind !== 'approval' || approvals !== false)) {
      const q: QueueInput = { ...base, once: onceKey, target: tracker.name.toLowerCase(), where: { via: 'comment', source: tracker.source, label: task }, facts };
      did = (await this.outbox.queue(q)).sent || did;
      // the ticket's status is no message: a done task moves its ticket at once
      const d = r.data as { outcome?: string };
      if (r.kind === 'report' && d.outcome === 'done' && tracker.doneStatus) await tracker.transition(task, tracker.doneStatus);
    }
    const slack = this.slack();
    // only a task with a Slack thread (named in Slack, or every task with Intake spec.taskThreads): no draft for the rest
    if (slack && (slack.threads.covers?.(task) ?? true)) {
      const card = { key: task, title: t?.title ?? task, state: t?.state ?? '' };
      const d = r.data as { step?: string; tier?: string; approvers?: string[]; fourEyes?: boolean };
      const plan = this.o.store.getPlan(task);
      if (r.kind === 'approval.requested') {
        // the approval card is the team's own control (Approve, Reject, Stop buttons), not a message to anyone: it goes as before
        if (d.step && plan) did = (await slack.threads.askApproval(card, { step: d.step, planVersion: plan.version, tier: d.tier ?? '', what: plan.steps.find((s) => s.id === d.step)?.do ?? d.step, approvers: d.approvers ?? [], fourEyes: d.fourEyes ?? false })) === 'posted' || did;
      } else {
        const retry = (r.kind === 'step.diagnosis' || r.kind === 'step.blocked') && d.step ? { retry: d.step } : {};
        const q: QueueInput = { ...base, once: `slack:${onceKey}`, target: 'slack', where: { via: 'slack-thread', label: `the Slack thread of ${task}` }, facts: { ...facts, ...retry } };
        did = (await this.outbox.queue(q)).sent || did;
      }
    }
    this.o.store.markSeen('answer', onceKey);
    if (did) this.log(`posted ${onceKey}`);
    return did ? onceKey : undefined;
  }

  private slack(): SlackPort | undefined {
    return typeof this.o.slack === 'function' ? this.o.slack() : this.o.slack;
  }

  /** Asked to run again at once (Run now) while it ticked or slept: the next sleep is skipped or ended. */
  private woken = false;
  private wakeUp?: () => void;

  /** Run now (SPEC §11.1.2): the loop's sleep ends at once; a wake during a tick skips the next sleep. */
  wake(): void {
    this.woken = true;
    this.wakeUp?.();
  }

  /** Start: resume what was running, then tick every `everyMs` until the signal aborts. */
  async serve(everyMs: number, signal: AbortSignal): Promise<void> {
    this.loopMs = everyMs;
    await this.o.operator.resumeAll();
    let away = 0;
    while (!signal.aborted) {
      this.woken = false;
      // the store away for now (its cluster busy or electing): this turn is skipped, the loop goes on; anything else
      // still ends it (and the server with it), as before
      try { await this.tick(); if (away) { this.log(`store back after ${away} skipped turn${away === 1 ? '' : 's'}`); away = 0; } } catch (e) {
        if (!storeAway(e)) throw e;
        if (!away++) this.log(`store away, this turn skipped: ${String((e as Error).message).split('\n')[0]!.slice(0, 200)}`);
      }
      await new Promise<void>((r) => {
        // stopped during the tick: the abort event is already over; asked to run during the tick: no sleep
        if (signal.aborted || this.woken) return r();
        const end = () => { clearTimeout(t); signal.removeEventListener('abort', end); this.wakeUp = undefined; r(); };
        const t = setTimeout(end, everyMs);
        signal.addEventListener('abort', end);
        this.wakeUp = end;
      });
    }
  }
}

/** The ticket's own words (title, description, people's comments): the language a message to it is written in. */
function context(store: StateStore, task: string): string[] {
  const rows = store.auditOf(['ticket', 'ticket.comment'], { task });
  return rows.slice(-6).map((x) => { const d = x.data as { title?: string; body?: string; text?: string }; return [d.title, d.body, d.text].filter(Boolean).join('\n'); });
}

/**
 * What an outbox row of the audit says, as facts in plain words: no tiers, no step ids (the step's own description
 * instead), role ids as words. The model writes the message from these; the template does when no model may.
 */
export function message(r: AuditRow, store: Pick<StateStore, 'getPlan'>): { kind: OutboxKind; facts: Record<string, unknown>; ids: string[] } {
  const d = r.data as Record<string, unknown>;
  const step = typeof d.step === 'string' ? d.step : undefined;
  const what = step && r.task ? store.getPlan(r.task)?.steps.find((s) => s.id === step)?.do : undefined;
  const roles = (d.approvers as string[] | undefined) ?? [];
  const ids = [...roles, ...(step ? [step] : [])];
  switch (r.kind) {
    case 'question':
      return { kind: 'question', facts: { questions: (d.questions as string[] | undefined) ?? [] }, ids };
    // a reminder of an unanswered question, the second person asked, the pause (SPEC §7.4)
    case 'question.reminder':
      return { kind: 'question', facts: { questions: (d.questions as string[] | undefined) ?? [], reminder: Number(d.n ?? 1), asked: String(d.after ?? '') }, ids };
    case 'question.escalated':
      return { kind: 'question', facts: { questions: (d.questions as string[] | undefined) ?? [], reminder: 0, alsoAsked: ((d.to as string[] | undefined) ?? []).map(humanName), asked: String(d.after ?? '') }, ids };
    case 'question.expired':
      return { kind: 'status-note', facts: { note: d.paused ? `No answer in ${String(d.after ?? '')}, so we've paused this ticket (nothing failed). Answer here whenever you can and we'll pick it up from there.` : `No answer in ${String(d.after ?? '')}: the step still waits for it; answer here whenever you can.` }, ids };
    case 'approval.requested':
      return { kind: 'approval', facts: { ...(what ? { what } : {}), who: roles.map(humanName), notRequester: !!d.fourEyes }, ids };
    case 'report':
      return { kind: 'summary', facts: { summary: String(d.summary ?? '').trim(), links: (d.links as string[] | undefined) ?? [], done: d.outcome === 'done' }, ids };
    case 'step.diagnosis': {
      const problem = `${String(d.cause ?? 'a problem').replace(/-/g, ' ')} in ${String(d.system ?? 'a system')}${d.action ? ` (${String(d.action)}${d.resource ? ` on ${String(d.resource)}` : ''})` : ''}`;
      return { kind: 'root-cause', facts: { ...(what ? { what } : {}), problem, fix: String(d.fix ?? '') }, ids };
    }
    case 'step.blocked':
      return { kind: 'status-note', facts: { ...(what ? { what } : {}), reason: String(d.reason ?? '').slice(0, 1500), failed: d.outcome === 'failed' }, ids };
    case 'ticket.note':
      // a comment an agent drafted in a step: what it found (a cause step), else a note on the ticket (questions, a plan, an expiry)
      return { kind: typeof d.step === 'string' && /cause|diagnos|root/i.test(d.step) ? 'root-cause' : 'status-note', facts: { note: String(d.text ?? '') }, ids };
    case 'task.stopped':
      return { kind: 'status-note', facts: { stoppedBy: humanName(r.actor), ...(d.reason ? { reason: String(d.reason) } : {}) }, ids };
    default:
      return { kind: 'status-note', facts: { note: r.kind }, ids };
  }
}
