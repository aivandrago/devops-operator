/**
 * Signed-in browsers (the dashboard's `dop_session` cookie), shared by the profiles of one server: one cookie, and per
 * profile who it is there (a grant), or nobody (SPEC §11.1, docs/sign-in.md).
 *
 * - A grant opened with a person's one-time code lasts 30 days (DOP_CODE_SESSION_DAYS) from its last use, sliding,
 *   and 90 days at most from the sign-in (or the days, when they are more): the owner types the code once per browser
 *   a month, not per approval (owner 2026-12-25). A grant opened with a token lasts 12 hours, not sliding, and a token
 *   never approves as a person whatever its session.
 * - Signing out ends the cookie in every profile at once; removing a person ends their code grants in every browser.
 * - Kept in one 600 file in the data root, so that a restart of core does not sign everyone out: only the SHA-256 of
 *   each session id is written (the cookie itself is never on disk), with the names, roles and token hashes it holds.
 *   The person or token is checked again on every request, with the roles they have then (api.ts who()).
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Who a browser is in one profile. `th`: the hash of the token it was opened with (it lives only as long as that token). */
export interface Grant {
  name: string;
  roles: string[];
  code?: boolean;
  th?: string;
  /** Ends then (ms); a code grant moves it on each use, up to `cap`. Absent (before 2026-12-25): the session's own end. */
  until?: number;
  /** A code grant never lives past this (ms): 90 days from the sign-in. */
  cap?: number;
}

export interface BrowserSession {
  who: Map<string, Grant>;
  /** The latest end of its grants (ms). */
  until: number;
}

export const TOKEN_SESSION_MS = 12 * 3_600_000;
export const CODE_SESSION_DAYS = 30;
export const CODE_SESSION_CAP_DAYS = 90;
const DAY = 86_400_000;
/** A sliding end is written to the file at most once a minute (a restart loses at most that much of it). */
const SAVE_EVERY_MS = 60_000;

interface SessionFile { v: 1; sessions: { k: string; until: number; who: Record<string, Grant> }[] }

/** The days of DOP_CODE_SESSION_DAYS: a whole number 1–90, else the default (30). */
export function codeSessionDays(raw: string | undefined): number {
  const n = Number(raw?.trim());
  return raw?.trim() && Number.isInteger(n) && n >= 1 && n <= CODE_SESSION_CAP_DAYS ? n : CODE_SESSION_DAYS;
}

export class Sessions {
  /** By the SHA-256 of the session id (Sessions.key), never by the id itself. */
  readonly byId = new Map<string, BrowserSession>();
  /** Wrong sign-ins per address (in memory). */
  readonly misses = new Map<string, number[]>();
  readonly codeMs: number;
  readonly capMs: number;
  readonly tokenMs = TOKEN_SESSION_MS;
  private savedAt = 0;

  /**
   * `path`: the file (in the data root); without one the sessions live while the process runs (tests).
   * `codeDays`: how long a code grant lives from its last use (DOP_CODE_SESSION_DAYS, default 30).
   */
  constructor(private readonly o: { path?: string; codeDays?: number; now?: () => number } = {}) {
    const days = o.codeDays && o.codeDays > 0 ? o.codeDays : CODE_SESSION_DAYS;
    this.codeMs = days * DAY;
    this.capMs = Math.max(CODE_SESSION_CAP_DAYS, days) * DAY;
    this.load();
  }

  static key(sid: string): string { return createHash('sha256').update(sid).digest('hex'); }

  get(sid: string): BrowserSession | undefined { return this.byId.get(Sessions.key(sid)); }

  /** Keep a session under a new id (a sign-in) and write the file; sessions that ended by `now` go. */
  put(sid: string, s: BrowserSession, now: number): void {
    s.until = Sessions.end(s);
    for (const [k, x] of this.byId) if (x.until < now) this.byId.delete(k);
    this.byId.set(Sessions.key(sid), s);
    this.save(true, now);
  }

  /** End a session (signing out): the session it was, if any. */
  drop(sid: string): BrowserSession | undefined {
    const k = Sessions.key(sid);
    const had = this.byId.get(k);
    if (had) { this.byId.delete(k); this.save(true); }
    return had;
  }

  /** A grant as it is given now: a code lives `codeMs` (up to `capMs`), a token 12 hours. */
  grant(w: Omit<Grant, 'until' | 'cap'>, now: number): Grant {
    return w.code && !w.th ? { ...w, until: now + this.codeMs, cap: now + this.capMs } : { ...w, until: now + this.tokenMs };
  }

