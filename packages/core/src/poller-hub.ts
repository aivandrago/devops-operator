/**
 * Pollers in their own pods (SPEC §11.1.1). Core stays the only writer of the store and keeps every decision; a poller
 * pod only reads a service for core and pushes what it read back over the internal API.
 *
 * - `DOP_POLLERS=inline` (default): core runs every poller itself, as one container always did. Nothing here is used.
 * - `DOP_POLLERS=external`: a poller pod says hello with a heartbeat and gets its assignment (which intakes and sources,
 *   their settings, and the sign-in of exactly those). Core does not run what a live pod runs. A pod that missed
 *   `missed` heartbeats is silent: core runs its pollers itself again and says so (doctor, Health, the Pollers page).
 *   Before any pod has spoken, core waits `graceMs` after its start, then runs them itself: never a silent gap.
 */
import type { StateStore } from '@devops-operator/state';
import type { PolledTicket, RemoteIntake, TicketComment } from './tracker.js';
import type { RemoteSource } from './operators.js';
import type { PollerDef, Pollers } from './pollers.js';
import { LOCAL_PROBES, type CheckOutcome, type RemoteCheck } from './watches.js';
import { pollerEgressHosts } from './poller-egress.js';

export type PollerGroup = 'intakes' | 'sources' | 'checks';
export const POLLER_GROUPS: PollerGroup[] = ['intakes', 'sources', 'checks'];
export type PollersMode = 'inline' | 'external';

/** The groups of the Pollers page that a pod can take, by the group of their PollerDef. */
const DEF_GROUP: Record<string, PollerGroup> = { trackers: 'intakes', sources: 'sources' };
/** The group of a component of the Pollers page: by its def's group, or `watch:<kind>` (not the clock-only kinds). */
const groupOf = (d: Pick<PollerDef, 'id' | 'group'>): PollerGroup | undefined =>
  d.group ? DEF_GROUP[d.group] : d.id.startsWith('watch:') && !LOCAL_PROBES.has(d.id.slice(6)) ? 'checks' : undefined;

export interface Assignment {
  pod: string;
  /** Say hello again this often; core takes the pod as silent after `missed` of them did not come. */
  heartbeatMs: number;
  missed: number;
  intakes: RemoteIntake[];
  sources: RemoteSource[];
  /** The waits this pod looks at once now (group checks): only due ones, each with the sign-in of its own service. */
  checks: RemoteCheck[];
  /**
   * Run now (SPEC §11.1.2): the ids of this assignment's intakes and sources a person asked to run; the pod runs them in
   * this round whatever their interval. Left out when there is none.
   */
  now?: string[];
  /**
   * DOP_POLLER_EGRESS=proxy: every call of this pod to a service goes through core's egress proxy with this sign-in;
   * the proxy lets it reach only the hosts of this assignment.
   */
  egress?: { url: string; user: string; token: string };
}

/** What a pod pushes. `once` makes a retry harmless: the same key is taken once. */
export type PollerPush = { once: string; pod: string; poller: string; ms?: number } & (
  | { kind: 'tickets'; tickets: PolledTicket[] }
  | { kind: 'comments'; comments: TicketComment[]; plan: { firstLook: string[]; at: number } }
  | { kind: 'lists'; lists: unknown }
  | { kind: 'alerts'; alerts: unknown }
  | { kind: 'probe'; watch: number; state: 'pending' | 'ok' | 'failed'; summary: string; detail?: unknown }
  | { kind: 'error'; error: string; watch?: number }
);

/** What core does with what a pod read: the same code as when it reads itself. */
export interface IntakePort {
  remoteIntakes(): Promise<RemoteIntake[]>;
  takeTickets(source: string, tickets: PolledTicket[], ms?: number): unknown;
  takeComments(source: string, plan: { firstLook: string[]; at: number }, got: TicketComment[], ms?: number): unknown;
  /** A read that failed in the pod: `intake:<source>` or `comments:<source>`. */
  takeError(id: string, error: string, ms?: number): void;
}
export interface SourcePort {
  remoteSources(): RemoteSource[];
  takeLists(name: string, lists: unknown, ms?: number): unknown;
  takeAlerts(name: string, alerts: unknown, ms?: number): unknown;
  takeError(name: string, error: string, ms?: number): void;
}
/** The waits (watches.ts): core keeps their state, deadlines and wake-ups; a pod only looks. */
export interface CheckPort {
  remoteChecks(pod: string, mine: (id: string) => boolean, leaseMs: number): Promise<RemoteCheck[]>;
  takeCheck(pod: string, watch: number, kind: string, r: CheckOutcome, ms?: number): Promise<unknown>;
}

