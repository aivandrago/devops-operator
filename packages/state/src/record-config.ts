/**
 * The config's stores (ADR docs/adr/0001-store-record.md §2.3): the resource versions and settings
 * (ConfigStore), the people who sign in with a code (PeopleStore) and the credentials (ConnectionStore), on the same
 * tables kept in the store (record-db.ts, part config).
 *
 * Encrypted values stay encrypted under keys derived from the install's master key, the
 * same nonces, authenticated data and ciphertext; the store keeps the bytes as they are and never sees a key.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigStoreApi, ConfigInput, ConfigStatus, ConfigVersion } from './config.js';
import { ConnectionError, ConnectionStore, type Connection, type OpenedConnection } from './connections.js';
import { canonicalJson, sha256 } from './hash.js';
import { PeopleError, PeopleStore, type Person } from './people.js';
import { cmp, type RecTable, type RecordDb, type Row, type Tx } from './record-db.js';
import { RecordProfile, recordMode } from './record-profile.js';
import { CONFIG_SCHEMA } from './record-schema.js';
import { StateError } from './store.js';

function toVersion(r: Row): ConfigVersion {
  return {
    id: Number(r.id), kind: String(r.kind), workspace: String(r.workspace), name: String(r.name), version: Number(r.version),
    doc: JSON.parse(String(r.doc)) as Record<string, unknown>, hash: String(r.hash), by: String(r.by_whom), at: Number(r.at), why: String(r.why),
    status: String(r.status) as ConfigStatus, base: Number(r.base),
    ...(r.decided_by !== null && r.decided_by !== undefined ? { decidedBy: String(r.decided_by) } : {}),
    ...(r.decided_at !== null && r.decided_at !== undefined ? { decidedAt: Number(r.decided_at) } : {}),
    ...(r.comment !== null && r.comment !== undefined ? { comment: String(r.comment) } : {}),
    ...(r.file !== null && r.file !== undefined ? { file: String(r.file) } : {}),
    ...(Number(r.solo) === 1 ? { solo: true } : {}),
  };
}
const byId = (a: Row, b: Row) => Number(a.id) - Number(b.id);

/** The resource versions of a profile in the record (config.ts, the same rules: versions are never deleted). */
export class RecordConfigStore implements ConfigStoreApi {
  private readonly now: () => number;
  private readonly db: RecordDb;
  private readonly versions: RecTable;
  private readonly metaT: RecTable;
  private closed = false;

  constructor(readonly profile: RecordProfile, opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.db = profile.config;
    this.versions = this.db.t('versions');
    this.metaT = this.db.t('meta');
    const schema = Number(this.meta('schema') ?? 0);
    if (schema > CONFIG_SCHEMA) throw new StateError(`the config of this profile was written by a newer dop (schema ${schema}, this build knows ${CONFIG_SCHEMA})`, 'invalid');
    if (schema < CONFIG_SCHEMA && !this.db.readOnly) this.setMeta('schema', String(CONFIG_SCHEMA));
  }

  /** The record of the profile in `dir` (its data folder). */
  static open(dir: string, env: NodeJS.ProcessEnv = process.env, opts: { now?: () => number } = {}): RecordConfigStore {
    // the profile keeps its own clock: this one is the versions' (as ConfigStore's)
    const p = RecordProfile.open(dir, env);
    try { return new RecordConfigStore(p, opts); } catch (e) { p.release(); throw e; }
  }

