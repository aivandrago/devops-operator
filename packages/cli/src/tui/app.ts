/**
 * dop tui: the terminal app of a remote dop (docs/tui.md). Eight screens on keys 1–8, as `skt-agent top` has them:
 * Inbox, Our development, Tasks, Sources, Fleet, Proposals, Audit, Knowledge (quick answers). Enter opens a row, Esc
 * goes back, / searches, ? helps, q quits. No mouse.
 *
 * - Live: one event stream (/api/events) tells which screens changed; the screen in view loads again (once a second at
 *   most), the others when they are opened. The audit tail comes from the stream itself.
 * - Everything is done as the signed-in person, through the same API calls the dashboard makes, so the server's rules
 *   are the rules: what the dashboard refuses, the terminal is refused. A self-approval (solo owner) asks for the typed
 *   name and a fresh one-time code.
 * - Remote text is shown as text: control characters are dropped before they reach the terminal.
 */
import { KeyReader, type Key } from './keys.js';
import { Screen, asciify, clean, colorDepth, fit, glyphsOf, meter, paint, segments, spark, themeOf, width, wrap, type Glyphs, type Out, type Paint, type Role } from './term.js';
import { HttpErr, SignInNeeded, type Remote } from './remote.js';
import { openInBrowser } from './login.js';

export type ScreenId = 'inbox' | 'dev' | 'tasks' | 'sources' | 'fleet' | 'proposals' | 'audit' | 'knowledge';
export const SCREENS: [ScreenId, string][] = [['inbox', 'Inbox'], ['dev', 'Our development'], ['tasks', 'Tasks'], ['sources', 'Sources'], ['fleet', 'Fleet'], ['proposals', 'Proposals'], ['audit', 'Audit'], ['knowledge', 'Knowledge']];

/**
 * What needs you, as the dashboard counts it (its NEED_KINDS, SPEC §11.0): the count on "N need you →" and on the tab.
 * The knowledge quick questions count as one, however many there are (they are one line in the Inbox).
 */
export const NEED_KINDS: [string, (ib: any) => number][] = [
  ['decisions', (ib) => (ib.decisions ?? []).length],
  ['knowledge', (ib) => (ib.knowledgeQuick ? 1 : 0)],
  ['approvals', (ib) => (ib.approvals ?? []).length],
  ['ssh', (ib) => (ib.sshCommands ?? []).length],
  ['issues', (ib) => (ib.issues ?? []).length],
  ['sql', (ib) => (ib.sql ?? []).length],
  ['profiles', (ib) => Number(ib.profiles ?? 0) || 0],
  ['config', (ib) => (ib.config ?? []).length],
  ['blocked', (ib) => (ib.blocked ?? []).length],
  ['outbox', (ib) => (ib.outbox ?? []).length + (ib.asks ?? []).length],
  // work waiting for you on something the Inbox does not list on its own (an issue); never a stale one
  ['workyou', (ib) => (ib.work?.active ?? []).filter((w: any) => w.status === 'waiting-owner' && w.needsOwner === 'actionable' && !w.covered).length],
];
export const needOf = (ib: any): number => NEED_KINDS.reduce((n, [, f]) => n + f(ib ?? {}), 0);

/** A quick question as GET /api/knowledge/quick gives it (core knowledge-quick.ts). */
export interface QuickQ {
  id: string; kind: string; refs: string[]; question: string; detail: string[];
  answers: { id: string; label: string; action: string; recommended?: boolean }[];
  why: string; sources: { label: string; link?: string }[]; confidence: number | null; by: string; stamp: string; parts?: QuickQ[];
}
/** An answer is sent this long after the key (Undo takes it back in that time), as the dashboard does. */
export const QUICK_HOLD_MS = 10_000;
const QUICK_KIND: Record<string, string> = { item: 'One item', duplicate: 'Possible duplicate', conflict: 'Conflict', batch: 'Several at once' };
const QUICK_DONE: Record<string, string> = { accept: 'Accepted', reject: 'Dropped', merge: 'Merged', keep: 'Kept one', distinct: 'Kept both', snooze: 'Skipped for 7 days' };
/** The answers in key order: the real ones (the recommended first, as the server orders them), then skip and edit. */
export const quickOrder = (q: QuickQ) => [...q.answers.filter((a) => a.action !== 'snooze' && a.action !== 'edit'), ...q.answers.filter((a) => a.action === 'snooze' || a.action === 'edit')];
export const quickLeft = (n: number, each = 8): string => { const s = n * (each || 8); return !n ? '' : s < 60 ? 'under a minute left' : `about ${Math.round(s / 60)} min left`; };
const many = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

interface Row {
  id: string;
  /** Shown (may carry colour). */
  text: string;
  /** What `/` searches. */
  plain: string;
  header?: boolean;
  open?: () => Promise<Detail> | Detail;
  /** Enter folds or unfolds it in place (a feed on Sources) instead of opening a page. */
  toggle?: () => void;
  /** Unfolded now (a feed). */
  unfolded?: boolean;
  /** Keys that act on the row while it is selected (a feed's `o`). */
  acts?: Action[];
  /** Drawn at each frame for the screen's width (the Inbox header); `text` is the fallback. */
  draw?: (cols: number) => string | string[];
  /** Enter goes to that screen (the Inbox line of the knowledge quick questions). */
  go?: ScreenId;
}

interface Action { key: string; label: string; run: () => Promise<void> | void }

interface Detail {
  title: string;
  lines: (cols: number) => string[];
  actions: Action[];
  /** Keep the view at the end as lines come (a log). */
  follow?: boolean;
  close?: () => void;
  /** Load it again (after an action, or when its screen changed). */
  reload?: () => Promise<Detail>;
}

interface Field { label: string; value: string; mask?: boolean; hint?: string; /** Enter does nothing while it is empty (a reject, the kill switch). */ need?: boolean }
interface Modal {
  title: string;
  text: string[];
  fields: Field[];
  /** Pick one of these (Up/Down, or its number), then the fields. */
  choices?: { label: string; note?: string }[];
  choice?: number;
  focus: number;
  error?: string;
  busy?: boolean;
  ok: string;
  /** The colour of the box (the kill switch: lingonberry). */
  tone?: Role;
  submit: (values: string[], choice: number | undefined) => Promise<string | void>;
}

interface ScreenState { rows: Row[]; sel: number; top: number; loaded: boolean; loading: boolean; error?: string; stale: boolean; at: number }

export interface AppOptions {
  remote: Remote;
  input: NodeJS.ReadableStream & { setRawMode?: (on: boolean) => unknown; isTTY?: boolean };
  output: Out & { on?: (ev: 'resize', f: () => void) => unknown; off?: (ev: 'resize', f: () => void) => unknown };
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Screen to start on. */
  start?: ScreenId;
  /** Live events (tests switch them off to keep frames still). */
  live?: boolean;
  /** How long a quick answer waits before it is sent (Undo in that time); tests make it short. */
  quickHoldMs?: number;
  /** Open an address in the browser (`e` on a quick question); by default only when not over SSH. */
  openUrl?: (url: string) => void;
  /** The context signed in to (dop contexts), shown in the help. */
  context?: { name: string; url: string };
}

const URGENT: Record<string, Role> = { critical: 'bad', high: 'you', medium: 'warn', low: 'mute' };
const STATE: Record<string, Role> = { New: 'mute', Triaged: 'mute', Clarifying: 'you', Planned: 'run', AwaitingApproval: 'you', Executing: 'run', Verifying: 'run', Blocked: 'bad', Done: 'ok', Failed: 'bad', Cancelled: 'mute', NeedsPlaybook: 'you', Waiting: 'you' };
const ACTIVE = ['New', 'Triaged', 'Clarifying', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying', 'Blocked', 'NeedsPlaybook', 'Waiting'];
/** Lists the terminal reads a page of (servers, open findings): enough to scroll, not megabytes at thousands. */
const TUI_PAGE = 500;

/** A feed's state, as the dashboard's Sources page has it (SPEC §11.0). */
export type FeedState = 'failing' | 'silent' | 'flowing' | 'paused' | 'never';
export const FEED_ORDER: FeedState[] = ['failing', 'silent', 'flowing', 'paused', 'never'];
const FEED_WORDS: Record<FeedState, string> = { failing: 'failing', silent: 'silent', flowing: 'flowing', paused: 'paused', never: 'never on' };
const FEED_ROLE: Record<FeedState, Role> = { failing: 'bad', silent: 'warn', flowing: 'ok', paused: 'mute', never: 'mute' };

/** The poller that reads an intake (also a Slack intake) or a source, from GET /api/pollers. */
export const feedPoller = (pl: any, kind: string, name: string): any => (pl?.components ?? []).find((x: any) => (kind === 'Source' ? x.id === `source:${name}` : /^(intake|slack):/.test(x.id) && x.id.endsWith(`:${name}`))) ?? null;

/**
 * A feed's state from its switch (`o`, /api/settings/operators) and its poller (`c`): failing (the last look failed),
 * silent (on, but nothing heard: no look yet, a warning, a last good look older than three intervals), flowing, paused
 * (off after it ran), never on.
 */
export function feedState(o: any, c: any, now: number): FeedState {
  if (!o) return 'failing';
  if (!o.enabled) return c?.last ? 'paused' : 'never';
  if (c?.last && !c.last.ok) return 'failing';
  if (!c || !c.on || !c.last || c.warn) return 'silent';
  if (c.everyMs && now - c.last.at > Math.max(3 * c.everyMs, 15 * 60e3)) return 'silent';
  return 'flowing';
}

/** The tier and the environment as one chip: "W1 · staging"; production in lingonberry. */
/** The kill switch's reason from the server's `killed` ({ key, reason }, or a string from an older dop), null when off. */
export const killedReason = (k: unknown): string | null => (!k ? null : typeof k === 'object' ? String((k as { reason?: unknown }).reason ?? 'on') : String(k));

export function tierChip(tier: unknown, env: unknown): { text: string; role: Role } {
  const t = [clean(tier ?? ''), clean(env ?? '')].filter(Boolean).join(' · ');
  return { text: t, role: /^prod/i.test(String(env ?? '')) ? 'bad' : 'pri' };
}

/** Which screens an audit row changes. */
export function touched(kind: string): ScreenId[] {
  const k = kind.split('.')[0]!;
  const s: ScreenId[] = ['audit'];
  if (k === 'decision') s.push('inbox');
  if (['task', 'step', 'approval', 'ticket', 'plan', 'outbox', 'ask', 'kill', 'evidence', 'watch'].includes(k)) s.push('inbox', 'tasks');
  if (k === 'config' || k === 'profile') s.push('proposals', 'sources', 'inbox');
  if (k === 'work') s.push('dev');
  if (k === 'prod') s.push('inbox');
  if (['finding', 'source', 'poller', 'skt', 'alert', 'machine', 'operator'].includes(k)) s.push('fleet', 'sources');
  if (k === 'knowledge') s.push('knowledge', 'inbox');
  return s;
}

export const ago = (ms: number, now = Date.now()): string => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};
const hhmmss = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const enc = encodeURIComponent;

/** A duration as the dashboard says it: "<1 min", "~12 min", "~1.5 h". */
const durText = (ms: number): string => { const m = ms / 60_000; if (m < 1) return '<1 min'; if (m < 90) return `~${Math.round(m)} min`; const h = m / 60; return `~${h < 10 ? Math.round(h * 2) / 2 : Math.round(h)} h`; };
/** The estimate of a task in one short line, as the Jobs list shows it (SPEC §5.10.18). */
export function etaLine(e: any): string {
  if (!e) return '';
  if (e.actual) return `took ${durText(e.actual.machine)}${e.recorded ? ` (est. ${durText(e.recorded.p50).replace('~', '')})` : ''}`;
  if (e.waiting !== null && e.waiting !== undefined && e.remaining) return `waiting ${durText(e.waiting).replace('~', '')}; then ${durText(e.remaining.p50)}`;
  if (e.runningLong) return `running long (est. ${durText(e.p50).replace('~', '')})`;
  if (e.remaining && e.machineSpent > 0) return `${durText(e.remaining.p50)} left`;
  return `≈ ${durText(e.p50).replace('~', '')}`;
}

export class App {
  private readonly scr: Screen;
  private readonly p: Paint;
  private readonly keys = new KeyReader();
  private readonly st = new Map<ScreenId, ScreenState>();
  private cur: ScreenId;
  private detail: (Detail & { top: number }) | null = null;
  private modal: Modal | null = null;
  private filter = '';
  private searching = false;
  private help = false;
  /** The first line of the help in view: it scrolls when it is taller than the screen. */
  private helpTop = 0;
  private status: { text: string; tone: Role; at: number } | null = null;
  private live = false;
  private liveWhy = 'connecting';
  private me: any = null;
  private need = 0;
  /** The production bell (SPEC §11.6): red PROD n / amber STG n in the title bar; read with the Inbox. */
  private prod: { status: string; count: number; staging: number } | null = null;
  private fleetTab: 'clusters' | 'servers' | 'findings' = 'clusters';
  /** Unicode blocks or ASCII (term.ts glyphsOf; the person's tui.ascii when DOP_ASCII is not set). */
  private g: Glyphs;
  /** The kill switch: its reason while it is on (from the Inbox, which loads in the background on every screen). */
  private killed: string | null = null;
  /** `i`: the exact numbers next to the bars. */
  private numbers = false;
  /** The Inbox header's figures: spend, jobs, the feeds by state. */
  private glance: { spend?: { day: number; budget?: number }; jobs: number; wip: number; feeds?: Record<FeedState, number> & { all: number } } = { jobs: 0, wip: 0 };
  private feedsAt = 0;
  /** Sources: the last data, and which feeds are unfolded (kept across redraws). */
  private src: { ops: any[]; pl: any } | null = null;
  private readonly feedOpen = new Map<string, boolean>();
  private audit: any[] = [];
  /** The knowledge quick questions waiting (the Inbox line, the tab). */
  private kq = 0;
  /**
   * Knowledge → quick answers: the questions in the order asked, how many were answered here, the answer that waits
   * its 10 s (Undo), the last view of the server, whether the wording run was started, the send in flight.
   */
  private quick: { queue: QuickQ[]; done: number; total: number; answered: string[]; pending: { q: QuickQ; a: QuickQ['answers'][number]; until: number; timer: ReturnType<typeof setTimeout> } | null;
    qv: any; prepared: boolean; sending: Promise<void> | null; touched: boolean; edit?: string; accept?: any; lastBatch?: string } | null = null;
  private quickTick?: ReturnType<typeof setInterval>;
  private quickPollT?: ReturnType<typeof setTimeout>;
  private readonly ac = new AbortController();
  /** The event stream of the profile in view: a new one after a switch (P). */
  private evAc = new AbortController();
  private readonly remote: Remote;
  private timer?: ReturnType<typeof setTimeout>;
  private reloadT?: ReturnType<typeof setTimeout>;
  private escT?: ReturnType<typeof setTimeout>;
  private done!: (code: number) => void;
  private readonly now: () => number;
  /** For tests: a promise of the frame after the next change. */
  frames = 0;