/** Core's egress proxy for poller pods (DOP_POLLER_EGRESS=proxy): the same proxy, and kind of grant, as the workers'. */
export interface PollerEgress {
  proxy: { grant(g: { task: string; workspace: string; hosts: string[]; ports?: number[] }, token?: string): string; revoke(task: string, workspace: string): void };
  /** The proxy as poller pods reach it, e.g. http://dop-egress.hypersurgery.svc:3128. */
  url: string;
  /** The Kubernetes API of this cluster (operator sources), as pods reach it: KUBERNETES_SERVICE_HOST and _PORT. */
  kube?: { host: string; port: number };
}

export interface PodState {
  pod: string;
  /** The token it signed in with (a poller token's name). */
  token: string;
  groups: PollerGroup[];
  /** Only these poller ids, when it was started with --only. */
  only: string[];
  first: number;
  at: number;
  silent: boolean;
  version?: string;
}

export interface Placement {
  /** inline: core runs it; pod: the pod named runs it. */
  at: 'inline' | 'pod';
  pod?: string;
  /** The pod's last heartbeat. */
  beat?: number;
  /** Why core runs it although the mode is external. */
  note?: string;
}

export class PushError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const POD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const cap = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');

export interface PollerHubOptions {
  mode: PollersMode;
  store: StateStore;
  workspace: string;
  heartbeatMs?: number;
  /** Heartbeats a pod may miss before it is silent (default 3). */
  missed?: number;
  /** How long core waits for a first pod after its start before it runs the pollers itself (default 60 s). */
  graceMs?: number;
  now?: () => number;
  log?: (s: string) => void;
  /** Redacts what a pod reports as an error before it is kept. */
  redact?: (s: string) => string;
  /** DOP_POLLER_EGRESS=proxy: pods reach their services only through core's egress proxy. */
  egress?: PollerEgress;
}

export class PollerHub {
  readonly mode: PollersMode;
  readonly heartbeatMs: number;
  readonly missed: number;
  readonly graceMs: number;
  private readonly started: number;
  private readonly pods = new Map<string, PodState>();
  private intakes?: IntakePort;
  private sources?: SourcePort;
  private checks?: CheckPort;
  /** Per group: who ran it at the last look, so a change is logged and audited once. */
  private readonly lastSaid = new Map<PollerGroup, string>();
  /** Run now: the intakes and sources asked to run, and when; handed to their pod with its next heartbeat. */
  private readonly wakes = new Map<string, number>();

  constructor(private readonly o: PollerHubOptions) {
    this.mode = o.mode;
    this.heartbeatMs = o.heartbeatMs ?? 15_000;
    this.missed = o.missed ?? 3;
    this.graceMs = o.graceMs ?? 60_000;
    this.started = this.now();
  }

  private now(): number { return (this.o.now ?? Date.now)(); }

  /** The parts of core whose pollers a pod can run. */
  connect(ports: { intakes?: IntakePort; sources?: SourcePort; checks?: CheckPort }): void {
    if (ports.intakes) this.intakes = ports.intakes;
    if (ports.sources) this.sources = ports.sources;
    if (ports.checks) this.checks = ports.checks;
  }

  private alive(p: PodState): boolean { return this.now() - p.at <= this.heartbeatMs * this.missed; }

  /** The pod that runs this poller now: the oldest live pod that takes its group (and its id, with --only). */
  private runner(group: PollerGroup, id?: string): PodState | undefined {
    if (this.mode !== 'external') return undefined;
    return [...this.pods.values()].filter((p) => this.alive(p) && p.groups.includes(group) && (!p.only.length || (id !== undefined && p.only.includes(id))))
      // a pod started for this one (--only) first, then the oldest
      .sort((a, b) => Number(b.only.length > 0) - Number(a.only.length > 0) || a.first - b.first || a.pod.localeCompare(b.pod))[0];
  }

  /** Does core run this poller itself now? Always in inline mode; in external mode when no live pod has it, after the grace. */
  inline(group: PollerGroup, id?: string): boolean {
    if (this.mode !== 'external') return true;
    const p = this.runner(group, id);
    this.say(group, p);
    if (p) return false;
    // before any pod has spoken: wait the grace after the start, then run it here
    if (!this.pods.size && this.now() - this.started < this.graceMs) return false;
    return true;
  }

