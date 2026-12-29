/**
 * Watches (SPEC §5.12): waiting is done by code on a service API, never by a model in a loop.
 *
 * - A task agent calls `wait_for(kind, target, timeout)`; core stores a watch and the agent ends its turn.
 * - The scheduler polls due watches with backoff (30 s, 1, 2, 5 min), gated by the kill switch and a per-workspace
 *   probe quota, every call audited. Webhooks can end a watch early through `fire`.
 * - Every ending is reported: fired, failed, timeout and error. The task agent is woken with the short event only.
 */
import { resolve as dnsResolve } from 'node:dns/promises';
import type { StateStore, Watch, WatchStatus } from '@devops-operator/state';
import type { AgentTool } from './model.js';
import { WATCH_NAMES, type PollerCall, type PollerSink, type PollerWait } from './pollers.js';

export interface ProbeResult {
  /** pending: keep waiting; ok: the condition holds; failed: it can no longer hold (red CI, issue closed as Won't do). */
  state: 'pending' | 'ok' | 'failed';
  /** One plain line for people and for the woken agent. */
  summary: string;
  detail?: unknown;
}

export interface ProbeDeps {
  /** fetch with the workspace's short-lived credential for that service attached (SPEC §9.1). */
  fetch: (service: 'github' | 'jira' | 'http', url: string, init?: RequestInit) => Promise<Response>;
  resolve?: (name: string, rrtype: string) => Promise<string[]>;
  githubApi?: string;
  jiraBase?: string;
  signal?: AbortSignal;
  /** The watcher's clock (tests inject a fake one). */
  now?: () => number;
}

export interface Probe<S = Record<string, string>> {
  kind: string;
  /** Read the target the agent wrote; throw with a plain message when it cannot be read. */
  parse(target: string): S;
  describe(spec: S): string;
  check(spec: S, deps: ProbeDeps): Promise<ProbeResult>;
  /** For the Pollers page: what one look does, in plain words, and the calls it makes. */
  does?: string;
  calls?: PollerCall[];
}

async function json(res: Response, what: string): Promise<any> {
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
  return res.json();
}

const RED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);

