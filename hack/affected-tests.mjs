#!/usr/bin/env node
// The tests a pull request needs, from the files it changes: one shell command line, or FULL.
//   node hack/affected-tests.mjs [--base <ref>] [--files <list>|-] [--explain]
// --base: the branch the PR goes into (default origin/main); the change is `git diff base...HEAD` (from the merge-base).
// --files: a list of changed paths instead of git (one per line; - reads standard input).
// --explain: why each test is in, on standard error; the command stays alone on standard output.
//
// Rules (owner 2026-12-30): a changed package runs its own tests and those of every package that depends on it,
// transitively (package.json workspaces). Browser tests (*.browser.test.ts and the groups of ui.browser.test.ts) run
// only when browser code changed: packages/<p>/ui/** or ui-src/** (built into ui/), a browser test helper, a Playwright
// config. A changed test file runs itself; a changed test helper runs the tests that import it. Docs (docs/**, *.md,
// changelog.d/**) and other files outside packages/ run the tests that read them, plus tsc. FULL when shared config
// changes (root package.json, package-lock.json, root tsconfig*.json, vitest config, CI config, the store module in
// hack/) or the graph cannot be computed. The release train runs the full suite on every ride whatever this says.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UI_BROWSER = 'packages/cli/test/ui.browser.test.ts';
// the groups the full suite runs ui.browser.test.ts in (train/mac-run.sh, mode full): together they are the whole file
export const UI_GROUPS = ['ui files|sign in', 'connect a service', 'chat:', 'two profiles'];

const FULL_FILES = [
  [/^package\.json$/, 'the root package.json'],
  [/^package-lock\.json$/, 'the lockfile'],
  [/^tsconfig[^/]*\.json$/, 'a root tsconfig'],
  [/^vitest\.(config|workspace)\.[cm]?[jt]s$/, 'the vitest config'],
  [/^\.(github|gitea)\//, 'CI config'],
  [/^\.(npmrc|nvmrc|node-version)$/, 'the npm/node setup'],
  [/^hack\/(store-module\.json|fetch-store-module\.mjs)$/, 'the store module every store test loads'],
  [/^hack\/(test|vitest)[^/]*$/, 'a test helper shared by all packages'],
];
const PLAYWRIGHT_CONFIG = /(^|\/)playwright\.config\.[cm]?[jt]s$/;
const DOCS = /^(docs\/|changelog\.d\/)|\.md$/;
const isTest = (f) => /\.test\.[cm]?[jt]s$/.test(f);
const isBrowserTest = (f) => /\.browser\.test\.[cm]?[jt]s$/.test(f);
const CODE = /\.([cm]?[jt]s|tsx|jsx)$/;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function walk(root, dir, out) {
  if (!existsSync(join(root, dir))) return out;
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(root, p, out); } else out.push(p);
  }
  return out;
}

/** The workspace graph and the text of every file under packages/<p>/test, read from a checkout. */
export function loadRepo(root) {
  const top = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const ws = Array.isArray(top.workspaces) ? top.workspaces : top.workspaces?.packages;
  if (!Array.isArray(ws) || !ws.length) throw new Error('package.json has no workspaces');
  const dirs = ws.flatMap((w) => {
    if (!w.endsWith('/*')) return [w.replace(/\/$/, '')];
    const base = w.slice(0, -2);
    return readdirSync(join(root, base)).map((d) => `${base}/${d}`).filter((d) => existsSync(join(root, d, 'package.json')));
  });
  const metas = dirs.map((dir) => ({ dir, pkg: JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) }));
  const names = new Set(metas.map((m) => m.pkg.name));
  const packages = metas.map(({ dir, pkg }) => ({
    dir,
    name: pkg.name,
    deps: [...new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(pkg[k] ?? {})))].filter((d) => names.has(d) && d !== pkg.name),
  }));
  const tests = {};
  for (const p of packages) for (const f of walk(root, `${p.dir}/test`, [])) tests[f] = CODE.test(f) ? readFileSync(join(root, f), 'utf8') : '';
  return { packages, tests };
}

/**
 * What to run for these changed paths. repo: { packages: [{ dir, name, deps }], tests: { path: text } } (the files
 * under each package's test/; text only matters for code files). Returns { full, why, files, dirs, browserDirs,
 * browserFiles, groups } or { full: true, why } — paths relative to the repo root.
 */
