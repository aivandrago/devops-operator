/**
 * `dop update` (this binary) and `dop local update` (dop on this machine) to a new release, in one step (docs/upgrade.md).
 *
 * `dop local update`:
 *   1. the newest version of the channel (latest/VERSION, or edge/VERSION; --version picks one), what changes from the
 *      running one (the release's CHANGELOG.md, "needs a step from you" first), and a question (--yes: none);
 *   2. the release's SHA256SUMS (its signature checked with cosign when cosign is here and the release has one), the
 *      new binary and images.digests checked against it, the new binary run once (`version`);
 *   3. the new images pulled by those digests, and their signatures checked with cosign when it is here;
 *   4. dop stopped and a backup of its data taken (`dop admin backup` in a core container: core is stopped, so the copy
 *      is consistent whatever the store); the compose files and settings kept beside it;
 *   5. the new binary in place (the old one kept as <path>.previous), the compose files written by the new version
 *      with the images pinned by digest, dop started, and its health checked: it answers, runs the new build, and
 *      `dop admin doctor` passes if it passed before;
 *   6. if any of 5 fails: back by itself, to the old binary, compose files and images, and the backup restored with the
 *      old version: the new version migrated the data at its first start, and an older dop refuses newer data.
 *
 * Nothing is changed before step 4; a refused checksum or signature stops there.
 *
 * The full dop of a release package (install.sh --full, full-install.ts) takes the new full package first (checked
 * like the binary, unpacked beside the old one, `current` turned to it), then runs `dop local update` with it; if
 * that fails, `current` turns back. `dop update` there only takes the new full package.
 * Node's own modules only: the client binary carries this file.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { captureRun, type Capture, type Env } from './container-engine.js';
import { engineFor, IMAGE_NAMES, isCheckout, loadSettings, localDir, localUp, nctx, releaseFiles, runInherit, type LocalCtx, type LocalSettings } from './local-kit.js';
import { nativePaths, parseEnvFile, pruneApps, selfIn, snapshot, startNative, stopNative, type NativeSettings } from './native-kit.js';
import { currentVersion, FULL_INSTALL_CMD, fullName, pointCurrent, pruneFull, thisFullInstall, unpackFull, type FullInstall } from './full-install.js';
import { checked, compareVersions, httpFeed, isVersion, latestVersion, notesBetween, notesLines, parseDigests, parseSums, releaseBase, type Channel, type Feed } from './release-feed.js';
import { VERSION } from './tui/remote.js';

/** Who signs the released images and SHA256SUMS: the release workflow of the repository (keyless, GitHub's OIDC). */
export const SIGNER = {
  identity: '^https://github.com/aivandrago/devops-operator/.github/workflows/release.yml@refs/tags/v',
  issuer: 'https://token.actions.githubusercontent.com',
};

export interface UpdateCtx extends LocalCtx {
  feed?: Feed;
  /** Asks yes or no on the terminal. */
  ask?: (question: string) => Promise<boolean>;
  /** Is there a terminal to ask on (default: stdin and stdout are one). */
  tty?: boolean;
  /** This binary's path; null: not the single binary (the npm package, an image), which does not replace itself. */
  self?: string | null;
  os?: string;
  arch?: string;
  /** Runs a command with its standard output into a file (the backup). */
  toFile?: (argv: string[], env: Env, file: string) => number;
  /** Runs a command with a file as its standard input (the restore). */
  fromFile?: (argv: string[], env: Env, file: string) => number;
  /** Runs the new binary with the terminal attached (its own `local up`). */
  runBinary?: (bin: string, args: string[]) => number;
  /** The full package this dop runs from (install.sh --full); null: none (tests). Default: found from this file. */
  fullInstall?: FullInstall | null;
}

export const UPDATE_HELP = `usage:
  dop update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge]
      this binary to the newest release: checked against the release's SHA256SUMS, as install.sh does
      (and its signature with cosign, when cosign is here); the old one is kept as <path>.previous;
      the full dop (install.sh --full) takes the new full package, the old one stays beside it
  dop local update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge] [--engine docker|podman]
      dop on this machine too: a backup, the new binary and images (pulled by digest), a restart and a
      health check; back to the old binary, images and data by itself if it fails (docs/upgrade.md)
      --check      only say what would change (the versions and the release notes)
      --yes        no question (scripts)
      --version    a version of your choice instead of the newest; never an older one than dop runs
      --channel    stable (the default) or edge (the newest build, before a release)
DOP_BASE=<url> takes the release files from elsewhere (as for install.sh).`;

interface Flags { check: boolean; yes: boolean; version?: string; channel: Channel; engine?: string; release: boolean; help: boolean }