  constructor(private readonly o: AppOptions) {
    this.scr = new Screen(o.output);
    const depth = colorDepth(o.env ?? process.env);
    this.p = paint(depth, themeOf(o.env ?? process.env));
    this.g = glyphsOf(o.env ?? process.env, depth);
    this.scr.ascii = this.g.text === 'ascii';
    this.cur = o.start ?? 'inbox';
    this.remote = o.remote;
    this.now = o.now ?? Date.now;
    for (const [id] of SCREENS) this.st.set(id, { rows: [], sel: 0, top: 0, loaded: false, loading: false, stale: true, at: 0 });
  }

  // ------------------------------------------------------------------ life
  async run(): Promise<number> {
    const { input, output } = this.o;
    const onData = (d: Buffer | string) => this.onKeys(this.keys.feed(d));
    const onResize = () => { this.scr.redraw(); this.render(); };
    input.setRawMode?.(true);
    input.on('data', onData);
    input.resume?.();
    output.on?.('resize', onResize);
    this.scr.enter();
    const finished = new Promise<number>((r) => { this.done = r; });
    this.render();
    try {
      this.me = await this.remote.call('GET', '/api/me');
    } catch (e) { this.fail(e); }
    await this.prefs();
    void this.load(this.cur);
    if (this.cur !== 'inbox') void this.load('inbox', true);
    if (this.o.live !== false) void this.events();
    // a safety net: the screen in view loads again every minute even if an event was missed
    // (and the Inbox, whose data also says whether the kill switch is on: the banner of every screen)
    const tick = setInterval(() => { if (!this.detail && !this.modal) void this.load(this.cur, true); if (this.cur !== 'inbox') void this.load('inbox', true); }, 60_000);
    const code = await finished;
    clearInterval(tick);
    // a quick answer that waits for its 10 s is sent now, as leaving the dashboard's page does
    await this.quickFlush().catch(() => undefined);
    clearInterval(this.quickTick);
    clearTimeout(this.quickPollT);
    this.ac.abort();
    this.evAc.abort();
    input.off?.('data', onData);
    output.off?.('resize', onResize);
    input.setRawMode?.(false);
    input.pause?.();
    this.scr.leave();
    return code;
  }

  quit(code = 0): void { this.done?.(code); }

  /** The person's preferences kept on the server (tui.numbers, tui.start, tui.ascii); none or an older server: defaults. */
  private async prefs(): Promise<void> {
    let g: Record<string, unknown> = {};
    try { g = (await this.remote.call<{ global?: Record<string, unknown> }>('GET', '/api/me/prefs'))?.global ?? {}; } catch { return; }
    if (typeof g['tui.numbers'] === 'boolean') this.numbers = g['tui.numbers'];
    const start = SCREENS.find(([id]) => id === g['tui.start']);
    if (start && !this.o.start) this.cur = start[0];
    if (g['tui.ascii'] === true && (this.o.env ?? process.env).DOP_ASCII === undefined) { this.g = { text: 'ascii', bars: 'ascii' }; this.scr.ascii = true; }
    this.render();
  }

  private fail(e: unknown): void {
    if (e instanceof SignInNeeded) { this.say(`${e.message} — run: dop login ${this.remote.url}`, 'bad'); return; }
    this.say((e as Error).message, 'bad');
  }

  private say(text: string, tone: Role = 'ink'): void { this.status = { text: clean(text), tone, at: this.now() }; this.render(); }

  private async events(): Promise<void> {
    const ac = this.evAc;
    try {
      await this.remote.stream('/api/events', (ev, data) => {
        if (ev !== 'audit') return;
        let row: any;
        try { row = JSON.parse(data); } catch { return; }
        const a = this.st.get('audit')!;
        if (a.loaded && !this.audit.some((x) => x.seq === row.seq)) { this.audit.push(row); if (this.audit.length > 1000) this.audit.splice(0, this.audit.length - 1000); this.fillAudit(); }
        for (const s of touched(String(row.kind))) if (s !== 'audit') this.st.get(s)!.stale = true;
        if (this.st.get(this.cur)!.stale && this.cur !== 'audit') this.soon();
        if (touched(String(row.kind)).includes('inbox') && this.cur !== 'inbox') this.soonInbox();
      }, AbortSignal.any([this.ac.signal, ac.signal]), (live, why) => { if (ac === this.evAc) { this.live = live; this.liveWhy = why ?? ''; this.render(); } });
    } catch (e) { if (ac === this.evAc) { this.live = false; this.fail(e); } }
  }

  private inboxT?: ReturnType<typeof setTimeout>;
  private soonInbox(): void {
    clearTimeout(this.inboxT);
    this.inboxT = setTimeout(() => void this.load('inbox', true), 1500);
  }

  /** The screen in view loads again soon: many events in a burst make one load. */
  private soon(): void {
    clearTimeout(this.reloadT);
    this.reloadT = setTimeout(async () => {
      if (this.modal) return this.soon();
      if (this.detail?.reload) { try { const d = await this.detail.reload(); this.setDetail(d, true); } catch { /* keep what is shown */ } }
      void this.load(this.cur, true);
    }, 1000);
  }

  // ------------------------------------------------------------------ data
  private async load(id: ScreenId, quiet = false): Promise<void> {
    const s = this.st.get(id)!;
    if (s.loading) return;
    s.loading = true;
    if (!quiet) this.render();
    try {
      const rows = await this.rowsOf(id);
      const keep = s.rows[s.sel]?.id;
      s.rows = rows;
      s.error = undefined;
      s.loaded = true;
      s.stale = false;
      s.at = this.now();
      // the same row stays selected when rows come and go
      const i = keep ? rows.findIndex((r) => r.id === keep) : -1;
      s.sel = i >= 0 ? i : Math.min(s.sel, Math.max(0, rows.length - 1));
      if (rows[s.sel]?.header) s.sel = this.step(rows, s.sel, 1);
      if (id === 'audit') s.sel = this.visible(id).length - 1;
    } catch (e) {
      s.error = e instanceof SignInNeeded ? `${e.message} — run: dop login ${this.remote.url}` : (e as Error).message;
    } finally { s.loading = false; }
    this.render();
  }

  private async rowsOf(id: ScreenId): Promise<Row[]> {
    switch (id) {
      case 'inbox': return this.inboxRows();
      case 'dev': return this.devRows();
      case 'tasks': return this.taskRows();
      case 'sources': return this.sourceRows();
      case 'fleet': return this.fleetRows();
      case 'proposals': return this.proposalRows();
      case 'audit': {
        this.audit = await this.remote.call<any[]>('GET', '/api/audit?last=300');
        return this.auditRows();
      }
      case 'knowledge': return this.knowledgeRows();
    }
  }

  private head(text: string, n?: number): Row {
    return { id: `h:${text}`, text: this.p.bold(this.p.fg('pri', n === undefined ? text : `${text} (${n})`)), plain: text, header: true };
  }

