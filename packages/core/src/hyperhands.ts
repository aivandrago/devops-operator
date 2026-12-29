/**
 * The Hyperhands service link (SPEC §5.14), dop's side of the Hyperhands link protocol 1.0 (`/api/link/v1`).
 *
 * - Off until a person of the profile links it with a one-time code and agrees to what the service will see. Outbound
 *   only: dop calls the service (redeem, report, long poll, ack, unlink); nothing listens for it.
 * - Keys: dop makes an Ed25519 link key at link time; its private part is kept in the encrypted credential store and
 *   never leaves the install. Every call after the redeem is signed with it. The service's key is pinned at link time
 *   (and only a pinned key may add another): every seat and every command must carry its signature.
 * - What goes out: titles, states, tiers, counts and short reasons, redacted (redact.ts), only within the scopes the
 *   client chose (`health` always). Never a secret, a credential value, a token, a command's output, a log or a file.
 * - What comes in: messages, proposed tasks (into the intake, actor `hyperhands:service`), proposed plans (a comment on
 *   the task) and report requests, each only while the seat is valid and the kind is in the seat's `may` and in what
 *   the client accepts. Nothing approves, nothing runs: triage, tiers and approvals by the profile's people decide.
 * - The client disconnects at any time: the key is forgotten whatever the service answers. Everything is audited.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { profileFile } from '@devops-operator/state';
import { dirname } from 'node:path';
import type { ConnectionStore, StateStore, Task, TaskState } from '@devops-operator/state';
import { findingSeverity } from './autofile.js';
import type { McpActor, McpBackend } from './mcp-server.js';
import { makeRedactor } from './redact.js';
import { sameWorkspace } from './profile-rename.js';

export const LINK_PROTOCOL = 1;
export const LINK_SCOPES = ['health', 'tasks', 'findings', 'approvals', 'messages'] as const;
export type LinkScope = (typeof LINK_SCOPES)[number];
export const LINK_ACCEPTS = ['message', 'propose_task', 'propose_plan', 'request_report'] as const;
export type LinkAccept = (typeof LINK_ACCEPTS)[number];
export const LINK_ROW = 'hyperhands';
export const DEFAULT_HYPERHANDS_URL = 'https://hyperhands.dev';
/** The actor of everything the service puts into this profile. */
export const HYPERHANDS_ACTOR: McpActor = { name: 'hyperhands:service', scopes: ['tasks:message', 'tasks:open'] };

const CODE = /^HHL-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const EVENT_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const WEEK = 7 * 86_400_000;

export class LinkError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

export type LinkFetch = (url: string, init: RequestInit) => Promise<Response>;

interface Envelope { payload: string; sig: string; kid: string }
interface PinnedKey { kid: string; publicKey: string }
interface Seat { typ: string; v: number; linkId: string; company?: { id: string; name: string }; instance: string; linkKey: string; solutions?: string[]; may: string[]; iat: number; exp: number }
interface Command { typ: string; v: number; id: string; seq: number; linkId: string; kind: string; at: string; by?: { name?: string }; body?: Record<string, unknown> }

/** What is kept beside the encrypted row: not secret (the seat is a signed public certificate). */
interface LinkState {
  instance: string;
  cursor: number;
  seat?: Envelope;
  seen: string[];
  /** Command id → the task it made. */
  made: Record<string, string>;
  sent: { tasks: Record<string, number>; findings: Record<string, number>; approvals: Record<string, { key: string; step: string; v: number; tier?: string; env?: string; title: string; at: number }> };
  state?: 'active' | 'paused' | 'revoked';
  lastOk?: number;
  lastError?: { at: number; text: string };
  ended?: { at: number; by: string; reason: string };
}

export interface HyperhandsOptions {
  store: StateStore;
  workspace: string;
  /** The profile's encrypted credential store: the link key and the pinned keys live in one row. */
  connections: ConnectionStore;
  /** A JSON file in the profile's data folder (cursor, seat, what was sent). */
  statePath: string;
  /** The MCP backend of the profile: health, comments and new tasks go through it, as for any caller. */
  backend: () => McpBackend;
  version: string;
  /** DOP_HYPERHANDS_URL, else https://hyperhands.dev. */
  defaultUrl?: string;
  /** DOP_HYPERHANDS=off: the link cannot be made, and an existing one does not run. */
  disabled?: boolean;
  fetch?: LinkFetch;
  now?: () => number;
  log?: (s: string) => void;
  /** Wait between tries after an error, ms (tests make it short). */
  backoffMs?: number;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
export const kidOf = (raw: Buffer) => createHash('sha256').update(raw).digest('hex').slice(0, 16);
const sha256hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const iso = (ms: number) => new Date(ms).toISOString();
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function publicKeyOf(raw: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw }, format: 'jwk' });
}

/** The string a request signature covers (link protocol §4). */
export function signedString(method: string, path: string, linkId: string, time: number, nonce: string, body: string): string {
  return ['hh-link-v1', method.toUpperCase(), path, linkId, String(time), nonce, sha256hex(body)].join('\n');
}

/** The id of a task in the events: dop's keys may hold / and #, the protocol's ids may not. */
export const taskEventId = (key: string) => `t_${sha256hex(key).slice(0, 20)}`;
const approvalEventId = (key: string, step: string, v: number) => `a_${sha256hex(`${key}\0${step}\0${v}`).slice(0, 20)}`;
const STATES: Record<TaskState, string> = { New: 'new', Triaged: 'triaged', Clarifying: 'clarifying', Planned: 'planned', AwaitingApproval: 'awaiting_approval', Executing: 'executing', Verifying: 'verifying', Done: 'done', Blocked: 'blocked', Failed: 'failed',
  // the protocol's states stay as they are: a task that needs a playbook waits like a blocked one, a paused question like a clarifying one
  NeedsPlaybook: 'blocked', Waiting: 'clarifying' };
