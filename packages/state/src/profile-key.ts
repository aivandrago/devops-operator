/**
 * A key of its own for each profile (owner 2026-12-31, issue 574): the secrets, seals and MACs of a profile derive from
 * a random 32-byte profile key, not straight from the install's master key, so the master key and one profile's store
 * do not open another profile, and an entry copied from one profile to another does not decrypt or verify there.
 *
 * - Kept in the profile's own config meta, wrapped (AES-256-GCM) under a key derived from the master key, with the
 *   profile's immutable id (random, made with the first key; a rename keeps it) as the authenticated data.
 * - What the stores derive from (`effective`): HKDF(profile key, info devops-operator/profile/v1/<profile id>). The
 *   connections and people stores, the roles seal and the seals of the profile's files (tokens, api-users.json) take
 *   it where they took the master key; their own derivations (with the profile's name) are as before.
 * - Before a profile has its key the master key is what they derive from, as before this version.
 *
 * Migration and rotation (`moveProfileKey`): one atomic write of the profile's config record re-encrypts every stored
 * connection (the person's own sign-ins too) and every seed of a person, re-seals the roles of those whose seal held,
 * and puts the new wrapped key, the old one (`profile.key.prev`) and the state `files` in the meta. Nothing is
 * changed if it stops before that write. The profile's sealed files (records of their own) are then sealed again
 * (core: profile-key-files.ts), entry by entry from the old key; `finishFiles` drops the old key and sets `ready`.
 * A start that finds `files` does that part again: an entry that holds under the new key already is kept.
 *
 * `toMaster` is the way back for a rollback to a build before this one without restoring the store: everything is
 * encrypted under the master key again and the profile key is dropped.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './hash.js';
import type { RecordDb, Row, Tx } from './record-db.js';
import { RecordConfigStore, rolesMacKey, rolesSealedKey } from './record-config.js';
import type { ConfigStoreApi } from './config.js';

export const PROFILE_ID_META = 'profile.id';
export const PROFILE_KEY_META = 'profile.key';
export const PROFILE_KEY_PREV_META = 'profile.key.prev';
export const PROFILE_KEY_STATE_META = 'profile.key.state';

type Master = (create: boolean) => Buffer | undefined;
interface Meta { meta(k: string): string | undefined }
interface Wrapped { v: 1; id: string; nonce: string; data: string; at: number }

const hkdf = (k: Buffer, info: string) => Buffer.from(hkdfSync('sha256', k, Buffer.alloc(0), info, 32));
const wrapKeyOf = (master: Buffer) => hkdf(master, 'devops-operator/profile-key-wrap/v1');
/** What a profile's stores derive from, given its key and id. */
export const effectiveOf = (profileKey: Buffer, id: string) => hkdf(profileKey, `devops-operator/profile/v1/${id}`);

function wrap(master: Buffer, id: string, key: Buffer, at: number): string {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', wrapKeyOf(master), nonce);
  c.setAAD(Buffer.from(canonicalJson({ profile: id })));
  const data = Buffer.concat([c.update(key), c.final(), c.getAuthTag()]);
  return JSON.stringify({ v: 1, id, nonce: nonce.toString('base64'), data: data.toString('base64'), at } satisfies Wrapped);
}

function unwrap(master: Buffer, text: string): { id: string; key: Buffer } {
  const w = JSON.parse(text) as Wrapped;
  const data = Buffer.from(w.data, 'base64');
  try {
    const d = createDecipheriv('aes-256-gcm', wrapKeyOf(master), Buffer.from(w.nonce, 'base64'));
    d.setAAD(Buffer.from(canonicalJson({ profile: w.id })));
    d.setAuthTag(data.subarray(-16));
    return { id: w.id, key: Buffer.concat([d.update(data.subarray(0, -16)), d.final()]) };
  } catch {
    throw new Error('the key of this profile does not open with this master key: the profile was made under another one, or its key was changed outside dop');
  }
}

export type ProfileKeyState = 'none' | 'files' | 'ready';

/** The state of a profile's key, read from its config meta. */
export function profileKeyState(config: Meta): ProfileKeyState {
  const s = config.meta(PROFILE_KEY_STATE_META);
  return s === 'files' ? 'files' : s === 'ready' ? 'ready' : 'none';
}

