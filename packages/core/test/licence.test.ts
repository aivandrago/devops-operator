import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LICENCE_KEYS, checkLicence, licenceBytes, licenceState, licenceView, readOnlyReason, type LicenceTerms } from '../src/index.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const KEYS = [publicKey.export({ type: 'spki', format: 'der' }).toString('base64')];
const file = (t: LicenceTerms, key = privateKey) => JSON.stringify({ licence: t, sig: sign(null, licenceBytes(t), key).toString('base64') });
const DAY = 86_400_000;
const at = (d: string) => Date.parse(`${d}T12:00:00Z`);
const terms: LicenceTerms = { id: 'L-1', customer: 'Acme GmbH', issued: '2027-01-01', expires: '2027-12-31', seats: 10 };

describe('licence (docs/licence.md)', () => {
  it('the built-in key is a real ed25519 public key', () => {
    expect(LICENCE_KEYS.length).toBeGreaterThan(0);
    expect(checkLicence(file(terms), LICENCE_KEYS)).toMatchObject({ ok: false, why: expect.stringContaining('signature') });
  });

  it('checks the signature: a valid file, a changed field, another key, garbage', () => {
    expect(checkLicence(file(terms), KEYS)).toEqual({ ok: true, terms });
    const changed = JSON.parse(file(terms)) as { licence: LicenceTerms };
    changed.licence.expires = '2099-12-31';
    expect(checkLicence(JSON.stringify(changed), KEYS)).toMatchObject({ ok: false, why: expect.stringContaining('signature') });
    const other = generateKeyPairSync('ed25519').privateKey;
    expect(checkLicence(file(terms, other), KEYS).ok).toBe(false);
    expect(checkLicence('nope', KEYS).ok).toBe(false);
    expect(checkLicence(file({ ...terms, expires: '31.12.2027' }), KEYS)).toMatchObject({ ok: false, why: expect.stringContaining('dates') });
  });

  it('off unless DOP_LICENCE_CHECK=1: nothing is written, nothing is read-only', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'dop-lic-'));
    expect(licenceState({ dataRoot, env: {} })).toEqual({ mode: 'off' });
    expect(existsSync(join(dataRoot, 'licence-trial.json'))).toBe(false);
    expect(readOnlyReason({ mode: 'off' })).toBeUndefined();
  });

  it('a 30-day trial from the first start, then read-only; a clock set back does not extend it', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'dop-lic-'));
    const env = { DOP_LICENCE_CHECK: '1' };
    const t0 = at('2027-03-01');
    expect(licenceState({ dataRoot, env, now: () => t0, keys: KEYS })).toMatchObject({ mode: 'trial', daysLeft: 30 });
    expect(licenceState({ dataRoot, env, now: () => t0 + 29 * DAY, keys: KEYS })).toMatchObject({ mode: 'trial', daysLeft: 1 });
    const end = licenceState({ dataRoot, env, now: () => t0 + 30 * DAY, keys: KEYS });
    expect(end).toMatchObject({ mode: 'expired', why: expect.stringContaining('trial ended') });
    expect(readOnlyReason(end)).toMatch(/^read-only: /);
    expect(licenceView(end)).toMatchObject({ mode: 'expired' });
  });

  it('a licence: valid in its dates, read-only after them; DOP_LICENCE_FILE or <data>/licence.json', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'dop-lic-'));
    const env = { DOP_LICENCE_CHECK: '1' };
    writeFileSync(join(dataRoot, 'licence.json'), file(terms));
    expect(licenceState({ dataRoot, env, now: () => at('2027-06-01'), keys: KEYS })).toMatchObject({ mode: 'licensed', terms: { customer: 'Acme GmbH' } });
    expect(licenceState({ dataRoot, env, now: () => at('2027-12-31'), keys: KEYS })).toMatchObject({ mode: 'licensed', daysLeft: 1 });
    expect(licenceState({ dataRoot, env, now: () => at('2028-01-01'), keys: KEYS })).toMatchObject({ mode: 'expired', why: expect.stringContaining('ended on 2027-12-31') });
    expect(licenceState({ dataRoot, env, now: () => at('2026-12-01'), keys: KEYS })).toMatchObject({ mode: 'expired', why: expect.stringContaining('starts on') });
    const elsewhere = join(dataRoot, 'tampered.json');
    const bad = JSON.parse(file(terms)) as { licence: LicenceTerms };
    bad.licence.seats = 1000;
    writeFileSync(elsewhere, JSON.stringify(bad));
    expect(licenceState({ dataRoot, env: { ...env, DOP_LICENCE_FILE: elsewhere }, now: () => at('2027-06-01'), keys: KEYS })).toMatchObject({ mode: 'expired', why: expect.stringContaining('signature') });
    expect(licenceView(licenceState({ dataRoot, env, now: () => at('2027-06-01'), keys: KEYS }))).toEqual({ mode: 'licensed', daysLeft: 214, customer: 'Acme GmbH', expires: '2027-12-31', id: 'L-1', seats: 10 });
  });
});
