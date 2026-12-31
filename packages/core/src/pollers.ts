/**
 * Pollers (SPEC §11.1): the code-only components that talk to services through their APIs without the model. Ticket
 * intakes and comment readers (Jira, Linear, Gitea), Slack sorting, watches, reads of the other operators, the flow scan
 * and the credential checks. What they settle never reaches the model; that is where the token budget is saved.
 *
 * Every component registers itself once (`register`) and reports every run (`report`). Counters are kept per UTC day in
 * the state store, so a restart keeps today's numbers. A new component (an Alertmanager source, say) needs one
 * `register` and one `report` call: the API and the dashboard list it by themselves.
 */
import type { PollerBucket, PollerRunRow, StateStore } from '@devops-operator/state';
import { makeRedactor, type Redactor } from './redact.js';
import type { Usage } from './model.js';

export type PollerKind = 'intake' | 'comments' | 'filter' | 'watch' | 'operator-read' | 'scan' | 'probe' | 'sync';

/**
 * Tokens a model would have spent for the same work, per look and per item settled by code. ESTIMATES, not measurements:
 * sized from the prompts core sends today (slack-filter.ts, the triage prompt), rounded down so the saving is never
 * overstated. Change them here only; the API and the dashboard show them next to every number they produce.
 * - look: one agent turn that calls a tool to look at a tracker or an API and reads an empty or unchanged answer. A
 *   turn resends at least the system prompt and the tool schemas, about 1,500 tokens with a small prompt.
 * - ticket: a ticket's summary and description read and judged "already taken" (median ticket about 600 tokens, plus
 *   the instruction and the answer).
 * - comment: a tracker comment read and judged "core's own or seen already" (short comments, about 300).
 * - message: one Slack message sorted by the small model in a batch of ten: a tenth of the sorting prompt and schema
 *   (about 400 tokens each), the message (cut to 500 characters, about 125 tokens) and its answer.
 * - check: one look at CI checks, a ticket status, an HTTP or DNS answer by an agent waiting in a loop: one turn that
 *   resends the task's context, at least 2,000 tokens.
 * - object: one Kubernetes object of another operator summarised for the model (about 150 tokens as compact JSON).
 * - credential: one credential test made by a model through a tool call (about 300).
 * - task: one ticket's history read by a model looking for bottlenecks (about 120 tokens a ticket in compact form).
 * - none: work no model would do (copying a credential into a Secret): nothing is counted as saved.
 */
export const TOKEN_ESTIMATES = {
  look: 1500,
  ticket: 800,
  comment: 300,
  message: 200,
  check: 2000,
  object: 150,
  credential: 300,
  task: 120,
  none: 0,
} as const;
export type EstimateKey = keyof typeof TOKEN_ESTIMATES;

/** One call a component makes to its service, for people: `GET /rest/api/3/issue/{key}?fields=status`. */
export interface PollerCall {
  /** GET, POST, WebSocket, DNS, SQL… */
  method: string;
  /** Path template with {placeholders}; never a real host or token. */
  path: string;
  /** When or why it is made, in a few words. */
  note?: string;
}

/** One wait of a watch, as its detail page lists it. */
export interface PollerWait {
  id: number;
  task: string;
  step: string | null;
  /** What it waits on, in words: `acme/infra#812 checks`, `PLAT-101 to Done`. */
  what: string;
  status: string;
  since: number;
  nextAt: number;
  deadline: number;
  attempts: number;
  errors: number;
  ended: number | null;
  /** The last thing the probe said (an ended wait: how it ended). */
  summary: string | null;
}

