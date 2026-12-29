/**
 * The full dop as a release package (install.sh --full, full-install.ts): found from a file of it through the links
 * install.sh makes, `dop update` takes the new full package (checked against SHA256SUMS, unpacked beside the old one,
 * run once, `current` turned to it), a checksum that does not match changes nothing, and `dop local update` takes the
 * full package first, then runs `local update` with it, and turns `current` back if that fails.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fullInstallOf, fullName, pointCurrent, type FullInstall } from '../src/full-install.js';
import { sha256, type Feed } from '../src/release-feed.js';
import { VERSION } from '../src/tui/remote.js';
import { localUpdate, selfUpdate, type UpdateCtx } from '../src/update.js';

const T = '9.9.9';
const FILE = `dop-full-${T}-linux-x64.tar.gz`;

/** A full package folder of version v: FULL.json and a launcher that says its version. */
function pkgDir(at: string, v: string): string {
  mkdirSync(join(at, 'bin'), { recursive: true });
  writeFileSync(join(at, 'FULL.json'), JSON.stringify({ version: v, os: 'linux', arch: 'x64' }));
  writeFileSync(join(at, 'bin', 'dop'), `#!/bin/sh\necho "dop ${v} (commit test)"\n`, { mode: 0o755 });
  return at;
}

/** The release tarball of T: one top folder, as hack/build-dop-full.sh packs it. */
function tarball(): Uint8Array {
  const d = mkdtempSync(join(tmpdir(), 'dop-full-pkg-'));
  pkgDir(join(d, `dop-full-${T}-linux-x64`), T);
  const out = join(d, FILE);
  expect(spawnSync('tar', ['-czf', out, '-C', d, `dop-full-${T}-linux-x64`]).status).toBe(0);
  return new Uint8Array(readFileSync(out));
}

function feedOf(o: { tamper?: boolean } = {}) {
  const tgz = tarball();
  const files: Record<string, Uint8Array> = {};
  const put = (p: string, s: string) => { files[p] = new TextEncoder().encode(s); };
  put('latest/VERSION', `${T}\n`);
  files[`v${T}/${FILE}`] = o.tamper ? new TextEncoder().encode('EVIL') : tgz;
  put(`v${T}/SHA256SUMS`, `${sha256(tgz)}  ${FILE}\n`);
  put(`v${T}/CHANGELOG.md`, `# Changelog\n\n## [${T}] - 2027-01-10\n\n- **Faster pages.** Yes.\n\n## [${VERSION}] - 2026-12-29\n\n- **Old.** No.\n`);
  const reads: string[] = [];
  const feed: Feed = { base: 'https://releases.example.com/dop', get: async (p) => { reads.push(p); return files[p] ?? null; } };
  return { feed, reads };
}

