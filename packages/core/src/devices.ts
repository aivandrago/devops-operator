/**
 * Device sign-in (SPEC §11.3): a person signs in a terminal (`dop login <address>`, the TUI) the way a person signs in,
 * never as a bot.
 *
 * - The terminal asks for a sign-in and gets a short code (ABCD-EFGH) and a secret device code. The person opens the
 *   dashboard, signed in with their name and one-time code, and confirms that code; the terminal, polling with its
 *   secret device code, then gets a session bound to that person and the device name it gave.
 * - A request lives 10 minutes and is confirmed or denied once. Only a person signed in with a code may confirm one
 *   (never an API token, DOP_TOKEN, an MCP token or a seat), and the session is that person's, with the roles they
 *   have at each request: removing the person ends every device of theirs.
 * - A session has a short access token (1 hour) and a refresh token (30 days from its last use, 90 days at most).
 *   Each refresh gives a new pair; a refresh token used twice (a copy) ends the session at once.
 * - Only hashes are kept, in a 600 file next to the profile's state. Settings → Devices lists and revokes them.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { profileFile } from '@devops-operator/state';

export const DEVICE_REQUEST_MS = 10 * 60_000;
export const DEVICE_POLL_S = 5;
export const DEVICE_ACCESS_MS = 3_600_000;
export const DEVICE_REFRESH_MS = 30 * 86_400_000;
export const DEVICE_MAX_MS = 90 * 86_400_000;
/** How many requests may wait at once, and from one address in ten minutes. */
const MAX_PENDING = 50;
const MAX_PER_ADDRESS = 10;

/** No vowels, no 0/O/1/I: a code read aloud or typed from a phone is not mistaken, and spells no word. */
const CODE_ABC = 'BCDFGHJKLMNPQRSTVWXZ';
const DEVICE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._'’()-]{0,62}$/u;

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function same(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

export class DeviceError extends Error {
  constructor(readonly status: number, message: string, readonly code = 'refused') { super(message); }
}

interface Pending {
  userCode: string;
  deviceHash: string;
  device: string;
  from: string;
  at: number;
  until: number;
  lastPoll: number;
  state: 'waiting' | 'approved' | 'denied' | 'taken';
  name?: string;
  decidedBy?: string;
}

export interface DeviceSession {
  id: string;
  name: string;
  device: string;
  created: number;
  approvedFrom: string;
  lastUsed: number;
  lastFrom: string;
  accessHash: string;
  accessUntil: number;
  refreshHash: string;
  refreshUntil: number;
  /** The refresh token before the last refresh: seen again means a copy is in use, and the session ends. */
  oldRefreshHash?: string;
  maxUntil: number;
}

export interface DeviceView { id: string; name: string; device: string; created: number; lastUsed: number; lastFrom: string; expires: number }

/** GET /api/device/pending: what the person sees before confirming a terminal (the dashboard's #device page). */
export interface DevicePending { code: string; device: string; from: string; at: number; until: number }
/** POST /api/device/approve, /api/device/deny: the request, decided. */
export interface DeviceDecision { code: string; device: string; status: 'approved' | 'denied' }

export type Poll =
  | { status: 'pending'; interval: number }
  | { status: 'slow_down'; interval: number }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'ok'; name: string; device: string; session: string; access: string; refresh: string; accessUntil: number; refreshUntil: number };

export interface DeviceAudit { (actor: string, kind: string, data: Record<string, unknown>): void }

/** Device sign-in requests (in memory) and the sessions they made (in a 600 file). */
export class DeviceLogins {
  private readonly pending = new Map<string, Pending>();
  private readonly starts = new Map<string, number[]>();
  private list: DeviceSession[] = [];
  private mtime = -1;

  constructor(private readonly path: string, private readonly opts: { now?: () => number; audit?: DeviceAudit } = {}) {}

  private get now(): number { return (this.opts.now ?? Date.now)(); }
  private audit(actor: string, kind: string, data: Record<string, unknown>): void { this.opts.audit?.(actor, kind, data); }

  // ------------------------------------------------------------------ the file
  // on disk, or in the profile's record in the record mode (profile-files.ts); read again when it changed
  private load(): DeviceSession[] {
    const f = profileFile(this.path);
    const m = f.mtime();
    if (m < 0) { this.list = []; this.mtime = -1; return this.list; }
    if (m !== this.mtime) {
      this.list = JSON.parse(f.read() ?? '[]') as DeviceSession[];
      this.mtime = m;
    }
    return this.list;
  }

  private save(list: DeviceSession[]): void {
    const now = this.now;
    // ended sessions leave the file
    const keep = list.filter((s) => s.refreshUntil > now && s.maxUntil > now);
    const f = profileFile(this.path);
    f.write(JSON.stringify(keep, null, 2));
    this.list = keep;
    this.mtime = f.mtime();
  }

