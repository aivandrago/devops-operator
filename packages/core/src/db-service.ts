/**
 * `sql_query` and the approval of SQL changes (SPEC §5.10.13).
 *
 * The agent gives one SQL text for one database ToolServer it was granted. Core classifies it (policy sql.ts):
 * - R runs at once (db.ts: read-only transaction, timeout, row and byte cap), the result masked and redacted;
 * - W1 becomes a proposal: the exact SQL, server, database and user, with an estimate (the plan's rows, and the rows a
 *   rolled-back dry run changes for INSERT, UPDATE, DELETE and MERGE). It waits for a person in the chat or on the
 *   task (an approval card); a production database needs a second person (or the solo owner, confirmed). The model
 *   never runs it: once approved, core runs it exactly once, in a transaction, and rolls it back when it changes
 *   more rows than were approved;
 * - never is refused with the reason.
 *
 * Proposals, decisions and runs are rows of the audit (db.proposed, db.decided, db.run, db.done): nothing else keeps
 * their state, and a run that started is never started again, also after a restart (it shows as "unknown").
 */
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { classifySql, decide, type SqlClass, type SqlStatement } from '@devops-operator/policy';
import type { Agent, Catalogue, Policy, ToolServer, Workspace } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { alwaysBlocked, taskEgress } from './egress.js';
import {
  DEFAULT_MAX_ROWS, clientError, explainCommand, maskTable, planRows, readCommand, readTables, rowsOf, tableText, targetOf, usersOf, writeCommand,
  type ClientResult, type ClientRun, type DbExec, type DbLogin, type DbTarget,
} from './db.js';
import type { AgentTool } from './model.js';
import { makeRedactor } from './redact.js';
import { checkSolo, type SoloApproval } from './solo.js';
import { openAudit } from './two-person.js';
import { workPath } from './worker.js';
import { refuseSeat } from './seats.js';

export type DbChangeState = 'pending' | 'rejected' | 'running' | 'done' | 'failed' | 'unknown';

/** A proposed SQL change and what became of it: what the approval card shows. */
export interface DbChange {
  id: string;
  at: number;
  server: string;
  type: string;
  /** The database (postgres, mysql) or the file (sqlite). */
  database: string;
  host?: string;
  /** The user it runs as. */
  user: string;
  sql: string;
  kind: string;
  why: string;
  production: boolean;
  env?: string;
  approvers: string[];
  fourEyes: boolean;
  /** Who asked for it: the person in the chat, or the task's requester. */
  by: string;
  task?: string;
  chat?: string;
  estimate: { planRows?: number; dryRunRows?: number; expectRows?: number; note?: string };
  /** At most this many rows, or the run is rolled back; null: no bound (not a statement that changes rows). */
  bound: number | null;
  transactional: boolean;
  state: DbChangeState;
  decided?: { by: string; at: number; decision: 'approved' | 'rejected'; comment?: string; self?: boolean };
  result?: { ok: boolean; rows?: number; text: string; at: number };
}

export interface DbServiceOptions {
  store: StateStore;
  workspace: string;
  catalogue: () => Catalogue;
  /** The db-login of a Credential (its stored connection); core only. */
  login?: (credential: string, usedFor: string) => DbLogin;
  /** Runs psql and mysql: in a db-runner container or pod (DbRunner, DOP_DB_RUNNER); none: they cannot run. */
  exec?: DbExec;
  /** Runs sqlite3 in the task's worker, where the checkout is; none: sqlite files cannot be reached. */
  worker?: (task: string) => DbExec | undefined;
  /** Name → addresses (the egress check refuses loopback, link-local and metadata addresses). */
  resolve?: (host: string) => Promise<string[]>;
  now?: () => number;
  log?: (s: string) => void;
}

/** Who asks: the person of the chat or the task's requester, and where it shows. */
export interface DbContext { by: string; task?: string; chat?: string }

const KINDS = ['db.proposed', 'db.decided', 'db.run', 'db.done'];
const s = (description: string) => ({ type: 'string' as const, description });

