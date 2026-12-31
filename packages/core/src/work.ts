/**
 * The work board, "Our development" (SPEC §5.16): what the team's own helpers (people's scripts, coding agents) are working
 * on right now, reported through MCP with the scope `work:report` and shown in the Inbox.
 *
 * - An item has a title, a kind, a repository, a product, an optional parent, links (PRs, live URLs, artifacts), a status
 *   (running, waiting-ci, waiting-owner, blocked, done, failed) and its latest progress line. Every change is kept as a
 *   history row and audited (`work.started`, `work.updated`, `work.done`).
 * - Starting is idempotent by the reporter's own key: the same key gives back the item made the first time.
 * - Only the reporter that started an item changes it. A reporter only reports: nothing it says approves, answers or runs
 *   anything (its seat `mcp:<name>` is refused by every approval path, seats.ts). An item waiting for a person points to
 *   a decision (SPEC §5.15), which a person answers in the dashboard.
 * - Text is redacted before it is stored; links are https only.
 * - waiting-owner must leave the person something to act on: a decision, or a proposal ("proposal #12"), a task (PLAT-7)
 *   or an issue/PR ("issue #5", a link) named in its text or links. Otherwise it is refused. An item whose decisions
 *   and proposals were all decided since is `needsOwner: stale`: it no longer counts as waiting for anyone, and a person
 *   closes it from the board; the reporter sees that in list_work.
 * - A person may close any open item from the board (Mark done, Not needed with an optional reason) and undo that; only a
 *   person signed in does, never a token or an agent. Agents end their own items with work_done as before.
 * - The log (SPEC §5.16.1): the reporter may ship what happens as lines (a command, its exit, a note, a step), at most
 *   200 a call; each line is redacted before it is stored; an item keeps its newest 5,000 lines and 2 MB, and its log
 *   goes 30 days after it ended. It is what a person watches in the job's Terminal; it runs nothing.
 */
import { WORK_FINISHED, WORK_LINK_KINDS, WORK_LOG_STREAMS, WORK_STATUS, mergeLinks, type StateStore, type WorkLogLine, type WorkLogStream, type WorkMessage, type WorkEvent, type WorkItem, type WorkLink, type WorkLinkKind, type WorkStatus } from '@devops-operator/state';
import { makeRedactor } from './redact.js';
import { refuseSeat } from './seats.js';

export class WorkError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Status groups of the board's filters. */
export const WORK_GROUPS: Record<string, readonly WorkStatus[]> = {
  active: ['running', 'waiting-ci', 'waiting-owner', 'blocked'],
  running: ['running'],
  waiting: ['waiting-ci', 'waiting-owner', 'blocked'],
  done: ['done', 'failed'],
  all: WORK_STATUS,
};

export interface WorkStart {
  title?: unknown;
  kind?: unknown;
  repo?: unknown;
  product?: unknown;
  parent?: unknown;
  links?: unknown;
  key?: unknown;
  status?: unknown;
  progress?: unknown;
  decision?: unknown;
}
export interface WorkUpdate { status?: unknown; progress?: unknown; links?: unknown; decision?: unknown; title?: unknown }

/** What a waiting item names that a person can act on, with its live state. */
export interface WorkRefs {
  decision?: { id: number; status: string; pending: boolean };
  proposals: { id: number; status: string; pending: boolean }[];
  tasks: { key: string; title: string; state: string; pending: boolean }[];
  /** Issues and PRs: their state is not looked up (another system), so they always leave something to do. */
  issues: { label: string; url?: string }[];
}

/** An item as the dashboard and a client see it. */
export interface WorkView extends Omit<WorkItem, 'workspace'> {
  /** ms from start to the end (or to now while it runs). */
  duration: number;
  /** The decision it waits for, when there is one: enough to show and link it. */
  waitsFor?: { id: number; title: string; status: string };
  /**
   * Only while waiting-owner: `actionable`, something named is still open (a decision, a proposal, a task waiting for
   * approval, an issue); `stale`, nothing named is left to decide (it is not counted as waiting, a person closes it).
   * `covered`: what is open is a decision, proposal or task the Inbox lists on its own already (Needs you does not count
   * the item a second time).
   */
  needsOwner?: 'actionable' | 'stale';
  covered?: boolean;
  refs?: WorkRefs;
  /** The parent's title, when it has one. */
  parentTitle?: string;
  history?: WorkEvent[];
  /** The newest line of its log, when it has one. */
  lastLog?: WorkLogLine;
}