export function plan(changed, repo) {
  const why = [];
  const fullWhy = (r) => ({ full: true, why: [...why, `FULL: ${r}`] });
  const byDir = new Map(repo.packages.map((p) => [p.dir, p]));
  const byName = new Map(repo.packages.map((p) => [p.name, p]));
  for (const p of repo.packages) for (const d of p.deps) if (!byName.has(d)) return fullWhy(`${p.name} depends on ${d}, not a workspace`);
  const dependents = (start) => {
    const seen = new Set([start.dir]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of repo.packages) if (!seen.has(p.dir) && p.deps.some((d) => seen.has(byName.get(d).dir))) { seen.add(p.dir); grew = true; }
    }
    return repo.packages.filter((p) => seen.has(p.dir)).map((p) => p.dir); // workspace order
  };
  const testPaths = Object.keys(repo.tests);
  const testsOf = (dir) => testPaths.filter((f) => f.startsWith(`${dir}/test/`) && isTest(f));
  const importers = (helper) => {
    // the tests that import a helper, also through other helpers (cycle-safe); a non-code file: by its file name
    const out = new Set();
    const queue = [helper];
    const seen = new Set(queue);
    while (queue.length) {
      const h = queue.shift();
      const stem = basename(h).replace(CODE, '');
      const re = CODE.test(h) ? new RegExp(`['"\`][^'"\`]*/${esc(stem)}(\\.[cm]?[jt]s)?['"\`]`) : new RegExp(`(^|[^\\w.-])${esc(basename(h))}($|[^\\w.-])`);
      for (const f of testPaths) {
        if (seen.has(f) || !re.test(repo.tests[f])) continue;
        seen.add(f);
        if (isTest(f)) out.add(f); else if (CODE.test(f)) queue.push(f);
      }
    }
    return [...out];
  };
  // a test that points at the repo root ('../../..' from packages/<p>/test)
  const ANCHOR = /['"`]\.\.\/\.\.\/\.\.\/?['"`]|['"`]\.\.['"`]\s*,\s*['"`]\.\.['"`]\s*,\s*['"`]\.\.['"`]/;
  const readers = (path) => {
    // the tests that read a repo file outside packages/: '../../../docs/x.md', '../../../examples/agents', or a test
    // with a repo-root path that names the file or a folder it is in ('docs', 'README.md'); a .md in a package: the
    // tests of that package that name it
    const parts = path.split('/');
    const inPkg = /^packages\/[^/]+\//.exec(path)?.[0];
    const names = (inPkg ? [basename(path)] : parts.map((_, i) => parts.slice(0, i + 1).join('/'))).map(esc).join('|');
    const rel = new RegExp(`\\.\\./\\.\\./\\.\\./(${names})/?['"\`]`);
    const quoted = new RegExp(`['"\`/](${names})/?['"\`]`);
    const reads = (text, f) => {
      if (inPkg) return f.startsWith(inPkg) && quoted.exec(text);
      return rel.exec(text) ?? (ANCHOR.test(text) ? quoted.exec(text) : null);
    };
    const out = new Map();
    for (const f of testPaths) {
      const m = CODE.test(f) ? reads(repo.tests[f], f) : null;
      if (!m) continue;
      if (isTest(f)) out.set(f, m[1]); else for (const t of importers(f)) if (!out.has(t)) out.set(t, `${m[1]} (via ${basename(f)})`);
    }
    return out;
  };

  const pkgs = new Map(); // dir → reason: the package's own tests, no browser files
  const files = new Map(); // test file → reason
  const browserFiles = new Map();
  let browserPkgs = null; // reason: browser code changed → the browser files of every affected package
  const addPkg = (p, r) => {
    for (const d of dependents(p)) if (!pkgs.has(d)) pkgs.set(d, d === p.dir ? r : `${r} → ${byDir.get(d).name} depends on it`);
  };

  for (const f of changed) {
    const hit = FULL_FILES.find(([re]) => re.test(f));
    if (hit) return fullWhy(`${f} (${hit[1]})`);
    if (PLAYWRIGHT_CONFIG.test(f)) { browserPkgs ??= `${f}: Playwright config`; continue; }
    const m = /^(packages\/[^/]+)\/(.*)$/.exec(f);
    if (m && !DOCS.test(f)) {
      const p = byDir.get(m[1]);
      if (!p) return fullWhy(`${f}: ${m[1]} is not a workspace (graph unknown)`);
      const rest = m[2];
      if (!rest.startsWith('test/')) {
        addPkg(p, `${f} changed ${p.name}`);
        if (rest.startsWith('ui/') || rest.startsWith('ui-src/')) browserPkgs ??= `${f}: UI code`;
        continue;
      }
      if (isTest(rest)) {
        if (f === UI_BROWSER || isBrowserTest(f)) browserFiles.set(f, `${f} changed`); else files.set(f, `${f} changed`);
        continue;
      }
      const snap = /^test\/__snapshots__\/([^/]+)/.exec(rest);
      if (snap) {
        const seg = snap[1].replace(/\.snap$/, '');
        const own = testsOf(p.dir).filter((t) => basename(t) === seg || basename(t).startsWith(`${seg}.`));
        if (own.length) { for (const t of own) (isBrowserTest(t) ? browserFiles : files).set(t, `${f}: its snapshot`); continue; }
        addPkg(p, `${f}: snapshot of no known test file`);
        continue;
      }
      // a test helper or fixture: the tests that use it; browser code when it drives a browser or only browser tests use it
      const users = importers(f);
      if (!users.length) { addPkg(p, `${f}: a test helper no test names (all of ${p.name} and its dependents)`); continue; }
      const browser = /playwright/.test(repo.tests[f] ?? '') || users.every((t) => isBrowserTest(t) || t === UI_BROWSER);
      for (const t of users) {
        if (isBrowserTest(t) || t === UI_BROWSER) { if (browser) browserFiles.set(t, `${f}: browser helper it imports`); } else files.set(t, `${f}: helper it imports`);
      }
      continue;
    }
    // outside packages/ (or a .md anywhere): the tests that read it, never browser files (no browser code changed)
    const users = [...readers(f)].filter(([t]) => !isBrowserTest(t) && t !== UI_BROWSER);
    if (users.length) for (const [t, name] of users) { if (!files.has(t)) files.set(t, `${f}: the test reads ${name}`); }
    else why.push(`${f}: no test reads it (tsc only)`);
  }

  const dirs = [...pkgs.keys()];
  for (const [d, r] of pkgs) why.push(`${d}/test${browserPkgs ? '' : ' (no browser files)'}: ${r}`);
  const inPkg = (t) => dirs.some((d) => t.startsWith(`${d}/test/`));
  const out = { full: false, why, dirs, files: [], browserDirs: [], browserFiles: [], groups: false };
  for (const [t, r] of files) if (!inPkg(t)) { out.files.push(t); why.push(`${t}: ${r}`); }
  if (browserPkgs) {
    const bd = dirs.filter((d) => testsOf(d).some((t) => isBrowserTest(t) || t === UI_BROWSER));
    out.browserDirs = bd;
    out.groups = bd.some((d) => UI_BROWSER.startsWith(`${d}/`));
    if (bd.length) why.push(`browser files of ${bd.join(', ')}${out.groups ? ' + the ui.browser.test.ts groups' : ''}: ${browserPkgs}`);
  }
  for (const [t, r] of browserFiles) {
    if (out.browserDirs.some((d) => t.startsWith(`${d}/test/`))) continue;
    if (t === UI_BROWSER) { if (!out.groups) why.push(`the ui.browser.test.ts groups: ${r}`); out.groups = true; } else { out.browserFiles.push(t); why.push(`${t} (browser): ${r}`); }
  }
  return out;
}