/** An install as install.sh --full leaves it: <base>/<VERSION>, <base>/current, bin/dop -> current/bin/dop. */
function world(o: { tamper?: boolean; setUp?: boolean; childRc?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dop-full-'));
  const base = join(home, '.local', 'share', 'dop');
  pkgDir(join(base, VERSION), VERSION);
  pointCurrent(base, VERSION);
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  symlinkSync(join(base, 'current', 'bin', 'dop'), join(home, '.local', 'bin', 'dop'));
  const fi = fullInstallOf(join(home, '.local', 'bin', 'dop'))!;
  const kit = join(home, 'kit');
  if (o.setUp) { mkdirSync(kit, { recursive: true }); writeFileSync(join(kit, 'compose.yaml'), `# written by \`dop local up\` (dop ${VERSION}) on 2026-12-29\n`); }
  const out: string[] = [], err: string[] = [], ran: string[][] = [];
  const f = feedOf(o);
  const c: UpdateCtx = {
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    env: { DOP_LOCAL_DIR: kit }, home, cwd: home, uid: 1000, gid: 1000, platform: 'linux', os: 'linux', arch: 'x64',
    feed: f.feed, self: null, fullInstall: fi, tty: true, ask: async () => true,
    capture: (argv) => {
      if (argv[0] === 'cosign') return { code: 127, out: '', err: '' };
      const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' });
      return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
    },
    runBinary: (bin, args) => { ran.push([bin, ...args]); return o.childRc ?? 0; },
  };
  return { home, base, fi, c, out, err, ran, reads: f.reads };
}

const text = (a: string[]) => a.join('\n');

describe('the full dop package', () => {
  it('is named per platform, and found from the link install.sh makes', () => {
    expect(fullName('1.8.0', 'darwin', 'arm64')).toBe('dop-full-1.8.0-darwin-arm64.tar.gz');
    expect(fullName('1.8.0', 'linux', 'x64')).toBe('dop-full-1.8.0-linux-x64.tar.gz');
    expect(fullName('1.8.0', 'win32', 'x64')).toBeUndefined();
    const w = world();
    expect(w.fi).toMatchObject({ base: w.base, current: join(w.base, 'current'), mark: { version: VERSION } } satisfies Partial<FullInstall>);
    expect(fullInstallOf(join(tmpdir(), 'nothing-here', 'x'))).toBeUndefined();
  });

  it('dop update takes the new full package: checked, beside the old one, current turned to it', async () => {
    const w = world();
    expect(await selfUpdate(['--yes'], w.c)).toBe(0);
    expect(readlinkSync(join(w.base, 'current'))).toBe(T);
    expect(existsSync(join(w.base, T, 'bin', 'dop'))).toBe(true);
    expect(existsSync(join(w.base, VERSION, 'bin', 'dop'))).toBe(true);
    expect(w.reads).toContain(`v${T}/SHA256SUMS`);
    expect(text(w.out)).toContain(`the full dop ${T} in ${join(w.base, T)} (checked against the release's SHA256SUMS)`);
    // the link install.sh made now runs the new version
    expect(spawnSync(join(w.home, '.local', 'bin', 'dop'), ['version'], { encoding: 'utf8' }).stdout).toContain(`dop ${T}`);
  });

  it('a checksum that does not match changes nothing', async () => {
    const w = world({ tamper: true });
    expect(await selfUpdate(['--yes'], w.c)).toBe(1);
    expect(text(w.err)).toMatch(/checksum mismatch for dop-full-9\.9\.9-linux-x64\.tar\.gz/);
    expect(readlinkSync(join(w.base, 'current'))).toBe(VERSION);
    expect(existsSync(join(w.base, T))).toBe(false);
  });

  it('dop local update: the full package first, then local update run with it', async () => {
    const w = world({ setUp: true });
    expect(await localUpdate(['--yes'], w.c)).toBe(0);
    expect(w.ran).toEqual([[join(w.base, T, 'bin', 'dop'), 'local', 'update', '--yes', '--version', T]]);
    expect(readlinkSync(join(w.base, 'current'))).toBe(T);
  });

  it('dop local update: current turns back when the new version does not update dop', async () => {
    const w = world({ setUp: true, childRc: 1 });
    expect(await localUpdate(['--yes'], w.c)).toBe(1);
    expect(readlinkSync(join(w.base, 'current'))).toBe(VERSION);
    expect(text(w.err)).toContain(`the full dop is back on ${VERSION}`);
  });

  it('dop local update --check says what would change, changes nothing', async () => {
    const w = world({ setUp: true });
    expect(await localUpdate(['--check'], w.c)).toBe(0);
    expect(text(w.out)).toContain('Faster pages');
    expect(text(w.out)).toContain(`the full dop ${T} first, then dop on this machine`);
    expect(readlinkSync(join(w.base, 'current'))).toBe(VERSION);
    expect(w.ran).toEqual([]);
  });

  it('not set up yet: only the full package', async () => {
    const w = world();
    expect(await localUpdate(['--yes'], w.c)).toBe(0);
    expect(w.ran).toEqual([]);
    expect(readlinkSync(join(w.base, 'current'))).toBe(T);
    expect(text(w.out)).toContain('dop local up');
  });
});