  /**
   * The Inbox (SPEC §11.0, owner 2026-12-19: less on screen). On top one line: "N need you →" or "All clear", and thin
   * bars, Spend (today against the daily budget), Sources (the feeds by state in one bar) and Jobs (only while jobs
   * run); `i` shows their exact numbers. Below: what waits for you, the most urgent first. The count of what needs you
   * is said here and on the tab only.
   */
  private async inboxRows(): Promise<Row[]> {
    const r = this.remote;
    const [ib, fl, pr] = await Promise.all([r.call<any>('GET', '/api/inbox'), r.call<any>('GET', '/api/fleet').catch((e) => { if (e instanceof SignInNeeded) throw e; return null; }), r.call<any>('GET', '/api/prod').catch(() => null), this.feedCounts()]);
    // an older server has no /api/prod: no badge
    this.prod = pr && typeof pr.status === 'string' ? { status: pr.status, count: Number(pr.count) || 0, staging: Number(pr.staging) || 0 } : null;
    const p = this.p;
    const rows: Row[] = [];
    // the most urgent first, then the oldest (it has waited longest)
    const rank = (u: unknown) => { const i = ['critical', 'high', 'medium', 'low'].indexOf(String(u ?? 'medium')); return i < 0 ? 2 : i; };
    const decisions: any[] = [...(ib.decisions ?? [])].sort((a, b) => rank(a.urgency) - rank(b.urgency) || Number(a.created ?? 0) - Number(b.created ?? 0));
    const approvals: any[] = ib.approvals ?? [];
    const blocked: any[] = ib.blocked ?? [];
    const config: any[] = ib.config ?? [];
    // the same count as the dashboard's (NEED_KINDS): the quick questions are one
    this.need = needOf(ib);
    this.kq = Number(ib.knowledgeQuick ?? 0) || 0;
    this.killed = killedReason(ib.killed);
    if (fl) this.glance = { ...this.glance, spend: fl.spend, jobs: (fl.workers ?? []).length, wip: Number(fl.wip ?? 0) };
    rows.push({ id: 'head', text: '', plain: '', header: true, draw: (cols) => this.headLines(cols) });
    if (decisions.length) rows.push(this.head('Needs your decision'));
    for (const d of decisions) {
      const u = String(d.urgency ?? 'medium');
      rows.push({ id: `d:${d.id}`, plain: `#${d.id} ${d.title} ${d.createdBy} ${u}`,
        text: `${p.fg(URGENT[u] ?? 'mute', `● ${u.padEnd(8)}`)} ${p.fg('mute', `#${d.id}`)} ${p.bold(clean(d.title))}  ${p.fg('mute', `· ${clean(d.createdBy)} · ${ago(d.created, this.now())}${d.due ? ` · due ${new Date(d.due).toISOString().slice(0, 10)}` : ''}`)}`,
        open: () => this.decisionDetail(d.id) });
    }
    if (ib.decisionsOthers) rows.push({ id: 'd:others', text: p.fg('mute', `  ${ib.decisionsOthers} more wait for other people`), plain: '' });
    // knowledge: one line for all the quick questions, never each item (SPEC §5.6.8); Enter opens screen 8
    if (this.kq) rows.push({ id: 'k:quick', go: 'knowledge', plain: `knowledge ${this.kq} quick questions`,
      text: `${p.fg('you', '◆')} ${p.bold(`Knowledge: ${many(this.kq, 'quick question')} →`)}  ${p.fg('mute', '· screen 8')}` });
    if (approvals.length) rows.push(this.head('Approvals'));
    for (const a of approvals) {
      const chip = tierChip(a.tier, a.env);
      rows.push({ id: `a:${a.task}:${a.step}`, plain: `${a.task} ${a.step} ${a.title} ${a.requester ?? ''} ${chip.text}`,
        text: `${p.fg('you', '◆')} ${p.bold(clean(a.task))} ${p.fg('mute', '/')} ${clean(a.step ?? '?')}  ${chip.text ? `${p.bold(p.fg(chip.role, chip.text))}  ` : ''}${clean(a.title)}  ${p.fg('mute', `· ${clean(a.requester ?? '')}${a.fourEyes ? ' · four eyes' : ''}${a.since ? ` · ${ago(a.since, this.now())}` : ''}`)}`,
        open: () => this.approvalDetail(a) });
    }
    if (blocked.length) {
      rows.push(this.head('Blocked'));
      for (const b of blocked) rows.push({ id: `b:${b.task}`, plain: `${b.task} ${b.title} ${b.reason ?? b.cause ?? ''}`,
        text: `${p.fg('bad', '■')} ${p.bold(clean(b.task))}  ${clean(b.title)}  ${p.fg('mute', `· ${clean(b.cause ?? b.reason ?? 'blocked')}`)}`, open: () => this.taskDetail(b.task) });
    }
    if (config.length) {
      rows.push(this.head('Settings proposals'));
      for (const c of config) rows.push({ id: `c:${c.id ?? c.name}`, plain: `${c.kind} ${c.name} ${c.by ?? ''}`,
        text: `${p.fg('violet', '◇')} ${clean(c.kind ?? '')}/${p.bold(clean(c.name ?? ''))}  ${p.fg('mute', `· ${clean(c.by ?? '')} · on screen 6`)}`, open: () => this.proposalDetail(Number(c.id)) });
    }
    const web = [['asks', 'Slack questions'], ['outbox', 'messages to send'], ['sshCommands', 'server commands'], ['issues', 'issues to create'], ['sql', 'SQL changes']]
      .map(([k, l]) => [Array.isArray(ib[k!]) ? ib[k!].length : 0, l] as const).filter(([n]) => n > 0);
    if (ib.profiles) web.push([ib.profiles, 'profile requests'] as never);
    if (web.length) {
      rows.push(this.head('Also waiting (open the dashboard)'));
      for (const [n, l] of web) rows.push({ id: `w:${l}`, text: `  ${p.fg('you', String(n))} ${l}  ${p.fg('mute', `${this.remote.base}/#inbox`)}`, plain: String(l) });
    }
    const decided: any[] = ib.decided ?? [];
    if (decided.length) {
      rows.push(this.head('Decided in the last day'));
      for (const d of decided) rows.push({ id: `dd:${d.id}`, plain: `#${d.id} ${d.title} ${d.answeredBy ?? ''}`,
        text: `${p.fg(d.status === 'answered' ? 'ok' : 'mute', d.status === 'answered' ? '✓' : '–')} ${p.fg('mute', `#${d.id}`)} ${clean(d.title)}  ${p.fg('mute', `· ${d.status === 'answered' ? `${clean(d.chosen ?? d.answer?.text ?? '')} by ${clean(d.answeredBy ?? '')}` : d.status}`)}`,
        open: () => this.decisionDetail(d.id) });
    }
    return rows;
  }

  /** The feeds by state for the Inbox header (asked again at most every 30 s, as the dashboard does). */
  private async feedCounts(fresh = false): Promise<void> {
    if (!fresh && this.glance.feeds && this.now() - this.feedsAt < 30_000) return;
    try {
      const [ops, pl] = await Promise.all([this.remote.call<any>('GET', '/api/settings/operators'), this.remote.call<any>('GET', '/api/pollers?range=24h').catch(() => null)]);
      this.countFeeds(ops.operators ?? [], pl);
    } catch (e) { if (e instanceof SignInNeeded) throw e; }
  }

  private countFeeds(ops: any[], pl: any): void {
    const v = { failing: 0, silent: 0, flowing: 0, paused: 0, never: 0, all: ops.length };
    for (const o of ops) v[feedState(o, feedPoller(pl, o.kind, o.name), this.now())]++;
    this.glance.feeds = v;
    this.feedsAt = this.now();
  }

  /** A short label and a thin bar; with `i` the exact numbers after it. */
  private hbar(label: string, labelRole: Role, track: string, nums: string): string {
    const p = this.p;
    return `${p.fg(labelRole, label)} ${track}${this.numbers && nums ? ` ${p.fg('mute', nums)}` : ''}`;
  }

  private meterBar(label: string, part: number, tone: Role, nums: string): string {
    const m = meter(part, 12, this.g.bars);
    return this.hbar(label, 'mute', `${this.p.fg(tone, m.fill)}${this.p.fg('mute', m.rest)}`, nums);
  }

  /** The feeds in one bar: pine flowing, fog silent or off, lingonberry failing (the Sources screen splits fog further). */
  private feedBar(v: Record<FeedState, number>, cols: number, split: boolean): string {
    const a = this.g.bars === 'ascii';
    const parts: { n: number; ch: string; role: Role }[] = split
      ? [{ n: v.flowing, ch: a ? '#' : '█', role: 'ok' }, { n: v.silent, ch: a ? '~' : '▒', role: 'warn' }, { n: v.paused, ch: a ? '-' : '░', role: 'mute' }, { n: v.never, ch: a ? '.' : '░', role: 'mute' }, { n: v.failing, ch: a ? '!' : '▓', role: 'bad' }]
      : [{ n: v.flowing, ch: a ? '#' : '█', role: 'ok' }, { n: v.silent + v.paused + v.never, ch: a ? '-' : '░', role: 'mute' }, { n: v.failing, ch: a ? '!' : '▓', role: 'bad' }];
    const segs = segments(parts, cols);
    const track = parts.map((x, i) => (segs[i] ? this.p.fg(x.role, segs[i]!) : '')).join('');
    return a ? `[${track}]` : track;
  }

  private feedText(v: Record<FeedState, number>): string {
    const off = v.paused + v.never;
    return `${v.flowing} flowing, ${v.silent} silent, ${v.failing} failing${off ? `, ${off} off` : ''}`;
  }

  /**
   * The Inbox header for this width: "N need you →" (or "All clear") and the bars, on one line when they fit; with `i`
   * a line of the exact numbers under it; then a blank line.
   */
  private headLines(cols: number): string[] {
    const p = this.p;
    const n = this.need;
    const need = n ? p.bold(p.fg('you', `${n} need${n === 1 ? 's' : ''} you →`)) : p.fg('ok', '✓ All clear');
    const bars: string[] = [];
    const nums: string[] = [];
    const sp = this.glance.spend;
    if (sp?.budget) {
      const part = sp.day / sp.budget;
      bars.push(this.meterBar('Spend', part, part >= 1 ? 'bad' : part > 0.7 ? 'warn' : 'pri', ''));
      nums.push(`Spend $${Number(sp.day).toFixed(2)} of $${sp.budget} today`);
    }
    const v = this.glance.feeds;
    if (v && v.all) {
      bars.push(this.hbar(v.failing ? `${v.failing} failing` : 'Sources', v.failing ? 'bad' : 'mute', this.feedBar(v, 14, false), ''));
      nums.push(`Sources ${this.feedText(v)}`);
    } else if (v) bars.push(p.fg('mute', 'Sources: none yet (screen 4)'));
    if (this.glance.jobs) {
      const max = Math.max(this.glance.jobs, this.glance.wip || 3);
      bars.push(this.meterBar('Jobs', this.glance.jobs / max, 'run', ''));
      nums.push(`Jobs ${this.glance.jobs} running of ${max} at a time`);
    }
    const strip = bars.join('   ');
    const out: string[] = [];
    if (!strip) out.push(need);
    else if (width(need) + 6 + width(strip) <= cols - 2) out.push(`${need}${' '.repeat(Math.max(4, cols - 2 - width(need) - width(strip)))}${strip}`);
    else out.push(need, strip);
    if (this.numbers && nums.length) out.push(...wrap(nums.join(' · '), cols - 2).map((l) => p.fg('mute', l)));
    out.push('');
    return out;
  }

  private async devRows(): Promise<Row[]> {
    let v: any;
    try { v = await this.remote.call<any>('GET', '/api/work?status=all'); } catch (e) {
      if (e instanceof HttpErr && e.status === 404) return [{ id: 'none', text: this.p.fg('mute', 'This dop has no "Our development" board yet (it came after this version of dop).'), plain: '' }];
      throw e;
    }
    const items: any[] = Array.isArray(v) ? v : v.items ?? v.work ?? [];
    const p = this.p;
    const tone = (s: string): Role => (s === 'done' ? 'ok' : s === 'failed' || s === 'blocked' ? 'bad' : s === 'waiting-owner' ? 'you' : s === 'running' ? 'run' : 'mute');
    const order = ['waiting-owner', 'blocked', 'running', 'waiting-ci', 'failed', 'done'];
    items.sort((a, b) => (order.indexOf(a.status) - order.indexOf(b.status)) || (Number(b.updated ?? 0) - Number(a.updated ?? 0)));
    const rows: Row[] = [];
    let last = '';
    for (const w of items) {
      const s = String(w.status ?? '');
      if (s !== last) { rows.push(this.head(s.replace(/-/g, ' ') || 'other', items.filter((x) => x.status === s).length)); last = s; }
      rows.push({ id: `w:${w.id ?? w.key}`, plain: `${w.key ?? ''} ${w.title ?? ''} ${w.product ?? ''} ${w.progress ?? ''}`,
        text: `${p.fg(w.needsOwner === 'stale' ? 'mute' : tone(s), '●')} ${p.bold(clean(w.title ?? w.key))}${w.needsOwner === 'stale' ? p.fg('mute', ' (nothing left to decide)') : ''}${w.product ? p.fg('teal', ` [${clean(w.product)}]`) : ''}  ${p.fg('mute', clean(w.progress ?? ''))}${w.updated ? p.fg('mute', ` · ${ago(Number(w.updated), this.now())}`) : ''}`,
        open: () => this.workDetail(Number(w.id)) });
    }
    return rows.length ? rows : [{ id: 'none', text: p.fg('mute', 'Nothing on the board.'), plain: '' }];
  }

  private async taskRows(): Promise<Row[]> {
    const list = await this.remote.call<any[]>('GET', '/api/tasks?view=list');
    const p = this.p;
    const act = list.filter((t) => ACTIVE.includes(t.state)).sort((a, b) => b.updated - a.updated);
    const ended = list.filter((t) => !ACTIVE.includes(t.state)).sort((a, b) => b.updated - a.updated).slice(0, 100);
    const row = (t: any): Row => ({ id: `t:${t.key}`, plain: `${t.key} ${t.state} ${t.title} ${t.requester ?? ''}`,
      text: `${p.fg(STATE[t.state] ?? 'mute', clean(t.state).padEnd(16))} ${p.bold(clean(t.key))}  ${clean(t.title)}  ${p.fg('mute', `· ${t.requester ? `${clean(t.requester)} · ` : ''}${ago(t.updated, this.now())}${t.spent ? ` · $${Number(t.spent).toFixed(2)}` : ''}`)}${etaLine(t.eta) ? p.fg(t.eta?.runningLong ? 'warn' : 'mute', ` · ${etaLine(t.eta)}`) : ''}`,
      open: () => this.taskDetail(t.key) });
    return [this.head('Active', act.length), ...act.map(row), this.head('Ended (newest 100)', ended.length), ...ended.map(row)];
  }

  /**
   * Sources (SPEC §11.0): one segmented bar of the feeds by state on top, then each feed folded to one row (its name,
   * its state, 24 hours of volume as a sparkline, one line). Enter unfolds it: what it is, the last look, who switched
   * it, what waits for it; `o` turns it on or off with a reason.
   */
  private async sourceRows(): Promise<Row[]> {
    const [ops, pl] = await Promise.all([this.remote.call<any>('GET', '/api/settings/operators'), this.remote.call<any>('GET', '/api/pollers?range=24h').catch((e) => { if (e instanceof SignInNeeded) throw e; return null; })]);
    this.src = { ops: ops.operators ?? [], pl };
    this.countFeeds(this.src.ops, pl);
    return this.feedRows();
  }

  private feedRows(): Row[] {
    const p = this.p;
    const { ops, pl } = this.src!;
    const now = this.now();
    const feeds = ops.map((o: any) => { const c = feedPoller(pl, o.kind, o.name); return { o, c, st: feedState(o, c, now) }; })
      .sort((a: any, b: any) => FEED_ORDER.indexOf(a.st) - FEED_ORDER.indexOf(b.st) || String(a.o.name).localeCompare(String(b.o.name)));
    const v = this.glance.feeds!;
    const rows: Row[] = [{ id: 'feedbar', text: '', plain: '', header: true,
      draw: () => ` ${this.hbar('Feeds', 'mute', this.feedBar(v, 32, true), FEED_ORDER.filter((k) => v[k]).map((k) => `${v[k]} ${FEED_WORDS[k]}`).join(', '))}` }];
    const nw = Math.min(28, Math.max(8, ...feeds.map((f: any) => width(clean(f.o.name)))));
    for (const [kind, title] of [['Intake', 'Tickets and chats'], ['Source', 'Operators and alerts']] as const) {
      const l = feeds.filter((f: any) => f.o.kind === kind);
      rows.push(this.head(title, l.length));
      if (!l.length) rows.push({ id: `none:${kind}`, text: p.fg('mute', kind === 'Intake' ? '  no tickets are read yet' : '  nothing is watched yet'), plain: '' });
      for (const f of l) rows.push(...this.feedRow(f, nw));
    }
    return rows;
  }

  private feedRow({ o, c, st }: { o: any; c: any; st: FeedState }, nw: number): Row[] {
    const p = this.p;
    const key = `${o.kind}/${o.name}`;
    const open = this.feedOpen.get(key) ?? !!o.pending;
    const hist = c ? this.src!.pl?.history?.components?.[c.id] : undefined;
    const read: number[] = hist?.read ?? [];
    const errs: number[] = hist?.errors ?? [];
    const sl = read.length ? spark(read, this.g.bars).map((ch, i) => p.fg(errs[i] ? 'bad' : 'teal', errs[i] && this.g.bars === 'ascii' ? '!' : ch)).join('') : p.fg('mute', (this.g.bars === 'ascii' ? '_' : '▁').repeat(24));
    const unit = (n: number) => `${n} ${c?.unit ? (n === 1 ? c.unit : `${c.unit}s`) : n === 1 ? 'event' : 'events'}`;
    // an intake: its open tickets and the new ones today, not the sum of every look (2 open × 962 looks is no "1924 tickets")
    const tix = c?.tickets ? (c.tickets.open === null || c.tickets.open === undefined ? `${Number(c.tickets.newToday ?? 0)} new today` : `${Number(c.tickets.open)} open · ${Number(c.tickets.newToday ?? 0)} new today`) : null;
    const day = c?.today ? ` · ${tix ?? `${unit(Number(c.today.read ?? 0))} today`}` : '';
    const lastText = !c?.last ? 'not read yet' : `last ${c.kind === 'filter' || !c.everyMs ? 'event' : 'look'} ${ago(c.last.at, this.now())} ago`;
    const err = c?.last && !c.last.ok ? clean(c.last.error || 'the last look failed') : null;
    const line = err ? p.fg('bad', err) : o.pending ? p.fg('violet', `proposal #${o.pending.id} waits for approval`) : p.fg('mute', `${lastText}${day}`);
    const name = clean(o.name);
    const acts: Action[] = o.pending ? [] : [{ key: 'o', label: o.enabled ? 'turn off' : 'turn on', run: () => this.switchFeed(o) }];
    const rows: Row[] = [{
      id: `s:${key}`, plain: `${o.kind} ${o.name} ${o.type} ${FEED_WORDS[st]} ${o.enabled ? 'on' : 'off'}`, acts,
      text: `${p.fg('mute', open ? '▾' : '▸')} ${p.fg(FEED_ROLE[st], '●')} ${p.bold(name)}${' '.repeat(Math.max(1, nw + 1 - width(name)))}${p.fg(FEED_ROLE[st], FEED_WORDS[st].padEnd(9))} ${sl}  ${line}`,
      toggle: () => { this.feedOpen.set(key, !open); this.refeed(); }, unfolded: open,
    }];
    if (open) {
      const sub = (t: string) => rows.push({ id: `s:${key}:${rows.length}`, text: `      ${t}`, plain: '', header: true });
      const owner = o.changed && o.changed.by !== 'import' ? o.changed : null;
      sub(p.fg('mute', `${clean(o.type ?? '')} ${o.kind === 'Intake' ? 'intake' : 'source'}${o.shared ? ' · shared by all profiles' : ''}${o.impact ? ` · ${clean(o.impact)}` : ''}`));
      sub(`${lastText}${day}${hist ? p.fg('mute', ` · 24 h: ${read.reduce((a, b) => a + b, 0)} read, ${errs.reduce((a, b) => a + b, 0)} errors`) : ''}`);
      if (owner) sub(p.fg('mute', `switched ${o.enabled ? 'on' : 'off'} by ${clean(owner.by)} ${ago(owner.at, this.now())} ago${owner.why ? `: ${clean(owner.why)}` : ''}`));
      if (!err && o.enabled && c && (c.warn || !c.on) && c.why) sub(p.fg('warn', clean(c.why)));
      if (!err && o.enabled && !c) sub(p.fg('warn', 'No poller reads it yet: its connection is missing or it waits for the next loop.'));
      if (o.waiting?.length) sub(p.fg('you', `Waiting for it: ${o.waiting.map(clean).join(', ')}`));
      if (o.pending) sub(p.fg('violet', `Proposal #${o.pending.id} by ${clean(o.pending.by)}: ${clean(o.pending.why ?? '')} · approve it on 6 Proposals`));
      else sub(p.fg('mute', `${p.bold('o')} ${o.enabled ? 'turn off' : 'turn on'} (asks why; it goes to the audit)`));
    }
    return rows;
  }

  /** Fold or unfold a feed: the rows again from the data in hand, the same row selected. */
  private refeed(): void {
    const s = this.st.get('sources')!;
    const keep = s.rows[s.sel]?.id;
    s.rows = this.feedRows();
    const i = keep ? s.rows.findIndex((r) => r.id === keep) : -1;
    if (i >= 0) s.sel = i;
    this.render();
  }

  private switchFeed(x: any): void {
    const on = !!x.enabled;
    this.ask({
      title: `Turn ${x.kind} ${x.name} ${on ? 'off' : 'on'}`, text: on ? ['dop stops reading it; tasks that need it wait.'] : ['A source never on before is a W1 proposal: it starts once approved.'],
      fields: [{ label: 'Why (kept in the history)', value: '', need: true }], ok: on ? 'Turn off' : 'Turn on',
      submit: async ([why]) => {
        if (!why) throw new Error('say why (it goes to the audit)');
        const r = await this.remote.call<any>('POST', `/api/settings/operators/${x.kind}/${enc(x.name)}`, { on: !on, why });
        return r.status === 'proposed' ? `${x.name}: proposal #${r.id} waits for approval (screen 6)` : `${x.name} is ${on ? 'off' : 'on'}${r.resumed?.length ? `; ${r.resumed.length} tasks go on` : ''}`;
      },
    });
  }

  private async fleetRows(): Promise<Row[]> {
    const p = this.p;
    const tabs = (['clusters', 'servers', 'findings'] as const).map((t) => (t === this.fleetTab ? p.rev(` ${t} `) : p.fg('mute', ` ${t} `))).join(' ');
    const rows: Row[] = [{ id: 'tabs', text: `${tabs}   ${p.fg('mute', 'Tab: next')}`, plain: '', header: true }];
    const tone = (s: string): Role => (s === 'ok' ? 'ok' : s === 'fault' ? 'bad' : s === 'attention' ? 'you' : 'mute');
    if (this.fleetTab === 'clusters') {
      const { clusters } = await this.remote.call<any>('GET', '/api/fleet/clusters');
      for (const c of clusters ?? []) {
        rows.push({ id: `c:${c.name}`, plain: `${c.name} ${c.title} ${c.state}`, text: `${p.fg(tone(c.state), '●')} ${p.bold(clean(c.title))} ${p.fg(tone(c.state), clean(c.state))}${c.why ? p.fg('mute', ` · ${clean(c.why)}`) : ''}  ${p.fg('mute', `${c.nodes?.length ?? 0} nodes · ${c.operators?.length ?? 0} operators`)}`,
          open: () => this.plainDetail(c.title, c) });
        for (const n of c.nodes ?? []) rows.push({ id: `n:${c.name}:${n.name}`, plain: `${c.name} ${n.name} ${n.state}`, text: `    ${p.fg(tone(n.state), '·')} ${clean(n.name)} ${p.fg('mute', (n.facts ?? []).slice(0, 4).map((f: string[]) => `${clean(f[0])} ${clean(f[1])}`).join(' · '))}`, open: () => this.plainDetail(n.name, n) });
      }
    } else if (this.fleetTab === 'servers') {
      // a page of them (an older server ignores the limit and sends all); the rest are counted, not drawn
      const { servers, next, total } = await this.remote.call<any>('GET', `/api/fleet/servers?limit=${TUI_PAGE}`);
      for (const s of servers ?? []) rows.push({ id: `s:${s.name}`, plain: `${s.name} ${s.status} ${(s.why ?? []).join(' ')}`,
        text: `${p.fg(tone(s.status === 'silent' ? 'unread' : s.status), '●')} ${p.bold(clean(s.name))} ${p.fg(tone(s.status), clean(s.status))}${s.why?.length ? p.fg('mute', ` · ${clean(s.why.join(', '))}`) : ''}${s.alerts?.length ? p.fg('bad', ` · ${s.alerts.length} alerts`) : ''}${s.findings?.length ? p.fg('you', ` · ${s.findings.length} findings`) : ''}`,
        open: () => this.plainDetail(s.name, s) });
      if (next) rows.push({ id: 'more', text: p.fg('mute', `  … ${total - servers.length} more servers: / searches these; the web dashboard's Fleet has them all`), plain: '' });
    } else {
      const { findings, muted, next, total } = await this.remote.call<any>('GET', `/api/findings?status=open&limit=${TUI_PAGE}`);
      for (const f of findings ?? []) rows.push({ id: `f:${f.id}`, plain: `${f.key} ${f.title} ${f.kind} ${f.severity ?? ''}`,
        text: `${p.fg(f.severity === 'critical' || f.severity === 'high' ? 'bad' : 'warn', '▲')} ${p.fg('mute', `#${f.id} ${clean(f.kind)}`)} ${p.bold(clean(f.title))}  ${p.fg('mute', `· seen ${ago(f.last, this.now())}`)}${f.link?.ticket ? p.fg('ok', ` · ${clean(f.link.ticket)}${f.link.state ? ` ${clean(f.link.state)}` : ''}`) : ''}${f.link?.task ? p.fg('run', ` · task ${clean(f.link.task)}${f.link.taskState ? ` ${clean(f.link.taskState)}` : ''}`) : ''}`,
        open: () => this.plainDetail(f.title, f), acts: this.findingActs(f) });
      if (next) rows.push({ id: 'more', text: p.fg('mute', `  … ${total - findings.length} more findings: the web dashboard's Patterns has them all`), plain: '' });
      // muted ones: who, why, until when; u unmutes (SPEC §5.11.5)
      if (muted?.length) rows.push({ id: 'muted', text: p.fg('mute', `  muted (${muted.length})`), plain: '', header: true });
      for (const f of muted ?? []) rows.push({ id: `m:${f.key}`, plain: `${f.key} ${f.title} muted ${f.muted?.reason ?? ''}`,
        text: `  ${p.fg('mute', '◌')} ${clean(f.title)}  ${p.fg('mute', `· ${clean(f.muted?.by ?? '')}: ${clean(f.muted?.reason ?? '')} · ${f.muted?.mode === 'changed' ? 'until it changes' : f.muted?.until ? `until ${new Date(f.muted.until).toISOString().slice(0, 10)}` : 'for good'}`)}`,
        open: () => this.plainDetail(f.title, f),
        acts: f.gone ? [] : [{ key: 'u', label: 'unmute', run: async () => { await this.remote.call('POST', '/api/findings/act', { action: 'unmute', ids: [f.id] }); this.say('unmuted: it is back in the list', 'ok'); void this.load('fleet', true); } }] });
    }
    if (rows.length === 1) rows.push({ id: 'none', text: p.fg('mute', `  no ${this.fleetTab}`), plain: '' });
    return rows;
  }

  /** m mute, t ticket, x fix on a finding row (SPEC §5.11.5): the same actions as the dashboard's cards. */
  private findingActs(f: any): Action[] {
    const act = async (action: string, body: Record<string, unknown> = {}) => (await this.remote.call<any>('POST', '/api/findings/act', { action, ids: [f.id], ...body })).results[0];
    const out: Action[] = [{ key: 'm', label: 'mute', run: () => this.ask({
      title: `Mute: ${clean(f.title).slice(0, 60)}`, text: ['It leaves the Inbox and the proposals; the reason is kept with it.', 'Pick how long (↑↓ or its number), then say why.'],
      choices: [['1d', '1 day'], ['7d', '7 days'], ['30d', '30 days'], ['changed', 'until it changes'], ['forever', 'for good']].map(([, l]) => ({ label: l! })), choice: 1,
      fields: [{ label: 'Why (required)', value: '', need: true }], ok: 'Mute',
      submit: async ([why], choice) => {
        if (!why) throw new Error('say why it can wait');
        await act('mute', { reason: why, for: ['1d', '7d', '30d', 'changed', 'forever'][choice ?? 1] });
        return 'muted';
      },
    }) }];
    if (!f.link?.ticket) out.push({ key: 't', label: 'ticket', run: async () => {
      const o = await this.remote.call<any>('GET', `/api/findings/${f.id}/ticket-options`);
      if (!o.repos?.length) throw new Error('no Gitea intake can file it: use Create ticket in the dashboard');
      this.ask({
        title: `Ticket: ${clean(f.title).slice(0, 60)}`, text: [o.service ? `About ${clean(o.service)} (${clean(o.why)}).` : clean(o.why), 'The issue gets its intake\'s label, so dop works it.'],
        choices: o.repos.map((r: any) => ({ label: clean(r.repo), note: r.suggested ? 'its service' : '' })), choice: 0, fields: [], ok: o.dryRun ? 'Show what would be filed' : 'File it',
        submit: async (_v, choice) => {
          const x = await act('ticket', { repo: o.repos[choice ?? 0].repo });
          return x.dryRun ? clean(x.text) : x.already ? `it has ${clean(x.link.ticket)} already` : `ticket ${clean(x.ticket)}`;
        },
      });
    } });
    if (!f.link?.task) out.push({ key: 'x', label: 'fix', run: async () => {
      const x = await act('fix');
      this.say(x.already ? `task ${clean(x.task)} works it already` : `task ${clean(x.task)} started: it proposes the fix as a pull request`, 'ok');
      void this.load('fleet', true);
    } });
    return out;
  }

  private async proposalRows(): Promise<Row[]> {
    const list = await this.remote.call<any[]>('GET', '/api/config/proposals');
    const p = this.p;
    const rows: Row[] = [this.head('Settings proposals', list.length)];
    for (const x of list) rows.push({ id: `p:${x.id}`, plain: `#${x.id} ${x.kind} ${x.name} ${x.by} ${x.why ?? ''}`,
      text: `${p.fg('violet', `#${x.id}`)} ${clean(x.kind)}/${p.bold(clean(x.name))}  ${p.fg('mute', `· ${clean(x.by)} · ${ago(x.at, this.now())}${x.anyone ? ' · anyone may apply' : ' · W1'}${x.by === this.me?.name && !x.anyone ? ' · yours' : ''}`)}  ${clean(x.why ?? '')}`,
      open: () => this.proposalDetail(x.id) });
    if (!list.length) rows.push({ id: 'none', text: p.fg('mute', '  nothing waits'), plain: '' });
    return rows;
  }

  private auditRows(): Row[] {
    const p = this.p;
    return this.audit.map((r) => {
      const data = r.data && typeof r.data === 'object' ? Object.entries(r.data).slice(0, 4).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' ') : '';
      const k = String(r.kind);
      const tone: Role = /refused|failed|denied|revoked|kill/.test(k) ? 'bad' : /approved|answered|done|signin/.test(k) ? 'ok' : /proposed|waiting/.test(k) ? 'you' : 'run';
      return { id: `r:${r.seq}`, plain: `${r.actor} ${k} ${r.task ?? ''} ${data}`,
        text: `${p.fg('mute', `${hhmmss(r.at)} ${String(r.seq).padStart(6)}`)} ${p.fg(tone, clean(k).padEnd(22))} ${p.bold(clean(r.actor))}${r.task ? p.fg('teal', ` ${clean(r.task)}`) : ''}  ${p.fg('mute', clean(data))}`,
        open: () => this.plainDetail(`${k} #${r.seq}`, r) };
    });
  }

  private fillAudit(): void {
    const s = this.st.get('audit')!;
    const atEnd = s.sel >= this.visible('audit').length - 1;
    s.rows = this.auditRows();
    if (atEnd) s.sel = this.visible('audit').length - 1;
    this.render();
  }

  // ------------------------------------------------------------------ knowledge: quick answers
  /**
   * Knowledge (SPEC §5.6.8, as the dashboard's Knowledge → To review): one question a screen with the answers dop
   * prepared, its recommended one first with why. A key answers and moves on; the answer is sent after 10 s (or at the
   * next answer, or when you leave the screen), so `u` in that time changes nothing. `s` skips for 7 days, `e` opens
   * the item in the dashboard. Only a person answers: the server refuses API and MCP tokens; this is a device session.
   */
  private async knowledgeRows(): Promise<Row[]> {
    if (this.quick?.sending) await this.quick.sending.catch(() => undefined);
    let qv: any;
    try { qv = await this.remote.call<any>('GET', '/api/knowledge/quick'); } catch (e) {
      if (e instanceof HttpErr && e.status === 404) { this.quick = null; return [{ id: 'none', text: this.p.fg('mute', 'This dop has no quick answers yet (they came after this version of dop).'), plain: '' }]; }
      throw e;
    }
    // a load again keeps the person's place: the answered ones stay counted, the one that waits stays out
    const old = this.quick;
    const pend = old?.pending?.q.id;
    const seen = new Set(old?.answered ?? []);
    const queue: QuickQ[] = (qv.questions ?? []).filter((q: QuickQ) => q.id !== pend && !seen.has(q.id));
    // the question in view stays as the person sees it while dop words the rest
    if (old?.queue[0] && queue[0] && old.queue[0].id === queue[0].id) queue[0] = old.queue[0];
    const S = { queue, done: old?.done ?? 0, total: 0, answered: old?.answered ?? [], pending: old?.pending ?? null, qv, prepared: old?.prepared ?? false, sending: null, touched: false, ...(old?.edit && old.queue[0]?.id === queue[0]?.id ? { edit: old.edit } : {}), ...(old?.lastBatch ? { lastBatch: old.lastBatch } : {}) };
    S.total = S.done + queue.length;
    this.quick = S;
    // the wording by the small model starts when a person opens the questions (it spends, within the learn budget)
    if (this.cur === 'knowledge' && qv.state?.on && qv.unworded && !qv.prepare?.running && !S.prepared) {
      S.prepared = true;
      this.remote.call('POST', '/api/knowledge/quick/prepare', {}).then(() => this.quickPoll(), () => undefined);
    } else if (qv.prepare?.running) this.quickPoll();
    return [{ id: 'quick', text: '', plain: '', header: true, draw: (cols) => this.quickLines(cols) }];
  }

  /** While dop words the questions, their wording comes in by itself; the question in view is not changed under you. */
  private quickPoll(): void {
    clearTimeout(this.quickPollT);
    this.quickPollT = setTimeout(async () => {
      const S = this.quick;
      if (!S || this.cur !== 'knowledge') return;
      const qv = await this.remote.call<any>('GET', '/api/knowledge/quick').catch(() => null);
      if (!qv || this.quick !== S) return;
      const by = new Map<string, QuickQ>((qv.questions ?? []).map((q: QuickQ) => [q.id, q]));
      S.queue = S.queue.map((q, i) => (i > 0 && by.has(q.id) ? by.get(q.id)! : q));
      S.qv = { ...S.qv, prepare: qv.prepare, state: qv.state };
      const cur = S.queue[0];
      if (cur && cur.by === 'code' && by.get(cur.id)?.by === 'dop' && !S.touched) S.queue[0] = by.get(cur.id)!;
      this.render();
      if (qv.prepare?.running) this.quickPoll();
    }, 2500);
  }

  /** A key on the Knowledge screen: 1–9 answer, s skip, e edit in the web, u undo. False: not one of them. */
  private quickKey(ch: string): boolean {
    const S = this.quick;
    // A: Accept all recommended (SPEC §5.6.9): a preview first, y applies it as your answers, n cancels; U undoes it
    if (ch === 'A') { void this.quickAcceptAll(); return true; }
    if (S?.accept && (ch === 'y' || ch === 'n')) { if (ch === 'y') void this.quickAcceptConfirm(); else { S.accept = undefined; this.say('Nothing was changed', 'mute'); } return true; }
    if (ch === 'U' && S?.lastBatch) { void this.quickAcceptUndo(); return true; }
    if (ch === 'u') { this.quickUndo(); return true; }
    const q = S?.queue[0];
    if (!q) return false;
    const ord = quickOrder(q);
    const digit = /^[1-9]$/.test(ch);
    const a = digit ? ord[Number(ch) - 1] : ch === 's' ? ord.find((x) => x.action === 'snooze') : ch === 'e' ? ord.find((x) => x.action === 'edit') : undefined;
    // a number past the answers does nothing here (not another screen: ← → move between screens)
    if (!a) return digit;
    this.quickChoose(q, a);
    return true;
  }

  private quickChoose(q: QuickQ, a: QuickQ['answers'][number]): void {
    const S = this.quick!;
    if (S.queue[0] !== q) return;
    if (a.action === 'edit') {
      // Edit… and Fill it in… open the item in the dashboard's Details; the answer that waits is sent first
      void this.quickFlush();
      const ref = q.kind === 'item' || q.kind === 'batch' ? q.refs[0] ?? q.id : q.id;
      S.edit = `${this.remote.base}/#knowledge/review/details/${enc(ref)}`;
      (this.o.openUrl ?? this.openDefault)(S.edit);
      this.render();
      return;
    }
    if (a.action === 'split') { S.queue.splice(0, 1, ...(q.parts ?? [])); S.total += (q.parts ?? []).length - 1; S.touched = false; S.edit = undefined; return; }
    void this.quickFlush();
    S.queue.shift(); S.done++; S.answered.push(q.id); S.touched = false; S.edit = undefined;
    const hold = this.o.quickHoldMs ?? QUICK_HOLD_MS;
    S.pending = { q, a, until: Date.now() + hold, timer: setTimeout(() => { void this.quickFlush(); }, hold) };
    // the seconds left count down on the screen
    this.quickTick ??= setInterval(() => { if (!this.quick?.pending) { clearInterval(this.quickTick); this.quickTick = undefined; } this.render(); }, 500);
  }

  /** A: the list of what dop recommends, to confirm once (y). */
  private async quickAcceptAll(): Promise<void> {
    const S = this.quick;
    if (!S) return;
    await this.quickFlush().catch(() => undefined);
    let rv: any;
    try { rv = await this.remote.call<any>('GET', '/api/knowledge/quick/recommended'); } catch (e) {
      this.say(e instanceof HttpErr && e.status === 404 ? 'This dop has no Accept all yet (it came after this version of dop)' : (e as Error).message, 'bad');
      return;
    }
    if (!rv.total) { this.say('Nothing is recommended now', 'mute'); return; }
    S.accept = rv;
    this.render();
  }
  private async quickAcceptConfirm(): Promise<void> {
    const S = this.quick;
    const rv = S?.accept;
    if (!S || !rv) return;
    S.accept = undefined;
    try {
      const b = await this.remote.call<any>('POST', '/api/knowledge/quick/accept-all', { items: rv.entries.map((e: { id: string; stamp: string }) => ({ id: e.id, stamp: e.stamp })) });
      S.lastBatch = b.id;
      this.st.get('inbox')!.stale = true;
      this.say(`Applied ${many(b.decisions.length, 'recommendation')}${b.skipped.length ? `, ${b.skipped.length} skipped (changed since)` : ''} · U undoes them all`, 'ok');
    } catch (e) { this.say(e instanceof SignInNeeded ? `${e.message} — dop login` : (e as Error).message, 'bad'); }
    if (this.cur === 'knowledge') void this.load('knowledge', true);
  }
  private async quickAcceptUndo(): Promise<void> {
    const S = this.quick;
    if (!S?.lastBatch) return;
    try {
      const r = await this.remote.call<any>('POST', '/api/knowledge/quick/undo', { batch: S.lastBatch });
      S.lastBatch = undefined;
      this.say(`Undone: ${many(r.done.length, 'answer')}${r.failed.length ? `, ${r.failed.length} changed since (left)` : ''}`, r.failed.length ? 'you' : 'ok');
    } catch (e) { this.say((e as Error).message, 'bad'); }
    if (this.cur === 'knowledge') void this.load('knowledge', true);
  }

  /** The browser opens only on this computer: over SSH the address is printed only. */
  private readonly openDefault = (url: string): void => {
    const env = this.o.env ?? process.env;
    if (env.SSH_CONNECTION || env.SSH_TTY || env.DOP_NO_BROWSER) return;
    openInBrowser(url);
  };

  /** The answer that waits is sent now (its 10 s are up, another answer, leaving the screen, quitting). */
  private quickFlush(): Promise<void> {
    const S = this.quick;
    const p = S?.pending;
    if (!S || !p) return Promise.resolve();
    clearTimeout(p.timer);
    S.pending = null;
    const sent = this.remote.call('POST', '/api/knowledge/quick/answer', { id: p.q.id, answer: p.a.id, stamp: p.q.stamp }).then(() => {
      this.st.get('inbox')!.stale = true;
      if (this.quick === S && !S.queue.length && !S.pending && this.cur === 'knowledge') void this.load('knowledge', true);
    }, (e) => {
      // not taken (changed since, or refused): it is asked again after a load
      S.answered = S.answered.filter((x) => x !== p.q.id);
      S.done = Math.max(0, S.done - 1);
      this.say(`${p.q.id}: ${e instanceof SignInNeeded ? `${e.message} — dop login` : (e as Error).message}`, 'bad');
      if (this.cur === 'knowledge') void this.load('knowledge', true);
    });
    S.sending = sent;
    this.render();
    return sent;
  }

  private quickUndo(): void {
    const S = this.quick;
    const p = S?.pending;
    if (!S || !p) { this.say('Nothing to undo: an answer can be undone for 10 s', 'mute'); return; }
    clearTimeout(p.timer);
    S.pending = null;
    S.queue.unshift(p.q);
    S.done = Math.max(0, S.done - 1);
    S.answered = S.answered.filter((x) => x !== p.q.id);
    this.say('Undone: nothing was changed', 'ok');
  }

  /** The Knowledge screen: progress, the question, its answers with keys, why dop recommends one, the undo line. */
  private quickLines(cols: number): string[] {
    const p = this.p;
    const S = this.quick;
    if (!S) return [];
    const w = Math.max(30, Math.min(cols - 3, 100));
    const out: string[] = [];
    const q = S.queue[0];
    const title = p.bold(p.fg('pri', 'Quick answers'));
    if (S.accept) {
      // the Accept all preview: grouped, question → the recommended answer; y applies all as your answers
      const rv = S.accept;
      const GROUP: Record<string, string> = { accept: 'To accept', merge: 'Merges', conflict: 'Conflicts: the winner', reject: 'To drop', archive: 'To archive' };
      out.push(p.bold(p.fg('pri', `Accept all recommended (${rv.total})`)), '');
      for (const g of Object.keys(GROUP)) {
        const es = rv.entries.filter((e: { group: string }) => e.group === g);
        if (!es.length) continue;
        out.push(p.bold(`${GROUP[g]} (${es.length})`));
        for (const e of es.slice(0, 6)) out.push(...wrap(`${clean(e.question)} → ${clean(e.label)}${e.person ? ' · a person\'s fact' : ''}`, w - 4).map((l, i) => p.fg(i ? 'mute' : 'ink', `${i ? '    ' : '  · '}${l}`)));
        if (es.length > 6) out.push(p.fg('mute', `  … and ${es.length - 6} more`));
      }
      out.push('', `${p.bold(p.fg('ok', 'y'))} apply all as your answers (undo for 7 days)   ${p.bold('n')} ${p.fg('mute', 'cancel')}`);
      return out;
    }
    if (!q) {
      out.push(title, '', p.bold(S.done ? 'All answered. Thank you!' : 'Nothing waits for you.'));
      out.push(...wrap(`${S.done ? `${many(S.done, 'answer')} given.` : 'New questions come when dop learns something or finds a duplicate.'}${S.qv?.snoozed ? ` ${many(S.qv.snoozed, 'question')} skipped for now (back in 7 days).` : ''}`, w).map((l) => p.fg('mute', l)));
      out.push('', p.fg('mute', `Everything, one by one, in the dashboard: ${this.remote.base}/#knowledge/review/details`));
    } else {
      const n = S.total;
      const m = meter(n ? S.done / n : 0, 16, this.g.bars);
      const left = quickLeft(S.queue.length, S.qv?.secondsEach);
      const prog = `${Math.min(S.done + 1, n)} of ${n}  ${p.fg('ok', m.fill)}${p.fg('mute', m.rest)}${left ? p.fg('mute', `  ${left}`) : ''}`;
      out.push(`${title}${' '.repeat(Math.max(2, w - width(title) - width(prog)))}${prog}`, '');
      out.push(`${p.bold(p.fg(q.kind === 'conflict' ? 'bad' : 'you', QUICK_KIND[q.kind] ?? clean(q.kind)))}${q.by === 'dop' ? p.fg('mute', ' · worded by dop') : ''}${q.confidence !== null && q.confidence !== undefined && q.kind !== 'batch' ? p.fg('mute', ` · ${Math.round(Number(q.confidence) * 100)}% sure`) : ''}`);
      out.push(...wrap(clean(q.question), w).map((l) => p.bold(l)));
      const det = (q.detail ?? []).slice(0, 4);
      for (const d of det) out.push(...wrap(clean(d), w - 4).map((l, i) => p.fg('mute', `${i ? '    ' : '  · '}${l}`)));
      if ((q.detail ?? []).length > 4) out.push(p.fg('mute', `  … and ${q.detail.length - 4} more`));
      out.push('');
      const ord = quickOrder(q);
      // Edit… and Fill it in… open the dashboard: the label says so
      const label = (a: QuickQ['answers'][number]) => (a.action !== 'edit' ? clean(a.label) : a.id === 'edit' ? 'Edit in the web…' : `${clean(a.label).replace(/…$/, '')} (in the web)…`);
      const why = () => wrap(`Why: ${clean(q.why)}`, w - 6).map((l) => `      ${p.fg('ok', l)}`);
      ord.forEach((a, i) => {
        if (a.action === 'snooze' || a.action === 'edit') return;
        out.push(`  ${p.bold(p.fg(a.recommended ? 'ok' : 'pri', String(i + 1)))}   ${a.recommended ? p.bold(label(a)) : label(a)}${a.recommended ? p.bold(p.fg('ok', '   Recommended')) : ''}`);
        if (a.recommended && q.why) out.push(...why());
      });
      const minor = ord.map((a, i) => [a, i] as const).filter(([a]) => a.action === 'snooze' || a.action === 'edit');
      if (minor.length) {
        out.push(`  ${minor.map(([a, i]) => `${p.bold(p.fg(a.recommended ? 'ok' : 'mute', String(i + 1)))}   ${p.fg(a.recommended ? 'ink' : 'mute', label(a))}${a.recommended ? p.bold(p.fg('ok', '   Recommended')) : ''}`).join('     ')}`);
        if (minor.some(([a]) => a.recommended) && q.why) out.push(...why());
      }
      if (q.sources?.length) out.push('', ...wrap(`Sources: ${q.sources.map((x) => clean(x.label)).join(' · ')}`, w).map((l) => p.fg('mute', l)));
      const prep = S.qv?.prepare;
      if (prep && (prep.running || prep.stopped)) out.push('', p.fg('mute', prep.running ? `dop is wording the questions in plain words… ${prep.done} of ${prep.total}` : `Some questions keep the plain wording: ${clean(prep.stopped)}`));
      if (S.edit) out.push('', `${p.fg('pri', 'Edit in the web:')} ${p.fg('teal', S.edit)}`);
    }
    if (S.pending) {
      const pd = S.pending;
      const secs = Math.max(0, Math.ceil((pd.until - Date.now()) / 1000));
      out.push('', `${p.fg('ok', '✓')} ${p.bold(QUICK_DONE[pd.a.action] ?? 'Answered')}${pd.q.kind === 'batch' && pd.a.action !== 'snooze' ? ` (${pd.q.refs.length})` : ''}${p.fg('mute', ` · sent in ${secs} s · `)}${p.bold('u')}${p.fg('mute', ' undo')}`);
    }
    return out;
  }

  // ------------------------------------------------------------------ details
  private kv(pairs: [string, unknown][], cols: number): string[] {
    const p = this.p;
    const out: string[] = [];
    for (const [k, v] of pairs) {
      if (v === undefined || v === null || v === '') continue;
      const lines = wrap(typeof v === 'object' ? JSON.stringify(v) : String(v), Math.max(10, cols - 16));
      lines.forEach((l, i) => out.push(`${i ? ' '.repeat(14) : p.fg('mute', k.padEnd(13))} ${l}`));
    }
    return out;
  }

  /** One item of the board: what it is, its links (PRs, live pages), the decision it waits for, its history. */
  private async workDetail(id: number): Promise<Detail> {
    const w = await this.remote.call<any>('GET', `/api/work/${id}`);
    const p = this.p;
    const actions: Action[] = [];
    if (w.waitsFor?.id) actions.push({ key: 'd', label: `open decision #${w.waitsFor.id}`, run: async () => { this.setDetail(await this.decisionDetail(Number(w.waitsFor.id))); } });
    return {
      title: `#${w.id} ${clean(w.title)}`, actions, reload: () => this.workDetail(id),
      lines: (cols) => {
        const out = this.kv([['status', w.status], ['progress', w.progress], ['kind', w.kind], ['product', w.product], ['repository', w.repo], ['part of', w.parentTitle],
          ['waits for', w.waitsFor ? `decision #${w.waitsFor.id} ${w.waitsFor.title} (${w.waitsFor.status})` : undefined], ['reported by', w.createdBy],
          ['started', w.created ? `${ago(w.created, this.now())}` : undefined], ['ended', w.finished ? ago(w.finished, this.now()) : undefined]]
          .filter(([, v]) => v !== undefined && v !== '') as [string, unknown][], cols);
        if ((w.links ?? []).length) { out.push('', p.bold('Links')); for (const l of w.links) out.push(`  ${clean(l.label ?? l.kind ?? '')} ${p.fg('teal', clean(l.url ?? ''))}`); }
        if ((w.history ?? []).length) {
          out.push('', p.bold('History'));
          for (const h of [...w.history].reverse().slice(0, 50)) out.push(...wrap(`  ${p.fg('mute', ago(h.at, this.now()))} ${h.status ? `${clean(h.status)} ` : ''}${clean(h.progress ?? '')}`, cols));
        }
        return out;
      },
    };
  }

  private plainDetail(title: string, obj: any): Detail {
    return {
      title: clean(title), actions: [],
      lines: (cols) => {
        const pairs = Object.entries(obj ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length));
        return this.kv(pairs as [string, unknown][], cols);
      },
    };
  }

