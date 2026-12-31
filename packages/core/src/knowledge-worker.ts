/**
 * The knowledge worker (SPEC §5.22.8): every new or changed proposed fact is scored, read only, and the score with its
 * grounds is kept in the fact's source JSON (`source.score`). Core then decides (knowledge-accept.ts, scope `scored`):
 * at or above the line it is added by itself with Undo, below it waits under To review; a permission kind always waits.
 *
 * - **The queue** is derived from the records, no table of its own: the proposed facts without a score of this version
 *   for their text as it is now, the unscored first; a score older than a day is made again (staleness changes).
 * - **Inline** (`DOP_KNOWLEDGE_WORKER=inline`, the default): core scores a few items a minute from its loop.
 * - **External** (`external`): a process of its own (`dop server knowledge-worker`, compose and Kubernetes manifests
 *   beside the pollers') says hello with a heartbeat on the internal API with its own token (role `knowledge`) and gets
 *   the items due with their looks and the read-only sign-in of exactly those repositories; it pushes what it found with
 *   a once key; core checks the push, adds its own grounds (sources, chains, contradictions, settings) and writes the
 *   score. One live process takes the items; each item is handed to one at a time. Silent for 3 heartbeats: core does
 *   not score in its place, the items wait and Health says so; nothing is added without a score.
 * - **Off** (`off`, or the stop switch in Settings → Knowledge): nothing is scored; new items go to To review as today.
 * - **Limits.** No model is called (Spend is unchanged): code and read-only looks only. At most PER_RUN items a run,
 *   PER_DAY a day, CHECKS_PER_ITEM looks an item; the kill switch pauses it.
 */
import type { Catalogue } from '@devops-operator/resources';
import { KnowledgeError, type Fact, type FactScore, type KnowledgeStore, type StateStore } from '@devops-operator/state';
import { KnowledgeTree } from './knowledge.js';
import { CHECK_KINDS, CHECKS_PER_ITEM, planChecks, runChecks, settingCheck, type CheckJob, type LookFor } from './knowledge-look.js';
import { UNSURE_HIGH, UNSURE_LOW } from './knowledge-desk.js';
import { DISCARD_BELOW, discardReason, type DiscardReason, type OneOffModel } from './knowledge-discard.js';
import type { AutoApply, Batch } from './knowledge-accept.js';
import { ARBITER_MIN } from './knowledge-arbiter.js';
import { citedCounts } from './knowledge-used.js';
import {
  Chains, SCORE_LINE, TRANSIENT, ageDays, anchorKey, anchorsOf, chainOf, differsInValue, effectOf, itemStamp, liveScore, permissionRule, prStateIn, scoreOf, sourceType, taskKeysIn,
  type Anchor, type CheckResult, type ScoreInput,
} from './knowledge-score.js';
import type { QuickReview } from './knowledge-quick.js';
import { makeRedactor } from './redact.js';
import { sameWorkspace } from './profile-rename.js';

export type WorkerMode = 'inline' | 'external' | 'off';
export const WORKER_MODES: WorkerMode[] = ['inline', 'external', 'off'];
export const PER_RUN = 10;
export const PER_DAY = 300;
/** "Check all": at most this many at once. */
export const CHECK_ALL_MAX = 200;
const RESCORE_MS = 86_400_000;
const TICK_MS = 60_000;
const DAY = 86_400_000;
const SETTINGS_KEY = 'P:knowledge-worker';
const POD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const cap = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');

export class WorkerError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** One item handed to the worker process: what to look at, nothing of the store. */
export interface WorkItem { ref: string; stamp: string; jobs: CheckJob[] }
export interface WorkerAssignment {
  pod: string;
  heartbeatMs: number;
  missed: number;
  items: WorkItem[];
  /** The read-only sign-in of exactly the repositories these items name (Gitea). */
  signins: Record<string, { url: string; token: string }>;
  /** Why nothing is handed now (stopped, the kill switch, today's cap), when so. */
  paused?: string;
}