  // ------------------------------------------------------------------ requests
  private sweep(): void {
    const now = this.now;
    for (const [k, p] of this.pending) if (p.until < now - 60_000) this.pending.delete(k);
    for (const [k, l] of this.starts) { const left = l.filter((t) => t > now - 10 * 60_000); if (left.length) this.starts.set(k, left); else this.starts.delete(k); }
  }

  /** A terminal asks to sign in as somebody: a code for the person, a secret for the terminal. */
  start(device: unknown, from: string): { deviceCode: string; userCode: string; expiresIn: number; interval: number } {
    this.sweep();
    const name = typeof device === 'string' ? device.trim() : '';
    if (!DEVICE_NAME.test(name)) throw new DeviceError(400, 'device: a name for this computer, 1 to 63 letters, digits, spaces, . _ - ( )');
    const mine = this.starts.get(from) ?? [];
    if (mine.length >= MAX_PER_ADDRESS) throw new DeviceError(429, 'too many sign-in requests from this address; wait ten minutes');
    if ([...this.pending.values()].filter((p) => p.state === 'waiting' && p.until > this.now).length >= MAX_PENDING) throw new DeviceError(429, 'too many sign-in requests wait now; try again in a few minutes');
    let userCode = '';
    do {
      userCode = Array.from({ length: 8 }, () => CODE_ABC[randomInt(CODE_ABC.length)]).join('');
      userCode = `${userCode.slice(0, 4)}-${userCode.slice(4)}`;
    } while (this.pending.has(userCode));
    const deviceCode = `dopc_${randomBytes(32).toString('base64url')}`;
    const now = this.now;
    this.pending.set(userCode, { userCode, deviceHash: hash(deviceCode), device: name, from, at: now, until: now + DEVICE_REQUEST_MS, lastPoll: 0, state: 'waiting' });
    this.starts.set(from, [...mine, now]);
    return { deviceCode, userCode, expiresIn: DEVICE_REQUEST_MS / 1000, interval: DEVICE_POLL_S };
  }

  /** The code as typed: case, spaces and the dash do not matter. */
  static norm(code: unknown): string {
    const c = String(code ?? '').toUpperCase().replace(/[^A-Z]/g, '');
    return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : '';
  }

  private waiting(code: unknown): Pending {
    const p = this.pending.get(DeviceLogins.norm(code));
    if (!p || p.until < this.now) throw new DeviceError(404, 'no sign-in request with this code waits: it ended or was never made; start again in the terminal');
    if (p.state !== 'waiting') throw new DeviceError(409, `this request was ${p.state === 'denied' ? 'denied' : 'confirmed'} already`);
    return p;
  }

  /** What the person sees before confirming: which device, from where, when. */
  look(code: unknown): DevicePending {
    const p = this.waiting(code);
    return { code: p.userCode, device: p.device, from: p.from, at: p.at, until: p.until };
  }

  /** The person signed in with a code confirms (or denies) the request: the session will be theirs. */
  decide(code: unknown, by: string, approve: boolean): DeviceDecision {
    const p = this.waiting(code);
    p.state = approve ? 'approved' : 'denied';
    p.decidedBy = by;
    if (approve) p.name = by;
    this.audit(by, approve ? 'device.approved' : 'device.denied', { device: p.device, from: p.from, code: p.userCode });
    return { code: p.userCode, device: p.device, status: p.state };
  }

  /** The terminal asks, with its secret, whether the person confirmed: once confirmed it gets the session, once. */
  poll(deviceCode: unknown, from: string): Poll {
    const h = hash(String(deviceCode ?? ''));
    const p = [...this.pending.values()].find((x) => same(x.deviceHash, h));
    if (!p) throw new DeviceError(400, 'unknown device code', 'invalid_grant');
    const now = this.now;
    if (p.until < now) { this.pending.delete(p.userCode); return { status: 'expired' }; }
    if (p.state === 'denied') { this.pending.delete(p.userCode); return { status: 'denied' }; }
    if (p.state === 'taken') throw new DeviceError(400, 'this request gave its session already', 'invalid_grant');
    if (p.state === 'waiting') {
      // faster than asked: wait longer (RFC 8628 slow_down)
      const fast = p.lastPoll && now - p.lastPoll < DEVICE_POLL_S * 1000 - 500;
      p.lastPoll = now;
      return fast ? { status: 'slow_down', interval: DEVICE_POLL_S + 5 } : { status: 'pending', interval: DEVICE_POLL_S };
    }
    p.state = 'taken';
    this.pending.delete(p.userCode);
    const access = `dopd_${randomBytes(32).toString('base64url')}`;
    const refresh = `dopr_${randomBytes(32).toString('base64url')}`;
    const s: DeviceSession = {
      id: randomBytes(6).toString('hex'), name: p.name!, device: p.device, created: now, approvedFrom: p.from, lastUsed: now, lastFrom: from,
      accessHash: hash(access), accessUntil: now + DEVICE_ACCESS_MS, refreshHash: hash(refresh), refreshUntil: now + DEVICE_REFRESH_MS, maxUntil: now + DEVICE_MAX_MS,
    };
    this.save([...this.load(), s]);
    this.audit(s.name, 'device.signin', { device: s.device, session: s.id, from });
    return { status: 'ok', name: s.name, device: s.device, session: s.id, access, refresh, accessUntil: s.accessUntil, refreshUntil: Math.min(s.refreshUntil, s.maxUntil) };
  }

