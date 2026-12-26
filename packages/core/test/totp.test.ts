import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { profileFile } from '@devops-operator/state';
import { ApiUsers, base32, stepAt, totp, unbase32 } from '../src/totp.js';

describe('TOTP (RFC 6238)', () => {
  // the RFC's SHA-1 seed is the ASCII "12345678901234567890"; its 8-digit values end in these 6 digits
  const seed = base32(Buffer.from('12345678901234567890'));

  it('matches the RFC test vectors', () => {
    expect(seed).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(unbase32(seed).toString()).toBe('12345678901234567890');
    expect(totp(seed, stepAt(59_000))).toBe('287082');
    expect(totp(seed, stepAt(1_111_111_109_000))).toBe('081804');
    expect(totp(seed, stepAt(1_234_567_890_000))).toBe('005924');
    expect(totp(seed, stepAt(2_000_000_000_000))).toBe('279037');
  });
});

describe('ApiUsers', () => {
  it('a code once, one step of drift, a lock after five misses, the seed in a 600 file', () => {
    let now = 1_700_000_000_000;
    const path = join(mkdtempSync(join(tmpdir(), 'dop-users-')), 'api-users.json');
    const u = new ApiUsers(path, () => now);
    const { secret, uri } = u.add('anna', ['platform-lead'], 'devops-operator acme');
    expect(uri).toBe(`otpauth://totp/devops-operator%20acme%3Aanna?secret=${secret}&issuer=devops-operator%20acme&algorithm=SHA1&digits=6&period=30`);
    if (profileFile(path).where === 'disk') expect(statSync(path).mode & 0o777).toBe(0o600);   // else in the profile's record
    expect(u.list()).toEqual([{ name: 'anna', roles: ['platform-lead'], created: now }]);

    const code = totp(secret, stepAt(now));
    expect(u.verify('anna', code)).toEqual({ ok: true, name: 'anna', roles: ['platform-lead'] });
    expect(u.verify('anna', code)).toEqual({ ok: false, why: 'reused' });
    expect(u.verify('nobody', code)).toEqual({ ok: false, why: 'unknown' });

    // the phone's clock half a minute behind
    now += 30_000;
    expect(u.verify('anna', totp(secret, stepAt(now) - 1))).toEqual({ ok: false, why: 'reused' });
    expect(u.verify('anna', totp(secret, stepAt(now) + 1)).ok).toBe(true);
    now += 90_000;

    for (let i = 0; i < 5; i++) expect(u.verify('anna', '000000').ok).toBe(false);
    expect(u.verify('anna', totp(secret, stepAt(now)))).toEqual({ ok: false, why: 'locked' });
    now += 10 * 60_000 + 1;
    expect(u.verify('anna', totp(secret, stepAt(now))).ok).toBe(true);

    // a new seed replaces the old one
    const again = u.add('anna');
    expect(again.secret).not.toBe(secret);
    expect(u.remove('anna')).toBe(true);
    expect(u.remove('anna')).toBe(false);
    expect(() => u.add('no spaces')).toThrow('a user name');
  });
});