  meta(key: string): string | undefined {
    const r = this.metaT.get(key);
    return r ? String(r.value) : undefined;
  }
  setMeta(key: string, value: string): void {
    this.db.tx((w) => {
      const r = this.metaT.get(key);
      if (r) w.update(this.metaT, r, { value }); else w.insert(this.metaT, { key, value });
    });
  }
  isEmpty(): boolean { return this.versions.all().length === 0; }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.profile.release();
  }
  batch<T>(fn: () => T): T { return this.db.tx(() => fn()); }

  private nextVersion(kind: string, ws: string, name: string): number {
    let v = 0;
    for (const r of this.of(kind, ws, name)) v = Math.max(v, Number(r.version));
    return v + 1;
  }
  private of(kind: string, ws: string, name: string): Row[] { return this.versions.where((r) => r.kind === kind && r.workspace === ws && r.name === name); }

  current(kind: string, workspace: string | undefined, name: string): ConfigVersion | undefined {
    const r = this.of(kind, workspace ?? '', name).find((x) => x.status === 'running');
    return r ? toVersion(r) : undefined;
  }
  running(): ConfigVersion[] { return this.versions.where((r) => r.status === 'running').sort(byId).map(toVersion); }
  pending(): ConfigVersion[] { return this.versions.where((r) => r.status === 'proposed').sort(byId).map(toVersion); }
  get(id: number): ConfigVersion | undefined {
    const r = this.versions.getId(id);
    return r ? toVersion(r) : undefined;
  }

  rewriteApiVersion(from: readonly string[], to: string, o: { dryRun?: boolean } = {}): { versions: number; rewritten: number } {
    const rows = [...this.versions.all()].sort(byId);
    const hits: { row: Row; doc: Record<string, unknown> }[] = [];
    for (const r of rows) {
      const doc = JSON.parse(String(r.doc)) as Record<string, unknown>;
      if (typeof doc.apiVersion === 'string' && from.includes(doc.apiVersion)) hits.push({ row: r, doc: { ...doc, apiVersion: to } });
    }
    if (o.dryRun || !hits.length) return { versions: rows.length, rewritten: hits.length };
    this.db.tx((w) => { for (const h of hits) w.update(this.versions, h.row, { doc: JSON.stringify(h.doc), hash: sha256(canonicalJson(h.doc)) }); });
    return { versions: rows.length, rewritten: hits.length };
  }

  history(kind: string, workspace: string | undefined, name: string): ConfigVersion[] {
    return this.of(kind, workspace ?? '', name).sort((a, b) => Number(a.version) - Number(b.version)).map(toVersion);
  }

  save(i: ConfigInput): ConfigVersion {
    return this.db.tx((w) => {
      const ws = i.workspace ?? '';
      const v = this.nextVersion(i.kind, ws, i.name);
      const file = i.file ?? this.current(i.kind, ws, i.name)?.file ?? null;
      for (const r of this.of(i.kind, ws, i.name)) if (r.status === 'running') w.update(this.versions, r, { status: 'superseded' });
      const r = w.insert(this.versions, { kind: i.kind, workspace: ws, name: i.name, version: v, doc: JSON.stringify(i.doc), hash: sha256(canonicalJson(i.doc)), by_whom: i.by, at: this.now(), why: i.why, status: 'running', file });
      return toVersion(r);
    });
  }

  propose(i: ConfigInput): ConfigVersion {
    return this.db.tx((w) => {
      const ws = i.workspace ?? '';
      const open = this.of(i.kind, ws, i.name).find((r) => r.status === 'proposed');
      if (open) throw new StateError(`${i.kind} ${i.name} already has a proposal waiting (#${open.id})`, 'conflict', { pending: Number(open.id) });
      const base = this.current(i.kind, ws, i.name)?.version ?? 0;
      const v = this.nextVersion(i.kind, ws, i.name);
      const file = i.file ?? this.current(i.kind, ws, i.name)?.file ?? null;
      const r = w.insert(this.versions, { kind: i.kind, workspace: ws, name: i.name, version: v, doc: JSON.stringify(i.doc), hash: sha256(canonicalJson(i.doc)), by_whom: i.by, at: this.now(), why: i.why, status: 'proposed', base, file });
      return toVersion(r);
    });
  }

  decide(id: number, by: string, decision: 'approved' | 'rejected', comment?: string, opts: { self?: boolean } = {}): ConfigVersion {
    return this.db.tx((w) => {
      const p = this.get(id);
      if (!p || p.status !== 'proposed') throw new StateError(`no proposal #${id} waits`, 'not-found');
      if (decision === 'approved') {
        if (p.by === by && !opts.self) throw new StateError(`${by} proposed #${id}: a second person approves it`, 'forbidden');
        if (opts.self && p.by !== by) throw new StateError(`#${id} was proposed by ${p.by}, not ${by}: approve it the usual way`, 'invalid');
        const cur = this.current(p.kind, p.workspace, p.name)?.version ?? 0;
        if (cur !== p.base) throw new StateError(`${p.kind} ${p.name} changed since #${id} was proposed (v${p.base} → v${cur}): propose again`, 'conflict');
        for (const r of this.of(p.kind, p.workspace, p.name)) if (r.status === 'running') w.update(this.versions, r, { status: 'superseded' });
      }
      w.update(this.versions, this.versions.getId(id)!, { status: decision === 'approved' ? 'running' : 'rejected', decided_by: by, decided_at: this.now(), comment: comment ?? null, solo: decision === 'approved' && opts.self ? 1 : null });
      return this.get(id)!;
    });
  }
}

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

