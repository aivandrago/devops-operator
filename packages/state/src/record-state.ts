/**
 * StateStore in the record mode (ADR docs/adr/0001-store-record.md §2.3): every method
 * on the profile's record in the store (record-db.ts). Each method that writes is
 * one store transaction; what must be decided by reading first is decided by reading the one
 * writer's memory (or the store) inside `tx`, whose conditions make the decision hold at the commit.
 *
 */
import { canonicalJson, sha256 } from './hash.js';
import { KnowledgeStore } from './knowledge.js';
import { cmp, type RecTable, type RecordDb, type Row, type Tx } from './record-db.js';
import type { RecordProfile } from './record-profile.js';
import { AuditKinds, PollerRings } from './record-caches.js';
import { GENESIS_HASH, auditRowHash } from './record-util.js';
import {
  StateError, TTL,
  type Approval, type AuditInput, type AuditRow, type AuditVerify, type ClaimResult, type Plan, type PlanStep,
  type Ask, type AskDraft, type OutboxDraft, type OutboxInput, type OutboxStatus, type Finding, type FindingInput, type FindingMute, type FindingLink, type ChatMessage, type ChatSummary, type ChatTags, type FindingStatus, type AskReply, type AskStatus, type Lease, type LeaseStatus, type PollerBucket, type PollerRunInput, type PollerRunRow, type PollerStats, type SessionEvent, type SessionEventInput, type SessionSummary, type StateStore, type StepRecord, type Task, type TaskState, type TaskTimes, type TaskEstimateRecord, type Watch, type WatchStatus,
  type DecisionRecord, type DecisionEvent, type DecisionInput, type DecisionStatus, type StoreHealthView, type StoreMetricsView,
  type WorkItem, type WorkInput, type WorkChange, type WorkEvent, type WorkLink, type WorkStatus, type WorkLogInput, type WorkLogLine, type WorkLogStream, type WorkMessage, type ClusterRow, type JournalCall, type JournalClaim, type JournalRow, type JournalState, WORK_FINISHED, mergeLinks,
} from './store.js';

const QUARTER = 15 * 60_000;
const HOUR = 3_600_000;
const POLLER_RUNS = 50;
const YEAR = 365 * 86_400_000;

const json = (x: unknown): string | null => (x === undefined ? null : canonicalJson(x));
const parse = (s: unknown): unknown => (typeof s === 'string' ? JSON.parse(s) : undefined);
const nn = (x: unknown): boolean => x !== null && x !== undefined;
/** SQL's `x = ?` for a bound value (NULL equals nothing). */
const eq = (a: unknown, b: unknown): boolean => nn(a) && nn(b) && a === b;
const by = <T>(...keys: ((x: T) => unknown)[]) => (a: T, b: T): number => { for (const k of keys) { const x = cmp(k(a) as never, k(b) as never); if (x) return x; } return 0; };
const desc = <T>(k: (x: T) => unknown) => (a: T, b: T): number => cmp(k(b) as never, k(a) as never);
const lastInsert = (r: Row, col = 'id'): number => Number(r[col]);

export interface RecordStateOptions { now?: () => number; log?: (s: string) => void }

export class RecordStateStore implements StateStore {
  private readonly db: RecordDb;
  private readonly now: () => number;
  /** The store's own audit chain is written with every audit row (its head was the table's last row at the open). */
  /**
   * What this store derives from the record and keeps (the audit head, the store chain's state, the work log and
   * session indexes): one per open profile, shared by every store of it in this process, read again when the
   * record was (a lease that came back).
   */
  private get sh(): Derived {
    let d = derived.get(this.db);
    if (!d || d.epoch !== this.db.epoch) { d = { epoch: this.db.epoch, chainOn: false, logIdx: new Map(), outIdx: new Map() }; derived.set(this.db, d); this.openChain(d); }
    return d;
  }

  constructor(readonly profile: RecordProfile, opts: RecordStateOptions = {}) {
    this.db = profile.rows;
    this.now = opts.now ?? Date.now;
    void this.sh;
  }

  private t(name: string): RecTable { return this.db.t(name); }
  /**
   * The writer's copies (record-caches.ts), or undefined where they must not be used: a reader, a lease not held now,
   * inside a transaction (its reads see staged rows), a transaction's outcome not known yet.
   */
  /**
   * The largest id of a table keyed by an integer, when this writer knows it for sure (record-caches.ts rules: lease
   * held, no transaction open or unsure): its own commits set it, the open read it.
   */
  private newestKnown(t: RecTable): number | undefined { return t.def.id !== 'hash' && this.kept() ? t.maxId : undefined; }
  private kept(): Derived | undefined {
    if (this.profile.readOnly || !this.profile.leaseHeld() || this.db.inTx || !this.db.settled) return undefined;
    return this.sh;
  }
  private tx<T>(fn: (w: Tx) => T): T { return this.db.tx(fn); }

  // ------------------------------------------------------------------ dedup
  markSeen(source: string, id: string, ttlMs: number = TTL.seen): boolean {
    const now = this.now();
    const t = this.t('seen');
    return this.tx((w) => {
      const r = t.get(source, id);
      if (!r) { w.insert(t, { source, id, at: now, expires: now + ttlMs }); return true; }
      if (Number(r.expires) <= now) { w.update(t, r, { at: now, expires: now + ttlMs }); return true; }
      return false;
    });
  }

  hasSeen(source: string, id: string): boolean {
    const r = this.t('seen').get(source, id);
    return !!r && Number(r.expires) > this.now();
  }

  markPosted(key: string, ttlMs: number = TTL.oncePost): boolean {
    const now = this.now();
    const t = this.t('once_post');
    return this.tx((w) => {
      const r = t.get(key);
      if (!r) { w.insert(t, { key, at: now, expires: now + ttlMs }); return true; }
      if (Number(r.expires) <= now) { w.update(t, r, { at: now, expires: now + ttlMs }); return true; }
      return false;
    });
  }

  // ------------------------------------------------------------------ exactly-once steps
  claimStep(key: string, owner: string, leaseMs: number): ClaimResult {
    const t = this.t('once_step');
    return this.tx((w) => {
      const now = this.now();
      const row = t.get(key);
      if (!row) {
        w.insert(t, { key, owner, fence: 1, lease_until: now + leaseMs, state: 'claimed', at: now, expires: now + TTL.onceStep });
        return { won: true, fence: 1, owner, state: 'claimed' };
      }
      const cur = { owner: String(row.owner), fence: Number(row.fence), state: String(row.state) as ClaimResult['state'] };
      if (cur.state !== 'claimed') return { won: false, ...cur };
      if (Number(row.lease_until) > now) {
        if (cur.owner === owner) { w.update(t, row, { lease_until: now + leaseMs }); return { won: true, ...cur }; }
        return { won: false, ...cur };
      }
      const fence = cur.fence + 1;
      w.update(t, row, { owner, fence, lease_until: now + leaseMs });
      return { won: true, fence, owner, state: 'claimed' };
    });
  }

  renewStep(key: string, owner: string, fence: number, leaseMs: number): boolean {
    const t = this.t('once_step');
    return this.tx((w) => {
      const r = t.get(key);
      if (!r || r.owner !== owner || Number(r.fence) !== fence || r.state !== 'claimed') return false;
      w.update(t, r, { lease_until: this.now() + leaseMs });
      return true;
    });
  }

  completeStep(key: string, owner: string, fence: number, ok: boolean, result?: unknown): boolean {
    const t = this.t('once_step');
    return this.tx((w) => {
      const r = t.get(key);
      if (!r || r.owner !== owner || Number(r.fence) !== fence || r.state !== 'claimed') return false;
      w.update(t, r, { state: ok ? 'done' : 'failed', result: json(result), lease_until: 0 });
      return true;
    });
  }

  releaseStep(key: string, owner: string, fence: number): boolean {
    const t = this.t('once_step');
    return this.tx((w) => {
      const r = t.get(key);
      if (!r || r.owner !== owner || Number(r.fence) !== fence || r.state !== 'claimed') return false;
      return Boolean(w.delete(t, r));
    });
  }

  reopenStep(key: string): boolean { return this.reopen(key, ['failed']); }
  reopenPlanStep(key: string): boolean { return this.reopen(key, ['done', 'failed']); }
  private reopen(key: string, states: string[]): boolean {
    const t = this.t('once_step');
    return this.tx((w) => {
      const r = t.get(key);
      if (!r || !states.includes(String(r.state))) return false;
      w.update(t, r, { state: 'claimed', lease_until: 0, fence: Number(r.fence) + 1, result: null });
      return true;
    });
  }

  getClaim(key: string) {
    const r = this.t('once_step').get(key);
    if (!r) return undefined;
    return { won: false, owner: String(r.owner), fence: Number(r.fence), state: String(r.state) as ClaimResult['state'], leaseUntil: Number(r.lease_until), result: parse(r.result) };
  }

  // ------------------------------------------------------------------ the step journal (SPEC §5.7.5)
  /** The step's claim still held by `c` (owner and fence), read inside the transaction that writes. */
  private holds(c: JournalClaim): boolean {
    const r = this.t('once_step').get(c.key);
    return !!r && r.owner === c.owner && Number(r.fence) === c.fence && r.state === 'claimed';
  }

  journalIntent(c: JournalClaim, call: JournalCall): number | undefined {
    const t = this.t('step_journal');
    return this.tx((w) => {
      if (!this.holds(c)) return undefined;
      const now = this.now();
      const n = Math.max(0, ...this.journalRows(c.task, c.planVersion, c.step).map((r) => Number(r.n))) + 1;
      w.insert(t, {
        task: c.task, plan_version: c.planVersion, step: c.step, n, attempt: call.attempt, session: call.session, tool: call.tool, target: call.target ?? null,
        tier: call.tier, args_hash: call.argsHash, args: call.args, state: 'intent', intent_at: now, fence: c.fence, expires: now + TTL.stepJournal,
      });
      return n;
    });
  }

  journalResult(c: JournalClaim, n: number, outcome: { ok: boolean; result: string }): boolean {
    const t = this.t('step_journal');
    return this.tx((w) => {
      const r = t.get(c.task, c.planVersion, c.step, n);
      if (!r || r.state !== 'intent' || !this.holds(c)) return false;
      w.update(t, r, { state: outcome.ok ? 'done' : 'error', result: outcome.result, ended_at: this.now() });
      return true;
    });
  }

  journalOf(task: string, planVersion: number, step: string): JournalRow[] {
    return this.journalRows(task, planVersion, step).map((r) => ({
      task: String(r.task), planVersion: Number(r.plan_version), step: String(r.step), n: Number(r.n), attempt: Number(r.attempt), session: String(r.session),
      tool: String(r.tool), ...(nn(r.target) ? { target: String(r.target) } : {}), tier: String(r.tier), argsHash: String(r.args_hash), args: String(r.args),
      state: String(r.state) as JournalState, intentAt: Number(r.intent_at), ...(nn(r.result) ? { result: String(r.result) } : {}),
      ...(nn(r.ended_at) ? { endedAt: Number(r.ended_at) } : {}), fence: Number(r.fence),
    }));
  }

  private journalRows(task: string, planVersion: number, step: string): Row[] {
    return this.t('step_journal').where((r) => r.task === task && Number(r.plan_version) === planVersion && r.step === step).sort(by((r) => Number(r.n)));
  }

  // ------------------------------------------------------------------ deny
  addDeny(key: string, reason: string): void {
    const t = this.t('deny');
    this.tx((w) => {
      const r = t.get(key);
      if (r) w.update(t, r, { reason }); else w.insert(t, { key, reason, at: this.now() });
    });
  }
  removeDeny(key: string): void {
    const t = this.t('deny');
    this.tx((w) => { w.delete(t, t.keyId([key])); });
  }
  isDenied(keys: string[]) {
    if (!keys.length) return undefined;
    const hit = [...new Set(keys)].map((k) => this.t('deny').get(k)).filter((r): r is Row => !!r).sort(by((r) => r.key))[0];
    return hit ? { key: String(hit.key), reason: String(hit.reason) } : undefined;
  }

  // ------------------------------------------------------------------ tasks, plans, steps
  private toTask(r: Row): Task {
    const t: Task = { key: String(r.key), workspace: String(r.workspace), title: String(r.title), state: String(r.state) as TaskState, created: Number(r.created), updated: Number(r.updated) };
    for (const f of ['playbook', 'env', 'tier', 'epic', 'requester'] as const) if (nn(r[f])) (t as unknown as Record<string, unknown>)[f] = String(r[f]);
    if (r.pins) t.pins = parse(r.pins) as Record<string, string>;
    return t;
  }

  upsertTask(t: Omit<Task, 'created' | 'updated'> & Partial<Pick<Task, 'created'>>): Task {
    const now = this.now();
    const tt = this.t('tasks');
    this.tx((w) => {
      const r = tt.get(t.key);
      const v = { title: t.title, state: t.state, playbook: t.playbook, env: t.env, tier: t.tier, epic: t.epic, requester: t.requester };
      if (!r) w.insert(tt, { key: t.key, workspace: t.workspace, ...v, pins: json(t.pins), created: t.created ?? now, updated: now });
      else if (r.workspace === t.workspace) w.update(tt, r, { ...v, pins: nn(r.pins) ? r.pins : json(t.pins), updated: now });
    });
    const out = this.getTask(t.key)!;
    if (out.workspace !== t.workspace) throw new StateError(`task ${t.key} belongs to workspace ${out.workspace}`, 'forbidden');
    return out;
  }

