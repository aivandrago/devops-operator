/**
 * SQLite implementation of StateStore (SPEC §5.7.1), on node:sqlite (Node 22+): no native build, no server, no port.
 * One writer: core is the only process that opens the file. Every write goes through `synchronous=FULL`
 * (claims, approvals, deny and audit must survive a power cut; the measured 72 commits/s are far above the need).
 * Fail closed: an I/O error is thrown to the caller and never read as "not seen".
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { canonicalJson, sha256 } from './hash.js';
import {
  StateError, TTL,
  type Approval, type AuditInput, type AuditRow, type AuditVerify, type ClaimResult, type Plan, type PlanStep,
  type Ask, type AskDraft, type Finding, type FindingInput, type FindingStatus, type AskReply, type AskStatus, type Lease, type LeaseStatus, type StateStore, type StepRecord, type Task, type TaskState, type Watch, type WatchStatus,
} from './store.js';

export const GENESIS = '0'.repeat(64);

const MIGRATIONS: string[] = [
  `
  CREATE TABLE seen (source TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (source, id)) WITHOUT ROWID;
  CREATE INDEX seen_expires ON seen (expires);
  CREATE TABLE once_post (key TEXT PRIMARY KEY, at INTEGER NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE once_step (
    key TEXT PRIMARY KEY, owner TEXT NOT NULL, fence INTEGER NOT NULL, lease_until INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('claimed','done','failed')), result TEXT, at INTEGER NOT NULL, expires INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE deny (key TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE tasks (
    key TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
    playbook TEXT, env TEXT, tier TEXT, epic TEXT, requester TEXT, pins TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL
  );
  CREATE INDEX tasks_ws_state ON tasks (workspace, state);
  CREATE TABLE plans (task TEXT NOT NULL REFERENCES tasks(key), version INTEGER NOT NULL, hash TEXT NOT NULL, steps TEXT NOT NULL,
    created INTEGER NOT NULL, PRIMARY KEY (task, version));
  CREATE TABLE steps (task TEXT NOT NULL, step TEXT NOT NULL, plan_version INTEGER NOT NULL, tier TEXT NOT NULL, state TEXT NOT NULL,
    result TEXT, updated INTEGER NOT NULL, PRIMARY KEY (task, step, plan_version), FOREIGN KEY (task, plan_version) REFERENCES plans(task, version));
  CREATE TABLE approvals (task TEXT NOT NULL, step TEXT NOT NULL, plan_version INTEGER NOT NULL, decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
    by_whom TEXT NOT NULL, at INTEGER NOT NULL, comment TEXT, PRIMARY KEY (task, step, plan_version));
  CREATE TABLE audit (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, task TEXT, actor TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL,
    prev TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE INDEX audit_task ON audit (task);
  CREATE TABLE quota (name TEXT PRIMARY KEY, tokens REAL NOT NULL, updated INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE task_tags (task TEXT NOT NULL, tag TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (task, tag)) WITHOUT ROWID;
  CREATE TABLE checkpoints (task TEXT PRIMARY KEY, path TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER) WITHOUT ROWID;
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  `,
  `
  CREATE TABLE spend (task TEXT NOT NULL, day TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (task, day)) WITHOUT ROWID;
  CREATE INDEX spend_day ON spend (day);
  `,
  `
  CREATE TABLE watches (
    id INTEGER PRIMARY KEY,
    task TEXT NOT NULL,
    step TEXT,
    kind TEXT NOT NULL,
    spec TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    next_at INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    created INTEGER NOT NULL,
    ended INTEGER
  );
  CREATE INDEX watches_due ON watches (status, next_at);
  CREATE INDEX watches_task ON watches (task);
  `,
  `
  CREATE TABLE leases (
    id INTEGER PRIMARY KEY,
    task TEXT NOT NULL,
    workspace TEXT NOT NULL,
    credential TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    expires INTEGER NOT NULL,
    revoke TEXT,
    created INTEGER NOT NULL,
    ended INTEGER,
    note TEXT
  );
  CREATE INDEX leases_task ON leases (task, status);
  `,
  `
  CREATE TABLE asks (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread TEXT NOT NULL,
    ts TEXT NOT NULL,
    user TEXT NOT NULL,
    groups TEXT NOT NULL,
    text TEXT NOT NULL,
    link TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    messages INTEGER NOT NULL DEFAULT 1,
    ticket TEXT,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    UNIQUE (workspace, channel, thread)
  );
  CREATE INDEX asks_status ON asks (workspace, status);
  `,
  // 4: reply drafts and replies for Slack asks (suggest / auto, SPEC §7.1)
  `
  ALTER TABLE asks ADD COLUMN draft TEXT;
  ALTER TABLE asks ADD COLUMN reply TEXT;
  `,
  // 5: flow-scan findings and their proposals (SPEC §5.11.1)
  `
  CREATE TABLE findings (
    id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    figure REAL NOT NULL, data TEXT NOT NULL, proposal TEXT NOT NULL, hours REAL,
    first INTEGER NOT NULL, last INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('open','dismissed','ticketed')),
    dismissed_at INTEGER, dismissed_by TEXT, dismissed_figure REAL, ticket TEXT,
    UNIQUE (workspace, key)
  );
  `,
];

export interface SqliteOptions {
  /** Clock in ms; tests inject a fake one. */
  now?: () => number;
}