/** The meta key of a person's roles seal, and the one that says every person of the workspace was sealed. */
export const rolesMacKey = (ws: string, name: string) => `people.roles-mac/${ws}/${name}`;
export const rolesSealedKey = (ws: string) => `people.roles-sealed/${ws}`;

/**
 * The people of a profile in the record (people.ts: the same seeds, keys and invites).
 *
 * Roles (owner 2026-12-31): the `roles` column is not inside the seed's authenticated data, so a direct edit of the
 * store could make anyone an approver. Each person's roles are bound to the workspace and name by an HMAC under a key
 * derived from the master key, kept in the config's meta (`people.roles-mac/<ws>/<name>`), written with every change.
 * Additive: the rows and their seeds are as before, so an older dop still reads them (a rollback). The first start
 * with the key seals the rows already there and marks the workspace sealed; from then on a person whose seal is
 * missing or does not match has no roles (fails closed) and shows `rolesUnsealed` until an admin sets them again.
 */
export class RecordPeopleStore extends PeopleStore {
  private readonly clock: () => number;
  private readonly people: RecTable;
  private readonly invites: RecTable;
  private readonly meta: RecTable;
  private readonly rdb: RecordDb;

  constructor(profile: RecordProfile, private readonly ws: string, private readonly master: (create: boolean) => Buffer | undefined, opts: { now?: () => number } = {}) {
    super();
    this.clock = opts.now ?? Date.now;
    this.rdb = profile.config;
    this.people = this.rdb.t('people');
    this.invites = this.rdb.t('people_invites');
    this.meta = this.rdb.t('meta');
  }

  /** The key of the roles seal, or undefined without the master key (then nothing is checked: nothing signs in either). */
  private macKey(): Buffer | undefined {
    let m: Buffer | undefined;
    try { m = this.master(false); } catch { return undefined; }
    if (!m || m.length !== 32) return undefined;
    return Buffer.from(hkdfSync('sha256', m, Buffer.alloc(0), `devops-operator/people/v1/roles-mac/${this.ws}`, 32));
  }
  private rolesMac(key: Buffer, name: string, roles: string): string {
    return createHmac('sha256', key).update(canonicalJson({ workspace: this.ws, name, roles: JSON.parse(roles) as unknown })).digest('base64url');
  }
  private metaGet(k: string): string | undefined { const r = this.meta.get(k); return r ? String(r.value) : undefined; }
  private metaSet(w: Tx, k: string, v: string): void {
    const r = this.meta.get(k);
    if (r) w.update(this.meta, r, { value: v }); else w.insert(this.meta, { key: k, value: v });
  }
  /** Seal one person's roles (inside a write). */
  private sealIn(w: Tx, key: Buffer | undefined, name: string, roles: string): void {
    if (key) this.metaSet(w, rolesMacKey(this.ws, name), this.rolesMac(key, name, roles));
  }

  /**
   * The first start with the key: every person of the workspace gets the seal of the roles they have now, and the
   * workspace is marked sealed. Nothing when it is sealed already, without the key, or for a read-only opener.
   */
  sealRoles(): { sealed: number } {
    const key = this.macKey();
    if (!key || this.rdb.readOnly || this.metaGet(rolesSealedKey(this.ws)) === '1') return { sealed: 0 };
    let n = 0;
    this.rdb.tx((w) => {
      for (const r of this.people.where((x) => x.workspace === this.ws)) { this.sealIn(w, key, String(r.name), String(r.roles)); n++; }
      this.metaSet(w, rolesSealedKey(this.ws), '1');
    });
    return { sealed: n };
  }

  /** The roles of a row, as they may be trusted: [] when the workspace is sealed and this row's seal is missing or wrong. */
  private trustedRoles(r: Row): { roles: string[]; unsealed?: true } {
    const roles = JSON.parse(String(r.roles)) as string[];
    const key = this.macKey();
    if (!key) return { roles };
    if (this.metaGet(rolesSealedKey(this.ws)) !== '1') {
      // not sealed yet: seal now (the first start with the key), then check as usual
      if (this.rdb.readOnly) return { roles };
      this.sealRoles();
    }
    const want = Buffer.from(this.rolesMac(key, String(r.name), String(r.roles)));
    const got = Buffer.from(this.metaGet(rolesMacKey(this.ws, String(r.name))) ?? '');
    if (got.length === want.length && timingSafeEqual(got, want)) return { roles };
    return { roles: [], unsealed: true };
  }

