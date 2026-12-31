import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ftsQueryTerms, ftsTerms, porter } from '../src/index.js';

// The tokenizer of the text search against what SQLite's FTS5 (`porter unicode61 remove_diacritics 2`, 3.54.1) gave for the
// same words, texts and code points: fts-terms.golden.json. Records keep the terms they were indexed with, so another
// answer here means that the texts already stored are no longer found.
const golden = JSON.parse(readFileSync(join(__dirname, 'fts-terms.golden.json'), 'utf8')) as {
  stems: Record<string, string>; same: string[]; texts: [string, string[], string[]][]; points: { count: number; sha256: string };
};

describe('the terms of the text search', () => {
  it('words stem as they did', () => {
    const words = Object.entries(golden.stems);
    expect(words.length).toBeGreaterThan(1500);
    expect(words.filter(([w, stem]) => porter(w) !== stem)).toEqual([]);
    expect(golden.same.filter((w) => porter(w) !== w)).toEqual([]);
  });

  it('other scripts, accents, digits, emoji, odd characters', () => {
    for (const [text, terms, query] of golden.texts) {
      expect(ftsTerms(text), text).toEqual(terms);
      expect(ftsQueryTerms(text), text).toEqual(query);
    }
  });

  it('every code point between two letters splits or folds as it did', () => {
    const h = createHash('sha256');
    let cp = 1, n = 0;
    while (cp < 0x30000) {
      if (cp < 0xd800 || cp > 0xdfff) { h.update(`${cp.toString(16)}:${ftsTerms(`q${String.fromCodePoint(cp)}q`).join(' ')}\n`); n++; }
      cp += cp < 0x3000 ? 1 : 7;
    }
    expect({ count: n, sha256: h.digest('hex') }).toEqual(golden.points);
  });
});
