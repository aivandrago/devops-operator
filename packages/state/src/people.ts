/**
 * The people of one work profile who sign in with a one-time code (SPEC §11): a table in the profile's own `config.db`,
 * next to the credential store, and like it encrypted at rest.
 *
 * - The TOTP seed is encrypted with AES-256-GCM under a key derived for this workspace from the install's master key
 *   (the key of the credential store). The name is authenticated with it: a seed moved to another person does not open.
 * - Nothing here returns a seed except `secret`, which only the sign-in check and a one-time invite call.
 * - An invite is kept as the SHA-256 of its token, with its expiry; taking it burns it.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface Person {
  name: string;
  roles: string[];
  email?: string;
  created: number;
  lastSignIn?: number;
  /** An invite that is not taken yet: until when it works. */
  invite?: number;
  /** When the seed was made: a newer one in the older file replaces it. */
  seeded: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS people (
  workspace TEXT NOT NULL, name TEXT NOT NULL, roles TEXT NOT NULL, email TEXT,
  key_id TEXT NOT NULL, nonce BLOB NOT NULL, data BLOB NOT NULL,
  created INTEGER NOT NULL, seeded INTEGER NOT NULL, last_signin INTEGER, last_step INTEGER, fails TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (workspace, name)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS people_invites (
  hash TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL
) WITHOUT ROWID;
`;

type Row = Record<string, string | number | null | Uint8Array>;

export class PeopleError extends Error {
  constructor(readonly code: 'no-key' | 'wrong-key' | 'not-found' | 'damaged', message: string) {
    super(message);
    this.name = 'PeopleError';
  }
}

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

export class PeopleStore {
  private readonly now: () => number;

  /** `masterKey` gives the 32-byte key of the credential store; `create` is true when a new one may be made. */
  constructor(private readonly db: DatabaseSync, private readonly workspace: string, private readonly masterKey: (create: boolean) => Buffer | undefined, opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    db.exec('PRAGMA secure_delete = ON;');
    db.exec(SCHEMA);
  }

  private key(create: boolean): { key: Buffer; id: string } {
    const m = this.masterKey(create);
    if (!m) throw new PeopleError('no-key', 'the key of the credential store is missing: the seeds of the people who sign in cannot be read');
    if (m.length !== 32) throw new PeopleError('wrong-key', 'the key of the credential store must be 32 bytes');
    const derive = (info: string, n: number) => Buffer.from(hkdfSync('sha256', m, Buffer.alloc(0), `devops-operator/people/v1/${info}/${this.workspace}`, n));
    return { key: derive('key', 32), id: derive('id', 8).toString('hex') };
  }

  private aad(name: string): Buffer { return Buffer.from(JSON.stringify({ workspace: this.workspace, name })); }

  private toPerson(r: Row): Person {
    const inv = this.db.prepare('SELECT MAX(expires) AS e FROM people_invites WHERE workspace = ? AND name = ? AND expires > ?').get(this.workspace, String(r.name), this.now()) as Row | undefined;
    return {
      name: String(r.name), roles: JSON.parse(String(r.roles)) as string[], created: Number(r.created), seeded: Number(r.seeded),
      ...(r.email ? { email: String(r.email) } : {}), ...(r.last_signin !== null && r.last_signin !== undefined ? { lastSignIn: Number(r.last_signin) } : {}),
      ...(inv && inv.e !== null && inv.e !== undefined ? { invite: Number(inv.e) } : {}),
    };
  }

  private row(name: string): Row | undefined {
    return this.db.prepare('SELECT * FROM people WHERE workspace = ? AND name = ?').get(this.workspace, name) as Row | undefined;
  }

  list(): Person[] {
    return (this.db.prepare('SELECT * FROM people WHERE workspace = ? ORDER BY name').all(this.workspace) as Row[]).map((r) => this.toPerson(r));
  }

  get(name: string): Person | undefined {
    const r = this.row(name);
    return r ? this.toPerson(r) : undefined;
  }

  /** Add a person, or give one a new seed (their sign-in state starts again). Roles and e-mail are kept unless given. */
  put(i: { name: string; secret: string; roles?: string[]; email?: string | null; created?: number; seeded?: number }): Person {
    const { key, id } = this.key(true);
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(this.aad(i.name));
    const data = Buffer.concat([c.update(i.secret, 'utf8'), c.final(), c.getAuthTag()]);
    const old = this.row(i.name);
    const roles = i.roles ?? (old ? (JSON.parse(String(old.roles)) as string[]) : []);
    const email = i.email === undefined ? (old?.email ?? null) : i.email;
    const at = this.now();
    this.db.prepare(`INSERT INTO people (workspace, name, roles, email, key_id, nonce, data, created, seeded, last_signin, last_step, fails) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]')
      ON CONFLICT (workspace, name) DO UPDATE SET roles = excluded.roles, email = excluded.email, key_id = excluded.key_id, nonce = excluded.nonce, data = excluded.data, seeded = excluded.seeded, last_step = NULL, fails = '[]'`)
      .run(this.workspace, i.name, JSON.stringify(roles), email, id, nonce, data, i.created ?? at, i.seeded ?? at);
    return this.get(i.name)!;
  }

  setRoles(name: string, roles: string[]): boolean {
    return Number(this.db.prepare('UPDATE people SET roles = ? WHERE workspace = ? AND name = ?').run(JSON.stringify(roles), this.workspace, name).changes) > 0;
  }

  setEmail(name: string, email: string | null): boolean {
    return Number(this.db.prepare('UPDATE people SET email = ? WHERE workspace = ? AND name = ?').run(email, this.workspace, name).changes) > 0;
  }

  remove(name: string): boolean {
    this.db.prepare('DELETE FROM people_invites WHERE workspace = ? AND name = ?').run(this.workspace, name);
    return Number(this.db.prepare('DELETE FROM people WHERE workspace = ? AND name = ?').run(this.workspace, name).changes) > 0;
  }

  /** The seed, decrypted: for the sign-in check and a one-time invite only. */
  secret(name: string): string {
    const r = this.row(name);
    if (!r) throw new PeopleError('not-found', `no person "${name}" here`);
    const { key, id } = this.key(false);
    if (r.key_id !== id) throw new PeopleError('wrong-key', `the seed of ${name} was encrypted with another key`);
    const data = Buffer.from(r.data as Uint8Array);
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(r.nonce as Uint8Array));
      d.setAAD(this.aad(name));
      d.setAuthTag(data.subarray(-16));
      return Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString('utf8');
    } catch {
      throw new PeopleError('damaged', `the seed of ${name} does not decrypt: the row was changed outside devops-operator; add the person again`);
    }
  }

  /** The sign-in state of a person: the last code step used and recent misses. */
  signState(name: string): { lastStep?: number; fails: number[] } | undefined {
    const r = this.row(name);
    if (!r) return undefined;
    return { ...(r.last_step !== null && r.last_step !== undefined ? { lastStep: Number(r.last_step) } : {}), fails: JSON.parse(String(r.fails)) as number[] };
  }

  setSignState(name: string, s: { lastStep?: number; fails: number[]; signedIn?: number }): void {
    this.db.prepare('UPDATE people SET last_step = COALESCE(?, last_step), fails = ?, last_signin = COALESCE(?, last_signin) WHERE workspace = ? AND name = ?')
      .run(s.lastStep ?? null, JSON.stringify(s.fails), s.signedIn ?? null, this.workspace, name);
  }

  /** A new invite for a person: every earlier one stops working. Returns the token, kept here only as its hash. */
  invite(name: string, ttlMs: number): { token: string; expires: number } {
    const token = randomBytes(32).toString('base64url');
    const expires = this.now() + ttlMs;
    this.db.prepare('DELETE FROM people_invites WHERE workspace = ? AND name = ?').run(this.workspace, name);
    this.db.prepare('INSERT INTO people_invites (hash, workspace, name, created, expires) VALUES (?, ?, ?, ?, ?)').run(hashOf(token), this.workspace, name, this.now(), expires);
    return { token, expires };
  }

  /** Take an invite once: the person it is for, or why not. It is gone after this, used or not. */
  takeInvite(token: string): { name: string } | { why: 'unknown' | 'expired' } {
    const h = hashOf(token);
    const r = this.db.prepare('SELECT * FROM people_invites WHERE hash = ? AND workspace = ?').get(h, this.workspace) as Row | undefined;
    if (!r) return { why: 'unknown' };
    this.db.prepare('DELETE FROM people_invites WHERE hash = ?').run(h);
    if (Number(r.expires) <= this.now()) return { why: 'expired' };
    if (!this.row(String(r.name))) return { why: 'unknown' };
    return { name: String(r.name) };
  }
}
