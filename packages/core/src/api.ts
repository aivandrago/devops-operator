/**
 * Core's HTTP API (SPEC §11): what the dashboard reads and does, and live updates over SSE.
 *
 * - Bound to 127.0.0.1 by default. Every /api call needs a person's API token (Bearer) or a session cookie made from
 *   one (POST /api/session), so a browser's EventSource works without the token in a URL.
 * - The token's name is who acts: approvals, retries and replies are recorded with it, and Policy approvers match it.
 * - A write that moves a task answers at once (202) and the task runs on in the background, one run per task at a time.
 * - Cookie writes need the X-DOP header (a cross-site form cannot set it); the cookie is HttpOnly and SameSite=Strict.
 * - Nothing secret is served: the catalogue has keychain item names only, and audit rows are redacted when written.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import { jsonSchemas, type Catalogue } from '@devops-operator/resources';
import type { StateStore, TaskState } from '@devops-operator/state';
import type { CredentialProbe } from './broker.js';
import type { Operator, Outcome } from './operator.js';
import type { SlackReplier } from './slack-reply.js';
import type { Settings } from './settings.js';
import type { ApiUsers } from './totp.js';
import { dayView, fleetView, improveView } from './views.js';
import { findingTicketDraft, flowScan } from './flowscan.js';

// ---------------------------------------------------------------- tokens

interface TokenEntry { name: string; hash: string; roles?: string[]; created: number }

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

/** Personal API tokens, stored hashed in a 600 file next to the workspace state. */
export class ApiTokens {
  constructor(private readonly path: string, private readonly now: () => number = Date.now) {}

  private read(): TokenEntry[] {
    return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as TokenEntry[]) : [];
  }

  private write(list: TokenEntry[]): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** A new token for a person; shown once. Adding a name again replaces its token. */
  add(name: string, roles: string[] = []): string {
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(name)) throw new Error('a token name is a person or role name: letters, digits, . _ -');
    const token = `dop_${randomBytes(24).toString('base64url')}`;
    const list = this.read().filter((e) => e.name !== name);
    list.push({ name, hash: hashOf(token), ...(roles.length ? { roles } : {}), created: this.now() });
    this.write(list);
    return token;
  }

  remove(name: string): boolean {
    const list = this.read();
    const left = list.filter((e) => e.name !== name);
    if (left.length === list.length) return false;
    this.write(left);
    return true;
  }

  list(): { name: string; roles: string[]; created: number }[] {
    return this.read().map((e) => ({ name: e.name, roles: e.roles ?? [], created: e.created }));
  }

  verify(token: string): { name: string; roles: string[] } | undefined {
    const h = Buffer.from(hashOf(token), 'hex');
    const e = this.read().find((x) => { const b = Buffer.from(x.hash, 'hex'); return b.length === h.length && timingSafeEqual(b, h); });
    return e ? { name: e.name, roles: e.roles ?? [] } : undefined;
  }
}

// ---------------------------------------------------------------- server

export interface ApiOptions {
  store: StateStore;
  operator: Operator;
  catalogue: Catalogue;
  workspace: string;
  tokens: ApiTokens;
  /** People who sign in to the dashboard with a one-time code (TOTP); tokens keep working for the API and CLI. */
  users?: ApiUsers;
  /**
   * No sign-in: every request from this machine acts as this name (`serve --no-auth`). Only requests whose Host is
   * localhost answer, so a web page cannot reach it by DNS rebinding, and writes still need the X-DOP header.
   */
  noAuth?: { name: string; roles: string[] };
  /** Files a finding's ticket in the tracker after the human confirmed the draft; returns the ticket key. */
  fileTicket?: (draft: { summary: string; description: string }) => Promise<string>;
  replier?: SlackReplier;
  /** Settings → Operators (SPEC §5.11.2); its catalogue is the one in force. */
  settings?: Settings;
  health?: () => CredentialProbe[];
  /** Static files of the dashboard (path -> content), served at / . */
  ui?: (path: string) => { type: string; body: Buffer } | undefined;
  /** How often SSE looks for new audit rows. */
  pollMs?: number;
  now?: () => number;
  log?: (s: string) => void;
}