const q = (s) => (/^[\w./@:=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The shell command line for a plan: tsc, then the vitest runs (in parallel when more than one), or FULL. */
export function command(p) {
  if (p.full) return 'FULL';
  const runs = [];
  const unit = [...p.dirs.map((d) => `${d}/test/`), ...p.files];
  if (unit.length) {
    // the browser files of an affected package run only in browser mode; ui.browser.test.ts always runs in its groups
    const ex = p.browserDirs.length ? [UI_BROWSER] : [UI_BROWSER, '**/*.browser.test.ts'];
    runs.push(['npx vitest run', ...unit, ...ex.map((e) => `--exclude ${q(e)}`), '--maxWorkers=4'].join(' '));
  }
  if (p.browserFiles.length) runs.push(['npx vitest run', ...p.browserFiles, '--maxWorkers=4'].join(' '));
  if (p.groups) for (const g of UI_GROUPS) runs.push(`npx vitest run ${UI_BROWSER} -t ${q(g)}`);
  if (!runs.length) return 'npx tsc -b';
  if (runs.length === 1) return `npx tsc -b && ${runs[0]}`;
  return `npx tsc -b && { ${runs.map((r) => `${r} &`).join(' ')} r=0; for j in $(jobs -p); do wait $j || r=1; done; exit $r; }`;
}

function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const explain = argv.includes('--explain');
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const say = (lines) => { if (explain) for (const l of lines) process.stderr.write(`# ${l}\n`); };
  let changed;
  try {
    const list = arg('--files');
    if (list !== undefined) changed = readFileSync(list === '-' ? 0 : list, 'utf8').split('\n');
    else {
      const base = arg('--base') ?? 'origin/main';
      changed = execFileSync('git', ['-C', root, 'diff', '--name-only', '--no-renames', `${base}...HEAD`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\n');
    }
    changed = [...new Set(changed.map((l) => l.trim()).filter(Boolean))];
  } catch (e) {
    say([`FULL: the changed files cannot be read (${String(e.message).split('\n')[0]})`]);
    console.log('FULL');
    return;
  }
  let p;
  try { p = plan(changed, loadRepo(root)); } catch (e) { p = { full: true, why: [`FULL: the workspace graph cannot be computed (${e.message})`] }; }
  if (!p.full) {
    // a deleted test file is no filter: vitest would find no file for it
    const keep = (f) => existsSync(join(root, f)) && statSync(join(root, f)).isFile();
    p.files = p.files.filter(keep);
    p.browserFiles = p.browserFiles.filter(keep);
  }
  say([`${changed.length} changed file(s)`, ...p.why]);
  console.log(command(p));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
