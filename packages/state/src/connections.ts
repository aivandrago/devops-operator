/**
 * The credential store of one work profile (SPEC §9.1.5): a table in the profile's own `config.db`.
 *
 * - Secret fields are encrypted with AES-256-GCM under a key derived for this workspace from the install's master key.
 *   The master key is never in the database or its folder, so a copy or a backup of the database opens nothing.
 * - The name, provider, version and the public fields (a site, a host) are authenticated with the secret: a row moved
 *   to another profile, or a secret whose site was changed behind its back, does not decrypt.
 * - Listing never decrypts. `open` is the only way to a secret, and only core calls it.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from './hash.js';

export interface Connection {
  name: string;
  provider: string;
  /** Not secret: shown in the dashboard (site, host, account name). */
  public: Record<string, string>;
  /** Names of the secret fields that are stored; never their values. */
  secretFields: string[];
  version: number;
  createdBy: string;
  createdAt: number;
  updatedBy: string;
  updatedAt: number;
  test?: { ok: boolean; at: number; note: string };
}

export interface OpenedConnection extends Connection { secret: Record<string, string> }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS connections (
  name TEXT PRIMARY KEY, provider TEXT NOT NULL, public TEXT NOT NULL, secret_fields TEXT NOT NULL, version INTEGER NOT NULL,
  key_id TEXT NOT NULL, nonce BLOB NOT NULL, data BLOB NOT NULL,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
  test_ok INTEGER, test_at INTEGER, test_note TEXT
) WITHOUT ROWID;
`;

type Row = Record<string, string | number | null | Uint8Array>;
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export class ConnectionError extends Error {
  constructor(readonly code: 'no-key' | 'wrong-key' | 'not-found' | 'damaged' | 'bad-name', message: string) {
    super(message);
    this.name = 'ConnectionError';
  }
}

export class ConnectionStore {
  private readonly now: () => number;

  /** `masterKey` gives the 32-byte key; `create` is true when a new one may be made (the first secret of the install). */
  constructor(private readonly db: DatabaseSync, private readonly workspace: string, private readonly masterKey: (create: boolean) => Buffer | undefined, opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    // deleted and replaced ciphertext is overwritten in the file, not left in free pages
    db.exec('PRAGMA secure_delete = ON;');
    db.exec(SCHEMA);
  }

  private key(create: boolean): { key: Buffer; id: string } {
    const m = this.masterKey(create);
    if (!m) throw new ConnectionError('no-key', 'the key of the credential store is missing: restore it from where you keep it, or enter the credentials again');
    if (m.length !== 32) throw new ConnectionError('wrong-key', 'the key of the credential store must be 32 bytes');
    const derive = (info: string, n: number) => Buffer.from(hkdfSync('sha256', m, Buffer.alloc(0), `devops-operator/connections/v1/${info}/${this.workspace}`, n));
    return { key: derive('key', 32), id: derive('id', 8).toString('hex') };
  }

  private aad(name: string, provider: string, version: number, pub: Record<string, string>): Buffer {
    return Buffer.from(canonicalJson({ workspace: this.workspace, name, provider, version, public: pub }));
  }

  private toConnection(r: Row): Connection {
    return {
      name: String(r.name), provider: String(r.provider), public: JSON.parse(String(r.public)) as Record<string, string>,
      secretFields: JSON.parse(String(r.secret_fields)) as string[], version: Number(r.version),
      createdBy: String(r.created_by), createdAt: Number(r.created_at), updatedBy: String(r.updated_by), updatedAt: Number(r.updated_at),
      ...(r.test_at !== null ? { test: { ok: Number(r.test_ok) === 1, at: Number(r.test_at), note: String(r.test_note ?? '') } } : {}),
    };
  }

  private row(name: string): Row | undefined {
    return this.db.prepare('SELECT * FROM connections WHERE name = ?').get(name) as Row | undefined;
  }

  list(): Connection[] {
    return (this.db.prepare('SELECT * FROM connections ORDER BY name').all() as Row[]).map((r) => this.toConnection(r));
  }

  get(name: string): Connection | undefined {
    const r = this.row(name);
    return r ? this.toConnection(r) : undefined;
  }

  /** Store or replace a connection. A replacement always brings every secret field again. */
  put(i: { name: string; provider: string; public: Record<string, string>; secret: Record<string, string>; by: string }): Connection {
    if (!NAME.test(i.name)) throw new ConnectionError('bad-name', 'a connection name is lower case letters, digits and dashes');
    const rows = this.db.prepare('SELECT key_id FROM connections').all() as Row[];
    const { key, id } = this.key(rows.length === 0);
    // never mix keys in one database: the older rows would look damaged later
    if (rows.some((r) => r.key_id !== id)) throw new ConnectionError('wrong-key', 'the stored credentials were encrypted with another key: restore that key, or delete those connections first');
    const old = this.row(i.name);
    const version = old ? Number(old.version) + 1 : 1;
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(this.aad(i.name, i.provider, version, i.public));
    const data = Buffer.concat([c.update(JSON.stringify(i.secret), 'utf8'), c.final(), c.getAuthTag()]);
    const at = this.now();
    this.db.prepare(`INSERT INTO connections (name, provider, public, secret_fields, version, key_id, nonce, data, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET provider = excluded.provider, public = excluded.public, secret_fields = excluded.secret_fields, version = excluded.version,
        key_id = excluded.key_id, nonce = excluded.nonce, data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at,
        test_ok = NULL, test_at = NULL, test_note = NULL`)
      .run(i.name, i.provider, canonicalJson(i.public), JSON.stringify(Object.keys(i.secret).sort()), version, id, nonce, data, i.by, at, i.by, at);
    return this.get(i.name)!;
  }

  /** Decrypt one connection. */
  open(name: string): OpenedConnection {
    const r = this.row(name);
    if (!r) throw new ConnectionError('not-found', `no connection "${name}" in workspace ${this.workspace}`);
    const { key, id } = this.key(false);
    if (r.key_id !== id) throw new ConnectionError('wrong-key', `connection ${name} was encrypted with another key`);
    const c = this.toConnection(r);
    const data = Buffer.from(r.data as Uint8Array);
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(r.nonce as Uint8Array));
      d.setAAD(this.aad(c.name, c.provider, c.version, c.public));
      d.setAuthTag(data.subarray(-16));
      const text = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString('utf8');
      return { ...c, secret: JSON.parse(text) as Record<string, string> };
    } catch {
      throw new ConnectionError('damaged', `connection ${name} does not decrypt: the row was changed outside devops-operator; enter it again`);
    }
  }

  /** The result of a connection test, if the connection is still the version that was tested. */
  recordTest(name: string, version: number, ok: boolean, note: string): void {
    this.db.prepare('UPDATE connections SET test_ok = ?, test_at = ?, test_note = ? WHERE name = ? AND version = ?').run(ok ? 1 : 0, this.now(), note.slice(0, 300), name, version);
  }

  remove(name: string): boolean {
    return Number(this.db.prepare('DELETE FROM connections WHERE name = ?').run(name).changes) > 0;
  }
}