function flags(args: string[], local: boolean): Flags | string {
  const f: Flags = { check: false, yes: false, channel: 'stable', release: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    try {
      if (a === '--check') f.check = true;
      else if (a === '--yes' || a === '-y') f.yes = true;
      else if (a === '--version') { const v = val().replace(/^v/, ''); if (!isVersion(v)) return `--version: a version such as 1.7.0 (got ${v})`; f.version = v; }
      else if (a === '--channel') { const v = val(); if (v !== 'stable' && v !== 'edge') return '--channel: stable or edge'; f.channel = v; }
      else if (local && a === '--engine') f.engine = val();
      else if (local && a === '--release') f.release = true;
      else if (a === '-h' || a === '--help') f.help = true;
      else return `unknown argument ${a}`;
    } catch (e) { return (e as Error).message; }
  }
  return f;
}

/** This program's path when it is the single binary (bun build --compile), else null. */
export function selfBinary(): string | null {
  if ((globalThis as { Bun?: unknown }).Bun && process.argv[1]?.startsWith('/$bunfs/')) return process.execPath;
  return null;
}

/** The binary of the release for this machine, as install.sh names it. */
export function binaryName(os: string = process.platform, arch: string = process.arch): string | undefined {
  const o = os === 'darwin' ? 'darwin' : os === 'linux' ? 'linux' : undefined;
  const a = arch === 'arm64' || arch === 'aarch64' ? 'arm64' : arch === 'x64' || arch === 'x86_64' || arch === 'amd64' ? 'x64' : undefined;
  return o && a ? `dop-${o}-${a}` : undefined;
}

/** The version dop on this machine runs: the one that wrote its compose file (`dop local up`). */
export function stackVersion(dir: string): string | undefined {
  try { return /\(dop ([0-9][^)\s]*)\)/.exec(readFileSync(join(dir, 'compose.yaml'), 'utf8').split('\n')[0] ?? '')?.[1]; } catch { return undefined; }
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const defaultToFile = (argv: string[], env: Env, file: string) => {
  const fd = openSync(file, 'w', 0o600);
  try { return spawnSync(argv[0]!, argv.slice(1), { stdio: ['ignore', fd, 'inherit'], env: { ...process.env, ...env } }).status ?? 1; } finally { closeSync(fd); }
};
const defaultFromFile = (argv: string[], env: Env, file: string) => {
  const fd = openSync(file, 'r');
  try { return spawnSync(argv[0]!, argv.slice(1), { stdio: [fd, 'inherit', 'inherit'], env: { ...process.env, ...env } }).status ?? 1; } finally { closeSync(fd); }
};
const defaultRunBinary = (bin: string, args: string[]) => spawnSync(bin, args, { stdio: 'inherit' }).status ?? 1;
async function defaultAsk(q: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await new Promise<boolean>((res) => rl.question(`${q} [y/N] `, (a) => res(/^y(es)?$/i.test(a.trim())))); } finally { rl.close(); }
}

interface Prepared { bin?: Uint8Array; images?: Map<string, string>; how: string; cosign: boolean; note?: string }

/** cosign's arguments for who signed: a key of your own (DOP_COSIGN_KEY, a mirror signed again) or the release workflow. */
function signerArgs(env: Env): string[] {
  const key = env.DOP_COSIGN_KEY?.trim();
  return key ? ['--key', key, '--insecure-ignore-tlog=true'] : ['--certificate-identity-regexp', SIGNER.identity, '--certificate-oidc-issuer', SIGNER.issuer];
}

/** The release's files this update needs, each checked; throws (nothing changed) when one is missing or does not match. */
async function prepare(c: UpdateCtx, feed: Feed, v: string, want: { bin?: string; images: boolean }): Promise<Prepared> {
  const env = c.env ?? process.env, capture: Capture = c.capture ?? captureRun;
  const sumsB = await feed.get(`v${v}/SHA256SUMS`);
  if (!sumsB) throw new Error(`the release ${v} is not on the release server (${feed.base}/v${v}/SHA256SUMS)`);
  const sums = parseSums(text(sumsB));
  const cosign = capture(['cosign', 'version']).code === 0;
  let how = 'checked against the release\'s SHA256SUMS';
  if (cosign) {
    const bundle = await feed.get(`v${v}/SHA256SUMS.sigstore.json`);
    if (bundle) {
      const d = mkdtempSync(join(tmpdir(), 'dop-update-'));
      try {
        writeFileSync(join(d, 'SHA256SUMS'), sumsB);
        writeFileSync(join(d, 'SHA256SUMS.sigstore.json'), bundle);
        const r = capture(['cosign', 'verify-blob', '--bundle', join(d, 'SHA256SUMS.sigstore.json'), ...signerArgs(env), join(d, 'SHA256SUMS')]);
        if (r.code !== 0) throw new Error(`the signature of the release's SHA256SUMS does not match (cosign verify-blob): refused, nothing changed${r.err.trim() ? `\n${r.err.trim().split('\n').slice(-2).join('\n')}` : ''}`);
      } finally { rmSync(d, { recursive: true, force: true }); }
      how = 'checked against the release\'s SHA256SUMS, its signature verified with cosign';
    }
  }
  const out: Prepared = { how, cosign };
  if (want.bin) {
    const b = await feed.get(`v${v}/${want.bin}`);
    if (!b) throw new Error(`the release ${v} has no ${want.bin}`);
    out.bin = checked(sums, want.bin, b);
  }
  if (want.images) {
    const d = await feed.get(`v${v}/images.digests`);
    if (!d) throw new Error(`the release ${v} has no images.digests: update with install.sh and dop local up (docs/upgrade.md)`);
    // releases before 1.7 do not list images.digests in SHA256SUMS: it is then read as SHA256SUMS is, over HTTPS
    if (!sums.has('images.digests')) out.note = 'images.digests is not in this release\'s SHA256SUMS (an older release): read over HTTPS from the release server, as SHA256SUMS is';
    const m = parseDigests(text(sums.has('images.digests') ? checked(sums, 'images.digests', d) : d));
    const reg = env.DOP_REGISTRY?.trim().replace(/\/+$/, '');
    // a mirror (DOP_REGISTRY) has the same images under the same digests
    out.images = new Map([...m].map(([k, ref]) => [k, reg ? `${reg}/${ref.slice(ref.lastIndexOf('/', ref.indexOf('@')) + 1)}` : ref]));
  }
  return out;
}

