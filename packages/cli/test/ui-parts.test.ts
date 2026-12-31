/**
 * The dashboard in parts (shell.js UI_PARTS): the shell (shell.js and the head's scripts) runs at
 * once; each area's parts run when its address first opens. All are classic scripts in one scope, so a part can use
 * whatever the shell declares, but nothing may use a part before it is loaded. Checked here without a browser, by
 * TypeScript's own name resolution over the page's scripts:
 * - the shell uses no name a part declares (it runs before any part is in);
 * - a part uses only the shell and the parts listed with it for every area it belongs to;
 * - no top-level name is declared in two files (a later script would replace or break the earlier one);
 * - what a file reads while it loads is loaded before it;
 * - every script of the folder is in the head or in a part, every part exists, every area is loaded by drawPage.
 * - a class a part's own CSS styles, used by a file of an area without that part, gets the same properties there
 *   from what that area loads (the style is injected by the part when it runs: before the split, every page had it).
 * And the server's side: hashed names, immutable answers, the page's links and #dop-assets rewritten.
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { buildId, uiAssets, uiFile, uiHash } from '../src/ui-files.js';

const UI = join(import.meta.dirname, '../ui');
const HTML = readFileSync(join(UI, 'index.html'), 'utf8');
// the page's own script, the last one of index.html; the head's scripts run before it
const MAIN = 'shell.js';
const PAGE = readFileSync(join(UI, MAIN), 'utf8');
const HEAD = [...HTML.matchAll(/<script src="([\w.-]+\.js)"><\/script>/g)].map((m) => m[1]!).filter((f) => f !== MAIN);
const PARTS = runInNewContext(`(${/const UI_PARTS = (\{[^;]*?\});/.exec(PAGE)![1]!})`) as Record<string, string[]>;
const AREA = runInNewContext(`(${/const UI_AREA = (\{[^;]*?\});/.exec(PAGE)![1]!})`) as Record<string, string>;
const PART_FILES = [...new Set(Object.values(PARTS).flat())];
const SHELL = [MAIN, ...HEAD];

/** Every file's references to top-level names another file declares: file → name → declaring file. */
function crossRefs(files: Record<string, string>) {
  const libs = ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'];
  const opts: ts.CompilerOptions = { allowJs: true, checkJs: false, noEmit: true, target: ts.ScriptTarget.ES2022, lib: libs, types: [], noResolve: true };
  // TypeScript reads scripts by their extension: each file under a virtual /ui/<name>.js
  const path = (f: string) => `/ui/${f}${f.endsWith('.js') ? '' : '.js'}`;
  const back = new Map(Object.keys(files).map((f) => [path(f), f]));
  const host = ts.createCompilerHost(opts);
  const get = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, ...rest) => (back.has(name) ? ts.createSourceFile(name, files[back.get(name)!]!, lang, true, ts.ScriptKind.JS) : get(name, lang, ...rest));
  const exists = host.fileExists.bind(host);
  host.fileExists = (name) => back.has(name) || exists(name);
  const prog = ts.createProgram([...back.keys()], opts, host);
  const ch = prog.getTypeChecker();
  // the file of a declaration a name resolves to: a declared name only (not an expando like `window.x = …`, which
  // TypeScript counts as a declaration of `window`); a name of another file can only be a top-level one
  const ours = (d: ts.Declaration) => (ts.isVariableDeclaration(d) || ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isBindingElement(d) ? back.get(d.getSourceFile().fileName) : undefined);
  const refs: Record<string, Map<string, string>> = {};
  const at: Record<string, { name: string; decl: string; pos: number }[]> = {};
  // what a file reads while it loads (outside any function it only declares; an immediately called one runs)
  const atLoad: Record<string, { name: string; decl: string }[]> = {};
  const twice: string[] = [];
  for (const [p, f] of back) {
    const sf = prog.getSourceFile(p)!;
    const out = new Map<string, string>();
    refs[f] = out;
    at[f] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const p = node.parent;
        const name = (ts.isPropertyAccessExpression(p) && p.name === node) || ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isPropertyDeclaration(p)) && p.name === node) || (ts.isBindingElement(p) && p.propertyName === node) || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p);
        if (!name) {
          const s = ts.isShorthandPropertyAssignment(p) && p.name === node ? ch.getShorthandAssignmentValueSymbol(p) : ch.getSymbolAtLocation(node);
          const decl = (s?.declarations ?? []).map(ours).filter((x): x is string => !!x);
          if (decl.length && !decl.includes(f)) { out.set(node.text, decl[0]!); at[f]!.push({ name: node.text, decl: decl[0]!, pos: node.getStart() }); }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    atLoad[f] = [];
    const now = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isConstructorDeclaration(node)) return;
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        let c: ts.Node = node; while (ts.isParenthesizedExpression(c.parent)) c = c.parent;
        if (!(ts.isCallExpression(c.parent) && c.parent.expression === c)) return;
      }
      if (ts.isIdentifier(node)) { const r = at[f]!.find((x) => x.pos === node.getStart()); if (r) atLoad[f]!.push({ name: r.name, decl: r.decl }); }
      ts.forEachChild(node, now);
    };
    sf.statements.forEach(now);
    // a top-level name of this file that another file declares too
    for (const st of sf.statements) {
      const names = ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) ? [st.name] : ts.isVariableStatement(st) ? st.declarationList.declarations.map((d) => d.name) : [];
      for (const n of names) {
        if (!n || !ts.isIdentifier(n)) continue;
        const fs = new Set((ch.getSymbolAtLocation(n)?.declarations ?? []).map(ours).filter(Boolean));
        if (fs.size > 1) twice.push(`${n.text} (${[...fs].join(', ')})`);
      }
    }
  }
  return { refs, at, atLoad, twice: [...new Set(twice)] };
}

