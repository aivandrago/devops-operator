/**
 * Roles bound to the person (owner 2026-12-31): a role written into the store by hand, not through dop, fails closed;
 * the first start with the key seals the rows already there; an older dop's rows still read (additive).
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { peopleStoreFor, rolesMacKey, rolesSealedKey, type RecordConfigStore } from '@devops-operator/state';
import { memConfig } from './stores.js';

const KEY = randomBytes(32);
/** Change a people row as someone with write access to the store but not the key would. */
function tamper(db: RecordConfigStore, name: string, set: Record<string, unknown>): void {
  const c = db.profile.config, t = c.t('people');
  c.tx((w) => { w.update(t, t.get('acme', name)!, set); });
}
const meta = (db: RecordConfigStore, k: string) => db.profile.config.t('meta').get(k)?.value;

describe('people: sealed roles', () => {
  it('a role edited in the store counts as none; set again through dop it holds; removal drops the seal', () => {
    const db = memConfig() as RecordConfigStore;
    const s = peopleStoreFor(db, 'acme', () => KEY);
    s.put({ name: 'anna', secret: 'AAAA', roles: ['platform-lead'] });
    s.put({ name: 'eve', secret: 'BBBB', roles: ['dev'] });
    expect(s.get('eve')).toMatchObject({ roles: ['dev'] });
    expect(meta(db, rolesSealedKey('acme'))).toBe('1');
    tamper(db, 'eve', { roles: JSON.stringify(['platform-lead']) });
    expect(s.get('eve')).toMatchObject({ roles: [], rolesUnsealed: true });
    // a new seed keeps only roles that were trusted: the forged one is not carried over
    s.put({ name: 'eve', secret: 'CCCC' });
    expect(s.get('eve')).toMatchObject({ roles: [] });
    expect(s.get('eve')!.rolesUnsealed).toBeUndefined();
    expect(s.setRoles('eve', ['dev'])).toBe(true);
    expect(s.get('eve')).toMatchObject({ roles: ['dev'] });
    // a seal moved from another person does not fit
    tamper(db, 'eve', { roles: JSON.stringify(['platform-lead']) });
    const c = db.profile.config, m = c.t('meta');
    c.tx((w) => { w.update(m, m.get(rolesMacKey('acme', 'eve'))!, { value: String(m.get(rolesMacKey('acme', 'anna'))!.value) }); });
    expect(s.get('eve')!.roles).toEqual([]);
    expect(s.get('anna')!.roles).toEqual(['platform-lead']);
    expect(s.remove('eve')).toBe(true);
    expect(meta(db, rolesMacKey('acme', 'eve'))).toBeUndefined();
  });

  it('rows of before (no seal) are sealed at the first read with the key; without the key nothing is checked', () => {
    const db = memConfig() as RecordConfigStore;
    // an older dop: the rows, no seal (a store without the key cannot seal)
    const old = peopleStoreFor(db, 'acme', () => KEY);
    old.put({ name: 'anna', secret: 'AAAA', roles: ['platform-lead'] });
    const c = db.profile.config, m = c.t('meta');
    c.tx((w) => { for (const k of [rolesMacKey('acme', 'anna'), rolesSealedKey('acme')]) { const r = m.get(k); if (r) w.delete(m, r); } });
    expect(meta(db, rolesSealedKey('acme'))).toBeUndefined();
    // a reader without the key (a listing command): the roles as stored, nothing written
    expect(peopleStoreFor(db, 'acme', () => undefined).get('anna')!.roles).toEqual(['platform-lead']);
    expect(meta(db, rolesSealedKey('acme'))).toBeUndefined();
    // the first start with the key: sealed as they are, then held
    const s = peopleStoreFor(db, 'acme', () => KEY);
    expect(s.get('anna')!.roles).toEqual(['platform-lead']);
    expect(meta(db, rolesSealedKey('acme'))).toBe('1');
    expect(meta(db, rolesMacKey('acme', 'anna'))).toBeTruthy();
    // a role an older dop sets after that (no new seal): fails closed until set again
    tamper(db, 'anna', { roles: JSON.stringify(['platform-lead', 'owner']) });
    expect(s.get('anna')).toMatchObject({ roles: [], rolesUnsealed: true });
    // the seed itself still opens: the person signs in, with no roles
    expect(s.secret('anna')).toBe('AAAA');
  });
});
