/**
 * `dop server poller`: the pollers of core in a pod of their own (SPEC §11.1.1). It opens no database: it asks core
 * for its assignment with a heartbeat, reads the services it was given (the same client code core uses), and pushes
 * what it read back to core over the internal API. Core decides everything (dedupe, policy, tasks).
 *
 * Secrets come in the assignment only, are kept in memory only and are never written or logged: every error text is
 * passed through a redactor that knows them before it is printed or pushed.
 */
import { randomBytes } from 'node:crypto';
import type { Agent } from 'node:https';
import { secretParts } from './broker.js';
import { intakeTracker } from './connection-service.js';
import type { FetchLike } from './jira.js';
import type { KubeApi } from './k8s.js';
import { fetchAlerts, type AmFetch } from './alertmanager.js';
import { listOperator, type RemoteSource } from './operators.js';
import type { Assignment, PollerGroup } from './poller-hub.js';
import { makeRedactor, type Redactor } from './redact.js';
import type { RemoteIntake } from './tracker.js';
import { PROBES, PROBE_SERVICE, signedDeps, type RemoteCheck } from './watches.js';
import { proxyFetch, tunnelAgent, type ProxyRoute } from './poller-egress.js';
import type { Intake } from '@devops-operator/resources';

/**
 * The store cluster for a poller pod's own "who runs it" and "once" decisions (DOP_POLLERS_CLUSTER=on; off by default):
 * the client of the cluster's server (the store module's cluster.js), or a fake in tests.
 */
export interface PollerCluster {
  leaseAcquire(key: string, owner: string, ttlMs: number): Promise<{ ok: boolean; fence: number; owner: string; exp: number }>;
  leaseRelease(key: string, owner: string, fence: number): Promise<unknown>;
  /** A write applied only while the lease is held with this fence; else it fails with code KURWA_FENCED. */
  fenced(lease: { key: string; owner: string; fence: number }, method: string, ...args: unknown[]): Promise<unknown>;
  close?(): Promise<void> | void;
}

/** What the cluster decided in this pod since start (the logs and the tests read it). */
export interface ClusterGate { runs: number; skippedHeld: number; skippedOnce: number; dropped: number; fallbacks: number; away?: number }

export type CoreFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface PollerRunnerOptions {
  /** Core's internal API, e.g. http://core:8771 (with /w/<profile> when core serves several). */
  core: string;
  token: string;
  /** This pod's name (HOSTNAME in Kubernetes and compose). */
  pod: string;
  groups: PollerGroup[];
  only?: string[];
  /** Talks to core. */
  coreFetch?: CoreFetch;
  /** Talks to Jira, Linear, Gitea (tests: their fakes). */
  serviceFetch?: FetchLike;
  /** Talks to Alertmanager. */
  amFetch?: AmFetch;
  /** The Kubernetes API with this pod's own service account (operator sources). */
  kube?: KubeApi;
  /** The same API over another connection: through core's egress proxy when the assignment says so. */
  kubeFor?: (agent: Agent) => KubeApi | undefined;
  /** Talks to what the waits look at (tests: their fakes); default fetch, or the egress proxy. */
  checkFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** DNS for dns waits (tests: a fake). */
  resolve?: (name: string, rrtype: string) => Promise<string[]>;
  log?: (s: string) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Tries of one push before it is given up (with backoff); default 5. */
  tries?: number;
  version?: string;
  /**
   * DOP_POLLERS_CLUSTER=on: before a poller runs, this pod takes its lease in the store cluster (one pod runs one
   * poller, also while core hands it over from a silent pod to another) and marks the period it runs in, once (a pod
   * started again, or a second one, does not read the same service again in the same period); a result is pushed only
   * while the lease is held (a fenced mark): a pod that lost it, after a long pause, drops what it read instead of
   * pushing it late. The cluster away: everything goes as without it (core's API decides), counted, tried again in 30 s.
   */
  cluster?: PollerCluster;
  /** The names' prefix in the cluster (the profile and a dot, as core's mirror has them). */
  clusterNs?: string;
}