/** The log's limits: lines a call, characters a line, what one item keeps. */
export const WORK_LOG = { perCall: 200, lineChars: 2000, keepLines: 5000, keepBytes: 2 * 1024 * 1024 };

const str = (v: unknown, name: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') { if (required) throw new WorkError(400, `${name} is needed`); return undefined; }
  if (typeof v !== 'string') throw new WorkError(400, `${name} is a string`);
  const t = v.trim();
  if (!t) { if (required) throw new WorkError(400, `${name} is needed`); return undefined; }
  if (t.length > max) throw new WorkError(400, `${name} is at most ${max} characters`);
  return t;
};

/** What a link of this URL is when the reporter does not say. */
const guessKind = (url: string): WorkLinkKind => (/\/pulls?\/\d+|\/merge_requests\/\d+/.test(url) ? 'pr' : /\/issues\/\d+/.test(url) ? 'issue' : /\/(actions|runs|jobs|pipelines)\//.test(url) ? 'ci' : 'other');

export interface WorkOptions {
  store: StateStore;
  workspace: string;
  now?: () => number;
  /** A settings proposal by its number: `proposed` while it waits; undefined when there is no such proposal. */
  proposal?: (id: number) => string | undefined;
}

/** Task states in which the task waits for a person. */
const TASK_WAITS = ['AwaitingApproval', 'Clarifying', 'Waiting', 'NeedsPlaybook'];
/** What a text names: proposals ("proposals #67/#68", "proposal 12"), task keys, issues and PRs. */
export function namedIn(text: string): { proposals: number[]; keys: string[]; issues: { n: number; repo?: string; pr: boolean }[] } {
  const proposals = new Set<number>();
  for (const m of text.matchAll(/\bproposals?:?\s*(#?\d{1,9}(?:\s*(?:,|\/|&|\+|and|or)\s*#?\d{1,9})*)/gi)) for (const n of m[1]!.matchAll(/\d+/g)) proposals.add(Number(n[0]));
  const keys = new Set<string>();
  for (const m of text.matchAll(/\b[A-Z][A-Z0-9]{0,15}-\d{1,9}\b/g)) keys.add(m[0]);
  const issues: { n: number; repo?: string; pr: boolean }[] = [];
  const seen = new Set<string>();
  const add = (n: number, pr: boolean, repo?: string) => { const k = `${repo ?? ''}#${n}`; if (!seen.has(k)) { seen.add(k); issues.push({ n, pr, ...(repo ? { repo } : {}) }); } };
  for (const m of text.matchAll(/\b(issues?|PRs?|pull requests?|pulls?)\s+((?:#\d{1,9}(?:\s*(?:,|\/|&|\+|and|or)\s*)?)+)/gi)) {
    for (const n of m[2]!.matchAll(/\d+/g)) add(Number(n[0]), !/^issue/i.test(m[1]!));
  }
  for (const m of text.matchAll(/(?<![\w./-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,9})\b/g)) { keys.add(`${m[1]}#${m[2]}`); add(Number(m[2]), false, m[1]); }
  return { proposals: [...proposals], keys: [...keys], issues };
}

export class WorkBoard {
  private readonly now: () => number;
  private readonly redact = makeRedactor();

  constructor(private readonly o: WorkOptions) {
    this.now = o.now ?? Date.now;
  }

  private text(v: unknown, name: string, max: number, required = false): string | undefined {
    const t = str(v, name, max, required);
    return t === undefined ? undefined : this.redact(t);
  }

  /** Links as given: a URL string, or { url, kind?, label? }; https only, at most 10 at once. */
  links(v: unknown): WorkLink[] {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > 10) throw new WorkError(400, 'links: a list of at most 10 (a URL, or { url, kind, label })');
    return v.map((x, i) => {
      const o = typeof x === 'string' ? { url: x } : x && typeof x === 'object' ? x as Record<string, unknown> : undefined;
      if (!o) throw new WorkError(400, `link ${i + 1} is a URL or { url, kind, label }`);
      const url = str(o.url, `link ${i + 1} url`, 600, true)!;
      let u: URL;
      try { u = new URL(url); } catch { throw new WorkError(400, `link ${i + 1} is not a URL`); }
      if (u.protocol !== 'https:' || u.username || u.password) throw new WorkError(400, `link ${i + 1}: https only, without a user or password in it`);
      const kind = o.kind === undefined || o.kind === null || o.kind === '' ? guessKind(url) : String(o.kind);
      if (!(WORK_LINK_KINDS as readonly string[]).includes(kind)) throw new WorkError(400, `link ${i + 1} kind is one of ${WORK_LINK_KINDS.join(', ')}`);
      const label = this.text(o.label, `link ${i + 1} label`, 120);
      return { kind: kind as WorkLinkKind, url: u.toString(), ...(label ? { label } : {}) };
    });
  }

  private status(v: unknown, d?: WorkStatus): WorkStatus | undefined {
    if (v === undefined || v === null || v === '') return d;
    if (typeof v !== 'string' || !(WORK_STATUS as readonly string[]).includes(v)) throw new WorkError(400, `status is one of ${WORK_STATUS.join(', ')}`);
    return v as WorkStatus;
  }

  private decision(v: unknown): number | undefined {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    const d = Number.isInteger(n) && n > 0 ? this.o.store.getDecision(n) : undefined;
    if (!d || d.workspace !== this.o.workspace) throw new WorkError(400, `no decision ${String(v).slice(0, 20)} in this profile`);
    return n;
  }

  /** What an item (or what it is about to be) names that a person can act on, with its live state. */
  refs(w: Pick<WorkItem, 'title' | 'progress' | 'links' | 'decision' | 'repo'>): WorkRefs {
    const { store, workspace } = this.o;
    const named = namedIn(`${w.title}\n${w.progress ?? ''}`);
    const d = w.decision ? store.getDecision(w.decision) : undefined;
    const proposals = named.proposals.map((id) => ({ id, status: this.o.proposal?.(id) })).filter((x): x is { id: number; status: string } => !!x.status)
      .map((x) => ({ ...x, pending: x.status === 'proposed' }));
    const tasks = named.keys.map((k) => store.getTask(k)).filter((t): t is NonNullable<typeof t> => !!t && t.workspace === workspace)
      .map((t) => ({ key: t.key, title: t.title, state: t.state, pending: TASK_WAITS.includes(t.state) }));
    // an issue named as owner/repo#N that is a task here is the task, not an issue
    const isTask = new Set(tasks.map((t) => t.key));
    // where issues live: the host and repository of a PR or issue link on the item
    const base = w.links.map((l) => /^(https:\/\/[^/]+(?:\/[^/]+)*?)\/([^/]+\/[^/]+)\/(?:pulls?|issues|merge_requests)\/\d+/.exec(l.url)).find(Boolean);
    const issues: WorkRefs['issues'] = [];
    for (const i of named.issues) {
      if (i.repo && isTask.has(`${i.repo}#${i.n}`)) continue;
      const repo = i.repo ?? (base ? base[2] : w.repo);
      const url = base && repo ? `${base[1]}/${repo}/${i.pr ? (base[0].includes('/pull/') ? 'pull' : 'pulls') : 'issues'}/${i.n}` : undefined;
      if (url && w.links.some((l) => l.url === url)) continue;
      issues.push({ label: i.repo ? `${i.repo}#${i.n}` : `${i.pr ? 'PR' : 'issue'} #${i.n}`, ...(url ? { url } : {}) });
    }
    // an issue link counts; a PR link does not by itself (most items carry their PR from CI on): name it ("review PR #5")
    for (const l of w.links) if (l.kind === 'issue' && !issues.some((x) => x.url === l.url)) issues.push({ label: l.label ?? 'Issue', url: l.url });
    return {
      ...(d && d.workspace === workspace ? { decision: { id: d.id, status: d.status, pending: d.status === 'open' } } : {}),
      proposals, tasks, issues,
    };
  }

  /**
   * Does anything named still wait for a person? Decisions, proposals and tasks are looked up: when any is named, the
   * item waits while one of them does. Issues are not looked up: an item that names only issues waits until closed.
   */
  static open(r: WorkRefs): boolean {
    if (WorkBoard.checked(r)) return !!r.decision?.pending || r.proposals.some((p) => p.pending) || r.tasks.some((t) => t.pending);
    return r.issues.length > 0;
  }
  private static checked(r: WorkRefs): boolean { return !!r.decision || r.proposals.length > 0 || r.tasks.length > 0; }

  /** waiting-owner without anything a person can act on is refused (its reporter opens a decision first). */
  private mustLeaveSomething(w: Pick<WorkItem, 'title' | 'progress' | 'links' | 'decision' | 'repo'>): void {
    const r = this.refs(w);
    if (r.decision || r.proposals.length || r.tasks.length || r.issues.length) return;
    throw new WorkError(400, 'waiting-owner needs something the person can act on: give decision (open one with ask_decision, it answers the id), '
      + 'or name a proposal ("proposal #12"), a task key (PLAT-7), an issue or PR ("issue #5", "owner/repo#5") in the progress, or add an issue/PR link. '
      + 'Nothing to decide: use running or blocked instead');
  }

  start(by: string, a: WorkStart): { item: WorkView; created: boolean } {
    const title = this.text(a.title, 'title', 200, true)!;
    const key = str(a.key, 'key', 120);
    if (key) {
      const prev = this.o.store.findWork(this.o.workspace, by, key);
      if (prev) return { item: this.view(prev), created: false };
    }
    const kind = str(a.kind, 'kind', 40);
    const repo = str(a.repo, 'repo', 120);
    const product = str(a.product, 'product', 80);
    let parent: number | undefined;
    if (a.parent !== undefined && a.parent !== null && a.parent !== '') {
      const p = this.find(by, a.parent, false);
      parent = p.id;
    }
    const status = this.status(a.status, 'running')!;
    const progress = this.text(a.progress, 'progress', 2000);
    const decision = this.decision(a.decision);
    const links = this.links(a.links);
    if (status === 'waiting-owner') this.mustLeaveSomething({ title, ...(progress ? { progress } : {}), links, ...(decision ? { decision } : {}), ...(repo ? { repo } : {}) });
    const r = this.o.store.addWork({
      workspace: this.o.workspace, title, links, status, createdBy: by,
      ...(kind ? { kind } : {}), ...(repo ? { repo } : {}), ...(product ? { product } : {}), ...(parent ? { parent } : {}),
      ...(progress ? { progress } : {}), ...(decision ? { decision } : {}), ...(key ? { key } : {}),
    });
    if (r.created) this.o.store.audit({ actor: by, kind: 'work.started', data: { id: r.item.id, title, status, ...(kind ? { kind } : {}), ...(repo ? { repo } : {}), ...(product ? { product } : {}), ...(parent ? { parent } : {}), links: links.length } });
    return { item: this.view(r.item), created: r.created };
  }

  /** An item by its number, or by this reporter's key. `own`: only the reporter that started it may change it. */
  find(by: string, ref: unknown, own = true): WorkItem {
    let w: WorkItem | undefined;
    if (typeof ref === 'number' || (typeof ref === 'string' && /^\d+$/.test(ref.trim()))) {
      const n = Number(ref);
      w = Number.isInteger(n) && n > 0 ? this.o.store.getWork(n) : undefined;
    } else if (typeof ref === 'string' && ref.trim()) {
      w = this.o.store.findWork(this.o.workspace, by, ref.trim());
    } else throw new WorkError(400, 'id is the number of a work item (or key, the key it was started with)');
    if (!w || w.workspace !== this.o.workspace) throw new WorkError(404, `no work item ${String(ref).slice(0, 60)} in this profile`);
    if (own && w.createdBy !== by) throw new WorkError(403, `${by} may change only the work it started (this one was started by ${w.createdBy})`);
    return w;
  }

  update(by: string, ref: unknown, u: WorkUpdate): WorkView {
    const cur = this.find(by, ref);
    const status = this.status(u.status);
    const progress = this.text(u.progress, 'progress', 2000);
    const title = this.text(u.title, 'title', 200);
    const links = u.links === undefined ? undefined : this.links(u.links);
    const decision = u.decision === null ? null : this.decision(u.decision);
    if (!status && !progress && !title && !links?.length && decision === undefined) throw new WorkError(400, 'nothing to change: give status, progress, links or decision');
    if (status === 'waiting-owner') {
      const d = decision === null ? undefined : decision ?? cur.decision;
      this.mustLeaveSomething({ title: title ?? cur.title, progress: progress ?? cur.progress, links: links ? mergeLinks(cur.links, links) : cur.links, ...(d ? { decision: d } : {}), ...(cur.repo ? { repo: cur.repo } : {}) });
    }
    // a waiting-owner item without a decision waits for nobody in particular; one that stops waiting forgets its decision
    const next = this.o.store.updateWork(cur.id, {
      by, ...(status ? { status } : {}), ...(progress ? { progress } : {}), ...(title ? { title } : {}), ...(links ? { links } : {}),
      ...(decision !== undefined ? { decision } : status && status !== 'waiting-owner' && cur.decision ? { decision: null } : {}),
    })!;
    const finished = !WORK_FINISHED.includes(cur.status) && WORK_FINISHED.includes(next.status);
    this.o.store.audit({ actor: by, kind: finished ? 'work.done' : 'work.updated', data: {
      id: cur.id, title: next.title, ...(status && status !== cur.status ? { from: cur.status, status } : {}),
      ...(progress ? { progress: progress.slice(0, 300) } : {}), ...(links?.length ? { links: links.length } : {}), ...(decision ? { decision } : {}),
    } });
    return this.view(next);
  }

  done(by: string, ref: unknown, a: { outcome?: unknown; progress?: unknown; links?: unknown }): WorkView {
    const outcome = a.outcome === undefined || a.outcome === null || a.outcome === '' ? 'done' : a.outcome;
    if (outcome !== 'done' && outcome !== 'failed') throw new WorkError(400, 'outcome is done or failed');
    return this.update(by, ref, { status: outcome, progress: a.progress, links: a.links });
  }

  /**
   * Lines for an item's log, by its reporter only: `{ at?, stream?, text }` (or a plain string, a note). Text is redacted
   * line by line before it is stored; a longer line is cut; `at` (ms) defaults to now and never lies in the future.
   */
  log(by: string, ref: unknown, lines: unknown): { item: number; added: number; last: number; dropped: number } {
    const cur = this.find(by, ref);
    if (!Array.isArray(lines) || !lines.length) throw new WorkError(400, 'lines: a list of 1 to 200 lines ({ at, stream, text })');
    if (lines.length > WORK_LOG.perCall) throw new WorkError(400, `lines: at most ${WORK_LOG.perCall} a call`);
    const now = this.now();
    // a private key split over lines: from its BEGIN line to its END line nothing is kept but one marker
    let inKey = false;
    const out = lines.map((x, i) => {
      const o = typeof x === 'string' ? { text: x } : x && typeof x === 'object' ? x as Record<string, unknown> : undefined;
      if (!o || typeof o.text !== 'string') throw new WorkError(400, `line ${i + 1} is { at, stream, text } with text a string`);
      const stream = o.stream === undefined || o.stream === null || o.stream === '' ? 'note' : o.stream;
      if (typeof stream !== 'string' || !(WORK_LOG_STREAMS as readonly string[]).includes(stream)) throw new WorkError(400, `line ${i + 1} stream is one of ${WORK_LOG_STREAMS.join(', ')}`);
      let at = now;
      if (o.at !== undefined && o.at !== null) {
        const n = typeof o.at === 'string' ? Date.parse(o.at) : Number(o.at);
        if (!Number.isFinite(n) || n <= 0) throw new WorkError(400, `line ${i + 1} at is a time (ms or ISO)`);
        at = Math.min(Math.round(n), now);
      }
      // control characters other than tab go (a terminal colour code is noise here), then the redactor
      let text = o.text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/\s+$/, '');
      if (text.length > WORK_LOG.lineChars) text = `${text.slice(0, WORK_LOG.lineChars - 1)}…`;
      const begin = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text), end = /-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(text);
      if (inKey || (begin && !end)) { inKey = !end; return { at, stream: stream as WorkLogStream, text: '[REDACTED:private-key]' }; }
      return { at, stream: stream as WorkLogStream, text: this.redact(text) };
    });
    const r = this.o.store.appendWorkLog(cur.id, out, { lines: WORK_LOG.keepLines, bytes: WORK_LOG.keepBytes });
    return { item: cur.id, ...r };
  }

  /**
   * A person's message to the reporter of an item, written in the item's chat (SPEC §5.16.2): kept on the item, in its
   * history and its Terminal (`note from <person>`), audited `work.message`. It is a note: it approves, answers and
   * decides nothing in dop. Never a seat (an MCP token, Hyperhands).
   */
  message(by: string, id: number, text: unknown): WorkMessage {
    try { refuseSeat(by, 'send a message to a work item'); } catch (e) { throw new WorkError(403, (e as Error).message); }
    const w = this.get(id, false);
    const t = this.text(text, 'text', 2000, true)!;
    const m = this.o.store.addWorkMessage(w.id, by, t);
    this.o.store.appendWorkLog(w.id, [{ at: m.at, stream: 'note', text: `note from ${by}: ${t}` }], { lines: WORK_LOG.keepLines, bytes: WORK_LOG.keepBytes });
    this.o.store.audit({ actor: by, kind: 'work.message', data: { id: w.id, title: w.title, reporter: w.createdBy, message: m.id, text: t.slice(0, 300) } });
    return m;
  }

  /** The messages people wrote to the reporter, after an id; only the reporter that started the item reads them. */
  messages(by: string, ref: unknown, since?: unknown): { item: number; messages: WorkMessage[]; last: number } {
    const w = this.find(by, ref);
    const n = since === undefined || since === null || since === '' ? 0 : Number(since);
    if (!Number.isInteger(n) || n < 0) throw new WorkError(400, 'since is the id of the last message read (0 for all)');
    const messages = this.o.store.workMessages(w.id, n, 100);
    return { item: w.id, messages, last: messages.at(-1)?.id ?? n };
  }

  /** An item's log for a person: the newest lines, or those after a seq. */
  logOf(id: number, o: { after?: number; limit?: number } = {}): { item: number; lines: WorkLogLine[]; first: number; last: number; total: number; cap: number } {
    const w = this.get(id, false);
    return { item: w.id, ...this.o.store.workLog(w.id, o), cap: WORK_LOG.keepLines };
  }

  /**
   * A person ends an open item from the board, whatever it is at (running, waiting-ci, waiting-owner, blocked): done, or
   * not needed (with an optional comment). It is kept in the item's history under the person's name and audited
   * (`work.closed`, with the status it had); never a seat (an MCP token, Hyperhands). The API lets only a person signed
   * in through (the dashboard or a terminal they signed in); the reporter ends its own item with work_done as before.
   */
  close(by: string, id: number, a: { outcome?: unknown; comment?: unknown }): WorkView {
    try { refuseSeat(by, 'close work'); } catch (e) { throw new WorkError(403, (e as Error).message); }
    const cur = this.get(id, false);
    if (WORK_FINISHED.includes(cur.status)) throw new WorkError(409, `work item ${id} is ${cur.status} already`);
    const outcome = a.outcome === undefined || a.outcome === null || a.outcome === '' ? 'done' : a.outcome;
    if (outcome !== 'done' && outcome !== 'not-needed') throw new WorkError(400, 'outcome is done or not-needed');
    const comment = this.text(a.comment, 'comment', 1000);
    const progress = `${outcome === 'done' ? 'Marked done' : 'Not needed'} by ${by}${comment ? `: ${comment}` : ''}`;
    const next = this.o.store.updateWork(cur.id, { by, status: 'done', progress, ...(cur.decision ? { decision: null } : {}) })!;
    this.o.store.audit({ actor: by, kind: 'work.closed', data: { id: cur.id, title: cur.title, outcome, from: cur.status, ...(cur.decision ? { decision: cur.decision } : {}), ...(comment ? { comment: comment.slice(0, 300) } : {}), reporter: cur.createdBy } });
    return this.view(next);
  }

  /**
   * Undo a person's close (the toast's Undo): the item goes back to the status it had, with its decision, while the
   * close is still its last change. Audited `work.reopened`; never a seat.
   */
  reopen(by: string, id: number): WorkView {
    try { refuseSeat(by, 'reopen work'); } catch (e) { throw new WorkError(403, (e as Error).message); }
    const cur = this.get(id, true);
    const last = [...(cur.history ?? [])].reverse().find((e) => e.status);
    if (cur.status !== 'done' || !last || last.status !== 'done' || !/^(Marked done|Not needed) by /.test(last.progress ?? '')) {
      throw new WorkError(409, `work item ${id} was not closed from the board (or it changed since): only a close by a person is undone`);
    }
    const row = this.o.store.auditOf(['work.closed'], { sinceMs: last.at - 60_000 }).filter((r) => (r.data as { id?: number }).id === id).at(-1);
    const was = (row?.data ?? {}) as { from?: string; decision?: number };
    const earlier = (cur.history ?? []).filter((e) => e.status && e !== last).at(-1)?.status;
    const status: WorkStatus = WORK_STATUS.includes(was.from as WorkStatus) && !WORK_FINISHED.includes(was.from as WorkStatus) ? was.from as WorkStatus
      : earlier && !WORK_FINISHED.includes(earlier) ? earlier : 'running';
    const decision = status === 'waiting-owner' && was.decision && this.o.store.getDecision(was.decision) ? was.decision : undefined;
    const next = this.o.store.updateWork(cur.id, { by, status, progress: `Reopened by ${by}`, ...(decision ? { decision } : {}) })!;
    this.o.store.audit({ actor: by, kind: 'work.reopened', data: { id: cur.id, title: cur.title, status, ...(decision ? { decision } : {}), reporter: cur.createdBy } });
    return this.view(next);
  }

  list(f: { group?: string; product?: string; q?: string; createdBy?: string; since?: number; limit?: number } = {}): WorkItem[] {
    const group = f.group ?? 'all';
    const statuses = WORK_GROUPS[group] ?? (WORK_STATUS.includes(group as WorkStatus) ? [group as WorkStatus] : undefined);
    if (!statuses) throw new WorkError(400, `status is one of ${[...Object.keys(WORK_GROUPS), ...WORK_STATUS].join(', ')}`);
    const q = (f.q ?? '').trim().toLowerCase();
    const all = this.o.store.listWork({ workspace: this.o.workspace, statuses: [...statuses], ...(f.product ? { product: f.product } : {}), ...(f.createdBy ? { createdBy: f.createdBy } : {}), ...(f.since !== undefined ? { since: f.since } : {}), limit: q ? 1000 : f.limit ?? 200 });
    // its number too (the Inbox's search): work-15, #15 or a bare 15 is that item (a plain number, no pattern from the query)
    const num = /^(?:work-|#)?(\d{1,9})$/.exec(q);
    const hit = q ? all.filter((w) => (num && w.id === Number(num[1])) || `${w.title}\n${w.progress ?? ''}\n${w.repo ?? ''}\n${w.product ?? ''}\n${w.kind ?? ''}`.toLowerCase().includes(q)) : all;
    return hit.slice(0, f.limit ?? 200);
  }

  get(id: number, history = true): WorkView {
    const w = Number.isInteger(id) && id > 0 ? this.o.store.getWork(id) : undefined;
    if (!w || w.workspace !== this.o.workspace) throw new WorkError(404, `no work item ${id} in this profile`);
    return this.view(w, history);
  }

  /** The products named on the board (for the filter). */
  products(): string[] {
    return [...new Set(this.o.store.listWork({ workspace: this.o.workspace, limit: 1000 }).map((w) => w.product).filter((x): x is string => !!x))].sort();
  }

  view(w: WorkItem, history = false): WorkView {
    const { workspace: _w, ...rest } = w;
    const d = w.decision ? this.o.store.getDecision(w.decision) : undefined;
    const p = w.parent ? this.o.store.getWork(w.parent) : undefined;
    let owner: Pick<WorkView, 'needsOwner' | 'covered' | 'refs'> = {};
    if (w.status === 'waiting-owner') {
      const refs = this.refs(w);
      const open = WorkBoard.open(refs);
      owner = { refs, needsOwner: open ? 'actionable' : 'stale', ...(open ? { covered: WorkBoard.checked(refs) } : {}) };
    }
    return {
      ...rest, duration: Math.max(0, (w.finished ?? this.now()) - w.created), ...owner,
      ...(d && d.workspace === this.o.workspace ? { waitsFor: { id: d.id, title: d.title, status: d.status } } : {}),
      ...(p && p.workspace === this.o.workspace ? { parentTitle: p.title } : {}),
      ...(history ? { history: this.o.store.workHistory(w.id) } : {}),
      ...((l) => (l ? { lastLog: l } : {}))(this.o.store.workLogTail(w.id)),
    };
  }
}
