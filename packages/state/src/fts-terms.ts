/**
 * SQLite FTS5's tokenizer `porter unicode61 remove_diacritics 2` (the one of state.db's FTS5 tables) without SQLite:
 * the record mode (ADR 0001 §2.3) indexes facts and chunks in the store by the same terms FTS5 makes, so a search ranks
 * as it did in SQLite (the store scores `terms` with FTS5's BM25).
 *
 * - unicode61: a table read from SQLite itself (scripts/fts-table.mjs → fts-table.ts): for every code point, a separator,
 *   a character kept as it is, or what it folds to (lower case, diacritics removed);
 * - porter: FTS5's own Porter stemmer (fts5_tokenize.c), on the token's UTF-8 bytes; tokens shorter than 3 or longer
 *   than 64 bytes are kept as they are, and a byte other than a e i o u (y) is a consonant, as there.
 *
 * test/fts-terms.test.ts compares both with SQLite's FTS5 on a corpus of real texts.
 */
import { FTS_RUNS } from './fts-table.js';
import { searchWords } from './knowledge.js';

const STARTS = FTS_RUNS.map((r) => r[0]);

/** The run a code point falls in, or undefined. */
function runOf(cp: number): (typeof FTS_RUNS)[number] | undefined {
  let lo = 0, hi = STARTS.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (STARTS[m]! <= cp) lo = m + 1; else hi = m - 1;
  }
  const r = FTS_RUNS[hi];
  return r && cp <= r[1] ? r : undefined;
}

/** unicode61 remove_diacritics 2: the tokens of a text, folded, in order. */
export function unicode61(text: string): string[] {
  const out: string[] = [];
  let tok = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    // a lone surrogate reaches SQLite as U+FFFD (a separator)
    const r = cp >= 0xd800 && cp <= 0xdfff ? undefined : runOf(cp);
    if (!r || r[2] === 0) { if (tok) out.push(tok); tok = ''; continue; }
    if (r[2] === 1) tok += ch;
    else tok += typeof r[3] === 'number' ? String.fromCodePoint(cp + r[3]) : (r[3] ?? '');
  }
  if (tok) out.push(tok);
  return out;
}

// ---------------------------------------------------------------- FTS5's Porter stemmer, byte for byte
const A = 97, E = 101, I = 105, O = 111, U = 117, Y = 121;
const isVowel = (c: number, yIsVowel: boolean): boolean => c === A || c === E || c === I || c === O || c === U || (yIsVowel && c === Y);

/** The end of the first vowel-consonant sequence of b[from, from + n), or 0. */
function gobbleVC(b: number[], from: number, n: number, prevCons: boolean): number {
  let cons = prevCons;
  let i = 0;
  for (; i < n; i++) { cons = !isVowel(b[from + i]!, cons); if (!cons) break; }
  for (i++; i < n; i++) { cons = !isVowel(b[from + i]!, cons); if (cons) return i + 1; }
  return 0;
}
const mGt0 = (b: number[], n: number) => gobbleVC(b, 0, n, false) !== 0;
const mGt1 = (b: number[], n: number) => { const k = gobbleVC(b, 0, n, false); return k !== 0 && gobbleVC(b, k, n - k, true) !== 0; };
const mEq1 = (b: number[], n: number) => { const k = gobbleVC(b, 0, n, false); return k !== 0 && gobbleVC(b, k, n - k, true) === 0; };
function oStar(b: number[], n: number): boolean {
  const last = b[n - 1];
  if (last === 119 || last === 120 || last === Y) return false;
  let mask = 0, cons = false;
  for (let i = 0; i < n; i++) { cons = !isVowel(b[i]!, cons); mask = (mask << 1) + (cons ? 1 : 0); }
  return (mask & 7) === 5;
}
const mGt1SorT = (b: number[], n: number) => (b[n - 1] === 115 || b[n - 1] === 116) && mGt1(b, n);
function hasVowel(b: number[], n: number): boolean {
  for (let i = 0; i < n; i++) if (isVowel(b[i]!, i > 0)) return true;
  return false;
}
const codes = (s: string) => [...s].map((c) => c.charCodeAt(0));
function ends(b: number[], n: number, s: number[]): boolean {
  if (n <= s.length) return false;
  for (let i = 0; i < s.length; i++) if (b[n - s.length + i] !== s[i]) return false;
  return true;
}

type Cond = (b: number[], n: number) => boolean;
/** Rules grouped by the suffix's next-to-last letter: the first suffix that matches decides (its condition or nothing). */
type Rules = Record<string, [suffix: number[], cond: Cond | null, out: number[]][]>;
const rules = (r: Record<string, [string, Cond | null, string][]>): Rules => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.map(([s, c, o]) => [codes(s), c, codes(o)])]));