/** A refusal of core that a retry does not change (wrong token, no such source). */
class Refused extends Error { constructor(readonly status: number, message: string) { super(message); } }

const nap = (ms: number, signal?: AbortSignal) => new Promise<void>((r) => {
  if (signal?.aborted) return r();
  const end = () => { clearTimeout(t); signal?.removeEventListener('abort', end); r(); };
  const t = setTimeout(end, ms);
  signal?.addEventListener('abort', end);
});

export interface CycleResult { assignment: Assignment; ran: string[]; pushed: number; errors: string[]; /** Not run here: the cluster said another pod holds it, or this period ran already. */ skipped?: string[] }

export class PollerRunner {
  private readonly next = new Map<string, number>();
  private readonly marks = new Map<string, string>();
  private readonly redact: Redactor = makeRedactor();
  private readonly run = randomBytes(6).toString('hex');
  private seq = 0;
  private last?: Assignment;
  /** The leases this pod holds, by poller id. */
  private readonly leases = new Map<string, { key: string; owner: string; fence: number; exp: number }>();
  readonly gate: ClusterGate = { runs: 0, skippedHeld: 0, skippedOnce: 0, dropped: 0, fallbacks: 0 };
  /** Through core's egress proxy (DOP_POLLER_EGRESS=proxy): one fetch and one agent per proxy sign-in. */
  private via?: { key: string; fetch: ReturnType<typeof proxyFetch>; agent: Agent; kube?: KubeApi };

  constructor(private readonly o: PollerRunnerOptions) {}

  private now(): number { return (this.o.now ?? Date.now)(); }
  private log(s: string): void { this.o.log?.(this.redact(s)); }
  private sleep(ms: number, signal?: AbortSignal): Promise<void> { return (this.o.sleep ?? nap)(ms, signal); }