  private async decisionDetail(id: number): Promise<Detail> {
    const d = await this.remote.call<any>('GET', `/api/decisions/${id}`);
    const p = this.p;
    const opts: any[] = d.options ?? [];
    const actions: Action[] = [];
    const reload = () => this.decisionDetail(id);
    if (d.you && d.status === 'open') {
      opts.forEach((o, i) => actions.push({ key: String(i + 1), label: clean(o.label), run: () => this.answer(d, i, false) }));
      if (d.allowText || !opts.length) actions.push({ key: 't', label: 'write an answer', run: () => this.answer(d, undefined, false) });
      actions.push({ key: 'n', label: 'not needed', run: () => this.ask({ title: `Decision #${d.id} is not needed`, text: [clean(d.title)], fields: [{ label: 'Why (optional)', value: '' }], ok: 'Set aside',
        submit: async ([why]) => { await this.remote.call('POST', `/api/decisions/${d.id}/cancel`, why ? { reason: why } : {}); return `#${d.id} set aside`; } }) });
    } else if (d.you) {
      if (d.status === 'answered') actions.push({ key: 'c', label: 'change the answer', run: () => this.answer(d, undefined, true) });
      actions.push({ key: 'o', label: 'reopen', run: () => this.ask({ title: `Reopen decision #${d.id}`, text: [clean(d.title)], fields: [{ label: 'Reason', value: '' }], ok: 'Reopen',
        submit: async ([reason]) => { if (!reason) throw new Error('a reason is needed'); await this.remote.call('POST', `/api/decisions/${d.id}/reopen`, { reason }); return `#${d.id} is open again`; } }) });
    }
    return {
      title: `Decision #${d.id}: ${clean(d.title)}`, actions, reload,
      lines: (cols) => {
        const w = Math.max(20, cols - 4);
        const out = [
          `${p.fg(URGENT[d.urgency] ?? 'mute', `● ${d.urgency}`)}  ${p.fg('mute', `asked by ${clean(d.createdBy)} · ${ago(d.created, this.now())} ago${d.due ? ` · due ${new Date(d.due).toISOString().slice(0, 16).replace('T', ' ')}` : ''}${d.product ? ` · ${clean(d.product)}` : ''}${d.tags?.length ? ` · ${d.tags.map(clean).join(', ')}` : ''}`)}`,
          '', ...wrap(d.question, w).map((l) => p.bold(l)), '',
        ];
        if (d.context) out.push(p.fg('mute', 'Context'), ...wrap(d.context, w).map((l) => `  ${l}`), '');
        if (opts.length) {
          out.push(p.fg('mute', 'Options'));
          opts.forEach((o, i) => {
            const chosen = d.answer?.option === o.id;
            out.push(`  ${p.bold(p.fg(chosen ? 'ok' : 'pri', `${i + 1}`))} ${p.bold(clean(o.label))}${o.recommended ? p.fg('ok', '  recommended') : ''}${chosen ? p.fg('ok', '  ✓ chosen') : ''}`);
            if (o.description) out.push(...wrap(o.description, w - 4).map((l) => `    ${p.fg('mute', l)}`));
          });
          out.push('');
        }
        if (d.status !== 'open') out.push(p.fg(d.status === 'answered' ? 'ok' : 'mute', `${d.status === 'answered' ? 'Answered' : 'Set aside'} by ${clean(d.answeredBy ?? d.cancelledBy ?? '')} ${ago(d.answeredAt ?? d.cancelledAt ?? d.updated, this.now())} ago${d.revision > 1 ? ` · revision ${d.revision}` : ''}`),
          ...(d.answer?.text ? wrap(d.answer.text, w).map((l) => `  “${l}”`) : []), ...(d.cancelReason ? [`  ${clean(d.cancelReason)}`] : []));
        else if (!d.you) out.push(p.fg('mute', `Answered by: ${(d.mayAnswer ?? []).map(clean).join(', ') || 'anyone signed in'} (not you)`));
        if (d.history?.length > 1) { out.push('', p.fg('mute', 'History')); for (const h of d.history) out.push(p.fg('mute', `  ${hhmmss(h.at)} ${clean(h.by ?? '')} ${clean(h.kind ?? h.status ?? '')} ${clean(h.label ?? h.text ?? h.reason ?? '')}`)); }
        return out;
      },
    };
  }