/**
 * What a profile's stores derive from: its own key once it has one, else the master key. `config` is the profile's
 * config (only its meta is read); `master` the install's master key.
 */
export function profileMaster(config: Meta, master: Master): Master {
  let seen: string | undefined, eff: Buffer | undefined;
  return (create) => {
    const m = master(create);
    if (!m) return undefined;
    const w = config.meta(PROFILE_KEY_META);
    if (!w) return m;
    if (w !== seen) { const u = unwrap(m, w); eff = effectiveOf(u.key, u.id); seen = w; }
    return eff;
  };
}

/** The key the profile's stores used before the last move (while its files are sealed again), or undefined. */
export function previousMaster(config: Meta, master: Buffer): Buffer | undefined {
  const p = config.meta(PROFILE_KEY_PREV_META);
  if (!p) return undefined;
  if (p === 'master') return master;
  const u = unwrap(master, p);
  return effectiveOf(u.key, u.id);
}

/** The profile's immutable id (made with its first key), or undefined before that. */
export const profileIdOf = (config: Meta): string | undefined => config.meta(PROFILE_ID_META);

// ---------------------------------------------------------------- the move

const connKey = (m: Buffer, ws: string) => ({ key: hkdfSized(m, `devops-operator/connections/v1/key/${ws}`, 32), id: hkdfSized(m, `devops-operator/connections/v1/id/${ws}`, 8).toString('hex') });
const peopleKey = (m: Buffer, ws: string) => ({ key: hkdfSized(m, `devops-operator/people/v1/key/${ws}`, 32), id: hkdfSized(m, `devops-operator/people/v1/id/${ws}`, 8).toString('hex') });
const rolesMacKeyOf = (m: Buffer, ws: string) => hkdf(m, `devops-operator/people/v1/roles-mac/${ws}`);
function hkdfSized(k: Buffer, info: string, n: number): Buffer { return Buffer.from(hkdfSync('sha256', k, Buffer.alloc(0), info, n)); }
const connAad = (ws: string, r: Row) => Buffer.from(canonicalJson({ workspace: ws, name: String(r.name), provider: String(r.provider), version: Number(r.version), public: JSON.parse(String(r.public)) as Record<string, string> }));
const peopleAad = (ws: string, r: Row) => Buffer.from(JSON.stringify({ workspace: ws, name: String(r.name) }));
const rolesMacOf = (key: Buffer, ws: string, name: string, roles: string) => createHmac('sha256', key).update(canonicalJson({ workspace: ws, name, roles: JSON.parse(roles) as unknown })).digest('base64url');

function reencrypt(r: Row, from: { key: Buffer; id: string }, to: { key: Buffer; id: string }, aad: Buffer, what: string): Record<string, unknown> | undefined {
  if (r.key_id === to.id) return undefined;
  if (r.key_id !== from.id) throw new Error(`${what} was encrypted with another key than this profile's: nothing was changed`);
  const data = Buffer.from(r.data as Uint8Array);
  let text: Buffer;
  try {
    const d = createDecipheriv('aes-256-gcm', from.key, Buffer.from(r.nonce as Uint8Array));
    d.setAAD(aad);
    d.setAuthTag(data.subarray(-16));
    text = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  } catch { throw new Error(`${what} does not decrypt: nothing was changed`); }
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', to.key, nonce);
  c.setAAD(aad);
  const sealed = Buffer.concat([c.update(text), c.final(), c.getAuthTag()]);
  text.fill(0);
  return { key_id: to.id, nonce, data: sealed };
}

export interface ProfileKeyMove { moved: boolean; connections: number; people: number; roles: number; state: ProfileKeyState; id?: string }

/**
 * Give a profile its own key (the first start of this version), a new one (`rotate`), or none again (`toMaster`, for
 * a rollback without a restore). Every row of the profile's config record is moved in one write; see the top. A
 * profile whose files are still being sealed (`files`) is left as it is: finish that first (core).
 */