  /** One call to core's internal API; 5xx, 429 and network errors are retried with backoff, a refusal is not. */
  private async call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const f: CoreFetch = this.o.coreFetch ?? ((u, i) => fetch(u, i));
    const tries = this.o.tries ?? 5;
    let wait = 500;
    for (let i = 1; ; i++) {
      let status = 0;
      let text = '';
      try {
        const r = await f(`${this.o.core.replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${this.o.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
        status = r.status;
        text = await r.text();
      } catch (e) { text = (e as Error).message; }
      if (status >= 200 && status < 300) return JSON.parse(text) as T;
      const why = (() => { try { return (JSON.parse(text) as { error?: string }).error ?? text; } catch { return text; } })().slice(0, 300);
      if (status && status < 500 && status !== 429) throw new Refused(status, `core refused ${path.split('/').pop()}: HTTP ${status} ${why}`);
      if (i >= tries || signal?.aborted) throw new Error(`core did not take ${path.split('/').pop()} after ${i} tries: ${status ? `HTTP ${status} ` : ''}${why}`);
      await this.sleep(wait, signal);
      wait = Math.min(wait * 2, 15_000);
    }
  }

  /** A heartbeat: core's answer is the assignment, with the sign-in of exactly what this pod runs. */
  async beat(signal?: AbortSignal): Promise<Assignment> {
    const a = await this.call<Assignment>('/api/internal/pollers/beat', { pod: this.o.pod, groups: this.o.groups, ...(this.o.only?.length ? { only: this.o.only } : {}), ...(this.o.version ? { version: this.o.version } : {}) }, signal);
    for (const x of a.intakes) this.redact.add(...secretParts(x.auth));
    for (const x of a.sources) if (x.alertmanager) this.redact.add(...[x.alertmanager.password, x.alertmanager.token].filter((v): v is string => !!v).flatMap(secretParts));
    a.checks ??= [];
    for (const x of a.checks) for (const v of Object.values(x.signIn?.headers ?? {})) this.redact.add(...secretParts(v), v.replace(/^\w+\s+/, ''));
    if (a.egress) this.redact.add(a.egress.token);
    this.route(a.egress);
    const had = this.last ? [...this.last.intakes, ...this.last.sources].map((x) => x.id).sort().join(',') : undefined;
    const now = [...a.intakes, ...a.sources].map((x) => x.id).sort().join(',');
    if (had !== now) this.log(`assignment: ${now || 'nothing (core runs them, or nothing is on)'}`);
    this.last = a;
    return a;
  }

  /** The proxy route of the assignment: built again only when its sign-in changes. */
  private route(e: ProxyRoute | undefined): void {
    if (!e) { this.via = undefined; return; }
    const key = `${e.url}\n${e.user}\n${e.token}`;
    if (this.via?.key === key) return;
    const agent = tunnelAgent(e);
    const kube = this.o.kubeFor?.(agent);
    this.via = { key, fetch: proxyFetch(e), agent, ...(kube ? { kube } : {}) };
    this.log(`egress: through core's proxy ${e.url}`);
  }

  /** Push one result; the once key makes a retry harmless. With the cluster, only while this pod holds the poller's lease. */
  private async push(poller: string, kind: string, data: Record<string, unknown>, ms: number, signal?: AbortSignal): Promise<void> {
    const once = `${this.run}-${++this.seq}`;
    if (!(await this.stillMine(poller, once))) return;
    await this.call('/api/internal/pollers/push', { pod: this.o.pod, once, poller, kind, ms, ...data }, signal);
  }

  // ---------------------------------------------------------------- the store cluster (DOP_POLLERS_CLUSTER=on)
  private clusterOn(): boolean {
    if (!this.o.cluster) return false;
    if (this.gate.away && this.now() - this.gate.away < 30_000) return false;
    this.gate.away = undefined;
    return true;
  }
  /** The cluster failed (not a refusal): core's API decides, as without it; again in 30 s. */
  private clusterAway(e: unknown): void {
    this.gate.fallbacks++;
    if (!this.gate.away) this.log(`store cluster: ${String((e as Error).message ?? e).split('\n')[0]}; core decides alone for 30 s`);
    this.gate.away = this.now();
  }
  private ns(): string { return this.o.clusterNs ?? ''; }

  /**
   * May this pod run this poller now? Its lease (kept across runs: the holder asking again gets it longer), then the
   * period's mark, once, in the poller's lease: `<id>@<period>` (and the source's mark, so a changed source runs again).
   */
  private async mayRun(id: string, everyMs: number, res: CycleResult, mark?: string, asked = false): Promise<boolean> {
    const c = this.o.cluster;
    if (!c || !this.clusterOn()) return true;
    try {
      const key = `${this.ns()}poller.${id}`;
      const ttl = Math.max(2 * everyMs, 15_000) + 30_000;
      const l = await c.leaseAcquire(key, this.o.pod, ttl);
      if (!l.ok) {
        this.leases.delete(id);
        this.gate.skippedHeld++;
        (res.skipped ??= []).push(`${id}: run by ${l.owner}`);
        return false;
      }
      const lease = { key, owner: this.o.pod, fence: l.fence, exp: l.exp };
      this.leases.set(id, lease);
      // Run now: a person asked for this look, so the period's mark does not hold it back (the lease still does)
      if (asked) { this.gate.runs++; return true; }
      const period = Math.floor(this.now() / Math.max(1, everyMs));
      const first = await c.fenced(lease, 'setMark', `${this.ns()}fx.poller_period`, `${id}@${period}${mark ? `#${mark}` : ''}`, { ttlMs: 2 * everyMs + 60_000 });
      if (first === false) {
        this.gate.skippedOnce++;
        (res.skipped ??= []).push(`${id}: this period ran already`);
        return false;
      }
      this.gate.runs++;
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === 'KURWA_FENCED') { this.leases.delete(id); this.gate.skippedHeld++; (res.skipped ??= []).push(`${id}: lease lost`); return false; }
      this.clusterAway(e);
      return true;
    }
  }

  /** Before a push: this pod still holds the poller's lease (a fenced mark of the push); a lost lease drops the result. */
  private async stillMine(poller: string, once: string): Promise<boolean> {
    const c = this.o.cluster;
    const lease = this.leases.get(poller);
    if (!c || !lease || !this.clusterOn()) return true;
    try {
      await c.fenced(lease, 'setMark', `${this.ns()}fx.poller_push`, `${this.o.pod}:${once}`, { ttlMs: 2 * 86_400_000 });
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === 'KURWA_FENCED') {
        this.leases.delete(poller);
        this.gate.dropped++;
        this.log(`${poller}: this pod lost its lease in the store cluster (another pod runs it now): the result is dropped, not pushed late`);
        return false;
      }
      this.clusterAway(e);
      return true;
    }
  }

  /** Give the leases back (the pod stops): the next pod need not wait for them to run out. */
  async releaseLeases(): Promise<void> {
    const c = this.o.cluster;
    if (!c) return;
    for (const l of this.leases.values()) { try { await c.leaseRelease(l.key, l.owner, l.fence); } catch { /* they run out */ } }
    this.leases.clear();
  }

  private due(id: string, everyMs: number, mark?: string): boolean {
    const now = this.now();
    const changed = mark !== undefined && this.marks.get(id) !== mark;
    if (!changed && now < (this.next.get(id) ?? 0)) return false;
    this.next.set(id, now + everyMs);
    if (mark !== undefined) this.marks.set(id, mark);
    return true;
  }

  /** One round: a heartbeat, then every assigned poller that is due, each result pushed to core. */
  async cycle(signal?: AbortSignal): Promise<CycleResult> {
    const a = await this.beat(signal);
    const res: CycleResult = { assignment: a, ran: [], pushed: 0, errors: [] };
    // Run now (SPEC §11.1.2): what core says a person asked for is due in this round, whatever its interval
    const asked = new Set(a.now ?? []);
    for (const id of asked) if (this.next.has(id)) this.next.set(id, 0);
    for (const x of a.intakes) if (this.due(x.id, x.everyMs) && (await this.mayRun(x.id, x.everyMs, res, undefined, asked.has(x.id)))) { res.ran.push(x.id); await this.intake(x, res, signal); }
    for (const x of a.sources) if (this.due(x.id, x.everyMs, x.mark) && (await this.mayRun(x.id, x.everyMs, res, x.mark, asked.has(x.id)))) { res.ran.push(x.id); await this.source(x, res, signal); }
    // the waits core handed over are due now: one look each, core keeps the backoff
    for (const x of a.checks) { res.ran.push(`${x.id}#${x.watch}`); await this.check(x, res, signal); }
    // pollers no longer assigned are due at once when they come back
    const ids = new Set([...a.intakes, ...a.sources].map((x) => x.id));
    for (const k of [...this.next.keys()]) if (!ids.has(k)) { this.next.delete(k); this.marks.delete(k); }
    // leases of pollers this pod no longer runs go back at once
    const c = this.o.cluster;
    for (const [k, l] of [...this.leases]) if (!ids.has(k)) { this.leases.delete(k); if (c && this.clusterOn()) { try { await c.leaseRelease(l.key, l.owner, l.fence); } catch { /* it runs out */ } } }
    return res;
  }

  private async send(res: CycleResult, poller: string, kind: string, data: Record<string, unknown>, ms: number, signal?: AbortSignal): Promise<void> {
    try { await this.push(poller, kind, data, ms, signal); res.pushed++; } catch (e) {
      const m = this.redact((e as Error).message);
      res.errors.push(`${poller}: ${m}`);
      this.log(`${poller}: ${m}`);
    }
  }

  private async intake(x: RemoteIntake, res: CycleResult, signal?: AbortSignal): Promise<void> {
    // read only: a pod never comments on a ticket or moves it, so its tracker has nothing to write with
    const t = intakeTracker(x.spec as Intake['spec'], async () => x.auth, { source: x.source, once: { markPosted: () => false } }, this.o.serviceFetch ?? (this.via?.fetch as FetchLike | undefined));
    let t0 = this.now();
    try {
      const tickets = await t.poll();
      await this.send(res, x.id, 'tickets', { tickets }, this.now() - t0, signal);
    } catch (e) {
      await this.send(res, x.id, 'error', { error: this.redact((e as Error).message) }, this.now() - t0, signal);
    }
    const plan = x.comments;
    if (!plan || !t.comments) return;
    t0 = this.now();
    try {
      const comments = [
        ...(plan.firstLook.length ? await t.comments(plan.firstLook, 0) : []),
        ...(plan.known.length ? await t.comments(plan.known, plan.since) : []),
      ];
      await this.send(res, x.id, 'comments', { comments, plan: { firstLook: plan.firstLook, at: plan.at } }, this.now() - t0, signal);
    } catch (e) {
      await this.send(res, x.id, 'error', { part: 'comments', error: this.redact((e as Error).message) }, this.now() - t0, signal);
    }
  }

  private async source(x: RemoteSource, res: CycleResult, signal?: AbortSignal): Promise<void> {
    const t0 = this.now();
    try {
      if (x.alertmanager) {
        const alerts = await fetchAlerts(this.o.amFetch ?? (this.via?.fetch as AmFetch | undefined) ?? ((u, i) => fetch(u, i)), x.alertmanager);
        await this.send(res, x.id, 'alerts', { alerts }, this.now() - t0, signal);
      } else if (x.kube) {
        const kube = this.via ? this.via.kube : this.o.kube;
        if (!kube) throw new Error('this poller pod does not run in a Kubernetes cluster, or has no service account token');
        const lists = await listOperator(kube, x.kube, 'this poller pod');
        await this.send(res, x.id, 'lists', { lists }, this.now() - t0, signal);
      }
    } catch (e) {
      await this.send(res, x.id, 'error', { error: this.redact((e as Error).message) }, this.now() - t0, signal);
    }
  }

  /** One look at a wait, with the sign-in of its own service only; what it saw goes to core, which decides the rest. */
  private async check(x: RemoteCheck, res: CycleResult, signal?: AbortSignal): Promise<void> {
    const t0 = this.now();
    const probe = PROBES.find((p) => p.kind === x.kind);
    try {
      if (!probe) throw new Error(`this poller pod knows no wait of kind ${x.kind}: run the same image as core`);
      const f = this.o.checkFetch ?? (this.via?.fetch as ((u: string, i?: RequestInit) => Promise<Response>) | undefined) ?? ((u: string, i?: RequestInit) => fetch(u, i));
      const service = PROBE_SERVICE[x.kind];
      const deps = signedDeps(service && x.signIn ? { [service]: x.signIn } : {}, f, { ...(this.o.resolve ? { resolve: this.o.resolve } : {}), ...(signal ? { signal } : {}), ...(this.o.now ? { now: this.o.now } : {}) });
      const r = await probe.check(x.spec as never, deps);
      await this.send(res, x.id, 'probe', { watch: x.watch, state: r.state, summary: this.redact(r.summary), ...(r.detail !== undefined ? { detail: r.detail } : {}) }, this.now() - t0, signal);
    } catch (e) {
      await this.send(res, x.id, 'error', { watch: x.watch, error: this.redact((e as Error).message) }, this.now() - t0, signal);
    }
  }

  /**
   * Until the signal: a round, then sleep until the next poller is due or the next heartbeat, whichever comes first.
   * A core that does not answer is retried; a refused token ends the run (a restart does not fix it).
   */
  async serve(signal: AbortSignal): Promise<void> {
    let wait = 1000;
    while (!signal.aborted) {
      let pause: number;
      try {
        const r = await this.cycle(signal);
        wait = 1000;
        const soonest = Math.min(...[...this.next.values()].map((t) => t - this.now()), r.assignment.heartbeatMs);
        pause = Math.max(250, soonest);
      } catch (e) {
        if (e instanceof Refused && (e.status === 401 || e.status === 403)) throw e;
        this.log(`core: ${(e as Error).message}`);
        pause = wait;
        wait = Math.min(wait * 2, 30_000);
      }
      await this.sleep(pause, signal);
    }
    await this.releaseLeases();
  }
}