export interface KnowledgeWorkerOptions {
  store: StateStore;
  know: KnowledgeStore;
  workspace: string;
  catalogue: () => Catalogue;
  mode?: WorkerMode;
  /** The review's own view: conflict groups (the existing conflict logic) and dop's recommended answer. */
  quick?: Pick<QuickReview, 'questions'>;
  /** Core's read of a repository's code host (inline, and Check all). */
  lookFor?: LookFor;
  /** The read-only Gitea sign-in of a repository, handed to the worker process with the items that name it. */
  signinFor?: (repo: string) => { url: string; token: string } | undefined;
  /** The commit of the build that runs now (the live-build compare). */
  live?: () => string | undefined;
  /** Core's own settings a claim may name, each on or off (never a secret). */
  settings?: () => Record<string, boolean | undefined>;
  /** Auto-discard and the decisions it records (SPEC §5.22.8); without it nothing is discarded. */
  auto?: Pick<AutoApply, 'policy' | 'discard' | 'batches' | 'decision' | 'update' | 'correct'>;
  /** Rule 4's model, for the drafts the patterns could not place. */
  oneOff?: OneOffModel;
  heartbeatMs?: number;
  missed?: number;
  now?: () => number;
  log?: (s: string) => void;
}

interface Pod { pod: string; token: string; first: number; at: number; version?: string }
interface Ctx {
  chains: Chains;
  /** Per fact ref: the Done tasks that cited it (knowledge.used), by chain. */
  usedBy: Map<string, { task: string; chain: string }[]>;
  accepted: { f: Fact; anchors: Anchor[]; keys: Set<string>; chain?: string }[];
  conflicts: Map<string, string[]>;
  rec: Map<string, 'accept' | 'reject'>;
  /** The review's duplicate groups: a proposed ref → the confirmed refs it repeats (exact, same name, or the model at least DUP_MIN sure). */
  dups: Map<string, string[]>;
  settings: Record<string, boolean | undefined>;
}
/** A duplicate group the model found counts for auto-discard from this sureness on. */
export const DUP_MIN = 0.8;
/** Second-opinion auto-resolve: the arbiter at least this sure (its own threshold). */
const RESOLVE_KEY = 'W:auto-resolved';
export interface Resolved { key: string; action: 'kept' | 'corrected'; why: string; question: string; at: number; batch?: string; undone?: { at: number; by: string } }

export class KnowledgeWorker {
  readonly mode: WorkerMode;
  readonly heartbeatMs: number;
  readonly missed: number;
  private readonly pods = new Map<string, Pod>();
  /** Items handed to a pod, until when. */
  private readonly leases = new Map<string, { pod: string; until: number }>();
  private ticked = 0;
  private busy = false;
  private readonly redact = makeRedactor();
  private last?: { at: number; scored: number; errors: string[]; by: string };

  constructor(private readonly o: KnowledgeWorkerOptions) {
    this.mode = o.mode ?? 'inline';
    this.heartbeatMs = o.heartbeatMs ?? 15_000;
    this.missed = o.missed ?? 3;
  }
  private get now(): number { return (this.o.now ?? Date.now)(); }

