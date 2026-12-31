/**
 * The dashboard's types, without a browser: TypeScript's checker over every file of the page.
 * - ui-src/<name>.ts (built by `tsc -b` into ui/<name>.js, ui-src/tsconfig.json): strict, no error at all. It sees
 *   the page's JavaScript (allowJs), so a converted file is checked against the helpers it calls.
 * - the JavaScript still to convert (ui/*.js, allowJs + checkJs, not strict): checked beside it, its errors counted
 *   per file and printed, not held against a list (every UI change would move it); the TypeScript has none here too.
 * API answers are typed with core's own types (`import('@devops-operator/core').X`, ui-src/api.d.ts), never copied;
 * node's types stay out (the page runs in a browser).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const CLI = join(import.meta.dirname, '..');
const SRC = join(CLI, 'ui-src');
const UI = join(CLI, 'ui');
const TS = readdirSync(SRC).filter((f) => f.endsWith('.ts')).sort();
// what the build writes from ui-src: not the page's own JavaScript
const BUILT = new Set(TS.filter((f) => !f.endsWith('.d.ts')).map((f) => f.replace(/\.ts$/, '.js')));
const JS = readdirSync(UI).filter((f) => f.endsWith('.js') && !BUILT.has(f)).sort();

/** A module of node: not in a browser. */
const NODE = /^node:|^(assert|buffer|child_process|crypto|dns|events|fs|http|https|net|os|path|perf_hooks|process|readline|stream|string_decoder|timers|tls|url|util|vm|worker_threads|zlib)(\/|$)/;

/** The errors of every file of the page: file name → messages. */
function check(strict: boolean, checkJs: boolean): Record<string, string[]> {
  const opts: ts.CompilerOptions = {
    allowJs: true, checkJs, noEmit: true, strict, target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: [], skipLibCheck: true,
  };
  // the page runs in a browser: core's types come in (import('@devops-operator/core'), its built .d.ts), node's never
  // (setTimeout would answer a NodeJS.Timeout); a node type inside core's types reads as unknown here
  const host = ts.createCompilerHost(opts);
  host.resolveModuleNameLiterals = (lits, from, redirect, o) => lits.map((l) => (NODE.test(l.text) ? { resolvedModule: undefined } : ts.resolveModuleName(l.text, from, o, host, undefined, redirect)));
  host.resolveTypeReferenceDirectiveReferences = (refs, from, redirect, o) => refs.map((r) => {
    const n = (typeof r === 'string' ? r : r.fileName).toLowerCase();
    return n === 'node' ? { resolvedTypeReferenceDirective: undefined } : ts.resolveTypeReferenceDirective(n, from, o, host, redirect);
  });
  const prog = ts.createProgram([...TS.map((f) => join(SRC, f)), ...JS.map((f) => join(UI, f))], opts, host);
  if (prog.getSourceFiles().some((f) => f.fileName.includes('/@types/node/'))) throw new Error("node's types got into the page's type check");
  const out: Record<string, string[]> = {};
  for (const d of ts.getPreEmitDiagnostics(prog)) {
    const f = d.file ? basename(d.file.fileName) : '(options)';
    if (d.file && !d.file.fileName.startsWith(SRC) && !d.file.fileName.startsWith(UI)) continue; // a library's own
    const at = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
    (out[f] ??= []).push(`${f}${at ? `:${at.line + 1}:${at.character + 1}` : ''} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
  }
  return out;
}

describe('the dashboard in TypeScript', () => {
  it('every ui-src file is built into ui/ and kept out of git; no page script is also a ui-src file', () => {
    const ignored = readFileSync(join(CLI, '../../.gitignore'), 'utf8').split('\n');
    for (const f of BUILT) expect(ignored, `${f}: .gitignore lists packages/cli/ui/${f}`).toContain(`packages/cli/ui/${f}`);
    // tsc -b trusts its build info, not the files: one git removed (a branch switch) is not written again by itself
    for (const f of BUILT) expect(existsSync(join(UI, f)), `ui/${f} is not built: npx tsc -b --force packages/cli/ui-src`).toBe(true);
    const cfg = readFileSync(join(SRC, 'tsconfig.json'), 'utf8');
    expect(cfg).toContain('"outDir": "../ui"');
    expect(readFileSync(join(CLI, '../../tsconfig.json'), 'utf8')).toContain('{ "path": "packages/cli/ui-src" }');
    // the full tarball builds from a copy: it copies ui-src beside ui (the image copies all of packages/)
    expect(readFileSync(join(CLI, '../../hack/build-dop-full.sh'), 'utf8')).toContain('cp -r packages/cli/ui packages/cli/ui-src /tmp/w/packages/cli/');
  });
  it("the API's types the page reads are core's own (one place: api.d.ts)", () => {
    for (const f of TS.filter((x) => x !== 'api.d.ts')) expect(readFileSync(join(SRC, f), 'utf8'), f).not.toMatch(/\bimport\(/);
    for (const m of readFileSync(join(SRC, 'api.d.ts'), 'utf8').matchAll(/import\('([^']+)'\)/g)) expect(m[1]).toMatch(/^@devops-operator\/(core|resources)$/);
  });
  it('ui-src (strict) has no type error', () => {
    const errs = check(true, false);
    const ours = Object.entries(errs).filter(([f]) => TS.includes(f)).flatMap(([, m]) => m);
    expect(ours).toEqual([]);
  }, 180_000);
  it('the page JavaScript type-checks beside it (allowJs + checkJs): the TypeScript stays clean, the JavaScript is counted', () => {
    const errs = check(false, true);
    expect(TS.flatMap((f) => errs[f] ?? [])).toEqual([]);
    const counts = JS.map((f) => [f, errs[f]?.length ?? 0] as const).filter(([, n]) => n);
    console.log(`page JavaScript, type errors still to fix when each file moves to ui-src: ${counts.reduce((a, [, n]) => a + n, 0)} (${counts.map(([f, n]) => `${f} ${n}`).join(', ')})`);
  }, 180_000);
});