interface Who { name: string; roles: string[]; via: 'bearer' | 'cookie' }

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const ACTIVE: TaskState[] = ['New', 'Triaged', 'Clarifying', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying'];
const SESSION_MS = 12 * 3_600_000;

/** The Host header names this machine: localhost, 127.0.0.1 or [::1], with any port. */
export function localHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
  return ['localhost', '127.0.0.1', '[::1]'].includes(name.toLowerCase());
}


export class ApiServer {
  private server?: http.Server;
  private readonly sessions = new Map<string, { who: Omit<Who, 'via'>; until: number }>();
  private readonly misses = new Map<string, number[]>();
  private readonly runs = new Map<string, Promise<unknown>>();
  private readonly streams = new Set<http.ServerResponse>();
  private readonly now: () => number;

  constructor(private readonly o: ApiOptions) {
    this.now = o.now ?? Date.now;
  }

  /** The catalogue in force (Settings may have changed it since start). */
  private get catalogue(): Catalogue { return this.o.settings?.catalogue ?? this.o.catalogue; }
  private settings(): Settings {
    if (!this.o.settings) throw new HttpError(409, 'settings are not available on this server');
    return this.o.settings;
  }

  /** Run a task in the background, after any run of it that is still going. */
  kick(key: string): Promise<unknown> {
    const prev = this.runs.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.o.operator.run(key)).catch((e) => { this.o.log?.(`run ${key}: ${(e as Error).message}`); });
    this.runs.set(key, next);
    void next.finally(() => { if (this.runs.get(key) === next) this.runs.delete(key); });
    return next;
  }

  /** Wait until no background run is going (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.runs.size) await Promise.all([...this.runs.values()]);
  }

  private who(req: http.IncomingMessage): Who | undefined {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      const w = this.o.tokens.verify(auth.slice(7).trim());
      return w ? { ...w, via: 'bearer' } : undefined;
    }
    if (this.o.noAuth) {
      if (!localHost(req.headers.host)) throw new HttpError(403, 'without sign-in the API answers only to http://localhost or http://127.0.0.1');
      return { name: this.o.noAuth.name, roles: this.o.noAuth.roles, via: 'cookie' };
    }
    const sid = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
    const s = sid ? this.sessions.get(sid) : undefined;
    if (!s || s.until < this.now()) { if (sid) this.sessions.delete(sid); return undefined; }
    return { ...s.who, via: 'cookie' };
  }

  private async body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > 64 * 1024) throw new HttpError(413, 'body too large');
      parts.push(c as Buffer);
    }
    if (!n) return {};
    try {
      const v = JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
      return v as Record<string, unknown>;
    } catch { throw new HttpError(400, 'the body must be a JSON object'); }
  }

  private task(key: string) {
    const t = this.o.store.getTask(key);
    if (!t || t.workspace !== this.o.workspace) throw new HttpError(404, `task ${key} not found`);
    return t;
  }

  /** One task with everything the task view shows. */
  taskView(key: string) {
    const { store } = this.o;
    const task = this.task(key);
    const plan = store.getPlan(key);
    const steps = store.getSteps(key, plan?.version);
    return {
      task, plan: plan ?? null, steps,
      approvals: plan ? plan.steps.map((s) => store.getApproval(key, s.id, plan.version)).filter(Boolean) : [],
      watches: store.listWatches({ task: key }),
      spent: store.spent(key).task,
      errors: this.o.operator.errors(key),
      audit: store.auditRows(1, 1_000_000).filter((r) => r.task === key).slice(-50),
    };
  }

  /** What needs a person: steps to approve, blocked tasks with their cause, Slack asks, answers sent automatically. */
  inbox() {
    const { store } = this.o;
    const tasks = store.listTasks({ workspace: this.o.workspace });
    const approvals = tasks.filter((t) => t.state === 'AwaitingApproval').map((t) => {
      const plan = store.getPlan(t.key);
      const step = plan ? store.getSteps(t.key, plan.version).find((s) => s.state === 'awaiting-approval') : undefined;
      const ps = plan?.steps.find((s) => s.id === step?.step);
      return { task: t.key, title: t.title, step: step?.step, tier: ps?.tier, does: ps?.do, env: t.env, requester: t.requester };
    });
    const audit = store.auditRows(1, 1_000_000);
    const blocked = tasks.filter((t) => t.state === 'Blocked').map((t) => {
      const mine = audit.filter((r) => r.task === t.key);
      const moved = [...mine].reverse().find((r) => r.kind === 'task.state');
      const why = String((moved?.data as { reason?: string } | undefined)?.reason ?? 'blocked');
      // a task that waits for a source is not an error: it continues when the source is on again
      const off = /^source (\S+) is off/.exec(why);
      if (off) return { task: t.key, title: t.title, reason: why, source: off[1], retry: false };
      const last = [...mine].reverse().find((r) => r.kind === 'step.diagnosis');
      // the diagnosis of this block: written right before the move to Blocked, after the move before it
      const before = [...mine].reverse().find((r) => r.kind === 'task.state' && r.seq < (moved?.seq ?? 0));
      const d = last && last.seq > (before?.seq ?? 0) ? last.data as { step: string; cause: string; system: string; fix: string } : undefined;
      return { task: t.key, title: t.title, ...(d ? { step: d.step, cause: d.cause, system: d.system, fix: d.fix, retry: true } : { reason: why, retry: false }) };
    });
    const weekAgo = this.now() - 7 * 86_400_000;
    // asks belong to the Slack intake: while every Slack intake is off they leave the inbox
    const cat = this.catalogue;
    const slack = cat.operatorsOf(this.o.workspace).filter((e) => e.kind === 'Intake' && (e.resource?.spec as { type?: string }).type === 'slack');
    const slackOff = slack.length > 0 && slack.every((e) => cat.isOff(e));
    const asks = slackOff ? [] : store.listAsks({ workspace: this.o.workspace, status: 'open' });
    const answered = store.listAsks({ workspace: this.o.workspace, status: 'replied' }).filter((a) => a.reply?.auto && a.updated >= weekAgo);
    return { approvals, blocked, asks, answeredAutomatically: answered, config: this.o.settings?.proposals() ?? [], killed: store.isDenied([`workspace:${this.o.workspace}`]) ?? null };
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<unknown> {
    const { store, operator: op } = this.o;
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (p === '/api/session' && method === 'GET') return { code: (this.o.users?.list().length ?? 0) > 0, signIn: !this.o.noAuth };
    if (p === '/api/session' && method === 'POST') {
      const b = await this.body(req);
      // one address may miss twenty times in ten minutes, whatever names it tries
      const from = req.socket.remoteAddress ?? '?';
      const misses = (this.misses.get(from) ?? []).filter((t) => t > this.now() - 10 * 60_000);
      if (misses.length >= 20) throw new HttpError(429, 'too many tries; wait ten minutes');
      const miss = (status: number, msg: string, kind: string) => {
        this.misses.set(from, [...misses, this.now()]);
        this.o.store.audit({ actor: 'api', kind: 'api.signin.refused', data: { why: kind, ...(typeof b.name === 'string' ? { name: b.name.slice(0, 64) } : {}) } });
        return new HttpError(status, msg);
      };
      let w: { name: string; roles: string[] } | undefined;
      if (typeof b.code === 'string' || typeof b.name === 'string') {
        if (!this.o.users) throw miss(401, 'sign-in with a code is not set up; use a token', 'no-users');
        const r = this.o.users.verify(String(b.name ?? ''), String(b.code ?? ''));
        if (!r.ok) {
          if (r.why === 'locked') throw miss(429, 'too many wrong codes for this name; wait ten minutes', r.why);
          if (r.why === 'reused') throw miss(401, 'this code was used already; wait for the next one', r.why);
          throw miss(401, 'wrong name or code', r.why);
        }
        w = { name: r.name, roles: r.roles };
        this.o.store.audit({ actor: r.name, kind: 'api.signin', data: { via: 'code' } });
      } else {
        w = typeof b.token === 'string' ? this.o.tokens.verify(b.token) : undefined;
        if (!w) throw miss(401, 'unknown token', 'token');
      }
      const sid = randomBytes(24).toString('base64url');
      this.sessions.set(sid, { who: w, until: this.now() + SESSION_MS });
      res.setHeader('Set-Cookie', `dop_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
      return { name: w.name };
    }
    const who = this.who(req);
    if (!who) throw new HttpError(401, 'an API token is needed (devops-operator api token add <name>)');
    if (method !== 'GET' && who.via === 'cookie' && req.headers['x-dop'] !== '1') throw new HttpError(403, 'missing X-DOP header');
    const roles = [who.name, ...who.roles];

    if (method === 'GET') {
      if (p === '/api/me') return { name: who.name, roles: who.roles, workspace: this.o.workspace };
      if (p === '/api/day') {
        const ranges: Record<string, number> = { '8h': 8 * 3_600_000, '1h': 3_600_000, '15m': 15 * 60_000 };
        const range = url.searchParams.get('range') ?? '8h';
        if (!ranges[range]) throw new HttpError(400, 'range is 8h, 1h or 15m');
        return { range, ...dayView(store, { workspace: this.o.workspace, cat: this.catalogue, rangeMs: ranges[range]!, me: who.name, now: this.now() }) };
      }
      if (p === '/api/fleet') {
        const operators = this.o.settings ? this.o.settings.list().map((x) => ({ kind: x.kind, name: x.name, type: x.type, enabled: x.enabled, shared: x.shared, waiting: x.waiting })) : [];
        return fleetView(store, { workspace: this.o.workspace, cat: this.catalogue, operators });
      }
      if (p === '/api/improve') {
        const days = Number(url.searchParams.get('days') ?? '30');
        if (days !== 30 && days !== 90) throw new HttpError(400, 'days is 30 or 90');
        return improveView(store, { workspace: this.o.workspace, cat: this.catalogue, days, now: this.now() });
      }
      if (p === '/api/findings') {
        const status = url.searchParams.get('status') ?? 'open';
        if (!['open', 'dismissed', 'ticketed'].includes(status)) throw new HttpError(400, 'status is open, dismissed or ticketed');
        return { findings: store.listFindings({ workspace: this.o.workspace, status: status as 'open' }), tracker: !!this.o.fileTicket };
      }
      const fd = /^\/api\/findings\/(\d+)\/draft$/.exec(p);
      if (fd) {
        const f = store.getFinding(Number(fd[1]));
        if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, 'no such finding');
        return findingTicketDraft(f);
      }
      if (p === '/api/tasks') {
        const state = url.searchParams.get('state');
        return store.listTasks({ workspace: this.o.workspace, ...(state ? { states: [state as TaskState] } : {}) }).map((t) => ({ ...t, spent: store.spent(t.key).task }));
      }
      const tm = /^\/api\/tasks\/([A-Za-z0-9_.-]+)$/.exec(p);
      if (tm) return this.taskView(tm[1]!);
      if (p === '/api/inbox') return this.inbox();
      if (p === '/api/settings/operators') return { operators: this.settings().list(), me: who.name };
      if (p === '/api/config/resources') return this.settings().resources();
      if (p === '/api/config/proposals') return this.settings().proposals();
      if (p === '/api/config/deleted') return this.settings().deleted();
      if (p === '/api/config/drift') return { storeMode: this.settings().storeMode, ...this.settings().drift() };
      const hm = /^\/api\/config\/history\/([A-Za-z]+)\/([a-z0-9-]+)$/.exec(p);
      if (hm) return this.settings().history(hm[1]!, hm[2]!, url.searchParams.get('workspace') || undefined);
      const sc = /^\/api\/config\/schema\/([A-Za-z]+)$/.exec(p);
      if (sc) {
        const schema = jsonSchemas()[sc[1]!];
        if (!schema) throw new HttpError(404, `unknown kind ${sc[1]}`);
        return schema;
      }
      const rm = /^\/api\/config\/resources\/([A-Za-z]+)\/([a-z0-9-]+)$/.exec(p);
      if (rm) {
        try { return this.settings().resource(rm[1]!, rm[2]!, url.searchParams.get('workspace') || undefined); } catch (e) { throw new HttpError(404, (e as Error).message); }
      }
      if (p === '/api/catalogue') return this.catalogue.entries.map((e) => ({ kind: e.kind, name: e.name, workspace: e.workspace ?? null, file: e.file, spec: e.resource?.spec ?? null, errors: e.errors ?? [] }));
      if (p === '/api/credentials') return this.o.health?.() ?? [];
      if (p === '/api/audit') {
        const after = Number(url.searchParams.get('after') ?? 0);
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 200), 1000);
        return store.auditRows(after + 1, limit);
      }
      if (p === '/api/events') { this.sse(req, res); return undefined; }
      throw new HttpError(404, 'not found');
    }

    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    const b = await this.body(req);
    const str = (k: string) => (typeof b[k] === 'string' && (b[k] as string).trim() ? (b[k] as string).trim() : undefined);

    const act = /^\/api\/tasks\/([A-Za-z0-9_.-]+)\/(approve|reject|retry|stop)$/.exec(p);
    if (act) {
      const key = act[1]!;
      const t = this.task(key);
      const what = act[2]!;
      if (what === 'stop') {
        const out = await op.stop(key, who.name, str('reason') ?? 'stopped from the dashboard');
        return { task: key, state: (out as Outcome).state };
      }
      if (what === 'retry') {
        if (t.state !== 'Blocked') throw new HttpError(409, `${key} is ${t.state}: only a blocked task has a step to retry`);
        // the checks run now, the step in the background
        const started = op.retry(key, who.name, str('step'), roles);
        await Promise.race([started, new Promise((r) => setTimeout(r, 50))]).catch((e) => { throw new HttpError(409, (e as Error).message); });
        this.runs.set(key, started.catch(() => undefined));
        void started.catch(() => undefined).finally(() => this.runs.delete(key));
        res.statusCode = 202;
        return { task: key, accepted: 'retry' };
      }
      const plan = store.getPlan(key);
      const step = str('step') ?? (plan ? store.getSteps(key, plan.version).find((s) => s.state === 'awaiting-approval')?.step : undefined);
      if (!step) throw new HttpError(409, `${key} has no step waiting for approval`);
      if (what === 'reject' && !str('comment')) throw new HttpError(400, 'a rejection needs a comment');
      try {
        op.approve(key, step, who.name, what === 'approve' ? 'approved' : 'rejected', str('comment') ?? 'from the dashboard', roles);
      } catch (e) { throw new HttpError(403, (e as Error).message); }
      void this.kick(key);
      res.statusCode = 202;
      return { task: key, step, decision: what === 'approve' ? 'approved' : 'rejected' };
    }

    if (p === '/api/findings/scan') {
      const r = flowScan(store, { workspace: this.o.workspace, now: this.now() });
      store.audit({ actor: who.name, kind: 'flow.scan', data: { findings: r.findings.length, new: r.findings.filter((x) => x.change === 'new').length } });
      return r;
    }
    const fa = /^\/api\/findings\/(\d+)\/(dismiss|ticket)$/.exec(p);
    if (fa) {
      const f = store.getFinding(Number(fa[1]));
      if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, 'no such finding');
      if (f.status !== 'open') throw new HttpError(409, `the finding is ${f.status}`);
      if (fa[2] === 'dismiss') {
        store.audit({ actor: who.name, kind: 'finding.dismissed', data: { id: f.id, key: f.key, figure: f.figure } });
        return store.dismissFinding(f.id, who.name);
      }
      // Create ticket (W0): the human confirmed the draft. Filed by the tracker when one is wired, else the key they filed.
      let ticket = str('ticket');
      if (!ticket) {
        if (b.confirm !== true) throw new HttpError(400, 'confirm: true files the draft (GET /api/findings/<id>/draft), or ticket: <key> records one you filed');
        if (!this.o.fileTicket) throw new HttpError(409, 'no tracker is connected: file the draft yourself and send ticket: <key>');
        try { ticket = await this.o.fileTicket(findingTicketDraft(f)); } catch (e) { throw new HttpError(502, `the tracker refused: ${(e as Error).message}`); }
      } else if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$|^https:\/\//.test(ticket)) throw new HttpError(400, 'ticket is a key like PLAT-12 or an https link');
      store.audit({ actor: who.name, kind: 'finding.ticket', data: { id: f.id, key: f.key, ticket } });
      return store.ticketFinding(f.id, ticket);
    }

    const sw = /^\/api\/settings\/operators\/(Source|Intake)\/([a-z0-9-]+)$/.exec(p);
    if (sw) {
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'on: true or false');
      try { return this.settings().set(sw[1] as 'Source' | 'Intake', sw[2]!, b.on, who.name, str('why')); } catch (e) { throw new HttpError(409, (e as Error).message); }
    }
    if (p === '/api/config/delete') {
      if (!str('kind') || !str('name')) throw new HttpError(400, 'kind and name');
      try { return this.settings().remove(str('kind')!, str('name')!, str('workspace'), who.name, str('why')); } catch (e) { throw new HttpError(422, (e as Error).message); }
    }
    if (p === '/api/config/check' || p === '/api/config/save' || p === '/api/config/revert') {
      const input = typeof b.yaml === 'string' ? { yaml: b.yaml } : b.doc && typeof b.doc === 'object' ? { doc: b.doc as Record<string, unknown> } : undefined;
      try {
        if (p === '/api/config/check') {
          if (!input) throw new HttpError(400, 'yaml or doc');
          return this.settings().check(input);
        }
        if (p === '/api/config/save') {
          if (!input) throw new HttpError(400, 'yaml or doc');
          const r = this.settings().save(input, who.name, str('why'));
          if (r.status === 'proposed') res.statusCode = 202;
          return r;
        }
        const version = Number(b.version);
        if (!str('kind') || !str('name') || !Number.isInteger(version)) throw new HttpError(400, 'kind, name and version');
        return this.settings().revert(str('kind')!, str('name')!, str('workspace'), version, who.name, str('why'));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(422, (e as Error).message);
      }
    }

    const pr = /^\/api\/settings\/proposals\/(\d+)\/(approve|reject)$/.exec(p);
    if (pr) {
      try {
        if (pr[2] === 'approve') return this.settings().approve(Number(pr[1]), who.name, roles, str('comment'));
        if (!str('comment')) throw new HttpError(400, 'a rejection needs a comment');
        this.settings().reject(Number(pr[1]), who.name, str('comment'));
        return { id: Number(pr[1]), status: 'rejected' };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError((e as { code?: string }).code === 'forbidden' || /may not/.test((e as Error).message) ? 403 : 409, (e as Error).message);
      }
    }

    const ask = /^\/api\/asks\/(\d+)\/(send|regenerate|not-ours|review)$/.exec(p);
    if (ask) {
      const id = Number(ask[1]);
      const a = store.getAsk(id);
      if (!a || a.workspace !== this.o.workspace) throw new HttpError(404, `ask ${id} not found`);
      if (ask[2] === 'not-ours') {
        if (!store.closeAsk(id, 'not-ours')) throw new HttpError(409, `ask ${id} is ${a.status}`);
        store.audit({ actor: who.name, kind: 'ask.not-ours', data: { ask: id } });
        return store.getAsk(id);
      }
      if (!this.o.replier) throw new HttpError(409, 'Slack is not connected');
      try {
        if (ask[2] === 'send') return await this.o.replier.send(id, who.name, str('text'));
        if (ask[2] === 'regenerate') return await this.o.replier.draft(a, true);
        const verdict = str('verdict');
        if (verdict !== 'good' && verdict !== 'corrected' && verdict !== 'deleted') throw new HttpError(400, 'verdict: good, corrected or deleted');
        return await this.o.replier.review(id, who.name, verdict, str('text'));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, (e as Error).message);
      }
    }

    if (p === '/api/kill') {
      const key = `workspace:${this.o.workspace}`;
      if (b.on === true) {
        const reason = str('reason');
        if (!reason) throw new HttpError(400, 'the kill switch needs a reason');
        store.addDeny(key, `${reason} (${who.name})`);
        store.audit({ actor: who.name, kind: 'kill.on', data: { workspace: this.o.workspace, reason } });
        // running steps stop now; new commands and mints are refused by the deny list
        for (const t of store.listTasks({ workspace: this.o.workspace, states: ['Executing', 'Verifying'] })) await op.stop(t.key, who.name, `kill switch: ${reason}`);
      } else if (b.on === false) {
        store.removeDeny(key);
        store.audit({ actor: who.name, kind: 'kill.off', data: { workspace: this.o.workspace } });
      } else throw new HttpError(400, 'on: true or false');
      return { killed: store.isDenied([key]) ?? null };
    }
    throw new HttpError(404, 'not found');
  }

  /** Audit rows as they are written. The event id is the row's seq; a reconnect resumes after Last-Event-ID. */
  private sse(req: http.IncomingMessage, res: http.ServerResponse): void {
    let cursor = Number(req.headers['last-event-id'] ?? new URL(req.url ?? '/', 'http://x').searchParams.get('after') ?? NaN);
    if (!Number.isFinite(cursor)) cursor = this.o.store.auditRows(1, 1_000_000).at(-1)?.seq ?? 0;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`retry: 2000\n: devops-operator ${this.o.workspace}\n\n`);
    this.streams.add(res);
    const tick = () => {
      const rows = this.o.store.auditRows(cursor + 1, 200);
      for (const r of rows) {
        cursor = r.seq;
        if (r.task) { const t = this.o.store.getTask(r.task); if (t && t.workspace !== this.o.workspace) continue; }
        res.write(`id: ${r.seq}\nevent: audit\ndata: ${JSON.stringify(r)}\n\n`);
      }
    };
    const t = setInterval(tick, this.o.pollMs ?? 500);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    tick();
    const end = () => { clearInterval(t); clearInterval(ping); this.streams.delete(res); };
    req.on('close', end);
    res.on('error', end);
  }

  async listen(port: number, host = '127.0.0.1'): Promise<net.AddressInfo> {
    const server = http.createServer((req, res) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/api/')) {
        if (url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('User-agent: *\nDisallow: /\n'); return; }
        const f = this.o.ui?.(url.pathname === '/' ? '/index.html' : url.pathname);
        if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found\n'); return; }
        res.writeHead(200, {
          'Content-Type': f.type, 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
        });
        res.end(f.body);
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      this.route(req, res, url).then((v) => {
        if (url.pathname === '/api/events' && req.method === 'GET' && res.headersSent) return;
        const body = JSON.stringify(v ?? null);
        res.writeHead(res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, { 'Content-Type': 'application/json' });
        res.end(body);
      }, (e: unknown) => {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) this.o.log?.(`api ${req.method} ${url.pathname}: ${(e as Error).message}`);
        if (res.headersSent) { res.end(); return; }
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: status === 500 ? 'internal error' : (e as Error).message }));
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
    return server.address() as net.AddressInfo;
  }

  async close(): Promise<void> {
    for (const r of this.streams) r.end();
    this.streams.clear();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    await this.idle();
  }
}