const NO_RUNNER = 'no database runner here: the operator sets DOP_DB_RUNNER (the db-runner image) with workers (Docker or Kubernetes); core itself runs no database client';

export class DbError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export class DbService {
  private readonly redact = makeRedactor();
  private readonly running = new Map<string, Promise<void>>();
  constructor(private readonly o: DbServiceOptions) {}

  private now(): number { return (this.o.now ?? Date.now)(); }

  private servers(): Record<string, ToolServer['spec']> {
    const cat = this.o.catalogue();
    const off = cat.toolServersOff(this.o.workspace);
    const out: Record<string, ToolServer['spec']> = {};
    for (const e of cat.ofKind('ToolServer')) {
      if (!e.resource || off.has(e.name) || out[e.name]) continue;
      const r = cat.find('ToolServer', e.name, this.o.workspace)?.resource as ToolServer | undefined;
      if (r) out[e.name] = r.spec;
    }
    return out;
  }

  private policy(): Policy['spec'] | undefined {
    const cat = this.o.catalogue();
    const ws = cat.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    return (cat.find('Policy', ws?.spec.policy ?? 'default', this.o.workspace)?.resource as Policy | undefined)?.spec;
  }

  /** The database servers an agent was granted. */
  granted(agent: Agent['spec'], servers = this.servers()): string[] {
    return (agent.tools ?? []).map((t) => t.server).filter((n, i, all) => all.indexOf(n) === i && ['postgres', 'mysql', 'sqlite'].includes(servers[n]?.type ?? ''));
  }

  /** The tools for an agent: sql_query (and sql_changes) when it holds a database server. */
  tools(agent: Agent['spec'], ctx: DbContext): AgentTool[] {
    const servers = this.servers();
    const names = this.granted(agent, servers);
    if (!names.length) return [];
    const list = names.map((n) => `${n} (${servers[n]!.type}${servers[n]!.db?.production === false ? '' : ', production'})`).join(', ');
    return [{
      name: 'sql_query',
      description: `Run SQL on a database: ${list}. One statement per call (several only when all of them read). A read (SELECT, WITH, SHOW, EXPLAIN without ANALYZE) runs at once in a read-only transaction; the rows come back capped, columns that look like secrets or personal data masked. A change (INSERT, UPDATE, DELETE, DDL…) is NOT run: it becomes a proposal with the exact SQL and an estimate of the rows it changes, shown to a person to approve; core runs it once after the approval, and rolls it back when it changes more rows than approved. Give expectRows for a change. Never: server files or programs, roles, ALTER SYSTEM, transaction control, DROP DATABASE on production.`,
      schema: { type: 'object', properties: { server: s(`one of ${names.join(', ')}`), sql: s('the SQL'), why: s('why, in one or two sentences: for the record, and for the approver of a change'), maxRows: s(`reads: at most this many rows (default ${DEFAULT_MAX_ROWS})`), expectRows: s('changes: how many rows you expect it to change; the run is stopped above the dry run\'s count or this') }, required: ['server', 'sql', 'why'], additionalProperties: false },
      toCall: (i) => ({ server: i.server ?? '', kind: 'mcp', tool: 'read' }),
      run: async (i, signal) => {
        try { return { text: this.redact(await this.query(agent, ctx, i, signal)) }; } catch (e) { return { text: this.redact((e as Error).message), isError: true }; }
      },
    }, {
      name: 'sql_changes',
      description: 'The SQL changes proposed here (this task or this chat) and what became of them: waiting, approved and run (with the rows), rejected, failed.',
      schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      run: async () => ({ text: this.redact(this.list(ctx).map((c) => `${c.id} ${c.state}: ${c.kind} on ${c.server} (${c.database}) — ${c.sql.slice(0, 300)}${c.result ? ` → ${c.result.text}` : ''}${c.decided ? ` [${c.decided.decision} by ${c.decided.by}${c.decided.comment ? `: ${c.decided.comment}` : ''}]` : ''}`).join('\n') || 'none') }),
    }];
  }