  /** Answer (or change the answer of) a decision: an option with an optional note, or the person's own words. */
  private answer(d: any, option: number | undefined, change: boolean): void {
    const opts: any[] = d.options ?? [];
    const words = option === undefined && !change;
    this.ask({
      title: `${change ? 'Change the answer of' : 'Answer'} decision #${d.id}`, text: [clean(d.title)],
      ...(change && opts.length ? { choices: opts.map((o) => ({ label: clean(o.label), note: o.recommended ? 'recommended' : '' })), choice: Math.max(0, opts.findIndex((o) => o.id === d.answer?.option)) } : {}),
      fields: [{ label: words ? 'Your answer' : 'Note (optional)', value: '' }],
      ok: change ? 'Change' : 'Answer',
      submit: async ([text], choice) => {
        const pick = option ?? (change && opts.length ? choice : undefined);
        if (pick === undefined && !text) throw new Error('write an answer');
        await this.remote.call('POST', `/api/decisions/${d.id}/answer`, { ...(pick !== undefined ? { option: opts[pick].id } : {}), ...(text ? { text } : {}), ...(change ? { change: true } : {}) });
        return `#${d.id} ${change ? 'changed' : 'answered'}${pick !== undefined ? `: ${clean(opts[pick].label)}` : ''}`;
      },
    });
  }