  // ------------------------------------------------------------------ sessions
  /** The session of an access token, while it lives. */
  verify(access: string): DeviceSession | undefined {
    if (!access.startsWith('dopd_')) return undefined;
    const h = hash(access);
    const now = this.now;
    return this.load().find((s) => same(s.accessHash, h) && s.accessUntil > now && s.refreshUntil > now && s.maxUntil > now);
  }

  /** A new pair for a refresh token; the old pair stops at once. A refresh token used a second time ends the session. */
  refresh(token: unknown, from: string): { name: string; device: string; session: string; access: string; refresh: string; accessUntil: number; refreshUntil: number } {
    const t = String(token ?? '');
    if (!t.startsWith('dopr_')) throw new DeviceError(401, 'not a refresh token', 'invalid_grant');
    const h = hash(t);
    const list = this.load();
    const now = this.now;
    const reused = list.find((s) => s.oldRefreshHash && same(s.oldRefreshHash, h));
    if (reused) {
      this.save(list.filter((s) => s !== reused));
      this.audit(reused.name, 'device.revoked', { device: reused.device, session: reused.id, why: 'a refresh token was used twice: a copy of it exists', from });
      throw new DeviceError(401, 'this refresh token was used already; the session ended. Sign in again: dop login', 'invalid_grant');
    }
    const s = list.find((x) => same(x.refreshHash, h));
    if (!s || s.refreshUntil <= now || s.maxUntil <= now) throw new DeviceError(401, 'the session ended; sign in again: dop login', 'invalid_grant');
    const access = `dopd_${randomBytes(32).toString('base64url')}`;
    const refresh = `dopr_${randomBytes(32).toString('base64url')}`;
    s.oldRefreshHash = s.refreshHash;
    s.accessHash = hash(access);
    s.accessUntil = Math.min(now + DEVICE_ACCESS_MS, s.maxUntil);
    s.refreshHash = hash(refresh);
    s.refreshUntil = Math.min(now + DEVICE_REFRESH_MS, s.maxUntil);
    s.lastUsed = now;
    s.lastFrom = from;
    this.save(list);
    return { name: s.name, device: s.device, session: s.id, access, refresh, accessUntil: s.accessUntil, refreshUntil: s.refreshUntil };
  }

  /** The live sessions, of one person or of everybody. */
  sessions(name?: string): DeviceView[] {
    const now = this.now;
    return this.load().filter((s) => (!name || s.name === name) && s.refreshUntil > now && s.maxUntil > now)
      .map((s) => ({ id: s.id, name: s.name, device: s.device, created: s.created, lastUsed: s.lastUsed, lastFrom: s.lastFrom, expires: Math.min(s.refreshUntil, s.maxUntil) }));
  }

  /** End a session: its tokens stop at once. `who` may end their own; `any` lets an approver end anybody's. */
  revoke(id: string, by: string, any = false, why = 'revoked'): DeviceView {
    const list = this.load();
    const s = list.find((x) => x.id === id);
    if (!s) throw new DeviceError(404, `no device session ${id}`);
    if (s.name !== by && !any) throw new DeviceError(403, `${by} may end only their own devices`);
    this.save(list.filter((x) => x !== s));
    this.audit(by, 'device.revoked', { device: s.device, session: s.id, name: s.name, why });
    return { id: s.id, name: s.name, device: s.device, created: s.created, lastUsed: s.lastUsed, lastFrom: s.lastFrom, expires: 0 };
  }

  /** Every session of a person ends (the person was removed). */
  revokeAll(name: string, by: string, why: string): number {
    const list = this.load();
    const gone = list.filter((s) => s.name === name);
    if (!gone.length) return 0;
    this.save(list.filter((s) => s.name !== name));
    for (const s of gone) this.audit(by, 'device.revoked', { device: s.device, session: s.id, name, why });
    return gone.length;
  }
}