  /** Where a component of the Pollers page runs, for its row. */
  placement(d: Pick<PollerDef, 'id' | 'group'>): Placement {
    const g = groupOf(d);
    if (!g || this.mode !== 'external') return { at: 'inline' };
    const p = this.runner(g, d.id);
    if (p) return { at: 'pod', pod: p.pod, beat: p.at };
    return { at: 'inline', note: this.why(g) };
  }

  /** In external mode, why core runs a group itself (no pod yet, a silent pod), or that it waits for one. */
  private why(g: PollerGroup): string {
    const had = [...this.pods.values()].filter((p) => p.groups.includes(g)).sort((a, b) => b.at - a.at)[0];
    if (had) return `poller pod ${had.pod} is silent since ${new Date(had.at).toISOString().slice(11, 19)} UTC (${this.missed} heartbeats missed): core runs them itself`;
    const left = this.graceMs - (this.now() - this.started);
    return left > 0 ? `waiting for a poller pod (core runs them itself in ${Math.ceil(left / 1000)} s)` : 'no poller pod has said hello: core runs them itself';
  }

  /** One line per group for doctor and Health; undefined in inline mode. */
  status(): { group: PollerGroup; at: 'inline' | 'pod'; pod?: string; beat?: number; fallback: boolean; note?: string }[] | undefined {
    if (this.mode !== 'external') return undefined;
    return POLLER_GROUPS.map((g) => {
      const p = this.runner(g);
      return p ? { group: g, at: 'pod' as const, pod: p.pod, beat: p.at, fallback: false } : { group: g, at: 'inline' as const, fallback: true, note: this.why(g) };
    });
  }

  /** The Pollers page shows where each component runs and the pods' heartbeats; Run now reaches the pods through here. */
  showOn(p: Pick<Pollers, 'placedBy'> & Partial<Pick<Pollers, 'onRun'>>): void {
    p.placedBy({ of: (d) => this.placement(d), pods: () => ({ mode: this.mode, pods: this.podList(), groups: this.status() ?? [] }) });
    p.onRun?.((id) => this.wake(id));
  }

  /**
   * Run now (SPEC §11.1.2) of an intake (or its comments) or a source: the pod that runs it gets it in `now` with its
   * next heartbeat (within heartbeatMs). A request no pod took in two minutes is dropped: core ran it meanwhile, or no
   * pod runs it. The waits (checks) need nothing here: they are due in core already, and a pod gets due waits.
   */
  wake(id: string): void {
    if (this.mode !== 'external') return;
    const key = id.startsWith('comments:') ? `intake:${id.slice('comments:'.length)}` : id;
    if (!key.startsWith('intake:') && !key.startsWith('source:')) return;
    const now = this.now();
    for (const [k, at] of this.wakes) if (now - at > 120_000) this.wakes.delete(k);
    this.wakes.set(key, now);
  }

  podList(): PodState[] {
    return [...this.pods.values()].map((p) => ({ ...p, silent: !this.alive(p) })).sort((a, b) => a.first - b.first);
  }

  /** A change of who runs a group is logged and audited once: a fallback to core is never silent. */
  private say(g: PollerGroup, p: PodState | undefined): void {
    const now = p ? `pod:${p.pod}` : 'inline';
    const before = this.lastSaid.get(g);
    if (before === now) return;
    // the first look before any pod spoke within the grace is not a fallback yet
    if (!p && !before && !this.pods.size && this.now() - this.started < this.graceMs) return;
    this.lastSaid.set(g, now);
    const why = p ? `poller pod ${p.pod}` : this.why(g);
    this.o.log?.(`pollers ${g}: ${p ? `run by ${why}` : why}`);
    try { this.o.store.audit({ actor: 'core', kind: p ? 'pollers.external' : 'pollers.fallback', data: { workspace: this.o.workspace, group: g, ...(p ? { pod: p.pod } : { why }) } }); } catch { /* the store is closing */ }
  }