describe('the page in parts', () => {
  const code: Record<string, string> = { [MAIN]: PAGE };
  for (const f of [...HEAD, ...PART_FILES]) code[f] = readFileSync(join(UI, f), 'utf8');
  const { refs, at, atLoad, twice } = crossRefs(code);
  // window.dopX = … in one file, read in another
  const defines: Record<string, string> = {};
  for (const [f, c] of Object.entries(code)) for (const m of c.matchAll(/window\.(dop\w+)\s*=[^=]/g)) defines[m[1]!] = f;
  const uses = (f: string) => {
    const out = new Map(refs[f]);
    for (const m of code[f]!.matchAll(/window\.(dop\w+)/g)) { const d = defines[m[1]!]; if (d && d !== f) out.set(`window.${m[1]}`, d); }
    return out;
  };

  it('lists every script of the folder once: in the head or in a part', () => {
    const js = readdirSync(UI).filter((f) => f.endsWith('.js')).sort();
    // index.html is only the frame (asked for on every load): its script, style and Help's text are files of their own
    expect(HTML).not.toMatch(/<script>|<style>|id="dop-help"/);
    expect(HTML.trimEnd().endsWith(`<script src="${MAIN}"></script>\n</body>\n</html>`), `${MAIN} is the page's last script`).toBe(true);
    expect([...new Set([MAIN, ...HEAD, ...PART_FILES])].sort()).toEqual(js);
    expect(PART_FILES.filter((f) => HEAD.includes(f))).toEqual([]);
    for (const [v, a] of Object.entries(AREA)) expect(PARTS[a], `UI_AREA.${v}`).toBeDefined();
    for (const a of Object.keys(PARTS)) expect(PAGE, `drawPage loads ${a}`).toContain(`await uiNeed('${a}')`);
    // a part is a classic script: moved from the page, it keeps the page's strict mode; a script of its own is one
    // function called at once (connect.js, agents.js, …), its names its own
    for (const f of PART_FILES) expect(code[f], f).toMatch(/^(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\n)*('use strict';\n|\(\(\) => \{\n)/);
  });
  it('declares no top-level name in two files', () => {
    expect(twice).toEqual([]);
  });
  it('the shell uses a part only where it loaded it: its line in drawPage awaits uiNeed of an area of that part', () => {
    const bad: string[] = [];
    for (const f of SHELL) {
      for (const x of at[f]!.filter((r) => !SHELL.includes(r.decl))) {
        const line = code[f]!.slice(code[f]!.lastIndexOf('\n', x.pos) + 1, x.pos);
        const loaded = [...line.matchAll(/await uiNeed\('([\w-]+)'\)/g)].some((m) => PARTS[m[1]!]?.includes(x.decl));
        if (!loaded || f !== MAIN) bad.push(`${f}: ${x.name} (${x.decl})`);
      }
      for (const m of code[f]!.matchAll(/window\.(dop\w+)/g)) { const d = defines[m[1]!]; if (d && !SHELL.includes(d)) bad.push(`${f}: window.${m[1]} (${d})`); }
    }
    expect(bad).toEqual([]);
  });
  it('a file reads at load only what is loaded before it: the head before the page, the shell before a part, a part after the ones listed before it', () => {
    const bad: string[] = [];
    const order = [...HEAD, MAIN];
    for (const f of order) for (const r of atLoad[f]!) if (!order.includes(r.decl) || order.indexOf(r.decl) > order.indexOf(f)) bad.push(`${f}: ${r.name} (${r.decl})`);
    for (const f of PART_FILES) {
      for (const r of atLoad[f]!) {
        if (SHELL.includes(r.decl)) continue;
        for (const [a, fs] of Object.entries(PARTS)) if (fs.includes(f) && !(fs.includes(r.decl) && fs.indexOf(r.decl) < fs.indexOf(f))) bad.push(`${f} (${a}): ${r.name} (${r.decl})`);
      }
    }
    expect([...new Set(bad)]).toEqual([]);
  });
  it('a part uses only the shell and the parts loaded with it', () => {
    const bad: string[] = [];
    for (const f of PART_FILES) {
      const areas = Object.entries(PARTS).filter(([, fs]) => fs.includes(f)).map(([a]) => a);
      const ok = new Set(SHELL);
      for (const x of PARTS[areas[0]!]!) if (areas.every((a) => PARTS[a]!.includes(x))) ok.add(x);
      for (const [n, d] of uses(f)) if (!ok.has(d)) bad.push(`${f} (${areas.join(', ')}): ${n} is in ${d}`);
    }
    expect(bad).toEqual([]);
  });
  it("a part's CSS: a class it styles and another area uses is styled the same by what that area loads", () => {
    // the CSS in a script: template strings with rules; the class names a file uses: its words outside them
    const rules = (c: string) => [...c.matchAll(/`([^`]*)`/g)].map((m) => m[1]!.replace(/\/\*[\s\S]*?\*\//g, ''))
      .filter((b) => /\.[a-z][\w-]*[^{}]*\{[^}]*:[^}]*\}/.test(b) && !b.includes('${'))
      .flatMap((b) => [...b.matchAll(/([^{}@]+)\{([^{}]*)\}/g)].flatMap((m) => m[1]!.split(',').map((sel) => ({ sel: sel.trim(), props: [...m[2]!.matchAll(/([\w-]+)\s*:/g)].map((p) => p[1]!) }))));
    const words = (c: string) => new Set(c.replace(/`[^`]*\{[^`]*`/g, '').match(/[A-Za-z][\w-]*/g));
    const css: Record<string, ReturnType<typeof rules>> = {}, used: Record<string, Set<string>> = {};
    for (const [f, c] of Object.entries(code)) { css[f] = rules(c); used[f] = words(c); }
    css['app.css'] = rules('`' + readFileSync(join(UI, 'app.css'), 'utf8') + '`');
    const cls = (sel: string) => sel.match(/\.[a-zA-Z][\w-]*/g)?.map((x) => x.slice(1)) ?? [];
    const bad: string[] = [];
    for (const f of PART_FILES) {
      for (const [a, fs] of Object.entries(PARTS)) {
        if (fs.includes(f)) continue;
        const files = [...SHELL, ...fs];
        for (const r of css[f]!) {
          const names = cls(r.sel), last = names.at(-1);
          // only rules of the part's own classes (with a dash), every class of the rule used by that area's files
          if (!last || !last.includes('-') || !names.every((n) => files.some((g) => used[g]!.has(n)))) continue;
          const have = new Set(['app.css', ...files].flatMap((g) => css[g]!.filter((x) => cls(x.sel).at(-1) === last).flatMap((x) => x.props)));
          const miss = r.props.filter((p) => !have.has(p));
          if (miss.length) bad.push(`${f} styles ${r.sel} (${miss.join(', ')}): used where ${f} is not loaded`);
        }
      }
    }
    expect([...new Set(bad)]).toEqual([]);
  });
});

describe('hashed names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-parts-'));
  writeFileSync(join(dir, 'index.html'), '<link rel="stylesheet" href="a.css">\n<script src="b.js"></script>\n<script type="application/json" id="dop-assets">{}</script>\n<link rel="icon" href="favicon.ico">');
  writeFileSync(join(dir, 'a.css'), 'body{}');
  writeFileSync(join(dir, 'b.js'), "'use strict';");
  writeFileSync(join(dir, 'c.js'), "'use strict'; // a part");
  writeFileSync(join(dir, 'favicon.ico'), 'x');
  const ha = uiHash(join(dir, 'a.css')), hb = uiHash(join(dir, 'b.js')), hc = uiHash(join(dir, 'c.js'));

  it('rewrites the page: its scripts, its style sheet and the list of all, nothing else', () => {
    const page = uiFile('/index.html', dir)!;
    expect(page.immutable).toBeUndefined();
    const html = page.body.toString('utf8');
    expect(html).toContain(`<link rel="stylesheet" href="a.${ha}.css">`);
    expect(html).toContain(`<script src="b.${hb}.js"></script>`);
    expect(html).toContain('<link rel="icon" href="favicon.ico">');
    const assets = JSON.parse(/id="dop-assets">(.*?)<\/script>/.exec(html)![1]!);
    expect(assets).toEqual({ 'a.css': `a.${ha}.css`, 'b.js': `b.${hb}.js`, 'c.js': `c.${hc}.js` });
    expect(uiAssets(dir)).toEqual(assets);
  });
  it('serves a hashed name as immutable, the plain name as before, a stale hash not at all', () => {
    const f = uiFile(`/c.${hc}.js`, dir)!;
    expect(f.immutable).toBe(true);
    expect(f.type).toBe('text/javascript');
    expect(f.body.toString()).toBe("'use strict'; // a part");
    expect(uiFile('/c.js', dir)!.immutable).toBeUndefined();
    expect(uiFile('/c.0123456789.js', dir)).toBeUndefined();
    expect(uiFile(`/../c.${hc}.js`, dir)).toBeUndefined();
    expect(uiFile(`/x.${hc}.js`, dir)).toBeUndefined();
    // a changed file: a new hash, the old one is gone
    writeFileSync(join(dir, 'c.js'), "'use strict'; // a part, changed");
    const hc2 = uiHash(join(dir, 'c.js'));
    expect(hc2).not.toBe(hc);
    expect(uiFile(`/c.${hc}.js`, dir)).toBeUndefined();
    expect(uiFile(`/c.${hc2}.js`, dir)!.body.toString()).toContain('changed');
  });
  it('the build id follows every file of the page', () => {
    const b1 = buildId(dir);
    writeFileSync(join(dir, 'b.js'), "'use strict'; // changed");
    expect(buildId(dir)).not.toBe(b1);
  });
  it('the real page: every part and head script has a hashed name the server answers', () => {
    const html = uiFile('/index.html')!.body.toString('utf8');
    const assets = JSON.parse(/id="dop-assets">(.*?)<\/script>/.exec(html)![1]!) as Record<string, string>;
    for (const f of [MAIN, ...HEAD, ...PART_FILES]) {
      expect(html.includes(`<script src="${f}">`), f).toBe(false);
      expect(uiFile(`/${assets[f]}`)?.immutable, f).toBe(true);
    }
  });
});
