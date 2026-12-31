/**
 * A key of its own for each profile (owner 2026-12-31, issue 574): the move of three profiles, a stop half way, an
 * entry copied between profiles, the rotation of one, the way back to the store key (a rollback), the sign-in files.
 */
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  connectionStoreFor, finishProfileFiles, moveProfileKey, openProfileConfig, peopleStoreFor, profileFile, profileIdOf,
  profileKeyState, profileMaster, type RecordConfigStore,
} from '@devops-operator/state';
import { ApiTokens, ApiUsers, People, resealProfileFiles, signinsForCopy, stepAt, totp, type TokenSeal } from '../src/index.js';

const env = { ...process.env, DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_BACKUP_DIR: '' };
const MASTER = randomBytes(32);
const master = () => MASTER;

/** A profile with what it keeps secret: connections, a person with sealed roles, a token and a person in the older file. */
function profile(root: string, ws: string) {
  const config = openProfileConfig(root, ws, { env });
  const key = profileMaster(config, master);
  const conns = () => connectionStoreFor(config, ws, key);
  const people = () => peopleStoreFor(config, ws, key);
  const seal = (file: string): TokenSeal => ({ key: () => key(false), sealed: () => config.meta(`tokens.sealed/${file}`) === '1', markSealed: () => config.setMeta(`tokens.sealed/${file}`, '1') });
  const tokens = () => new ApiTokens(join(root, ws, 'api-tokens.json'), undefined, seal('api-tokens.json'));
  const users = () => new People({ store: people(), legacyPath: join(root, ws, 'api-users.json'),
    legacySeal: { key: () => key(false), sealed: () => config.meta('users.sealed/api-users.json') === '1', markSealed: () => config.setMeta('users.sealed/api-users.json', '1') } });
  conns().put({ name: 'jira', provider: 'jira', public: { site: `https://${ws}.example.com` }, secret: { token: `secret-of-${ws}` }, by: 'anna' });
  conns().put({ name: 'me-slack-anna', provider: 'slack-user', public: { person: 'anna' }, secret: { accessToken: `xoxp-${ws}` }, by: 'anna' });
  people().put({ name: 'anna', secret: 'JBSWY3DPEHPK3PXP', roles: ['platform-lead'] });
  (people() as unknown as { sealRoles(): unknown }).sealRoles();
  const token = tokens().add('ci', ['dev']);
  tokens().sealAll();
  const boris = new ApiUsers(join(root, ws, 'api-users.json')).add('boris', ['developer']);
  users();
  return { root, ws, config, key, conns, people, tokens, users, token, boris };
}
type P = ReturnType<typeof profile>;
const move = (p: P, o: Parameters<typeof moveProfileKey>[3] = {}) => {
  const mv = moveProfileKey(p.config, p.ws, master, o);
  const files = resealProfileFiles(join(p.root, p.ws), p.config, MASTER);
  return { ...mv, files };
};
const rows = (p: P, t: string) => (p.config as RecordConfigStore).profile.config.t(t).all();
const works = (p: P) => {
  expect(p.conns().open('jira').secret.token).toBe(`secret-of-${p.ws}`);
  expect(p.conns().open('me-slack-anna').secret.accessToken).toBe(`xoxp-${p.ws}`);
  expect(p.people().get('anna')!.roles).toEqual(['platform-lead']);
  expect(p.people().secret('anna')).toBe('JBSWY3DPEHPK3PXP');
  expect(p.tokens().verify(p.token)).toEqual({ name: 'ci', roles: ['dev'] });
  expect(p.users().get('boris')!.roles).toEqual(['developer']);
};

