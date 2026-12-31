#!/usr/bin/env node
// Folds the changelog fragments (changelog.d/*.md, one per pull request) into the Unreleased part of CHANGELOG.md
// and deletes them, so parallel pull requests never edit CHANGELOG.md itself (changelog.d/README.md has the format).
//   node hack/changelog-fold.mjs [<checkout>]                 fold, write CHANGELOG.md, delete the fragments
//   node hack/changelog-fold.mjs --dry-run [<checkout>]       print the CHANGELOG.md it would write, change nothing
//   node hack/changelog-fold.mjs --check [<checkout>]         only check the fragments (exit 1 on a bad one)
//   node hack/changelog-fold.mjs --release <version> [--date YYYY-MM-DD] [--summary <file>] [<checkout>]
//        fold, then move the Unreleased part under "## [<version>] - <date>" (the summary file's text first) and
//        leave an empty "## [Unreleased]" above it: step 1 of docs/release.md.
// A fragment is a list of "- " items, under "### <Section>" headings or none. Items with no heading join the plain
// list at the top of Unreleased; items under a heading join that heading of Unreleased, made (Added, Changed,
// Deprecated, Removed, Fixed, Security first, then any other in the order met) when Unreleased has none. Fragments
// are taken in the order of their file names.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FRAGMENT_DIR = 'changelog.d';
const ORDER = ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security'];
const UNRELEASED = '## [Unreleased]';

/** The fragment files of a checkout, sorted: every *.md of changelog.d but its README.md. */
export function fragmentFiles(root) {
  const d = join(root, FRAGMENT_DIR);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md').sort();
}

/** One fragment as { sections: Map<heading|'', item text[]> } or { error }. An item keeps its continuation lines. */
export function parseFragment(text) {
  const sections = new Map();
  let cur = '', item = null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const h = /^###\s+(.+?)\s*$/.exec(l);
    if (h) { item = null; cur = h[1]; if (!sections.has(cur)) sections.set(cur, []); continue; }
    if (/^#{1,2}\s/.test(l) || /^#{4,}\s/.test(l)) return { error: `line ${i + 1}: only "### <Section>" headings belong in a fragment` };
    if (/^- /.test(l)) { if (!sections.has(cur)) sections.set(cur, []); item = [l]; sections.get(cur).push(item); continue; }
    if (l.trim() === '') { if (item) item.push(''); continue; }
    if (item && /^\s+\S/.test(l)) { item.push(l); continue; }
    return { error: `line ${i + 1}: text outside a "- " item` };
  }
  const out = new Map();
  for (const [k, items] of sections) {
    const texts = items.map((it) => { while (it.length && it[it.length - 1] === '') it.pop(); return it.join('\n'); });
    if (texts.length) out.set(k, texts);
  }
  if (out.size === 0) return { error: 'no "- " item' };
  return { sections: out };
}

/** CHANGELOG.md with the fragments' items added to its Unreleased part. */
export function fold(changelog, fragments) {
  const lines = changelog.split('\n');
  const start = lines.indexOf(UNRELEASED);
  if (start < 0 || lines.indexOf(UNRELEASED, start + 1) >= 0) throw new Error(`CHANGELOG.md needs exactly one "${UNRELEASED}" line`);
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  // the Unreleased part as a plain block and its ### blocks, each a list of lines without the trailing blank ones
  const body = lines.slice(start + 1, end);
  const plain = [], heads = new Map();
  let cur = plain;
  for (const l of body) {
    const h = /^###\s+(.+?)\s*$/.exec(l);
    if (h) { cur = heads.get(h[1]) ?? []; heads.set(h[1], cur); continue; }
    cur.push(l);
  }
  const trim = (a) => { while (a.length && a[0] === '') a.shift(); while (a.length && a[a.length - 1] === '') a.pop(); return a; };
  trim(plain); for (const a of heads.values()) trim(a);
  for (const f of fragments) {
    for (const [k, items] of f.sections) {
      const into = k === '' ? plain : heads.get(k) ?? (heads.set(k, []), heads.get(k));
      into.push(...items.flatMap((t) => t.split('\n')));
    }
  }
  const named = [...heads.keys()];
  const order = [...ORDER.filter((k) => heads.has(k)), ...named.filter((k) => !ORDER.includes(k))];
  const part = [UNRELEASED, ''];
  if (plain.length) part.push(...plain, '');
  for (const k of order) if (heads.get(k).length) part.push(`### ${k}`, '', ...heads.get(k), '');
  return [...lines.slice(0, start), ...part, ...lines.slice(end)].join('\n');
}

/** The Unreleased part moved under "## [<version>] - <date>", an empty Unreleased above it. */
export function cut(changelog, version, date, summary = '') {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a version: ${version}`);
  if (changelog.includes(`## [${version}]`)) throw new Error(`CHANGELOG.md already has ${version}`);
  const head = `${UNRELEASED}\n\n## [${version}] - ${date}\n\n${summary.trim() ? `${summary.trim()}\n\n` : ''}`;
  return changelog.replace(`${UNRELEASED}\n\n`, head);
}

function main(argv) {
  const a = [...argv];
  const take = (flag) => { const i = a.indexOf(flag); if (i < 0) return undefined; const v = a[i + 1]; a.splice(i, 2); if (!v) throw new Error(`${flag} needs a value`); return v; };
  const has = (flag) => { const i = a.indexOf(flag); if (i < 0) return false; a.splice(i, 1); return true; };
  const check = has('--check'), dry = has('--dry-run');
  const version = take('--release'), date = take('--date') ?? new Date().toISOString().slice(0, 10), summaryFile = take('--summary');
  const root = resolve(a[0] ?? join(fileURLToPath(new URL('.', import.meta.url)), '..'));
  const files = fragmentFiles(root);
  const parsed = files.map((f) => ({ f, ...parseFragment(readFileSync(join(root, FRAGMENT_DIR, f), 'utf8')) }));
  const bad = parsed.filter((p) => p.error);
  for (const p of bad) console.error(`${FRAGMENT_DIR}/${p.f}: ${p.error}`);
  if (bad.length) return 1;
  if (check) { console.log(`${files.length} changelog fragment(s), all well formed`); return 0; }
  const path = join(root, 'CHANGELOG.md');
  let md = fold(readFileSync(path, 'utf8'), parsed);
  if (version) md = cut(md, version, date, summaryFile ? readFileSync(summaryFile, 'utf8') : '');
  if (dry) { process.stdout.write(md); return 0; }
  writeFileSync(path, md);
  for (const f of files) rmSync(join(root, FRAGMENT_DIR, f));
  console.log(`folded ${files.length} fragment(s) into CHANGELOG.md${version ? `, cut ${version}` : ''}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