const FINDING_STATES: Record<string, string> = { open: 'open', ticketed: 'ticket', dismissed: 'dismissed', resolved: 'resolved' };

export interface LinkView {
  enabled: boolean;
  defaultUrl: string;
  scopes: readonly string[];
  accepts: readonly string[];
  never: string[];
  linked: null | {
    url: string; linkId: string; company: { id: string; name: string }; solutions: { id: string; title: string }[];
    scopes: LinkScope[]; accepts: LinkAccept[]; linkedBy: string; linkedAt: number; keys: string[]; publicKey: string;
    seat: { expires: number; may: string[]; valid: boolean } | null; state: string; lastOk: number | null; lastError: { at: number; text: string } | null;
  };
  ended: { at: number; by: string; reason: string } | null;
  conversation: { at: number; from: string; text: string; out: boolean }[];
  history: { at: number; actor: string; kind: string; what: string }[];
}

export const NEVER_SHARED = [
  'secrets, credential values, tokens and keys',
  'what commands printed, logs and file contents',
  'the knowledge, the chats of your people, the audit itself',
];

export class HyperhandsLink {
  private readonly redact = makeRedactor();
  private readonly now: () => number;
  private readonly fetch: LinkFetch;
  private run?: AbortController;
  private outer?: AbortSignal;
  private snapshot = new Set<string>();
  private loops?: Promise<unknown>;

  constructor(private readonly o: HyperhandsOptions) {
    this.now = o.now ?? Date.now;
    this.fetch = o.fetch ?? ((url, init) => fetch(url, init));
  }

  // ---------------------------------------------------------------- state
  private readState(): LinkState {
    let s: Partial<LinkState> = {};
    const text = profileFile(this.o.statePath).read();
    if (text !== undefined) { try { s = JSON.parse(text) as Partial<LinkState>; } catch { /* a broken file starts again */ } }
    return { instance: s.instance ?? randomUUID(), cursor: s.cursor ?? 0, seen: s.seen ?? [], made: s.made ?? {}, sent: s.sent ?? { tasks: {}, findings: {}, approvals: {} }, ...(s.seat ? { seat: s.seat } : {}), ...(s.state ? { state: s.state } : {}), ...(s.lastOk ? { lastOk: s.lastOk } : {}), ...(s.lastError ? { lastError: s.lastError } : {}), ...(s.ended ? { ended: s.ended } : {}) };
  }

  private writeState(s: LinkState): void {
    mkdirSync(dirname(this.o.statePath), { recursive: true, mode: 0o700 });
    profileFile(this.o.statePath).write(JSON.stringify(s));
  }

  private edit(f: (s: LinkState) => void): LinkState { const s = this.readState(); f(s); this.writeState(s); return s; }

  private row() {
    const c = this.o.connections.get(LINK_ROW);
    return c && c.provider === 'hyperhands' ? c : undefined;
  }

  private pinned(): PinnedKey[] {
    try { return JSON.parse(this.row()?.public.keys ?? '[]') as PinnedKey[]; } catch { return []; }
  }

  private list<T extends string>(v: string | undefined, all: readonly T[]): T[] { return (v ?? '').split(',').filter((x): x is T => (all as readonly string[]).includes(x)); }

  scopes(): LinkScope[] { return this.list(this.row()?.public.scopes, LINK_SCOPES); }
  accepts(): LinkAccept[] { return this.list(this.row()?.public.accepts, LINK_ACCEPTS); }
  linked(): boolean { return !!this.row(); }

  private audit(actor: string, kind: string, data: Record<string, unknown>, task?: string): void {
    this.o.store.audit({ actor, kind, data: { workspace: this.o.workspace, ...data }, ...(task ? { task } : {}) });
  }

  // ---------------------------------------------------------------- for the dashboard
  view(): LinkView {
    const c = this.row();
    const s = this.readState();
    const seat = s.seat ? this.seatOf(s.seat, s) : undefined;
    const rows = this.o.store.auditOf(['hyperhands.linked', 'hyperhands.scopes', 'hyperhands.unlinked', 'hyperhands.revoked', 'hyperhands.command', 'hyperhands.message.in', 'hyperhands.message.out', 'hyperhands.key'])
      .filter((r) => sameWorkspace(this.o.workspace, ((r.data as { workspace?: string })).workspace));
    let solutions: { id: string; title: string }[] = [];
    try { solutions = JSON.parse(c?.public.solutions ?? '[]') as typeof solutions; } catch { /* none */ }
    return {
      enabled: !this.o.disabled, defaultUrl: this.o.defaultUrl ?? DEFAULT_HYPERHANDS_URL, scopes: LINK_SCOPES, accepts: LINK_ACCEPTS, never: NEVER_SHARED,
      linked: c ? {
        url: c.public.url ?? '', linkId: c.public.linkId ?? '', company: { id: c.public.companyId ?? '', name: c.public.companyName ?? '' }, solutions,
        scopes: this.scopes(), accepts: this.accepts(), linkedBy: c.createdBy, linkedAt: c.createdAt, keys: this.pinned().map((k) => k.kid), publicKey: c.public.publicKey ?? '',
        seat: seat ? { expires: seat.exp * 1000, may: seat.may, valid: seat.exp * 1000 > this.now() } : null,
        state: this.o.disabled ? 'disabled' : s.state ?? 'active', lastOk: s.lastOk ?? null, lastError: s.lastError ?? null,
      } : null,
      ended: c ? null : s.ended ?? null,
      conversation: rows.filter((r) => r.kind === 'hyperhands.message.in' || r.kind === 'hyperhands.message.out').slice(-50).map((r) => {
        const d = r.data as { from?: string; text?: string };
        return { at: r.at, from: d.from ?? r.actor, text: d.text ?? '', out: r.kind === 'hyperhands.message.out' };
      }),
      history: rows.filter((r) => !r.kind.startsWith('hyperhands.message')).slice(-30).map((r) => ({ at: r.at, actor: r.actor, kind: r.kind, what: String((r.data as { what?: string }).what ?? '') })),
    };
  }