  /**
   * A heartbeat (and the first hello): the pod's assignment, with the sign-in of exactly the intakes and sources it
   * runs. `token` is the name of the poller token; `allowed` the groups that token may take (empty: all).
   */
  async beat(token: string, allowed: string[], body: Record<string, unknown>): Promise<Assignment> {
    if (this.mode !== 'external') throw new PushError(409, 'this core runs its pollers itself (DOP_POLLERS=inline): start it with DOP_POLLERS=external');
    const pod = cap(body.pod, 63);
    if (!POD.test(pod)) throw new PushError(400, 'pod: the name of the pod (letters, digits, . _ -)');
    const want = Array.isArray(body.groups) ? body.groups.filter((g): g is PollerGroup => POLLER_GROUPS.includes(g as PollerGroup)) : [];
    if (!want.length) throw new PushError(400, `groups: one or more of ${POLLER_GROUPS.join(', ')}`);
    const no = want.filter((g) => allowed.length && !allowed.includes(g));
    if (no.length) throw new PushError(403, `poller token ${token} may not run ${no.join(', ')}`);
    const only = Array.isArray(body.only) ? body.only.map((x) => cap(x, 200)).filter(Boolean).slice(0, 200) : [];
    const old = this.pods.get(pod);
    const now = this.now();
    const p: PodState = { pod, token, groups: want, only, first: old && old.token === token && this.alive(old) ? old.first : now, at: now, silent: false, ...(cap(body.version, 40) ? { version: cap(body.version, 40) } : {}) };
    this.pods.set(pod, p);
    // a pod that was away comes back: say so once
    for (const g of want) this.say(g, this.runner(g));
    const mine = (g: PollerGroup, id: string) => this.runner(g, id)?.pod === pod;
    const intakes = want.includes('intakes') && this.intakes ? (await this.intakes.remoteIntakes()).filter((x) => mine('intakes', x.id)) : [];
    const sources = want.includes('sources') && this.sources ? this.sources.remoteSources().filter((x) => mine('sources', x.id)) : [];
    const checks = want.includes('checks') && this.checks ? await this.checks.remoteChecks(pod, (id) => mine('checks', id), this.heartbeatMs * this.missed) : [];
    const egress = this.o.egress ? this.grant(pod, intakes, sources, checks) : undefined;
    // Run now: what this pod was given and a person asked to run goes now, once
    const run = [...intakes, ...sources].map((x) => x.id).filter((id) => { const at = this.wakes.get(id); return at !== undefined && now - at <= 120_000; });
    for (const id of run) this.wakes.delete(id);
    return { pod, heartbeatMs: this.heartbeatMs, missed: this.missed, intakes, sources, checks, ...(run.length ? { now: run } : {}), ...(egress ? { egress } : {}) };
  }

  /**
   * The egress grant of a pod: the hosts (and ports) of exactly what it was given now, renewed with every heartbeat (the
   * token stays). The grants of pods gone silent are taken back.
   */
  private grant(pod: string, intakes: RemoteIntake[], sources: RemoteSource[], checks: RemoteCheck[]): Assignment['egress'] {
    const e = this.o.egress!;
    for (const p of this.pods.values()) if (!this.alive(p)) e.proxy.revoke(`poller-${p.pod}`, this.o.workspace);
    const { hosts, ports } = pollerEgressHosts({ intakes, sources, checks }, e.kube);
    const user = `poller-${pod}`;
    const token = e.proxy.grant({ task: user, workspace: this.o.workspace, hosts, ports });
    return { url: e.url, user, token };
  }