  private rKey(create: boolean): { key: Buffer; id: string } {
    const m = this.master(create);
    if (!m) throw new PeopleError('no-key', 'the key of the credential store is missing: the seeds of the people who sign in cannot be read');
    if (m.length !== 32) throw new PeopleError('wrong-key', 'the key of the credential store must be 32 bytes');
    const derive = (info: string, n: number) => Buffer.from(hkdfSync('sha256', m, Buffer.alloc(0), `devops-operator/people/v1/${info}/${this.ws}`, n));
    return { key: derive('key', 32), id: derive('id', 8).toString('hex') };
  }
  private rAad(name: string): Buffer { return Buffer.from(JSON.stringify({ workspace: this.ws, name })); }
  private rPerson(r: Row): Person {
    const now = this.clock();
    let inv: number | undefined;
    for (const x of this.invites.all()) if (x.workspace === this.ws && x.name === r.name && Number(x.expires) > now) inv = Math.max(inv ?? -Infinity, Number(x.expires));
    const t = this.trustedRoles(r);
    return {
      name: String(r.name), roles: t.roles, ...(t.unsealed ? { rolesUnsealed: true } : {}), created: Number(r.created), seeded: Number(r.seeded),
      ...(r.email ? { email: String(r.email) } : {}), ...(r.last_signin !== null && r.last_signin !== undefined ? { lastSignIn: Number(r.last_signin) } : {}),
      ...(inv !== undefined ? { invite: inv } : {}),
    };
  }
  private rRow(name: string): Row | undefined { return this.people.get(this.ws, name); }

  override list(): Person[] { return this.people.where((r) => r.workspace === this.ws).sort((a, b) => cmp(a.name!, b.name!)).map((r) => this.rPerson(r)); }
  override get(name: string): Person | undefined { const r = this.rRow(name); return r ? this.rPerson(r) : undefined; }

  override put(i: { name: string; secret: string; roles?: string[]; email?: string | null; created?: number; seeded?: number }): Person {
    const { key, id } = this.rKey(true);
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(this.rAad(i.name));
    const data = Buffer.concat([c.update(i.secret, 'utf8'), c.final(), c.getAuthTag()]);
    const at = this.clock();
    const mk = this.macKey();
    // roles kept from before only when they are trusted (a broken seal is not carried into a new one); read before the
    // write, which may seal the workspace first
    const before = this.rRow(i.name);
    const kept = before ? this.trustedRoles(before).roles : [];
    this.rdb.tx((w) => {
      const old = this.rRow(i.name);
      const roles = i.roles ?? (old ? kept : []);
      const email = i.email === undefined ? (old?.email ?? null) : i.email;
      const set = { roles: JSON.stringify(roles), email, key_id: id, nonce, data, seeded: i.seeded ?? at, last_step: null, fails: '[]' };
      if (old) w.update(this.people, old, set);
      else w.insert(this.people, { workspace: this.ws, name: i.name, ...set, created: i.created ?? at, last_signin: null });
      this.sealIn(w, mk, i.name, set.roles);
    });
    return this.get(i.name)!;
  }

  private rSet(name: string, set: Record<string, unknown>): boolean {
    return this.rdb.tx((w) => { const r = this.rRow(name); if (!r) return false; w.update(this.people, r, set); return true; });
  }
  override setRoles(name: string, roles: string[]): boolean {
    const mk = this.macKey();
    if (!mk && this.metaGet(rolesSealedKey(this.ws)) === '1') throw new PeopleError('no-key', 'the key of the credential store is missing: roles cannot be sealed');
    return this.rdb.tx((w) => {
      const r = this.rRow(name);
      if (!r) return false;
      const v = JSON.stringify(roles);
      w.update(this.people, r, { roles: v });
      this.sealIn(w, mk, name, v);
      return true;
    });
  }
  override setEmail(name: string, email: string | null): boolean { return this.rSet(name, { email }); }

  override remove(name: string): boolean {
    return this.rdb.tx((w) => {
      for (const x of this.invites.all()) if (x.workspace === this.ws && x.name === name) w.delete(this.invites, x);
      const m = this.meta.get(rolesMacKey(this.ws, name));
      if (m) w.delete(this.meta, m);
      const r = this.rRow(name);
      return r ? w.delete(this.people, r) : false;
    });
  }