  /** Link with a one-time code: a new link key, the redeem, the service's key pinned, the loops started. */
  async link(by: string, i: { code: string; url?: string; scopes: string[]; accepts: string[] }): Promise<LinkView> {
    if (this.o.disabled) throw new LinkError(409, 'the Hyperhands service is switched off in this install (DOP_HYPERHANDS=off)');
    if (this.row()) throw new LinkError(409, 'this profile is linked already: disconnect first to link again');
    const code = i.code.trim().toUpperCase();
    if (!CODE.test(code)) throw new LinkError(400, 'a link code looks like HHL-7K3Q-9XWM-D2PA (from the Hyperhands web app → Link DOP)');
    const url = (i.url?.trim() || this.o.defaultUrl || DEFAULT_HYPERHANDS_URL).replace(/\/+$/, '');
    if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(url)) throw new LinkError(400, 'the service address is https://host (http only on this machine, for tests)');
    const scopes = this.pick(i.scopes, LINK_SCOPES, 'scope');
    if (!scopes.includes('health')) scopes.unshift('health');
    const accepts = this.pick(i.accepts, LINK_ACCEPTS, 'command');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pub = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
    // the install id is kept from the first link on: the seat is bound to it
    const s = this.edit(() => {});
    const body = { protocol: LINK_PROTOCOL, code, publicKey: pub, instance: { id: s.instance, name: this.o.workspace, version: this.o.version }, scopes };
    let r: Response;
    try {
      r = await this.fetch(`${url}/api/link/v1/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    } catch (e) { throw new LinkError(502, `the service at ${url} did not answer (${(e as Error).message})`); }
    const j = await r.json().catch(() => ({})) as Record<string, unknown>;
    if (!r.ok) {
      this.audit(by, 'hyperhands.link.refused', { url, status: r.status, error: String(j.error ?? ''), what: `link refused: ${String(j.error ?? r.status)}` });
      if (j.error === 'code_invalid') throw new LinkError(400, 'the service refused the code: it is unknown, used or older than 30 minutes; make a new one');
      if (r.status === 429) throw new LinkError(429, 'too many tries: wait a minute');
      throw new LinkError(502, `the service refused the link (HTTP ${r.status}${j.error ? `, ${String(j.error)}` : ''})`);
    }
    const hk = j.hyperhandsKey as { kid?: string; publicKey?: string; alg?: string } | undefined;
    if (!hk?.publicKey || !hk.kid || (hk.alg && hk.alg !== 'Ed25519')) throw new LinkError(502, 'the service sent no Ed25519 key');
    let raw: Buffer;
    try { raw = Buffer.from(hk.publicKey, 'base64url'); publicKeyOf(hk.publicKey); } catch { throw new LinkError(502, 'the service key is not an Ed25519 public key'); }
    if (raw.length !== 32 || kidOf(raw) !== hk.kid) throw new LinkError(502, 'the service key does not match its id');
    const linkId = typeof j.linkId === 'string' && EVENT_ID.test(j.linkId) ? j.linkId : '';
    if (!linkId) throw new LinkError(502, 'the service sent no link id');
    const keys: PinnedKey[] = [{ kid: hk.kid, publicKey: hk.publicKey }];
    const granted = Array.isArray(j.scopes) ? (j.scopes as unknown[]).filter((x): x is LinkScope => scopes.includes(x as LinkScope)) : scopes;
    if (!granted.includes('health')) granted.unshift('health');
    const company = (j.company ?? {}) as { id?: unknown; name?: unknown };
    const solutions = Array.isArray(j.solutions) ? (j.solutions as { id?: unknown; title?: unknown }[]).slice(0, 50).map((x) => ({ id: short(String(x.id ?? ''), 64), title: short(String(x.title ?? ''), 120) })) : [];
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    this.o.connections.put({
      name: LINK_ROW, provider: 'hyperhands', by,
      public: {
        url, linkId, companyId: short(String(company.id ?? ''), 64), companyName: short(String(company.name ?? ''), 120), solutions: JSON.stringify(solutions),
        scopes: granted.join(','), accepts: accepts.join(','), keys: JSON.stringify(keys), publicKey: pub,
        pollWaitSec: String(Math.min(25, Math.max(0, Number(j.pollWaitSec ?? 25) || 25))), reportEverySec: String(Math.min(3600, Math.max(15, Number(j.reportEverySec ?? 60) || 60))),
      },
      secret: { privateKey: pem },
    });
    // a fresh start: the seat of this link, everything reported again
    this.edit((x) => { x.cursor = 0; x.seen = []; x.made = {}; x.sent = { tasks: {}, findings: {}, approvals: {} }; delete x.seat; delete x.ended; delete x.lastError; x.state = 'active'; x.lastOk = this.now(); });
    if (j.seat) this.takeSeat(j.seat as Envelope);
    this.audit(by, 'hyperhands.linked', { url, linkId, company: company.name ?? null, scopes: granted, accepts, kid: hk.kid, what: `linked to ${String(company.name ?? 'Hyperhands')}: sees ${granted.join(', ')}; may send ${accepts.join(', ') || 'nothing'}` });
    this.snapshot = new Set(['tasks', 'findings', 'approvals']);
    this.startLoops();
    return this.view();
  }

  private pick<T extends string>(asked: string[], all: readonly T[], what: string): T[] {
    const bad = asked.filter((x) => !(all as readonly string[]).includes(x));
    if (bad.length) throw new LinkError(400, `unknown ${what} ${bad.join(', ')} (${all.join(', ')})`);
    return [...new Set(asked)] as T[];
  }

  /** The client changes what the service sees or may send: the row again, then a hello that replaces the scopes. */
  async setScopes(by: string, i: { scopes: string[]; accepts?: string[] }): Promise<LinkView> {
    const opened = this.openRow();
    const scopes = this.pick(i.scopes, LINK_SCOPES, 'scope');
    if (!scopes.includes('health')) scopes.unshift('health');
    const accepts = i.accepts ? this.pick(i.accepts, LINK_ACCEPTS, 'command') : this.accepts();
    const before = { scopes: this.scopes(), accepts: this.accepts() };
    this.o.connections.put({ name: LINK_ROW, provider: 'hyperhands', by, public: { ...opened.public, scopes: scopes.join(','), accepts: accepts.join(',') }, secret: opened.secret });
    this.audit(by, 'hyperhands.scopes', { before, scopes, accepts, what: `sees ${scopes.join(', ')}; may send ${accepts.join(', ') || 'nothing'}` });
    const widened = scopes.filter((x) => !before.scopes.includes(x));
    for (const w of widened) if (w === 'tasks' || w === 'findings' || w === 'approvals') this.snapshot.add(w);
    await this.report([this.hello()]).catch((e) => this.failed(e));
    return this.view();
  }

  /** The client writes to the Hyperhands team (scope messages). */
  async say(by: string, text: string, replyTo?: string): Promise<{ id: string }> {
    if (!this.row()) throw new LinkError(409, 'the Hyperhands service is not linked');
    if (!this.scopes().includes('messages')) throw new LinkError(409, 'messages are not shared with the service: tick Messages first');
    const t = this.redact(text.trim()).slice(0, 8000);
    if (!t) throw new LinkError(400, 'the message is empty');
    const id = `m_${randomBytes(8).toString('hex')}`;
    await this.report([{ type: 'message', at: iso(this.now()), id, from: { name: short(by, 80) }, text: t, ...(replyTo && EVENT_ID.test(replyTo) ? { replyTo } : {}) }]);
    this.audit(by, 'hyperhands.message.out', { id, from: by, text: t });
    return { id };
  }

  /** The client disconnects: the service is told when it answers, and the key is forgotten whatever it says. */
  async revoke(by: string, reason?: string): Promise<LinkView> {
    if (!this.row()) throw new LinkError(409, 'the Hyperhands service is not linked');
    let told = false;
    try { await this.signed('POST', '/api/link/v1/unlink', { reason: short(reason ?? `disconnected in dop by ${by}`, 300) }, 10_000); told = true; } catch { /* forgotten anyway */ }
    this.forget(by, reason ?? 'disconnected in dop', 'hyperhands.unlinked', told);
    return this.view();
  }

  private forget(by: string, reason: string, kind: 'hyperhands.unlinked' | 'hyperhands.revoked', told = false): void {
    const c = this.row();
    this.run?.abort();
    this.run = undefined;
    this.o.connections.remove(LINK_ROW);
    this.edit((x) => { x.state = 'revoked'; x.ended = { at: this.now(), by, reason: short(reason, 300) }; delete x.seat; });
    if (c) this.audit(by, kind, { linkId: c.public.linkId ?? null, reason: short(reason, 300), ...(kind === 'hyperhands.unlinked' ? { told } : {}), what: kind === 'hyperhands.unlinked' ? `disconnected${told ? '' : ' (the service did not answer; the key is forgotten anyway)'}` : `the service ended the link: ${short(reason, 200)}` });
    this.o.log?.(`hyperhands: link ended (${reason})`);
  }

  // ---------------------------------------------------------------- signing and calls
  private openRow() {
    const c = this.row();
    if (!c) throw new LinkError(409, 'the Hyperhands service is not linked');
    return this.o.connections.open(LINK_ROW);
  }

  private async signed(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const c = this.openRow();
    const key = createPrivateKey(c.secret.privateKey!);
    const text = body === undefined ? '' : JSON.stringify(body);
    const time = Math.floor(this.now() / 1000);
    const nonce = randomBytes(16).toString('base64url');
    const linkId = c.public.linkId!;
    const sig = sign(null, Buffer.from(signedString(method, path, linkId, time, nonce, text)), key).toString('base64url');
    let r: Response;
    try {
      r = await this.fetch(`${c.public.url}${path}`, {
        method, redirect: 'manual', signal: this.run ? AbortSignal.any([this.run.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        headers: { ...(text ? { 'Content-Type': 'application/json' } : {}), 'X-HH-Link': linkId, 'X-HH-Time': String(time), 'X-HH-Nonce': nonce, 'X-HH-Signature': sig },
        ...(text ? { body: text } : {}),
      });
    } catch (e) { throw new LinkError(502, `no answer from the service (${(e as Error).name === 'TimeoutError' ? 'timeout' : (e as Error).message})`); }
    const j = await r.json().catch(() => ({})) as Record<string, unknown>;
    if (r.status === 410 || j.error === 'link_revoked') throw new LinkError(410, String(j.message ?? 'the service ended the link'), 'link_revoked');
    if (!r.ok) throw new LinkError(r.status, `${path.split('?')[0]}: HTTP ${r.status}${j.error ? ` ${String(j.error)}` : ''}`, typeof j.error === 'string' ? j.error : undefined);
    return j;
  }

  private verify(e: Envelope): Record<string, unknown> {
    const k = this.pinned().find((x) => x.kid === e.kid);
    if (!k) throw new Error(`signed with an unknown key ${String(e.kid).slice(0, 20)}`);
    if (typeof e.payload !== 'string' || typeof e.sig !== 'string') throw new Error('not an envelope');
    if (!verify(null, Buffer.from(e.payload, 'ascii'), publicKeyOf(k.publicKey), Buffer.from(e.sig, 'base64url'))) throw new Error('a bad signature');
    return JSON.parse(Buffer.from(e.payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  }

  /** A seat this link may use: signed by a pinned key, for this link, this install and this key. */
  private seatOf(e: Envelope, s: LinkState): Seat | undefined {
    try {
      const p = this.verify(e) as unknown as Seat;
      const c = this.row();
      if (p.typ !== 'hh-seat' || p.linkId !== c?.public.linkId || p.instance !== s.instance || p.linkKey !== c?.public.publicKey || !Array.isArray(p.may)) return undefined;
      return p;
    } catch { return undefined; }
  }

  private takeSeat(e: Envelope): void {
    const s = this.readState();
    const seat = this.seatOf(e, s);
    if (!seat) { this.o.log?.('hyperhands: a seat that does not verify was ignored'); return; }
    this.edit((x) => { x.seat = e; });
  }

  // ---------------------------------------------------------------- loops
  /** serve: run the link of this profile while it is linked; a link made later starts its loops itself. */
  start(signal: AbortSignal): void {
    this.outer = signal;
    if (this.row() && !this.o.disabled) { this.snapshot = new Set(['tasks', 'findings', 'approvals']); this.startLoops(); }
  }

  /** Tests and shutdown: wait until the loops ended. */
  async stopped(): Promise<void> { this.run?.abort(); await this.loops; }

  private startLoops(): void {
    if (this.o.disabled || (this.outer && this.outer.aborted)) return;
    this.run?.abort();
    const ac = new AbortController();
    this.run = ac;
    this.outer?.addEventListener('abort', () => ac.abort(), { once: true });
    this.loops = Promise.allSettled([this.pollLoop(ac.signal), this.reportLoop(ac.signal)]);
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((r) => { const t = setTimeout(r, ms); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
  }

  private failed(e: unknown): void {
    const err = e as LinkError;
    if (err.status === 410) { this.forget('hyperhands', err.message, 'hyperhands.revoked'); return; }
    const text = short(this.redact(err.message ?? String(e)), 300);
    const s = this.readState();
    // the same trouble is audited once until it changes
    if (s.lastError?.text !== text) this.audit('hyperhands', 'hyperhands.error', { text, what: text });
    this.edit((x) => { x.lastError = { at: this.now(), text }; });
  }

  private ok(): void { this.edit((x) => { x.lastOk = this.now(); delete x.lastError; }); }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    let back = this.o.backoffMs ?? 1000;
    while (!signal.aborted && this.row()) {
      try {
        const wait = Number(this.row()?.public.pollWaitSec ?? 25);
        const r = await this.signed('GET', `/api/link/v1/poll?cursor=${this.readState().cursor}&wait=${wait}`, undefined, (wait + 15) * 1000);
        this.ok();
        back = this.o.backoffMs ?? 1000;
        await this.polled(r);
      } catch (e) {
        if (signal.aborted) return;
        this.failed(e);
        if ((e as LinkError).status === 410) return;
        const status = (e as LinkError).status;
        // a refused signature or clock is not retried faster than once a minute (protocol §4)
        const min = status === 401 ? 60_000 : status === 429 ? 30_000 : 0;
        await this.sleep(Math.max(min, back), signal);
        back = Math.min(back * 2, 60_000);
      }
    }
  }

  private async reportLoop(signal: AbortSignal): Promise<void> {
    let first = true;
    while (!signal.aborted && this.row()) {
      try {
        await this.report([...(first ? [this.hello()] : []), this.health(), ...this.changes()]);
        first = false;
      } catch (e) { if (signal.aborted) return; this.failed(e); if ((e as LinkError).status === 410) return; }
      await this.sleep(Number(this.row()?.public.reportEverySec ?? 60) * 1000, signal);
    }
  }

  /** Report events in batches of at most 200 events and 256 KB. */
  private async report(events: Record<string, unknown>[]): Promise<void> {
    const scopes = this.scopes();
    const allowed: Record<string, LinkScope> = { hello: 'health', health: 'health', task: 'tasks', finding: 'findings', approval: 'approvals', message: 'messages' };
    const send = events.filter((e) => scopes.includes(allowed[String(e.type)]!));
    let batch: Record<string, unknown>[] = [];
    let size = 0;
    const flush = async () => { if (batch.length) { await this.signed('POST', '/api/link/v1/report', { events: batch }); this.ok(); } batch = []; size = 0; };
    for (const e of send) {
      const n = JSON.stringify(e).length + 1;
      if (batch.length >= 200 || size + n > 250_000) await flush();
      batch.push(e);
      size += n;
    }
    await flush();
  }

  private hello(): Record<string, unknown> {
    return { type: 'hello', at: iso(this.now()), protocol: LINK_PROTOCOL, version: this.o.version, instance: { id: this.readState().instance, name: this.o.workspace }, scopes: this.scopes(), accepts: this.accepts() };
  }

  private health(): Record<string, unknown> {
    const h = this.o.backend().health() as { dryRun: boolean; killSwitch: boolean; readOnly: string | null; tasks: Record<string, number>; waitingApprovals: number; pollers: { failing: string[] }; credentials: { credential: string; ok: boolean }[] };
    const badCreds = h.credentials.filter((c) => !c.ok).map((c) => c.credential);
    const components = [
      { name: 'core', status: h.killSwitch || h.readOnly ? 'degraded' : 'ok', ...(h.killSwitch ? { detail: 'the kill switch is on' } : h.readOnly ? { detail: short(h.readOnly, 200) } : h.dryRun ? { detail: 'dry-run' } : {}) },
      { name: 'pollers', status: h.pollers.failing.length ? 'degraded' : 'ok', ...(h.pollers.failing.length ? { detail: short(`failing: ${h.pollers.failing.join(', ')}`, 200) } : {}) },
      { name: 'credentials', status: badCreds.length ? 'degraded' : 'ok', ...(badCreds.length ? { detail: short(`failing: ${badCreds.join(', ')}`, 200) } : {}) },
    ];
    const open = Object.entries(h.tasks).filter(([k]) => k !== 'Done' && k !== 'Failed').reduce((n, [, v]) => n + v, 0);
    return {
      type: 'health', at: iso(this.now()), status: components.some((c) => c.status !== 'ok') ? 'degraded' : 'ok', components,
      queue: { open, blocked: h.tasks.Blocked ?? 0, awaitingApproval: h.waitingApprovals },
      ...(h.pollers.failing.length ? { lastError: short(`pollers failing: ${h.pollers.failing.join(', ')}`, 500) } : {}),
    };
  }

  private tasksOf(): Task[] { return this.o.store.listTasks({ workspace: this.o.workspace }); }

  /** What changed since the last report (or everything a snapshot asks for), within the scopes. */
  private changes(): Record<string, unknown>[] {
    const scopes = this.scopes();
    const out: Record<string, unknown>[] = [];
    const s = this.readState();
    const full = this.snapshot;
    this.snapshot = new Set();
    const at = iso(this.now());
    const refOf = new Map(Object.entries(s.made).map(([cmd, key]) => [key, cmd]));
    if (scopes.includes('tasks')) {
      for (const t of this.tasksOf()) {
        if (!full.has('tasks') && s.sent.tasks[t.key] === t.updated) continue;
        const plan = this.o.store.getPlan(t.key);
        const tiers = plan?.steps.map((x) => x.tier) ?? [];
        const tier = tiers.includes('W1') ? 'W1' : tiers.includes('W0') ? 'W0' : tiers.length ? 'R' : undefined;
        const origin = this.o.store.auditOf(['ticket'], { task: t.key }).at(0)?.actor ?? '';
        const source = origin.startsWith('hyperhands') ? 'hyperhands' : (/^[a-z]{1,20}/.exec(origin.toLowerCase())?.[0] ?? 'other');
        const why = t.state === 'Blocked' ? String((this.o.store.auditOf(['task.state'], { task: t.key }).at(-1)?.data as { reason?: string } | undefined)?.reason ?? '') : '';
        out.push({
          type: 'task', at, id: taskEventId(t.key), key: short(t.key, 64), title: short(this.redact(t.title), 200), state: STATES[t.state],
          ...(t.playbook ? { playbook: short(t.playbook, 64) } : {}), ...(t.env ? { environment: short(t.env, 64) } : {}), ...(tier ? { tier } : {}), source,
          ...(refOf.get(t.key) ? { hyperhandsRef: refOf.get(t.key) } : {}), ...(why ? { summary: short(this.redact(why), 2000) } : {}),
          createdAt: iso(t.created), updatedAt: iso(t.updated),
        });
        s.sent.tasks[t.key] = t.updated;
      }
    }
    if (scopes.includes('findings')) {
      for (const f of this.o.store.listFindings({ workspace: this.o.workspace })) {
        const stamp = f.last + (f.status === 'open' ? 0 : 1);
        if (!full.has('findings') && s.sent.findings[String(f.id)] === stamp) continue;
        const sev = findingSeverity(f);
        out.push({
          type: 'finding', at, id: `f_${f.id}`, kind: short(f.kind, 40), severity: ['info', 'low', 'medium', 'high', 'critical'].includes(sev) ? sev : 'medium',
          title: short(this.redact(f.title), 200), summary: short(this.redact(f.proposal ?? ''), 2000), state: FINDING_STATES[f.status] ?? 'open',
          createdAt: iso(f.first), updatedAt: iso(Math.max(f.last, f.dismissedAt ?? 0)),
        });
        s.sent.findings[String(f.id)] = stamp;
      }
    }
    if (scopes.includes('approvals')) {
      const waiting = new Map<string, LinkState['sent']['approvals'][string]>();
      for (const t of this.tasksOf().filter((x) => x.state === 'AwaitingApproval')) {
        const plan = this.o.store.getPlan(t.key);
        const step = plan ? this.o.store.getSteps(t.key, plan.version).find((x) => x.state === 'awaiting-approval') : undefined;
        const ps = plan?.steps.find((x) => x.id === step?.step);
        // decided already, the task not moved on yet: reported as decided below
        if (!plan || !step || !ps || this.o.store.getApproval(t.key, step.step, plan.version)) continue;
        waiting.set(approvalEventId(t.key, step.step, plan.version), { key: t.key, step: step.step, v: plan.version, tier: ps.tier, ...(ps.change?.env ?? t.env ? { env: ps.change?.env ?? t.env } : {}), title: short(this.redact(ps.do), 200), at: step.updated });
      }
      const ev = (id: string, a: LinkState['sent']['approvals'][string], state: string, decided?: { at: number }) => ({
        type: 'approval', at, id, taskId: taskEventId(a.key), step: a.title, ...(a.tier && ['R', 'W0', 'W1'].includes(a.tier) ? { tier: a.tier } : {}), ...(a.env ? { environment: short(a.env, 64) } : {}),
        state, requestedAt: iso(a.at), decidedAt: decided ? iso(decided.at) : null, decidedBy: decided ? 'client' : null,
      });
      for (const [id, a] of waiting) if (full.has('approvals') || !s.sent.approvals[id]) out.push(ev(id, a, 'waiting'));
      for (const [id, a] of Object.entries(s.sent.approvals)) {
        if (waiting.has(id)) continue;
        const d = this.o.store.getApproval(a.key, a.step, a.v);
        out.push(ev(id, a, d ? d.decision : 'cancelled', { at: d?.at ?? this.now() }));
      }
      s.sent.approvals = Object.fromEntries(waiting);
    }
    this.edit((x) => { x.sent = s.sent; });
    return out;
  }

  // ---------------------------------------------------------------- commands
  private async polled(r: Record<string, unknown>): Promise<void> {
    if (r.state === 'revoked') { this.forget('hyperhands', 'the service ended the link', 'hyperhands.revoked'); return; }
    if (r.state === 'paused' || r.state === 'active') {
      const was = this.readState().state;
      if (was !== r.state) { this.edit((x) => { x.state = r.state as 'active' | 'paused'; }); this.audit('hyperhands', 'hyperhands.state', { state: r.state, what: r.state === 'paused' ? 'the service is paused (stopped or unpaid): it sends nothing' : 'the service is active again' }); }
    }
    if (r.seat && typeof r.seat === 'object') this.takeSeat(r.seat as Envelope);
    const acks: Record<string, unknown>[] = [];
    let cursor = this.readState().cursor;
    for (const e of Array.isArray(r.commands) ? (r.commands as Envelope[]).slice(0, 100) : []) {
      let c: Command;
      try { c = this.verify(e) as unknown as Command; } catch (err) {
        this.audit('hyperhands', 'hyperhands.command.refused', { why: (err as Error).message, what: `a command was refused: ${(err as Error).message}` });
        // its id and seq, unverified, only to ack it as rejected: else it would come again with every poll
        let u: Partial<Command> = {};
        try { u = JSON.parse(Buffer.from(String(e.payload), 'base64url').toString('utf8')) as Partial<Command>; } catch { /* nothing to ack */ }
        if (typeof u.id === 'string' && EVENT_ID.test(u.id)) acks.push({ id: u.id, result: 'rejected', reason: 'the signature does not verify with a pinned key' });
        if (typeof u.seq === 'number' && u.seq > cursor) cursor = u.seq;
        continue;
      }
      if (typeof c.seq === 'number' && c.seq > cursor) cursor = c.seq;
      if (typeof c.id !== 'string' || !EVENT_ID.test(c.id)) continue;
      if (this.readState().seen.includes(c.id)) { acks.push({ id: c.id, result: 'done' }); continue; }
      const a = await this.command(c);
      acks.push(a);
      if (this.row()) this.edit((x) => { x.seen = [...x.seen, c.id].slice(-1000); });
      if (!this.row()) return;
    }
    if (acks.length && this.row()) await this.signed('POST', '/api/link/v1/ack', { acks });
    if (this.row()) this.edit((x) => { x.cursor = Math.max(x.cursor, cursor); });
  }

  /** One verified command: what dop does with it, and the ack. */
  private async command(c: Command): Promise<Record<string, unknown>> {
    const no = (reason: string) => {
      this.audit('hyperhands', 'hyperhands.command', { id: c.id, kind: String(c.kind).slice(0, 40), result: 'rejected', reason, what: `${String(c.kind).slice(0, 40)} refused: ${reason}` });
      return { id: c.id, result: 'rejected', reason };
    };
    if (c.typ !== 'hh-cmd' || c.linkId !== this.row()?.public.linkId) return no('not a command of this link');
    const at = Date.parse(c.at);
    if (!Number.isFinite(at) || at < this.now() - WEEK) return no('older than 7 days');
    const body = (c.body && typeof c.body === 'object' ? c.body : {}) as Record<string, unknown>;
    const by = short(String(c.by?.name ?? 'Hyperhands team'), 80);
    if (c.kind === 'revoke') {
      const reason = short(String(body.reason ?? 'revoked by the service'), 300);
      try { await this.signed('POST', '/api/link/v1/ack', { acks: [{ id: c.id, result: 'done' }] }, 10_000); } catch { /* forgotten anyway */ }
      this.forget('hyperhands', reason, 'hyperhands.revoked');
      return { id: c.id, result: 'done' };
    }
    if (c.kind === 'rotate_key') {
      const kid = String(body.kid ?? '');
      const pk = String(body.publicKey ?? '');
      let raw: Buffer;
      try { raw = Buffer.from(pk, 'base64url'); publicKeyOf(pk); } catch { return no('not an Ed25519 key'); }
      if (raw.length !== 32 || kidOf(raw) !== kid) return no('the key does not match its id');
      const opened = this.openRow();
      const keys = this.pinned().filter((k) => k.kid !== kid).concat({ kid, publicKey: pk });
      this.o.connections.put({ name: LINK_ROW, provider: 'hyperhands', by: 'hyperhands', public: { ...opened.public, keys: JSON.stringify(keys) }, secret: opened.secret });
      this.audit('hyperhands', 'hyperhands.key', { kid, what: `the service key ${kid} was added (signed by a pinned key)` });
      return { id: c.id, result: 'done' };
    }
    if (!(LINK_ACCEPTS as readonly string[]).includes(c.kind)) return no('unknown_kind');
    const s = this.readState();
    const seat = s.seat ? this.seatOf(s.seat, s) : undefined;
    if (!seat || seat.exp * 1000 <= this.now()) return no('no valid seat (the service is not active for this client)');
    if (!seat.may.includes(c.kind)) return no(`the seat does not allow ${c.kind}`);
    if (!this.accepts().includes(c.kind as LinkAccept)) return no(`${c.kind} is switched off in this dop`);
    const b = this.o.backend();
    const blocked = c.kind === 'propose_task' || c.kind === 'propose_plan' ? b.writesBlocked() : undefined;
    if (blocked) return no(blocked);
    const audit = (what: string, extra: Record<string, unknown> = {}, task?: string) => this.audit(HYPERHANDS_ACTOR.name, 'hyperhands.command', { id: c.id, kind: c.kind, result: 'accepted', by, what, ...extra }, task);
    try {
      if (c.kind === 'message') {
        const text = short(this.redact(String(body.text ?? '').trim()), 8000);
        if (!text) return no('an empty message');
        this.audit(HYPERHANDS_ACTOR.name, 'hyperhands.message.in', { id: c.id, from: by, text, ...(typeof body.replyTo === 'string' && EVENT_ID.test(body.replyTo) ? { replyTo: body.replyTo } : {}) });
        return { id: c.id, result: 'accepted' };
      }
      if (c.kind === 'propose_task') {
        const title = short(String(body.title ?? '').trim(), 200);
        if (!title) return no('a task needs a title');
        const hints = [['playbook', body.playbook], ['environment', body.environment], ['solution', body.solution]].filter(([, v]) => typeof v === 'string' && v).map(([k, v]) => `${String(k)}: ${short(String(v), 100)}`);
        const inputs = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? Object.entries(body.inputs as Record<string, unknown>).slice(0, 30).map(([k, v]) => `- ${short(k, 60)}: ${short(String(v), 300)}`) : [];
        const text = [String(body.description ?? '').trim().slice(0, 6000), hints.length ? `Suggested by ${by} (Hyperhands): ${hints.join(', ')}` : `Proposed by ${by} (Hyperhands).`, ...(inputs.length ? ['Inputs:', ...inputs] : [])].filter(Boolean).join('\n\n');
        const r = b.openTask(HYPERHANDS_ACTOR, { title, body: text });
        this.edit((x) => { x.made[c.id] = r.task; });
        audit(`proposed task ${r.task}: ${title}`, { task: r.task }, r.task);
        return { id: c.id, result: 'accepted', taskId: taskEventId(r.task) };
      }
      if (c.kind === 'propose_plan') {
        const id = String(body.taskId ?? '');
        const t = this.tasksOf().find((x) => taskEventId(x.key) === id);
        if (!t) return no('no such task in this dop');
        const steps = Array.isArray(body.steps) ? (body.steps as { title?: unknown; tier?: unknown }[]).slice(0, 20).map((x, i) => `${i + 1}. ${short(String(x.title ?? ''), 500)}${typeof x.tier === 'string' && /^(R|W0|W1)$/.test(x.tier) ? ` (${x.tier})` : ''}`) : [];
        if (!steps.length) return no('a plan needs steps');
        const note = short(String(body.note ?? '').trim(), 1000);
        b.comment(HYPERHANDS_ACTOR, t.key, [`Proposed plan from ${by} (Hyperhands). It approves nothing: dop plans the task, the Policy decides each tier, W1 waits for your approvers.`, ...(note ? [note] : []), ...steps].join('\n'), 'plan');
        audit(`proposed a plan for ${t.key}`, { task: t.key }, t.key);
        return { id: c.id, result: 'accepted', taskId: id };
      }
      // request_report: a full snapshot of what was asked, within the scopes
      const what = Array.isArray(body.what) ? (body.what as unknown[]).map(String).filter((x) => ['tasks', 'findings', 'approvals'].includes(x)) : ['tasks', 'findings', 'approvals'];
      for (const w of what) this.snapshot.add(w);
      await this.report([this.health(), ...this.changes()]);
      audit(`sent a report of ${what.filter((w) => this.scopes().includes(w as LinkScope)).join(', ') || 'health only'}`);
      return { id: c.id, result: 'done' };
    } catch (e) {
      return no(short((e as Error).message, 300));
    }
  }
}
