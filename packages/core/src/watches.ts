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
}

async function json(res: Response, what: string): Promise<any> {
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
  return res.json();
}

const RED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);

/** All check runs of a pull request (or a commit) finished; failed as soon as one is red. Target: owner/repo#812 or owner/repo@sha. */
export const githubChecks: Probe<{ repo: string; pr?: string; sha?: string }> = {
  kind: 'github-checks',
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

export const PROBES: Probe<any>[] = [githubChecks, jiraStatus, httpStatus, dnsRecord, untilTime];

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
}

export class Watcher {
  private readonly probes: Map<string, Probe<any>>;
  private readonly now: () => number;

  constructor(private readonly o: WatcherOptions) {
    this.probes = new Map((o.probes ?? PROBES).map((p) => [p.kind, p]));
    this.now = o.now ?? Date.now;
  }

  kinds(): string[] { return [...this.probes.keys()]; }

  add(task: string, step: string | undefined, kind: string, target: string, timeout?: string, firstCheckAt?: number): Watch {
    const probe = this.probes.get(kind);
    if (!probe) throw new Error(`unknown watch kind "${kind}"; use one of ${this.kinds().join(', ')}`);
    const spec = probe.parse(target);
    const active = this.o.store.listWatches({ status: 'active' }).length;
    if (active >= (this.o.maxActive ?? 50)) throw new Error(`the workspace already has ${active} active watches (the cap)`);
    const w = this.o.store.addWatch({ task, ...(step ? { step } : {}), kind, spec, deadline: this.now() + parseDuration(timeout), ...(firstCheckAt ? { nextAt: firstCheckAt } : {}) });
    this.o.store.audit({ task, actor: 'core', kind: 'watch.added', data: { id: w.id, kind, what: probe.describe(spec), deadline: w.deadline } });
    return w;
  }

  private describe(w: Watch): string {
    return this.probes.get(w.kind)?.describe(w.spec as never) ?? w.kind;
  }

  private async end(w: Watch, outcome: WatchEvent['outcome'], summary: string, detail?: unknown): Promise<WatchEvent | undefined> {
    const done = this.o.store.updateWatch(w.id, { status: outcome, result: { summary, ...(detail !== undefined ? { detail } : {}) }, attempt: true });
    if (!done) return undefined; // someone else ended it first
    const e: WatchEvent = { watch: w.id, task: w.task, ...(w.step ? { step: w.step } : {}), outcome, what: this.describe(w), summary, waitedMs: (done.ended ?? this.now()) - w.created };
    this.o.store.audit({ task: w.task, actor: 'core', kind: `watch.${outcome}`, data: e });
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
      if (this.o.perMinute && !this.o.store.takeQuota(`probes:${this.o.workspace ?? 'default'}`, 1, this.o.perMinute, this.o.perMinute / 60)) {
        this.o.store.updateWatch(w.id, { nextAt: now + 10_000 });
        continue;
      }
      const probe = this.probes.get(w.kind);
      let r: ProbeResult;
      try {
        if (!probe) throw new Error(`no probe for kind ${w.kind}`);
        r = await probe.check(w.spec as never, { ...this.o.deps, now: this.now });
      } catch (err) {
        const msg = (err as Error).message;
        this.o.store.audit({ task: w.task, actor: 'core', kind: 'watch.probe', data: { id: w.id, error: msg } });
        if (w.errors + 1 >= MAX_ERRORS) {
          const e = await this.end(w, 'error', `the probe failed ${MAX_ERRORS} times in a row: ${msg}`);
          if (e) out.push(e);
        } else {
          this.o.store.updateWatch(w.id, { nextAt: Math.min(now + backoff(w.attempts), w.deadline), attempt: true, error: true });
        }
        continue;
      }
      this.o.store.audit({ task: w.task, actor: 'core', kind: 'watch.probe', data: { id: w.id, state: r.state, summary: r.summary } });
      if (r.state === 'pending') {
        this.o.store.updateWatch(w.id, { nextAt: Math.min(now + backoff(w.attempts), w.deadline), attempt: true, result: { summary: r.summary } });
        continue;
      }
      const e = await this.end(w, r.state === 'ok' ? 'fired' : 'failed', r.summary, r.detail);
      if (e) out.push(e);
    }
    return out;
  }

  /** The tool a task agent gets: one call instead of a polling loop. */
  tool(task: string, step: string | undefined): AgentTool {
    return {
      name: 'wait_for',
      description: `Wait for something outside without polling it yourself. Kinds: ${[...this.probes.values()].filter((p) => p.kind !== 'until').map((p) => p.kind).join(', ')}. `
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
          const w = this.add(task, step, i.kind!, i.target!, i.timeout);
          return { text: `Watch ${w.id} set: ${this.describe(w)}. End your turn now; you will be woken with the outcome.` };
        } catch (e) {
          return { text: `wait_for refused: ${(e as Error).message}`, isError: true };
        }
      },
    };
  }
}