  /** The server, its target and the login, checked: granted, reachable through the egress allow-list. */
  private async target(name: string, agent: Agent['spec'] | undefined): Promise<{ spec: ToolServer['spec']; t: DbTarget; login?: DbLogin }> {
    const servers = this.servers();
    const spec = servers[name];
    if (!spec || !['postgres', 'mysql', 'sqlite'].includes(spec.type)) throw new Error(`"${name}" is not a database ToolServer here`);
    if (agent && !this.granted(agent, servers).includes(name)) throw new Error(`"${name}" is not granted to this agent`);
    const t = targetOf(spec);
    if (spec.type === 'sqlite') return { spec, t };
    if (!this.o.exec) throw new Error(NO_RUNNER);
    const host = t.host!;
    const allow = taskEgress(this.o.catalogue(), this.o.workspace, [name]).allow;
    if (!allow.some((p) => (p.startsWith('*.') ? host.toLowerCase().endsWith(p.slice(1)) : p === host.toLowerCase()))) throw new Error(`${host} is not in the egress allow-list (the ToolServer's egress, within the workspace's): core does not connect there`);
    const addrs = /^\[.*\]$/.test(host) ? [host.slice(1, -1)] : await (this.o.resolve ?? (async (h: string) => (await lookup(h, { all: true })).map((a) => a.address)))(host).catch(() => { throw new Error(`${host} does not resolve`); });
    if (!addrs.length || addrs.some((a) => alwaysBlocked(a))) throw new Error(`${host} points to a loopback, link-local or metadata address: refused`);
    if (!spec.credential || !this.o.login) throw new Error(`${name} has no db-login credential here`);
    return { spec, t: { ...t, hostaddr: addrs[0]! }, login: this.o.login(spec.credential, `ToolServer ${name}`) };
  }

  private execFor(t: DbTarget, task: string | undefined): DbExec {
    if (t.type !== 'sqlite') {
      if (!this.o.exec) throw new Error(NO_RUNNER);
      return this.o.exec;
    }
    const w = task ? this.o.worker?.(task) : undefined;
    if (!w) throw new Error('a sqlite file is in the task\'s checkout: it is read only while the task\'s worker runs (ask in a running task)');
    return w;
  }

  private async exec(t: DbTarget, task: string | undefined, run: ClientRun, o: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {}): Promise<ClientResult> {
    const dest = t.type !== 'sqlite' && t.host && t.hostaddr ? { host: t.host, ip: t.hostaddr, port: t.port ?? (t.type === 'postgres' ? 5432 : 3306) } : undefined;
    return this.execFor(t, task)(run, { timeoutMs: (o.timeoutMs ?? t.timeoutMs) + 15_000, maxBytes: o.maxBytes ?? 2 * 1024 * 1024, ...(o.signal ? { signal: o.signal } : {}), ...(dest ? { dest } : {}) });
  }

  /** One sql_query call. */
  async query(agent: Agent['spec'], ctx: DbContext, i: Record<string, string>, signal?: AbortSignal): Promise<string> {
    const name = (i.server ?? '').trim();
    const sql = i.sql ?? '';
    if (sql.length > 100_000) throw new Error('at most 100 000 characters of SQL');
    const { spec, t, login } = await this.target(name, agent);
    const production = spec.db?.production !== false;
    const c = classifySql(sql, t.type as 'postgres', { production });
    if (c.tier === 'never') {
      this.o.store.audit({ ...(ctx.task ? { task: ctx.task } : {}), actor: ctx.by || 'agent', kind: 'db.refused', data: { workspace: this.o.workspace, server: name, sql: this.redact(sql).slice(0, 4000), reason: c.reason, ...(ctx.chat ? { chat: ctx.chat } : {}) } });
      throw new Error(`refused (never): ${c.reason}`);
    }
    const file = t.type === 'sqlite' ? workPath(t.file!) : undefined;
    if (c.tier === 'R') return this.read(name, spec, t, login, c, ctx, i, file, signal);
    return this.propose(agent, name, spec, t, login, c.statements[0]!, ctx, i, file);
  }