  // ---------------------------------------------------------------- the stop switch (a person's)
  settings(): { on: boolean; by: string | null; at: number | null } {
    const d = this.o.know.getDraft<{ on?: boolean; by?: string; at?: number }>(SETTINGS_KEY)?.draft ?? {};
    return { on: d.on !== false, by: d.by ?? null, at: d.at ?? null };
  }
  setOn(by: string, on: unknown): ReturnType<KnowledgeWorker['settings']> {
    if (typeof on !== 'boolean') throw new KnowledgeError(400, 'on is true or false');
    this.o.know.setDraft(SETTINGS_KEY, { on, by, at: this.now });
    this.o.store.audit({ actor: by, kind: 'knowledge.worker.switch', data: { workspace: this.o.workspace, on } });
    return this.settings();
  }
  /** Why the worker scores nothing now, or undefined. */
  paused(): string | undefined {
    if (this.mode === 'off') return 'off (DOP_KNOWLEDGE_WORKER=off)';
    if (!this.settings().on) return 'stopped in Settings → Knowledge';
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) return 'the kill switch is on';
    if (this.today() >= PER_DAY) return `today's cap of ${PER_DAY} is reached`;
    return undefined;
  }
  /** Items scored in the last 24 hours (the daily cap counts them). */
  today(): number {
    return this.o.store.auditOf(['knowledge.scored'], { sinceMs: this.now - DAY }).filter((r) => sameWorkspace(this.o.workspace, (r.data as { workspace?: string }).workspace) && !(r.data as { check?: boolean }).check).length;
  }

  // ---------------------------------------------------------------- the queue
  /** The proposed facts that need a score now: none of this version for the text as it is, or one older than a day. */
  queue(limit = PER_RUN): Fact[] {
    const out: { f: Fact; key: number }[] = [];
    for (const f of this.o.know.listFacts({ status: ['proposed'], limit: 5000 })) {
      const s = liveScore(f);
      if (s && this.now - s.at < RESCORE_MS) continue;
      out.push({ f, key: s ? s.at : f.created - 1e15 });
    }
    return out.sort((a, b) => a.key - b.key).slice(0, limit).map((x) => x.f);
  }

  // ---------------------------------------------------------------- what core knows about an item
  private tree(): KnowledgeTree { return new KnowledgeTree(this.o.catalogue(), this.o.workspace); }
  /** The repository of a node: its own (…/repo:gitea:owner/name), else its Service's first. */
  repoOf(node: string, tree = this.tree()): string | undefined {
    const m = /\/repo:[a-z]+:([^/]+\/[^/]+)/.exec(node);
    if (m) return m[1];
    const svc = /^service:([^/]+)/.exec(node)?.[1];
    return svc ? tree.services.get(svc)?.repos?.[0]?.repo : undefined;
  }
  /**
   * Which Done tasks cited each fact: citedCounts (knowledge-used.ts) says which refs any Done task cited; for those the
   * audit rows say which tasks, so a fact's own task chain is left out (it does not confirm itself).
   */
  private usedBy(chains: Chains): Ctx['usedBy'] {
    const out: Ctx['usedBy'] = new Map();
    const since = this.now - 90 * DAY;
    const counts = citedCounts(this.o.store, { since });
    const any = new Set([...counts].filter(([r, c]) => c.doneTasks > 0 && /^F\d+$/.test(r)).map(([r]) => r));
    if (!any.size) return out;
    const state = new Map<string, string | undefined>();
    for (const row of this.o.store.auditOf(['knowledge.used'], { sinceMs: since })) {
      const task = row.task;
      const cited = (row.data as { cited?: unknown }).cited;
      if (!task || !Array.isArray(cited)) continue;
      if (!state.has(task)) state.set(task, this.o.store.getTask(task)?.state);
      if (state.get(task) !== 'Done') continue;
      for (const ref of cited) {
        if (typeof ref !== 'string' || !any.has(ref)) continue;
        const l = out.get(ref) ?? [];
        if (!l.some((x) => x.task === task)) l.push({ task, chain: chains.root('task', task) });
        out.set(ref, l);
      }
    }
    return out;
  }
  private context(): Ctx {
    const chains = new Chains();
    const all = this.o.know.listFacts({ status: ['confirmed', 'proposed'], limit: 20_000 });
    // a task whose title names another task, a work item that names a task: one chain
    for (const f of all) {
      const o = f.source.origin;
      if (!o) continue;
      for (const k of taskKeysIn(o.title)) if (o.kind !== 'task' || k !== o.ref) chains.join(chains.root(o.kind, o.ref), chains.root('task', k));
    }
    // a chat and the task it made are one source
    for (const r of this.o.store.auditOf(['chat.from', 'chat.direct.created'], { sinceMs: this.now - 90 * DAY })) {
      const d = r.data as { workspace?: string; chat?: string };
      if (r.task && d.chat && sameWorkspace(this.o.workspace, d.workspace)) chains.join(chains.root('chat', String(d.chat)), chains.root('task', r.task));
    }
    const tree = this.tree();
    const accepted = all.filter((f) => f.status === 'confirmed').map((f) => { const anchors = anchorsOf(f.text, this.repoOf(f.node, tree)); return { f, anchors, keys: new Set(anchors.map(anchorKey)), chain: chainOf(chains, f) }; });
    const conflicts = new Map<string, string[]>();
    const rec = new Map<string, 'accept' | 'reject'>();
    const dups = new Map<string, string[]>();
    try {
      const q = this.o.quick?.questions();
      for (const g of q?.review.groups ?? []) {
        if (g.kind !== 'conflict') continue;
        const confirmed = g.members.filter((m) => m.status === 'confirmed').map((m) => m.ref);
        for (const m of g.members) if (m.status !== 'confirmed' && confirmed.length) conflicts.set(m.ref, confirmed);
      }
      for (const g of q?.review.groups ?? []) {
        if (g.kind !== 'duplicate' || (g.how === 'model' && g.confidence < DUP_MIN)) continue;
        const confirmed = g.members.filter((m) => m.status === 'confirmed').map((m) => m.ref);
        for (const m of g.members) if (m.status === 'proposed' && confirmed.length) dups.set(m.ref, confirmed);
      }
      for (const x of q?.questions ?? []) for (const p of x.kind === 'batch' ? x.parts ?? [] : [x]) {
        const a = p.answers.find((y) => y.recommended);
        if (p.kind !== 'item' || !a || (a.action !== 'accept' && a.action !== 'reject')) continue;
        // only an answer the review preselects counts (the desk's rule, deskPick): an unsure one shows "You decide"
        const c = /^F\d+$/.test(p.id) ? this.o.know.getFact(Number(p.id.slice(1)))?.source.confidence : undefined;
        const unsure = p.by !== 'dop' && (typeof c !== 'number' || (c >= UNSURE_LOW && c < UNSURE_HIGH));
        if (!unsure) rec.set(p.id, a.action);
      }
    } catch (e) { this.o.log?.(`knowledge worker: the review could not be read (${(e as Error).message}); scored without it`); }
    return { chains, accepted, conflicts, rec, dups, usedBy: this.usedBy(chains), settings: this.o.settings?.() ?? {} };
  }

  /** The looks of one item. */
  jobsOf(f: Fact, tree = this.tree()): CheckJob[] { return planChecks(f.text, anchorsOf(f.text, this.repoOf(f.node, tree)), this.o.live?.()); }

  /** The score of one item from what the looks found, with core's own grounds. Exported for the tests through the class. */
  scoreWith(f: Fact, results: CheckResult[], ctx: Ctx = this.context()): FactScore {
    const ref = `F${f.id}`;
    const anchors = anchorsOf(f.text, this.repoOf(f.node));
    const keys = new Set(anchors.map(anchorKey));
    const chain = chainOf(ctx.chains, f);
    const corroborators: ScoreInput['corroborators'] = [];
    const contradictions: ScoreInput['contradictions'] = (ctx.conflicts.get(ref) ?? []).map((r) => ({ ref: r, why: 'the clean-up found a conflict' }));
    const superseded: ScoreInput['superseded'] = [];
    const replacements: ScoreInput['replacements'] = [];
    const transient = TRANSIENT.test(f.text);
    for (const a of ctx.accepted) {
      if (a.f.id === f.id || a.f.id === f.replaces) continue;
      // two close texts that differ in a value are two facts: a possible replacement, never a corroboration
      const diff = a.f.node === f.node ? differsInValue(f.text, a.f.text) : undefined;
      if (diff) { replacements.push({ ref: `F${a.f.id}`, why: diff }); continue; }
      const shared = anchors.filter((x) => a.keys.has(anchorKey(x)));
      if (shared.length) {
        for (const x of shared) {
          if (x.kind !== 'pr') continue;
          const mine = prStateIn(f.text, x.n), theirs = prStateIn(a.f.text, x.n);
          if (mine && theirs && mine !== theirs && a.f.updated > f.created && !contradictions.some((c) => c.ref === `F${a.f.id}`)) contradictions.push({ ref: `F${a.f.id}`, why: `${x.repo}#${x.n} is ${theirs} there, ${mine} here` });
        }
        const strong = shared.some((x) => x.kind !== 'unit') || shared.length >= 2;
        if (strong && chain && a.chain && a.chain !== chain) corroborators.push({ ref: `F${a.f.id}`, chain: a.chain });
      }
      // a newer fact of the same chain: the older passing state of that chain is superseded
      if (transient && chain && a.chain === chain && a.f.created > f.created + 3_600_000) superseded.push({ ref: `F${a.f.id}`, why: `newer (${new Date(a.f.created).toISOString().slice(0, 10)})` });
    }
    const set = settingCheck(f.text, ctx.settings);
    const checks = [...results, ...(set ? [set] : [])];
    const task = f.source.origin?.kind === 'task' ? f.source.origin.ref : f.source.task;
    const state = task ? this.o.store.getTask(task)?.state : undefined;
    const input: ScoreInput = {
      source: sourceType(f), confidence: typeof f.source.confidence === 'number' ? f.source.confidence : null, rec: ctx.rec.get(ref) ?? null,
      corroborators, contradictions, outcome: state === 'Done' ? 'done' : state === 'Failed' ? 'failed' : null, text: f.text, ageDays: ageDays(f, this.now),
      checks, superseded, replacements, effect: effectOf(f),
      usedBy: (ctx.usedBy.get(ref) ?? []).filter((u) => u.chain !== chain).map((u) => u.task), ...(permissionRule(f) ? { person: permissionRule(f)! } : {}),
    };
    const s = scoreOf(input);
    const { effect, ...rest } = s;
    return { ...rest, grounds: [...rest.grounds, { kind: 'effect', label: `what it does: ${effect}`, points: 0 }], stamp: itemStamp(f), at: this.now, by: 'core' };
  }

  /** Write a score (core is the only writer), audited. */
  private write(f: Fact, s: FactScore, by: string, check = false): FactScore {
    const now = this.o.know.getFact(f.id);
    if (!now || now.status !== 'proposed' || itemStamp(now) !== s.stamp) throw new WorkerError(409, `F${f.id} changed since it was handed out`);
    const score = { ...s, by };
    this.o.know.setScore(f.id, score);
    this.o.store.audit({ actor: by, kind: 'knowledge.scored', data: { workspace: this.o.workspace, fact: f.id, value: score.value, line: SCORE_LINE, ...(score.person ? { person: true } : {}), ...(score.capped ? { capped: true } : {}), unchecked: score.unchecked.length, ...(check ? { check: true } : {}) } });
    return score;
  }

  // ---------------------------------------------------------------- inline: core scores
  /** Score these facts now with core's own reads. `check`: a person's Check all (it does not count against the day). */
  async scoreNow(facts: Fact[], by = 'core', check = false): Promise<{ scored: number; errors: string[] }> {
    const ctx = this.context();
    const tree = this.tree();
    const res = { scored: 0, errors: [] as string[] };
    for (const f of facts) {
      try {
        const results = await runChecks(this.jobsOf(f, tree), this.o.lookFor ?? (() => undefined), this.redact);
        this.write(f, this.scoreWith(f, results, ctx), by, check);
        res.scored++;
      } catch (e) { res.errors.push(`F${f.id}: ${this.redact((e as Error).message)}`); }
    }
    return res;
  }
  /** From the core loop: once a minute, PER_RUN items, inline mode only. Never throws. */
  async tick(force = false): Promise<void> {
    if (this.busy) return;
    if (!force && this.now - this.ticked < TICK_MS) return;
    this.ticked = this.now;
    if (this.paused()) return;
    this.busy = true;
    try {
      if (this.mode === 'inline') {
        const due = this.queue(Math.min(PER_RUN, PER_DAY - this.today()));
        if (due.length) {
          const r = await this.scoreNow(due);
          this.last = { at: this.now, scored: r.scored, errors: r.errors.slice(0, 5), by: 'core' };
          if (r.errors.length) this.o.log?.(`knowledge worker: ${r.errors.slice(0, 3).join('; ')}`);
        }
      }
      // core's own part in every mode: discard what is not knowledge, resolve what the arbiter and a live read agree on
      if (this.mode !== 'off') { await this.discardNow(); await this.resolveNow(); }
    } catch (e) { this.o.log?.(`knowledge worker: ${(e as Error).message}`); } finally { this.busy = false; }
  }

  // ---------------------------------------------------------------- auto-discard (SPEC §5.22.8)
  /** What auto-discard would drop now, and why (nothing is changed). A dry run, and the step before discardNow. */
  discardPlan(ctx: Ctx = this.context()): { fact: Fact; reason: DiscardReason }[] {
    const p = this.o.auto?.policy();
    const below = p?.discardBelow ?? DISCARD_BELOW;
    const out: { fact: Fact; reason: DiscardReason }[] = [];
    for (const f of this.o.know.listFacts({ status: ['proposed'], limit: 5000 })) {
      const reason = discardReason({ fact: f, score: f.source.score, accepted: ctx.accepted, dups: ctx.dups, rec: ctx.rec.get(`F${f.id}`) ?? null, below, model: this.o.oneOff?.verdict(f) ?? undefined });
      if (reason) out.push({ fact: f, reason });
    }
    return out;
  }
  /**
   * Drop what the four rules say, as one batch with Bring back (policy `discard`, on by default; the kill switch stops
   * it). Before that, rule 4's model is asked about up to ONE_OFF_BATCH drafts the patterns could not place.
   */
  async discardNow(): Promise<Batch | undefined> {
    const auto = this.o.auto;
    if (!auto || !auto.policy().discard || this.o.store.isDenied([`workspace:${this.o.workspace}`])) return undefined;
    const ctx = this.context();
    if (this.o.oneOff && !this.o.oneOff.blocked()) {
      const placed = new Set(this.discardPlan(ctx).map((x) => x.fact.id));
      const ask = this.o.know.listFacts({ status: ['proposed'], limit: 5000 })
        .filter((f) => !placed.has(f.id) && f.source.kind === 'learned' && !f.source.score?.person && this.o.oneOff!.verdict(f) === undefined);
      if (ask.length) { try { await this.o.oneOff.ask(ask, this.redact); } catch (e) { this.o.log?.(`knowledge worker: the one-off check: ${(e as Error).message}`); } }
    }
    const plan = this.discardPlan(ctx);
    if (!plan.length) return undefined;
    return auto.discard('dop:auto-discard', plan.map((x) => ({ fact: x.fact.id, reason: x.reason })));
  }

  // ---------------------------------------------------------------- second opinions the arbiter and a live read settle
  resolved(): Resolved[] { return (this.o.know.getDraft<Resolved[]>(RESOLVE_KEY)?.draft ?? []).filter((r) => this.now - r.at <= 7 * DAY); }
  private saveResolved(list: Resolved[]): void { this.o.know.setDraft(RESOLVE_KEY, list.filter((r) => this.now - r.at <= 7 * DAY).slice(-500)); }
  /**
   * A second opinion disagrees, the arbiter took a side (at least ARBITER_MIN sure), and a fresh live read of the
   * facts says the same: kept (the read holds the decided text, none false) or corrected (the read finds it false and
   * the arbiter sides with the second opinion). Anything else stays for a person. Each is listed with Undo.
   */
  async resolveNow(): Promise<Resolved[]> {
    const auto = this.o.auto;
    if (!auto || !auto.policy().discard || this.o.store.isDenied([`workspace:${this.o.workspace}`])) return [];
    const tree = this.tree();
    const done: Resolved[] = [];
    for (const b of auto.batches()) {
      if (b.mode === 'correction' || b.mode === 'discard') continue;
      for (const d of b.decisions) {
        const op = d.opinion, arb = op?.arbiter;
        if (!op || d.undone || op.verdict !== 'disagree' || op.state !== 'open' || !arb || arb.side === 'unsure' || arb.confidence < ARBITER_MIN || arb.at < op.at) continue;
        const facts = d.refs.filter((r) => /^F\d+$/.test(r)).map((r) => this.o.know.getFact(Number(r.slice(1)))).filter((f): f is Fact => !!f && f.status === 'confirmed');
        if (!facts.length || facts.length !== d.refs.length) continue;
        const results: CheckResult[] = [];
        for (const f of facts) results.push(...await runChecks(this.jobsOf(f, tree), this.o.lookFor ?? (() => undefined), this.redact));
        const falsified = results.filter((r) => r.ok === false), held = results.filter((r) => r.ok === true);
        const key = `${b.id}/${d.n}`;
        if (arb.side === 'decision' && held.length && !falsified.length) {
          auto.update(key, (x) => { x.opinion = { ...x.opinion!, state: 'kept', by: 'policy' }; });
          const why = `the arbiter sides with the decision, and a live read holds: ${held.map((r) => `${r.label}: ${r.note}`).join('; ')}`.slice(0, 300);
          this.o.store.audit({ actor: 'dop:auto-resolve', kind: 'knowledge.second.keep', data: { workspace: this.o.workspace, decision: key, auto: true, why } });
          done.push({ key, action: 'kept', why, question: d.question, at: this.now });
        } else if (arb.side === 'second' && falsified.length && op.suggest) {
          try {
            const c = auto.correct('dop:auto-resolve', key, op.suggest, { auto: true });
            auto.update(key, (x) => { x.opinion = { ...x.opinion!, state: 'corrected', by: 'policy', correction: c.id }; });
            const why = `the arbiter sides with the second opinion, and a live read disagrees with the decision: ${falsified.map((r) => `${r.label}: ${r.note}`).join('; ')}`.slice(0, 300);
            this.o.store.audit({ actor: 'dop:auto-resolve', kind: 'knowledge.second.correct', data: { workspace: this.o.workspace, decision: key, answer: op.suggest, batch: c.id, auto: true, why } });
            done.push({ key, action: 'corrected', why, question: d.question, at: this.now, batch: c.id });
          } catch (e) { this.o.log?.(`knowledge worker: resolve ${key}: ${(e as Error).message}`); }
        }
      }
    }
    if (done.length) this.saveResolved([...this.resolved(), ...done]);
    return done;
  }
  /** Undo an auto-resolve (a person): a kept doubt opens again; a correction is undone and its doubt opens again. */
  unresolve(by: string, key: unknown, undoBatch: (batch: string) => void): Resolved {
    const list = this.resolved();
    const r = list.find((x) => x.key === key && !x.undone);
    if (!r) throw new KnowledgeError(404, `nothing resolved automatically as ${String(key ?? '')}`);
    if (r.action === 'corrected' && r.batch) undoBatch(r.batch);
    this.o.auto?.update(r.key, (x) => { if (x.opinion) x.opinion = { ...x.opinion, state: 'open', by }; });
    r.undone = { at: this.now, by };
    this.saveResolved(list);
    this.o.store.audit({ actor: by, kind: 'knowledge.auto.unresolve', data: { workspace: this.o.workspace, decision: r.key, action: r.action } });
    return r;
  }

  /**
   * Check all N (a person, Knowledge → To review): every waiting proposed fact is looked at again now, in core,
   * whatever the queue says. Returns the refs at or above the line that may be added (no permission kind, nothing held).
   */
  async checkAll(by: string, line = SCORE_LINE): Promise<{ checked: number; errors: string[]; passed: string[]; left: number }> {
    const facts = this.o.know.listFacts({ status: ['proposed'], limit: 5000 }).slice(0, CHECK_ALL_MAX);
    const r = await this.scoreNow(facts, by, true);
    const passed: string[] = [];
    for (const f of facts) {
      const s = liveScore(this.o.know.getFact(f.id));
      if (s && s.value >= line && !s.person && !s.capped) passed.push(`F${f.id}`);
    }
    this.o.store.audit({ actor: by, kind: 'knowledge.worker.check_all', data: { workspace: this.o.workspace, checked: r.scored, passed: passed.length, errors: r.errors.length } });
    return { checked: r.scored, errors: r.errors.slice(0, 10), passed, left: facts.length - passed.length };
  }

  // ---------------------------------------------------------------- external: a process of its own
  private alive(p: Pod): boolean { return this.now - p.at <= this.heartbeatMs * this.missed; }
  /** The process that takes the items now: the oldest live one. */
  private runner(): Pod | undefined { return [...this.pods.values()].filter((p) => this.alive(p)).sort((a, b) => a.first - b.first || a.pod.localeCompare(b.pod))[0]; }

  /** A heartbeat: the items due now (each leased to this process), their looks and the sign-in of those repositories. */
  beat(token: string, body: Record<string, unknown>): WorkerAssignment {
    if (this.mode !== 'external') throw new WorkerError(409, `this core scores knowledge ${this.mode === 'off' ? 'not at all' : 'itself'} (DOP_KNOWLEDGE_WORKER=${this.mode}): start it with DOP_KNOWLEDGE_WORKER=external`);
    const pod = cap(body.pod, 63);
    if (!POD.test(pod)) throw new WorkerError(400, 'pod: the name of the process (letters, digits, . _ -)');
    const old = this.pods.get(pod);
    const wasRunner = this.runner()?.pod;
    this.pods.set(pod, { pod, token, first: old && old.token === token && this.alive(old) ? old.first : this.now, at: this.now, ...(cap(body.version, 40) ? { version: cap(body.version, 40) } : {}) });
    if (!old || !this.alive(old)) this.o.store.audit({ actor: 'core', kind: 'knowledge.worker.hello', data: { workspace: this.o.workspace, pod } });
    const base = { pod, heartbeatMs: this.heartbeatMs, missed: this.missed, items: [] as WorkItem[], signins: {} };
    if (this.runner()?.pod !== pod) return { ...base, paused: `another process (${this.runner()?.pod ?? wasRunner}) takes the items` };
    const why = this.paused();
    if (why) return { ...base, paused: why };
    for (const [ref, l] of this.leases) if (l.until < this.now) this.leases.delete(ref);
    const tree = this.tree();
    const items: WorkItem[] = [];
    const signins: WorkerAssignment['signins'] = {};
    for (const f of this.queue(PER_RUN * 3)) {
      if (items.length >= Math.min(PER_RUN, PER_DAY - this.today())) break;
      const ref = `F${f.id}`;
      const l = this.leases.get(ref);
      if (l && l.pod !== pod) continue;
      const jobs = this.jobsOf(f, tree);
      for (const j of jobs) if ('repo' in j && !signins[j.repo]) { const s = this.o.signinFor?.(j.repo); if (s) signins[j.repo] = { url: s.url, token: s.token }; }
      this.leases.set(ref, { pod, until: this.now + this.heartbeatMs * this.missed });
      items.push({ ref, stamp: itemStamp(f), jobs });
    }
    return { ...base, items, signins };
  }

  /** What the process found for one item: checked, capped, and turned into the score by core. Once per `once` key. */
  push(token: string, body: Record<string, unknown>): { ok: true; already?: true; value?: number } {
    if (this.mode !== 'external') throw new WorkerError(409, `this core scores knowledge itself (DOP_KNOWLEDGE_WORKER=${this.mode})`);
    const pod = cap(body.pod, 63);
    const p = this.pods.get(pod);
    if (!p || p.token !== token) throw new WorkerError(409, `process ${pod || '?'} has not said hello with this token: send a heartbeat first`);
    const once = cap(body.once, 200);
    if (!/^[A-Za-z0-9:._#/@-]{8,200}$/.test(once)) throw new WorkerError(400, 'once: a key of 8 to 200 characters');
    const key = `${pod}:${once}`;
    if (this.o.store.hasSeen('knowledge-push', key)) return { ok: true, already: true };
    const ref = cap(body.ref, 20);
    const id = Number(/^F(\d{1,12})$/.exec(ref)?.[1]);
    const l = this.leases.get(ref);
    if (!id || !l || l.pod !== pod) throw new WorkerError(409, `${ref || '?'} is not handed to process ${pod} now`);
    const f = this.o.know.getFact(id);
    if (!f || f.status !== 'proposed' || itemStamp(f) !== cap(body.stamp, 40)) { this.leases.delete(ref); throw new WorkerError(409, `${ref} changed since it was handed out`); }
    // the looks it was given, and only those: what they found, capped and redacted again here
    const jobs = new Map(this.jobsOf(f).map((j) => [j.id, j]));
    const results: CheckResult[] = [];
    if (!Array.isArray(body.results) || body.results.length > CHECKS_PER_ITEM * 2) throw new WorkerError(400, `results: a list of at most ${CHECKS_PER_ITEM * 2}`);
    for (const x of body.results as Record<string, unknown>[]) {
      const rid = cap(x?.id, 300);
      const base = rid.startsWith('live:') ? `pr:${rid.slice(5)}` : rid;
      const j = jobs.get(base);
      if (!j || !(CHECK_KINDS as readonly string[]).includes(j.kind)) continue;
      const ok = x.ok === true ? true : x.ok === false ? false : null;
      // a look that only a person may make (a server) is never taken as made
      results.push({ id: rid, label: cap(x.label, 200) || rid, ok: j.kind === 'unit' ? null : ok, note: this.redact(cap(x.note, 300)), ...(x.stale === true ? { stale: true } : {}), ...(x.settles === true ? { settles: true } : {}) });
    }
    if (typeof body.error === 'string' && body.error) for (const j of jobs.values()) if (!results.some((r) => r.id === j.id)) results.push({ id: j.id, label: j.id, ok: null, note: this.redact(cap(body.error, 300)) });
    const s = this.write(f, this.scoreWith(f, results), `worker:${pod}`);
    this.leases.delete(ref);
    this.o.store.markSeen('knowledge-push', key, 2 * DAY);
    this.last = { at: this.now, scored: (this.last && this.now - this.last.at < 60_000 ? this.last.scored : 0) + 1, errors: [], by: `worker:${pod}` };
    return { ok: true, value: s.value };
  }

  // ---------------------------------------------------------------- health
  /** Health and the Pollers page: where it runs, its heartbeat, the queue, today against the cap. */
  status() {
    const r = this.runner();
    const had = [...this.pods.values()].sort((a, b) => b.at - a.at)[0];
    const silent = this.mode === 'external' && !r;
    return {
      mode: this.mode, on: this.settings().on, paused: this.paused() ?? null, line: SCORE_LINE,
      pod: r ? { name: r.pod, beat: r.at, version: r.version ?? null } : null,
      silent, note: silent ? (had ? `the worker process ${had.pod} is silent since ${new Date(had.at).toISOString().slice(11, 19)} UTC (${this.missed} heartbeats missed): the items wait, nothing is added without a score` : 'no worker process has said hello: the items wait, nothing is added without a score') : null,
      queue: this.queue(5000).length, today: this.today(), perDay: PER_DAY, perRun: PER_RUN, model: false,
      last: this.last ? { at: this.last.at, scored: this.last.scored, errors: this.last.errors, by: this.last.by } : null,
    };
  }
}