export interface PollerDef {
  /** Stable id, e.g. `intake:jira:platform-jira`, `watch:github-checks`, `source:skt-staging`. */
  id: string;
  /** Components of one group are replaced together (`replaceGroup`): intakes, sources, Slack. */
  group?: string;
  name: string;
  /** The service it talks to: Jira, Slack, GitHub, Kubernetes API… */
  service: string;
  kind: PollerKind;
  /** What one item is, for people: ticket, comment, message, check, object. */
  unit: string;
  /** How often it runs; null: on every loop tick, or when pushed. */
  everyMs?: number | null;
  /** Said instead of the interval when it is not a plain one ("pushed by Slack", "30 s to 5 min backoff"). */
  every?: string;
  /** Where it is set up in the dashboard. */
  link?: { href: string; label: string };
  /** On or off, and why (off in Settings, no connection, nothing to read). */
  state?: () => { on: boolean; why?: string; warn?: boolean };
  /** Saved per run and per item settled by code (keys of TOKEN_ESTIMATES). */
  perRun?: EstimateKey;
  perItem: EstimateKey;
  /** The `what` of the model.usage rows of calls this component makes itself (Slack sorting); none for most. */
  usage?: string;
  /** What it does, in plain words, for its detail page. */
  does?: string;
  /** Why that saves tokens: what a model would have done instead. */
  saves?: string;
  /** The calls it makes to its service, in the order it makes them. */
  calls?: PollerCall[];
  /** Watches: the waits of this kind now, and the last ones that ended. */
  waits?: () => { active: PollerWait[]; ended: PollerWait[] };
  /**
   * Run now (SPEC §11.1.2): make it due at once in core (the loop that runs it is woken by `onRun`). A string: why it
   * cannot run now (nothing to read), nothing is asked. Unset: it cannot be run on demand (pushed to core, or it runs
   * on every loop tick anyway).
   */
  runNow?: () => string | void;
  /** Without runNow: why it cannot be run on demand, in words (default: by `every`, pushed or every loop tick). */
  noRunNow?: string;
  /** With runNow: why it cannot run just now (nothing to read), or undefined; the row's button is off then. */
  runNowBlocked?: () => string | undefined;
}

export interface PollerRun {
  ok: boolean;
  /** Shown in the dashboard: redacted and cut to 300 characters here. */
  error?: string;
  /** Items read from the service in this run. */
  read?: number;
  /** Items code settled: never shown to the model. */
  byCode?: number;
  /** Items handed on to a model (a new ticket to triage, a comment that wakes a task, a watch that ended). */
  byModel?: number;
  /** False: items pushed between two looks, not a run of its own. */
  count?: boolean;
  /** How long the run took. */
  ms?: number;
}

export interface PollerRow {
  id: string;
  name: string;
  service: string;
  kind: PollerKind;
  unit: string;
  on: boolean;
  why: string | null;
  /** On, but something looks wrong without being an error (a pushed source that has not heard from its sender for long). */
  warn: boolean;
  everyMs: number | null;
  every: string | null;
  link: { href: string; label: string } | null;
  last: { at: number; ok: boolean; read: number; error: string | null } | null;
  today: { runs: number; errors: number; read: number; byCode: number; byModel: number; tokens: number; saved: number };
  /**
   * Intakes only: what a person means by "tickets". `today.read` adds up every open ticket of every look (two open
   * tickets looked at once a minute make thousands a day), so the pages show these instead: `open` the tickets its last
   * good look found (null before one), `newToday` the tickets seen for the first time today (each one is taken once:
   * the dedup of the intake hands a key on only the first time, so the day's handed-on count is a count of distinct keys).
   */
  tickets?: { open: number | null; newToday: number };
  estimate: { perRun: number; perItem: number };
  /** From the ring of its last runs (at most 50): the median time of a run (null when no run was timed) and when one last failed. */
  recent: { medianMs: number | null; timed: number; lastErrorAt: number | null };
  /** Where it runs: in core (inline) or in a poller pod, with that pod's last heartbeat (DOP_POLLERS=external). */
  where: { at: 'inline' | 'pod'; pod?: string; beat?: number; note?: string };
  /** When it looks next by its interval (its last look + its interval); null without an interval or a look. */
  next: number | null;
  /** Run now (SPEC §11.1.2): may it be asked now, why not, and when it was last asked (this process). */
  run: { can: boolean; why: string | null; asked: number | null };
}

/** Run now is asked at most once in this many ms per poller (SPEC §11.1.2). */
export const RUN_NOW_GAP_MS = 30_000;

