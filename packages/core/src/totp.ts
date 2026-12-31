/**
 * Sign-in with a one-time code (SPEC §11): TOTP as in RFC 6238 (SHA-1, 30 s, 6 digits), which every authenticator
 * app reads from an otpauth:// link.
 *
 * - The seed is shown once when the user is made and kept only in a 600 file on the core host.
 * - A code is accepted for the current step and one step either side (clock drift), and each step only once.
 * - Five wrong codes in ten minutes lock the name for ten minutes.
 */
import { sealKey, sealMac, type FileSeal } from './file-seal.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { profileFile } from '@devops-operator/state';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function unbase32(s: string): Buffer {
  const clean = s.replace(/=+$/, '').toUpperCase().replace(/\s/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error('not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** The code for one 30-second step. */
export function totp(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', unbase32(secret)).update(msg).digest();
  const off = mac[mac.length - 1]! & 15;
  const n = (mac.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return String(n).padStart(6, '0');
}

export const stepAt = (ms: number) => Math.floor(ms / 30_000);

interface UserEntry { name: string; secret: string; roles?: string[]; created: number; lastStep?: number; fails?: number[]; mac?: string }

/** What an entry of api-users.json is sealed over (file-seal.ts): who, their seed, their roles, when. */
export const userSealFields = (e: { name: string; secret: string; roles?: string[]; created: number }) => ({ name: e.name, secret: e.secret, roles: e.roles ?? [], created: e.created });

export type SignIn = { ok: true; name: string; roles: string[] } | { ok: false; why: 'unknown' | 'wrong' | 'reused' | 'locked' };

/** People who sign in to the dashboard with a code; stored with their seed in a 600 file. */
export class ApiUsers {
  /**
   * `seal` (owner 2026-12-31): once serve has marked the file sealed, an entry added here carries its seal, which needs
   * the store key (--store-key or DOP_STORE_KEY_FILE); before that it is added as it is and serve seals it at its start.
   */
  constructor(private readonly path: string, private readonly now: () => number = Date.now, private readonly seal?: FileSeal) {}

  // on disk, or in the profile's record in the record mode (profile-files.ts)
  private read(): UserEntry[] {
    const t = profileFile(this.path).read();
    return t === undefined ? [] : (JSON.parse(t) as UserEntry[]);
  }

  private write(list: UserEntry[]): void {
    profileFile(this.path).write(JSON.stringify(list, null, 2));
  }

  /** A new user (or a new seed for one): returns the seed and the otpauth link, shown once. */
  add(name: string, roles: string[] = [], label = 'devops-operator'): { secret: string; uri: string } {
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(name)) throw new Error('a user name: letters, digits, . _ -');
    const secret = base32(randomBytes(20));
    const list = this.read().filter((e) => e.name !== name);
    const e: UserEntry = { name, secret, ...(roles.length ? { roles } : {}), created: this.now() };
    const sealed = !!this.seal?.sealed();
    const key = sealed ? sealKey(this.seal, 'api-users', this.path) : undefined;
    if (sealed && !key) throw new Error('the people file of this profile is sealed and the key of the credential store is missing: give --store-key or DOP_STORE_KEY_FILE');
    list.push(key ? { ...e, mac: sealMac(key, userSealFields(e)) } : e);
    this.write(list);
    const account = encodeURIComponent(`${label}:${name}`);
    return { secret, uri: `otpauth://totp/${account}?secret=${secret}&issuer=${encodeURIComponent(label)}&algorithm=SHA1&digits=6&period=30` };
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

  /** Check a code: one step either side, each step once, a lock after five misses in ten minutes. */
  verify(name: string, code: string): SignIn {
    const list = this.read();
    const u = list.find((e) => e.name === name);
    if (!u) return { ok: false, why: 'unknown' };
    const now = this.now();
    const fails = (u.fails ?? []).filter((t) => t > now - 10 * 60_000);
    if (fails.length >= 5) return { ok: false, why: 'locked' };
    const step = stepAt(now);
    const want = Buffer.from(String(code).trim());
    const hit = [step, step - 1, step + 1].find((s) => {
      const c = Buffer.from(totp(u.secret, s));
      return c.length === want.length && timingSafeEqual(c, want);
    });
    if (hit === undefined) {
      u.fails = [...fails, now];
      this.write(list);
      return { ok: false, why: 'wrong' };
    }
    if (u.lastStep !== undefined && hit <= u.lastStep) return { ok: false, why: 'reused' };
    u.lastStep = hit;
    u.fails = [];
    this.write(list);
    return { ok: true, name: u.name, roles: u.roles ?? [] };
  }
}
