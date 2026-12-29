import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ftsQueryTerms, ftsTerms, porter, unicode61 } from '../src/fts-terms.js';
import { FtsTerms } from '../src/search-eval.js';
import { FTS_SQLITE } from '../src/fts-table.js';
import { DatabaseSync } from 'node:sqlite';

// The record mode's tokenizer (no SQLite) against SQLite's FTS5 itself, on this repository's own texts and words.
const ROOT = join(__dirname, '..', '..', '..');
function texts(): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    for (const n of readdirSync(d)) {
      if (n === 'node_modules' || n.startsWith('.') || n === 'dist') continue;
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) { if (depth < 4) walk(p, depth + 1); continue; }
      if (/\.(md|ts)$/.test(n) && st.size < 400_000) out.push(readFileSync(p, 'utf8'));
    }
  };
  walk(join(ROOT, 'docs'), 0);
  walk(join(ROOT, 'packages', 'state', 'src'), 0);
  return out;
}

// it walks the docs and the code and sweeps the code points: seconds on a shared CI runner, not milliseconds
describe('FTS5 terms without SQLite', { timeout: 60_000 }, () => {
  const f = new FtsTerms();
  it('the table comes from the SQLite this runs on', () => {
    const v = (new DatabaseSync(':memory:').prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
    // a newer SQLite may fold a few new letters; regenerate with scripts/fts-table.mjs when this fails
    expect(v.split('.').slice(0, 2)).toEqual(FTS_SQLITE.split('.').slice(0, 2));
  });

  it('every word of the docs and the code stems as FTS5 stems it', () => {
    const words = new Set<string>();
    for (const t of texts()) for (const w of unicode61(t)) words.add(w);
    expect(words.size).toBeGreaterThan(5000);
    const bad: string[] = [];
    for (const w of words) { const want = f.terms(w); if (want.length !== 1 || want[0] !== porter(w)) bad.push(`${w}: ${porter(w)} != ${want.join(' ')}`); }
    expect(bad.slice(0, 20)).toEqual([]);
  });

  it('whole texts give the same terms in the same order', () => {
    const ts = texts();
    let n = 0;
    for (const t of ts) for (const part of t.split(/\n\n+/)) { if (n++ > 4000) break; expect(ftsTerms(part)).toEqual(f.terms(part)); }
  });

  it('other scripts, accents, digits, emoji, odd characters', () => {
    const samples = [
      'Привет, мир! Ёлки-палки 2026 года', 'Straße Ærøskøbing naïve café résumé façade', 'Ǆemal ǅ ǆ ŉ İstanbul ıi', '日本語のテキスト 中文 한국어',
      'ﬁle ﬂow Ⅻ ① ²³ ½', '🙂 emoji 👍🏽 text', 'tab\there\u00a0nbsp\u200bzw', 'snake_case kebab-case dot.case CamelCase',
      'running runs ran runner happily generalization conditional rational relational', 'caresses ponies ties caress cats feed agreed plastered motoring sing',
      'conflated troubled sized hopping tanned falling hissing fizzed failing filing', 'happy sky triplicate formative formalize electriciti electrical hopeful goodness',
      'revival allowance inference airliner gyroscopic adjustable defensible irritant replacement adjustment dependent adoption homologou communism activate angulariti homologous effective bowdlerize',
      'probate rate cease controll roll', 'a ab abc abcd', 'x'.repeat(70), 'é'.repeat(40), '\ud800 lone \udfff surrogates',
    ];
    for (const s of samples) expect(ftsTerms(s), s).toEqual(f.terms(s));
    for (const s of samples) expect(ftsQueryTerms(s), s).toEqual(f.query(s));
  });

  it('every code point between two letters splits or folds as SQLite does (a sample of each run)', () => {
    let cp = 1;
    while (cp < 0x30000) {
      if (cp < 0xd800 || cp > 0xdfff) { const s = `q${String.fromCodePoint(cp)}q`; expect(ftsTerms(s), `U+${cp.toString(16)}`).toEqual(f.terms(s)); }
      cp += cp < 0x3000 ? 1 : 7;
    }
  });
});