/** The parts of CHANGELOG.md between the two versions, printed; quiet when the release has none. */
async function printNotes(c: UpdateCtx, feed: Feed, from: string, to: string): Promise<void> {
  let md: Uint8Array | null = null;
  try { md = await feed.get(`v${to}/CHANGELOG.md`); } catch { /* the notes are a courtesy */ }
  if (!md) { c.io.out(`(the release ${to} has no CHANGELOG.md on the release server: read it in the install kit)`); return; }
  const notes = notesBetween(text(md), from, to);
  c.io.out(`What changes from ${from} to ${to} (CHANGELOG.md):`);
  for (const l of notesLines(notes)) c.io.out(l);
  if (notes.some((n) => n.items.some((i) => i.step))) c.io.out('Lines marked ! need a step from you: read them before you go on.');
}

async function confirm(c: UpdateCtx, f: Flags, q: string): Promise<boolean | string> {
  if (f.yes) return true;
  const tty = c.tty ?? (!!process.stdin.isTTY && !!process.stdout.isTTY);
  if (!tty) return 'no terminal to ask on: add --yes to update without a question';
  return (c.ask ?? defaultAsk)(q);
}

/** The new binary next to this one, written and run once (`version`); throws when it does not run as that version. */
function stage(c: UpdateCtx, self: string, bin: Uint8Array, v: string): string {
  const staged = `${self}.new`;
  writeFileSync(staged, bin, { mode: 0o755 });
  chmodSync(staged, 0o755);
  const r = (c.capture ?? captureRun)([staged, 'version']);
  if (r.code !== 0 || !r.out.includes(`dop ${v}`)) { rmSync(staged, { force: true }); throw new Error(`the new binary does not run here (dop version: ${(r.out || r.err).trim().slice(0, 120) || `exit ${r.code}`}): refused, nothing changed`); }
  return staged;
}

/** The staged binary in place of this one; the old one stays as <path>.previous. */
function swap(self: string, staged: string): void {
  renameSync(self, `${self}.previous`);
  renameSync(staged, self);
}

const fullOf = (c: UpdateCtx): FullInstall | undefined => (c.fullInstall === undefined ? thisFullInstall() : c.fullInstall ?? undefined);

/** The new full package checked, unpacked beside the old one, run once and made `current`; returns its launcher. */
async function takeFull(c: UpdateCtx, feed: Feed, fi: FullInstall, target: string): Promise<string> {
  const file = fullName(target, c.os, c.arch);
  if (!file) throw new Error(`no full dop for ${c.os ?? process.platform}-${c.arch ?? process.arch}`);
  const p = await prepare(c, feed, target, { bin: file, images: false });
  const launcher = unpackFull({ base: fi.base, version: target, tarball: p.bin!, ...(c.capture ? { run: (a: string[]) => c.capture!(a) } : {}) });
  pointCurrent(fi.base, target);
  c.io.out(`the full dop ${target} in ${join(fi.base, target)} (${p.how}); ${fi.mark.version} stays beside it (back: ln -sfn ${fi.mark.version} ${fi.current})`);
  return launcher;
}

/**
 * `dop local update` of the full dop when a newer release is out: the new full package first, then `dop local update`
 * run with it (it updates the native core or the images); if that fails, `current` turns back to this version.
 */
