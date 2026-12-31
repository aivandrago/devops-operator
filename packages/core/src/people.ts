/**
 * People who sign in with a one-time code (SPEC §11), kept in the profile's store (PeopleStore: seeds
 * encrypted with the key of the credential store). It answers like the older file (ApiUsers) for the sign-in check,
 * and adds what the People page does: roles, an e-mail, and one-time invite links.
 *
 * - The older 600 file (api-users.json) stays what `dop admin api user add` writes: a person in it who is not here yet,
 *   (since 2026-12-31 only an entry whose seal holds, once serve has sealed the file: see sealedLegacy)
 *   or with a newer seed, is taken in whenever the file changes (it is small: read again on each look). A person removed here is taken out of it too, so an
 *   older image (a rollback) does not sign them in again.
 * - An invite link works once and for 24 hours; it shows the seed (otpauth link and key) to whoever opens it, then is
 *   gone. A new invite gives the person a new seed: an earlier link, or a seed shown before, stops working.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { profileFile } from '@devops-operator/state';
import type { PeopleStore, Person } from '@devops-operator/state';
import { base32, stepAt, totp, userSealFields, type SignIn } from './totp.js';
import { sealHolds, sealKey, sealMac, type FileSeal } from './file-seal.js';

export const INVITE_TTL = 24 * 3600_000;
export const PERSON_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

interface LegacyEntry { name: string; secret: string; roles?: string[]; created: number; mac?: string }

/** What the API and the sign-in need of the people of a profile; the older file (ApiUsers) gives the first two. */
export interface UserDirectory {
  list(): { name: string; roles: string[]; created: number; email?: string; lastSignIn?: number; invite?: number }[];
  verify(name: string, code: string): SignIn;
}

export const otpauthUri = (label: string, name: string, secret: string) =>
  `otpauth://totp/${encodeURIComponent(`${label}:${name}`)}?secret=${secret}&issuer=${encodeURIComponent(label)}&algorithm=SHA1&digits=6&period=30`;

export function validEmail(e: string): boolean { return EMAIL.test(e); }

/**
 * The immutable id of a person (owner 2026-12-31): their name and the time they were added, hashed. Removing a person
 * and adding another with the same name gives another id, so what was bound to the first (their own sign-ins) is not
 * the second's.
 */
export function personIdOf(workspace: string, p: { name: string; created: number }): string {
  return createHash('sha256').update(`${workspace}\n${p.name}\n${p.created}`).digest('hex').slice(0, 24);
}

export class People implements UserDirectory {
  private readonly now: () => number;
  private seen = '';

  constructor(private readonly o: {
    store: PeopleStore; legacyPath?: string; label?: string; now?: () => number;
    /** The seal of the older file (file-seal.ts): serve's, with the store key. */
    legacySeal?: FileSeal;
    /** Entries of a sealed older file whose seal does not hold: not taken in (for the audit). */
    refused?: (names: string[]) => void;
  }) {
    this.now = o.now ?? Date.now;
    this.syncLegacy();
  }

  private get label(): string { return this.o.label ?? 'devops-operator'; }

  /** The older file, when it changed: a person in it who is not here yet, or whose seed there is newer, is taken in. */
  private syncLegacy(): void {
    const p = this.o.legacyPath;
    if (!p) return;
    let text: string | undefined;
    try { text = profileFile(p).read(); } catch { return; }
    // no file yet: serve marks it sealed all the same, so one written later by hand is not sealed as it is
    if (text === undefined) { this.markEmpty(p); return; }
    if (text === this.seen) return;
    this.seen = text;
    let list: LegacyEntry[];
    try { list = JSON.parse(text) as LegacyEntry[]; } catch { return; }
    list = this.sealedLegacy(p, list);
    for (const e of list) {
      if (!PERSON_NAME.test(e.name) || typeof e.secret !== 'string') continue;
      const here = this.o.store.get(e.name);
      if (!here) this.o.store.put({ name: e.name, secret: e.secret, roles: e.roles ?? [], created: e.created, seeded: e.created });
      else if (e.created > here.seeded) this.o.store.put({ name: e.name, secret: e.secret, roles: e.roles ?? here.roles, seeded: e.created });
    }
  }

  private markEmpty(path: string): void {
    const seal = this.o.legacySeal;
    if (!seal || seal.writer === false || !sealKey(seal, 'api-users', path)) return;
    try { if (!seal.sealed()) seal.markSealed(); } catch { /* a process that only reads */ }
  }