  private async read(name: string, spec: ToolServer['spec'], t: DbTarget, login: DbLogin | undefined, c: SqlClass, ctx: DbContext, i: Record<string, string>, file: string | undefined, signal?: AbortSignal): Promise<string> {
    const cap = Math.min(Math.max(1, Number(i.maxRows) || spec.db?.maxRows || DEFAULT_MAX_ROWS), spec.db?.maxRows ?? 5000);
    const marker = `dop-${randomBytes(8).toString('hex')}`;
    const r = await this.exec(t, ctx.task, readCommand(t, login, c.statements.map((x) => x.text), marker, file), { maxBytes: 4 * 1024 * 1024, ...(signal ? { signal } : {}) });
    this.o.store.audit({ ...(ctx.task ? { task: ctx.task } : {}), actor: ctx.by || 'agent', kind: 'db.read', data: { workspace: this.o.workspace, server: name, sql: this.redact(c.statements.map((x) => x.text).join(';\n')).slice(0, 4000), why: i.why ?? '', ok: r.code === 0 || r.truncated, ...(ctx.chat ? { chat: ctx.chat } : {}) } });
    if (r.code !== 0 && !r.truncated) throw new Error(`the database refused it: ${clientError(r)}`);
    const tables = readTables(t.type, r.stdout, marker);
    const out: string[] = [];
    const masked = new Set<string>();
    tables.forEach((tb, k) => {
      const m = maskTable(tb, spec.db?.visible ?? []);
      m.masked.forEach((x) => masked.add(x));
      const last = k === tables.length - 1;
      out.push(`${tables.length > 1 ? `-- ${c.statements[k]?.kind ?? 'result'} ${k + 1}\n` : ''}${tableText(m.table, cap, last && r.truncated)}`);
    });
    if (masked.size) out.push(`masked (look like secrets or personal data): ${[...masked].join(', ')}; the ToolServer's db.visible lists columns to show`);
    if (r.truncated) out.push('the answer was larger than 4 MiB and was cut');
    return out.join('\n\n').slice(0, 60_000);
  }

  private decision(agent: Agent['spec'], name: string, spec: ToolServer['spec']): { approvers: string[]; fourEyes: boolean; env?: string } {
    const policy = this.policy();
    if (!policy) throw new Error('the workspace has no policy');
    const env = spec.db?.environment;
    const d = decide({ policy, agent, servers: this.servers(), call: { server: name, kind: 'mcp', tool: 'write' }, ...(env ? { env } : {}), denyKeys: [`workspace:${this.o.workspace}`], isDenied: (k) => this.o.store.isDenied(k) });
    if (d.verdict === 'deny') throw new Error(`refused: ${d.reason}${/not declared/.test(d.reason) ? ' (the ToolServer has no write tool: it only reads)' : ''}`);
    return { approvers: d.approvers ?? policy.approvers?.W1 ?? [], fourEyes: (d.fourEyes ?? false) || spec.db?.production !== false, ...(env ? { env } : {}) };
  }