  private approvalDetail(a: any): Detail {
    const p = this.p;
    const own = a.requester === this.me?.name;
    const solo = own && a.fourEyes && !this.me?.approvals?.you;
    const actions: Action[] = [
      { key: 'a', label: solo ? 'approve my own (solo owner)' : 'approve', run: () => this.approveStep(a) },
      { key: 'x', label: 'reject', run: () => this.ask({ title: `Reject ${a.task} / ${a.step}`, text: [clean(a.title)], fields: [{ label: 'Why (needed: a reject needs a comment)', value: '', need: true }], ok: 'Reject',
        submit: async ([comment]) => { if (!comment) throw new Error('a rejection needs a comment'); await this.remote.call('POST', `/api/tasks/${enc(a.task)}/reject`, { step: a.step, comment }); return `${a.task}/${a.step} rejected`; } }) },
      { key: 'l', label: 'task and log', run: async () => this.setDetail(await this.taskDetail(a.task)) },
    ];
    return {
      title: `Approve ${clean(a.task)} / ${clean(a.step ?? '?')}`, actions,
      lines: (cols) => {
        const chip = tierChip(a.tier, a.env);
        const out = [`${p.bold(p.fg(chip.role, chip.text || 'no tier'))}${p.fg('mute', a.since ? `   waits ${ago(a.since, this.now())}` : '')}`, ''];
        out.push(...this.kv([['task', `${a.task}  ${a.title}`], ['step', a.step], ['asked by', a.requester], ['four eyes', a.fourEyes ? 'yes: the one who asked does not approve' : 'no']], cols));
        if (a.does) out.push('', p.fg('mute', 'What it does'), ...wrap(a.does, cols - 4).map((l) => `  ${l}`));
        if (a.change) {
          out.push('', p.fg('mute', `Change: ${clean(a.change.action)} ${clean(a.change.object)}`));
          for (const l of String(a.change.diff ?? '').split('\n')) out.push(l.startsWith('+') ? p.fg('ok', clean(l)) : l.startsWith('-') ? p.fg('bad', clean(l)) : clean(l));
        }
        if (solo) out.push('', p.fg('you', this.me?.solo?.you ? 'You asked for it: as the solo owner you approve it by typing the step name and a fresh one-time code.' : 'You asked for it: a second person approves it.'));
        return out;
      },
    };
  }

  private approveStep(a: any): void {
    const own = a.requester === this.me?.name;
    if (own && a.fourEyes && !this.me?.approvals?.you) {
      if (!this.me?.solo?.you) { this.say('You asked for this change: a second person approves it (four eyes).', 'you'); return; }
      this.soloAsk(`Approve your own step ${a.task} / ${a.step}`, String(a.step), async (confirm, totp) => {
        await this.remote.call('POST', `/api/tasks/${enc(a.task)}/approve`, { step: a.step, solo: true, confirm, totp });
        return `${a.task}/${a.step} self-approved (solo owner)`;
      });
      return;
    }
    // Approve and Reject only: a comment is asked after Reject (SPEC §11.0)
    this.ask({ title: `Approve ${a.task} / ${a.step}`, text: [clean(a.title), tierChip(a.tier, a.env).text], fields: [], ok: 'Approve',
      submit: async () => { await this.remote.call('POST', `/api/tasks/${enc(a.task)}/approve`, { step: a.step }); return `${a.task}/${a.step} approved`; } });
  }

  /** The solo owner's own approval: the same as in the dashboard (the typed name), and a fresh one-time code. */
  private soloAsk(title: string, name: string, go: (confirm: string, totp: string) => Promise<string>): void {
    this.ask({
      title, ok: 'Approve',
      text: ['Solo owner mode: you are the only person here, so you approve your own change.', `Type "${name}" and a fresh code from your authenticator app.`],
      fields: [{ label: `Type ${name}`, value: '' }, { label: 'One-time code', value: '', mask: true, hint: '6 digits' }],
      submit: async ([confirm, totp]) => {
        if ((confirm ?? '').trim() !== name) throw new Error(`type "${name}" exactly`);
        if (!/^\d{6}$/.test((totp ?? '').trim())) throw new Error('the one-time code has 6 digits');
        return go(confirm!.trim(), totp!.trim());
      },
    });
  }

  private async taskDetail(key: string): Promise<Detail> {
    const v = await this.remote.call<any>('GET', `/api/tasks/${enc(key)}`);
    const p = this.p;
    const t = v.task;
    const log: string[] = [];
    const ac = new AbortController();
    let ended = false;
    const fmt = (e: any): string[] => {
      const text = clean(e.text ?? '');
      if (e.kind === 'cmd') return [p.fg('pri', `$ ${text}`)];
      if (e.kind === 'exit') return [p.fg(String(e.text) === '0' || /^exit 0/.test(text) ? 'mute' : 'bad', `  ↳ ${text}`)];
      if (e.kind === 'out') return text.split('\n').filter((l, i, a) => l || i < a.length - 1).map((l) => (e.stream === 'stderr' ? p.fg('warn', l) : l));
      return [p.fg('mute', `${e.step ? `[${clean(e.step)}] ` : ''}${clean(e.kind)}: ${text}`)];
    };
    void this.remote.stream(`/api/tasks/${enc(key)}/session/stream?tail=200`, (ev, data) => {
      try {
        const e = JSON.parse(data);
        if (ev === 'line') { log.push(...fmt(e)); if (log.length > 2000) log.splice(0, log.length - 2000); this.render(); }
        if (ev === 'session') { ended = !!e.ended; this.render(); }
      } catch { /* a broken line */ }
    }, ac.signal).catch(() => undefined);
    const actions: Action[] = [];
    if (ACTIVE.includes(t.state) && t.state !== 'Blocked') actions.push({ key: 's', label: 'stop', run: () => this.ask({ title: `Stop ${key}`, text: [clean(t.title), 'Running steps stop now; the task ends.'], fields: [{ label: 'Reason', value: '' }], ok: 'Stop',
      submit: async ([reason]) => { const r = await this.remote.call<any>('POST', `/api/tasks/${enc(key)}/stop`, { reason: reason || 'stopped from the terminal' }); return `${key} is ${r.state}`; } }) });
    if (t.state === 'Blocked') actions.push({ key: 'r', label: 'retry the step', run: () => this.ask({ title: `Retry ${key}`, text: [clean(t.title)], fields: [], ok: 'Retry',
      submit: async () => { await this.remote.call('POST', `/api/tasks/${enc(key)}/retry`, {}); return `${key}: retry started`; } }) });
    return {
      title: `${clean(t.key)}: ${clean(t.title)}`, actions, follow: true, close: () => ac.abort(), reload: async () => { ac.abort(); return this.taskDetail(key); },
      lines: (cols) => {
        const out = this.kv([['state', t.state], ['environment', t.env], ['asked by', t.requester], ['playbook', t.playbook], ['spent', v.spent ? `$${Number(v.spent).toFixed(2)}` : ''], ['updated', `${ago(t.updated, this.now())} ago`]], cols);
        const steps: any[] = v.plan?.steps ?? [];
        if (steps.length) {
          out.push('', p.fg('mute', 'Plan'));
          for (const s of steps) {
            const r = (v.steps ?? []).find((x: any) => x.step === s.id);
            const st = String(r?.state ?? 'pending');
            out.push(`  ${p.fg(st === 'done' ? 'ok' : st.includes('fail') || st === 'blocked' ? 'bad' : st.includes('await') ? 'you' : st === 'running' ? 'run' : 'mute', st.padEnd(18))} ${p.bold(clean(s.id))} ${p.fg('mute', clean(s.tier ?? ''))}  ${clean(s.do ?? s.detail ?? '')}`);
          }
        }
        const errs = v.errors ?? {};
        for (const s of (errs.steps ?? []).slice(-3)) out.push(p.fg('bad', `step ${clean(s.step)}: ${clean(s.reason ?? s.diagnosis?.cause ?? 'failed')}`));
        for (const c of (errs.commands ?? []).slice(-3)) out.push(p.fg('bad', `$ ${clean((c.argv ?? []).join(' '))} → exit ${c.code}${c.error ? `: ${clean(c.error)}` : ''}`));
        out.push('', p.fg('mute', `── log ${ended ? '(ended)' : '(live)'} ${'─'.repeat(Math.max(0, cols - 18))}`));
        out.push(...(log.length ? log : [p.fg('mute', '  no output yet')]));
        return out;
      },
    };
  }

  private async proposalDetail(id: number): Promise<Detail> {
    const list = await this.remote.call<any[]>('GET', '/api/config/proposals');
    const x = list.find((y) => y.id === id);
    if (!x) return { title: `Proposal #${id}`, actions: [], lines: () => [this.p.fg('mute', 'It does not wait any more (approved, rejected or withdrawn).')] };
    const p = this.p;
    // your own W1 change waits for a second person, unless the two-person rule is off (then you approve it as in the dashboard)
    const own = x.by === this.me?.name && !x.anyone && !this.me?.approvals?.you;
    const actions: Action[] = [
      { key: 'a', label: own ? 'approve my own (solo owner)' : 'approve', run: () => {
        if (own) {
          if (!this.me?.solo?.you) { this.say('Your own W1 proposal: a second person approves it.', 'you'); return; }
          this.soloAsk(`Approve your own ${x.kind}/${x.name}`, String(x.name), async (confirm, totp) => {
            await this.remote.call('POST', `/api/settings/proposals/${id}/approve`, { solo: true, confirm, totp });
            this.detail = null;
            return `${x.kind}/${x.name} is in force (self-approved, solo owner)`;
          });
          return;
        }
        this.ask({ title: `Approve proposal #${id}: ${x.kind}/${x.name}`, text: [clean(x.why ?? ''), x.anyone ? 'The rules in force let anyone signed in apply it.' : `W1: you approve it as the second person (${clean(x.by)} proposed it).`], fields: [], ok: 'Approve',
          submit: async () => { await this.remote.call('POST', `/api/settings/proposals/${id}/approve`, {}); this.detail = null; return `#${id} ${x.kind}/${x.name} is in force`; } });
      } },
      { key: 'x', label: 'reject', run: () => this.ask({ title: `Reject proposal #${id}`, text: [`${x.kind}/${x.name}`], fields: [{ label: 'Why (needed: a reject needs a comment)', value: '', need: true }], ok: 'Reject',
        submit: async ([comment]) => { if (!comment) throw new Error('a rejection needs a comment'); await this.remote.call('POST', `/api/settings/proposals/${id}/reject`, { comment }); this.detail = null; return `#${id} rejected`; } }) },
    ];
    return {
      title: `Proposal #${id}: ${clean(x.kind)}/${clean(x.name)}`, actions, reload: () => this.proposalDetail(id),
      lines: (cols) => {
        const out = this.kv([['by', `${x.by} · ${ago(x.at, this.now())} ago`], ['why', x.why], ['rule', x.because], ['approval', x.anyone ? 'anyone signed in applies it' : own ? 'yours: a second person approves it (or you, as the solo owner)' : 'W1: a second person (you may)']], cols);
        if (x.changes?.length) { out.push('', p.fg('mute', 'Changes')); for (const c of x.changes) out.push(`  • ${clean(typeof c === 'string' ? c : c.text ?? JSON.stringify(c))}`); }
        out.push('', p.fg('mute', 'Diff'));
        // the server sends the diff as lines { op, text } (as the dashboard draws it); a plain text is read too
        const lines: string[] = Array.isArray(x.diff) ? x.diff.map((l: { op?: string; text?: string } | string) => (typeof l === 'string' ? l : `${l.op ?? ' '} ${l.text ?? ''}`)) : String(x.diff ?? '').split('\n');
        for (const l of lines) out.push(l.startsWith('+') ? p.fg('ok', clean(l)) : l.startsWith('-') ? p.fg('bad', clean(l)) : p.fg('mute', clean(l)));
        return out;
      },
    };
  }