type Row = Record<string, SQLInputValue>;
const v = (x: unknown): SQLInputValue => (x === undefined ? null : (x as SQLInputValue));
const json = (x: unknown): string | null => (x === undefined ? null : canonicalJson(x));
const parse = (s: unknown): unknown => (typeof s === 'string' ? JSON.parse(s) : undefined);

export class SqliteStateStore implements StateStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(readonly path: string, opts: SqliteOptions = {}) {
    this.now = opts.now ?? Date.now;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    const cur = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
    for (let i = cur; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[i]!);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  /** BEGIN IMMEDIATE: takes the write lock first, so read-then-write decisions are made by exactly one writer. */
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
      throw e;
    }
  }

  private run(sql: string, ...p: unknown[]) {
    return this.db.prepare(sql).run(...p.map(v));
  }
  private get(sql: string, ...p: unknown[]): Row | undefined {
    return this.db.prepare(sql).get(...p.map(v)) as Row | undefined;
  }
  private all(sql: string, ...p: unknown[]): Row[] {
    return this.db.prepare(sql).all(...p.map(v)) as Row[];
  }

  // ------------------------------------------------------------------ dedup
  markSeen(source: string, id: string, ttlMs: number = TTL.seen): boolean {
    const now = this.now();
    // a row whose TTL has passed counts as never seen: the upsert revives it and reports a change
    const r = this.run(
      `INSERT INTO seen (source, id, at, expires) VALUES (?, ?, ?, ?)
       ON CONFLICT (source, id) DO UPDATE SET at = excluded.at, expires = excluded.expires WHERE seen.expires <= excluded.at`,
      source, id, now, now + ttlMs,
    );
    return Number(r.changes) === 1;
  }

  hasSeen(source: string, id: string): boolean {
    return !!this.get('SELECT 1 AS x FROM seen WHERE source = ? AND id = ? AND expires > ?', source, id, this.now());
  }

  markPosted(key: string, ttlMs: number = TTL.oncePost): boolean {
    const now = this.now();
    const r = this.run(
      `INSERT INTO once_post (key, at, expires) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET at = excluded.at, expires = excluded.expires WHERE once_post.expires <= excluded.at`,
      key, now, now + ttlMs,
    );
    return Number(r.changes) === 1;
  }

  // ------------------------------------------------------------------ exactly-once steps
  claimStep(key: string, owner: string, leaseMs: number): ClaimResult {
    return this.tx(() => {
      const now = this.now();
      const row = this.get('SELECT owner, fence, lease_until, state FROM once_step WHERE key = ?', key);
      if (!row) {
        this.run('INSERT INTO once_step (key, owner, fence, lease_until, state, at, expires) VALUES (?, ?, 1, ?, ?, ?, ?)',
          key, owner, now + leaseMs, 'claimed', now, now + TTL.onceStep);
        return { won: true, fence: 1, owner, state: 'claimed' };
      }
      const cur = { owner: String(row.owner), fence: Number(row.fence), state: String(row.state) as ClaimResult['state'] };
      if (cur.state !== 'claimed') return { won: false, ...cur };
      if (Number(row.lease_until) > now) {
        // re-entrant for the same owner (a retry inside one worker), refused for anyone else
        if (cur.owner === owner) {
          this.run('UPDATE once_step SET lease_until = ? WHERE key = ?', now + leaseMs, key);
          return { won: true, ...cur };
        }
        return { won: false, ...cur };
      }
      // the lease expired: the previous owner is presumed dead; take over with a new fence
      const fence = cur.fence + 1;
      this.run('UPDATE once_step SET owner = ?, fence = ?, lease_until = ? WHERE key = ?', owner, fence, now + leaseMs, key);
      return { won: true, fence, owner, state: 'claimed' };
    });
  }

  renewStep(key: string, owner: string, fence: number, leaseMs: number): boolean {
    const r = this.run(`UPDATE once_step SET lease_until = ? WHERE key = ? AND owner = ? AND fence = ? AND state = 'claimed'`,
      this.now() + leaseMs, key, owner, fence);
    return Number(r.changes) === 1;
  }

  completeStep(key: string, owner: string, fence: number, ok: boolean, result?: unknown): boolean {
    const r = this.run(`UPDATE once_step SET state = ?, result = ?, lease_until = 0 WHERE key = ? AND owner = ? AND fence = ? AND state = 'claimed'`,
      ok ? 'done' : 'failed', json(result), key, owner, fence);
    return Number(r.changes) === 1;
  }

  reopenStep(key: string): boolean {
    const r = this.run(`UPDATE once_step SET state = 'claimed', lease_until = 0, fence = fence + 1, result = NULL WHERE key = ? AND state = 'failed'`, key);
    return Number(r.changes) === 1;
  }

  getClaim(key: string) {
    const r = this.get('SELECT owner, fence, lease_until, state, result FROM once_step WHERE key = ?', key);
    if (!r) return undefined;
    return {
      won: false, owner: String(r.owner), fence: Number(r.fence), state: String(r.state) as ClaimResult['state'],
      leaseUntil: Number(r.lease_until), result: parse(r.result),
    };
  }

  // ------------------------------------------------------------------ deny
  addDeny(key: string, reason: string): void {
    this.run('INSERT INTO deny (key, reason, at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET reason = excluded.reason', key, reason, this.now());
  }
  removeDeny(key: string): void {
    this.run('DELETE FROM deny WHERE key = ?', key);
  }
  isDenied(keys: string[]) {
    if (!keys.length) return undefined;
    const r = this.get(`SELECT key, reason FROM deny WHERE key IN (${keys.map(() => '?').join(',')}) ORDER BY key LIMIT 1`, ...keys);
    return r ? { key: String(r.key), reason: String(r.reason) } : undefined;
  }

  // ------------------------------------------------------------------ tasks, plans, steps
  private toTask(r: Row): Task {
    const t: Task = {
      key: String(r.key), workspace: String(r.workspace), title: String(r.title), state: String(r.state) as TaskState,
      created: Number(r.created), updated: Number(r.updated),
    };
    for (const f of ['playbook', 'env', 'tier', 'epic', 'requester'] as const) if (r[f] !== null && r[f] !== undefined) (t as unknown as Record<string, unknown>)[f] = String(r[f]);
    if (r.pins) t.pins = parse(r.pins) as Record<string, string>;
    return t;
  }

  upsertTask(t: Omit<Task, 'created' | 'updated'> & Partial<Pick<Task, 'created'>>): Task {
    const now = this.now();
    this.run(
      `INSERT INTO tasks (key, workspace, title, state, playbook, env, tier, epic, requester, pins, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET title = excluded.title, state = excluded.state, playbook = excluded.playbook, env = excluded.env,
         tier = excluded.tier, epic = excluded.epic, requester = excluded.requester, pins = COALESCE(tasks.pins, excluded.pins), updated = excluded.updated
       WHERE tasks.workspace = excluded.workspace`,
      t.key, t.workspace, t.title, t.state, t.playbook, t.env, t.tier, t.epic, t.requester, json(t.pins), t.created ?? now, now,
    );
    const out = this.getTask(t.key)!;
    if (out.workspace !== t.workspace) throw new StateError(`task ${t.key} belongs to workspace ${out.workspace}`, 'forbidden');
    return out;
  }

  getTask(key: string): Task | undefined {
    const r = this.get('SELECT * FROM tasks WHERE key = ?', key);
    return r ? this.toTask(r) : undefined;
  }

  listTasks(filter: { workspace?: string; states?: TaskState[] } = {}): Task[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.states?.length) { where.push(`state IN (${filter.states.map(() => '?').join(',')})`); p.push(...filter.states); }
    return this.all(`SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created, key`, ...p).map((r) => this.toTask(r));
  }

  setTaskState(key: string, state: TaskState): Task {
    const r = this.run('UPDATE tasks SET state = ?, updated = ? WHERE key = ?', state, this.now(), key);
    if (Number(r.changes) !== 1) throw new StateError(`task ${key} not found`, 'not-found');
    return this.getTask(key)!;
  }

  addPlan(task: string, steps: PlanStep[]): Plan {
    return this.tx(() => {
      if (!this.getTask(task)) throw new StateError(`task ${task} not found`, 'not-found');
      const ids = steps.map((s) => s.id);
      if (new Set(ids).size !== ids.length) throw new StateError('duplicate step ids in plan', 'invalid');
      const last = this.get('SELECT MAX(version) AS v FROM plans WHERE task = ?', task);
      const version = Number(last?.v ?? 0) + 1;
      const hash = sha256(canonicalJson(steps));
      const created = this.now();
      this.run('INSERT INTO plans (task, version, hash, steps, created) VALUES (?, ?, ?, ?, ?)', task, version, hash, canonicalJson(steps), created);
      for (const s of steps) {
        this.run('INSERT INTO steps (task, step, plan_version, tier, state, updated) VALUES (?, ?, ?, ?, ?, ?)', task, s.id, version, s.tier, 'pending', created);
      }
      return { task, version, hash, steps, created };
    });
  }

  getPlan(task: string, version?: number): Plan | undefined {
    const r = version === undefined
      ? this.get('SELECT * FROM plans WHERE task = ? ORDER BY version DESC LIMIT 1', task)
      : this.get('SELECT * FROM plans WHERE task = ? AND version = ?', task, version);
    if (!r) return undefined;
    return { task, version: Number(r.version), hash: String(r.hash), steps: parse(r.steps) as PlanStep[], created: Number(r.created) };
  }

  setStep(rec: Omit<StepRecord, 'updated'>): StepRecord {
    const updated = this.now();
    const r = this.run('UPDATE steps SET state = ?, result = ?, updated = ? WHERE task = ? AND step = ? AND plan_version = ?',
      rec.state, json(rec.result), updated, rec.task, rec.step, rec.planVersion);
    if (Number(r.changes) !== 1) throw new StateError(`step ${rec.task}/${rec.step} (plan ${rec.planVersion}) not found`, 'not-found');
    return { ...rec, updated };
  }

  getSteps(task: string, planVersion?: number): StepRecord[] {
    const ver = planVersion ?? this.getPlan(task)?.version;
    if (ver === undefined) return [];
    return this.all('SELECT * FROM steps WHERE task = ? AND plan_version = ? ORDER BY rowid', task, ver).map((r) => ({
      task, step: String(r.step), planVersion: ver, tier: String(r.tier) as StepRecord['tier'], state: String(r.state) as StepRecord['state'],
      result: parse(r.result), updated: Number(r.updated),
    }));
  }

  // ------------------------------------------------------------------ approvals
  approve(a: Omit<Approval, 'at'> & { fourEyes?: boolean }): Approval {
    return this.tx(() => {
      const task = this.getTask(a.task);
      if (!task) throw new StateError(`task ${a.task} not found`, 'not-found');
      const step = this.get('SELECT tier FROM steps WHERE task = ? AND step = ? AND plan_version = ?', a.task, a.step, a.planVersion);
      if (!step) throw new StateError(`step ${a.step} is not in plan ${a.planVersion} of ${a.task}`, 'not-found');
      if (String(step.tier) === 'X') throw new StateError('an X step can never be approved', 'forbidden');
      if (a.fourEyes && task.requester && task.requester === a.by) throw new StateError(`${a.by} requested ${a.task} and cannot approve its steps (four eyes)`, 'forbidden');
      const prev = this.getApproval(a.task, a.step, a.planVersion);
      if (prev) throw new StateError(`${a.task}/${a.step} was already ${prev.decision} by ${prev.by}`, 'conflict');
      const at = this.now();
      this.run('INSERT INTO approvals (task, step, plan_version, decision, by_whom, at, comment) VALUES (?, ?, ?, ?, ?, ?, ?)',
        a.task, a.step, a.planVersion, a.decision, a.by, at, a.comment);
      return { task: a.task, step: a.step, planVersion: a.planVersion, decision: a.decision, by: a.by, at, ...(a.comment ? { comment: a.comment } : {}) };
    });
  }

  getApproval(task: string, step: string, planVersion: number): Approval | undefined {
    const r = this.get('SELECT * FROM approvals WHERE task = ? AND step = ? AND plan_version = ?', task, step, planVersion);
    if (!r) return undefined;
    return {
      task, step, planVersion, decision: String(r.decision) as Approval['decision'], by: String(r.by_whom), at: Number(r.at),
      ...(r.comment ? { comment: String(r.comment) } : {}),
    };
  }

  // ------------------------------------------------------------------ audit (hash chain)
  static rowHash(r: Omit<AuditRow, 'hash'>): string {
    return sha256(canonicalJson({ seq: r.seq, at: r.at, task: r.task, actor: r.actor, kind: r.kind, data: r.data, prev: r.prev }));
  }

  audit(e: AuditInput): AuditRow {
    return this.tx(() => {
      const last = this.get('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1');
      const base = {
        seq: Number(last?.seq ?? 0) + 1, at: this.now(), task: e.task ?? null, actor: e.actor, kind: e.kind,
        data: e.data === undefined ? null : JSON.parse(canonicalJson(e.data)), prev: last ? String(last.hash) : GENESIS,
      };
      const row: AuditRow = { ...base, hash: SqliteStateStore.rowHash(base) };
      this.run('INSERT INTO audit (seq, at, task, actor, kind, data, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        row.seq, row.at, row.task, row.actor, row.kind, canonicalJson(row.data), row.prev, row.hash);
      return row;
    });
  }

  private toAudit(r: Row): AuditRow {
    return {
      seq: Number(r.seq), at: Number(r.at), task: r.task === null ? null : String(r.task), actor: String(r.actor), kind: String(r.kind),
      data: JSON.parse(String(r.data)), prev: String(r.prev), hash: String(r.hash),
    };
  }

  auditRows(fromSeq = 1, limit = 1000): AuditRow[] {
    return this.all('SELECT * FROM audit WHERE seq >= ? ORDER BY seq LIMIT ?', fromSeq, limit).map((r) => this.toAudit(r));
  }

  verifyAudit(): AuditVerify {
    let prev = GENESIS;
    let expect = 1;
    let n = 0;
    for (const raw of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
      const r = this.toAudit(raw as Row);
      n++;
      if (r.seq !== expect) return { ok: false, rows: n, brokenAt: r.seq, reason: `missing row ${expect}` };
      if (r.prev !== prev) return { ok: false, rows: n, brokenAt: r.seq, reason: 'prev does not match the hash of the row before' };
      if (SqliteStateStore.rowHash(r) !== r.hash) return { ok: false, rows: n, brokenAt: r.seq, reason: 'row content does not match its hash' };
      prev = r.hash;
      expect++;
    }
    return { ok: true, rows: n };
  }

  exportAudit(): string {
    const lines: string[] = [];
    for (const raw of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) lines.push(canonicalJson(this.toAudit(raw as Row)));
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  // ------------------------------------------------------------------ quota, tags, checkpoints
  takeQuota(name: string, cost: number, capacity: number, refillPerSec: number): boolean {
    return this.tx(() => {
      const now = this.now();
      const r = this.get('SELECT tokens, updated FROM quota WHERE name = ?', name);
      let tokens = r ? Math.min(capacity, Number(r.tokens) + ((now - Number(r.updated)) / 1000) * refillPerSec) : capacity;
      const ok = tokens >= cost;
      if (ok) tokens -= cost;
      this.run('INSERT INTO quota (name, tokens, updated) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET tokens = excluded.tokens, updated = excluded.updated', name, tokens, now);
      return ok;
    });
  }

  tagTask(task: string, tag: string, source = 'triage'): void {
    this.run('INSERT INTO task_tags (task, tag, source, at) VALUES (?, ?, ?, ?) ON CONFLICT (task, tag) DO NOTHING', task, tag, source, this.now());
  }

  tagCounts(sinceMs?: number): { tag: string; tasks: number }[] {
    const since = sinceMs === undefined ? 0 : this.now() - sinceMs;
    return this.all('SELECT tag, COUNT(DISTINCT task) AS n FROM task_tags WHERE at >= ? GROUP BY tag ORDER BY n DESC, tag', since)
      .map((r) => ({ tag: String(r.tag), tasks: Number(r.n) }));
  }

  setCheckpoint(task: string, path: string, hash: string, ttlMs?: number): void {
    const now = this.now();
    this.run('INSERT INTO checkpoints (task, path, hash, at, expires) VALUES (?, ?, ?, ?, ?) ON CONFLICT (task) DO UPDATE SET path = excluded.path, hash = excluded.hash, at = excluded.at, expires = excluded.expires',
      task, path, hash, now, ttlMs === undefined ? null : now + ttlMs);
  }

  getCheckpoint(task: string) {
    const r = this.get('SELECT path, hash, at FROM checkpoints WHERE task = ?', task);
    return r ? { path: String(r.path), hash: String(r.hash), at: Number(r.at) } : undefined;
  }

  // ------------------------------------------------------------------ spend (model cost, SPEC §5.4)
  private day(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  addSpend(task: string, usd: number): void {
    if (!(usd >= 0) || !Number.isFinite(usd)) throw new StateError(`bad spend ${usd}`, 'invalid');
    this.run('INSERT INTO spend (task, day, usd) VALUES (?, ?, ?) ON CONFLICT (task, day) DO UPDATE SET usd = spend.usd + excluded.usd', task, this.day(), usd);
  }

  spent(task?: string): { task: number; day: number } {
    const day = Number(this.get('SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE day = ?', this.day())?.s ?? 0);
    const t = task === undefined ? 0 : Number(this.get('SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE task = ?', task)?.s ?? 0);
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
    const r = this.run('INSERT INTO watches (task, step, kind, spec, next_at, deadline, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      w.task, w.step, w.kind, json(w.spec), w.nextAt ?? now, w.deadline, now);
    return this.toWatch(this.get('SELECT * FROM watches WHERE id = ?', Number(r.lastInsertRowid))!);
  }

  getWatch(id: number): Watch | undefined {
    const r = this.get('SELECT * FROM watches WHERE id = ?', id);
    return r ? this.toWatch(r) : undefined;
  }

  listWatches(filter: { task?: string; status?: WatchStatus } = {}): Watch[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.task) { where.push('task = ?'); p.push(filter.task); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM watches ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...p).map((r) => this.toWatch(r));
  }

  dueWatches(limit = 50): Watch[] {
    return this.all("SELECT * FROM watches WHERE status = 'active' AND next_at <= ? ORDER BY next_at, id LIMIT ?", this.now(), limit).map((r) => this.toWatch(r));
  }

  /** Record a probe result. Only an active watch changes; ending it sets `ended`. Returns undefined if it was not active. */
  updateWatch(id: number, patch: { status?: WatchStatus; nextAt?: number; result?: unknown; attempt?: boolean; error?: boolean }): Watch | undefined {
    return this.tx(() => {
      const cur = this.getWatch(id);
      if (!cur || cur.status !== 'active') return undefined;
      const status = patch.status ?? 'active';
      this.run('UPDATE watches SET status = ?, next_at = ?, result = COALESCE(?, result), attempts = attempts + ?, errors = CASE WHEN ? THEN errors + 1 ELSE 0 END, ended = ? WHERE id = ?',
        status, patch.nextAt ?? cur.nextAt, json(patch.result), patch.attempt ? 1 : 0, patch.error ? 1 : 0, status === 'active' ? null : this.now(), id);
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
    const r = this.run('INSERT INTO leases (task, workspace, credential, type, expires, revoke, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      l.task, l.workspace, l.credential, l.type, l.expires, json(l.revoke), this.now());
    return this.toLease(this.get('SELECT * FROM leases WHERE id = ?', Number(r.lastInsertRowid))!);
  }

  listLeases(filter: { task?: string; workspace?: string; status?: LeaseStatus } = {}): Lease[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.task) { where.push('task = ?'); p.push(filter.task); }
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM leases ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...p).map((r) => this.toLease(r));
  }

  /** End an active lease once; returns undefined if it had already ended. */
  endLease(id: number, status: Exclude<LeaseStatus, 'active'>, note?: string): Lease | undefined {
    const r = this.run("UPDATE leases SET status = ?, ended = ?, note = ? WHERE id = ? AND status = 'active'", status, this.now(), note, id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toLease(this.get('SELECT * FROM leases WHERE id = ?', id)!);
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
    const r = this.run("UPDATE asks SET draft = ?, updated = ? WHERE id = ? AND status = 'open'", json(draft), this.now(), id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', id)!);
  }

  /** Record the reply posted to the thread and close the ask as replied (once; an auto reply can be corrected later). */
  setAskReply(id: number, reply: AskReply): Ask | undefined {
    const r = this.run("UPDATE asks SET reply = ?, status = 'replied', updated = ? WHERE id = ? AND (status = 'open' OR (status = 'replied' AND reply IS NOT NULL))", json(reply), this.now(), id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', id)!);
  }

  upsertFinding(f: FindingInput): { finding: Finding; change: 'new' | 'updated' | 'quiet' | 'reopened' } {
    const now = this.now();
    const cur = this.get('SELECT * FROM findings WHERE workspace = ? AND key = ?', f.workspace, f.key);
    if (!cur) {
      const r = this.get('INSERT INTO findings (workspace, key, kind, title, figure, data, proposal, hours, first, last, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'open\') RETURNING *',
        f.workspace, f.key, f.kind, f.title, f.figure, JSON.stringify(f.data), f.proposal, f.hours, now, now)!;
      return { finding: this.toFinding(r), change: 'new' };
    }
    let status = String(cur.status);
    let change: 'updated' | 'quiet' | 'reopened' = 'updated';
    if (status === 'dismissed') {
      const quietUntil = Number(cur.dismissed_at) + 30 * 86_400_000;
      const worse = f.figure >= 2 * Number(cur.dismissed_figure ?? cur.figure);
      if (now < quietUntil && !worse) change = 'quiet';
      else { status = 'open'; change = 'reopened'; }
    }
    const r = this.get('UPDATE findings SET title = ?, figure = ?, data = ?, proposal = ?, hours = ?, last = ?, seen = seen + 1, status = ? WHERE id = ? RETURNING *',
      f.title, f.figure, JSON.stringify(f.data), f.proposal, f.hours, now, status, Number(cur.id))!;
    return { finding: this.toFinding(r), change };
  }

  listFindings(filter: { workspace?: string; status?: FindingStatus } = {}): Finding[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM findings ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY COALESCE(hours, -1) DESC, figure DESC, id`, ...p).map((r) => this.toFinding(r));
  }

  getFinding(id: number): Finding | undefined {
    const r = this.get('SELECT * FROM findings WHERE id = ?', id);
    return r ? this.toFinding(r) : undefined;
  }

  dismissFinding(id: number, by: string): Finding | undefined {
    const r = this.get("UPDATE findings SET status = 'dismissed', dismissed_at = ?, dismissed_by = ?, dismissed_figure = figure WHERE id = ? AND status = 'open' RETURNING *", this.now(), by, id);
    return r ? this.toFinding(r) : undefined;
  }

  ticketFinding(id: number, ticket: string): Finding | undefined {
    const r = this.get("UPDATE findings SET status = 'ticketed', ticket = ? WHERE id = ? AND status = 'open' RETURNING *", ticket, id);
    return r ? this.toFinding(r) : undefined;
  }

  private toFinding(r: Row): Finding {
    return {
      id: Number(r.id), workspace: String(r.workspace), key: String(r.key), kind: String(r.kind) as Finding['kind'], title: String(r.title),
      figure: Number(r.figure), data: JSON.parse(String(r.data)) as Record<string, unknown>, proposal: String(r.proposal),
      hours: r.hours === null || r.hours === undefined ? null : Number(r.hours),
      first: Number(r.first), last: Number(r.last), seen: Number(r.seen), status: String(r.status) as FindingStatus,
      ...(r.dismissed_at !== null && r.dismissed_at !== undefined ? { dismissedAt: Number(r.dismissed_at) } : {}),
      ...(r.dismissed_by !== null && r.dismissed_by !== undefined ? { dismissedBy: String(r.dismissed_by) } : {}),
      ...(r.ticket !== null && r.ticket !== undefined ? { ticket: String(r.ticket) } : {}),
    };
  }

  getAsk(id: number): Ask | undefined {
    const r = this.get('SELECT * FROM asks WHERE id = ?', id);
    return r ? this.toAsk(r) : undefined;
  }

  addAsk(a: { workspace: string; channel: string; thread: string; ts: string; user: string; groups: string[]; text: string; link?: string }): { ask: Ask; created: boolean } {
    return this.tx(() => {
      const now = this.now();
      const prev = this.get('SELECT * FROM asks WHERE workspace = ? AND channel = ? AND thread = ?', a.workspace, a.channel, a.thread);
      if (prev) {
        this.run('UPDATE asks SET messages = messages + 1, updated = ? WHERE id = ?', now, Number(prev.id));
        return { ask: this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', Number(prev.id))!), created: false };
      }
      const r = this.run('INSERT INTO asks (workspace, channel, thread, ts, user, groups, text, link, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        a.workspace, a.channel, a.thread, a.ts, a.user, JSON.stringify(a.groups), a.text, a.link, now, now);
      return { ask: this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', Number(r.lastInsertRowid))!), created: true };
    });
  }

  listAsks(filter: { workspace?: string; status?: AskStatus } = {}): Ask[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM asks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...p).map((r) => this.toAsk(r));
  }

  /** Close an open ask once: a ticket was made, a reply was posted, or it is not ours. */
  closeAsk(id: number, status: Exclude<AskStatus, 'open'>, ticket?: string): Ask | undefined {
    const r = this.run("UPDATE asks SET status = ?, ticket = ?, updated = ? WHERE id = ? AND status = 'open'", status, ticket, this.now(), id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', id)!);
  }

  // ------------------------------------------------------------------ housekeeping
  sweep(): number {
    const now = this.now();
    return this.tx(() => {
      let n = 0;
      n += Number(this.run('DELETE FROM seen WHERE expires <= ?', now).changes);
      n += Number(this.run('DELETE FROM once_post WHERE expires <= ?', now).changes);
      // a claimed step is never swept, whatever its age: that is someone's running W0/W1 work
      n += Number(this.run(`DELETE FROM once_step WHERE expires <= ? AND state <> 'claimed'`, now).changes);
      n += Number(this.run('DELETE FROM checkpoints WHERE expires IS NOT NULL AND expires <= ?', now).changes);
      return n;
    });
  }

  backup(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    this.db.prepare('VACUUM INTO ?').run(path);
  }

  close(): void {
    this.db.close();
  }
}

/** Open the state file of one workspace: `<dataDir>/<workspace>/state.db` (SPEC §5.7.1). */
export function openWorkspaceState(dataDir: string, workspace: string, opts?: SqliteOptions): SqliteStateStore {
  if (!/^[a-z0-9-]+$/.test(workspace)) throw new StateError(`bad workspace name "${workspace}"`, 'invalid');
  return new SqliteStateStore(`${dataDir}/${workspace}/state.db`, opts);
}
