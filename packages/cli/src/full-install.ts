/**
 * The full dop as a release package (docs/laptop.md §Native): `dop-full-<version>-<os>-<arch>.tar.gz`, built by
 * hack/build-dop-full.sh and installed by `install.sh --full`. It is the built packages with their production
 * node_modules and a launcher (bin/dop) that runs them with the system's Node, so `dop local up --native` works with
 * no checkout and no build.
 *
 * On disk (DOP_FULL_DIR, default ~/.local/share/dop): one folder per version (<dir>/1.8.0) with FULL.json in it, and
 * <dir>/current, a link to the version in use; ~/.local/bin/dop links to <dir>/current/bin/dop. An update unpacks the
 * new version beside the old one, checks it runs, and turns `current` to it (one rename); the old version stays, so
 * the way back is turning the link back. Only the version in use and the one before it are kept.
 *
 * Node's own modules only (and the system's tar): the client binary carries this file.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** FULL.json at the top of a full package. */
export interface FullMark { version: string; os: string; arch: string }

/** A full package this dop runs from: its folder, the folder of all versions and the `current` link. */
export interface FullInstall { root: string; base: string; current: string; mark: FullMark }

export const FULL_MARK = 'FULL.json';
/** What a person runs to get the full dop (the single binary names it where it cannot go on). */
export const FULL_INSTALL_CMD = 'curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh -s -- --full';

/** The release file of the full dop for this machine; undefined: no full package for it. */
export function fullName(version: string, os: string = process.platform, arch: string = process.arch): string | undefined {
  const o = os === 'darwin' ? 'darwin' : os === 'linux' ? 'linux' : undefined;
  const a = arch === 'arm64' || arch === 'aarch64' ? 'arm64' : arch === 'x64' || arch === 'x86_64' || arch === 'amd64' ? 'x64' : undefined;
  return o && a ? `dop-full-${version}-${o}-${a}.tar.gz` : undefined;
}

export function readMark(root: string): FullMark | undefined {
  try {
    const m = JSON.parse(readFileSync(join(root, FULL_MARK), 'utf8')) as Partial<FullMark>;
    return typeof m.version === 'string' && typeof m.os === 'string' && typeof m.arch === 'string' ? { version: m.version, os: m.os, arch: m.arch } : undefined;
  } catch { return undefined; }
}

/** The full package that `from` (a file of it) belongs to, or undefined (a checkout, an image, the single binary). */
export function fullInstallOf(from: string): FullInstall | undefined {
  let d: string;
  try { d = dirname(realpathSync(from)); } catch { return undefined; }
  for (let i = 0; i < 6; d = dirname(d), i++) {
    const mark = readMark(d);
    if (mark) { const base = dirname(d); return { root: d, base, current: join(base, 'current'), mark }; }
    if (dirname(d) === d) break;
  }
  return undefined;
}

/** The full package this program runs from (none for the single binary: its files are in /$bunfs). */
export function thisFullInstall(): FullInstall | undefined {
  try { return fullInstallOf(fileURLToPath(import.meta.url)); } catch { return undefined; }
}

/** The version `current` points at, if any. */
export function currentVersion(fi: Pick<FullInstall, 'current'>): string | undefined {
  try { return basename(readlinkSync(fi.current)); } catch { return undefined; }
}

/** `current` to <base>/<version>, in one rename (a reader never sees no link). */
export function pointCurrent(base: string, version: string): void {
  const tmp = join(base, `.current-${process.pid}-${Date.now()}`);
  rmSync(tmp, { force: true });
  symlinkSync(version, tmp);
  renameSync(tmp, join(base, 'current'));
}

export type Run = (argv: string[]) => { code: number; out: string; err: string };
const runDefault: Run = (argv) => { const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: 120_000 }); return { code: r.status ?? (r.error ? 127 : 1), out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? r.error.message : '') }; };

/**
 * The (already checked) tarball unpacked as <base>/<version> and run once (`bin/dop version`); throws, leaving
 * nothing behind, when it does not unpack, is not that version or does not run here. Returns the launcher.
 */
export function unpackFull(o: { base: string; version: string; tarball: Uint8Array; run?: Run }): string {
  const run = o.run ?? runDefault;
  mkdirSync(o.base, { recursive: true, mode: 0o755 });
  const stage = join(o.base, `.${o.version}.new-${process.pid}`);
  const tgz = join(o.base, `.${o.version}-${process.pid}.tar.gz`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    writeFileSync(tgz, o.tarball, { mode: 0o600 });
    const t = run(['tar', '-xzf', tgz, '-C', stage, '--strip-components=1']);
    if (t.code !== 0) throw new Error(`the full dop ${o.version} could not be unpacked (tar: ${(t.err || t.out).trim().slice(0, 160) || `exit ${t.code}`})`);
    const mark = readMark(stage);
    if (!mark || mark.version !== o.version) throw new Error(`the package is not the full dop ${o.version} (its ${FULL_MARK} says ${mark?.version ?? 'nothing'})`);
    const v = run([join(stage, 'bin', 'dop'), 'version']);
    if (v.code !== 0 || !v.out.includes(`dop ${o.version}`)) throw new Error(`the full dop ${o.version} does not run here (dop version: ${(v.out || v.err).trim().slice(0, 160) || `exit ${v.code}`})`);
    const dest = join(o.base, o.version);
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    renameSync(stage, dest);
    return join(dest, 'bin', 'dop');
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  } finally { rmSync(tgz, { force: true }); }
}

/** Every version folder but these (the one in use and the one before it). */
export function pruneFull(base: string, keep: string[]): void {
  let names: string[] = [];
  try { names = readdirSync(base); } catch { return; }
  for (const n of names) if (/^\d+\.\d+\.\d+/.test(n) && !keep.includes(n) && readMark(join(base, n))) rmSync(join(base, n), { recursive: true, force: true });
}