  /**
   * What a pod read. Only for a poller this pod runs now (so a pod cannot speak for an intake it was not given), and once
   * per `once` key: a retry after a lost answer changes nothing.
   */
  async push(token: string, body: Record<string, unknown>): Promise<{ ok: true; already?: true }> {
    if (this.mode !== 'external') throw new PushError(409, 'this core runs its pollers itself (DOP_POLLERS=inline)');
    const pod = cap(body.pod, 63);
    const p = this.pods.get(pod);
    if (!p || p.token !== token) throw new PushError(409, `pod ${pod || '?'} has not said hello with this token: send a heartbeat first`);
    const once = cap(body.once, 200);
    if (!/^[A-Za-z0-9:._#/@-]{8,200}$/.test(once)) throw new PushError(400, 'once: a key of 8 to 200 characters');
    const poller = cap(body.poller, 200);
    const group: PollerGroup | undefined = poller.startsWith('intake:') ? 'intakes' : poller.startsWith('source:') ? 'sources' : poller.startsWith('watch:') ? 'checks' : undefined;
    if (!group) throw new PushError(400, `poller: intake:<source>, source:<name> or watch:<kind>, not ${poller}`);
    if (this.runner(group, poller)?.pod !== pod) throw new PushError(409, `${poller} is not run by pod ${pod} now`);
    const key = `${pod}:${once}`;
    if (this.o.store.hasSeen('poller-push', key)) return { ok: true, already: true };
    const ms = typeof body.ms === 'number' && Number.isFinite(body.ms) && body.ms >= 0 ? Math.min(body.ms, 3_600_000) : undefined;
    const kind = body.kind;
    const name = poller.slice(poller.indexOf(':') + 1);
    try {
      if (group === 'intakes') {
        if (!this.intakes) throw new PushError(409, 'this core reads no intakes');
        if (kind === 'tickets') this.intakes.takeTickets(name, tickets(body.tickets), ms);
        else if (kind === 'comments') {
          const plan = body.plan as { firstLook?: unknown; at?: unknown } | undefined;
          const at = typeof plan?.at === 'number' && Number.isFinite(plan.at) ? plan.at : 0;
          const firstLook = Array.isArray(plan?.firstLook) ? plan!.firstLook.map((x) => cap(x, 200)).filter(Boolean).slice(0, 5000) : [];
          this.intakes.takeComments(name, { firstLook, at }, comments(body.comments), ms);
        } else if (kind === 'error') this.intakes.takeError(body.part === 'comments' ? `comments:${name}` : poller, this.errorText(body), ms);
        else throw new PushError(400, 'kind: tickets, comments or error for an intake');
      } else if (group === 'checks') {
        if (!this.checks) throw new PushError(409, 'this core has no watches');
        const watch = typeof body.watch === 'number' && Number.isInteger(body.watch) && body.watch > 0 ? body.watch : undefined;
        if (watch === undefined) throw new PushError(400, 'watch: the id of the wait');
        if (kind === 'probe') await this.checks.takeCheck(pod, watch, name, probeResult(body), ms);
        else if (kind === 'error') await this.checks.takeCheck(pod, watch, name, { error: this.errorText(body) }, ms);
        else throw new PushError(400, 'kind: probe or error for a watch');
      } else {
        if (!this.sources) throw new PushError(409, 'this core reads no sources');
        if (kind === 'lists') this.sources.takeLists(name, body.lists, ms);
        else if (kind === 'alerts') this.sources.takeAlerts(name, body.alerts, ms);
        else if (kind === 'error') this.sources.takeError(name, this.errorText(body), ms);
        else throw new PushError(400, 'kind: lists, alerts or error for a source');
      }
    } catch (e) {
      if (e instanceof PushError) throw e;
      const code = (e as { code?: string }).code;
      throw new PushError(code === 'off' ? 409 : code === 'unknown' ? 404 : 400, (e as Error).message);
    }
    this.o.store.markSeen('poller-push', key, 2 * 86_400_000);
    return { ok: true };
  }

  private errorText(body: Record<string, unknown>): string {
    const e = cap(body.error, 1000) || 'failed';
    return this.o.redact ? this.o.redact(e) : e;
  }
}

/** A probe's outcome from a pod, checked: one of the three states, a capped line, a small detail or none. */
function probeResult(b: Record<string, unknown>): CheckOutcome {
  const state = b.state;
  if (state !== 'pending' && state !== 'ok' && state !== 'failed') throw new PushError(400, 'state: pending, ok or failed');
  const summary = cap(b.summary, 500) || state;
  let detail: unknown;
  if (b.detail !== undefined) { try { const j = JSON.stringify(b.detail); if (j.length <= 4096) detail = JSON.parse(j); } catch { /* left out */ } }
  return { state, summary, ...(detail !== undefined ? { detail } : {}) };
}

/** Tickets from a pod, checked: what is not a ticket is dropped, every string capped. */
function tickets(v: unknown): PolledTicket[] {
  if (!Array.isArray(v)) throw new PushError(400, 'tickets: a list');
  if (v.length > 5000) throw new PushError(413, 'tickets: at most 5000 in one push');
  return v.flatMap((x) => {
    if (!x || typeof x !== 'object') return [];
    const t = x as Record<string, unknown>;
    const key = cap(t.key, 200), title = cap(t.title, 500);
    if (!key || !title) return [];
    return [{ key, title, ...(cap(t.body, 64_000) ? { body: cap(t.body, 64_000) } : {}), ...(cap(t.requester, 200) ? { requester: cap(t.requester, 200) } : {}) }];
  });
}

function comments(v: unknown): TicketComment[] {
  if (!Array.isArray(v)) throw new PushError(400, 'comments: a list');
  if (v.length > 5000) throw new PushError(413, 'comments: at most 5000 in one push');
  return v.flatMap((x) => {
    if (!x || typeof x !== 'object') return [];
    const c = x as Record<string, unknown>;
    const key = cap(c.key, 200), id = cap(c.id, 200);
    const at = typeof c.at === 'number' && Number.isFinite(c.at) ? c.at : NaN;
    if (!key || !id || Number.isNaN(at)) return [];
    const edited = typeof c.edited === 'number' && Number.isFinite(c.edited) ? c.edited : undefined;
    return [{ key, id, author: cap(c.author, 200), text: cap(c.text, 20_000), at, ...(edited !== undefined ? { edited } : {}) }];
  });
}