  // ------------------------------------------------------------------ the kill switch
  /**
   * `!` on every screen (SPEC §11.0): stop everything in this workspace, with a reason; while it is on, the same key
   * turns it off. The server's rules stand: anyone signed in stops everything, only W1 approvers start again.
   */
  private killKey(): void {
    if (this.killed) {
      this.ask({ title: 'Turn the kill switch off?', tone: 'bad', ok: 'Turn off', fields: [],
        text: [`Stopped: ${clean(this.killed)}`, 'Commands run and credentials are minted again in this workspace.'],
        submit: async () => { const r = await this.remote.call<any>('POST', '/api/kill', { on: false }); this.killed = killedReason(r.killed); return 'The kill switch is off'; } });
      return;
    }
    this.ask({ title: 'Stop everything in this workspace?', tone: 'bad', ok: 'Stop everything',
      text: ['No command runs and no credential is minted until someone turns it off. Running steps stop now. Everything else stays: tasks, approvals, settings.'],
      fields: [{ label: 'Reason (needed, kept in the history)', value: '', need: true }],
      submit: async ([reason]) => {
        if (!reason) throw new Error('the kill switch needs a reason');
        const r = await this.remote.call<any>('POST', '/api/kill', { on: true, reason });
        this.killed = killedReason(r.killed) ?? reason;
        return 'The kill switch is on';
      } });
  }

  // ------------------------------------------------------------------ profiles
  /**
   * P: the work profiles this session may open (GET /api/profiles answers only those), what needs you in each; Up/Down,
   * Enter switches and keeps the screen in view, Esc closes. The session stays the one signed in to.
   */
  private async pickProfile(): Promise<void> {
    const list = await this.remote.call<any[]>('GET', '/api/profiles');
    const here = this.me?.workspace;
    const ps = (Array.isArray(list) ? list : []).filter((x) => x && typeof x.name === 'string' && /^[a-z0-9-]+$/.test(x.name));
    if (here && !ps.some((x) => x.name === here)) ps.unshift({ name: here, title: here });
    const cur = Math.max(0, ps.findIndex((x) => x.name === here));
    this.ask({
      title: 'Switch profile',
      text: ['Up/Down, Enter to switch (the screen stays), Esc to close.', ps.length < 2 ? 'Only profiles you are signed in to are listed: dop login <address>/w/<name> for another.' : 'Only profiles you are signed in to are listed.'],
      fields: [],
      choices: ps.map((x) => ({ label: `${x.name === here ? '● ' : '  '}${clean(x.title || x.name)} (${clean(x.name)})`, ...(x.need ? { note: `${Number(x.need)} need you` } : {}) })),
      choice: cur,
      ok: 'Switch',
      submit: async (_v, choice) => {
        const to = ps[choice ?? cur];
        if (!to || to.name === here) return;
        await this.switchProfile(to.name);
        return `Profile ${clean(to.title || to.name)}`;
      },
    });
  }

  /** Talk to another profile of the same dop: everything loads again there, the screen in view stays. */
  private async switchProfile(name: string): Promise<void> {
    // a quick answer that waits belongs to this profile: it is sent before the switch
    await this.quickFlush().catch(() => undefined);
    const was = this.remote.prefix;
    this.remote.prefix = `/w/${enc(name)}`;
    let me: any;
    try { me = await this.remote.call('GET', '/api/me'); } catch (e) { this.remote.prefix = was; throw e; }
    this.me = me;
    if (this.detail) { this.detail.close?.(); this.detail = null; }
    this.evAc.abort();
    this.evAc = new AbortController();
    this.audit = [];
    this.src = null;
    this.feedOpen.clear();
    this.killed = null;
    this.need = 0;
    this.kq = 0;
    this.quick = null;
    for (const [id] of SCREENS) this.st.set(id, { rows: [], sel: 0, top: 0, loaded: false, loading: false, stale: true, at: 0 });
    void this.load(this.cur);
    if (this.cur !== 'inbox') void this.load('inbox', true);
    if (this.o.live !== false) void this.events();
  }

  // ------------------------------------------------------------------ modal
  private ask(m: Omit<Modal, 'focus'>): void {
    this.modal = { ...m, focus: 0 };
    this.render();
  }

  private async submitModal(): Promise<void> {
    const m = this.modal!;
    if (m.busy) return;
    m.busy = true;
    m.error = undefined;
    this.render();
    try {
      const r = await m.submit(m.fields.map((f) => f.value.trim()), m.choice);
      // done: the sentence back is the result; a check that fails throws and keeps the form open
      if (this.modal === m) {
        this.modal = null;
        if (r) this.say(r, 'ok');
      }
      if (this.detail?.reload) { try { this.setDetail(await this.detail.reload(), true); } catch { this.detail = null; } }
      void this.load(this.cur, true);
      if (this.cur !== 'inbox') void this.load('inbox', true);
    } catch (e) {
      m.error = e instanceof SignInNeeded ? `${e.message} — dop login` : (e as Error).message;
    } finally { m.busy = false; this.render(); }
  }

  // ------------------------------------------------------------------ keys
  private setDetail(d: Detail, keepScroll = false): void {
    const top = keepScroll && this.detail ? this.detail.top : 0;
    if (this.detail && this.detail.close && this.detail.close !== d.close && !keepScroll) this.detail.close();
    this.detail = { ...d, top };
    this.render();
  }

  private closeDetail(): void {
    this.detail?.close?.();
    this.detail = null;
    void this.load(this.cur, true);
    this.render();
  }

  private onKeys(keys: Key[]): void {
    clearTimeout(this.escT);
    if (this.keys.waiting) this.escT = setTimeout(() => this.onKeys(this.keys.flush()), 40);
    for (const k of keys) this.onKey(k);
    this.render();
  }

  private onKey(k: Key): void {
    if (k.name === 'ctrl-c') { this.quit(0); return; }
    if (k.name === 'ctrl-l') { this.scr.redraw(); return; }
    if (this.modal) return this.modalKey(k);
    if (this.help) {
      // the help scrolls (↑ ↓ j k Space PgUp PgDn); any other key closes it
      const room = Math.max(1, this.scr.rows - 4);
      const max = Math.max(0, this.helpLines().length - room);
      const ch0 = k.name === 'char' ? k.ch : '';
      if (k.name === 'down' || ch0 === 'j') this.helpTop = Math.min(max, this.helpTop + 1);
      else if (k.name === 'up' || ch0 === 'k') this.helpTop = Math.max(0, this.helpTop - 1);
      else if (k.name === 'pgdn' || ch0 === ' ') { if (this.helpTop >= max) this.help = false; else this.helpTop = Math.min(max, this.helpTop + room); }
      else if (k.name === 'pgup') this.helpTop = Math.max(0, this.helpTop - room);
      else this.help = false;
      return;
    }
    if (this.searching) return this.searchKey(k);
    const ch = k.name === 'char' ? k.ch : undefined;
    if (ch === '!') { this.killKey(); return; }
    if (ch === 'P') { void this.pickProfile().catch((e) => this.fail(e)); return; }
    if (this.detail) {
      const a = ch ? this.detail.actions.find((x) => x.key === ch) : undefined;
      if (a) { void Promise.resolve(a.run()).catch((e) => this.fail(e)); return; }
      if (k.name === 'esc' || k.name === 'backspace' || k.name === 'left' || ch === 'h') { this.closeDetail(); return; }
      const d = this.detail;
      const rows = this.scr.rows - 5;
      const total = d.lines(this.scr.cols).length;
      const max = Math.max(0, total - rows);
      if (k.name === 'down' || ch === 'j') d.top = Math.min(max, d.top + 1);
      else if (k.name === 'up' || ch === 'k') d.top = Math.max(0, d.top - 1);
      else if (k.name === 'pgdn' || ch === ' ') d.top = Math.min(max, d.top + rows);
      else if (k.name === 'pgup') d.top = Math.max(0, d.top - rows);
      else if (k.name === 'home' || ch === 'g') d.top = 0;
      else if (k.name === 'end' || ch === 'G') d.top = max;
      else if (ch === 'q') this.quit(0);
      else if (ch === '?') { this.help = true; this.helpTop = 0; }
      else if (ch && /^[1-8]$/.test(ch)) { this.closeDetail(); this.go(SCREENS[Number(ch) - 1]![0]); }
      return;
    }
    if (ch === 'q') { this.quit(0); return; }
    if (ch === '?') { this.help = true; this.helpTop = 0; return; }
    // Knowledge: the numbers answer the question in view; ← → and Esc leave the screen
    if (this.cur === 'knowledge') {
      if (ch && this.quickKey(ch)) return;
      if (k.name === 'esc' && this.quick?.queue[0]) { this.go('inbox'); return; }
      if (ch === '/') return;
    }
    if (ch === '/') { this.searching = true; return; }
    if (ch && /^[1-8]$/.test(ch)) { this.go(SCREENS[Number(ch) - 1]![0]); return; }
    if (ch === 'i' && (this.cur === 'inbox' || this.cur === 'sources')) {
      this.numbers = !this.numbers;
      // kept for this person on the server, as the dashboard keeps its choices; a refusal changes nothing here
      void this.remote.call('PUT', '/api/me/prefs', { global: { 'tui.numbers': this.numbers } }).catch(() => undefined);
      return;
    }
    const at = this.visible(this.cur)[this.st.get(this.cur)!.sel];
    const act = ch && !at?.header ? at?.acts?.find((x) => x.key === ch) : undefined;
    if (act) { void Promise.resolve(act.run()).catch((e) => this.fail(e)); return; }
    if (k.name === 'right' && !this.detail) { this.go(SCREENS[(SCREENS.findIndex(([id]) => id === this.cur) + 1) % SCREENS.length]![0]); return; }
    if (k.name === 'left') { this.go(SCREENS[(SCREENS.findIndex(([id]) => id === this.cur) + SCREENS.length - 1) % SCREENS.length]![0]); return; }
    if (k.name === 'esc') { this.filter = ''; this.status = null; return; }
    if (ch === 'r') { void this.load(this.cur); return; }
    if (k.name === 'tab' && this.cur === 'fleet') { this.fleetTab = this.fleetTab === 'clusters' ? 'servers' : this.fleetTab === 'servers' ? 'findings' : 'clusters'; void this.load('fleet'); return; }
    const s = this.st.get(this.cur)!;
    const rows = this.visible(this.cur);
    const page = this.scr.rows - 5;
    if (k.name === 'down' || ch === 'j') s.sel = this.step(rows, s.sel, 1);
    else if (k.name === 'up' || ch === 'k') s.sel = this.step(rows, s.sel, -1);
    else if (k.name === 'pgdn' || ch === ' ') s.sel = this.step(rows, Math.min(rows.length - 1, s.sel + page) - 1, 1);
    else if (k.name === 'pgup') s.sel = this.step(rows, Math.max(0, s.sel - page) + 1, -1);
    else if (k.name === 'home' || ch === 'g') s.sel = this.step(rows, -1, 1);
    else if (k.name === 'end' || ch === 'G') s.sel = this.step(rows, rows.length, -1);
    else if (k.name === 'enter' || k.name === 'right') {
      const r = rows[s.sel];
      if (r?.go && !r.header) { this.go(r.go); return; }
      if (r?.toggle && !r.header) { r.toggle(); return; }
      if (r?.open) {
        this.say('opening…', 'mute');
        void Promise.resolve(r.open()).then((d) => { this.status = null; this.setDetail(d); }, (e) => this.fail(e));
      }
    }
  }

  private searchKey(k: Key): void {
    if (k.name === 'enter') { this.searching = false; return; }
    if (k.name === 'esc') { this.searching = false; this.filter = ''; return; }
    if (k.name === 'backspace') this.filter = this.filter.slice(0, -1);
    else if (k.name === 'ctrl-u') this.filter = '';
    else if (k.name === 'char') this.filter += k.ch;
    else if (k.name === 'paste') this.filter += clean(k.text).replace(/\n/g, ' ');
    const s = this.st.get(this.cur)!;
    s.sel = this.step(this.visible(this.cur), -1, 1);
  }

  private modalKey(k: Key): void {
    const m = this.modal!;
    if (m.busy) return;
    if (k.name === 'esc') { this.modal = null; return; }
    if (k.name === 'enter') {
      // Enter moves to the next field; on the last it sends (not while a needed field is empty)
      if (m.focus < m.fields.length - 1) { m.focus++; return; }
      const empty = m.fields.find((f) => f.need && !f.value.trim());
      if (empty) return;
      void this.submitModal();
      return;
    }
    if (m.choices && (k.name === 'up' || k.name === 'down')) { m.choice = Math.max(0, Math.min(m.choices.length - 1, (m.choice ?? 0) + (k.name === 'up' ? -1 : 1))); return; }
    if (k.name === 'tab' || k.name === 'down') { m.focus = m.fields.length ? (m.focus + 1) % m.fields.length : 0; return; }
    if (k.name === 'backtab' || k.name === 'up') { m.focus = m.fields.length ? (m.focus + m.fields.length - 1) % m.fields.length : 0; return; }
    const f = m.fields[m.focus];
    if (!f) { if (k.name === 'char' && (k.ch === 'y' || k.ch === 'Y')) void this.submitModal(); return; }
    if (k.name === 'backspace') f.value = [...f.value].slice(0, -1).join('');
    else if (k.name === 'ctrl-u') f.value = '';
    else if (k.name === 'char') f.value += k.ch;
    else if (k.name === 'paste') f.value += clean(k.text).replace(/\n/g, ' ');
    m.error = undefined;
  }