describe('a key of its own for each profile', () => {
  it('three profiles each get a key and an id of their own; everything they keep still opens', () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-pkeys-'));
    const ps = ['hs', 'cloud', 'west'].map((ws) => profile(root, ws));
    const before = ps.map((p) => rows(p, 'connections').map((r) => r.key_id));
    for (const p of ps) {
      expect(profileKeyState(p.config)).toBe('none');
      const r = move(p);
      expect(r).toMatchObject({ moved: true, connections: 2, people: 2, roles: 2, files: { 'api-tokens.json': 1, 'api-users.json': 1 } });
      expect(profileKeyState(p.config)).toBe('ready');
      works(p);
      // a second start changes nothing
      expect(move(p)).toMatchObject({ moved: false, files: undefined });
    }
    const after = ps.map((p) => rows(p, 'connections').map((r) => r.key_id));
    ps.forEach((_, i) => expect(after[i]![0]).not.toBe(before[i]![0]));
    expect(new Set(ps.map((p) => profileIdOf(p.config))).size).toBe(3);
    // the wrapped key holds no key in clear, and the master key alone (without the profile's meta) opens nothing
    expect(connectionStoreFor(openProfileConfig(mkdtempSync(join(tmpdir(), 'dop-pkeys-x-')), 'hs', { env }), 'hs', master).list()).toEqual([]);
    expect(() => connectionStoreFor(ps[0]!.config, 'hs', master).open('jira')).toThrow(/another key/);
  });

  it('a connection, a person, a token and a person of the older file copied to another profile do not open there', () => {
    // two profiles of the same name in two stores (a copy of the record elsewhere): the same master key
    const a = profile(mkdtempSync(join(tmpdir(), 'dop-pkeys-a-')), 'hs');
    const b = profile(mkdtempSync(join(tmpdir(), 'dop-pkeys-b-')), 'hs');
    move(a); move(b);
    const ra = (a.config as RecordConfigStore).profile.config, rb = (b.config as RecordConfigStore).profile.config;
    const take = (t: string, k: string) => {
      const from = ra.t(t).all().find((r) => r.name === k)!;
      const to = rb.t(t).all().find((r) => r.name === k)!;
      rb.tx((w) => w.update(rb.t(t), to, { key_id: from.key_id, nonce: from.nonce, data: from.data }));
    };
    take('connections', 'jira');
    expect(() => b.conns().open('jira')).toThrow(/another key/);
    take('people', 'anna');
    expect(() => b.people().secret('anna')).toThrow(/another key/);
    // the sealed files: an entry of profile a's put into profile b's
    const fa = JSON.parse(profileFile(join(a.root, 'hs', 'api-tokens.json')).read()!) as unknown[];
    profileFile(join(b.root, 'hs', 'api-tokens.json')).write(JSON.stringify(fa));
    expect(b.tokens().verify(a.token)).toBeUndefined();
    // profile a's boris, seed and seal, in profile b's older file: refused, b's boris keeps b's seed
    profileFile(join(b.root, 'hs', 'api-users.json')).write(profileFile(join(a.root, 'hs', 'api-users.json')).read()!);
    const ub = b.users();
    expect(ub.verify('boris', totp(a.boris.secret, stepAt(Date.now()))).ok).toBe(false);
    expect(ub.verify('boris', totp(b.boris.secret, stepAt(Date.now()))).ok).toBe(true);
  });

  it('a stop half way changes nothing, or is finished at the next start', () => {
    const p = profile(mkdtempSync(join(tmpdir(), 'dop-pkeys-c-')), 'hs');
    // a row that does not decrypt: the move refuses, and nothing changed
    const rdb = (p.config as RecordConfigStore).profile.config;
    rdb.tx((w) => w.insert(rdb.t('connections'), { ...rows(p, 'connections')[0]!, name: 'broken', data: Buffer.from(randomBytes(40)) }));
    const ids = rows(p, 'connections').map((r) => r.key_id);
    expect(() => moveProfileKey(p.config, 'hs', master)).toThrow(/does not decrypt: nothing was changed/);
    expect(rows(p, 'connections').map((r) => r.key_id)).toEqual(ids);
    expect(profileKeyState(p.config)).toBe('none');
    rdb.tx((w) => w.delete(rdb.t('connections'), rdb.t('connections').get('broken')!));
    works(p);
    // stopped after the record moved, before the files: the token waits for the next start, which seals the files
    expect(moveProfileKey(p.config, 'hs', master)).toMatchObject({ moved: true, state: 'files' });
    expect(profileKeyState(p.config)).toBe('files');
    expect(p.conns().open('jira').secret.token).toBe('secret-of-hs');
    expect(p.tokens().verify(p.token)).toBeUndefined();
    expect(moveProfileKey(p.config, 'hs', master)).toMatchObject({ moved: false });
    expect(resealProfileFiles(join(p.root, 'hs'), p.config, MASTER)).toEqual({ 'api-tokens.json': 1, 'api-users.json': 1 });
    works(p);
    // and stopped in the files part itself: run again, an entry sealed already is kept
    expect(moveProfileKey(p.config, 'hs', master, { rotate: true })).toMatchObject({ moved: true });
    resealProfileFiles(join(p.root, 'hs'), p.config, MASTER);
    (p.config as RecordConfigStore).setMeta('profile.key.state', 'files');
    expect(resealProfileFiles(join(p.root, 'hs'), p.config, MASTER)).toEqual({ 'api-tokens.json': 0, 'api-users.json': 0 });
    works(p);
  });

  it('a new key for one profile seals only that one again; the way back to the store key opens for an older build', () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-pkeys-d-'));
    const a = profile(root, 'hs'), b = profile(root, 'cloud');
    move(a); move(b);
    const ka = rows(a, 'connections')[0]!.key_id, kb = rows(b, 'connections')[0]!.key_id, ida = profileIdOf(a.config);
    expect(move(a, { rotate: true })).toMatchObject({ moved: true, connections: 2, people: 2, roles: 2 });
    expect(rows(a, 'connections')[0]!.key_id).not.toBe(ka);
    expect(rows(b, 'connections')[0]!.key_id).toBe(kb);
    expect(profileIdOf(a.config)).toBe(ida);
    works(a); works(b);
    // a rollback to a build before 574 without the store restored: everything under the store key again
    expect(move(a, { toMaster: true })).toMatchObject({ moved: true, connections: 2, people: 2 });
    expect(profileKeyState(a.config)).toBe('none');
    const old = connectionStoreFor(a.config, 'hs', master);
    expect(old.open('jira').secret.token).toBe('secret-of-hs');
    expect(peopleStoreFor(a.config, 'hs', master).get('anna')!.roles).toEqual(['platform-lead']);
    const oldTokens = new ApiTokens(join(root, 'hs', 'api-tokens.json'), undefined, { key: () => MASTER, sealed: () => true, markSealed: () => {} });
    expect(oldTokens.verify(a.token)).toEqual({ name: 'ci', roles: ['dev'] });
    works(b);
    // the next start of this build gives it a key again
    expect(move(a)).toMatchObject({ moved: true });
    works(a);
  });

  it('a new profile copied from one takes only the sign-ins whose seal holds there, without the seal', () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-pkeys-e-'));
    const a = profile(root, 'hs');
    move(a);
    const path = join(root, 'hs', 'api-tokens.json');
    const text = profileFile(path).read()!;
    const edited = JSON.stringify([...JSON.parse(text) as unknown[], { name: 'mallory', hash: 'a'.repeat(64), roles: ['platform-lead'], created: 1, mac: 'x' }]);
    const copy = JSON.parse(signinsForCopy(path, 'api-tokens.json', edited, a.key(false), true)) as { name: string; mac?: string }[];
    expect(copy.map((e) => e.name)).toEqual(['ci']);
    expect(copy[0]!.mac).toBeUndefined();
    // the new profile seals it under its own key at its first start
    const nc = openProfileConfig(root, 'copy', { env });
    profileFile(join(root, 'copy', 'api-tokens.json')).write(JSON.stringify(copy));
    moveProfileKey(nc, 'copy', master);
    finishProfileFiles(nc);
    const t = new ApiTokens(join(root, 'copy', 'api-tokens.json'), undefined, { key: () => profileMaster(nc, master)(false), sealed: () => nc.meta('tokens.sealed/api-tokens.json') === '1', markSealed: () => nc.setMeta('tokens.sealed/api-tokens.json', '1') });
    expect(t.sealAll()).toBe(1);
    expect(t.verify(a.token)).toEqual({ name: 'ci', roles: ['dev'] });
    expect(profileIdOf(nc)).not.toBe(profileIdOf(a.config));
  });
  it('an import with secrets is encrypted under the key of the profile it goes to', () => {
    // ProfileTransfer reads the secrets in clear from the source's store and puts them through the target's store
    // (rawStore.put): what lands there is the target's, never a copied row
    const root = mkdtempSync(join(tmpdir(), 'dop-pkeys-f-'));
    const a = profile(root, 'hs'), b = profile(root, 'copy');
    move(a); move(b);
    const out = a.conns().open('jira');
    b.conns().put({ name: 'jira-from-hs', provider: out.provider, public: { ...out.public }, secret: { ...out.secret }, by: 'anna' });
    expect(b.conns().open('jira-from-hs').secret.token).toBe('secret-of-hs');
    const row = rows(b, 'connections').find((r) => r.name === 'jira-from-hs')!;
    expect(row.key_id).toBe(rows(b, 'connections').find((r) => r.name === 'jira')!.key_id);
    expect(row.key_id).not.toBe(rows(a, 'connections')[0]!.key_id);
  });

  it('the release train rollback: the record taken before the ride opens with the store key in an older build', () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-pkeys-g-'));
    const a = profile(root, 'hs');
    a.config.close();
    // the bundle the train takes before each ride (record-bundle), then the ride (the first start of this build)
    const bundle = mkdtempSync(join(tmpdir(), 'dop-pkeys-bundle-'));
    cpSync(root, bundle, { recursive: true });
    const live = openProfileConfig(root, 'hs', { env });
    expect(moveProfileKey(live, 'hs', master)).toMatchObject({ moved: true });
    // an older build reads with the store key only: the moved record does not open for it
    expect(() => connectionStoreFor(live, 'hs', master).open('jira')).toThrow(/another key/);
    live.close();
    // record-restore puts the bundle back: the older build opens everything again
    const back = openProfileConfig(bundle, 'hs', { env });
    expect(profileKeyState(back)).toBe('none');
    expect(connectionStoreFor(back, 'hs', master).open('jira').secret.token).toBe('secret-of-hs');
    expect(peopleStoreFor(back, 'hs', master).secret('anna')).toBe('JBSWY3DPEHPK3PXP');
    back.close();
  });
});
