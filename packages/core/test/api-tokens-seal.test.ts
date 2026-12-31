/**
 * API tokens bound to their roles (owner 2026-12-31): an entry of api-tokens.json edited in the store fails closed once
 * the file is sealed; the first start with the key seals the tokens there; the mark that it is sealed is outside the file.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiTokens, type TokenSeal } from '../src/index.js';

function world() {
  const path = join(mkdtempSync(join(tmpdir(), 'dop-tok-')), 'api-tokens-t.json');
  // (not the profile's own file name: that one lives in a profile's record)
  const key = randomBytes(32);
  let mark = false;
  const seal: TokenSeal = { key: () => key, sealed: () => mark, markSealed: () => { mark = true; } };
  const edit = (f: (l: { name: string; hash: string; roles?: string[]; created: number; mac?: string }[]) => unknown[]) => writeFileSync(path, JSON.stringify(f(JSON.parse(readFileSync(path, 'utf8')))));
  return { path, key, seal, edit, marked: () => mark };
}

describe('API tokens: sealed roles', () => {
  it('a token made before the seal is sealed at the first start; a role edited into the file fails closed', () => {
    const w = world();
    // an older dop: no seal at all
    const t0 = new ApiTokens(w.path).add('ci', ['dev']);
    const t = new ApiTokens(w.path, undefined, w.seal);
    expect(t.sealAll()).toBe(1);
    expect(w.marked()).toBe(true);
    expect(t.verify(t0)).toEqual({ name: 'ci', roles: ['dev'] });
    // someone with write access to the store, not the key: a role added by hand
    w.edit((l) => l.map((e) => ({ ...e, roles: ['platform-lead'] })));
    expect(t.verify(t0)).toBeUndefined();
    expect(t.roles()).toEqual([]);
    expect(t.list()).toEqual([expect.objectContaining({ name: 'ci', roles: ['platform-lead'], unsealed: true })]);
    // an entry added by hand without a seal is no token either, nor one whose seal was copied from another
    const t1 = t.add('ops', ['platform-lead']);
    expect(t.verify(t1)).toEqual({ name: 'ops', roles: ['platform-lead'] });
    w.edit((l) => [...l, { name: 'mallory', hash: 'a'.repeat(64), roles: ['platform-lead'], created: 1 }]);
    w.edit((l) => l.map((e) => (e.name === 'ci' ? { ...e, mac: l.find((x) => x.name === 'ops')!.mac } : e)));
    expect(t.roles().map((x) => x.name)).toEqual(['ops']);
    // removing or adding another keeps the other entries' seals as they are (a broken one is not made good)
    t.remove('mallory');
    t.add('bot', []);
    expect(t.roles().map((x) => x.name).sort()).toEqual(['bot', 'ops']);
    // without the key once sealed: no token counts, and none is added
    const nokey = new ApiTokens(w.path, undefined, { ...w.seal, key: () => undefined });
    expect(nokey.verify(t1)).toBeUndefined();
    expect(() => nokey.add('x')).toThrow('key of the credential store is missing');
    // a token of this run only (the environment) is not in the file and needs no seal
    const run = t.forThisRun('pollers', ['pollers']);
    expect(t.verify(run)).toEqual({ name: 'pollers', roles: ['pollers'] });
  });

  it('a file that is not sealed yet seals itself at the first look when the key is there', () => {
    const w = world();
    const t0 = new ApiTokens(w.path).add('ci', ['dev']);
    // a command (not serve) neither seals nor marks it, with whatever key it has
    const cmd = new ApiTokens(w.path, undefined, { ...w.seal, key: () => randomBytes(32), writer: false });
    const t2 = cmd.add('ops', ['dev']);
    expect(cmd.verify(t0)).toEqual({ name: 'ci', roles: ['dev'] });
    expect(w.marked()).toBe(false);
    const t = new ApiTokens(w.path, undefined, w.seal);
    expect(t.verify(t0)).toEqual({ name: 'ci', roles: ['dev'] });
    expect(t.verify(t2)).toEqual({ name: 'ops', roles: ['dev'] });
    expect(w.marked()).toBe(true);
    expect(JSON.parse(readFileSync(w.path, 'utf8'))[0].mac).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
