/**
 * The older people file (api-users.json) sealed with the store key (owner 2026-12-31, issue 578): serve seals it at its
 * first look and marks it; then an entry written into the store by hand, without the key, makes nobody.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { memPeople } from '../../state/test/stores.js';
import { ApiTokens, ApiUsers, People, base32, stepAt, totp, type FileSeal, type TokenSeal } from '../src/index.js';

function world() {
  // (not the profile's own file name: that one lives in a profile's record)
  const dir = mkdtempSync(join(tmpdir(), 'dop-users-seal-'));
  const path = join(dir, 'api-users-t.json');
  const key = randomBytes(32);
  let mark = false;
  const seal: FileSeal = { key: () => key, sealed: () => mark, markSealed: () => { mark = true; } };
  const refused: string[][] = [];
  const store = memPeople('acme', () => key);
  const people = () => new People({ store, legacyPath: path, legacySeal: seal, refused: (n) => refused.push(n) });
  const edit = (f: (l: Record<string, unknown>[]) => unknown[]) => writeFileSync(path, JSON.stringify(f(JSON.parse(readFileSync(path, 'utf8')))));
  return { dir, path, key, seal, people, edit, refused, marked: () => mark };
}

describe('the older people file, sealed', () => {
  it('a person added before the seal is taken in and sealed at serve\'s first look; one written by hand after is refused', () => {
    const w = world();
    // `dop admin api user add` before serve ever ran: no mark, no seal yet
    const anna = new ApiUsers(w.path, undefined, { ...w.seal, writer: false }).add('anna', ['platform-lead']);
    expect(w.marked()).toBe(false);
    const p = w.people();
    expect(w.marked()).toBe(true);
    expect(p.get('anna')!.roles).toEqual(['platform-lead']);
    expect(p.verify('anna', totp(anna.secret, stepAt(Date.now()))).ok).toBe(true);
    expect(JSON.parse(readFileSync(w.path, 'utf8'))[0].mac).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // someone who can write the store, not the key: a person with a seed they know and any roles
    const seed = base32(randomBytes(20));
    w.edit((l) => [...l, { name: 'mallory', secret: seed, roles: ['platform-lead'], created: Date.now() }]);
    expect(p.get('mallory')).toBeUndefined();
    expect(p.verify('mallory', totp(seed, stepAt(Date.now()))).ok).toBe(false);
    expect(w.refused.at(-1)).toEqual(['mallory']);
    // nor a newer seed for anna, nor another role for her, nor a seal copied from another entry
    const mac = (JSON.parse(readFileSync(w.path, 'utf8'))[0] as { mac: string }).mac;
    w.edit((l) => l.map((e) => (e.name === 'anna' ? { ...e, secret: seed, created: Date.now() + 1000 } : e)));
    w.edit((l) => [...l, { name: 'eve', secret: seed, roles: ['platform-lead'], created: 1, mac }]);
    const q = w.people();
    expect(q.verify('anna', totp(seed, stepAt(Date.now()))).ok).toBe(false);
    expect(q.get('eve')).toBeUndefined();
  });

  it('once sealed, `dop admin api user add` seals the new person with the store key, and without it adds nobody', () => {
    const w = world();
    // no file yet: serve marks it all the same, so a file written later by hand is never sealed as it is
    w.people();
    expect(w.marked()).toBe(true);
    const boris = new ApiUsers(w.path, undefined, { ...w.seal, writer: false }).add('boris', ['developer']);
    const p = w.people();
    expect(p.get('boris')!.roles).toEqual(['developer']);
    expect(p.verify('boris', totp(boris.secret, stepAt(Date.now()))).ok).toBe(true);
    expect(() => new ApiUsers(w.path, undefined, { ...w.seal, key: () => undefined, writer: false }).add('carl')).toThrow(/sealed and the key of the credential store is missing/);
    // a command never seals or marks a file, whatever key it has
    const v = world();
    new ApiUsers(v.path).add('dora');
    new People({ store: memPeople('acme', () => v.key), legacyPath: v.path, legacySeal: { ...v.seal, writer: false } });
    expect(v.marked()).toBe(false);
    expect(JSON.parse(readFileSync(v.path, 'utf8'))[0].mac).toBeUndefined();
  });
});

describe('API tokens made before with no roles', () => {
  it('get their name as an explicit, sealed role once; a hand-edited one gets nothing', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dop-tok-named-')), 'api-tokens-t.json');
    const key = randomBytes(32);
    let mark = false;
    let named = false;
    const seal: TokenSeal = { key: () => key, sealed: () => mark, markSealed: () => { mark = true; }, nameRoles: { done: () => named, mark: () => { named = true; } } };
    const lead = new ApiTokens(path).add('platform-lead');
    const ci = new ApiTokens(path).add('ci', ['dev']);
    const t = new ApiTokens(path, undefined, seal);
    expect(t.sealAll()).toBe(2);
    expect(named).toBe(true);
    expect(t.verify(lead)).toEqual({ name: 'platform-lead', roles: ['platform-lead'] });
    expect(t.verify(ci)).toEqual({ name: 'ci', roles: ['dev'] });
    // done once: a token added later without roles keeps none
    const bot = t.add('bot');
    expect(t.nameRolesOnce()).toEqual([]);
    expect(t.verify(bot)).toEqual({ name: 'bot', roles: [] });
  });
});