  getTask(key: string): Task | undefined {
    const r = this.t('tasks').get(key);
    return r ? this.toTask(r) : undefined;
  }

  listTasks(filter: { workspace?: string; states?: TaskState[] } = {}): Task[] {
    return this.t('tasks').where((r) => (!filter.workspace || r.workspace === filter.workspace) && (!filter.states?.length || filter.states.includes(r.state as TaskState)))
      .sort(by((r) => r.created, (r) => r.key)).map((r) => this.toTask(r));
  }

  setTaskState(key: string, state: TaskState): Task {
    const tt = this.t('tasks');
    this.tx((w) => {
      const r = tt.get(key);
      if (!r) throw new StateError(`task ${key} not found`, 'not-found');
      w.update(tt, r, { state, updated: this.now() });
    });
    return this.getTask(key)!;
  }

  // ---------------------------------------------------------------- time per state (SPEC §5.10.18)
  taskTimeMove(key: string, from: TaskState, to: TaskState, o: { stopped?: boolean } = {}): void {
    const now = this.now();
    const tt = this.t('task_times');
    this.tx((w) => {
      let r = tt.get(key);
      if (!r) {
        const t = this.getTask(key);
        if (!t) return;
        r = w.insert(tt, { task: key, workspace: t.workspace, started: t.created, state: from, state_at: t.created });
      }
      if (nn(r.ended)) return;
      const ms = (parse(r.ms) ?? {}) as Record<string, number>;
      const was = String(r.state);
      ms[was] = (ms[was] ?? 0) + Math.max(0, now - Number(r.state_at));
      const end = to === 'Done' || to === 'Failed';
      w.update(tt, r, { state: to, state_at: now, ms: canonicalJson(ms), ended: end ? now : null, outcome: end ? to : null, stopped: o.stopped ? 1 : r.stopped });
    });
  }

  setTaskEstimate(key: string, est: TaskEstimateRecord, service?: string): void {
    const t = this.getTask(key);
    if (!t) throw new StateError(`task ${key} not found`, 'not-found');
    const tt = this.t('task_times');
    this.tx((w) => {
      const r = tt.get(key);
      if (!r) w.insert(tt, { task: key, workspace: t.workspace, started: t.created, state: t.state, state_at: t.updated, estimate: canonicalJson(est), service: service ?? null });
      else w.update(tt, r, { estimate: canonicalJson(est), service: service ?? r.service });
    });
  }

  private toTimes(r: Row): TaskTimes {
    const out: TaskTimes = { task: String(r.task), workspace: String(r.workspace), started: Number(r.started), state: String(r.state) as TaskState, stateAt: Number(r.state_at), ms: (parse(r.ms) ?? {}) as TaskTimes['ms'] };
    const pb = this.t('tasks').get(r.task as string)?.playbook;
    if (nn(pb)) out.playbook = String(pb);
    if (nn(r.service)) out.service = String(r.service);
    if (nn(r.ended)) out.ended = Number(r.ended);
    if (nn(r.outcome)) out.outcome = String(r.outcome) as 'Done' | 'Failed';
    if (r.stopped) out.stopped = true;
    if (r.estimate) out.estimate = parse(r.estimate) as TaskEstimateRecord;
    return out;
  }

  getTaskTimes(key: string): TaskTimes | undefined {
    const r = this.t('task_times').get(key);
    return r ? this.toTimes(r) : undefined;
  }

  taskTimes(o: { workspace: string; ended?: boolean; playbook?: string; limit?: number }): TaskTimes[] {
    const tasks = this.t('tasks');
    let rows = this.t('task_times').where((x) => x.workspace === o.workspace && (!o.ended || nn(x.ended)) && (!o.playbook || eq(tasks.get(x.task as string)?.playbook, o.playbook)));
    rows = rows.sort(o.ended ? desc((x) => x.ended) : desc((x) => x.started));
    if (o.limit) rows = rows.slice(0, Math.max(1, Math.floor(o.limit)));
    return rows.map((r) => this.toTimes(r));
  }

  addPlan(task: string, steps: PlanStep[]): Plan {
    const plans = this.t('plans'), st = this.t('steps');
    return this.tx((w) => {
      if (!this.getTask(task)) throw new StateError(`task ${task} not found`, 'not-found');
      const ids = steps.map((s) => s.id);
      if (new Set(ids).size !== ids.length) throw new StateError('duplicate step ids in plan', 'invalid');
      const version = plans.where((r) => r.task === task).reduce((m, r) => Math.max(m, Number(r.version)), 0) + 1;
      const hash = sha256(canonicalJson(steps));
      const created = this.now();
      w.insert(plans, { task, version, hash, steps: canonicalJson(steps), created });
      for (const s of steps) w.insert(st, { task, step: s.id, plan_version: version, tier: s.tier, state: 'pending', updated: created });
      return { task, version, hash, steps, created };
    });
  }

  getPlan(task: string, version?: number): Plan | undefined {
    const plans = this.t('plans');
    const r = version === undefined ? plans.where((x) => x.task === task).sort(desc((x) => x.version))[0] : plans.get(task, version);
    if (!r) return undefined;
    return { task, version: Number(r.version), hash: String(r.hash), steps: parse(r.steps) as PlanStep[], created: Number(r.created) };
  }

  setStep(rec: Omit<StepRecord, 'updated'>): StepRecord {
    const updated = this.now();
    const st = this.t('steps');
    this.tx((w) => {
      const r = st.get(rec.task, rec.step, rec.planVersion);
      if (!r) throw new StateError(`step ${rec.task}/${rec.step} (plan ${rec.planVersion}) not found`, 'not-found');
      w.update(st, r, { state: rec.state, result: json(rec.result), updated });
    });
    return { ...rec, updated };
  }

  getSteps(task: string, planVersion?: number): StepRecord[] {
    const ver = planVersion ?? this.getPlan(task)?.version;
    if (ver === undefined) return [];
    return this.t('steps').where((r) => r.task === task && Number(r.plan_version) === ver).map((r) => ({
      task, step: String(r.step), planVersion: ver, tier: String(r.tier) as StepRecord['tier'], state: String(r.state) as StepRecord['state'], result: parse(r.result), updated: Number(r.updated),
    }));
  }

  // ------------------------------------------------------------------ approvals
  approve(a: Omit<Approval, 'at'> & { fourEyes?: boolean; self?: boolean }): Approval {
    const ap = this.t('approvals');
    return this.tx((w) => {
      const task = this.getTask(a.task);
      if (!task) throw new StateError(`task ${a.task} not found`, 'not-found');
      const step = this.t('steps').get(a.task, a.step, a.planVersion);
      if (!step) throw new StateError(`step ${a.step} is not in plan ${a.planVersion} of ${a.task}`, 'not-found');
      if (String(step.tier) === 'X') throw new StateError('an X step can never be approved', 'forbidden');
      if (a.self && task.requester !== a.by) throw new StateError(`${a.task} was requested by ${task.requester ?? 'nobody'}, not ${a.by}: approve it the usual way`, 'invalid');
      if (a.fourEyes && !a.self && task.requester && task.requester === a.by) throw new StateError(`${a.by} requested ${a.task} and cannot approve its steps (four eyes)`, 'forbidden');
      const prev = this.getApproval(a.task, a.step, a.planVersion);
      if (prev) throw new StateError(`${a.task}/${a.step} was already ${prev.decision} by ${prev.by}`, 'conflict');
      const at = this.now();
      w.insert(ap, { task: a.task, step: a.step, plan_version: a.planVersion, decision: a.decision, by_whom: a.by, at, comment: a.comment });
      return { task: a.task, step: a.step, planVersion: a.planVersion, decision: a.decision, by: a.by, at, ...(a.comment ? { comment: a.comment } : {}) };
    });
  }

  getApproval(task: string, step: string, planVersion: number): Approval | undefined {
    const r = this.t('approvals').get(task, step, planVersion);
    if (!r) return undefined;
    return { task, step, planVersion, decision: String(r.decision) as Approval['decision'], by: String(r.by_whom), at: Number(r.at), ...(r.comment ? { comment: String(r.comment) } : {}) };
  }

  withdrawApproval(task: string, step: string, planVersion: number): boolean {
    const ap = this.t('approvals');
    return this.tx((w) => w.delete(ap, ap.keyId([task, step, planVersion])));
  }

  // ------------------------------------------------------------------ audit (hash chain)
  static rowHash(r: Omit<AuditRow, 'hash'>): string { return auditRowHash(r); }

  /** The audit table's last row (the chain's head), read once and kept by the one writer. */
  private auditHead(d: Derived = this.sh): { seq: number; hash: string } {
    if (d.head) return d.head;
    // the seqs are the record ids and audit rows are never deleted: the largest id is the head
    const t = this.t('audit');
    const last = t.maxId ? t.getId(t.maxId) : undefined;
    return (d.head = last ? { seq: Number(last.seq), hash: String(last.hash) } : { seq: 0, hash: GENESIS_HASH });
  }
  private openChain(d: Derived): void {
    const kv = this.db.kv;
    try {
      const h = this.auditHead(d);
      const c = kv.chainLast('audit');
      d.chainOn = !this.profile.readOnly && Number(c.seq) === h.seq && (h.seq === 0 || c.hash === h.hash);
    } catch { d.chainOn = false; }
  }
  /** Is the store's own chain written with each audit row (its head was this table's at the open)? */
  get auditChain(): boolean { return this.sh.chainOn; }

  audit(e: AuditInput): AuditRow {
    const t = this.t('audit');
    return this.tx((w) => {
      const last = this.auditHead();
      const base = { seq: last.seq + 1, at: this.now(), task: e.task ?? null, actor: e.actor, kind: e.kind, data: e.data === undefined ? null : JSON.parse(canonicalJson(e.data)), prev: last.seq ? last.hash : GENESIS_HASH };
      const row: AuditRow = { ...base, hash: auditRowHash(base) };
      w.insert(t, { seq: row.seq, at: row.at, task: row.task, actor: row.actor, kind: row.kind, data: canonicalJson(row.data), prev: row.prev, hash: row.hash });
      if (this.sh.chainOn) w.extra.push({ chain: 'audit', row: { at: row.at, ...(row.task ? { task: row.task } : {}), actor: row.actor, kind: row.kind, data: canonicalJson(row.data) } });
      const gen = t.gen;
      w.after.push(() => { const d = this.sh; d.head = { seq: row.seq, hash: row.hash }; this.tailPush(d, row); d.kinds?.committed(t, row, gen); });
      return row;
    });
  }

