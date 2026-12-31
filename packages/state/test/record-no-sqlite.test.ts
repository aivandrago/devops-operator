import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// dop keeps nothing in SQLite: no source of any package loads it.
it('no package loads node:sqlite', () => {
  const root = join(__dirname, '..', '..');
  const hits: string[] = [];
  let files = 0;
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|mjs|js)$/.test(n)) { files++; if (/['"]node:sqlite['"]/.test(readFileSync(p, 'utf8'))) hits.push(p.slice(root.length + 1)); }
    }
  };
  for (const pkg of readdirSync(root)) { try { walk(join(root, pkg, 'src')); } catch { /* no sources */ } }
  expect(files).toBeGreaterThan(100);
  expect(hits).toEqual([]);
});