/** All check runs of a pull request (or a commit) finished; failed as soon as one is red. Target: owner/repo#812 or owner/repo@sha. */
export const githubChecks: Probe<{ repo: string; pr?: string; sha?: string }> = {
  kind: 'github-checks',
  does: 'Looks at the CI checks of a pull request or a commit until all of them are finished; ends the wait as soon as one is red.',
  calls: [
    { method: 'GET', path: '/repos/{owner}/{repo}/pulls/{pr}', note: 'the head commit, when the target is a pull request' },
    { method: 'GET', path: '/repos/{owner}/{repo}/commits/{sha}/check-runs?per_page=100', note: 'every look' },
  ],
  parse(t) {
    const m = /^([\w.-]+\/[\w.-]+)(?:#(\d+)|@([0-9a-f]{7,40}))$/.exec(t.trim());
    if (!m) throw new Error('target must be owner/repo#<pr> or owner/repo@<sha>');
    return { repo: m[1]!, ...(m[2] ? { pr: m[2] } : {}), ...(m[3] ? { sha: m[3] } : {}) };
  },
  describe: (s) => `CI on ${s.repo}${s.pr ? ` PR ${s.pr}` : `@${s.sha!.slice(0, 7)}`}`,
  async check(s, d) {
    const api = d.githubApi ?? 'https://api.github.com';
    let sha = s.sha;
    if (s.pr) sha = (await json(await d.fetch('github', `${api}/repos/${s.repo}/pulls/${s.pr}`, { signal: d.signal }), 'pull request')).head.sha;
    const runs: { name: string; status: string; conclusion: string | null }[] =
      (await json(await d.fetch('github', `${api}/repos/${s.repo}/commits/${sha}/check-runs?per_page=100`, { signal: d.signal }), 'check runs')).check_runs;
    const red = runs.filter((r) => r.status === 'completed' && RED.has(r.conclusion ?? ''));
    if (red.length) return { state: 'failed', summary: `red CI: ${red.map((r) => r.name).join(', ')}`, detail: { sha, red: red.map((r) => r.name) } };
    const open = runs.filter((r) => r.status !== 'completed');
    if (!runs.length || open.length) return { state: 'pending', summary: runs.length ? `${runs.length - open.length}/${runs.length} checks finished` : 'no checks yet' };
    return { state: 'ok', summary: `CI green, ${runs.length}/${runs.length} checks`, detail: { sha } };
  },
};

/** A Jira issue reached a status. Target: PLAT-101=Done. Reaching another Done-category status fails the watch. */
export const jiraStatus: Probe<{ key: string; status: string }> = {
  kind: 'jira-status',
  does: 'Looks at the status of one Jira ticket until it reaches the status the agent asked for; another Done status ends the wait as failed.',
  calls: [{ method: 'GET', path: '/rest/api/3/issue/{key}?fields=status', note: 'every look' }],
  parse(t) {
    const m = /^([A-Z][A-Z0-9]+-\d+)\s*=\s*(.+)$/.exec(t.trim());
    if (!m) throw new Error('target must be KEY-123=<status name>');
    return { key: m[1]!, status: m[2]!.trim() };
  },
  describe: (s) => `${s.key} to ${s.status}`,
  async check(s, d) {
    if (!d.jiraBase) throw new Error('no Jira site for this workspace');
    const f = (await json(await d.fetch('jira', `${d.jiraBase}/rest/api/3/issue/${s.key}?fields=status`, { signal: d.signal }), 'issue')).fields.status;
    if (String(f.name).toLowerCase() === s.status.toLowerCase()) return { state: 'ok', summary: `${s.key} is ${f.name}` };
    if (f.statusCategory?.key === 'done') return { state: 'failed', summary: `${s.key} ended as ${f.name}, not ${s.status}` };
    return { state: 'pending', summary: `${s.key} is ${f.name}` };
  },
};

/** An HTTP endpoint answers with the expected status. Target: https://x/health [200]. */
export const httpStatus: Probe<{ url: string; code: string }> = {
  kind: 'http',
  does: 'Asks an HTTP endpoint until it answers with the expected status code (2xx when none is given); no answer yet keeps it waiting.',
  calls: [{ method: 'GET', path: '{url}', note: 'every look; redirects are not followed' }],
  parse(t) {
    const m = /^(https:\/\/\S+)(?:\s+(\d{3}))?$/.exec(t.trim());
    if (!m) throw new Error('target must be https://… optionally followed by a status code');
    return { url: m[1]!, code: m[2] ?? '2xx' };
  },
  describe: (s) => `${s.url} answers ${s.code}`,
  async check(s, d) {
    let res: Response;
    try { res = await d.fetch('http', s.url, { method: 'GET', redirect: 'manual', signal: d.signal }); } catch (e) { return { state: 'pending', summary: `no answer: ${(e as Error).message}` }; }
    const hit = s.code === '2xx' ? res.status >= 200 && res.status < 300 : String(res.status) === s.code;
    return { state: hit ? 'ok' : 'pending', summary: `${s.url} answered ${res.status}` };
  },
};

/** A DNS name resolves to a value. Target: status.acme.io CNAME edge.acme.net (type defaults to A). */
export const dnsRecord: Probe<{ name: string; type: string; value: string }> = {
  kind: 'dns',
  does: 'Resolves a DNS name until it has the expected value (A, AAAA, CNAME or TXT).',
  calls: [{ method: 'DNS', path: '{name} {type}', note: 'every look, through the resolver of the host' }],
  parse(t) {
    const p = t.trim().split(/\s+/);
    if (p.length === 2) return { name: p[0]!, type: 'A', value: p[1]! };
    if (p.length === 3 && /^(A|AAAA|CNAME|TXT)$/i.test(p[1]!)) return { name: p[0]!, type: p[1]!.toUpperCase(), value: p[2]! };
    throw new Error('target must be "<name> [A|AAAA|CNAME|TXT] <value>"');
  },
  describe: (s) => `${s.name} ${s.type} → ${s.value}`,
  async check(s, d) {
    const resolve = d.resolve ?? (async (n, t) => ((await dnsResolve(n, t)) as (string | string[])[]).flat().map(String));
    let got: string[] = [];
    try { got = await resolve(s.name, s.type); } catch { /* not there yet */ }
    const norm = (x: string) => x.toLowerCase().replace(/\.$/, '');
    return got.map(norm).includes(norm(s.value))
      ? { state: 'ok', summary: `${s.name} resolves to ${s.value}` }
      : { state: 'pending', summary: got.length ? `${s.name} resolves to ${got.join(', ')}` : `${s.name} does not resolve yet` };
  },
};

/** A point in time: used to park a task until the Claude quota window opens again. Target: an ISO time. */
export const untilTime: Probe<{ at: string }> = {
  kind: 'until',
  does: 'Waits until a point in time, e.g. until the model quota window opens again. It asks no service: only the clock.',
  calls: [],
  parse(t) {
    const ms = Date.parse(t.trim());
    if (Number.isNaN(ms)) throw new Error('target must be an ISO time, e.g. 2026-12-04T21:00:00Z');
    return { at: new Date(ms).toISOString() };
  },
  describe: (s) => `until ${s.at}`,
  async check(s, d) {
    return (d.now ?? Date.now)() >= Date.parse(s.at) ? { state: 'ok', summary: `it is ${s.at}` } : { state: 'pending', summary: `waiting until ${s.at}` };
  },
};

/**
 * A person's answer to a question of the task (SPEC §5.6.13): the answer in the dashboard fires the watch; nothing is
 * polled, it is looked at only at its deadline. Target: the id of the question (ask).
 */
export const personAnswer: Probe<{ ask: string }> = {
  kind: 'answer',
  does: 'Waits for a person to answer a question of the task in Needs you. It asks no service: the answer ends the wait.',
  calls: [],
  parse(t) {
    if (!/^\d{1,12}$/.test(t.trim())) throw new Error('target must be the id of a question');
    return { ask: t.trim() };
  },
  describe: (s) => `an answer to question ${s.ask}`,
  async check() { return { state: 'pending', summary: 'no answer yet' }; },
};

export const PROBES: Probe<any>[] = [githubChecks, jiraStatus, httpStatus, dnsRecord, untilTime, personAnswer];

/** A service a probe signs in to with a stored connection. */
export type WatchService = 'github' | 'jira';
/** The address of a service and the headers that sign in to it (only ever sent to that address). */
export interface WatchSignIn { base: string; headers: Record<string, string> }
/** The connection each probe kind signs in with; the others need none. */
export const PROBE_SERVICE: Record<string, WatchService> = { 'github-checks': 'github', 'jira-status': 'jira' };
/** Kinds core always looks at itself: they ask no service, only the clock. */
export const LOCAL_PROBES = new Set(['until', 'answer']);
/** Kinds the agent does not set with wait_for: core sets them itself. */
const CORE_KINDS = new Set(['until', 'answer']);

/** A wait a checks pod looks at once for core (SPEC §11.1.1): the target, and the sign-in of the one service it needs. */
export interface RemoteCheck {
  /** Its Pollers id, `watch:<kind>`. */
  id: string;
  watch: number;
  kind: string;
  spec: unknown;
  deadline: number;
  signIn?: WatchSignIn;
}

const origin = (u: string): string | undefined => { try { return new URL(u).origin; } catch { return undefined; } };

/**
 * Probe deps from a plain fetch and the sign-ins of the services: the headers of a sign-in go only to URLs under its own
 * origin, never to another host (an http watch on a URL the agent chose gets no token).
 */
export function signedDeps(signIn: Partial<Record<WatchService, WatchSignIn>>, f: (url: string, init?: RequestInit) => Promise<Response>, extra: Omit<Partial<ProbeDeps>, 'fetch'> = {}): ProbeDeps {
  return {
    ...extra,
    ...(signIn.github ? { githubApi: signIn.github.base.replace(/\/+$/, '') } : {}),
    ...(signIn.jira ? { jiraBase: signIn.jira.base.replace(/\/+$/, '') } : {}),
    fetch: (service, url, init) => {
      const s = service === 'http' ? undefined : signIn[service];
      if (!s || origin(url) !== origin(s.base)) return f(url, init);
      return f(url, { ...init, headers: { ...((init?.headers as Record<string, string> | undefined) ?? {}), ...s.headers } });
    },
  };
}

/** 30 s, 1, 2, then every 5 min. */
export const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
export const backoff = (attempt: number) => BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!;
const MAX_ERRORS = 5;

export interface WatchEvent {
  watch: number;
  task: string;
  step?: string;
  outcome: Exclude<WatchStatus, 'active'>;
  what: string;
  summary: string;
  waitedMs: number;
}

export function parseDuration(s: string | undefined, fallbackMs = 60 * 60_000, maxMs = 24 * 60 * 60_000): number {
  if (!s) return fallbackMs;
  const m = /^(\d+)\s*(s|m|h)$/.exec(s.trim());
  if (!m) throw new Error('timeout must look like 90s, 30m or 2h');
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h'];
  if (ms <= 0) throw new Error('timeout must be positive');
  return Math.min(ms, maxMs);
}

export interface WatcherOptions {
  store: StateStore;
  deps: ProbeDeps;
  /** Called for every ending: the coordinator decides what to wake. */
  notify: (e: WatchEvent) => void | Promise<void>;
  /** Kill switch and workspace checks; a refusal is an error ending, never a silent skip. */
  allow?: (w: Watch) => string | undefined;
  probes?: Probe<any>[];
  now?: () => number;
  maxActive?: number;
  /** Probe calls per minute for the workspace (token bucket in the quota table). */
  perMinute?: number;
  workspace?: string;
  /** The Pollers page: one component per watch kind; a look that keeps waiting is settled by code, an ending wakes the agent. */
  pollers?: PollerSink;
  /** The sign-in of a service from the profile's stored connection (none: the probe asks without one). */
  signIn?: (service: WatchService) => WatchSignIn | undefined | Promise<WatchSignIn | undefined>;
}

/** Who looks at the waits of a kind now: core, or a checks pod (DOP_POLLERS=external). */
export interface CheckPlacement { inline(group: 'checks', id: string): boolean }

/** The kept part of a pod's probe result: checked and capped as core takes it. */
export type CheckOutcome = ProbeResult | { error: string };

export class Watcher {
  private readonly probes: Map<string, Probe<any>>;
  private readonly now: () => number;
  private placed?: CheckPlacement;
  /** Waits handed to a checks pod: the pod, and until when the hand-over holds (then it may be handed out again). */
  private readonly leases = new Map<number, { pod: string; until: number }>();

  constructor(private readonly o: WatcherOptions) {
    this.probes = new Map((o.probes ?? PROBES).map((p) => [p.kind, p]));
    this.now = o.now ?? Date.now;
    for (const [kind, probe] of this.probes) {
      const [what, service] = WATCH_NAMES[kind] ?? [kind, kind];
      o.pollers?.register({
        id: `watch:${kind}`, name: `Watch: ${what}`, service, kind: 'watch', unit: 'look', every: `while a watch waits: ${BACKOFF_MS.map((x) => (x < 60_000 ? `${x / 1000} s` : `${x / 60_000} min`)).join(', ')} backoff; gives up at its deadline or after ${MAX_ERRORS} errors in a row`,
        perItem: 'check', // no settings of its own: the agent gives the target and the timeout of each wait
        ...(probe.does ? { does: `${probe.does} An agent sets a watch with the wait_for tool and ends its turn; this code looks for it.` } : {}),
        saves: 'An agent that waited itself would spend one model turn on every look, resending the task\'s context each time. Here every look that keeps waiting is plain code; the model reads one short line when the wait ends.',
        calls: probe.calls ?? [],
        // a clock-only wait (until, a person's answer) is not looked at: it ends at its time
        ...(LOCAL_PROBES.has(kind) ? { noRunNow: 'a clock wait (a time, a person\'s answer) is not looked at: it ends at its time' } : { runNow: () => this.lookNow(kind), runNowBlocked: () => this.nothingWaits(kind) }),
        state: () => { const n = o.store.listWatches({ status: 'active' }).filter((w) => w.kind === kind).length; return { on: true, why: n ? `${n} waiting` : 'nothing waits' }; },
        waits: () => {
          const all = o.store.listWatches().filter((w) => w.kind === kind);
          return {
            active: all.filter((w) => w.status === 'active').map((w) => this.wait(w)),
            ended: all.filter((w) => w.status !== 'active').sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0)).slice(0, 20).map((w) => this.wait(w)),
          };
        },
      });
    }
  }

  kinds(): string[] { return [...this.probes.keys()]; }

  /**
   * Run now (SPEC §11.1.2): every wait of this kind is due at once (core's next tick, or a checks pod's next heartbeat,
   * looks); its backoff goes on from there. Why not, when nothing of this kind waits.
   */
  lookNow(kind: string): string | undefined {
    const now = this.now();
    const active = this.o.store.listWatches({ status: 'active' }).filter((w) => w.kind === kind && w.deadline > now);
    if (!active.length) return 'nothing of this kind waits: a watch looks only while a wait is set';
    for (const w of active) if (w.nextAt > now) this.o.store.updateWatch(w.id, { nextAt: now });
    return undefined;
  }

  /** Why a watch kind has nothing to look at now, or undefined. */
  private nothingWaits(kind: string): string | undefined {
    const now = this.now();
    return this.o.store.listWatches({ status: 'active' }).some((w) => w.kind === kind && w.deadline > now) ? undefined : 'nothing of this kind waits: a watch looks only while a wait is set';
  }

  add(task: string, step: string | undefined, kind: string, target: string, timeout?: string, firstCheckAt?: number): Watch {
    const probe = this.probes.get(kind);
    if (!probe) throw new Error(`unknown watch kind "${kind}"; use one of ${this.kinds().join(', ')}`);
    const spec = probe.parse(target);
    const active = this.o.store.listWatches({ status: 'active' }).length;
    if (active >= (this.o.maxActive ?? 50)) throw new Error(`the workspace already has ${active} active watches (the cap)`);
    // a person's answer may take days: up to 30, and it is looked at only at its deadline
    const ms = kind === 'answer' ? parseDuration(timeout, 7 * 24 * 3_600_000, 30 * 24 * 3_600_000) : parseDuration(timeout);
    const w = this.o.store.addWatch({ task, ...(step ? { step } : {}), kind, spec, deadline: this.now() + ms, ...(firstCheckAt ? { nextAt: firstCheckAt } : kind === 'answer' ? { nextAt: this.now() + ms } : {}) });
    this.o.store.audit({ task, actor: 'core', kind: 'watch.added', data: { id: w.id, kind, what: probe.describe(spec), deadline: w.deadline } });
    return w;
  }

  /** A watch as the Pollers page lists it. */
  private wait(w: Watch): PollerWait {
    const summary = (w.result as { summary?: unknown } | undefined)?.summary;
    return {
      id: w.id, task: w.task, step: w.step ?? null, what: this.describe(w), status: w.status, since: w.created, nextAt: w.nextAt, deadline: w.deadline,
      attempts: w.attempts, errors: w.errors, ended: w.ended ?? null, summary: typeof summary === 'string' ? summary : null,
    };
  }

  private describe(w: Watch): string {
    return this.probes.get(w.kind)?.describe(w.spec as never) ?? w.kind;
  }

  private async end(w: Watch, outcome: WatchEvent['outcome'], summary: string, detail?: unknown): Promise<WatchEvent | undefined> {
    const done = this.o.store.updateWatch(w.id, { status: outcome, result: { summary, ...(detail !== undefined ? { detail } : {}) }, attempt: true });
    if (!done) return undefined; // someone else ended it first
    const e: WatchEvent = { watch: w.id, task: w.task, ...(w.step ? { step: w.step } : {}), outcome, what: this.describe(w), summary, waitedMs: (done.ended ?? this.now()) - w.created };
    this.o.store.audit({ task: w.task, actor: 'core', kind: `watch.${outcome}`, data: e });
    // the agent is woken with the short event: that is the one thing of a watch the model reads
    this.o.pollers?.report(`watch:${w.kind}`, { ok: true, byModel: 1, count: false });
    await this.o.notify(e);
    return e;
  }

  /** A webhook or a person ends the watch now. */
  fire(id: number, summary: string, by: string): Promise<WatchEvent | undefined> {
    const w = this.o.store.getWatch(id);
    if (!w) throw new Error(`watch ${id} not found`);
    return this.end(w, 'fired', `${summary} (by ${by})`);
  }

  cancel(id: number, by: string): Promise<WatchEvent | undefined> {
    const w = this.o.store.getWatch(id);
    if (!w) throw new Error(`watch ${id} not found`);
    return this.end(w, 'cancelled', `cancelled by ${by}`);
  }

  /** Probe every due watch once. Run it from a timer (every 10–15 s is plenty). Returns the endings. */
  async tick(): Promise<WatchEvent[]> {
    const out: WatchEvent[] = [];
    for (const w of this.o.store.dueWatches()) {
      const now = this.now();
      if (now >= w.deadline) {
        const last = (w.result as { summary?: string } | undefined)?.summary;
        const e = await this.end(w, 'timeout', `gave up after ${Math.round((w.deadline - w.created) / 60_000)} min${last ? `; last seen: ${last}` : ''}`);
        if (e) out.push(e);
        continue;
      }
      const refused = this.o.allow?.(w);
      if (refused) {
        const e = await this.end(w, 'error', `probe refused: ${refused}`);
        if (e) out.push(e);
        continue;
      }
      // a checks pod looks at it (DOP_POLLERS=external): core keeps the deadline, the refusal and the wake-up
      if (this.remote(w.kind)) continue;
      if (!this.quota(w, now)) continue;
      const probe = this.probes.get(w.kind);
      let r: CheckOutcome;
      const t0 = this.now();
      try {
        if (!probe) throw new Error(`no probe for kind ${w.kind}`);
        r = await probe.check(w.spec as never, await this.depsFor(w.kind));
      } catch (err) {
        r = { error: (err as Error).message };
      }
      const e = await this.settle(w, now, r, this.now() - t0);
      if (e) out.push(e);
    }
    return out;
  }

  /** The probe quota of the workspace; a wait over it is looked at 10 s later. */
  private quota(w: Watch, now: number): boolean {
    if (!this.o.perMinute || this.o.store.takeQuota(`probes:${this.o.workspace ?? 'default'}`, 1, this.o.perMinute, this.o.perMinute / 60)) return true;
    this.o.store.updateWatch(w.id, { nextAt: now + 10_000 });
    return false;
  }

  private async depsFor(kind: string): Promise<ProbeDeps> {
    const service = PROBE_SERVICE[kind];
    const s = service && this.o.signIn ? await this.o.signIn(service) : undefined;
    if (!service || !s) return { ...this.o.deps, now: this.now };
    const plain = this.o.deps.fetch;
    // the deps' own fetch is the transport; the sign-in is added for its own address only
    return { ...this.o.deps, ...signedDeps({ [service]: s }, (url, init) => plain('http', url, init)), now: this.now };
  }

  /** One look's outcome, from core's own probe or from a checks pod: the same backoff, errors, endings and counters. */
  private async settle(w: Watch, now: number, r: CheckOutcome, ms: number): Promise<WatchEvent | undefined> {
    if ('error' in r) {
      const msg = r.error;
      this.o.store.audit({ task: w.task, actor: 'core', kind: 'watch.probe', data: { id: w.id, error: msg } });
      this.o.pollers?.report(`watch:${w.kind}`, { ok: false, error: msg, ms });
      if (w.errors + 1 >= MAX_ERRORS) return this.end(w, 'error', `the probe failed ${MAX_ERRORS} times in a row: ${msg}`);
      this.o.store.updateWatch(w.id, { nextAt: Math.min(now + backoff(w.attempts), w.deadline), attempt: true, error: true });
      return undefined;
    }
    this.o.store.audit({ task: w.task, actor: 'core', kind: 'watch.probe', data: { id: w.id, state: r.state, summary: r.summary } });
    this.o.pollers?.report(`watch:${w.kind}`, { ok: true, read: 1, byCode: r.state === 'pending' ? 1 : 0, ms });
    if (r.state === 'pending') {
      this.o.store.updateWatch(w.id, { nextAt: Math.min(now + backoff(w.attempts), w.deadline), attempt: true, result: { summary: r.summary } });
      return undefined;
    }
    return this.end(w, r.state === 'ok' ? 'fired' : 'failed', r.summary, r.detail);
  }

  // ---------------------------------------------------------------- a checks pod (SPEC §11.1.1)
  /** The poller hub decides from now on whether core or a checks pod looks at a kind. */
  placedBy(p: CheckPlacement): void { this.placed = p; }

  /** Does a checks pod look at waits of this kind now? Never for the clock-only kinds. */
  private remote(kind: string): boolean {
    return !!this.placed && !LOCAL_PROBES.has(kind) && this.probes.has(kind) && !this.placed.inline('checks', `watch:${kind}`);
  }

  /**
   * The waits a checks pod looks at now: due, before their deadline, allowed, of a kind `mine` gives this pod, and not
   * handed to another pod already. Each is handed over for `leaseMs` and counts against the probe quota as a look of
   * core would; it carries the sign-in of its own service only.
   */
  async remoteChecks(pod: string, mine: (id: string) => boolean, leaseMs: number): Promise<RemoteCheck[]> {
    const now = this.now();
    const out: RemoteCheck[] = [];
    const signIns = new Map<WatchService, WatchSignIn | undefined>();
    for (const [id, l] of this.leases) if (l.until <= now) this.leases.delete(id);
    for (const w of this.o.store.dueWatches()) {
      // the deadline and a refusal are core's own (tick ends them); the clock-only kinds stay in core
      if (LOCAL_PROBES.has(w.kind) || !this.probes.has(w.kind) || now >= w.deadline || this.o.allow?.(w)) continue;
      const id = `watch:${w.kind}`;
      if (!mine(id)) continue;
      const l = this.leases.get(w.id);
      if (l && l.pod !== pod) continue;
      if (!l && !this.quota(w, now)) continue;
      this.leases.set(w.id, { pod, until: now + leaseMs });
      const service = PROBE_SERVICE[w.kind];
      if (service && this.o.signIn && !signIns.has(service)) signIns.set(service, await this.o.signIn(service));
      const s = service ? signIns.get(service) : undefined;
      out.push({ id, watch: w.id, kind: w.kind, spec: w.spec, deadline: w.deadline, ...(s ? { signIn: s } : {}) });
    }
    return out;
  }

  /**
   * What a checks pod saw: taken only for a wait handed to this pod, then settled exactly like a look of core. A wait that
   * ended meanwhile (a webhook, a person, its deadline) takes nothing.
   */
  async takeCheck(pod: string, watch: number, kind: string, r: CheckOutcome, ms?: number): Promise<WatchEvent | undefined> {
    const l = this.leases.get(watch);
    if (!l || l.pod !== pod) throw Object.assign(new Error(`watch ${watch} is not handed to pod ${pod}`), { code: 'off' });
    const w = this.o.store.getWatch(watch);
    if (!w) throw Object.assign(new Error(`watch ${watch} not found`), { code: 'unknown' });
    if (w.kind !== kind) throw new Error(`watch ${watch} is ${w.kind}, not ${kind}`);
    this.leases.delete(watch);
    if (w.status !== 'active') return undefined;
    return this.settle(w, this.now(), r, ms ?? 0);
  }

  /** The tool a task agent gets: one call instead of a polling loop. */
  tool(task: string, step: string | undefined): AgentTool {
    return {
      name: 'wait_for',
      description: `Wait for something outside without polling it yourself. Kinds: ${[...this.probes.values()].filter((p) => !CORE_KINDS.has(p.kind)).map((p) => p.kind).join(', ')}. `
        + 'Targets: github-checks "owner/repo#812", jira-status "PLAT-101=Done", http "https://host/path 200", dns "name CNAME value". '
        + 'After the call, end your turn: the task pauses and you are woken with the outcome (success, failure, timeout or an error).',
      schema: {
        type: 'object',
        properties: {
          kind: { type: 'string', description: 'probe kind' },
          target: { type: 'string', description: 'what to watch, in the form of that kind' },
          timeout: { type: 'string', description: 'how long at most, like 30m or 2h (default 1h, at most 24h)' },
        },
        required: ['kind', 'target'],
        additionalProperties: false,
      },
      run: async (i) => {
        try {
          if (i.kind === 'answer') throw new Error('core sets "answer" waits itself: ask people with ask_person');
          const w = this.add(task, step, i.kind!, i.target!, i.timeout);
          return { text: `Watch ${w.id} set: ${this.describe(w)}. End your turn now; you will be woken with the outcome.` };
        } catch (e) {
          return { text: `wait_for refused: ${(e as Error).message}`, isError: true };
        }
      },
    };
  }
}