async function fullThenLocal(c: UpdateCtx, f: Flags, fi: FullInstall, feed: Feed, target: string, setUp: boolean): Promise<number> {
  const old = fi.mark.version;
  let launcher: string;
  try { launcher = await takeFull(c, feed, fi, target); } catch (e) { c.io.err(`dop local update: ${(e as Error).message}: nothing changed`); return 1; }
  if (!setUp) { pruneFull(fi.base, [target, old]); c.io.out('dop is not set up on this machine yet: dop local up (or dop local up --native)'); return 0; }
  const rc = (c.runBinary ?? defaultRunBinary)(launcher, ['local', 'update', '--yes', '--version', target, ...(f.engine ? ['--engine', f.engine] : []), ...(f.release ? ['--release'] : [])]);
  if (rc !== 0) {
    if (currentVersion(fi) === target) { pointCurrent(fi.base, old); c.io.err(`dop local update: the full dop is back on ${old} (${target} stays in ${join(fi.base, target)})`); }
    return rc;
  }
  pruneFull(fi.base, [target, old]);
  return 0;
}

/** `dop update`: this binary to a new release. */
export async function selfUpdate(args: string[], c: UpdateCtx): Promise<number> {
  const env = c.env ?? process.env;
  const f = flags(args, false);
  if (typeof f === 'string') { c.io.err(`dop update: ${f}\n\n${UPDATE_HELP}`); return 2; }
  if (f.help) { c.io.out(UPDATE_HELP); return 0; }
  const feed = c.feed ?? httpFeed(releaseBase(env));
  let target: string;
  try { target = f.version ?? await latestVersion(feed, f.channel); } catch (e) { c.io.err(`dop update: the newest version cannot be read: ${(e as Error).message}`); return 1; }
  c.io.out(`this binary: dop ${VERSION}`);
  c.io.out(`${f.version ? 'asked for' : `newest ${f.channel}`}: ${target}`);
  const cmp = compareVersions(target, VERSION);
  const stackHint = () => {
    const dir = localDir(env, c.home ?? homedir()), sv = stackVersion(dir);
    if (sv && compareVersions(sv, target) < 0) c.io.out(`dop on this machine still runs ${sv}: dop local update brings it to ${target} (a backup first, back by itself if it fails)`);
  };
  if (cmp === 0 || (cmp < 0 && !f.version)) { c.io.out(`up to date: dop ${VERSION}`); stackHint(); return 0; }
  if (cmp > 0) await printNotes(c, feed, VERSION, target);
  if (f.check) { c.io.out(`to update: dop update${f.version ? ` --version ${target}` : f.channel === 'edge' ? ' --channel edge' : ''}`); return 0; }
  const self = c.self === undefined ? selfBinary() : c.self;
  const fi = fullOf(c);
  if (!self && fi) {
    const ok = await confirm(c, f, `Update the full dop from ${VERSION} to ${target}?`);
    if (typeof ok === 'string') { c.io.err(`dop update: ${ok}`); return 2; }
    if (!ok) { c.io.out('nothing changed'); return 1; }
    try { await takeFull(c, feed, fi, target); } catch (e) { c.io.err(`dop update: ${(e as Error).message}`); return 1; }
    pruneFull(fi.base, [target, fi.mark.version]);
    stackHint();
    return 0;
  }
  if (!self) { c.io.err('dop update: this dop is not the single binary (it runs from a checkout or an image), so it does not replace itself: docs/upgrade.md'); return 2; }
  const file = binaryName(c.os, c.arch);
  if (!file) { c.io.err(`dop update: no build for ${c.os ?? process.platform}-${c.arch ?? process.arch}`); return 1; }
  const ok = await confirm(c, f, `Update this binary from ${VERSION} to ${target}?`);
  if (typeof ok === 'string') { c.io.err(`dop update: ${ok}`); return 2; }
  if (!ok) { c.io.out('nothing changed'); return 1; }
  try {
    const p = await prepare(c, feed, target, { bin: file, images: false });
    const staged = stage(c, self, p.bin!, target);
    swap(self, staged);
    c.io.out(`dop ${target} in ${self} (${p.how}); the old one is ${basename(self)}.previous next to it`);
  } catch (e) { c.io.err(`dop update: ${(e as Error).message}`); return 1; }
  stackHint();
  return 0;
}

/** The compose arguments of the release way's folder. */
const filesOf = (dir: string) => ['--project-directory', dir, ...releaseFiles(dir).flatMap((p) => ['-f', p])];

const KEPT = ['compose.yaml', 'compose.discover.yaml', 'settings.json'];

async function healthy(c: UpdateCtx, url: string, ms: number): Promise<boolean> {
  const ready = c.ready ?? (async (u: string) => { try { return (await fetch(u, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } });
  const sleep = c.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t)));
  const until = Date.now() + ms;
  for (;;) {
    if (await ready(`${url}/api/session`)) return true;
    if (Date.now() >= until) return false;
    await sleep(1000);
  }
}