  private async propose(agent: Agent['spec'], name: string, spec: ToolServer['spec'], t: DbTarget, login: DbLogin | undefined, st: SqlStatement, ctx: DbContext, i: Record<string, string>, file: string | undefined): Promise<string> {
    const rule = this.decision(agent, name, spec);
    const open = this.list(ctx).filter((x) => x.state === 'pending');
    if (open.length >= 5) throw new Error(`refused: ${open.length} SQL changes already wait for approval here (${open.map((x) => x.id).join(', ')}); wait for them`);
    const expect = i.expectRows !== undefined && i.expectRows !== '' ? Number(i.expectRows) : undefined;
    if (expect !== undefined && !(Number.isInteger(expect) && expect >= 0)) throw new Error('expectRows is a whole number');
    const estimate: DbChange['estimate'] = { ...(expect !== undefined ? { expectRows: expect } : {}) };
    const notes: string[] = [];
    if (login) {
      const ex = explainCommand(t, login, st.text);
      if (ex && (st.dml || /^(SELECT|WITH)/i.test(st.kind))) {
        const r = await this.exec(t, ctx.task, ex, { timeoutMs: 15_000 }).catch(() => undefined);
        const n = r ? planRows(t.type, r) : undefined;
        if (n !== undefined) estimate.planRows = n;
      }
    }
    // a dry run only where it is rolled back whole: rows changed in a transaction, never DDL (MySQL commits DDL)
    if (st.dml && st.transactional) {
      const r = await this.exec(t, ctx.task, writeCommand(t, login, st, null, file, true), { timeoutMs: Math.min(t.timeoutMs, 60_000) }).catch((e: Error) => ({ code: null, stdout: '', stderr: e.message, truncated: false, timedOut: false }));
      const n = rowsOf(t.type, r);
      if (n !== undefined) estimate.dryRunRows = n;
      else notes.push(`no dry run: ${clientError(r)}`);
    } else if (!st.transactional) notes.push('it runs outside a transaction: it cannot be rolled back, and nothing counts its rows');
    else if (!st.dml) notes.push('no dry run for a change of the schema or rights');
    if (st.dml && estimate.dryRunRows === undefined && expect === undefined) throw new Error(`the dry run did not work (${notes.join('; ')}): give expectRows, the most rows it may change`);
    if (expect !== undefined && estimate.dryRunRows !== undefined && expect !== estimate.dryRunRows) notes.push(`the dry run changed ${estimate.dryRunRows} rows, ${expect} were expected`);
    // the bound: what the dry run changed (or the agent's expectation without one); never above the expectation
    const bound = st.dml ? Math.min(...[estimate.dryRunRows, expect].filter((x): x is number => x !== undefined)) : null;
    if (notes.length) estimate.note = notes.join('; ');
    const id = `sql-${randomBytes(4).toString('hex')}`;
    const user = t.type === 'sqlite' ? '(the file)' : usersOf(login!).write.user;
    const ch: Omit<DbChange, 'state' | 'at'> = {
      id, server: name, type: t.type, database: t.type === 'sqlite' ? t.file! : t.database!, ...(t.host ? { host: t.host } : {}), user, sql: this.redact(st.text), kind: st.kind, why: (i.why ?? '').slice(0, 1000),
      production: spec.db?.production !== false, ...(rule.env ? { env: rule.env } : {}), approvers: rule.approvers, fourEyes: rule.fourEyes, by: ctx.by, ...(ctx.task ? { task: ctx.task } : {}), ...(ctx.chat ? { chat: ctx.chat } : {}),
      estimate, bound, transactional: st.transactional,
    };
    this.o.store.audit({ ...(ctx.task ? { task: ctx.task } : {}), actor: ctx.by || 'agent', kind: 'db.proposed', data: { workspace: this.o.workspace, ...ch, target: this.fingerprint(name, spec) } });
    const est = [estimate.dryRunRows !== undefined ? `the dry run changed ${estimate.dryRunRows} rows (rolled back)` : '', estimate.planRows !== undefined ? `the plan expects ${estimate.planRows}` : '', estimate.note ?? ''].filter(Boolean).join('; ');
    return `Proposed as SQL change ${id} (W1, ${st.kind} on ${name}, as ${user}). It is NOT run: it waits for a person to approve it${rule.approvers.length ? ` (${rule.approvers.join(', ')})` : ''}${rule.fourEyes ? `, a second person, not ${ctx.by}` : ''}. ${est}${bound !== null ? `. Core stops and rolls it back above ${bound} rows.` : '.'} Tell the person what it does and what you expect; sql_changes shows when it ran.`;
  }

  /** What the approval binds besides the SQL: the server's address, database, file and credential as they are now. */
  private fingerprint(name: string, spec: ToolServer['spec']): string {
    return JSON.stringify([name, spec.type, spec.db?.host ?? '', spec.db?.port ?? '', spec.db?.database ?? '', spec.db?.file ?? '', spec.credential ?? '', spec.db?.production ?? true]);
  }

  // ---------------------------------------------------------------- the state, from the audit