function apply(b: number[], n: number, rs: Rules): number {
  const key = n >= 2 ? String.fromCharCode(b[n - 2]!) : '';
  for (const [s, cond, out] of rs[key] ?? []) {
    if (!ends(b, n, s)) continue;
    const stem = n - s.length;
    if (cond && !cond(b, stem)) return n;
    for (let i = 0; i < out.length; i++) b[stem + i] = out[i]!;
    return stem + out.length;
  }
  return n;
}

const STEP2 = rules({
  a: [['ational', mGt0, 'ate'], ['tional', mGt0, 'tion']],
  c: [['enci', mGt0, 'ence'], ['anci', mGt0, 'ance']],
  e: [['izer', mGt0, 'ize']],
  g: [['logi', mGt0, 'log']],
  l: [['bli', mGt0, 'ble'], ['alli', mGt0, 'al'], ['entli', mGt0, 'ent'], ['eli', mGt0, 'e'], ['ousli', mGt0, 'ous']],
  o: [['ization', mGt0, 'ize'], ['ation', mGt0, 'ate'], ['ator', mGt0, 'ate']],
  s: [['alism', mGt0, 'al'], ['iveness', mGt0, 'ive'], ['fulness', mGt0, 'ful'], ['ousness', mGt0, 'ous']],
  t: [['aliti', mGt0, 'al'], ['iviti', mGt0, 'ive'], ['biliti', mGt0, 'ble']],
});
const STEP3 = rules({
  a: [['ical', mGt0, 'ic']],
  s: [['ness', mGt0, '']],
  t: [['icate', mGt0, 'ic'], ['iciti', mGt0, 'ic']],
  u: [['ful', mGt0, '']],
  v: [['ative', mGt0, '']],
  z: [['alize', mGt0, 'al']],
});
const STEP4 = rules({
  a: [['al', mGt1, '']],
  c: [['ance', mGt1, ''], ['ence', mGt1, '']],
  e: [['er', mGt1, '']],
  i: [['ic', mGt1, '']],
  l: [['able', mGt1, ''], ['ible', mGt1, '']],
  n: [['ant', mGt1, ''], ['ement', mGt1, ''], ['ment', mGt1, ''], ['ent', mGt1, '']],
  o: [['ion', mGt1SorT, ''], ['ou', mGt1, '']],
  s: [['ism', mGt1, '']],
  t: [['ate', mGt1, ''], ['iti', mGt1, '']],
  u: [['ous', mGt1, '']],
  v: [['ive', mGt1, '']],
  z: [['ize', mGt1, '']],
});
const EED = codes('eed'), ED = codes('ed'), ING = codes('ing');
const STEP1B2 = rules({ a: [['at', null, 'ate']], b: [['bl', null, 'ble']], i: [['iz', null, 'ize']] });

/** FTS5's porter on one folded token. */
export function porter(token: string): string {
  const buf = Buffer.from(token, 'utf8');
  if (buf.length > 64 || buf.length < 3) return token;
  const b = [...buf];
  let n = b.length;
  // step 1a
  if (b[n - 1] === 115) {
    if (b[n - 2] === E) {
      if ((n > 4 && b[n - 4] === 115 && b[n - 3] === 115) || (n > 3 && b[n - 3] === I)) n -= 2;
      else n -= 1;
    } else if (b[n - 2] !== 115) n -= 1;
  }
  // step 1b
  let more = false;
  if (b[n - 2] === E) {
    if (ends(b, n, EED)) { if (mGt0(b, n - 3)) n -= 1; }
    else if (ends(b, n, ED) && hasVowel(b, n - 2)) { n -= 2; more = true; }
  } else if (b[n - 2] === 110) {
    if (ends(b, n, ING) && hasVowel(b, n - 3)) { n -= 3; more = true; }
  }
  if (more) {
    const m = apply(b, n, STEP1B2);
    if (m !== n) n = m;
    else {
      const c = b[n - 1]!;
      if (!isVowel(c, false) && c !== 108 && c !== 115 && c !== 122 && c === b[n - 2]) n--;
      else if (mEq1(b, n) && oStar(b, n)) b[n++] = E;
    }
  }
  // step 1c
  if (b[n - 1] === Y && hasVowel(b, n - 1)) b[n - 1] = I;
  n = apply(b, n, STEP2);
  n = apply(b, n, STEP3);
  n = apply(b, n, STEP4);
  // step 5a
  if (b[n - 1] === E && (mGt1(b, n - 1) || (mEq1(b, n - 1) && !oStar(b, n - 1)))) n--;
  // step 5b
  if (n > 1 && b[n - 1] === 108 && b[n - 2] === 108 && mGt1(b, n - 1)) n--;
  return Buffer.from(b.slice(0, n)).toString('utf8');
}

/** Every term of a text in order, repeats kept: what FTS5 indexes for it. */
export function ftsTerms(text: string): string[] { return unicode61(text).map(porter); }

/** The terms of a search: those of each word SQLite is asked (a word of two terms gives both), as FtsTerms.query. */
export function ftsQueryTerms(text: string): string[] { return searchWords(text).flatMap((w) => ftsTerms(w)); }