/** `dop local update`: dop on this machine, its binary and images, to a new release (see the top of this file). */
export async function localUpdate(args: string[], c: UpdateCtx): Promise<number> {
  const env = c.env ?? process.env, home = c.home ?? homedir(), cwd = c.cwd ?? process.cwd(), run = c.run ?? runInherit;
  const capture: Capture = c.capture ?? captureRun;
  const f = flags(args, true);
  if (typeof f === 'string') { c.io.err(`dop local update: ${f}\n\n${UPDATE_HELP}`); return 2; }
  if (f.help) { c.io.out(UPDATE_HELP); return 0; }
  if (isCheckout(cwd) && !f.release) { c.io.err('dop local update: this is a checkout of the repository, whose images are built here: git pull, then dop local up --build. (--release updates the release way\'s dop of this machine from here.)'); return 2; }
  const dir = localDir(env, home);
  const nat0 = loadSettings(dir).native;
  const fi = c.self ? undefined : fullOf(c);
  if (fi) {
    const feed = c.feed ?? httpFeed(releaseBase(env));
    let target: string;
    try { target = f.version ?? await latestVersion(feed, f.channel); } catch (e) { c.io.err(`dop local update: the newest version cannot be read: ${(e as Error).message}`); return 1; }
    if (compareVersions(target, VERSION) > 0) {
      c.io.out(`this full dop: ${VERSION}`);
      c.io.out(`${f.version ? 'asked for' : `newest ${f.channel}`}: ${target}`);
      await printNotes(c, feed, VERSION, target);
      if (f.check) { c.io.out(`to update: dop local update${f.version ? ` --version ${target}` : f.channel === 'edge' ? ' --channel edge' : ''} (the full dop ${target} first, then dop on this machine)`); return 0; }
      const setUp = !!nat0 || existsSync(join(dir, 'compose.yaml'));
      const ok = await confirm(c, f, setUp ? `Update the full dop and dop on this machine from ${VERSION} to ${target}? It stops for about a minute; a backup is taken first.` : `Update the full dop from ${VERSION} to ${target}?`);
      if (typeof ok === 'string') { c.io.err(`dop local update: ${ok}`); return 2; }
      if (!ok) { c.io.out('nothing changed'); return 1; }
      return fullThenLocal(c, f, fi, feed, target, setUp);
    }
  }
  if (nat0) return nativeUpdate(f, c, nat0);
  if (!existsSync(join(dir, 'compose.yaml'))) { c.io.err('dop local update: dop is not set up on this machine yet: dop local up'); return 1; }
  const running = stackVersion(dir) ?? VERSION;
  const feed = c.feed ?? httpFeed(releaseBase(env));
  let target: string;
  try { target = f.version ?? await latestVersion(feed, f.channel); } catch (e) { c.io.err(`dop local update: the newest version cannot be read: ${(e as Error).message}`); return 1; }
  c.io.out(`dop on this machine: ${running}${running !== VERSION ? ` (this binary: ${VERSION})` : ''}`);
  c.io.out(`${f.version ? 'asked for' : `newest ${f.channel}`}: ${target}`);
  const cmp = compareVersions(target, running);
  if (cmp < 0) {
    if (!f.version) { c.io.out(`up to date: dop ${running} is newer than the newest ${f.channel}`); return 0; }
    c.io.err(`dop local update: ${target} is older than ${running}: downgrades are not supported (the data was migrated). To go back, restore the backup taken before the update with the older version (docs/upgrade.md)`);
    return 2;
  }
  if (compareVersions(VERSION, target) > 0) { c.io.err(`dop local update: this binary (${VERSION}) is newer than ${target}: dop local up brings dop on this machine to ${VERSION}`); return 2; }
  if (cmp === 0 && VERSION === target) { c.io.out(`up to date: dop ${running}`); return 0; }
  if (cmp === 0) { c.io.out(`dop on this machine already runs ${target}; only this binary is older: dop update`); return 0; }
  await printNotes(c, feed, running, target);
  if (f.check) { c.io.out(`to update: dop local update${f.version ? ` --version ${target}` : f.channel === 'edge' ? ' --channel edge' : ''}`); return 0; }

  const binaryToo = VERSION !== target;
  const self = c.self === undefined ? selfBinary() : c.self;
  if (binaryToo && !self) { c.io.err(`dop local update: this dop is not the single binary (npm package or image) and does not replace itself: update it to ${target} first (install.sh), then dop local update again`); return 2; }
  const file = binaryToo ? binaryName(c.os, c.arch) : undefined;
  if (binaryToo && !file) { c.io.err(`dop local update: no build for ${c.os ?? process.platform}-${c.arch ?? process.arch}`); return 1; }
  const settings0 = loadSettings(dir);
  const e = engineFor(c, f.engine, settings0.engine);
  if (typeof e === 'string') { c.io.err(`dop local update: ${e}`); return 1; }
  const ok = await confirm(c, f, `Update dop on this machine from ${running} to ${target}? It stops for about a minute; a backup is taken first.`);
  if (typeof ok === 'string') { c.io.err(`dop local update: ${ok}`); return 2; }
  if (!ok) { c.io.out('nothing changed'); return 1; }

  // 2–3: everything checked and pulled before anything changes
  const discover = existsSync(join(dir, 'compose.discover.yaml'));
  let p: Prepared, staged: string | undefined;
  try {
    p = await prepare(c, feed, target, { ...(file ? { bin: file } : {}), images: true });
    const core = p.images!.get(IMAGE_NAMES.core), helper = p.images!.get(IMAGE_NAMES.hostHelper);
    if (!core || (discover && !helper)) throw new Error(`the release's images.digests names no ${!core ? IMAGE_NAMES.core : IMAGE_NAMES.hostHelper} image: refused`);
    if (file && self) staged = stage(c, self, p.bin!, target);
    c.io.out(`release files ${p.how}`);
    if (p.note) c.io.out(`note: ${p.note}`);
    for (const ref of [core, ...(discover ? [helper!] : [])]) {
      if (run([e.cli, 'pull', ref]) !== 0) throw new Error(`${ref} could not be pulled: nothing changed`);
      if (p.cosign) {
        const r = capture(['cosign', 'verify', ...signerArgs(env), ref]);
        if (r.code !== 0) throw new Error(`the signature of ${ref} does not match (cosign verify): refused, nothing changed`);
        c.io.out(`signature verified: ${ref}`);
      }
    }
    if (!p.cosign) c.io.out('cosign is not on this machine: the images are pulled by the digests the release names (images.digests, listed in its SHA256SUMS). Install cosign to check their signatures too.');
  } catch (er) {
    if (staged) rmSync(staged, { force: true });
    c.io.err(`dop local update: ${(er as Error).message}`);
    return 1;
  }
  const core = p.images!.get(IMAGE_NAMES.core)!, helper = p.images!.get(IMAGE_NAMES.hostHelper);

  // 4: stopped, backed up, the files of before kept
  const files0 = filesOf(dir);
  const doctorBefore = capture([...e.compose, ...files0, 'run', '--rm', '-T', 'core', 'admin', 'doctor'], e.composeEnv).code;
  const stamp = (c.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const kept = join(dir, 'rollback', stamp);
  mkdirSync(kept, { recursive: true, mode: 0o700 });
  for (const k of KEPT) if (existsSync(join(dir, k))) copyFileSync(join(dir, k), join(kept, k));
  c.io.out('stopping dop for a consistent backup…');
  run([...e.compose, ...files0, 'stop'], e.composeEnv);
  const backups = join(dir, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const backup = join(backups, `dop-${running}-before-${target}-${stamp}.tar.gz`);
  const bc = (c.toFile ?? defaultToFile)([...e.compose, ...files0, 'run', '--rm', '--no-deps', '-T', 'core', 'admin', 'backup', '--out', '-'], e.composeEnv, backup);
  if (bc !== 0 || !existsSync(backup) || statSync(backup).size === 0) {
    if (staged) rmSync(staged, { force: true });
    run([...e.compose, ...files0, 'up', '-d'], e.composeEnv);
    c.io.err(`dop local update: the backup failed (exit ${bc}): nothing changed, dop ${running} runs again`);
    return 1;
  }
  chmodSync(backup, 0o600);
  c.io.out(`backup: ${backup} (the key of the stored connections stays in its own volume, untouched)`);

  // 5: the new version in place, started and checked
  const port = settings0.port ?? 8770, url = `http://127.0.0.1:${port}`;
  const engineArgs = f.engine ? ['--engine', f.engine] : [];
  let why: string | undefined;
  try {
    if (staged && self) swap(self, staged);
    const s: LocalSettings = { ...loadSettings(dir), pin: { version: target, core, ...(helper ? { hostHelper: helper } : {}) } };
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
    if (discover && helper) {
      const d = join(dir, 'compose.discover.yaml');
      writeFileSync(d, readFileSync(d, 'utf8').replace(/image: \$\{DOP_HOST_HELPER_IMAGE:-[^}]*\}/, `image: \${DOP_HOST_HELPER_IMAGE:-${helper}}`), { mode: 0o644 });
    }
    const upArgs = ['--release', '--no-wait', ...engineArgs];
    const up = binaryToo && self ? (c.runBinary ?? defaultRunBinary)(self, ['local', 'up', ...upArgs]) : await localUp(upArgs, c);
    if (up !== 0) why = `dop ${target} did not start (exit ${up})`;
    else if (!(await healthy(c, url, c.waitMs ?? 180_000))) why = `dop ${target} did not answer on ${url}`;
    else {
      const b = capture([...e.compose, ...filesOf(dir), 'exec', '-T', 'core', 'cat', '/app/build.json'], e.composeEnv);
      let ver: string | undefined;
      try { ver = (JSON.parse(b.out) as { version?: string }).version; } catch { /* below */ }
      if (ver !== target) why = `the running core is ${ver ?? 'of an unknown build'}, not ${target}`;
      else {
        const d = capture([...e.compose, ...filesOf(dir), 'run', '--rm', '-T', 'core', 'admin', 'doctor'], e.composeEnv);
        if (doctorBefore === 0 && d.code !== 0) why = `dop admin doctor fails on ${target} (it passed on ${running}):\n${d.out.split('\n').filter((l) => /fail/i.test(l)).slice(0, 5).join('\n')}`;
        else c.io.out(`doctor: ${d.code === 0 ? 'ok' : `the same as before the update (${doctorBefore === 0 ? 'ok' : 'it failed before too'})`}`);
      }
    }
  } catch (er) { why = (er as Error).message; }
  if (!why) {
    c.io.out(`dop ${target} runs on ${url}: binary${binaryToo ? '' : ' (already)'}, images and data updated`);
    c.io.out(`keep the backup until you are sure (${backup}): dop never downgrades its data, so the way back to ${running} is that backup`);
    c.io.out('check: dop local admin doctor · what changed: CHANGELOG.md of the release');
    return 0;
  }

  // 6: back by itself
  c.io.err(`dop local update: ${why}`);
  c.io.err(`going back to ${running}: binary, compose files, images and the data of before…`);
  run([...e.compose, ...filesOf(dir), 'stop'], e.composeEnv);
  const back: string[] = [];
  try {
    if (binaryToo && self && existsSync(`${self}.previous`)) { renameSync(`${self}.previous`, self); back.push('binary'); }
  } catch (er) { c.io.err(`the old binary could not be put back (${(er as Error).message}): it is ${self}.previous`); }
  for (const k of KEPT) {
    if (existsSync(join(kept, k))) copyFileSync(join(kept, k), join(dir, k));
    else rmSync(join(dir, k), { force: true });
  }
  back.push('compose files', 'images');
  const files1 = filesOf(dir);
  const rc = (c.fromFile ?? defaultFromFile)([...e.compose, ...files1, 'run', '--rm', '--no-deps', '-T', 'core', 'admin', 'restore', '-', '--force'], e.composeEnv, backup);
  if (rc === 0) back.push('data');
  else c.io.err(`the backup could not be restored by itself (exit ${rc}): dop local compose run -T --rm --no-deps core admin restore - --force < ${backup}`);
  const up = run([...e.compose, ...files1, 'up', '-d'], e.composeEnv);
  const alive = up === 0 && (await healthy(c, url, c.waitMs ?? 180_000));
  c.io.err(`${alive ? `back on ${running}` : `dop ${running} did not start again: dop local logs core`}: ${back.join(', ')} as before the update.`);
  if (rc === 0) c.io.err(`What ${target} wrote is kept aside in the data volume (.before-restore-<time>/); the backup stays at ${backup}.`);
  return 1;
}

/**
 * `dop local update` of a native dop (native-kit.ts): core runs a copy of the full dop (native/app/<version>). The new
 * version is the full dop this command is (update that first: a newer package, or git pull && npm ci && npm run build
 * in the checkout): its copy is made and checked (`--version`), core is stopped and its data backed up (`dop admin
 * backup` of the old version), the new copy started and checked (it answers, doctor passes if it passed before);
 * if not, back by itself: the old copy, the backup restored with it, started again.
 */
async function nativeUpdate(f: { check: boolean; yes: boolean; version?: string }, c: UpdateCtx, nat: NativeSettings): Promise<number> {
  const env = c.env ?? process.env, home = c.home ?? homedir();
  const capture: Capture = c.capture ?? captureRun;
  const dir = localDir(env, home), paths = nativePaths(dir), n = nctx(c);
  const full = c.full;
  c.io.out(`native core on this machine: ${nat.version}`);
  if (!full) { c.io.err(`dop local update: this dop runs natively (dop local up --native), from the full dop, and this is the client build: install the full dop (${FULL_INSTALL_CMD}), then dop local update`); return 2; }
  const target = full.version;
  c.io.out(`this full dop: ${target}`);
  if (f.version && f.version !== target) { c.io.err(`dop local update --version ${f.version}: a native core runs the full dop you have (${target}): install ${f.version} of it, then run dop local update with it`); return 2; }
  const cmp = compareVersions(target, nat.version);
  if (cmp < 0) { c.io.err(`dop local update: this full dop (${target}) is older than the native core (${nat.version}): downgrades are not supported; the backup taken before an update goes back (docs/upgrade.md)`); return 2; }
  if (cmp === 0) {
    c.io.out(`up to date: the native core runs ${target}. A newer release: dop local update takes it by itself with the full dop of install.sh --full; in a checkout: git pull && npm ci && npm run build, then dop local update`);
    return 0;
  }
  if (f.check) { c.io.out(`to update: dop local update (stops core for a minute; a backup first; back by itself if ${target} does not come up)`); return 0; }
  const ok = await confirm(c, f as Flags, `Update the native core from ${nat.version} to ${target}? It stops for about a minute; a backup is taken first.`);
  if (typeof ok === 'string') { c.io.err(`dop local update: ${ok}`); return 2; }
  if (!ok) { c.io.out('nothing changed'); return 1; }
  // the new copy, checked before anything stops
  let app: string | undefined, self = full.self;
  try { if (full.root) { app = snapshot(full.root, paths.apps, target); self = selfIn(full.self, app); } } catch (e) { c.io.err(`dop local update: the copy of ${target} could not be made (${(e as Error).message.slice(0, 200)}): nothing changed`); return 1; }
  const v = capture([...self, '--version']);
  if (v.code !== 0 || !v.out.includes(target)) { c.io.err(`dop local update: the new copy does not run here (${(v.out || v.err).trim().slice(0, 120) || `exit ${v.code}`}): nothing changed`); return 1; }
  let coreEnv: Record<string, string> = {};
  try { coreEnv = parseEnvFile(readFileSync(paths.env, 'utf8')); } catch { c.io.err('dop local update: no core.env of the native core: run dop local up --native once first'); return 1; }
  const data = ['--data', paths.data, '--agents', paths.agents];
  const doctorBefore = capture([...nat.self, 'admin', 'doctor', ...data], coreEnv).code;
  c.io.out('stopping the native core for a consistent backup…');
  await stopNative(nat, paths, n);
  const stamp = (c.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const backups = join(dir, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const backup = join(backups, `dop-native-${nat.version}-before-${target}-${stamp}.tar.gz`);
  const settings0 = loadSettings(dir);
  const port = settings0.port ?? 8770, url = `http://127.0.0.1:${port}`;
  const argvOf = (s: string[]) => [...s, 'server', 'serve', '--listen', `127.0.0.1:${port}`, '--data', paths.data, '--agents', paths.agents, '--model', env.DOP_MODEL ?? 'claude', ...(settings0.noAuth ? ['--no-auth', '--as', 'local', '--roles', 'platform-lead'] : [])];
  const bc = capture([...nat.self, 'admin', 'backup', '--out', backup, '--data', paths.data], coreEnv).code;
  if (bc !== 0 || !existsSync(backup) || statSync(backup).size === 0) {
    startNative(nat, { paths, argv: argvOf(nat.self), env: coreEnv }, n);
    c.io.err(`dop local update: the backup failed (exit ${bc}): nothing changed, the native core ${nat.version} runs again`);
    return 1;
  }
  chmodSync(backup, 0o600);
  c.io.out(`backup: ${backup} (the key of the stored connections stays in ${dirname(paths.key)}, untouched)`);
  const next: NativeSettings = { ...nat, version: target, self, ...(app ? { app } : {}), previous: { version: nat.version, self: nat.self, ...(nat.app ? { app: nat.app } : {}) } };
  const write = (x: NativeSettings) => writeFileSync(join(dir, 'settings.json'), JSON.stringify({ ...loadSettings(dir), native: x }, null, 2) + '\n', { mode: 0o600 });
  let why: string | undefined;
  write(next);
  const st = startNative(next, { paths, argv: argvOf(self), env: coreEnv }, n);
  if (!st.ok) why = st.why;
  else if (!(await healthy(c, url, c.waitMs ?? 180_000))) why = `the native core ${target} did not answer on ${url}`;
  else {
    const d = capture([...self, 'admin', 'doctor', ...data], coreEnv);
    if (doctorBefore === 0 && d.code !== 0) why = `dop admin doctor fails on ${target} (it passed on ${nat.version})`;
    else c.io.out(`doctor: ${d.code === 0 ? 'ok' : 'the same as before the update'}`);
  }
  if (!why) {
    if (app) pruneApps(paths.apps, [app, ...(nat.app ? [nat.app] : [])]);
    c.io.out(`the native core runs ${target} on ${url}; the copy of ${nat.version} stays for the way back, and the backup at ${backup}`);
    return 0;
  }
  c.io.err(`dop local update: ${why}`);
  c.io.err(`going back to ${nat.version}: its copy and the data of before…`);
  await stopNative(next, paths, n);
  write(nat);
  const rc = capture([...nat.self, 'admin', 'restore', backup, '--data', paths.data, '--force'], coreEnv).code;
  if (rc !== 0) c.io.err(`the backup could not be restored by itself (exit ${rc}): dop local admin restore ${backup} --force`);
  const back = startNative(nat, { paths, argv: argvOf(nat.self), env: coreEnv }, n);
  const alive = back.ok && (await healthy(c, url, c.waitMs ?? 180_000));
  c.io.err(`${alive ? `back on ${nat.version}` : `the native core ${nat.version} did not start again: dop local logs`}: its copy${rc === 0 ? ' and the data' : ''} as before the update.`);
  return 1;
}