  override secret(name: string): string {
    const r = this.rRow(name);
    if (!r) throw new PeopleError('not-found', `no person "${name}" here`);
    const { key, id } = this.rKey(false);
    if (r.key_id !== id) throw new PeopleError('wrong-key', `the seed of ${name} was encrypted with another key`);
    const data = Buffer.from(r.data as Uint8Array);
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(r.nonce as Uint8Array));
      d.setAAD(this.rAad(name));
      d.setAuthTag(data.subarray(-16));
      return Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString('utf8');
    } catch {
      throw new PeopleError('damaged', `the seed of ${name} does not decrypt: the row was changed outside devops-operator; add the person again`);
    }
  }

  override signState(name: string): { lastStep?: number; fails: number[] } | undefined {
    const r = this.rRow(name);
    if (!r) return undefined;
    return { ...(r.last_step !== null && r.last_step !== undefined ? { lastStep: Number(r.last_step) } : {}), fails: JSON.parse(String(r.fails)) as number[] };
  }
  override setSignState(name: string, s: { lastStep?: number; fails: number[]; signedIn?: number }): void {
    this.rdb.tx((w) => {
      const r = this.rRow(name);
      if (!r) return;
      w.update(this.people, r, { last_step: s.lastStep ?? r.last_step, fails: JSON.stringify(s.fails), last_signin: s.signedIn ?? r.last_signin });
    });
  }

  override invite(name: string, ttlMs: number): { token: string; expires: number } {
    const token = randomBytes(32).toString('base64url');
    const expires = this.clock() + ttlMs;
    this.rdb.tx((w) => {
      for (const x of this.invites.all()) if (x.workspace === this.ws && x.name === name) w.delete(this.invites, x);
      w.insert(this.invites, { hash: hashOf(token), workspace: this.ws, name, created: this.clock(), expires });
    });
    return { token, expires };
  }
  override takeInvite(token: string): { name: string } | { why: 'unknown' | 'expired' } {
    const h = hashOf(token);
    const r = this.invites.get(h);
    if (!r || r.workspace !== this.ws) return { why: 'unknown' };
    this.rdb.tx((w) => { w.delete(this.invites, r); });
    if (Number(r.expires) <= this.clock()) return { why: 'expired' };
    if (!this.rRow(String(r.name))) return { why: 'unknown' };
    return { name: String(r.name) };
  }
}

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The credentials of a profile in the record (connections.ts: the same keys, nonces and authenticated data). */
export class RecordConnectionStore extends ConnectionStore {
  private readonly clock: () => number;
  private readonly conns: RecTable;
  private readonly rdb: RecordDb;

  constructor(profile: RecordProfile, private readonly ws: string, private readonly master: (create: boolean) => Buffer | undefined, opts: { now?: () => number } = {}) {
    super();
    this.clock = opts.now ?? Date.now;
    this.rdb = profile.config;
    this.conns = this.rdb.t('connections');
  }

  private rKey(create: boolean): { key: Buffer; id: string } {
    const m = this.master(create);
    if (!m) throw new ConnectionError('no-key', 'the key of the credential store is missing: restore it from where you keep it, or enter the credentials again');
    if (m.length !== 32) throw new ConnectionError('wrong-key', 'the key of the credential store must be 32 bytes');
    const derive = (info: string, n: number) => Buffer.from(hkdfSync('sha256', m, Buffer.alloc(0), `devops-operator/connections/v1/${info}/${this.ws}`, n));
    return { key: derive('key', 32), id: derive('id', 8).toString('hex') };
  }
  private rAad(name: string, provider: string, version: number, pub: Record<string, string>): Buffer {
    return Buffer.from(canonicalJson({ workspace: this.ws, name, provider, version, public: pub }));
  }
  private rConn(r: Row): Connection {
    return {
      name: String(r.name), provider: String(r.provider), public: JSON.parse(String(r.public)) as Record<string, string>,
      secretFields: JSON.parse(String(r.secret_fields)) as string[], version: Number(r.version),
      createdBy: String(r.created_by), createdAt: Number(r.created_at), updatedBy: String(r.updated_by), updatedAt: Number(r.updated_at),
      ...(r.test_at !== null ? { test: { ok: Number(r.test_ok) === 1, at: Number(r.test_at), note: String(r.test_note ?? '') } } : {}),
    };
  }