/** Run now refused: the HTTP status and the reason in words; `retryAfterS` for a request inside the gap. */
export class RunRefused extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterS?: number) { super(message); }
}

/** What Run now answers: when it was asked and who runs it now. */
export interface RunAsked { poller: string; name: string; at: number; where: PollerRow['where']; said: string }

/** The poller pods core knows (DOP_POLLERS=external), for the Pollers page. */
export interface PollerPods {
  mode: 'inline' | 'external';
  pods: { pod: string; groups: string[]; only: string[]; at: number; first: number; silent: boolean; version?: string }[];
  /** Per group: who runs it, and why core runs it itself when it does. */
  groups: { group: string; at: 'inline' | 'pod'; pod?: string; beat?: number; fallback: boolean; note?: string }[];
}

export type PollerRange = '24h' | '14d' | '30d';
export const POLLER_RANGES: PollerRange[] = ['24h', '14d', '30d'];

/** One number per bucket, oldest first. `saved` is the estimate of TOKEN_ESTIMATES. */
export interface PollerSeries { runs: number[]; errors: number[]; read: number[]; byCode: number[]; byModel: number[]; saved: number[] }

export interface PollerHistory {
  range: PollerRange;
  /** 24h: hours (kept 7 days); 14d and 30d: UTC days (kept 90 days). */
  step: 'hour' | 'day';
  /** Start of every bucket in ms, oldest first; the last one is the current hour or day. */
  at: number[];
  total: PollerSeries;
  /** Components that ran in the range, also one that is gone since (by its id). */
  components: Record<string, PollerSeries>;
}

export interface PollersView {
  day: string;
  total: { byCode: number; byModel: number; tokens: number; saved: number };
  components: PollerRow[];
  estimates: Record<EstimateKey, number>;
  history: PollerHistory;
  /** Every watch that waits now, of all kinds (`component`: its watch component). */
  waits: (PollerWait & { component: string })[];
  /** Where the pollers run: inline, or the poller pods and their heartbeats. */
  placement: PollerPods;
}

export interface PollerDetail {
  component: PollerRow & { group: string | null; does: string | null; saves: string | null; calls: PollerCall[] };
  history: Omit<PollerHistory, 'components'>;
  /** The last runs, newest first (at most 50 are kept). */
  runs: PollerRunRow[];
  /** Watch components only. */
  waits?: { active: PollerWait[]; ended: PollerWait[] };
}

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** The registry every code-only component reports to. One per profile. */
export class Pollers {
  private readonly defs = new Map<string, PollerDef>();
  private readonly redact: Redactor;
  private readonly now: () => number;

  /** Run now: when each poller was last asked (this process; the audit keeps every request). */
  private readonly asked = new Map<string, number>();
  private readonly runHooks: ((id: string) => void)[] = [];

  constructor(private readonly o: { store: StateStore; now?: () => number; redact?: Redactor; workspace?: string }) {
    this.redact = o.redact ?? makeRedactor();
    this.now = o.now ?? Date.now;
  }

  /** Add or replace a component's description. */
  register(def: PollerDef): void { this.defs.set(def.id, def); }

  private where?: { of: (d: PollerDef) => PollerRow['where']; pods: () => PollerPods };
  /** The poller hub (DOP_POLLERS=external) tells where every component runs. */
  placedBy(w: { of: (d: PollerDef) => PollerRow['where']; pods: () => PollerPods }): void { this.where = w; }

  /** The components of a group are now these: those gone (a deleted intake) leave the list. */
  replaceGroup(group: string, defs: Omit<PollerDef, 'group'>[]): void {
    for (const [id, d] of this.defs) if (d.group === group) this.defs.delete(id);
    for (const d of defs) this.defs.set(d.id, { ...d, group });
  }

  has(id: string): boolean { return this.defs.has(id); }

  /** Told of every Run now that was taken: the loop that runs the poller wakes, the poller hub hands it to its pod. */
  onRun(fn: (id: string) => void): void { this.runHooks.push(fn); }