  /**
   * The entries of the older file that count (owner 2026-12-31, issue 578): with a seal, the first look by serve with
   * the key seals the file as it is and marks it; after that only entries whose seal holds are taken in, so a seed and
   * roles written into the store by hand never make a person. Without a seal (tests, an older setup) all of them.
   */
  private sealedLegacy(path: string, list: LegacyEntry[]): LegacyEntry[] {
    const seal = this.o.legacySeal;
    if (!seal) return list;
    const key = sealKey(seal, 'api-users', path);
    if (!seal.sealed()) {
      if (seal.writer === false || !key) return list;
      const sealed = list.map((e) => (PERSON_NAME.test(e.name) && typeof e.secret === 'string' ? { ...e, mac: sealMac(key, userSealFields(e)) } : e));
      try {
        const f = profileFile(path);
        f.write(JSON.stringify(sealed, null, 2));
        this.seen = f.read() ?? this.seen;
        seal.markSealed();
      } catch { return list; }
      return sealed;
    }
    if (!key) return [];
    const ok = list.filter((e) => typeof e.secret === 'string' && sealHolds(key, userSealFields(e), e.mac));
    const refused = list.filter((e) => !ok.includes(e)).map((e) => String(e.name).slice(0, 63));
    if (refused.length) this.o.refused?.(refused);
    return ok;
  }

  /** A person removed here leaves the older file too: an older image must not sign them in again. */
  private dropLegacy(name: string): void {
    const p = this.o.legacyPath;
    if (!p) return;
    const f = profileFile(p);
    const text = f.read();
    if (text === undefined) return;
    const list = JSON.parse(text) as LegacyEntry[];
    const left = list.filter((e) => e.name !== name);
    if (left.length === list.length) return;
    f.write(JSON.stringify(left, null, 2));
    try { this.seen = f.read() ?? this.seen; } catch { /* gone */ }
  }

  list(): Person[] { this.syncLegacy(); return this.o.store.list(); }

  get(name: string): Person | undefined { this.syncLegacy(); return this.o.store.get(name); }

  /** Add a person (or give one a new seed): the seed and its otpauth link, to show once (the command line). */
  add(name: string, roles: string[] = [], label = this.label, email?: string): { secret: string; uri: string } {
    if (!PERSON_NAME.test(name)) throw new Error('a user name: letters, digits, . _ -');
    if (email !== undefined && email !== '' && !validEmail(email)) throw new Error('not an e-mail address');
    const secret = base32(randomBytes(20));
    this.o.store.put({ name, secret, roles, ...(email !== undefined ? { email: email || null } : {}) });
    return { secret, uri: otpauthUri(label, name, secret) };
  }

  remove(name: string): boolean {
    const had = this.o.store.remove(name);
    this.dropLegacy(name);
    return had;
  }

  setRoles(name: string, roles: string[]): boolean { return this.o.store.setRoles(name, roles); }

  setEmail(name: string, email: string | null): boolean {
    if (email && !validEmail(email)) throw new Error('not an e-mail address');
    return this.o.store.setEmail(name, email || null);
  }

  /**
   * A one-time link for a person: a new seed (any earlier seed or link stops working), and a token that shows it once.
   * Only the token's hash is kept.
   */
  invite(name: string): { token: string; expires: number } {
    const p = this.o.store.get(name);
    if (!p) throw new Error(`no person ${name}`);
    this.o.store.put({ name, secret: base32(randomBytes(20)) });
    return this.o.store.invite(name, INVITE_TTL);
  }

  /** Open an invite once: the person's name, the otpauth link and the key. Burned whatever happens next. */
  redeem(token: string, label = this.label): { name: string; uri: string; secret: string } | { why: 'unknown' | 'expired' } {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return { why: 'unknown' };
    const t = this.o.store.takeInvite(token);
    if ('why' in t) return t;
    const secret = this.o.store.secret(t.name);
    return { name: t.name, uri: otpauthUri(label, t.name, secret), secret };
  }

  /** Check a code: one step either side, each step once, a lock after five misses in ten minutes. */
  verify(name: string, code: string): SignIn {
    this.syncLegacy();
    const s = this.o.store.signState(name);
    if (!s) return { ok: false, why: 'unknown' };
    const now = this.now();
    const fails = s.fails.filter((t) => t > now - 10 * 60_000);
    if (fails.length >= 5) return { ok: false, why: 'locked' };
    const secret = this.o.store.secret(name);
    const step = stepAt(now);
    const want = Buffer.from(String(code).trim());
    const hit = [step, step - 1, step + 1].find((x) => {
      const c = Buffer.from(totp(secret, x));
      return c.length === want.length && timingSafeEqual(c, want);
    });
    if (hit === undefined) {
      this.o.store.setSignState(name, { fails: [...fails, now] });
      return { ok: false, why: 'wrong' };
    }
    if (s.lastStep !== undefined && hit <= s.lastStep) return { ok: false, why: 'reused' };
    this.o.store.setSignState(name, { lastStep: hit, fails: [], signedIn: now });
    return { ok: true, name, roles: this.o.store.get(name)?.roles ?? [] };
  }
}