  private all(): (DbChange & { target: string })[] {
    const out = new Map<string, DbChange & { target: string }>();
    for (const r of this.o.store.auditOf(KINDS)) {
      const d = r.data as Record<string, any>;
      if (d.workspace !== this.o.workspace) continue;
      if (r.kind === 'db.proposed') { out.set(d.id, { ...(d as DbChange & { target: string }), at: r.at, state: 'pending' }); continue; }
      const c = out.get(d.id);
      if (!c) continue;
      if (r.kind === 'db.decided') { c.decided = { by: r.actor, at: r.at, decision: d.decision, ...(d.comment ? { comment: d.comment } : {}), ...(d.self ? { self: true } : {}) }; c.state = d.decision === 'approved' ? 'unknown' : 'rejected'; }
      else if (r.kind === 'db.run') c.state = this.running.has(c.id) ? 'running' : 'unknown';
      else if (r.kind === 'db.done') { c.result = { ok: !!d.ok, ...(d.rows !== undefined ? { rows: d.rows } : {}), text: d.text, at: r.at }; c.state = d.ok ? 'done' : 'failed'; }
    }
    // approved and not started yet (the moment between the decision and the run): running
    for (const c of out.values()) if (c.state === 'unknown' && this.running.has(c.id)) c.state = 'running';
    return [...out.values()];
  }

  /** The changes of a task (all of them, from its steps and its chats) or of one chat. */
  list(q: { task?: string; chat?: string }): DbChange[] {
    return this.all().filter((c) => (q.task && c.task === q.task) || (q.chat && c.chat === q.chat)).map(({ target: _t, ...c }) => c);
  }

  /** Every change that waits for a person (the Inbox). */
  pending(): DbChange[] { return this.all().filter((c) => c.state === 'pending').map(({ target: _t, ...c }) => c); }

  get(id: string): DbChange {
    const c = this.all().find((x) => x.id === id);
    if (!c) throw new DbError(404, `no SQL change ${id}`);
    const { target: _t, ...rest } = c;
    return rest;
  }

  /**
   * A person approves or rejects. `roles`: the approver groups of `by`; `solo`: the solo owner approves their own;
   * `anyone`: the two-person rule is off and `by` is a person signed in with a code (the API checks both), so any
   * person decides it, their own too (two-person.ts). An approval starts the run (core, once); `settled(id)` waits.
   */
  decide(id: string, by: string, decision: 'approved' | 'rejected', o: { roles?: string[]; solo?: SoloApproval; comment?: string; anyone?: boolean } = {}): DbChange {
    refuseSeat(by, `decide SQL change ${id}`, o.roles);
    const c = this.all().find((x) => x.id === id);
    if (!c) throw new DbError(404, `no SQL change ${id}`);
    if (c.state !== 'pending') throw new DbError(409, `${id} is ${c.state}, not waiting`);
    const as = o.roles ?? [by];
    const open = !!o.anyone && !o.solo;
    if (!open && c.approvers.length && !as.some((r) => c.approvers.includes(r))) throw new DbError(403, `${by} is not an approver of this change (${c.approvers.join(', ')})`);
    if (!open && o.solo) {
      if (decision !== 'approved') throw new DbError(400, 'solo owner mode only approves; reject the usual way');
      try { checkSolo(o.solo, by, c.by === by, id); } catch (e) { throw new DbError(403, (e as Error).message); }
    } else if (!open && decision === 'approved' && c.fourEyes && c.by === by) throw new DbError(403, `a second person approves ${c.production ? 'a change of a production database' : 'this change'}: not ${by}, who asked for it`);
    if (decision === 'rejected' && !o.comment?.trim()) throw new DbError(400, 'a rejection needs a comment');
    this.o.store.audit({ ...(c.task ? { task: c.task } : {}), actor: by, kind: 'db.decided', data: { workspace: this.o.workspace, id, decision, ...(o.comment ? { comment: o.comment.slice(0, 1000) } : {}), ...(o.solo ? { self: true, solo: true } : open ? openAudit(c.by === by) : {}) } });
    if (decision === 'approved') this.start(c);
    else this.tell(c, `The SQL change ${id} was rejected by ${by}${o.comment ? `: ${o.comment}` : ''}. Nothing ran.`, { db: id, state: 'rejected' });
    return this.get(id);
  }

  /** Waits until the run of an approved change ends (tests, the API). */
  settled(id: string): Promise<void> { return this.running.get(id) ?? Promise.resolve(); }