  /** Why a component cannot be run now, or undefined when it can (the gap is checked by `run`). */
  private cannot(d: PollerDef): string | undefined {
    if (!d.runNow) return d.noRunNow ?? (d.every && /pushed/i.test(d.every) ? `it is pushed to dop (${d.every}): there is nothing to ask` : 'it runs on every loop tick: there is nothing to run sooner');
    const st = safeState(d);
    if (!st.on) return `it is off${st.why ? `: ${st.why}` : ''}`;
    try { return d.runNowBlocked?.(); } catch { return undefined; }
  }

  /** When this poller was last asked to run: this process, else the audit (a restart within the gap). */
  private lastAsked(id: string, now: number): number | undefined {
    const had = this.asked.get(id);
    if (had !== undefined) return had;
    try {
      const r = this.o.store.auditOf(['pollers.run'], { sinceMs: now - RUN_NOW_GAP_MS }).filter((x) => (x.data as { poller?: string } | undefined)?.poller === id).pop();
      if (r) { this.asked.set(id, r.at); return r.at; }
    } catch { /* no audit: the gap holds for this process only */ }
    return undefined;
  }

  /**
   * Run now (SPEC §11.1.2): the poller is made due at once, its loop (or its poller pod, at its next heartbeat) runs it,
   * and the request is in the audit (`pollers.run`). Refused (RunRefused) for an unknown poller (404), one that cannot
   * run now (409), and inside the gap of RUN_NOW_GAP_MS after the last request (429). Who may ask is the API's.
   */
  run(id: string, by: string): RunAsked {
    const d = this.defs.get(id);
    if (!d) throw new RunRefused(404, `no poller ${id}`);
    const no = this.cannot(d);
    if (no) throw new RunRefused(409, `${d.name} cannot be run now: ${no}`);
    const now = this.now();
    const last = this.lastAsked(id, now);
    if (last !== undefined && now - last < RUN_NOW_GAP_MS) {
      const left = Math.ceil((RUN_NOW_GAP_MS - (now - last)) / 1000);
      throw new RunRefused(429, `${d.name} was asked to run ${Math.max(1, Math.round((now - last) / 1000))} s ago: once in ${RUN_NOW_GAP_MS / 1000} s, again in ${left} s`, left);
    }
    let why: string | void;
    try { why = d.runNow!(); } catch (e) { why = (e as Error).message; }
    if (typeof why === 'string' && why) throw new RunRefused(409, `${d.name} cannot be run now: ${why}`);
    this.asked.set(id, now);
    const where = this.where?.of(d) ?? { at: 'inline' as const };
    try { this.o.store.audit({ actor: by, kind: 'pollers.run', data: { poller: id, where: where.at === 'pod' ? `pod:${where.pod}` : 'core', ...(this.o.workspace ? { workspace: this.o.workspace } : {}) } }); } catch { /* the store is closing */ }
    for (const f of this.runHooks) { try { f(id); } catch { /* one hook never stops the others */ } }
    const said = where.at === 'pod' ? `poller pod ${where.pod} runs it at its next heartbeat` : 'core runs it now';
    return { poller: id, name: d.name, at: now, where, said };
  }

  /** One run. Never throws: counting must not stop the work it counts. */
  report(id: string, r: PollerRun): void {
    try {
      const error = r.ok ? undefined : this.redact(r.error ?? 'failed').replace(/\s+/g, ' ').slice(0, 300);
      this.o.store.addPollerRun({ component: id, ok: r.ok, ...(error ? { error } : {}), read: r.read ?? 0, byCode: r.byCode ?? 0, byModel: r.byModel ?? 0, at: this.now(), ...(r.count === false ? { count: false } : {}), ...(r.ms !== undefined ? { ms: r.ms } : {}) });
    } catch { /* the store is closing */ }
  }