  private go(id: ScreenId): void {
    if (this.detail) this.closeDetail();
    // leaving the questions sends the answer that waits, as leaving the dashboard's page does
    if (this.cur === 'knowledge' && id !== 'knowledge') void this.quickFlush();
    this.cur = id;
    this.filter = '';
    const s = this.st.get(id)!;
    if (!s.loaded || s.stale || this.now() - s.at > 30_000) void this.load(id, s.loaded);
  }

  /** The rows of a screen that the search lets through (headers only without a search). */
  private visible(id: ScreenId): Row[] {
    const rows = this.st.get(id)!.rows;
    if (!this.filter) return rows;
    const q = this.filter.toLowerCase();
    return rows.filter((r) => !r.header && (r.plain + ' ' + r.text.replace(/\x1b\[[0-9;]*m/g, '')).toLowerCase().includes(q));
  }

  /** The next row in that direction that can be selected. */
  private step(rows: Row[], from: number, dir: 1 | -1): number {
    for (let i = from + dir; i >= 0 && i < rows.length; i += dir) if (!rows[i]!.header && (rows[i]!.open || rows[i]!.go)) return i;
    for (let i = from + dir; i >= 0 && i < rows.length; i += dir) if (!rows[i]!.header) return i;
    return Math.max(0, Math.min(rows.length - 1, from < 0 ? 0 : from >= rows.length ? rows.length - 1 : from));
  }

  // ------------------------------------------------------------------ drawing
  private render(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.frame(); }, 16);
  }

  /** The frame as lines (also for tests and screenshots). */
  lines(): string[] {
    const p = this.p;
    const cols = this.scr.cols;
    const rows = this.scr.rows;
    const out: string[] = [];
    const who = this.me ? clean(this.me.workspace) : 'signing in…';
    const host = this.remote.url.replace(/^https?:\/\//, '');
    const dot = this.o.live === false ? '' : this.live ? ' ● live' : ` ○ ${this.liveWhy || 'offline'}`;
    const left = ` dop  ${who}`;
    const right = `${host}${dot} `;
    // production: a red "PROD n" (amber "STG n" for staging only) before the address, while anything is wrong
    const badge = this.prod?.status === 'red' ? ` PROD ${this.prod.count} ` : this.prod?.status === 'amber' ? ` STG ${this.prod.staging} ` : '';
    if (!badge) out.push(p.bar(fit(`${left}${' '.repeat(Math.max(1, cols - width(left) - width(right)))}${right}`, cols)));
    else {
      const red = this.prod!.status === 'red';
      const b = p.depth === 0 ? p.bold(p.rev(badge)) : `${red ? '\x1b[1;97;41m' : '\x1b[1;30;43m'}${badge}\x1b[0m`;
      out.push(fit(`${p.bar(`${left}${' '.repeat(Math.max(1, cols - width(left) - width(badge) - 1 - width(right)))}`)}${b}${p.bar(` ${right}`)}`, cols));
    }
    out.push(SCREENS.map(([id, label], i) => {
      const n = id === 'inbox' && this.need ? ` ${this.need}` : id === 'knowledge' && this.kq ? ` ${this.kq}` : '';
      const t = ` ${i + 1} ${label}${n} `;
      return id === this.cur ? p.bold(p.rev(t)) : `${p.fg('pri', ` ${i + 1}`)}${p.fg('mute', ` ${label}`)}${n ? p.fg('you', n) : ''} `;
    }).join(''));
    // the kill switch: a banner on every screen while it is on, with the key that turns it off
    if (this.killed) {
      const key = '  ! turn off';
      let t = ` ■ Everything is stopped: ${clean(this.killed)}. No command runs, no credential is minted.`;
      if (width(t) + width(key) > cols) t = ` ■ Everything is stopped: ${clean(this.killed)}`;
      out.push(p.bold(p.fg('bad', `${fit(t, Math.min(width(t), cols - width(key)), false)}${key}`)));
    }
    const bodyRows = rows - out.length - 1;
    let body: string[];
    if (this.help) {
      const all = this.helpLines();
      this.helpTop = Math.min(this.helpTop, Math.max(0, all.length - bodyRows));
      body = all.slice(this.helpTop, this.helpTop + bodyRows);
    }
    else if (this.detail) {
      const d = this.detail;
      const all = d.lines(cols);
      const room = bodyRows - 1;
      if (d.follow && d.top >= Math.max(0, all.length - room) - 1) d.top = Math.max(0, all.length - room);
      body = [p.bold(fit(d.title, cols)), ...all.slice(d.top, d.top + room)];
    } else body = this.listLines(bodyRows);
    while (body.length < bodyRows) body.push('');
    out.push(...body.slice(0, bodyRows));
    out.push(this.footer());
    if (this.modal) this.overlay(out, this.modal);
    return this.g.text === 'ascii' ? out.map(asciify) : out;
  }

  private listLines(n: number): string[] {
    const p = this.p;
    const s = this.st.get(this.cur)!;
    if (s.error && !s.rows.length) return ['', p.fg('bad', ` ${s.error}`), '', p.fg('mute', ' r: try again')];
    if (!s.loaded) return ['', p.fg('mute', ' loading…')];
    const rows = this.visible(this.cur);
    if (!rows.length) return ['', p.fg('mute', this.filter ? ` nothing matches "${this.filter}"` : ' empty')];
    // a row drawn as several lines (the Inbox header) takes their room
    const drawn = new Map<Row, string[]>();
    for (const r of rows) if (r.draw) { const d = r.draw(this.scr.cols); drawn.set(r, Array.isArray(d) ? d : [d]); }
    n = Math.max(1, n - [...drawn.values()].reduce((a, l) => a + l.length - 1, 0));
    if (s.sel >= rows.length) s.sel = rows.length - 1;
    if (s.sel < s.top) s.top = s.sel;
    if (s.sel >= s.top + n) s.top = s.sel - n + 1;
    if (s.top > Math.max(0, rows.length - n)) s.top = Math.max(0, rows.length - n);
    return rows.slice(s.top, s.top + n).flatMap((r, i) => {
      const sel = s.top + i === s.sel && !r.header;
      if (drawn.has(r)) return drawn.get(r)!.map((l) => (l ? ` ${l}` : ''));
      return [sel ? p.rev(fit(` ${r.text.replace(/\x1b\[[0-9;]*m/g, '')}`, this.scr.cols)) : ` ${r.text}`];
    });
  }

  private footer(): string {
    const p = this.p;
    if (this.searching) return `${p.fg('pri', '/')}${this.filter}${p.rev(' ')}  ${p.fg('mute', 'Enter keep · Esc clear')}`;
    if (this.help) return ` ${p.fg('mute', `${this.helpLines().length > this.scr.rows - 4 ? '↑↓ Space scroll · ' : ''}any other key closes the help`)}`;
    const s = this.st.get(this.cur)!;
    if (this.status && this.now() - this.status.at < 8000) return p.fg(this.status.tone, ` ${this.status.text}`);
    if (this.detail) {
      const acts = this.detail.actions.map((a) => `${p.bold(a.key)} ${a.label}`).join(p.fg('mute', ' · '));
      return ` ${acts}${acts ? p.fg('mute', ' · ') : ''}${p.fg('mute', `↑↓ scroll · Esc back · ${this.killed ? '! turn off' : '! stop all'} · q quit`)}`;
    }
    if (this.cur === 'knowledge' && this.quick?.queue[0]) {
      const n = quickOrder(this.quick.queue[0]).length;
      return ` ${p.fg('mute', `1-${n} answer · s skip · e edit in the web · u undo · ← → screens · Esc Inbox · ? help · q quit`)}`;
    }
    const at = this.visible(this.cur)[s.sel];
    const rowKeys = at && !at.header ? [...(at.toggle ? [`${p.bold('Enter')} ${at.unfolded ? 'fold' : 'details'}`] : []), ...(at.acts ?? []).map((a) => `${p.bold(a.key)} ${a.label}`)] : [];
    const where = s.error ? p.fg('bad', `${s.error} · `) : s.loading ? p.fg('mute', 'loading… · ') : '';
    const filt = this.filter ? `${p.fg('pri', `/${this.filter}`)} ${p.fg('mute', '(Esc clears) · ')}` : '';
    const own = rowKeys.length ? `${rowKeys.join(p.fg('mute', ' · '))}${p.fg('mute', ' · ')}` : '';
    const nums = this.cur === 'inbox' || this.cur === 'sources' ? ` · i ${this.numbers ? 'hide numbers' : 'numbers'}` : '';
    return ` ${where}${filt}${own}${p.fg('mute', `↑↓ move · ${rowKeys.length ? '' : 'Enter open · '}1-8 screens${this.cur === 'fleet' ? ' · Tab clusters/servers/findings' : ''}${nums} · / search${this.killed ? '' : ' · ! stop all'} · ? help · q quit`)}`;
  }

  private helpLines(): string[] {
    const p = this.p;
    const k = (key: string, what: string) => `   ${p.bold(p.fg('pri', key.padEnd(14)))} ${what}`;
    // who you are and the modes that apply: here only, not in the header (as the dashboard's person menu)
    const modes = [this.me?.solo?.on ? 'solo owner' : '', this.me?.approvals && this.me.approvals.twoPerson === false ? 'anyone approves' : ''].filter(Boolean);
    return [
      ...(this.me ? [` ${p.bold(clean(this.me.name))}${p.fg('mute', ` in ${clean(this.me.workspace)}${modes.length ? ` · ${modes.join(' · ')}` : ''}`)}`] : []),
      ...(this.o.context ? [` ${p.fg('mute', 'context')} ${p.bold(clean(this.o.context.name))}${p.fg('mute', ` · ${clean(this.o.context.url)} · another: dop use <name> (dop contexts)`)}`] : []),
      ...(this.me || this.o.context ? [''] : []),
      p.bold(' Keys'), '',
      k('1 … 8', 'Inbox · Our development · Tasks · Sources · Fleet · Proposals · Audit · Knowledge'),
      k('← →', 'previous / next screen'),
      k('↑ ↓  j k', 'move; PgUp PgDn Space a page; g G Home End first / last'),
      k('Enter', 'open the row'),
      k('Esc', 'back; clears the search'),
      k('/', 'search the screen (Enter keeps it, Esc clears it)'),
      k('Tab', 'Fleet: clusters, servers, findings'),
      k('m t x', 'a finding: mute (why, how long), ticket (in its service\'s repository), fix (a dop task); u unmutes'),
      k('r', 'load the screen again (it also follows live events)'),
      k('i', 'Inbox and Sources: the exact numbers next to the bars'),
      k('!', 'stop everything in this workspace (asks a reason); while stopped: turn it off'),
      k('P', 'switch profile: the profiles you are signed in to, what needs you there; the screen stays'),
      k('Ctrl-L', 'draw the whole screen again'),
      k('q  Ctrl-C', 'quit'),
      '', p.bold(' In an open row'), '',
      k('1 … 4', 'a decision: answer with that option'),
      k('t c o n', 'a decision: write an answer · change it · reopen · not needed'),
      k('a x', 'an approval or a proposal: approve · reject (asks why: a reject needs a comment)'),
      k('s r', 'a task: stop · retry the blocked step'),
      k('Enter  o', 'Sources: unfold a feed · turn it on or off (with a reason)'),
      '', p.bold(' Knowledge (8): quick answers'), '',
      k('1 … 9', 'answer the question with that answer (sent after 10 s); the recommended one is first'),
      k('s e u', 'skip for 7 days · edit the item in the web (the address is shown) · undo the last answer'),
      k('← →  Esc', 'other screens · back to the Inbox (the answer that waits is sent)'),
      '', p.fg('mute', ' Everything here is done as you, with the same rules as the dashboard. Your own W1 change (solo owner)'),
      p.fg('mute', ' needs the typed name and a fresh one-time code. End this terminal in Settings → Access → Devices & sessions, or: dop logout.'),
      '', p.fg('mute', ' ↑ ↓ and Space scroll this help; any other key closes it.'),
    ];
  }

  private overlay(out: string[], m: Modal): void {
    const p = this.p;
    const cols = this.scr.cols;
    const w = Math.min(cols - 4, 76);
    const inner = w - 4;
    const box: string[] = [];
    box.push(...wrap(m.title, inner).map((l) => p.bold(m.tone ? p.fg(m.tone, l) : l)), '');
    for (const t of m.text) if (t) box.push(...wrap(t, inner));
    if (m.text.some(Boolean)) box.push('');
    if (m.choices) {
      m.choices.forEach((c, i) => box.push(i === m.choice ? p.rev(fit(`▸ ${i + 1} ${c.label}${c.note ? `  (${c.note})` : ''}`, inner)) : `  ${i + 1} ${c.label}${c.note ? p.fg('ok', `  (${c.note})`) : ''}`));
      box.push('');
    }
    m.fields.forEach((f, i) => {
      const shown = f.mask ? '•'.repeat([...f.value].length) : f.value;
      const cur = i === m.focus ? p.rev(' ') : '';
      box.push(`${p.fg(i === m.focus ? 'pri' : 'mute', f.label)}${f.hint ? p.fg('mute', ` (${f.hint})`) : ''}`);
      box.push(`${i === m.focus ? p.fg('pri', '› ') : '  '}${fit(shown, inner - 4, false)}${cur}`);
    });
    if (m.error) box.push('', ...wrap(m.error, inner).map((l) => p.fg('bad', l)));
    // a needed field that is empty: the send key stays off, as the dashboard's button does
    const off = m.fields.some((f) => f.need && !f.value.trim());
    box.push('', p.fg('mute', m.busy ? 'sending…' : `${off ? `${m.ok} stays off until "${m.fields.find((f) => f.need && !f.value.trim())!.label.replace(/ \(.*$/, '')}" has text` : `Enter ${m.fields.length ? (m.fields.length > 1 ? 'next / ' : '') : ''}${m.ok.toLowerCase()}${m.fields.length ? '' : ' (or y)'}`} · ${m.choices ? '↑↓ choose · ' : ''}${m.fields.length > 1 ? 'Tab field · ' : ''}Esc cancel`));
    const top = Math.max(2, Math.floor((out.length - box.length - 2) / 2));
    const left = Math.max(0, Math.floor((cols - w) / 2));
    const pad = ' '.repeat(left);
    const edge = (s: string) => p.fg(m.tone ?? 'pri', s);
    out[top] = pad + edge(`╭${'─'.repeat(w - 2)}╮`);
    box.forEach((l, i) => { if (top + 1 + i < out.length - 1) out[top + 1 + i] = `${pad}${edge('│')} ${fit(l, inner)} ${edge('│')}`; });
    const end = Math.min(out.length - 2, top + 1 + box.length);
    out[end] = pad + edge(`╰${'─'.repeat(w - 2)}╯`);
  }

  private frame(): void {
    this.scr.draw(this.lines());
    this.frames++;
  }
}