  /** Run an approved change: exactly once (a db.run row is written before anything else, in the same tick). */
  private start(c: DbChange & { target: string }): void {
    if (this.running.has(c.id) || this.o.store.auditOf(['db.run']).some((r) => (r.data as { id?: string }).id === c.id)) throw new DbError(409, `${c.id} already ran`);
    this.o.store.audit({ ...(c.task ? { task: c.task } : {}), actor: 'core', kind: 'db.run', data: { workspace: this.o.workspace, id: c.id } });
    const p = this.run(c).catch((e: Error) => ({ ok: false, text: this.redact(e.message) } as { ok: boolean; rows?: number; text: string })).then((r) => {
      this.o.store.audit({ ...(c.task ? { task: c.task } : {}), actor: 'core', kind: 'db.done', data: { workspace: this.o.workspace, id: c.id, ok: r.ok, ...(r.rows !== undefined ? { rows: r.rows } : {}), text: r.text } });
      this.tell(c, `The approved SQL change ${c.id} on ${c.server} ${r.ok ? 'ran' : 'failed'}: ${r.text}`, { db: c.id, state: r.ok ? 'done' : 'failed' });
    }).finally(() => { this.running.delete(c.id); });
    this.running.set(c.id, p);
  }

  private async run(c: DbChange & { target: string }): Promise<{ ok: boolean; rows?: number; text: string }> {
    const servers = this.servers();
    const spec = servers[c.server];
    if (!spec || this.fingerprint(c.server, spec) !== c.target) return { ok: false, text: `the ToolServer ${c.server} changed since the proposal (address, database, file or credential): nothing ran; propose it again` };
    const { t, login } = await this.target(c.server, undefined);
    if (login && usersOf(login).write.user !== c.user) return { ok: false, text: `the writing user is ${usersOf(login).write.user} now, ${c.user} was approved: nothing ran; propose it again` };
    // the approved text, classified again: the same tier and kind, or nothing runs
    const again = classifySql(c.sql, t.type as 'postgres', { production: c.production });
    const st = again.statements[0];
    if (again.tier !== 'W1' || !st || again.statements.length !== 1 || st.text !== c.sql) return { ok: false, text: `the approved SQL is not a single change any more (${again.reason}): nothing ran` };
    const file = t.type === 'sqlite' ? workPath(t.file!) : undefined;
    const r = await this.exec(t, c.task, writeCommand(t, login, st, c.bound, file));
    const rows = rowsOf(t.type, r);
    if (r.code === 0) return { ok: true, ...(rows !== undefined ? { rows } : {}), text: rows !== undefined && st.dml ? `${rows} ${rows === 1 ? 'row' : 'rows'} changed, committed` : 'done, committed' };
    if (c.bound !== null && rows !== undefined && rows > c.bound) return { ok: false, rows, text: `it changed ${rows} rows, more than the approved ${c.bound}: rolled back, nothing changed` };
    const over = /dop-bound: (\d+) rows/.exec(r.stderr);
    if (over) return { ok: false, rows: Number(over[1]), text: `it changed ${over[1]} rows, more than the approved ${c.bound}: rolled back, nothing changed` };
    if (/Duplicate entry|UNIQUE constraint failed|PRIMARY KEY/i.test(r.stderr) && c.bound !== null) return { ok: false, ...(rows !== undefined ? { rows } : {}), text: `it changed more rows than the approved ${c.bound}: rolled back, nothing changed` };
    return { ok: false, ...(rows !== undefined ? { rows } : {}), text: `the database refused it: ${clientError(r)}${c.transactional ? '; rolled back' : ''}` };
  }

  /** Say it in the chat it came from, so the person sees it and the agent reads it with the next question. */
  private tell(c: DbChange, text: string, data: Record<string, unknown>): void {
    if (!c.chat) return;
    try { this.o.store.addChatMessage({ workspace: this.o.workspace, chat: c.chat, by: c.by, role: 'agent', text: this.redact(text), data }); } catch (e) { this.o.log?.(`db: cannot write to chat ${c.chat}: ${(e as Error).message}`); }
  }
}