  view(range: PollerRange = '14d'): PollersView {
    const { day, rows } = this.rows();
    const total = rows.reduce((x, r) => ({ byCode: x.byCode + r.today.byCode, byModel: x.byModel + r.today.byModel, tokens: x.tokens + r.today.tokens, saved: x.saved + r.today.saved }), { byCode: 0, byModel: 0, tokens: 0, saved: 0 });
    const waits: PollersView['waits'] = [];
    for (const d of this.defs.values()) for (const w of safeWaits(d)?.active ?? []) waits.push({ ...w, component: d.id });
    waits.sort((a, b) => a.nextAt - b.nextAt);
    return { day, total, components: rows, estimates: { ...TOKEN_ESTIMATES }, history: this.history(range), waits, placement: this.where?.pods() ?? { mode: 'inline', pods: [], groups: [] } };
  }

  /** One component for its page: what it does and calls, its history, its last runs, and the waits of a watch. */
  detail(id: string, range: PollerRange = '14d'): PollerDetail | undefined {
    const d = this.defs.get(id);
    if (!d) return undefined;
    const row = this.rows().rows.find((r) => r.id === id)!;
    const h = this.history(range, id);
    const waits = safeWaits(d);
    return {
      component: { ...row, group: d.group ?? null, does: d.does ?? null, saves: d.saves ?? null, calls: d.calls ?? [] },
      history: { range: h.range, step: h.step, at: h.at, total: h.total },
      runs: this.o.store.pollerRuns(id),
      ...(waits ? { waits } : {}),
    };
  }

  /** Counters per hour (24h) or per UTC day (14d, 30d), per component and in total, with the estimated saving. */
  history(range: PollerRange, component?: string): PollerHistory {
    const now = this.now();
    const step = range === '24h' ? 'hour' : 'day';
    const n = range === '24h' ? 24 : range === '14d' ? 14 : 30;
    const size = step === 'hour' ? HOUR : DAY;
    const last = now - (now % size);
    const at = Array.from({ length: n }, (_, i) => last - (n - 1 - i) * size);
    const empty = (): PollerSeries => ({ runs: Array(n).fill(0), errors: Array(n).fill(0), read: Array(n).fill(0), byCode: Array(n).fill(0), byModel: Array(n).fill(0), saved: Array(n).fill(0) });
    const total = empty();
    const components: Record<string, PollerSeries> = {};
    const buckets: PollerBucket[] = this.o.store.pollerSeries({ from: at[0]!, step, ...(component ? { component } : {}) });
    for (const b of buckets) {
      const i = Math.floor((b.at - at[0]!) / size);
      if (i < 0 || i >= n) continue;
      const d = this.defs.get(b.component);
      const saved = d ? savedTokens(d, b) : 0; // a component that is gone: its estimates are not known any more
      const c = (components[b.component] ??= empty());
      for (const s of [c, total]) {
        s.runs[i]! += b.runs; s.errors[i]! += b.errors; s.read[i]! += b.read; s.byCode[i]! += b.byCode; s.byModel[i]! += b.byModel; s.saved[i]! += saved;
      }
    }
    return { range, step, at, total, components };
  }