  /** Is this grant still alive (without moving it on)? */
  alive(s: BrowserSession, g: Grant | undefined, now: number): g is Grant {
    return !!g && s.until >= now && (g.until ?? s.until) >= now && (g.cap === undefined || g.cap >= now);
  }

  /**
   * Who this session is in `ws` now, or undefined (an ended grant is removed). A code grant is used: its end moves on
   * to `codeMs` from now, never past its cap.
   */
  use(s: BrowserSession, ws: string, now: number): Grant | undefined {
    const g = s.who.get(ws);
    if (!g) return undefined;
    if (!this.alive(s, g, now)) { this.forget(s, ws); return undefined; }
    if (g.code && !g.th && g.cap !== undefined) {
      const next = Math.min(now + this.codeMs, g.cap);
      if (next > (g.until ?? 0)) { g.until = next; s.until = Sessions.end(s); this.save(false, now); }
    }
    return g;
  }

  /** A grant ends (its token is gone, its person removed); a session with none left ends too. */
  forget(s: BrowserSession, ws: string): void {
    s.who.delete(ws);
    if (!s.who.size) { for (const [k, x] of this.byId) if (x === s) this.byId.delete(k); }
    else s.until = Sessions.end(s);
    this.save(true);
  }

  /** The grants of a session still alive now (a new sign-in in the same browser keeps them). */
  live(s: BrowserSession | undefined, now: number): Map<string, Grant> {
    const out = new Map<string, Grant>();
    if (s) for (const [ws, g] of s.who) if (this.alive(s, g, now)) out.set(ws, g);
    return out;
  }

  /**
   * End `name`'s code grants in profile `ws` in every browser (the person is removed), or in every browser but
   * `except` (Settings → Devices → Sign out my other browsers): how many browsers.
   */
  endPerson(ws: string, name: string, except?: BrowserSession): number {
    let n = 0;
    for (const [k, s] of [...this.byId]) {
      if (s === except) continue;
      const g = s.who.get(ws);
      if (!g || g.name !== name || !g.code) continue;
      n++;
      s.who.delete(ws);
      if (!s.who.size) this.byId.delete(k); else s.until = Sessions.end(s);
    }
    if (n) this.save(true);
    return n;
  }

  /** How many browsers `name` is signed in to profile `ws` with their code now. */
  count(ws: string, name: string, now: number): number {
    let n = 0;
    for (const s of this.byId.values()) { const g = s.who.get(ws); if (g && g.code && g.name === name && this.alive(s, g, now)) n++; }
    return n;
  }

  /** The cookie's Max-Age in seconds: as long as its longest grant may live. */
  maxAge(s: BrowserSession, now: number): number {
    let end = now;
    for (const g of s.who.values()) end = Math.max(end, g.cap ?? g.until ?? s.until);
    return Math.max(0, Math.ceil((end - now) / 1000));
  }

  /** Something else changed a grant in place (grantSessions): write the file. */
  changed(): void { this.save(true); }

  private static end(s: BrowserSession): number {
    let end = 0;
    for (const g of s.who.values()) end = Math.max(end, g.until ?? s.until);
    return end || s.until;
  }

  private load(): void {
    const path = this.o.path;
    if (!path || !existsSync(path)) return;
    const now = (this.o.now ?? Date.now)();
    let f: SessionFile;
    try { f = JSON.parse(readFileSync(path, 'utf8')) as SessionFile; } catch { return; }
    if (!f || f.v !== 1 || !Array.isArray(f.sessions)) return;
    for (const x of f.sessions) {
      if (typeof x?.k !== 'string' || !/^[0-9a-f]{64}$/.test(x.k) || typeof x.until !== 'number' || !x.who || typeof x.who !== 'object') continue;
      const s: BrowserSession = { who: new Map(), until: x.until };
      for (const [ws, g] of Object.entries(x.who)) {
        if (!g || typeof g.name !== 'string' || !Array.isArray(g.roles)) continue;
        if (this.alive(s, g, now)) s.who.set(ws, g);
      }
      if (s.who.size) { s.until = Sessions.end(s); this.byId.set(x.k, s); }
    }
  }

  private save(force: boolean, now?: number): void {
    const path = this.o.path;
    if (!path) return;
    if (!force && now !== undefined && now - this.savedAt < SAVE_EVERY_MS) return;
    if (now !== undefined) this.savedAt = now;
    const f: SessionFile = { v: 1, sessions: [...this.byId].map(([k, s]) => ({ k, until: s.until, who: Object.fromEntries(s.who) })) };
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } catch { /* the sessions still live in memory; the next sign-in writes again */ }
  }
}