  /** The last TAIL audit rows (read once, then each new one appended); undefined in a reader (it would go stale). */
  private auditTailRows(d: Derived): AuditRow[] | undefined {
    // a lease that lapsed: another writer may have written meanwhile (noticed only at this one's next write)
    if (this.profile.readOnly || !this.profile.leaseHeld()) return undefined;
    if (!d.tail) {
      const h = this.auditHead(d).seq;
      d.tail = h ? this.auditSeqRead(Math.max(1, h - TAIL + 1), h) : [];
      d.monotone = d.tail.every((r, i) => i === 0 || r.at >= d.tail![i - 1]!.at);
    }
    return d.tail;
  }
  private tailPush(d: Derived, row: AuditRow): void {
    if (!d.tail) return;
    const last = d.tail[d.tail.length - 1];
    if (last && row.seq !== last.seq + 1) { d.tail = undefined; return; }
    if (last && row.at < last.at) d.monotone = false;
    d.tail.push(row);
    if (d.tail.length > 2 * TAIL) d.tail = d.tail.slice(-TAIL);
  }
  /** The rows at or after `since` when the tail holds all of them (times only grow with seq), else undefined. */
  private tailSince(since: number): AuditRow[] | undefined {
    const d = this.sh;
    const tail = this.auditTailRows(d);
    if (!tail) return undefined;
    if (!tail.length) return this.auditHead(d).seq ? undefined : [];
    // the whole chain is in memory (it starts at seq 1): a clock that stepped back (times not in order) changes nothing
    if (!d.monotone) return tail[0]!.seq === 1 ? tail.filter((r) => r.at >= since) : undefined;
    if (tail[0]!.seq !== 1 && since <= tail[0]!.at) return undefined;
    let lo = 0, hi = tail.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tail[m]!.at < since) lo = m + 1; else hi = m; }
    return tail.slice(lo);
  }

  private toAudit(r: Row): AuditRow {
    return { seq: Number(r.seq), at: Number(r.at), task: r.task === null ? null : String(r.task), actor: String(r.actor), kind: String(r.kind), data: JSON.parse(String(r.data)), prev: String(r.prev), hash: String(r.hash) };
  }

  /** Audit rows by seq range [from, to], oldest first (ids are the seqs). */
  private auditSeq(from: number, to: number): AuditRow[] {
    // the newest rows are kept in memory (audit rows never change): the dashboard's reads of them cost no call
    const d = this.sh;
    const tail = this.auditTailRows(d);
    if (tail && tail.length && from >= tail[0]!.seq) return tail.slice(from - tail[0]!.seq, to - tail[0]!.seq + 1);
    return this.auditSeqRead(from, to);
  }
  private auditSeqRead(from: number, to: number): AuditRow[] {
    const t = this.t('audit');
    const out: AuditRow[] = [];
    for (let s = Math.max(1, from); s <= to; s += 1000) {
      const ids: number[] = [];
      for (let i = s; i <= Math.min(to, s + 999); i++) ids.push(i);
      const bodies = this.db.kv.getBodies(t.coll, ids);
      for (const b of bodies) out.push(this.toAudit(t.decode(b)));
    }
    return out;
  }

  auditTail(n: number): AuditRow[] {
    const h = this.auditHead().seq;
    if (n <= 0 || !h) return [];
    return this.auditSeq(Math.max(1, h - n + 1), h);
  }

  lastActivity(): number | undefined {
    // newest first by time; the first that is not a sign-in
    const d = this.sh;
    const tail = this.auditTailRows(d);
    if (tail && d.monotone) {
      for (let i = tail.length - 1; i >= 0; i--) if (!tail[i]!.kind.startsWith('api.signin')) return tail[i]!.at;
      if (!tail.length || tail[0]!.seq === 1) return undefined;
    }
    const t = this.t('audit');
    let lte: number | undefined;
    for (;;) {
      const page = t.range('at', { desc: true, limit: 200, ...(lte !== undefined ? { lte } : {}) });
      if (!page.length) return undefined;
      const hit = page.find((r) => !String(r.kind).startsWith('api.signin'));
      if (hit) return Number(hit.at);
      const oldest = Number(page[page.length - 1]!.at);
      if (page.length < 200) return undefined;
      // ties at the oldest time: read from just below it (the rows at it were all sign-ins)
      lte = oldest === lte ? oldest - 1 : oldest;
      if (page.every((r) => Number(r.at) === oldest)) lte = oldest - 1;
    }
  }

  auditRows(fromSeq = 1, limit = 1000): AuditRow[] {
    const h = this.auditHead().seq;
    const from = Math.max(1, fromSeq);
    if (limit <= 0 || from > h) return [];
    return this.auditSeq(from, Math.min(h, from + limit - 1));
  }

  auditAt(seqs: readonly number[]): AuditRow[] {
    const h = this.auditHead().seq;
    const ids = [...new Set(seqs)].filter((x) => Number.isInteger(x) && x > 0 && x <= h).sort((a, b) => a - b);
    if (!ids.length) return [];
    // the newest rows are in memory; the others in one call per 1000 (ids are the seqs)
    const tail = this.auditTailRows(this.sh);
    const first = tail && tail.length ? tail[0]!.seq : Infinity;
    const out: AuditRow[] = [];
    const cold = ids.filter((x) => x < first);
    const t = this.t('audit');
    for (let i = 0; i < cold.length; i += 1000) for (const b of this.db.kv.getBodies(t.coll, cold.slice(i, i + 1000))) out.push(this.toAudit(t.decode(b)));
    for (const x of ids) if (x >= first) { const r = tail![x - first]; if (r && r.seq === x) out.push(r); }
    return out.sort((a, b) => a.seq - b.seq);
  }

  auditOf(kinds: string[], o: { sinceMs?: number; task?: string } = {}): AuditRow[] {
    if (!kinds.length) return [];
    const t = this.t('audit');
    const since = o.sinceMs ?? 0;
    const ks = new Set(kinds);
    if (!o.task) {
      const tail = this.tailSince(since);
      if (tail) return tail.filter((r) => ks.has(r.kind));
    }
    // the writer's rows by kind (record-caches.ts): read once per kind, then appended as they are committed; a task's
    // rows of some kinds are taken from them too (a page asks the same kinds for every task it shows)
    const d = this.kept();
    const kept = d ? (d.kinds ??= new AuditKinds()).get(t, ks, (k) => t.range('kind', { prefix: [k] }).map((r) => this.toAudit(r))) : undefined;
    if (kept) {
      const out: AuditRow[] = [];
      for (const l of kept.values()) for (const r of l) if (r.at >= since && (!o.task || r.task === o.task)) out.push(r);
      return kept.size > 1 ? out.sort((a, b) => a.seq - b.seq) : out;
    }
    const rows = o.task
      ? t.range('task', { prefix: [o.task] }).filter((r) => ks.has(String(r.kind)))
      : [...ks].flatMap((k) => t.range('kind', { prefix: [k] }));
    return rows.filter((r) => Number(r.at) >= since).sort(by((r) => r.seq)).map((r) => this.toAudit(r));
  }

  verifyAudit(): AuditVerify {
    let prev = GENESIS_HASH;
    let expect = 1;
    let n = 0;
    const h = this.auditHead().seq;
    const ids = this.db.kv.ids(this.t('audit').coll).sort((a, b) => a - b);
    for (let i = 0; i < ids.length; i += 1000) {
      const part = ids.slice(i, i + 1000);
      for (const b of this.db.kv.getBodies(this.t('audit').coll, part)) {
        const r = this.toAudit(this.t('audit').decode(b));
        n++;
        if (r.seq !== expect) return { ok: false, rows: n, brokenAt: r.seq, reason: `missing row ${expect}` };
        if (r.prev !== prev) return { ok: false, rows: n, brokenAt: r.seq, reason: 'prev does not match the hash of the row before' };
        if (auditRowHash(r) !== r.hash) return { ok: false, rows: n, brokenAt: r.seq, reason: 'row content does not match its hash' };
        prev = r.hash;
        expect++;
      }
    }
    void h;
    return { ok: true, rows: n };
  }

  exportAudit(): string {
    const h = this.auditHead().seq;
    const lines: string[] = [];
    for (let s = 1; s <= h; s += 1000) for (const r of this.auditSeq(s, Math.min(h, s + 999))) lines.push(canonicalJson(r));
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  // ------------------------------------------------------------------ quota, tags, checkpoints
  takeQuota(name: string, cost: number, capacity: number, refillPerSec: number): boolean {
    const q = this.t('quota');
    return this.tx((w) => {
      const now = this.now();
      const r = q.get(name);
      let tokens = r ? Math.min(capacity, Number(r.tokens) + ((now - Number(r.updated)) / 1000) * refillPerSec) : capacity;
      const ok = tokens >= cost;
      if (ok) tokens -= cost;
      if (r) w.update(q, r, { tokens, updated: now }); else w.insert(q, { name, tokens, updated: now });
      return ok;
    });
  }

  tagTask(task: string, tag: string, source = 'triage'): void {
    const t = this.t('task_tags');
    this.tx((w) => { if (!t.get(task, tag)) w.insert(t, { task, tag, source, at: this.now() }); });
  }

  tagCounts(sinceMs?: number): { tag: string; tasks: number }[] {
    const since = sinceMs === undefined ? 0 : this.now() - sinceMs;
    const m = new Map<string, Set<string>>();
    for (const r of this.t('task_tags').all()) {
      if (Number(r.at) < since) continue;
      const s = m.get(String(r.tag)) ?? new Set();
      s.add(String(r.task));
      m.set(String(r.tag), s);
    }
    return [...m].map(([tag, s]) => ({ tag, tasks: s.size })).sort((a, b) => b.tasks - a.tasks || cmp(a.tag, b.tag));
  }

  taskTags(from = 0): { task: string; tag: string; source: string; at: number }[] {
    return this.t('task_tags').where((r) => Number(r.at) >= from).sort(by((r) => r.at, (r) => r.task, (r) => r.tag))
      .map((r) => ({ task: String(r.task), tag: String(r.tag), source: String(r.source), at: Number(r.at) }));
  }

  setCheckpoint(task: string, path: string, hash: string, ttlMs?: number): void {
    const now = this.now();
    const t = this.t('checkpoints');
    this.tx((w) => {
      const v = { path, hash, at: now, expires: ttlMs === undefined ? null : now + ttlMs };
      const r = t.get(task);
      if (r) w.update(t, r, v); else w.insert(t, { task, ...v });
    });
  }

  getCheckpoint(task: string) {
    const r = this.t('checkpoints').get(task);
    return r ? { path: String(r.path), hash: String(r.hash), at: Number(r.at) } : undefined;
  }

  // ------------------------------------------------------------------ spend (model cost, SPEC §5.4)
  private day(): string { return new Date(this.now()).toISOString().slice(0, 10); }

  addSpend(task: string, usd: number, onDay?: string): void {
    if (!(usd >= 0) || !Number.isFinite(usd)) throw new StateError(`bad spend ${usd}`, 'invalid');
    if (onDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(onDay)) throw new StateError(`bad spend day ${onDay}`, 'invalid');
    const t = this.t('spend');
    const day = onDay ?? this.day();
    this.tx((w) => {
      const r = t.get(task, day);
      if (r) w.update(t, r, { usd: Number(r.usd) + usd }); else w.insert(t, { task, day, usd });
    });
  }

  spent(task?: string): { task: number; day: number } {
    const d = this.day();
    let day = 0, t = 0;
    // SUM over the rows in SQLite's scan order (key order of the WITHOUT ROWID table), the same float result
    for (const r of this.t('spend').byKey(this.t('spend').all())) {
      if (r.day === d) day += Number(r.usd);
    }
    if (task !== undefined) for (const r of this.t('spend').byKey(this.t('spend').all())) if (r.task === task) t += Number(r.usd);
    return { task: t, day };
  }

  // ------------------------------------------------------------------ watches (SPEC §5.12)
  private toWatch(r: Row): Watch {
    return {
      id: Number(r.id), task: String(r.task), ...(r.step ? { step: String(r.step) } : {}), kind: String(r.kind), spec: parse(r.spec),
      status: String(r.status) as WatchStatus, nextAt: Number(r.next_at), deadline: Number(r.deadline), attempts: Number(r.attempts),
      errors: Number(r.errors), ...(r.result ? { result: parse(r.result) } : {}), created: Number(r.created), ...(r.ended ? { ended: Number(r.ended) } : {}),
    };
  }

  addWatch(w: { task: string; step?: string; kind: string; spec: unknown; deadline: number; nextAt?: number }): Watch {
    if (!this.getTask(w.task)) throw new StateError(`task ${w.task} not found`, 'not-found');
    const now = this.now();
    if (!(w.deadline > now)) throw new StateError('a watch needs a deadline in the future', 'invalid');
    const t = this.t('watches');
    return this.toWatch(this.tx((x) => x.insert(t, { task: w.task, step: w.step, kind: w.kind, spec: json(w.spec), next_at: w.nextAt ?? now, deadline: w.deadline, created: now })));
  }

  getWatch(id: number): Watch | undefined {
    const r = this.t('watches').getId(id);
    return r ? this.toWatch(r) : undefined;
  }

  listWatches(filter: { task?: string; status?: WatchStatus } = {}): Watch[] {
    return this.t('watches').where((r) => (!filter.task || r.task === filter.task) && (!filter.status || r.status === filter.status)).sort(by((r) => r.id)).map((r) => this.toWatch(r));
  }

  dueWatches(limit = 50): Watch[] {
    const now = this.now();
    return this.t('watches').where((r) => r.status === 'active' && Number(r.next_at) <= now).sort(by((r) => r.next_at, (r) => r.id)).slice(0, Math.max(0, limit)).map((r) => this.toWatch(r));
  }

  updateWatch(id: number, patch: { status?: WatchStatus; nextAt?: number; result?: unknown; attempt?: boolean; error?: boolean }): Watch | undefined {
    const t = this.t('watches');
    return this.tx((w) => {
      const r = t.getId(id);
      if (!r || r.status !== 'active') return undefined;
      const status = patch.status ?? 'active';
      const res = json(patch.result);
      w.update(t, r, { status, next_at: patch.nextAt ?? Number(r.next_at), result: res ?? r.result, attempts: Number(r.attempts) + (patch.attempt ? 1 : 0), errors: patch.error ? Number(r.errors) + 1 : 0, ended: status === 'active' ? null : this.now() });
      return this.getWatch(id);
    });
  }

  // ------------------------------------------------------------------ credential leases (SPEC §9.1.2): never values
  private toLease(r: Row): Lease {
    return {
      id: Number(r.id), task: String(r.task), workspace: String(r.workspace), credential: String(r.credential), type: String(r.type),
      status: String(r.status) as LeaseStatus, expires: Number(r.expires), ...(r.revoke ? { revoke: parse(r.revoke) } : {}),
      created: Number(r.created), ...(r.ended ? { ended: Number(r.ended) } : {}), ...(r.note ? { note: String(r.note) } : {}),
    };
  }

  addLease(l: { task: string; workspace: string; credential: string; type: string; expires: number; revoke?: unknown }): Lease {
    const t = this.t('leases');
    return this.toLease(this.tx((w) => w.insert(t, { task: l.task, workspace: l.workspace, credential: l.credential, type: l.type, expires: l.expires, revoke: json(l.revoke), created: this.now() })));
  }

  listLeases(filter: { task?: string; workspace?: string; status?: LeaseStatus } = {}): Lease[] {
    return this.t('leases').where((r) => (!filter.task || r.task === filter.task) && (!filter.workspace || r.workspace === filter.workspace) && (!filter.status || r.status === filter.status))
      .sort(by((r) => r.id)).map((r) => this.toLease(r));
  }

  endLease(id: number, status: Exclude<LeaseStatus, 'active'>, note?: string): Lease | undefined {
    const t = this.t('leases');
    const r = this.tx((w) => {
      const cur = t.getId(id);
      if (!cur || cur.status !== 'active') return undefined;
      return w.update(t, cur, { status, ended: this.now(), note: note ?? null });
    });
    return r ? this.toLease(r) : undefined;
  }

  // ------------------------------------------------------------------ Slack asks (SPEC §7.1)
  private toAsk(r: Row): Ask {
    return {
      id: Number(r.id), workspace: String(r.workspace), channel: String(r.channel), thread: String(r.thread), ts: String(r.ts),
      user: String(r.user), groups: parse(r.groups) as string[], text: String(r.text), ...(r.link ? { link: String(r.link) } : {}),
      status: String(r.status) as AskStatus, messages: Number(r.messages), ...(r.ticket ? { ticket: String(r.ticket) } : {}),
      created: Number(r.created), updated: Number(r.updated),
      ...(r.draft ? { draft: parse(r.draft) as AskDraft } : {}), ...(r.reply ? { reply: parse(r.reply) as AskReply } : {}),
    };
  }

  setAskDraft(id: number, draft: AskDraft): Ask | undefined {
    const t = this.t('asks');
    const r = this.tx((w) => {
      const cur = t.getId(id);
      if (!cur || cur.status !== 'open') return undefined;
      return w.update(t, cur, { draft: json(draft), updated: this.now() });
    });
    return r ? this.toAsk(r) : undefined;
  }

  setAskReply(id: number, reply: AskReply): Ask | undefined {
    const t = this.t('asks');
    const r = this.tx((w) => {
      const cur = t.getId(id);
      if (!cur || !(cur.status === 'open' || (cur.status === 'replied' && nn(cur.reply)))) return undefined;
      return w.update(t, cur, { reply: json(reply), status: 'replied', updated: this.now() });
    });
    return r ? this.toAsk(r) : undefined;
  }

  // ------------------------------------------------------------------ findings
  private findingOf(workspace: string, key: string): Row | undefined {
    return this.t('findings').where((r) => r.workspace === workspace && r.key === key)[0];
  }

  upsertFinding(f: FindingInput): { finding: Finding; change: 'new' | 'updated' | 'quiet' | 'reopened' } {
    const now = this.now();
    const t = this.t('findings');
    return this.tx((w) => {
      const cur = this.findingOf(f.workspace, f.key);
      if (!cur) {
        const r = w.insert(t, { workspace: f.workspace, key: f.key, kind: f.kind, title: f.title, figure: f.figure, data: JSON.stringify(f.data), proposal: f.proposal, hours: f.hours, first: now, last: now, status: 'open' });
        return { finding: this.toFinding(r), change: 'new' as const };
      }
      let status = String(cur.status);
      let change: 'updated' | 'quiet' | 'reopened' = 'updated';
      if (status === 'resolved') { status = 'open'; change = 'reopened'; }
      if (status === 'dismissed') {
        const quietUntil = Number(cur.dismissed_at) + 30 * 86_400_000;
        const worse = f.figure >= 2 * Number(cur.dismissed_figure ?? cur.figure);
        if (now < quietUntil && !worse) change = 'quiet';
        else { status = 'open'; change = 'reopened'; }
      }
      const r = w.update(t, cur, { title: f.title, figure: f.figure, data: JSON.stringify(f.data), proposal: f.proposal, hours: f.hours, last: now, seen: Number(cur.seen) + 1, status });
      return { finding: this.toFinding(r), change };
    });
  }

  closeFinding(id: number): void {
    const t = this.t('findings');
    this.tx((w) => { const r = t.getId(id); if (r && (r.status === 'open' || r.status === 'resolved')) w.delete(t, r); });
  }

  resolveFinding(id: number, data: Record<string, unknown>): Finding | undefined {
    const t = this.t('findings');
    const r = this.tx((w) => { const cur = t.getId(id); return cur ? w.update(t, cur, { data: JSON.stringify(data), status: cur.status === 'open' ? 'resolved' : cur.status }) : undefined; });
    return r ? this.toFinding(r) : undefined;
  }

  reopenFinding(id: number, data: Record<string, unknown>): Finding | undefined {
    const r = this.findingStep(id, (c) => c.status === 'resolved', () => ({ data: JSON.stringify(data), status: 'open' }));
    return r ? this.toFinding(r) : undefined;
  }

  listFindings(filter: { workspace?: string; status?: FindingStatus } = {}): Finding[] {
    return this.t('findings').where((r) => (!filter.workspace || r.workspace === filter.workspace) && (!filter.status || r.status === filter.status))
      .sort((a, b) => cmp(nn(b.hours) ? b.hours : -1, nn(a.hours) ? a.hours : -1) || cmp(b.figure, a.figure) || cmp(a.id, b.id)).map((r) => this.toFinding(r));
  }

  getFinding(id: number): Finding | undefined {
    const r = this.t('findings').getId(id);
    return r ? this.toFinding(r) : undefined;
  }

  private findingStep(id: number, ok: (r: Row) => boolean, set: (r: Row) => Record<string, unknown>): Row | undefined {
    const t = this.t('findings');
    return this.tx((w) => { const cur = t.getId(id); return cur && ok(cur) ? w.update(t, cur, set(cur)) : undefined; });
  }

  dismissFinding(id: number, by: string): Finding | undefined {
    const r = this.findingStep(id, (c) => c.status === 'open', (c) => ({ status: 'dismissed', dismissed_at: this.now(), dismissed_by: by, dismissed_figure: c.figure, filing: null, filing_at: null }));
    return r ? this.toFinding(r) : undefined;
  }

  ticketFinding(id: number, ticket: string, url?: string, by?: string): Finding | undefined {
    const r = this.findingStep(id, (c) => c.status === 'open' || c.status === 'resolved', () => ({ status: 'ticketed', ticket, ticket_url: url ?? null, ticket_by: by ?? null, filing: null, filing_at: null }));
    return r ? this.toFinding(r) : undefined;
  }

  claimFindingTicket(id: number, owner: string): boolean {
    return !!this.findingStep(id, (c) => c.status === 'open' && !nn(c.filing), () => ({ filing: owner, filing_at: this.now() }));
  }

  releaseFindingTicket(id: number, owner?: string): boolean {
    return !!this.findingStep(id, (c) => (owner === undefined ? nn(c.filing) : eq(c.filing, owner)), () => ({ filing: null, filing_at: null }));
  }

  muteFinding(m: FindingMute): FindingMute {
    const t = this.t('finding_mutes');
    this.tx((w) => {
      const v = { reason: m.reason, by: m.by, at: m.at, until: m.until, mode: m.mode, fp: m.fp ?? null };
      const r = t.get(m.workspace, m.key);
      if (r) w.update(t, r, v); else w.insert(t, { workspace: m.workspace, key: m.key, ...v });
    });
    return this.getMute(m.workspace, m.key)!;
  }

  unmuteFinding(workspace: string, key: string): boolean {
    const t = this.t('finding_mutes');
    return this.tx((w) => w.delete(t, t.keyId([workspace, key])));
  }

  getMute(workspace: string, key: string): FindingMute | undefined {
    const r = this.t('finding_mutes').get(workspace, key);
    return r ? this.toMute(r) : undefined;
  }

  listMutes(workspace: string): FindingMute[] {
    const t = this.t('finding_mutes');
    return t.byKey(t.where((r) => r.workspace === workspace)).sort(desc((r) => r.at)).map((r) => this.toMute(r));
  }

  private toMute(r: Row): FindingMute {
    return { workspace: String(r.workspace), key: String(r.key), reason: String(r.reason), by: String(r.by), at: Number(r.at), until: nn(r.until) ? Number(r.until) : null,
      mode: String(r.mode) as FindingMute['mode'], ...(nn(r.fp) ? { fp: String(r.fp) } : {}) };
  }

  setFindingLink(workspace: string, key: string, by: string, patch: Partial<Omit<FindingLink, 'workspace' | 'key' | 'by' | 'at'>>): FindingLink {
    const t = this.t('finding_links');
    this.tx((w) => {
      const cur = this.getFindingLink(workspace, key);
      const n = { ticket: null, ticketUrl: null, repo: null, task: null, state: null, stateAt: null, clusterTask: null, ...(cur ?? {}), ...patch } as Record<string, unknown>;
      const v = { ticket: n.ticket ?? null, ticket_url: n.ticketUrl ?? null, repo: n.repo ?? null, task: n.task ?? null, state: n.state ?? null, state_at: n.stateAt ?? null, cluster_task: n.clusterTask ?? null };
      const r = t.get(workspace, key);
      if (r) w.update(t, r, v); else w.insert(t, { workspace, key, by: cur?.by ?? by, at: cur?.at ?? this.now(), ...v });
    });
    return this.getFindingLink(workspace, key)!;
  }

  getFindingLink(workspace: string, key: string): FindingLink | undefined {
    const r = this.t('finding_links').get(workspace, key);
    return r ? this.toLink(r) : undefined;
  }

  listFindingLinks(workspace: string): FindingLink[] {
    const t = this.t('finding_links');
    return t.byKey(t.where((r) => r.workspace === workspace)).sort(desc((r) => r.at)).map((r) => this.toLink(r));
  }

  private toLink(r: Row): FindingLink {
    const o = (x: unknown) => (nn(x) ? String(x) : undefined);
    const out: FindingLink = { workspace: String(r.workspace), key: String(r.key), by: String(r.by), at: Number(r.at) };
    if (o(r.ticket)) out.ticket = o(r.ticket)!;
    if (o(r.ticket_url)) out.ticketUrl = o(r.ticket_url)!;
    if (o(r.repo)) out.repo = o(r.repo)!;
    if (o(r.task)) out.task = o(r.task)!;
    if (o(r.state)) out.state = o(r.state) as FindingLink['state'];
    if (nn(r.state_at)) out.stateAt = Number(r.state_at);
    if (o(r.cluster_task)) out.clusterTask = o(r.cluster_task)!;
    return out;
  }

  private toFinding(r: Row): Finding {
    return {
      id: Number(r.id), workspace: String(r.workspace), key: String(r.key), kind: String(r.kind) as Finding['kind'], title: String(r.title),
      figure: Number(r.figure), data: JSON.parse(String(r.data)) as Record<string, unknown>, proposal: String(r.proposal),
      hours: nn(r.hours) ? Number(r.hours) : null,
      first: Number(r.first), last: Number(r.last), seen: Number(r.seen), status: String(r.status) as FindingStatus,
      ...(nn(r.dismissed_at) ? { dismissedAt: Number(r.dismissed_at) } : {}),
      ...(nn(r.dismissed_by) ? { dismissedBy: String(r.dismissed_by) } : {}),
      ...(nn(r.ticket) ? { ticket: String(r.ticket) } : {}),
      ...(nn(r.ticket_url) ? { ticketUrl: String(r.ticket_url) } : {}),
      ...(nn(r.ticket_by) ? { ticketBy: String(r.ticket_by) as 'auto' } : {}),
      ...(nn(r.filing) ? { filing: { by: String(r.filing), at: Number(r.filing_at) } } : {}),
    };
  }

  // ------------------------------------------------------------------ chat
  private toChat(r: Row): ChatMessage {
    return { id: Number(r.id), chat: String(r.chat), by: String(r.by), role: r.role as 'person' | 'agent', at: Number(r.at), text: String(r.text), ...(r.data ? { data: parse(r.data) as Record<string, unknown> } : {}) };
  }
  addChatMessage(m: { workspace: string; chat: string; by: string; role: 'person' | 'agent'; text: string; data?: Record<string, unknown> }): ChatMessage {
    if (m.role !== 'person' && m.role !== 'agent') throw new Error('CHECK constraint failed: role');
    const t = this.t('chat');
    return this.toChat(this.tx((w) => w.insert(t, { workspace: m.workspace, chat: m.chat, by: m.by, role: m.role, at: this.now(), text: m.text, data: m.data ? JSON.stringify(m.data) : null })));
  }
  chatMessages(workspace: string, chat: string): ChatMessage[] {
    return this.t('chat').range('chat', { prefix: [workspace, chat] }).map((r) => this.toChat(r));
  }
  listChats(workspace: string, by: string): ChatSummary[] {
    // the chats this person started (their messages, by `by`), newest message first
    const mine = this.t('chat').range('by', { prefix: [workspace, by] });
    const ids = new Map<string, number>();
    for (const r of mine) ids.set(String(r.chat), Math.max(ids.get(String(r.chat)) ?? 0, Number(r.id)));
    const order = [...ids].sort((a, b) => b[1] - a[1]).slice(0, 100);
    return order.map(([chat]) => {
      const own = mine.filter((r) => r.chat === chat);
      const all = this.t('chat').range('chat', { prefix: [workspace, chat] });
      const about = this.t('chat_about').get(workspace, chat);
      const unread = about ? all.filter((c) => c.role === 'agent' && Number(c.id) > Number(about.seen)).length : 0;
      const archived = about ? this.archiveOf(about) : {};
      return { id: chat, title: String(all[0]?.text ?? '').slice(0, 120), at: own.reduce((m, r) => Math.max(m, Number(r.at)), 0), context: about?.context ? String(about.context) : 'question', unread,
        last: all.reduce((m, r) => Math.max(m, Number(r.at)), 0), ...archived };
    });
  }
  private aboutUnique(workspace: string, by: string, context: string, except?: string): boolean {
    return context !== 'question' && this.t('chat_about').where((r) => r.workspace === workspace && r.by === by && r.context === context && r.chat !== except).length > 0;
  }
  setChatContext(workspace: string, chat: string, by: string, context: string): void {
    const t = this.t('chat_about');
    this.tx((w) => {
      if (t.get(workspace, chat) || this.aboutUnique(workspace, by, context)) return;
      w.insert(t, { workspace, chat, by, context });
    });
  }
  chatContext(workspace: string, chat: string): string | undefined {
    const r = this.t('chat_about').get(workspace, chat);
    return r ? String(r.context) : undefined;
  }
  moveChat(workspace: string, chat: string, by: string, context: string): boolean {
    if (context === 'question' || this.chatAbout(workspace, by, context)) return false;
    const now = this.chatContext(workspace, chat);
    if (now !== undefined && now !== 'question') return false;
    const t = this.t('chat_about');
    this.tx((w) => {
      const r = t.get(workspace, chat);
      if (this.aboutUnique(workspace, String(r?.by ?? by), context, chat)) return;
      if (!r) w.insert(t, { workspace, chat, by, context });
      else if (r.context === 'question') w.update(t, r, { context });
    });
    return this.chatContext(workspace, chat) === context;
  }
  chatAbout(workspace: string, by: string, context: string): string | undefined {
    const t = this.t('chat_about');
    const r = t.where((x) => x.workspace === workspace && x.by === by && x.context === context)[0];
    return r ? String(r.chat) : undefined;
  }
  chatTags(workspace: string, chat: string): ChatTags | undefined {
    const r = this.t('chat_tags').get(workspace, chat);
    return r ? { text: parse(r.text) as string[], model: parse(r.model) as string[], added: parse(r.added) as string[], removed: parse(r.removed) as string[], at: Number(r.at) } : undefined;
  }
  setChatTags(workspace: string, chat: string, tg: Partial<Omit<ChatTags, 'at'>>): void {
    const t = this.t('chat_tags');
    this.tx((w) => {
      const cur = this.chatTags(workspace, chat) ?? { text: [], model: [], added: [], removed: [], at: 0 };
      const n = { ...cur, ...tg };
      const v = { text: JSON.stringify(n.text), model: JSON.stringify(n.model), added: JSON.stringify(n.added), removed: JSON.stringify(n.removed), at: this.now() };
      const r = t.get(workspace, chat);
      if (r) w.update(t, r, v); else w.insert(t, { workspace, chat, ...v });
    });
  }
  tagsOfTask(task: string): string[] {
    return this.t('task_tags').where((r) => r.task === task).sort(by((r) => r.at, (r) => r.tag)).map((r) => String(r.tag));
  }
  markChatSeen(workspace: string, chat: string, upTo: number): void {
    const t = this.t('chat_about');
    this.tx((w) => { const r = t.get(workspace, chat); if (r) w.update(t, r, { seen: Math.max(Number(r.seen), upTo) }); });
  }
  private archiveOf(r: Row): { archivedAt?: number; keptAt?: number } {
    return { ...(nn(r.archived_at) ? { archivedAt: Number(r.archived_at) } : {}), ...(nn(r.kept_at) ? { keptAt: Number(r.kept_at) } : {}) };
  }
  setChatArchived(workspace: string, chat: string, by: string, at: number | null): void {
    const t = this.t('chat_about');
    const v = at === null ? { archived_at: null, kept_at: this.now() } : { archived_at: at, kept_at: null };
    this.tx((w) => {
      const r = t.get(workspace, chat);
      if (r) { w.update(t, r, v); return; }
      // a chat from before contexts has no row: a question, read up to its last message (as it was: no unread)
      const last = this.t('chat').range('chat', { prefix: [workspace, chat] }).reduce((m, x) => Math.max(m, Number(x.id)), 0);
      w.insert(t, { workspace, chat, by, context: 'question', seen: last, ...v });
    });
  }
  chatArchive(workspace: string, chat: string): { archivedAt?: number; keptAt?: number } {
    const r = this.t('chat_about').get(workspace, chat);
    return r ? this.archiveOf(r) : {};
  }

  // ------------------------------------------------------------------ machines (skt-agent reports)
  putMachineReport(r: { workspace: string; source: string; node: string; report: Record<string, unknown>; improvement: number; events: { at: number; reason: string; message: string }[] }): { newEvents: number } {
    const at = this.now();
    const ms = this.t('machines'), mg = this.t('machine_gauge'), me = this.t('machine_events');
    return this.tx((w) => {
      const cur = ms.get(r.workspace, r.source, r.node);
      if (cur) w.update(ms, cur, { at, report: JSON.stringify(r.report) }); else w.insert(ms, { workspace: r.workspace, source: r.source, node: r.node, at, report: JSON.stringify(r.report) });
      const slot = Math.floor(at / QUARTER) * QUARTER;
      const g = mg.get(r.workspace, r.source, r.node, slot);
      if (g) w.update(mg, g, { improvement: r.improvement }); else w.insert(mg, { workspace: r.workspace, source: r.source, node: r.node, slot, improvement: r.improvement });
      let newEvents = 0;
      const seenHere = new Set<string>();
      for (const e of r.events) {
        const reason = e.reason.slice(0, 40), message = e.message.slice(0, 400);
        const k = `${e.at}\0${reason}\0${message}`;
        if (seenHere.has(k)) continue;
        // UNIQUE (workspace, source, node, at, reason, message): INSERT OR IGNORE
        const there = me.range('node', { prefix: [r.workspace, r.source, r.node, e.at] }).some((x) => x.reason === reason && x.message === message);
        seenHere.add(k);
        if (there) continue;
        w.insert(me, { workspace: r.workspace, source: r.source, node: r.node, at: e.at, reason, message });
        newEvents++;
      }
      for (const id of me.rangeIds('at', { prefix: [r.workspace], lte: at - YEAR - 1 })) w.delete(me, id);
      for (const g2 of mg.where((x) => x.workspace === r.workspace && Number(x.slot) < at - 90 * 86_400_000)) w.delete(mg, g2);
      return { newEvents };
    });
  }

  listMachines(workspace: string, source: string): { node: string; at: number; report: Record<string, unknown> }[] {
    const t = this.t('machines');
    return t.byKey(t.where((x) => x.workspace === workspace && x.source === source)).map((x) => ({ node: String(x.node), at: Number(x.at), report: JSON.parse(String(x.report)) as Record<string, unknown> }));
  }

  machineHistory(workspace: string, source: string, node: string, since: number): { events: { at: number; reason: string; message: string }[]; gauge: { at: number; improvement: number }[] } {
    const ev = this.t('machine_events').range('node', { prefix: [workspace, source, node], gte: since }).sort((a, b) => cmp(b.at, a.at) || cmp(b.id, a.id)).slice(0, 200);
    const mg = this.t('machine_gauge');
    const g = mg.byKey(mg.where((x) => x.workspace === workspace && x.source === source && x.node === node && Number(x.slot) >= since));
    return { events: ev.map((x) => ({ at: Number(x.at), reason: String(x.reason), message: String(x.message) })), gauge: g.map((x) => ({ at: Number(x.slot), improvement: Number(x.improvement) })) };
  }

  forgetMachine(workspace: string, source: string, node: string): void {
    const ms = this.t('machines'), mg = this.t('machine_gauge'), me = this.t('machine_events');
    this.tx((w) => {
      const m = ms.get(workspace, source, node);
      if (m) w.delete(ms, m);
      for (const id of me.rangeIds('node', { prefix: [workspace, source, node] })) w.delete(me, id);
      for (const g of mg.where((x) => x.workspace === workspace && x.source === source && x.node === node)) w.delete(mg, g);
    });
  }

  // ---------------------------------------------------------------- decisions (SPEC §5.15)
  private toDecision(r: Row): DecisionRecord {
    const n = (x: unknown) => (nn(x) ? Number(x) : undefined);
    const t = (x: unknown) => (nn(x) ? String(x) : undefined);
    const d: DecisionRecord = {
      id: Number(r.id), workspace: String(r.workspace), title: String(r.title), question: String(r.question),
      options: parse(r.options) as DecisionRecord['options'], allowText: Number(r.allow_text) === 1, urgency: String(r.urgency) as DecisionRecord['urgency'],
      answerers: parse(r.answerers) as string[], createdBy: String(r.created_by), created: Number(r.created), updated: Number(r.updated),
      tags: parse(r.tags) as string[], status: String(r.status) as DecisionStatus, revision: Number(r.revision ?? 0),
      history: ((parse(r.history ?? '[]') ?? []) as Record<string, unknown>[]).map((e) => Object.fromEntries(Object.entries(e).filter(([, x]) => nn(x))) as unknown as DecisionEvent),
    };
    const extra: Partial<DecisionRecord> = {
      context: t(r.context), due: n(r.due), product: t(r.product), answer: r.answer ? parse(r.answer) as DecisionRecord['answer'] : undefined,
      changedAt: n(r.changed_at), answeredBy: t(r.answered_by), answeredAt: n(r.answered_at), cancelledBy: t(r.cancelled_by), cancelledAt: n(r.cancelled_at), cancelReason: t(r.cancel_reason),
    };
    for (const [k, x] of Object.entries(extra)) if (x !== undefined) (d as unknown as Record<string, unknown>)[k] = x;
    return d;
  }

  addDecision(d: DecisionInput): { decision: DecisionRecord; created: boolean } {
    const t = this.t('decisions');
    return this.tx((w) => {
      const once = d.once ? `${d.workspace}\0${d.createdBy}\0${d.once}` : null;
      if (once) {
        const prev = t.where((r) => r.once === once)[0];
        if (prev) return { decision: this.toDecision(prev), created: false };
      }
      const now = this.now();
      const r = w.insert(t, { workspace: d.workspace, once, title: d.title, question: d.question, context: d.context ?? null, options: JSON.stringify(d.options), allow_text: d.allowText ? 1 : 0,
        urgency: d.urgency, answerers: JSON.stringify(d.answerers), created_by: d.createdBy, created: now, updated: Math.max(now, this.lastDecisionChange() + 1), due: d.due ?? null, tags: JSON.stringify(d.tags), product: d.product ?? null, status: 'open' });
      return { decision: this.toDecision(r), created: true };
    });
  }

  getDecision(id: number): DecisionRecord | undefined {
    const r = this.t('decisions').getId(id);
    return r ? this.toDecision(r) : undefined;
  }

  listDecisions(filter: { workspace: string; status?: DecisionStatus; since?: number; createdBy?: string; limit?: number }): DecisionRecord[] {
    return this.t('decisions').where((r) => r.workspace === filter.workspace && (!filter.status || r.status === filter.status) && (filter.since === undefined || Number(r.updated) > filter.since) && (!filter.createdBy || r.created_by === filter.createdBy))
      .sort((a, b) => cmp(b.updated, a.updated) || cmp(b.id, a.id)).slice(0, Math.max(1, Math.min(filter.limit ?? 200, 1000))).map((r) => this.toDecision(r));
  }

  private decide(id: number, from: DecisionStatus[], f: (d: DecisionRecord, now: number, ev: DecisionEvent) => { status: DecisionStatus; set: Record<string, unknown>; ev: DecisionEvent }): DecisionRecord | undefined {
    const t = this.t('decisions');
    return this.tx((w) => {
      const row = t.getId(id);
      const d = row ? this.toDecision(row) : undefined;
      if (!row || !d || !from.includes(d.status)) return undefined;
      const now = this.now();
      const r = f(d, now, { revision: d.revision + 1, action: 'answered', by: '', at: now });
      const set = { ...r.set, status: r.status, revision: d.revision + 1, history: JSON.stringify([...d.history, r.ev]), updated: Math.max(now, this.lastDecisionChange() + 1), ...(d.revision > 0 ? { changed_at: now } : {}) };
      return this.toDecision(w.update(t, row, set));
    });
  }

  answerDecision(id: number, a: { by: string; option?: string; text?: string }, o: { change?: boolean } = {}): DecisionRecord | undefined {
    const answer = { ...(a.option ? { option: a.option } : {}), ...(a.text ? { text: a.text } : {}) };
    return this.decide(id, [o.change ? 'answered' : 'open'], (_d, now, ev) => ({
      status: 'answered', set: { answer: JSON.stringify(answer), answered_by: a.by, answered_at: now, cancelled_by: null, cancelled_at: null, cancel_reason: null },
      ev: { ...ev, action: 'answered', by: a.by, ...answer },
    }));
  }

  cancelDecision(id: number, c: { by: string; reason?: string }): DecisionRecord | undefined {
    return this.decide(id, ['open'], (_d, now, ev) => ({
      status: 'cancelled', set: { cancelled_by: c.by, cancelled_at: now, cancel_reason: c.reason ?? null },
      ev: { ...ev, action: 'cancelled', by: c.by, ...(c.reason ? { reason: c.reason } : {}) },
    }));
  }

  reopenDecision(id: number, r: { by: string; reason: string }): DecisionRecord | undefined {
    return this.decide(id, ['answered', 'cancelled'], (_d, _now, ev) => ({
      status: 'open', set: { answer: null, answered_by: null, answered_at: null, cancelled_by: null, cancelled_at: null, cancel_reason: null },
      ev: { ...ev, action: 'reopened', by: r.by, reason: r.reason },
    }));
  }

  private lastDecisionChange(): number {
    return this.t('decisions').all().reduce((m, r) => Math.max(m, Number(r.updated)), 0);
  }

  // ---------------------------------------------------------------- the work board (SPEC §5.16)
  private toWork(r: Row): WorkItem {
    const w: WorkItem = {
      id: Number(r.id), workspace: String(r.workspace), title: String(r.title), links: parse(r.links) as WorkLink[], status: String(r.status) as WorkStatus,
      createdBy: String(r.created_by), created: Number(r.created), updated: Number(r.updated),
    };
    for (const [k, c] of [['kind', 'kind'], ['repo', 'repo'], ['product', 'product'], ['progress', 'progress'], ['key', 'once']] as const) {
      if (nn(r[c])) (w as unknown as Record<string, unknown>)[k] = k === 'key' ? String(r.once).split('\0').slice(2).join('\0') : String(r[c]);
    }
    for (const k of ['parent', 'decision', 'finished'] as const) if (nn(r[k])) w[k] = Number(r[k]);
    return w;
  }

  private workOnce(ws: string, by: string, key: string): string { return `${ws}\0${by}\0${key}`; }
  private workByOnce(once: string): Row | undefined { return this.t('work_items').where((r) => r.once === once)[0]; }

  addWork(d: WorkInput): { item: WorkItem; created: boolean } {
    const wi = this.t('work_items'), we = this.t('work_events');
    return this.tx((w) => {
      if (d.key) {
        const prev = this.workByOnce(this.workOnce(d.workspace, d.createdBy, d.key));
        if (prev) return { item: this.toWork(prev), created: false };
      }
      const now = this.now();
      const at = Math.max(now, this.lastWorkChange() + 1);
      const r = w.insert(wi, { workspace: d.workspace, once: d.key ? this.workOnce(d.workspace, d.createdBy, d.key) : null, title: d.title, kind: d.kind ?? null, repo: d.repo ?? null, product: d.product ?? null, parent: d.parent ?? null,
        links: JSON.stringify(d.links), status: d.status, progress: d.progress ?? null, decision: d.decision ?? null, created_by: d.createdBy, created: now, updated: at, finished: WORK_FINISHED.includes(d.status) ? now : null });
      w.insert(we, { item: lastInsert(r), at: now, by: d.createdBy, status: d.status, progress: d.progress ?? null, links: d.links.length ? JSON.stringify(d.links) : null });
      return { item: this.toWork(r), created: true };
    });
  }

  getWork(id: number): WorkItem | undefined {
    const r = this.t('work_items').getId(id);
    return r ? this.toWork(r) : undefined;
  }

  findWork(workspace: string, createdBy: string, key: string): WorkItem | undefined {
    const r = this.workByOnce(this.workOnce(workspace, createdBy, key));
    return r ? this.toWork(r) : undefined;
  }

  updateWork(id: number, u: WorkChange): WorkItem | undefined {
    const wi = this.t('work_items'), we = this.t('work_events');
    return this.tx((w) => {
      const row = wi.getId(id);
      if (!row) return undefined;
      const cur = this.toWork(row);
      const now = this.now();
      const status = u.status ?? cur.status;
      const links = u.links ? mergeLinks(cur.links, u.links) : cur.links;
      const finished = WORK_FINISHED.includes(status) ? (WORK_FINISHED.includes(cur.status) && cur.finished ? cur.finished : now) : null;
      const decision = u.decision === null ? null : u.decision ?? cur.decision ?? null;
      const n = w.update(wi, row, { status, progress: u.progress ?? cur.progress ?? null, links: JSON.stringify(links), decision, finished, updated: Math.max(now, this.lastWorkChange() + 1), title: u.title ?? cur.title });
      const added = u.links ? links.filter((l) => !cur.links.some((c) => c.url === l.url && c.label === l.label && c.kind === l.kind)) : [];
      w.insert(we, { item: id, at: now, by: u.by, status: status !== cur.status ? status : null, progress: u.progress ?? null, links: added.length ? JSON.stringify(added) : null });
      return this.toWork(n);
    });
  }

  listWork(filter: { workspace: string; statuses?: WorkStatus[]; product?: string; since?: number; createdBy?: string; limit?: number }): WorkItem[] {
    return this.t('work_items').where((r) => r.workspace === filter.workspace && (!filter.statuses?.length || filter.statuses.includes(r.status as WorkStatus)) && (!filter.product || r.product === filter.product)
      && (filter.since === undefined || Number(r.updated) > filter.since) && (!filter.createdBy || r.created_by === filter.createdBy))
      .sort((a, b) => cmp(b.updated, a.updated) || cmp(b.id, a.id)).slice(0, Math.max(1, Math.min(filter.limit ?? 200, 1000))).map((r) => this.toWork(r));
  }

  workHistory(id: number, limit = 200): WorkEvent[] {
    const rows = this.t('work_events').where((r) => Number(r.item) === id).sort(by((r) => r.id));
    return rows.slice(Math.max(0, rows.length - Math.max(1, Math.min(limit, 1000)))).map((r) => ({
      id: Number(r.id), at: Number(r.at), by: String(r.by),
      ...(nn(r.status) ? { status: String(r.status) as WorkStatus } : {}),
      ...(nn(r.progress) ? { progress: String(r.progress) } : {}),
      ...(r.links ? { links: parse(r.links) as WorkLink[] } : {}),
    }));
  }

  /** The lines each work item holds now, as [id, bytes] (read once per item, then kept by the one writer). */
  private logOf(item: number): [number, number][] {
    let l = this.sh.logIdx.get(item);
    if (!l) {
      l = this.t('work_log').range('item', { prefix: [item] }).map((r) => [Number(r.id), Number(r.bytes)] as [number, number]);
      this.sh.logIdx.set(item, l);
    }
    return l;
  }

  appendWorkLog(item: number, lines: WorkLogInput[], cap: { lines: number; bytes: number }): { added: number; last: number; dropped: number } {
    const t = this.t('work_log');
    const have = this.logOf(item);
    return this.tx((w) => {
      let last = 0;
      const now = [...have];
      for (const l of lines) {
        const r = w.insert(t, { item, at: l.at, stream: l.stream, text: l.text, bytes: Buffer.byteLength(l.text) + 16 });
        last = lastInsert(r);
        now.push([last, Number(r.bytes)]);
      }
      let dropped = 0;
      let keepFrom = 0;
      if (now.length > cap.lines) { keepFrom = now.length - cap.lines; dropped += keepFrom; }
      let kept = now.slice(keepFrom);
      const b = kept.reduce((s, x) => s + x[1], 0);
      if (b > cap.bytes) {
        let keep = 0, from = 0;
        for (let i = kept.length - 1; i >= 0; i--) { if (keep + kept[i]![1] > cap.bytes) break; keep += kept[i]![1]; from = kept[i]![0]; }
        const cut = from || last + 1;
        const before = kept.length;
        kept = kept.filter((x) => x[0] >= cut);
        dropped += before - kept.length;
      }
      const keepIds = new Set(kept.map((x) => x[0]));
      for (const x of now) if (!keepIds.has(x[0])) w.delete(t, x[0]);
      w.after.push(() => { this.sh.logIdx.set(item, kept); });
      return { added: lines.length, last, dropped };
    });
  }

  workLog(item: number, o: { after?: number; limit?: number } = {}): { lines: WorkLogLine[]; first: number; last: number; total: number } {
    const limit = Math.max(1, Math.min(o.limit ?? 5000, 5000));
    const all = this.logOf(item);
    const pick = o.after !== undefined ? all.filter((x) => x[0] > o.after!).slice(0, limit) : all.slice(Math.max(0, all.length - limit));
    const t = this.t('work_log');
    const rows = pick.length ? this.db.kv.getBodies(t.coll, pick.map((x) => x[0])).map((b) => t.decode(b)) : [];
    return { lines: rows.map((r) => this.toLogLine(r)), first: all[0]?.[0] ?? 0, last: all[all.length - 1]?.[0] ?? 0, total: all.length };
  }

  addWorkMessage(item: number, by: string, text: string): WorkMessage {
    const wm = this.t('work_messages'), we = this.t('work_events');
    return this.tx((w) => {
      const at = this.now();
      const r = w.insert(wm, { item, at, by, text });
      w.insert(we, { item, at, by, status: null, progress: `Message from ${by}: ${text}`, links: null });
      return { id: lastInsert(r), item, at, by, text };
    });
  }

  workMessages(item: number, since = 0, limit = 100): WorkMessage[] {
    return this.t('work_messages').where((r) => Number(r.item) === item && Number(r.id) > since).sort(by((r) => r.id)).slice(0, Math.max(1, Math.min(limit, 500)))
      .map((r) => ({ id: Number(r.id), item: Number(r.item), at: Number(r.at), by: String(r.by), text: String(r.text) }));
  }

  workLogTail(item: number): WorkLogLine | undefined {
    const l = this.logOf(item);
    const id = l[l.length - 1]?.[0];
    const r = id ? this.t('work_log').getId(id) : undefined;
    return r ? this.toLogLine(r) : undefined;
  }

  workLogHeads(after: number): { item: number; seq: number }[] {
    const t = this.t('work_log');
    // the event stream asks twice a second: nothing written since (the writer knows its largest id) costs no call
    if (this.newestKnown(t) !== undefined && after >= t.maxId) return [];
    const ids = t.rangeIds('seq', { gte: after + 1 });
    const m = new Map<number, number>();
    for (let i = 0; i < ids.length; i += 1000) {
      const part = ids.slice(i, i + 1000);
      for (const b of this.db.kv.getBodies(t.coll, part)) { const r = t.decode(b); const it = Number(r.item); m.set(it, Math.max(m.get(it) ?? 0, Number(r.id))); }
    }
    return [...m].sort((a, b) => a[0] - b[0]).map(([item, seq]) => ({ item, seq }));
  }

  lastWorkLogSeq(): number {
    const t = this.t('work_log');
    if (this.newestKnown(t) !== undefined) return t.maxId;
    return this.t('work_log').rangeIds('seq', { desc: true, limit: 1 })[0] ?? 0;
  }

  private toLogLine(r: Row): WorkLogLine {
    return { seq: Number(r.id), at: Number(r.at), stream: String(r.stream) as WorkLogStream, text: String(r.text) };
  }

  private lastWorkChange(): number {
    return this.t('work_items').all().reduce((m, r) => Math.max(m, Number(r.updated)), 0);
  }

  // ---------------------------------------------------------------- outbox
  private toOutbox(r: Row): OutboxDraft {
    const opt = <T>(k: string, f: (x: unknown) => T) => (nn(r[k]) ? f(r[k]) : undefined);
    const sentAt = opt('sent_at', Number), sentBy = opt('sent_by', String), sentText = opt('sent_text', String), discardedBy = opt('discarded_by', String), error = opt('error', String);
    const task = opt('task', String), finding = opt('finding', Number);
    return {
      id: Number(r.id), workspace: String(r.workspace), once: String(r.once), target: String(r.target), where: parse(r.place) as OutboxDraft['where'],
      kind: String(r.kind) as OutboxDraft['kind'], ...(task !== undefined ? { task } : {}), ...(finding !== undefined ? { finding } : {}),
      facts: parse(r.facts) as Record<string, unknown>, text: String(r.text), lang: String(r.lang), versions: parse(r.versions) as OutboxDraft['versions'],
      source: String(r.source) as OutboxDraft['source'], status: String(r.status) as OutboxStatus, author: String(r.author), created: Number(r.created), updated: Number(r.updated),
      ...(sentAt !== undefined ? { sentAt } : {}), ...(sentBy !== undefined ? { sentBy } : {}), ...(sentText !== undefined ? { sentText } : {}),
      ...(discardedBy !== undefined ? { discardedBy } : {}), ...(error !== undefined ? { error } : {}),
    };
  }
  private outboxOnce(once: string): Row | undefined { return this.t('outbox').where((r) => r.once === once)[0]; }

  addOutbox(d: OutboxInput): { draft: OutboxDraft; created: boolean } {
    const t = this.t('outbox');
    return this.tx((w) => {
      const prev = this.outboxOnce(d.once);
      if (prev) return { draft: this.toOutbox(prev), created: false };
      const now = this.now();
      const r = w.insert(t, { workspace: d.workspace, once: d.once, target: d.target, place: JSON.stringify(d.where), kind: d.kind, task: d.task, finding: d.finding, facts: JSON.stringify(d.facts), text: d.text, lang: d.lang,
        versions: JSON.stringify([{ text: d.text, by: d.author, source: d.source, at: now }]), source: d.source, status: 'draft', author: d.author, created: now, updated: now });
      return { draft: this.toOutbox(r), created: true };
    });
  }

  getOutbox(id: number): OutboxDraft | undefined {
    const r = this.t('outbox').getId(id);
    return r ? this.toOutbox(r) : undefined;
  }

  outboxByOnce(once: string): OutboxDraft | undefined {
    const r = this.outboxOnce(once);
    return r ? this.toOutbox(r) : undefined;
  }

  listOutbox(filter: { workspace?: string; status?: OutboxStatus; task?: string } = {}): OutboxDraft[] {
    return this.t('outbox').where((r) => (!filter.workspace || r.workspace === filter.workspace) && (!filter.status || r.status === filter.status) && (!filter.task || r.task === filter.task))
      .sort(by((r) => r.id)).map((r) => this.toOutbox(r));
  }

  private outboxStep(id: number, ok: (r: Row) => boolean, set: (r: Row) => Record<string, unknown>): Row | undefined {
    const t = this.t('outbox');
    return this.tx((w) => { const cur = t.getId(id); return cur && ok(cur) ? w.update(t, cur, set(cur)) : undefined; });
  }

  setOutboxText(id: number, x: Pick<OutboxDraft, 'text' | 'source' | 'versions'> & Partial<Pick<OutboxDraft, 'lang' | 'facts'>>): OutboxDraft | undefined {
    const r = this.outboxStep(id, (c) => c.status === 'draft', (c) => ({ text: x.text, source: x.source, versions: JSON.stringify(x.versions), lang: x.lang ?? c.lang,
      ...(x.facts ? { facts: JSON.stringify(x.facts) } : {}), updated: this.now() }));
    return r ? this.toOutbox(r) : undefined;
  }

  claimOutbox(id: number, staleMs = 10 * 60_000): boolean {
    const now = this.now();
    return !!this.outboxStep(id, (c) => c.status === 'draft' || (c.status === 'sending' && Number(c.updated) < now - staleMs), () => ({ status: 'sending', updated: now }));
  }

  settleOutbox(id: number, s: { status: 'sent'; by: string; text: string } | { status: 'draft'; error: string } | { status: 'discarded'; by: string }): OutboxDraft | undefined {
    const now = this.now();
    const r = s.status === 'sent'
      ? this.outboxStep(id, (c) => c.status === 'sending', () => ({ status: 'sent', sent_at: now, sent_by: s.by, sent_text: s.text, error: null, updated: now }))
      : s.status === 'draft'
        ? this.outboxStep(id, (c) => c.status === 'sending', () => ({ status: 'draft', error: s.error.slice(0, 500), updated: now }))
        : this.outboxStep(id, (c) => c.status === 'draft', () => ({ status: 'discarded', discarded_by: s.by, updated: now }));
    return r ? this.toOutbox(r) : undefined;
  }

  reopenOutbox(id: number): OutboxDraft | undefined {
    const r = this.outboxStep(id, (c) => c.status === 'discarded', () => ({ status: 'draft', discarded_by: null, updated: this.now() }));
    return r ? this.toOutbox(r) : undefined;
  }

  // ------------------------------------------------------------------ asks
  getAsk(id: number): Ask | undefined {
    const r = this.t('asks').getId(id);
    return r ? this.toAsk(r) : undefined;
  }

  addAsk(a: { workspace: string; channel: string; thread: string; ts: string; user: string; groups: string[]; text: string; link?: string }): { ask: Ask; created: boolean } {
    const t = this.t('asks');
    return this.tx((w) => {
      const now = this.now();
      const prev = t.where((r) => r.workspace === a.workspace && r.channel === a.channel && r.thread === a.thread)[0];
      if (prev) return { ask: this.toAsk(w.update(t, prev, { messages: Number(prev.messages) + 1, updated: now })), created: false };
      const r = w.insert(t, { workspace: a.workspace, channel: a.channel, thread: a.thread, ts: a.ts, user: a.user, groups: JSON.stringify(a.groups), text: a.text, link: a.link, created: now, updated: now });
      return { ask: this.toAsk(r), created: true };
    });
  }

  listAsks(filter: { workspace?: string; status?: AskStatus } = {}): Ask[] {
    return this.t('asks').where((r) => (!filter.workspace || r.workspace === filter.workspace) && (!filter.status || r.status === filter.status)).sort(by((r) => r.id)).map((r) => this.toAsk(r));
  }

  closeAsk(id: number, status: Exclude<AskStatus, 'open'>, ticket?: string): Ask | undefined {
    const t = this.t('asks');
    const r = this.tx((w) => { const cur = t.getId(id); return cur && cur.status === 'open' ? w.update(t, cur, { status, ticket: ticket ?? null, updated: this.now() }) : undefined; });
    return r ? this.toAsk(r) : undefined;
  }

  // ------------------------------------------------------------------ worker sessions (SPEC §5.13)
  /** Per task, its output events that still have their text, as [seq, bytes] oldest first (read once per task). */
  private outsOf(task: string): [number, number][] {
    let l = this.sh.outIdx.get(task);
    if (!l) {
      l = this.t('session_events').range('task', { prefix: [task] }).filter((r) => r.kind === 'out' && !nn(r.trimmed) && Number(r.bytes) > 0).map((r) => [Number(r.seq), Number(r.bytes)] as [number, number]);
      this.sh.outIdx.set(task, l);
    }
    return l;
  }

  appendSession(e: SessionEventInput, o: { maxBytes?: number } = {}): SessionEvent {
    const max = o.maxBytes ?? 5 * 1024 * 1024;
    const ss = this.t('sessions'), se = this.t('session_events');
    const outs = this.outsOf(e.task);
    return this.tx((w) => {
      const now = this.now();
      const bytes = Buffer.byteLength(e.text);
      let cur = ss.get(e.task);
      if (!cur) cur = w.insert(ss, { task: e.task, workspace: e.workspace, started: now, updated: now });
      const ev = w.insert(se, { task: e.task, at: now, step: e.step, kind: e.kind, stream: e.stream, ref: e.ref, text: e.text, data: json(e.data), bytes });
      const seq = lastInsert(ev, 'seq');
      const d = e.data ?? {};
      let steps: string[] = parse(cur.steps) as string[];
      const starts = e.kind === 'step' && d.phase === 'start' && !!e.step;
      if (starts && !steps.includes(e.step!)) steps = [...steps, e.step!];
      const failed = e.kind === 'exit' && (d.code !== 0 || d.timedOut === true) ? 1 : 0;
      const reopen = starts || e.kind === 'worker';
      cur = w.update(ss, cur, {
        updated: now, ended: reopen ? null : cur.ended, outcome: reopen ? null : cur.outcome, events: Number(cur.events) + 1, bytes: Number(cur.bytes) + bytes, steps: JSON.stringify(steps),
        commands: Number(cur.commands) + (e.kind === 'cmd' ? 1 : 0), failed: Number(cur.failed) + failed, worker: e.kind === 'worker' ? e.text : cur.worker, step: starts ? e.step : cur.step,
        agent: starts ? (typeof d.agent === 'string' ? d.agent : null) : cur.agent, model: starts ? (typeof d.model === 'string' ? d.model : null) : cur.model,
      });
      const mine = [...outs];
      if (e.kind === 'out' && bytes > 0) mine.push([seq, bytes]);
      let total = Number(cur.bytes);
      let back = ev;
      if (total > max) {
        let freed = 0;
        const cut: number[] = [];
        for (const [s, b] of mine.slice(0, 1000)) {
          if (total - freed <= max) break;
          const row = s === seq ? back : se.getId(s)!;
          const n = w.update(se, row, { text: '', trimmed: row.bytes, bytes: 0 });
          if (s === seq) back = n;
          freed += b;
          cut.push(s);
        }
        if (freed) w.update(ss, cur, { bytes: Number(cur.bytes) - freed, trimmed: Number(cur.trimmed) + freed });
        total -= freed;
        const gone = new Set(cut);
        w.after.push(() => { this.sh.outIdx.set(e.task, mine.filter((x) => !gone.has(x[0]))); });
      } else w.after.push(() => { this.sh.outIdx.set(e.task, mine); });
      return this.sessionEvent(back);
    });
  }

  private sessionEvent(r: Row): SessionEvent {
    return {
      seq: Number(r.seq), task: String(r.task), at: Number(r.at), kind: String(r.kind) as SessionEvent['kind'], text: String(r.text),
      ...(r.step !== null ? { step: String(r.step) } : {}), ...(r.stream !== null ? { stream: String(r.stream) as 'stdout' | 'stderr' } : {}),
      ...(r.ref !== null ? { ref: Number(r.ref) } : {}), ...(r.data !== null ? { data: parse(r.data) as Record<string, unknown> } : {}),
      ...(r.trimmed !== null ? { trimmed: Number(r.trimmed) } : {}),
    };
  }

  private sessionSummary(r: Row): SessionSummary {
    return {
      task: String(r.task), workspace: String(r.workspace), started: Number(r.started), updated: Number(r.updated),
      ...(r.ended !== null ? { ended: Number(r.ended) } : {}), ...(r.outcome !== null ? { outcome: String(r.outcome) } : {}),
      ...(r.worker !== null ? { worker: String(r.worker) } : {}), steps: parse(r.steps) as string[],
      ...(r.step !== null ? { step: String(r.step) } : {}), ...(r.agent !== null ? { agent: String(r.agent) } : {}), ...(r.model !== null ? { model: String(r.model) } : {}),
      events: Number(r.events), bytes: Number(r.bytes), trimmed: Number(r.trimmed), commands: Number(r.commands), failed: Number(r.failed),
    };
  }

  endSession(task: string, outcome: string): void {
    const t = this.t('sessions');
    this.tx((w) => { const r = t.get(task); if (r && !nn(r.ended)) w.update(t, r, { ended: this.now(), outcome: outcome.slice(0, 500) }); });
  }

  getSession(task: string): SessionSummary | undefined {
    const r = this.t('sessions').get(task);
    return r ? this.sessionSummary(r) : undefined;
  }

  listSessions(f: { workspace: string; running?: boolean; limit?: number; before?: number }): SessionSummary[] {
    return this.t('sessions').where((r) => r.workspace === f.workspace && (f.running !== true || !nn(r.ended)) && (f.running !== false || nn(r.ended)) && (f.before === undefined || Number(r.updated) < f.before))
      .sort(desc((r) => r.updated)).slice(0, Math.max(1, Math.min(f.limit ?? 100, 1000))).map((r) => this.sessionSummary(r));
  }

  sessionEvents(task: string, o: { after?: number; limit?: number; step?: string } = {}): SessionEvent[] {
    const limit = Math.max(1, Math.min(o.limit ?? 2000, 10_000));
    const after = o.after ?? 0;
    const t = this.t('session_events');
    const ids = t.rangeIds('task', { prefix: [task] }).filter((s) => s > after);
    const out: SessionEvent[] = [];
    for (let i = 0; i < ids.length && out.length < limit; i += 1000) {
      for (const b of this.db.kv.getBodies(t.coll, ids.slice(i, i + 1000))) {
        const r = t.decode(b);
        if (o.step !== undefined && r.step !== o.step) continue;
        out.push(this.sessionEvent(r));
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  sessionHeads(after: number): { task: string; seq: number }[] {
    const t = this.t('session_events');
    if (this.newestKnown(t) !== undefined && after >= t.maxId) return [];
    const ids = t.rangeIds('seq', { gte: after + 1 });
    const m = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 1000) {
      const part = ids.slice(i, i + 1000);
      for (const b of this.db.kv.getBodies(t.coll, part)) { const r = t.decode(b); const k = String(r.task); m.set(k, Math.max(m.get(k) ?? 0, Number(r.seq))); }
    }
    return [...m].sort((a, b) => cmp(a[0], b[0])).slice(0, 500).map(([task, seq]) => ({ task, seq }));
  }

  lastSessionSeq(): number {
    const t = this.t('session_events');
    if (this.newestKnown(t) !== undefined) return t.maxId;
    return this.t('session_events').rangeIds('seq', { desc: true, limit: 1 })[0] ?? 0;
  }

  sweepSessions(before: number, staleBefore?: number): number {
    const ss = this.t('sessions'), se = this.t('session_events');
    return this.tx((w) => {
      const gone = ss.where((r) => (nn(r.ended) && Number(r.ended) < before) || (!nn(r.ended) && Number(r.updated) < (staleBefore ?? -1)));
      for (const r of gone) {
        for (const id of se.rangeIds('task', { prefix: [String(r.task)] })) w.delete(se, id);
        w.delete(ss, r);
      }
      w.after.push(() => { for (const r of gone) this.sh.outIdx.delete(String(r.task)); });
      return gone.length;
    });
  }

  // ------------------------------------------------------------------ pollers
  addPollerRun(r: PollerRunInput): void {
    const at = r.at ?? this.now();
    const day = new Date(at).toISOString().slice(0, 10);
    const [read, byCode, byModel] = [r.read ?? 0, r.byCode ?? 0, r.byModel ?? 0].map((x) => Math.max(0, Math.round(x))) as [number, number, number];
    const runs = r.count === false ? 0 : 1;
    const error = r.ok ? null : (r.error ?? 'failed').slice(0, 500);
    const pd = this.t('poller_day'), ph = this.t('poller_hour'), pr = this.t('poller_run');
    this.tx((w) => {
      const d = pd.get(r.component, day);
      const last = { last_at: at, last_ok: r.ok ? 1 : 0, last_error: error, last_read: read };
      if (d) w.update(pd, d, { runs: Number(d.runs) + runs, errors: Number(d.errors) + (r.ok ? 0 : 1), read: Number(d.read) + read, by_code: Number(d.by_code) + byCode, by_model: Number(d.by_model) + byModel, ...last });
      else w.insert(pd, { component: r.component, day, runs, errors: r.ok ? 0 : 1, read, by_code: byCode, by_model: byModel, ...last });
      const hour = at - (at % HOUR);
      const h = ph.get(r.component, hour);
      if (h) w.update(ph, h, { runs: Number(h.runs) + runs, errors: Number(h.errors) + (r.ok ? 0 : 1), read: Number(h.read) + read, by_code: Number(h.by_code) + byCode, by_model: Number(h.by_model) + byModel });
      else w.insert(ph, { component: r.component, hour, runs, errors: r.ok ? 0 : 1, read, by_code: byCode, by_model: byModel });
      const nr = w.insert(pr, { component: r.component, at, ms: r.ms === undefined ? null : Math.max(0, Math.round(r.ms)), ok: r.ok ? 1 : 0, error, read, by_code: byCode, by_model: byModel, run: runs });
      const ids = [...pr.rangeIds('component', { prefix: [r.component] }), lastInsert(nr)].sort((a, b) => b - a);
      for (const id of ids.slice(POLLER_RUNS)) w.delete(pr, id);
      const gen = pr.gen;
      w.after.push(() => this.sh.runs?.committed(pr, r.component, { at, ...(nr.ms === null ? {} : { ms: Number(nr.ms) }), ok: r.ok, ...(error ? { error } : {}), read, byCode, byModel, run: runs === 1 }, gen));
    });
  }

  pollerSeries(o: { from: number; step: 'hour' | 'day'; component?: string }): PollerBucket[] {
    const one = o.component !== undefined;
    const out = (rows: Row[]) => rows.map((x) => ({
      component: String(x.component), at: o.step === 'hour' ? Number(x.hour) : Date.parse(`${String(x.day)}T00:00:00Z`),
      runs: Number(x.runs), errors: Number(x.errors), read: Number(x.read), byCode: Number(x.by_code), byModel: Number(x.by_model),
    }));
    if (o.step === 'hour') {
      const from = o.from - (o.from % HOUR);
      return out(this.t('poller_hour').where((x) => Number(x.hour) >= from && (!one || x.component === o.component)).sort(by((x) => x.hour, (x) => x.component)));
    }
    const from = new Date(o.from).toISOString().slice(0, 10);
    return out(this.t('poller_day').where((x) => cmp(x.day, from) >= 0 && (!one || x.component === o.component)).sort(by((x) => x.day, (x) => x.component)));
  }

  pollerRuns(component: string, limit = POLLER_RUNS): PollerRunRow[] {
    const n = Math.min(limit, POLLER_RUNS);
    // the writer's ring of each component (record-caches.ts): read once, then each committed run put first
    const d = this.kept();
    if (d) return (d.runs ??= new PollerRings(POLLER_RUNS)).get(this.t('poller_run'), component, () => this.pollerRunsRead(component, POLLER_RUNS)).slice(0, Math.max(0, n)).map((r) => ({ ...r }));
    return this.pollerRunsRead(component, n);
  }
  private pollerRunsRead(component: string, n: number): PollerRunRow[] {
    const t = this.t('poller_run');
    const ids = t.rangeIds('component', { prefix: [component], desc: true, limit: Math.max(0, n) });
    const rows = ids.length ? this.db.kv.getBodies(t.coll, ids).map((b) => t.decode(b)) : [];
    return rows.map((x) => ({
      at: Number(x.at), ...(x.ms === null ? {} : { ms: Number(x.ms) }), ok: Number(x.ok) === 1, ...(x.error ? { error: String(x.error) } : {}),
      read: Number(x.read), byCode: Number(x.by_code), byModel: Number(x.by_model), run: Number(x.run) === 1,
    }));
  }

  pollerStats(day: string): PollerStats[] {
    const all = this.t('poller_day').all();
    const today = new Map(all.filter((x) => x.day === day).map((x) => [String(x.component), x]));
    const max = new Map<string, number>();
    for (const x of all) max.set(String(x.component), Math.max(max.get(String(x.component)) ?? -Infinity, Number(x.last_at)));
    const last = new Map<string, Row>();
    for (const x of all) {
      const c = String(x.component);
      if (Number(x.last_at) !== max.get(c)) continue;
      const l = last.get(c);
      if (!l || Number(x.last_at) > Number(l.last_at) || (Number(x.last_at) === Number(l.last_at) && String(x.day) > String(l.day))) last.set(c, x);
    }
    return [...last.keys()].sort().map((c) => {
      const l = last.get(c)!;
      const t = today.get(c);
      return {
        component: c,
        today: { runs: Number(t?.runs ?? 0), errors: Number(t?.errors ?? 0), read: Number(t?.read ?? 0), byCode: Number(t?.by_code ?? 0), byModel: Number(t?.by_model ?? 0) },
        last: { at: Number(l.last_at), ok: Number(l.last_ok) === 1, read: Number(l.last_read), ...(l.last_error ? { error: String(l.last_error) } : {}) },
      };
    });
  }

  // ------------------------------------------------------------------ clusters of the DOP Cluster Agent (SPEC §5.10.16)
  listClusters(workspace: string): ClusterRow[] {
    return this.t('clusters').where((r) => r.workspace === workspace).sort(by((r) => r.created, (r) => r.id)).map((r) => this.toCluster(r));
  }

  putCluster(workspace: string, c: Omit<ClusterRow, 'workspace' | 'updated'>, audit?: AuditInput): void {
    const t = this.t('clusters');
    this.tx((w) => {
      const r = t.get(workspace, c.id);
      const v = { name: c.name, record: c.record, updated: this.now() };
      if (r) w.update(t, r, v); else w.insert(t, { workspace, id: c.id, created: c.created, ...v });
      // one audit row a transaction: the chain's head moves at the commit
      if (audit) this.audit(audit);
    });
  }

  getClusterPicture(workspace: string, name: string): string | undefined {
    const r = this.t('cluster_pictures').get(workspace, name);
    return r ? String(r.picture) : undefined;
  }

  putClusterPicture(workspace: string, name: string, picture: string): void {
    const t = this.t('cluster_pictures');
    this.tx((w) => {
      const r = t.get(workspace, name);
      const v = { picture, updated: this.now() };
      if (r) w.update(t, r, v); else w.insert(t, { workspace, name, ...v });
    });
  }

  importClusters(workspace: string, clusters: Omit<ClusterRow, 'workspace' | 'updated'>[], pictures: { name: string; picture: string }[], audit: AuditInput): 'imported' | 'had' | 'reader' {
    // only the writer, holding its lease now; the transaction is fenced as every write (a lease lost meanwhile: nothing)
    if (this.profile.readOnly || !this.profile.leaseHeld()) return 'reader';
    const t = this.t('clusters'), tp = this.t('cluster_pictures');
    return this.tx((w) => {
      if (t.where((r) => r.workspace === workspace).length) return 'had' as const;
      const now = this.now();
      for (const c of clusters) {
        const r = t.get(workspace, c.id);
        const v = { name: c.name, created: c.created, record: c.record, updated: now };
        if (r) w.update(t, r, v); else w.insert(t, { workspace, id: c.id, ...v });
      }
      for (const p of pictures) {
        const r = tp.get(workspace, p.name);
        if (r) w.update(tp, r, { picture: p.picture, updated: now }); else w.insert(tp, { workspace, name: p.name, picture: p.picture, updated: now });
      }
      this.audit(audit);
      return 'imported' as const;
    });
  }

  private toCluster(r: Row): ClusterRow {
    return { workspace: String(r.workspace), id: String(r.id), name: String(r.name), created: Number(r.created), record: String(r.record), updated: Number(r.updated) };
  }

  // ------------------------------------------------------------------ housekeeping
  sweep(): number {
    const now = this.now();
    const pd = this.t('poller_day'), ph = this.t('poller_hour'), pr = this.t('poller_run'), seen = this.t('seen'), op = this.t('once_post'), os = this.t('once_step'), cp = this.t('checkpoints'), sj = this.t('step_journal'), wl = this.t('work_log'), wi = this.t('work_items');
    return this.tx((w) => {
      let n = 0;
      const dayCut = new Date(now - 90 * 86_400_000).toISOString().slice(0, 10);
      for (const r of pd.where((x) => cmp(x.day, dayCut) < 0)) n += Number(w.delete(pd, r));
      for (const r of ph.where((x) => Number(x.hour) < now - 7 * 86_400_000)) n += Number(w.delete(ph, r));
      const comps = new Set(ph.all().map((x) => String(x.component)));
      for (const r of pr.range('at', { lte: now - 7 * 86_400_000 - 1 })) if (!comps.has(String(r.component))) n += Number(w.delete(pr, r));
      for (const id of seen.rangeIds('expires', { lte: now })) n += Number(w.delete(seen, id));
      for (const r of op.where((x) => Number(x.expires) <= now)) n += Number(w.delete(op, r));
      for (const r of os.where((x) => Number(x.expires) <= now && x.state !== 'claimed')) n += Number(w.delete(os, r));
      for (const r of sj.where((x) => Number(x.expires) <= now)) n += Number(w.delete(sj, r));
      for (const r of cp.where((x) => nn(x.expires) && Number(x.expires) <= now)) n += Number(w.delete(cp, r));
      const items = wi.where((x) => nn(x.finished) && Number(x.finished) < now - 30 * 86_400_000).map((x) => Number(x.id));
      for (const it of items) for (const id of wl.rangeIds('item', { prefix: [it] })) n += Number(w.delete(wl, id));
      w.after.push(() => { for (const it of items) this.sh.logIdx.delete(it); });
      return n;
    });
  }

  // ------------------------------------------------------------------ the profile's other stores, Health
  private know?: KnowledgeStore;
  /** The knowledge of this profile in the record (record-knowledge.ts registers how it is made). */
  knowledge(workspace: string): KnowledgeStore {
    if (this.know && this.know.workspace === workspace) return this.know;
    if (!makeKnowledge) throw new StateError('the record mode\'s knowledge store is not loaded', 'invalid');
    return (this.know = makeKnowledge(this.profile, workspace, { now: this.now }));
  }

  /** Health: the record mode (backend, lease, backup, transactions, tables). */
  storeHealth(): StoreHealthView {
    return { ...this.profile.health(), auditChain: this.sh.chainOn };
  }
  /** The store's page and its card in the record mode: Health's numbers, a status, the whole cluster view. */
  storeMetrics(range: '24h' | '7d' = '24h', o: { series?: boolean } = {}): StoreMetricsView { return this.profile.metrics(range, o); }
  /** Where the store cluster's pods run (core's look at DOP_STORE_CLUSTER_PODS): shown in Health. */
  setStorePlacement(p: { pods: number; ready: number; nodes: number; error?: string }): void { this.profile.placement = p; }

  private closed = false;
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.profile.release();
  }
}

let makeKnowledge: ((p: RecordProfile, workspace: string, o: { now: () => number }) => KnowledgeStore) | undefined;
/** How the record mode's knowledge store is made (record-knowledge.ts registers it when it loads). */
export function registerRecordKnowledge(f: (p: RecordProfile, workspace: string, o: { now: () => number }) => KnowledgeStore): void { makeKnowledge = f; }

/** How many of the newest audit rows a writer keeps in memory. */
const TAIL = 2000;
interface Derived { epoch: number; chainOn: boolean; head?: { seq: number; hash: string }; tail?: AuditRow[]; monotone?: boolean; logIdx: Map<number, [number, number][]>; outIdx: Map<string, [number, number][]>; kinds?: AuditKinds; runs?: PollerRings }
const derived = new WeakMap<RecordDb, Derived>();