  override list(): Connection[] { return [...this.conns.all()].sort((a, b) => cmp(a.name!, b.name!)).map((r) => this.rConn(r)); }
  override get(name: string): Connection | undefined { const r = this.conns.get(name); return r ? this.rConn(r) : undefined; }

  override put(i: { name: string; provider: string; public: Record<string, string>; secret: Record<string, string>; by: string }): Connection {
    if (!NAME.test(i.name)) throw new ConnectionError('bad-name', 'a connection name is lower case letters, digits and dashes');
    const rows = this.conns.all();
    const { key, id } = this.rKey(rows.length === 0);
    if (rows.some((r) => r.key_id !== id)) throw new ConnectionError('wrong-key', 'the stored credentials were encrypted with another key: restore that key, or delete those connections first');
    const old = this.conns.get(i.name);
    const version = old ? Number(old.version) + 1 : 1;
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(this.rAad(i.name, i.provider, version, i.public));
    const data = Buffer.concat([c.update(JSON.stringify(i.secret), 'utf8'), c.final(), c.getAuthTag()]);
    const at = this.clock();
    const set = { provider: i.provider, public: canonicalJson(i.public), secret_fields: JSON.stringify(Object.keys(i.secret).sort()), version, key_id: id, nonce, data, updated_by: i.by, updated_at: at, test_ok: null, test_at: null, test_note: null };
    this.rdb.tx((w) => {
      if (old) w.update(this.conns, old, set);
      else w.insert(this.conns, { name: i.name, ...set, created_by: i.by, created_at: at });
    });
    return this.get(i.name)!;
  }

  override open(name: string): OpenedConnection {
    const r = this.conns.get(name);
    if (!r) throw new ConnectionError('not-found', `no connection "${name}" in workspace ${this.ws}`);
    const { key, id } = this.rKey(false);
    if (r.key_id !== id) throw new ConnectionError('wrong-key', `connection ${name} was encrypted with another key`);
    const c = this.rConn(r);
    const data = Buffer.from(r.data as Uint8Array);
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(r.nonce as Uint8Array));
      d.setAAD(this.rAad(c.name, c.provider, c.version, c.public));
      d.setAuthTag(data.subarray(-16));
      const text = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString('utf8');
      return { ...c, secret: JSON.parse(text) as Record<string, string> };
    } catch {
      throw new ConnectionError('damaged', `connection ${name} does not decrypt: the row was changed outside devops-operator; enter it again`);
    }
  }

  override recordTest(name: string, version: number, ok: boolean, note: string): void {
    this.rdb.tx((w) => {
      const r = this.conns.get(name);
      if (r && Number(r.version) === version) w.update(this.conns, r, { test_ok: ok ? 1 : 0, test_at: this.clock(), test_note: note.slice(0, 300) });
    });
  }
  override remove(name: string): boolean {
    return this.rdb.tx((w) => { const r = this.conns.get(name); return r ? w.delete(this.conns, r) : false; });
  }
}

// ---------------------------------------------------------------- composition
/** The config store of a profile: the config part of its record. */
export function openProfileConfig(dataDir: string, workspace: string, opts: { now?: () => number; env?: NodeJS.ProcessEnv } = {}): RecordConfigStore {
  if (!/^[a-z0-9-]+$/.test(workspace)) throw new StateError(`bad workspace name "${workspace}"`, 'invalid');
  return RecordConfigStore.open(join(dataDir, workspace), opts.env ?? process.env, opts.now ? { now: opts.now } : {});
}

/** Does the profile in `dir` have its data: the store's files (embedded), or its folder (the cluster keeps the records). */
export function profileDataExists(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return existsSync(recordMode(env) === 'kurwa' ? dir : join(dir, 'kurwa'));
}

const recordOf = (config: ConfigStoreApi): RecordProfile => {
  if (config instanceof RecordConfigStore) return config.profile;
  throw new StateError('this config store is not a profile\'s record', 'invalid');
};
/** The people store beside a config store (the same record). */
export function peopleStoreFor(config: ConfigStoreApi, workspace: string, masterKey: (create: boolean) => Buffer | undefined, opts: { now?: () => number } = {}): PeopleStore {
  return new RecordPeopleStore(recordOf(config), workspace, masterKey, opts);
}
/** The credential store beside a config store (the same record). */
export function connectionStoreFor(config: ConfigStoreApi, workspace: string, masterKey: (create: boolean) => Buffer | undefined, opts: { now?: () => number } = {}): ConnectionStore {
  return new RecordConnectionStore(recordOf(config), workspace, masterKey, opts);
}
