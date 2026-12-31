/**
 * Changelog fragments (changelog.d/README.md): a pull request adds changelog.d/<name>.md instead of editing
 * CHANGELOG.md; hack/changelog-fold.mjs folds them into Unreleased at release time. Every fragment of the checkout
 * must be well formed, and the fold keeps what CHANGELOG.md already has.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// a plain .mjs script of hack/ (no types; vitest runs the tests without a type check)
import { cut, fold, fragmentFiles, parseFragment } from '../../../hack/changelog-fold.mjs';

const ROOT = join(import.meta.dirname, '../../..');
const SCRIPT = join(ROOT, 'hack/changelog-fold.mjs');
type Parsed = { sections?: Map<string, string[]>; error?: string };
const frag = (t: string) => parseFragment(t) as Parsed;

const BASE = `# Changelog

Intro.

## [Unreleased]

- **Old item.** Kept as it is,
  over two lines.

## [1.0.0] - 2026-01-01

- **Released.** Untouched.
`;

describe('changelog fragments', () => {
  it('every fragment of this checkout is well formed, and CHANGELOG.md has one Unreleased part', () => {
    for (const f of fragmentFiles(ROOT) as string[]) {
      expect(f).toMatch(/^[a-z0-9][a-z0-9.-]*\.md$/);
      expect(frag(readFileSync(join(ROOT, 'changelog.d', f), 'utf8')).error, f).toBeUndefined();
    }
    const md = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    expect(md.split('\n').filter((l) => l === '## [Unreleased]')).toHaveLength(1);
    expect(existsSync(join(ROOT, 'changelog.d/README.md'))).toBe(true);
  });

  it('folding no fragment leaves CHANGELOG.md byte for byte as it is', () => {
    expect(fold(BASE, [])).toBe(BASE);
    const md = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    expect(fold(md, [])).toBe(md);
  });

  it('plain items join the top list, headed items their heading, in the Keep a Changelog order', () => {
    const a = frag('### Fixed\n\n- **A fix.** One line.\n\n### Added\n\n- **New thing.** Text\n  that goes on.\n');
    const b = frag('- **Plain one.** No heading.\n\n### Fixed\n- **Second fix.** Two.\n');
    const out = fold(BASE, [a, b]) as string;
    expect(out).toBe(`# Changelog

Intro.

## [Unreleased]

- **Old item.** Kept as it is,
  over two lines.
- **Plain one.** No heading.

### Added

- **New thing.** Text
  that goes on.

### Fixed

- **A fix.** One line.
- **Second fix.** Two.

## [1.0.0] - 2026-01-01

- **Released.** Untouched.
`);
    // folding again into the result adds under the headings already there
    const again = fold(out, [frag('### Fixed\n- **Third fix.** Three.\n### Odd\n- **Other.** Last.\n')]) as string;
    expect(again).toContain('- **Second fix.** Two.\n- **Third fix.** Three.\n\n### Odd\n\n- **Other.** Last.\n\n## [1.0.0]');
  });

  it('refuses a fragment with other headings, loose text or no item', () => {
    expect(frag('## [1.2.3]\n- x\n').error).toMatch(/only "### <Section>"/);
    expect(frag('Some words.\n').error).toMatch(/outside a "- " item/);
    expect(frag('### Fixed\n\n').error).toMatch(/no "- " item/);
  });

  it('cuts a version under an empty Unreleased, the summary first', () => {
    const out = cut(BASE, '1.1.0', '2026-02-02', 'Summary line.\n') as string;
    expect(out).toContain('## [Unreleased]\n\n## [1.1.0] - 2026-02-02\n\nSummary line.\n\n- **Old item.**');
    expect(() => cut(BASE, '1.0.0', '2026-02-02')).toThrow(/already has/);
    expect(() => cut(BASE, 'v1', '2026-02-02')).toThrow(/not a version/);
  });

  it('the script folds, deletes the fragments and cuts the release; --check and --dry-run change nothing', () => {
    const d = mkdtempSync(join(tmpdir(), 'dop-changelog-'));
    mkdirSync(join(d, 'changelog.d'));
    writeFileSync(join(d, 'CHANGELOG.md'), BASE);
    writeFileSync(join(d, 'changelog.d/README.md'), '# not a fragment\n');
    writeFileSync(join(d, 'changelog.d/b-second.md'), '- **Second.** B.\n');
    writeFileSync(join(d, 'changelog.d/a-first.md'), '- **First.** A.\n');
    const run = (...a: string[]) => spawnSync(process.execPath, [SCRIPT, ...a, d], { encoding: 'utf8' });
    expect(run('--check')).toMatchObject({ status: 0, stdout: expect.stringContaining('2 changelog fragment(s)') });
    const dry = run('--dry-run');
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('- **First.** A.\n- **Second.** B.\n');
    expect(readFileSync(join(d, 'CHANGELOG.md'), 'utf8')).toBe(BASE);
    const r = run('--release', '1.1.0', '--date', '2026-02-02');
    expect(r.status, r.stderr).toBe(0);
    const md = readFileSync(join(d, 'CHANGELOG.md'), 'utf8');
    expect(md).toContain('## [Unreleased]\n\n## [1.1.0] - 2026-02-02\n\n- **Old item.** Kept as it is,\n  over two lines.\n- **First.** A.\n- **Second.** B.\n\n## [1.0.0]');
    expect(existsSync(join(d, 'changelog.d/a-first.md'))).toBe(false);
    expect(existsSync(join(d, 'changelog.d/README.md'))).toBe(true);
    writeFileSync(join(d, 'changelog.d/bad.md'), 'loose text\n');
    expect(run('--check')).toMatchObject({ status: 1, stderr: expect.stringContaining('changelog.d/bad.md') });
  });
});