  private rows(): { day: string; rows: PollerRow[] } {
    const now = this.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const stats = new Map(this.o.store.pollerStats(day).map((s) => [s.component, s]));
    // model tokens of today by the `what` of their rows: only components that call a model themselves have any
    const from = new Date(now).setUTCHours(0, 0, 0, 0);
    const usage = new Map<string, number>();
    for (const r of this.o.store.auditOf(['model.usage'], { sinceMs: from })) {
      const d = r.data as Partial<Usage> & { what?: string };
      if (!d.what) continue;
      usage.set(d.what, (usage.get(d.what) ?? 0) + (d.inputTokens ?? 0) + (d.cacheReadTokens ?? 0) + (d.cacheWriteTokens ?? 0) + (d.outputTokens ?? 0));
    }
    const defs = [...this.defs.values()];
    const rows: PollerRow[] = defs.map((d) => {
      const s = stats.get(d.id);
      const t = s?.today ?? { runs: 0, errors: 0, read: 0, byCode: 0, byModel: 0 };
      const st = d.state?.() ?? { on: true };
      const perRun = TOKEN_ESTIMATES[d.perRun ?? 'none'];
      const perItem = TOKEN_ESTIMATES[d.perItem];
      // tokens of a `what` shared by several components (two Slack intakes) are split by what each handed on
      let tokens = 0;
      if (d.usage && usage.get(d.usage)) {
        const peers = defs.filter((x) => x.usage === d.usage);
        const handed = peers.reduce((n, x) => n + (stats.get(x.id)?.today.byModel ?? 0), 0);
        const share = handed ? t.byModel / handed : 1 / peers.length;
        tokens = Math.round(usage.get(d.usage)! * share);
      }
      const ring = this.o.store.pollerRuns(d.id);
      const good = d.kind === 'intake' ? ring.find((r) => r.ok && r.run !== false) : undefined;
      return {
        id: d.id, name: d.name, service: d.service, kind: d.kind, unit: d.unit,
        on: st.on, why: st.why ?? null, warn: st.warn === true, everyMs: d.everyMs ?? null, every: d.every ?? null, link: d.link ?? null,
        last: s ? { at: s.last.at, ok: s.last.ok, read: s.last.read, error: s.last.error ?? null } : null,
        today: { ...t, tokens, saved: savedTokens(d, t) },
        ...(d.kind === 'intake' ? { tickets: { open: good ? good.read : s && s.last.ok ? s.last.read : null, newToday: t.byModel } } : {}),
        estimate: { perRun, perItem },
        recent: recentOf(ring),
        where: this.where?.of(d) ?? { at: 'inline' },
        next: s && d.everyMs ? s.last.at + d.everyMs : null,
        run: (() => { const no = this.cannot(d); return { can: !no, why: no ?? null, asked: this.asked.get(d.id) ?? null }; })(),
      };
    });
    const order: PollerKind[] = ['intake', 'comments', 'filter', 'watch', 'operator-read', 'scan', 'probe', 'sync'];
    rows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.name.localeCompare(b.name));
    return { day, rows };
  }
}

/** The median run time and the last failure of a component's ring of runs (newest first). */
export function recentOf(runs: { at: number; ms?: number; ok: boolean; run?: boolean }[]): PollerRow['recent'] {
  const ms = runs.filter((r) => r.ms !== undefined && r.run !== false).map((r) => r.ms!).sort((a, b) => a - b);
  const m = ms.length;
  const fail = runs.find((r) => !r.ok);
  return { medianMs: m ? (m % 2 ? ms[(m - 1) / 2]! : Math.round((ms[m / 2 - 1]! + ms[m / 2]!) / 2)) : null, timed: m, lastErrorAt: fail ? fail.at : null };
}

/** A component's on or off; a state function that throws is taken as on (as before, without one). */
function safeState(d: PollerDef): { on: boolean; why?: string; warn?: boolean } {
  try { return d.state?.() ?? { on: true }; } catch { return { on: true }; }
}

/** The waits of a watch component; a failing store never breaks the page. */
function safeWaits(d: PollerDef): { active: PollerWait[]; ended: PollerWait[] } | undefined {
  if (!d.waits) return undefined;
  try { return d.waits(); } catch { return { active: [], ended: [] }; }
}

/** Tokens a model would have spent on what code did: runs × per-run estimate + items settled by code × per-item estimate. */
export function savedTokens(d: Pick<PollerDef, 'perRun' | 'perItem'>, t: { runs: number; byCode: number }): number {
  return t.runs * TOKEN_ESTIMATES[d.perRun ?? 'none'] + t.byCode * TOKEN_ESTIMATES[d.perItem];
}

/** The watch kinds as people name them, and the service each one asks. */
export const WATCH_NAMES: Record<string, [string, string]> = {
  'github-checks': ['CI checks', 'GitHub'],
  'jira-status': ['Ticket status', 'Jira'],
  http: ['HTTP answer', 'HTTP'],
  dns: ['DNS record', 'DNS'],
  until: ['Wait until a time', 'clock'],
  answer: ['A person\'s answer', 'people'],
};

/** Optional sink: components work the same without one (tests, CLI commands). */
export type PollerSink = Pick<Pollers, 'register' | 'replaceGroup' | 'report'> & Partial<Pick<Pollers, 'onRun'>>;
