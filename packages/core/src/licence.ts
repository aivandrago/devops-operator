/**
 * The licence of an install (docs/licence.md): an offline file signed with ed25519, and a 30-day trial without one.
 *
 * - Off unless DOP_LICENCE_CHECK=1: then nothing here changes anything.
 * - Never phones home: the file is checked against public keys built into this build, the trial is counted from the
 *   first start recorded in the data folder.
 * - After the licence or the trial ends the install is read-only: the dashboard, the API's reads, exports and backups
 *   work; no new work is taken, nothing is changed. Installing a valid licence ends that at once.
 */
import { createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The public keys a licence may be signed with (SPKI DER, base64). The newest first; old ones stay to keep old licences valid. */
export const LICENCE_KEYS: readonly string[] = [
  'MCowBQYDK2VwAyEACEEwK76COiQo4OPeFR7foaoNEvhPebm6b/2Jj8B0EBA=',
];

export const TRIAL_DAYS = 30;
const DAY = 86_400_000;

export interface LicenceTerms {
  /** An id of ours, quoted on invoices and in support. */
  id: string;
  customer: string;
  /** ISO dates (YYYY-MM-DD). The licence is valid from `issued` to the end of `expires` (UTC). */
  issued: string;
  expires: string;
  /** How many profiles (work spaces) may run; absent = any. */
  profiles?: number;
  /** How many people may sign in with a code; absent = any. */
  seats?: number;
  /** Named extras; absent = the standard product. */
  features?: string[];
}

export interface LicenceFile { licence: LicenceTerms; sig: string }

export type LicenceState =
  | { mode: 'off' }
  | { mode: 'licensed'; terms: LicenceTerms; daysLeft: number }
  | { mode: 'trial'; started: string; daysLeft: number }
  | { mode: 'expired'; why: string; terms?: LicenceTerms };

/** Canonical bytes of the terms: keys sorted, no spaces. What is signed. */
export function licenceBytes(t: LicenceTerms): Buffer {
  const sort = (v: unknown): unknown => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v);
  return Buffer.from(JSON.stringify(sort(t)));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Check a licence file's shape and signature; returns the terms or why not. */
export function checkLicence(text: string, keys: readonly string[] = LICENCE_KEYS): { ok: true; terms: LicenceTerms } | { ok: false; why: string } {
  let f: LicenceFile;
  try { f = JSON.parse(text) as LicenceFile; } catch { return { ok: false, why: 'the licence file is not JSON' }; }
  const t = f?.licence;
  if (!t || typeof t !== 'object' || typeof f.sig !== 'string') return { ok: false, why: 'the licence file has no licence or no sig' };
  if (typeof t.id !== 'string' || !t.id || typeof t.customer !== 'string' || !t.customer) return { ok: false, why: 'the licence names no id or customer' };
  if (!DATE.test(String(t.issued)) || !DATE.test(String(t.expires))) return { ok: false, why: 'issued and expires are dates (YYYY-MM-DD)' };
  for (const k of ['profiles', 'seats'] as const) if (t[k] !== undefined && !(Number.isInteger(t[k]) && t[k]! > 0)) return { ok: false, why: `${k} is a whole number above 0` };
  if (t.features !== undefined && !(Array.isArray(t.features) && t.features.every((x) => typeof x === 'string'))) return { ok: false, why: 'features is a list of names' };
  const sig = Buffer.from(f.sig, 'base64');
  const good = keys.some((k) => {
    try { return verify(null, licenceBytes(t), createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }), sig); } catch { return false; }
  });
  if (!good) return { ok: false, why: 'the signature does not match: the file was changed, or it is not ours' };
  return { ok: true, terms: t };
}

export interface LicenceOptions {
  /** The data root: the trial's start is kept there (`licence-trial.json`), the installed licence too (`licence.json`). */
  dataRoot: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  keys?: readonly string[];
}

/** The licence file in use: DOP_LICENCE_FILE, else <data>/licence.json. */
export function licencePath(o: LicenceOptions): string {
  return (o.env ?? process.env).DOP_LICENCE_FILE || join(o.dataRoot, 'licence.json');
}

/** Where the install stands now. Records the trial's start on the first call with the check on. */
export function licenceState(o: LicenceOptions): LicenceState {
  const env = o.env ?? process.env;
  if (env.DOP_LICENCE_CHECK !== '1') return { mode: 'off' };
  const now = (o.now ?? Date.now)();
  const path = licencePath(o);
  if (existsSync(path)) {
    const c = checkLicence(readFileSync(path, 'utf8'), o.keys);
    if (!c.ok) return { mode: 'expired', why: `licence ${path}: ${c.why}` };
    const end = Date.parse(`${c.terms.expires}T00:00:00Z`) + DAY;
    if (now >= end) return { mode: 'expired', why: `the licence of ${c.terms.customer} ended on ${c.terms.expires}`, terms: c.terms };
    if (now < Date.parse(`${c.terms.issued}T00:00:00Z`)) return { mode: 'expired', why: `the licence of ${c.terms.customer} starts on ${c.terms.issued}`, terms: c.terms };
    return { mode: 'licensed', terms: c.terms, daysLeft: Math.ceil((end - now) / DAY) };
  }
  const trialFile = join(o.dataRoot, 'licence-trial.json');
  let started: number;
  try { started = Date.parse((JSON.parse(readFileSync(trialFile, 'utf8')) as { started: string }).started); } catch { started = NaN; }
  if (!Number.isFinite(started)) {
    // a damaged or missing record starts the trial now; a record moved back in time is not believed
    started = now;
    mkdirSync(dirname(trialFile), { recursive: true });
    writeFileSync(trialFile, `${JSON.stringify({ started: new Date(now).toISOString() })}\n`, { mode: 0o600 });
  }
  const end = Math.min(started, now) + TRIAL_DAYS * DAY;
  if (now >= end) return { mode: 'expired', why: `the ${TRIAL_DAYS}-day trial ended on ${new Date(end).toISOString().slice(0, 10)}: install a licence (dop admin licence install <file>)` };
  return { mode: 'trial', started: new Date(started).toISOString(), daysLeft: Math.ceil((end - now) / DAY) };
}

/** Read-only now? The reason, or undefined. */
export function readOnlyReason(s: LicenceState): string | undefined {
  return s.mode === 'expired' ? `read-only: ${s.why}` : undefined;
}

/** For /api/me and doctor: no signature, nothing secret. */
export function licenceView(s: LicenceState): Record<string, unknown> {
  if (s.mode === 'off') return { mode: 'off' };
  if (s.mode === 'trial') return { mode: 'trial', daysLeft: s.daysLeft, started: s.started };
  if (s.mode === 'licensed') return { mode: 'licensed', daysLeft: s.daysLeft, customer: s.terms.customer, expires: s.terms.expires, id: s.terms.id, ...(s.terms.profiles ? { profiles: s.terms.profiles } : {}), ...(s.terms.seats ? { seats: s.terms.seats } : {}) };
  return { mode: 'expired', why: s.why, ...(s.terms ? { customer: s.terms.customer, expires: s.terms.expires } : {}) };
}