export function moveProfileKey(config: ConfigStoreApi, workspace: string, master: Master, o: { rotate?: boolean; toMaster?: boolean; now?: () => number } = {}): ProfileKeyMove {
  if (!(config instanceof RecordConfigStore)) throw new Error('this config store is not a profile\'s record');
  const db: RecordDb = config.profile.config;
  const state = profileKeyState(config);
  const none: ProfileKeyMove = { moved: false, connections: 0, people: 0, roles: 0, state };
  if (state === 'files') return none;
  if (state === 'ready' && !o.rotate && !o.toMaster) return { ...none, id: profileIdOf(config) };
  if (state === 'none' && o.toMaster) return none;
  if (db.readOnly) return none;
  const m = master(true);
  if (!m || m.length !== 32) return none;
  const now = (o.now ?? Date.now)();
  const before = profileMaster(config, () => m)(false)!;
  const id = profileIdOf(config) ?? randomBytes(16).toString('hex');
  const fresh = randomBytes(32);
  const after = o.toMaster ? m : effectiveOf(fresh, id);
  const conns = db.t('connections'), people = db.t('people'), meta = db.t('meta');
  const setMeta = (w: Tx, k: string, v: string) => { const r = meta.get(k); if (r) w.update(meta, r, { value: v }); else w.insert(meta, { key: k, value: v }); };
  const dropMeta = (w: Tx, k: string) => { const r = meta.get(k); if (r) w.delete(meta, r); };
  const out: ProfileKeyMove = { moved: true, connections: 0, people: 0, roles: 0, state: 'files', id };
  const prev = config.meta(PROFILE_KEY_META);
  db.tx((w) => {
    const cf = connKey(before, workspace), ct = connKey(after, workspace);
    for (const r of conns.all()) {
      const set = reencrypt(r, cf, ct, connAad(workspace, r), `connection ${String(r.name)}`);
      if (set) { w.update(conns, r, set); out.connections++; }
    }
    const pf = peopleKey(before, workspace), pt = peopleKey(after, workspace);
    const rf = rolesMacKeyOf(before, workspace), rt = rolesMacKeyOf(after, workspace);
    const sealed = config.meta(rolesSealedKey(workspace)) === '1';
    for (const r of people.where((x) => x.workspace === workspace)) {
      const set = reencrypt(r, pf, pt, peopleAad(workspace, r), `the seed of ${String(r.name)}`);
      if (set) { w.update(people, r, set); out.people++; }
      if (!sealed) continue;
      // the roles seal is carried over only where it held: a broken one stays broken
      const k = rolesMacKey(workspace, String(r.name));
      const got = Buffer.from(config.meta(k) ?? ''), want = Buffer.from(rolesMacOf(rf, workspace, String(r.name), String(r.roles)));
      if (got.length === want.length && timingSafeEqual(got, want)) { setMeta(w, k, rolesMacOf(rt, workspace, String(r.name), String(r.roles))); out.roles++; }
    }
    setMeta(w, PROFILE_ID_META, id);
    if (o.toMaster) dropMeta(w, PROFILE_KEY_META); else setMeta(w, PROFILE_KEY_META, wrap(m, id, fresh, now));
    setMeta(w, PROFILE_KEY_PREV_META, prev ?? 'master');
    setMeta(w, PROFILE_KEY_STATE_META, 'files');
  });
  fresh.fill(0);
  return out;
}

/** The profile's files are sealed under its new key: the old key goes, the profile is `ready` (or `none` again). */
export function finishProfileFiles(config: ConfigStoreApi): void {
  if (!(config instanceof RecordConfigStore)) throw new Error('this config store is not a profile\'s record');
  const db = config.profile.config, meta = db.t('meta');
  const toMaster = !config.meta(PROFILE_KEY_META);
  db.tx((w) => {
    const p = meta.get(PROFILE_KEY_PREV_META);
    if (p) w.delete(meta, p);
    const s = meta.get(PROFILE_KEY_STATE_META);
    if (toMaster) { if (s) w.delete(meta, s); } else if (s) w.update(meta, s, { value: 'ready' }); else w.insert(meta, { key: PROFILE_KEY_STATE_META, value: 'ready' });
  });
}
