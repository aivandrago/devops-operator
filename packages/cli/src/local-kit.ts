/**
 * `dop local …`: dop on this machine with Docker Compose (docs/laptop.md, docs/discover.md).
 *
 * Two ways, picked by where you are:
 * - **release** (the default; all the single `dop` binary needs): the compose files are written by dop itself into its
 *   own folder (~/.local/share/dop/local, or DOP_LOCAL_DIR), every image named by this dop's version, pulled, never
 *   built. No checkout, no Node, no npm.
 * - **source**: inside a checkout of the repository (compose.yaml and images/core/Dockerfile here), or with -f, the
 *   checkout's compose files are used and Compose builds the images, as before.
 *
 * The engine is Docker or Podman (container-engine.ts): --engine, DOP_CONTAINER_ENGINE, the one of the last up, or the
 * first that works.
 *
 * Node's own modules and core's dependency-free discover-paths only: the client binary carries this file.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mountPlan, type Mount } from '@devops-operator/core/discover-paths';
import { VERSION } from './tui/remote.js';
import { captureRun, detectEngine, wantedEngine, workerEngine, type Capture, type Engine, type EngineName, type Env } from './container-engine.js';
import { installUnit, NATIVE_WARNING, nativeArgv, parseEnvFile, nativeEnv, nativeLogs, nativePaths, nativePid, prepareFolders, pruneApps, selfIn, snapshot, startNative, stopNative, type FullDop, type NativeCtx, type NativeSettings } from './native-kit.js';
import { FULL_INSTALL_CMD } from './full-install.js';

export type { Env } from './container-engine.js';

export interface LocalIo { out(s: string): void; err(s: string): void }
/** Runs a command with the terminal attached, env added to this process's; returns its exit code. */
export type Runner = (argv: string[], env?: Env) => number;
const withEnv = (env?: Env) => (env && Object.keys(env).length ? { ...process.env, ...env } : process.env);
export const runInherit: Runner = (argv, env) => spawnSync(argv[0]!, argv.slice(1), { stdio: 'inherit', env: withEnv(env) }).status ?? 1;
/** The same without output. */
export const runQuiet: Runner = (argv, env) => { const r = spawnSync(argv[0]!, argv.slice(1), { stdio: 'ignore', env: withEnv(env) }); return r.error ? 127 : r.status ?? 1; };

/** Where the released images are: public, anonymous pull, amd64 and arm64. DOP_REGISTRY replaces it. */
export const RELEASE_REGISTRY = 'ghcr.io/aivandrago';
export const IMAGE_NAMES = { core: 'dop', hostHelper: 'dop-host-helper', toolbox: 'dop-toolbox' } as const;

/**
 * The images of this release (each can be replaced: DOP_IMAGE, DOP_HOST_HELPER_IMAGE, DOP_TOOLBOX). `pin`: the digests
 * `dop local update` pulled and checked for this version (settings.json); a pin of another version is not used.
 */
export function releaseImages(env: Env = process.env, version = VERSION, pin?: ImagePin): { core: string; hostHelper: string; toolbox: string } {
  const reg = (env.DOP_REGISTRY?.trim() || RELEASE_REGISTRY).replace(/\/+$/, '');
  const tag = env.DOP_IMAGE_TAG?.trim() || version;
  const p = pin && pin.version === version && !env.DOP_IMAGE_TAG?.trim() ? pin : undefined;
  return {
    core: env.DOP_IMAGE?.trim() || p?.core || `${reg}/${IMAGE_NAMES.core}:${tag}`,
    hostHelper: env.DOP_HOST_HELPER_IMAGE?.trim() || p?.hostHelper || `${reg}/${IMAGE_NAMES.hostHelper}:${tag}`,
    toolbox: env.DOP_TOOLBOX?.trim() || `${reg}/${IMAGE_NAMES.toolbox}:${tag}`,
  };
}

/** dop's own folder for the compose files of the release way. */
export function localDir(env: Env = process.env, home = homedir()): string {
  if (env.DOP_LOCAL_DIR?.trim()) return resolve(env.DOP_LOCAL_DIR.trim());
  const data = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
  return join(data, 'dop', 'local');
}

/** The images of a version by digest, as `dop local update` pulled and checked them. */
export interface ImagePin { version: string; core?: string; hostHelper?: string }
/** Settings kept between runs of `local up` (in settings.json of the folder). */
/** `sqlite`: only in the settings of an install from before the embedded store. */
export type StoreKind = 'kurwa' | 'sqlite';
export interface LocalSettings { /** this install had its data in SQLite before it started again in the embedded store (said once) */ hadSqlite?: boolean; /** the store its volume was filled with; absent: an install from before the embedded store */ store?: StoreKind; soloOwner?: string; noAuth?: boolean; port?: number; engine?: EngineName; pin?: ImagePin; /** dop local up --native: core as a process of this user (native-kit.ts) */ native?: NativeSettings; /** the credentials file of the container way (compose.creds.yaml) */ credsFile?: string }

const q = (s: string) => JSON.stringify(s);

/** compose.yaml of the release way: core only, the image pulled, hardened as the repository's compose.yaml. */
export function releaseCompose(o: { image: string; version: string; settings: LocalSettings; at: string }): string {
  const s = o.settings;
  const serve = ['server', 'serve', '--listen', '0.0.0.0:8770', '--model', '${DOP_MODEL:-claude}'];
  if (s.noAuth) serve.push('--no-auth', '--as', '${DOP_AS:-local}', '--roles', '${DOP_ROLES:-platform-lead}');
  return [
    `# written by \`dop local up\` (dop ${o.version}) on ${o.at}: it is rewritten at each up, so put your own changes in`,
    '# compose.override.yaml next to it (read when it exists, never touched). Stop: dop local down; with the data: dop local down -v',
    'name: dop',
    'services:',
    '  core:',
    `    image: \${DOP_IMAGE:-${o.image}}`,
    `    command: [${serve.map(q).join(', ')}]`,
    '    environment:',
    '      CLAUDE_CODE_OAUTH_TOKEN: ${CLAUDE_CODE_OAUTH_TOKEN:-}',
    '      DOP_MODEL: ${DOP_MODEL:-claude}',
    '      DOP_STORE_KEY_FILE: /op/key/connections.key',
    '      DOP_STORE: kurwa-embedded   # the whole state in the embedded store (docs/laptop.md, The store)',
    '      DOP_BACKUP_DIR: /op/backups',
    '      DOP_TOKEN: ${DOP_TOKEN:-}',
    '      DOP_TOKEN_NAME: ${DOP_TOKEN_NAME:-admin}',
    '      DOP_TOKEN_ROLES: ${DOP_TOKEN_ROLES:-}',
    `      DOP_SOLO_OWNER: ${q(s.soloOwner ?? '')}`,
    '      DOP_INSTALL: local   # the dashboard names "dop local update" when a new dop is out',
    '    ports:',
    `      - "127.0.0.1:${s.port ?? 8770}:8770"   # this machine only`,
    '    volumes:',
    '      - data:/op/data   # the store of each profile',
    '      - backups:/op/backups   # a backup every day, the last seven',
    '      - key:/op/key     # the key of the stored connections: never in one backup with data',
    '    read_only: true',
    '    tmpfs: [/tmp, /home/node]',
    '    cap_drop: [ALL]',
    '    security_opt: ["no-new-privileges:true"]',
    '    restart: unless-stopped',
    '    healthcheck:',
    `      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8770/api/session').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]`,
    '      interval: 30s',
    '      timeout: 5s',
    '      retries: 3',
    'volumes:',
    '  data: {}',
    '  key: {}',
    '  # not of this project: down -v deletes the data, never its backups (dop local up makes it)',
    '  backups:',
    '    name: dop_backups',
    '    external: true',
    '',
  ].join('\n');
}

/** How the engine changes the host helper's container (container-engine.ts); Docker: nothing. */
export interface EngineShape { name: EngineName; rootless: boolean }

/**
 * Podman: its SELinux (the machine on macOS, Fedora and RHEL) labels a volume per container, so the socket volume of
 * core and the helper is shared (:z); on Linux your own files keep their label, so the helper reads them unlabelled;
 * rootless on Linux your files belong to uid 0 of the user namespace, which is you, so the helper runs as that.
 */
export function engineShape(e: EngineShape | undefined, platform: NodeJS.Platform, uid: number, gid: number): { uid: number; gid: number; share: string; labelOff: boolean; nsRoot: boolean } {
  const podman = e?.name === 'podman', linux = platform === 'linux';
  const nsRoot = podman && e.rootless && linux;
  return { uid: nsRoot ? 0 : uid, gid: nsRoot ? 0 : gid, share: podman ? ':z' : '', labelOff: podman && linux, nsRoot };
}

/**
 * The compose override of `up --discover`: the host helper as the person's own user, their files read-only. `image`
 * names the helper's image; `build` (the source way) builds it from the checkout instead. `engine`: see engineShape.
 */
export function discoverOverride(o: { home: string; uid: number; gid: number; mounts: { host: string; container: string }[]; at: string; platform: NodeJS.Platform; image?: string; build?: boolean; engine?: EngineShape }): string {
  const image = o.image ?? 'dop-host-helper:latest';
  const sh = engineShape(o.engine, o.platform, o.uid, o.gid);
  const userNote = sh.nsRoot
    ? '# uid 0 of rootless Podman is you on the host: files of mode 600 stay readable, still no capability'
    : `# your own user: files of mode 600 stay readable${o.platform === 'darwin' ? (o.engine?.name === 'podman' ? " (Podman's machine shares /Users)" : ' (Docker Desktop shares /Users)') : ''}`;
  const lines = [
    `# made by \`dop local up --discover\` on ${o.at} (docs/discover.md). Your config files, read-only, for the host helper only:`,
    '# core never mounts them, and dop keeps no secret of them. Re-run up --discover to change the list; delete this file to stop.',
    'services:',
    '  core:',
    '    environment:',
    '      DOP_HOST_HELPER: unix:///run/dop-host/helper.sock',
    `    group_add: [${q(String(sh.gid))}]`,
    '    volumes:',
    `      - dop-host:/run/dop-host${sh.share}`,
    '    depends_on: [host-helper]',
    '  host-helper:',
    `    image: \${DOP_HOST_HELPER_IMAGE:-${image}}`,
    ...(o.build ? ['    build: { context: ., dockerfile: images/host-helper/Dockerfile }'] : []),
    `    command: ["--listen", "/run/dop-host/helper.sock", "--root", "/host/root", "--home", ${q(o.home)}]`,
    `    user: ${q(`${sh.uid}:${sh.gid}`)}             ${userNote}`,
    '    read_only: true',
    '    tmpfs: [/tmp]',
    '    cap_drop: [ALL]',
    sh.labelOff ? '    security_opt: ["no-new-privileges:true", "label=disable"]   # SELinux: your files keep their own label' : '    security_opt: ["no-new-privileges:true"]',
    '    environment:',
    `      HOME: ${q(`/host/root${o.home}`)}`,
    '      CLOUDSDK_CORE_DISABLE_PROMPTS: "1"',
    '      GH_PROMPT_DISABLED: "1"',
    '    restart: unless-stopped',
    '    volumes:',
    `      - dop-host:/run/dop-host${sh.share}`,
    ...o.mounts.map((m) => `      - ${q(`${m.host}:${m.container}:ro`)}`),
    'volumes:',
    '  # the socket between core and the helper, in memory, owned by your user and group',
    '  dop-host:',
    '    driver_opts:',
    '      type: tmpfs',
    '      device: tmpfs',
    `      o: ${q(`uid=${sh.uid},gid=${sh.gid},mode=0770,size=1m`)}`,
    '',
  ];
  return lines.join('\n');
}

/**
 * The compose override of `up --helper-socket <socket>` (docs/cli-credentials.md): dop runs as another user than the
 * person (a service account, rootless Podman under it); the person's own helper (dop helper) listens on a socket in a
 * folder shared by a group. Core gets that folder (never the person's home) and the group; with Podman the folder is
 * relabelled for SELinux (:z) and the container keeps the user's groups (keep-groups), so the group's 0660 applies.
 */
export function helperSocketOverride(o: { socket: string; gid: number; at: string; engine?: EngineShape }): string {
  const dir = dirname(o.socket), name = o.socket.slice(dir.length + 1);
  const podman = o.engine?.name === 'podman';
  return [
    `# made by \`dop local up --helper-socket\` on ${o.at} (docs/cli-credentials.md): a person's own helper (dop helper),`,
    '# their sign-ins by reference at use time. Only the folder of its socket is mounted, never their home folder.',
    'services:',
    '  core:',
    '    environment:',
    `      DOP_PERSON_HELPER: ${q(`unix:///run/dop-person/${name}`)}`,
    ...(podman ? ['    # rootless Podman: the container keeps your groups (crun), so the socket\'s group mode applies', '    annotations:', '      run.oci.keep_original_groups: "1"'] : [`    group_add: [${q(String(o.gid))}]`]),
    '    volumes:',
    `      - ${q(`${dir}:/run/dop-person${podman ? ':z' : ''}`)}`,
    '',
  ].join('\n');
}

/**
 * The compose override of `up --creds-file <file>` (docs/cli-credentials.md, An encrypted credentials file): the file,
 * read-only, at /run/dop-creds/<name>; core reads it through the file's group (group_add with Docker; with Podman the
 * container keeps the user's groups), relabelled for SELinux with Podman (:z).
 */
export function credsFileOverride(o: { file: string; gid: number; at: string; engine?: EngineShape }): string {
  const name = o.file.slice(dirname(o.file).length + 1).replace(/[^A-Za-z0-9._-]/g, '-');
  const podman = o.engine?.name === 'podman';
  return [
    `# made by \`dop local up --creds-file\` on ${o.at} (docs/cli-credentials.md): the encrypted credentials file, read-only.`,
    '# core starts locked; a person enters its password in the Inbox. Values stay in core\'s memory only.',
    'services:',
    '  core:',
    '    environment:',
    `      DOP_CREDS_FILE: ${q(`/run/dop-creds/${name}`)}`,
    ...(podman ? ['    annotations:', '      run.oci.keep_original_groups: "1"'] : [`    group_add: [${q(String(o.gid))}]`]),
    '    volumes:',
    `      - ${q(`${o.file}:/run/dop-creds/${name}:ro${podman ? ',z' : ''}`)}`,
    '',
  ].join('\n');
}

/**
 * The one hint of a plain `dop local up` (no --native, --discover, --creds-file or --helper-socket): how the person's
 * own sign-ins can reach dop. `service`: this user is a service account (dop runs as another user than the person);
 * `full`: this is the full dop (--native needs it).
 */
export function upHint(o: { engine?: EngineName; service: boolean; user: string; full: boolean }): string {
  if (o.service) return `hint: dop runs as ${o.user}, not as you: share your sign-ins from your own account, in your own terminal: dop connect --export ~/dop-credentials, then dop local up --creds-file ~/dop-credentials (or dop helper: docs/cli-credentials.md)`;
  if (o.engine === 'podman') return 'hint: in Podman core does not see your gh/git sign-ins: dop connect --export ~/dop-credentials, then dop local up --creds-file ~/dop-credentials (or dop helper: docs/cli-credentials.md)';
  return `hint: your gh/git sign-ins, followed when they rotate: dop local up --native (core runs as you, no core container; agents still run in containers)${o.full ? '' : ` — that needs the full dop: ${FULL_INSTALL_CMD}`}`;
}
export const FULL_DOP_URL = 'https://hypersurgery.dev/dop/install/';

export const LOCAL_HELP = `usage:
  dop local up [--discover] [--solo-owner <name>] [--no-auth|--auth] [--port <n>] [--pull] [--no-wait]
               [--paths <ids>] [--add-path <path>] [--dry-run] [--source|--release] [--build] [-f <compose file>]…
               [--engine docker|podman|auto]
      start dop with Docker Compose and wait until it answers on http://127.0.0.1:8770.
      Outside a checkout (the release way) dop writes its own compose files to ${'~'}/.local/share/dop/local
      (DOP_LOCAL_DIR) with the images of this version, and pulls them: nothing is built. Inside a checkout of
      the repository, or with -f, the checkout's compose files are used and Compose builds the images.
      --discover      also the host helper with your config files read-only (docs/discover.md)
      --helper-socket <path>   the socket of a person's own helper (dop helper), when dop runs as another user
                      than them: its folder (shared by a group) is mounted into core; '' removes it (docs/cli-credentials.md)
      --solo-owner    you alone approve your own changes (DOP_SOLO_OWNER); kept for the next up, '' clears it
      --no-auth       no sign-in, for you alone on this machine (compose.no-auth.yaml); --auth switches it back
      --pull          pull the images again even when they are here
      --engine        Docker or Podman (DOP_CONTAINER_ENGINE); auto, the default: the one of the last up, else the
                      first that works, Docker then Podman. Podman: its own machine per user on macOS, rootless on Linux
      --creds-file <file>   an encrypted credentials file (dop connect --export), read-only into core; dop starts
                      locked until a person enters its password in the Inbox; '' removes it (docs/cli-credentials.md)
      --native        core (and the dashboard) as a process of yours, no core container: your sign-ins straight
                      from your home folder (gh rotation followed). Agents' commands still run only in toolbox
                      containers of your own engine (rootless Podman first, else Docker); never on this machine.
                      Needs the full dop (npm package or a checkout). --container goes back to the container way
        --install     with --native: start it with your session (systemd --user, or a launchd agent on macOS);
                      --uninstall removes that
        --workspace-dir <path>[:rw]   a folder of yours in each worker at /work/local/<name>, read-only unless
                      :rw (more than once; inside your home folder; --outside-home allows others on purpose)
        --whole-home  for a dedicated dop user: that user's whole home (its sign-ins too) read-only in each worker;
                      the Inbox and Health show what agents get; --whole-home-rw <subfolder> (more than
                      once) read-write; startup files stay read-only (docs/laptop.md, A dedicated dop user)
  dop local down [-v]              stop it; -v also deletes its data (state, config, sign-in, the stored key)
  dop local status                 does it run (native: its process; else its containers)
  dop local ps | logs [-f] [<service>]   its containers · their logs (native: core's log)
      (in a checkout with other compose files: --file <f> before the command's own arguments, once per file;
       --engine docker|podman there too)
  dop local admin <command>…       a dop admin command in a core container: e.g. dop local admin api user add
                                   <you> --roles platform-lead, dop local admin doctor
  dop local run <command>…         any other dop command in a core container: e.g. dop local run task new PLAT-1 "…"
  dop local compose <args>…        compose itself (docker compose, or the one used with Podman), with dop's files
  dop local dir                    the folder of the release way's compose files
  dop local update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge] [--engine docker|podman]
      the newest dop on this machine in one step: what changes, then a backup, the new binary and images
      (checksums and signatures checked), a restart and a health check; back to the old ones by itself if
      it fails (docs/upgrade.md). --check: only say what would change`;

interface UpFlags {
  discover: boolean; dry: boolean; files: string[]; only?: string[]; extra: string[]; home: string; root: string;
  pull: boolean; wait: boolean; build: boolean; mode?: 'source' | 'release'; soloOwner?: string; noAuth?: boolean; port?: number;
  engine?: string; helperSocket?: string;
  native?: boolean; container?: boolean; install?: boolean; uninstall?: boolean; dirs: string[]; wholeHome?: boolean; wholeHomeRw: string[]; outsideHome?: boolean; credsFile?: string;
}

function upFlags(args: string[], env: Env, home: string): UpFlags | string {
  const f: UpFlags = { discover: false, dry: false, files: [], extra: [], home: env.DOP_HOST_HOME ?? home, root: env.DOP_HOST_ROOT ?? '', pull: false, wait: true, build: false, dirs: [], wholeHomeRw: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    try {
      if (a === '--discover') f.discover = true;
      else if (a === '--dry-run') f.dry = true;
      else if (a === '-f' || a === '--file') f.files.push(val());
      else if (a === '--paths') f.only = val().split(',').map((x) => x.trim()).filter(Boolean);
      else if (a === '--add-path') f.extra.push(val());
      else if (a === '--home') f.home = resolve(val());
      else if (a === '--root') f.root = val();
      else if (a === '--pull') f.pull = true;
      else if (a === '--no-wait') f.wait = false;
      else if (a === '--build') f.build = true;
      else if (a === '--source') f.mode = 'source';
      else if (a === '--release') f.mode = 'release';
      else if (a === '--solo-owner') f.soloOwner = val().trim();
      else if (a === '--no-auth') f.noAuth = true;
      else if (a === '--auth') f.noAuth = false;
      else if (a === '--engine') f.engine = val();
      else if (a === '--helper-socket') { const v = val(); f.helperSocket = v ? resolve(v) : ''; }
      else if (a === '--creds-file') { const v = val(); f.credsFile = v ? resolve(v) : ''; }
      else if (a === '--store') return '--store is gone: dop keeps its state in its embedded store only (docs/laptop.md, The store)';
      else if (a === '--native') f.native = true;
      else if (a === '--container') f.container = true;
      else if (a === '--install') f.install = true;
      else if (a === '--uninstall') f.uninstall = true;
      else if (a === '--workspace-dir') { const v = val(); const rw = /:rw$/.test(v); f.dirs.push(`${resolve(v.replace(/:(rw|ro)$/, ''))}${rw ? ':rw' : ''}`); }
      else if (a === '--whole-home') f.wholeHome = true;
      else if (a === '--no-whole-home') f.wholeHome = false;
      else if (a === '--whole-home-rw') f.wholeHomeRw.push(val());
      else if (a === '--outside-home') f.outsideHome = true;
      else if (a === '--port') {
        const p = Number(val());
        if (!Number.isInteger(p) || p < 1 || p > 65535) return '--port: a port number';
        f.port = p;
      } else return `unknown argument ${a}`;
    } catch (e) { return (e as Error).message; }
  }
  if (f.soloOwner && !/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(f.soloOwner)) return '--solo-owner: a user name (letters, digits, . _ -), the one you add with dop local admin api user add';
  if (f.mode === 'release' && f.files.length) return '-f is for the source way (a checkout); the release way writes its own files';
  if (f.native && f.container) return '--native or --container, not both';
  if (!f.native && (f.install || f.uninstall || f.dirs.length || f.wholeHome || f.wholeHomeRw.length || f.outsideHome)) return '--install, --workspace-dir and --whole-home go with --native';
  if (f.native && (f.discover || f.helperSocket !== undefined || f.files.length || f.build)) return '--native runs core as you: no --discover (it reads your files itself), --helper-socket, -f or --build';
  return f;
}

/** A checkout of the repository here: compose.yaml with the core image's Dockerfile next to it. */
export function isCheckout(dir: string): boolean {
  return existsSync(join(dir, 'compose.yaml')) && existsSync(join(dir, 'images', 'core', 'Dockerfile'));
}

export function loadSettings(dir: string): LocalSettings {
  try { return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as LocalSettings; } catch { return {}; }
}

/** The compose files of the release way that are there, in order: dop's, discover's, yours. */
export function releaseFiles(dir: string): string[] {
  return ['compose.yaml', 'compose.discover.yaml', 'compose.helper.yaml', 'compose.creds.yaml', 'compose.override.yaml'].map((f) => join(dir, f)).filter((p) => existsSync(p));
}

export interface LocalCtx {
  io: LocalIo;
  run?: Runner;
  /** Runs a check without output (docker compose version); defaults to runQuiet, or to run when run is given. */
  probe?: Runner;
  /** Runs a check and keeps its output (finding the engine); defaults to probe's code, or to the real command. */
  capture?: Capture;
  env?: Env;
  cwd?: string;
  home?: string;
  now?: () => Date;
  /** Is dop answering: used to wait after up. */
  ready?: (url: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
  uid?: number;
  gid?: number;
  platform?: NodeJS.Platform;
  /** The full dop (main.ts): how to start core natively. The client binary has none (--native prints where to get it). */
  full?: FullDop;
  /** The native process (tests: a fake). */
  nativeCtx?: Partial<NativeCtx>;
  /** Who runs this (runContext's service account test), for the hint. */
  service?: boolean;
}

const defaultReady = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } };

/** Which store the profiles of a data folder are in, or undefined: no data yet. */
export function storeOf(data: string): StoreKind | undefined {
  let got: StoreKind | undefined;
  // both: a dop that started again in the embedded store beside its old files
  let names: string[] = [];
  try { names = readdirSync(data).filter((n) => !n.startsWith('.')); } catch { return undefined; }
  for (const n of names) {
    if (existsSync(join(data, n, 'state.db')) || existsSync(join(data, n, 'config.db'))) got ??= 'sqlite';
    try { if (readdirSync(join(data, n, 'kurwa')).some((x) => x === 'snapshot' || /^wal-\d+\.log$/.test(x))) got = 'kurwa'; } catch { /* none */ }
  }
  return got;
}
/**
 * The store of the container way's data: undefined when there is none yet (no volume dop_data), 'unknown' when the
 * engine did not say. An install without a kept choice has its backups' volume only with the embedded store.
 */
function storeOfVolumes(cli: string, capture: Capture, env: Env, kept: StoreKind | undefined): StoreKind | 'unknown' | undefined {
  const r = capture([cli, 'volume', 'ls', '--format', '{{.Name}}'], env);
  if (r.code !== 0) return 'unknown';
  const names = r.out.split('\n').map((x) => x.trim());
  if (!names.includes('dop_data')) return undefined;
  return kept ?? (names.includes('dop_backups') ? 'kurwa' : 'sqlite');
}
/** Said once, at the start that leaves the old data behind. */
const freshNote = (where: string) => `note: dop now keeps its state in its embedded store and STARTS EMPTY: tasks, knowledge, settings, people and connections from before are not carried over. The old data stays untouched in SQLite (${where}); this dop does not read it.`;

/** The engine for this command, or what is missing (container-engine.ts). */
export function engineFor(c: LocalCtx, flag?: string, saved?: EngineName): Engine | string {
  const probe = c.probe ?? c.run;
  const capture: Capture = c.capture ?? (probe ? (argv, env) => ({ code: probe(argv, env), out: '', err: '' }) : captureRun);
  const r = detectEngine({ env: c.env ?? process.env, platform: c.platform ?? process.platform, home: c.home ?? homedir(), capture, ...(flag !== undefined ? { flag } : {}), ...(saved ? { saved } : {}) });
  return 'error' in r ? r.error : r;
}

/** The engine shape of a dry run: Podman when it is asked for, without asking it anything. */
function dryShape(c: LocalCtx, flag?: string, saved?: EngineName): EngineShape | undefined {
  return dryEngine(c, flag, saved).startsWith('podman') ? { name: 'podman', rootless: true } : undefined;
}

/** The engine the dry run would name, without asking anything. */
function dryEngine(c: LocalCtx, flag?: string, saved?: EngineName): string {
  const w = wantedEngine({ ...(flag !== undefined ? { flag } : {}), env: c.env ?? process.env, ...(saved ? { saved } : {}) });
  return typeof w !== 'string' && w.want === 'podman' ? 'podman compose' : 'docker compose';
}

function ids(c: LocalCtx): { uid: number; gid: number } {
  const u = userInfo();
  return {
    uid: c.uid ?? (typeof process.getuid === 'function' ? process.getuid() : u.uid),
    gid: c.gid ?? (typeof process.getgid === 'function' ? process.getgid() : u.gid),
  };
}

export async function localUp(args: string[], c: LocalCtx): Promise<number> {
  const env = c.env ?? process.env, home = c.home ?? homedir(), cwd = c.cwd ?? process.cwd(), run = c.run ?? runInherit;
  const at = (c.now?.() ?? new Date()).toISOString().slice(0, 10);
  if (args.includes('-h') || args.includes('--help')) { c.io.out(LOCAL_HELP); return 0; }
  const f = upFlags(args, env, home);
  if (typeof f === 'string') { c.io.err(`dop local up: ${f}\n\n${LOCAL_HELP}`); return 2; }
  const platform = c.platform ?? process.platform;
  const source = f.mode === 'source' || (f.mode !== 'release' && (f.files.length > 0 || isCheckout(cwd)));
  const plan = () => mountPlan({ root: f.root, home: f.home }, { ...(f.only ? { only: f.only } : {}), extra: f.extra, platform });
  const { uid, gid } = ids(c);
  const prev0 = loadSettings(localDir(env, home));
  if (f.native || (prev0.native && !f.container && !source)) return nativeUp(f, c);
  if (f.container && prev0.native) {
    const r = await stopNative(prev0.native, nativePaths(localDir(env, home)), nctx(c));
    if (r.stopped) c.io.out(`stopped the native core (${r.how}): back to the container way; its data stays in ${nativePaths(localDir(env, home)).data}`);
    const s1 = { ...prev0 }; delete s1.native;
    mkdirSync(localDir(env, home), { recursive: true, mode: 0o700 });
    writeFileSync(join(localDir(env, home), 'settings.json'), JSON.stringify(s1, null, 2) + '\n', { mode: 0o600 });
  }

  if (source) {
    const given = f.files.length ? f.files : ['compose.yaml'];
    const missing = given.find((x) => !existsSync(resolve(cwd, x)));
    if (missing) { c.io.err(`no ${missing} here: run up in the folder of dop's compose file, give -f <file> (more than once for compose.workers.yaml and others), or leave the checkout to run the released images`); return 2; }
    if (f.soloOwner !== undefined || f.noAuth !== undefined || f.port !== undefined) { c.io.err('dop local up: --solo-owner, --no-auth and --port are for the release way; in a checkout put them in compose.override.yaml (DOP_SOLO_OWNER under services.core.environment) or give -f compose.no-auth.yaml'); return 2; }
    const compose = resolve(cwd, given[0]!);
    const files = given.flatMap((x) => ['-f', resolve(cwd, x)]);
    // as plain docker compose does: compose.override.yaml of the checkout, when no -f names the files
    if (!f.files.length && existsSync(join(cwd, 'compose.override.yaml'))) files.push('-f', join(cwd, 'compose.override.yaml'));
    if (f.dry) {
      if (f.discover) c.io.out(discoverOverride({ home: f.home, uid, gid, mounts: plan(), at, platform, build: true, engine: dryShape(c, f.engine) }));
      else c.io.out(`${dryEngine(c, f.engine)} ${files.join(' ')} up -d${f.build ? ' --build' : ''}`);
      return 0;
    }
    const e = engineFor(c, f.engine);
    if (typeof e === 'string') { c.io.err(`dop local up: ${e}`); return 1; }
    if (e.name !== 'docker') c.io.out(`engine: ${e.label}`);
    if (f.discover) {
      const mounts = plan();
      const out = join(dirname(compose), 'compose.discover.yaml');
      writeFileSync(out, discoverOverride({ home: f.home, uid, gid, mounts, at, platform, build: true, engine: e }), { mode: 0o644 });
      c.io.out(`wrote ${out}: ${mounts.length} path${mounts.length === 1 ? '' : 's'} read-only into the host helper (dop discover --print lists them)`);
      files.push('-f', out);
    }
    return run([...e.compose, ...files, 'up', '-d', ...(f.discover || f.build ? ['--build'] : [])], e.composeEnv);
  }

  if (f.helperSocket !== undefined && source) { c.io.err('dop local up --helper-socket: for the release way; in a checkout set DOP_PERSON_HELPER and the mount in compose.override.yaml (docs/cli-credentials.md)'); return 2; }
  if (f.build) { c.io.err('dop local up --build: building needs a checkout of the repository (run it there); the release way pulls the images'); return 2; }
  const dir = localDir(env, home);
  const prev = loadSettings(dir);
  const settings: LocalSettings = { ...prev };
  if (f.soloOwner !== undefined) { if (f.soloOwner) settings.soloOwner = f.soloOwner; else delete settings.soloOwner; }
  if (f.noAuth !== undefined) { if (f.noAuth) settings.noAuth = true; else delete settings.noAuth; }
  if (f.port !== undefined) settings.port = f.port;
  const images = releaseImages(env, VERSION, prev.pin);
  const composeFor = () => releaseCompose({ image: images.core, version: VERSION, settings, at });
  const discoverFor = (engine: EngineShape | undefined) => (f.discover ? discoverOverride({ home: f.home, uid, gid, mounts: plan(), at, platform, image: images.hostHelper, ...(engine ? { engine } : {}) }) : undefined);
  if (f.dry) {
    settings.store = 'kurwa';
    const compose = composeFor();
    const d = discoverFor(dryShape(c, f.engine, prev.engine));
    c.io.out(`# ${dryEngine(c, f.engine, prev.engine)}`);
    c.io.out(`# ${join(dir, 'compose.yaml')}\n${compose}`);
    if (d) c.io.out(`# ${join(dir, 'compose.discover.yaml')}\n${d}`);
    if (f.helperSocket) c.io.out(`# ${join(dir, 'compose.helper.yaml')}\n${helperSocketOverride({ socket: f.helperSocket, gid, at, ...(dryShape(c, f.engine, prev.engine) ? { engine: dryShape(c, f.engine, prev.engine)! } : {}) })}`);
    return 0;
  }
  const e = engineFor(c, f.engine, prev.engine);
  if (typeof e === 'string') { c.io.err(`dop local up: ${e}`); return 1; }
  {
    // data from before the embedded store stays where it is, and this start is an empty one: said once
    const probe = c.probe ?? c.run;
    const capture: Capture = c.capture ?? (probe ? (argv, e2) => ({ code: probe(argv, e2), out: '', err: '' }) : captureRun);
    const have = storeOfVolumes(e.cli, capture, e.composeEnv, prev.store);
    if (have === 'unknown') { c.io.err(`dop local up: ${e.cli} volume ls failed, so dop cannot tell whether there is data already, and in which store. Nothing changed.`); return 1; }
    settings.store = 'kurwa';
    if (!have) delete settings.hadSqlite;
    else if (have === 'sqlite') { settings.hadSqlite = true; c.io.err(freshNote('volume dop_data, <profile>/state.db')); }
    // compose does not make an external volume
    if (capture([e.cli, 'volume', 'inspect', 'dop_backups'], e.composeEnv).code !== 0) {
      const made = capture([e.cli, 'volume', 'create', 'dop_backups'], e.composeEnv);
      if (made.code !== 0) { c.io.err(`dop local up: the volume of the backups cannot be made (${e.cli} volume create dop_backups): ${made.err.trim().slice(0, 200)}. Nothing changed.`); return 1; }
    }
  }
  const compose = composeFor();
  settings.engine = e.name;
  const discover = discoverFor(e);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'compose.yaml'), compose, { mode: 0o644 });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  const disc = join(dir, 'compose.discover.yaml');
  const helperFile = join(dir, 'compose.helper.yaml');
  const credsFile = join(dir, 'compose.creds.yaml');
  if (f.credsFile === '') { delete settings.credsFile; writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 }); if (existsSync(credsFile)) { unlinkSync(credsFile); c.io.out(`removed ${credsFile}: no credentials file any more`); } }
  else if (f.credsFile !== undefined) {
    let st;
    try { st = statSync(f.credsFile); } catch { c.io.err(`dop local up --creds-file: ${f.credsFile} is not there (dop connect --export ${f.credsFile} writes it)`); return 2; }
    writeFileSync(credsFile, credsFileOverride({ file: f.credsFile, gid: st.gid, at, engine: e }), { mode: 0o644 });
    settings.credsFile = f.credsFile;
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
    c.io.out(`wrote ${credsFile}: ${f.credsFile} read-only into core; dop starts locked: enter the file's password in the Inbox`);
    if ((st.mode & 0o040) === 0 && (e.name === 'podman' || st.uid !== 1000)) c.io.err(`note: core's user in the container reads the file through its group: chmod 640 ${f.credsFile} (its group ${st.gid} is added to core)`);
  }
  if (f.helperSocket === '') { if (existsSync(helperFile)) { unlinkSync(helperFile); c.io.out(`removed ${helperFile}: no person's helper any more`); } }
  else if (f.helperSocket !== undefined) {
    let sgid = gid;
    try { sgid = statSync(dirname(f.helperSocket)).gid; } catch { c.io.err(`dop local up --helper-socket: ${dirname(f.helperSocket)} is not there: the person creates it, shared with your group (docs/cli-credentials.md)`); return 2; }
    writeFileSync(helperFile, helperSocketOverride({ socket: f.helperSocket, gid: sgid, at, engine: e }), { mode: 0o644 });
    c.io.out(`wrote ${helperFile}: core reaches the helper at ${f.helperSocket} (group ${sgid}); the person runs dop helper there, then dop connect`);
  }
  if (discover) {
    writeFileSync(disc, discover, { mode: 0o644 });
    const n = (discover.match(/:ro"$/gm) ?? []).length;
    c.io.out(`wrote ${disc}: ${n} path${n === 1 ? '' : 's'} read-only into the host helper (dop discover --print lists them)`);
  } else if (existsSync(disc)) {
    c.io.out(`using ${disc} from an earlier up --discover (delete it to run without the host helper)`);
    // written for the other engine: the helper's socket would not be shared (Podman) or keeps a needless label
    if ((e.name === 'podman') !== readFileSync(disc, 'utf8').includes('/run/dop-host:z')) c.io.err(`note: ${disc} was written for ${e.name === 'podman' ? 'Docker' : 'Podman'}: run dop local up --discover again to write it for ${e.name === 'podman' ? 'Podman' : 'Docker'}`);
  }
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.DOP_MODEL) c.io.err('note: CLAUDE_CODE_OAUTH_TOKEN is not set: dop starts, but works no task until it has Claude (claude setup-token, export it, dop local up again)');
  // the one hint of a plain up: how the person's own sign-ins reach this dop
  if (!f.discover && f.credsFile === undefined && f.helperSocket === undefined && !settings.credsFile && !existsSync(disc) && !existsSync(helperFile)) {
    c.io.out(upHint({ engine: e.name, service: c.service ?? serviceUser(env), user: userName(env), full: !!c.full }));
  }
  c.io.out(`dop ${VERSION}: ${images.core}${discover || existsSync(disc) ? `, ${images.hostHelper}` : ''}`);
  c.io.out(`engine: ${e.label}`);
  const code = run([...e.compose, '--project-directory', dir, ...releaseFiles(dir).flatMap((p) => ['-f', p]), 'up', '-d', '--pull', f.pull ? 'always' : 'missing'], e.composeEnv);
  if (code !== 0 || !f.wait) return code;
  const url = `http://127.0.0.1:${settings.port ?? 8770}`;
  const ready = c.ready ?? defaultReady, sleep = c.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const until = Date.now() + (c.waitMs ?? 120_000);
  for (;;) {
    if (await ready(`${url}/api/session`)) break;
    if (Date.now() >= until) { c.io.err(`dop did not answer on ${url} yet: dop local logs core`); return 1; }
    await sleep(1000);
  }
  c.io.out(`dop is up: ${url}`);
  c.io.out(`store: the embedded store, a backup every day in the volume dop_backups. Keep a copy of the key of your stored connections in a password manager, it is in no backup: ${e.cli} exec dop-core-1 cat /op/key/connections.key (there once a connection is stored)`);
  if (settings.noAuth) c.io.out('no sign-in (--no-auth): anyone on this machine who opens it acts as "local"');
  else {
    c.io.out(`first time: dop local admin api user add ${settings.soloOwner ?? '<you>'} --roles platform-lead   (prints an otpauth:// link once, for your authenticator app)`);
    if (!settings.soloOwner) c.io.out('alone on it? dop local up --solo-owner <you> lets you approve your own changes');
  }
  c.io.out('check: dop local admin doctor · stop: dop local down');
  return 0;
}

/** The compose files the other subcommands use: the checkout's when run in one, else dop's own folder. */
function composeArgs(c: LocalCtx, args: string[]): { files: string[]; rest: string[]; engine?: string; saved?: EngineName } | string {
  const env = c.env ?? process.env, cwd = c.cwd ?? process.cwd();
  const rest: string[] = [];
  const given: string[] = [];
  let mode: 'source' | 'release' | undefined;
  let engine: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // --file only: -f is logs' own (follow)
    if (rest.length === 0 && a === '--file') { const v = args[++i]; if (!v) return `${a} needs a value`; given.push(v); }
    else if (rest.length === 0 && a === '--source') mode = 'source';
    else if (rest.length === 0 && a === '--release') mode = 'release';
    else if (rest.length === 0 && a === '--engine') { const v = args[++i]; if (!v) return `${a} needs a value`; engine = v; }
    else rest.push(a);
  }
  if (mode === 'source' || (mode !== 'release' && (given.length || isCheckout(cwd)))) {
    const fs = given.length ? given.map((x) => resolve(cwd, x)) : [resolve(cwd, 'compose.yaml')];
    if (!given.length) for (const x of ['compose.override.yaml', 'compose.discover.yaml']) if (existsSync(join(cwd, x))) fs.push(join(cwd, x));
    return { files: fs.flatMap((p) => ['-f', p]), rest, ...(engine !== undefined ? { engine } : {}) };
  }
  const dir = localDir(env, c.home ?? homedir());
  const files = releaseFiles(dir);
  if (!files.length) return 'dop is not set up on this machine yet: dop local up';
  const saved = loadSettings(dir).engine;
  return { files: ['--project-directory', dir, ...files.flatMap((p) => ['-f', p])], rest, ...(engine !== undefined ? { engine } : {}), ...(saved ? { saved } : {}) };
}

export async function local(args: string[], c: LocalCtx): Promise<number> {
  const [sub, ...rest] = args;
  const run = c.run ?? runInherit;
  const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
  const compose = (extra: (r: string[]) => string[] | string): number => {
    const ca = composeArgs(c, rest);
    if (typeof ca === 'string') { c.io.err(ca); return 1; }
    const e = extra(ca.rest);
    if (typeof e === 'string') { c.io.err(e); return 2; }
    const en = engineFor(c, ca.engine, ca.saved);
    if (typeof en === 'string') { c.io.err(`dop local ${sub}: ${en}`); return 1; }
    return run([...en.compose, ...ca.files, ...e], en.composeEnv);
  };
  const nat = loadSettings(localDir(c.env ?? process.env, c.home ?? homedir())).native;
  if (nat && !isCheckout(c.cwd ?? process.cwd()) && ['down', 'status', 'ps', 'logs', 'admin', 'run'].includes(sub ?? '')) return nativeSub(sub!, rest, nat, c);
  switch (sub) {
    case 'up': return localUp(rest, c);
    case 'status': return compose(() => ['ps']);
    case 'down': return compose((r) => (r.every((x) => x === '-v' || x === '--volumes') ? ['down', ...r] : `dop local down: [-v] only (got ${r.join(' ')})`));
    case 'ps': return compose((r) => ['ps', ...r]);
    case 'logs': return compose((r) => ['logs', ...r]);
    case 'admin': return compose((r) => (r.length ? ['run', ...(tty ? [] : ['-T']), '--rm', 'core', 'admin', ...r] : 'dop local admin <command>: e.g. doctor, api user add <you> --roles platform-lead'));
    case 'run': return compose((r) => (r.length ? ['run', ...(tty ? [] : ['-T']), '--rm', 'core', ...r] : 'dop local run <dop command>: e.g. task new PLAT-1 "Check the cluster"'));
    case 'compose': return compose((r) => r);
    case 'dir': c.io.out(localDir(c.env ?? process.env, c.home ?? homedir())); return 0;
    case 'update': { const { localUpdate } = await import('./update.js'); return localUpdate(rest, c); }
    case undefined: case 'help': case '--help': case '-h': c.io.out(LOCAL_HELP); return sub === undefined ? 2 : 0;
    default: c.io.err(`unknown command "dop local ${sub}"\n\n${LOCAL_HELP}`); return 2;
  }
}

/**
 * `dop discover` (the scan) where only the client binary is: the scan runs in the core image of this release, with
 * nothing but the paths `up --discover` would mount, read-only, as your own user, without network.
 */
export function discoverInImage(o: { home: string; mounts: Mount[]; uid: number; gid: number; image: string; json: boolean; only?: string[]; cli?: string; engine?: EngineShape; platform?: NodeJS.Platform }): string[] {
  const sh = engineShape(o.engine, o.platform ?? process.platform, o.uid, o.gid);
  return [
    o.cli ?? 'docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    ...(sh.labelOff ? ['--security-opt', 'label=disable'] : []),
    '--user', `${sh.uid}:${sh.gid}`, '--tmpfs', '/tmp', '-e', 'HOME=/tmp',
    ...o.mounts.flatMap((m) => ['-v', `${m.host}:${m.container}:ro`]),
    o.image, 'discover', '--root', '/host/root', '--home', o.home, ...(o.json ? ['--json'] : []), ...(o.only ? ['--paths', o.only.join(',')] : []),
  ];
}

/**
 * The scan in dop's image as JSON, kept instead of printed (`dop discover --send`): the same container as clientScan
 * (no network, read-only, only the known config files, your own user), its output parsed here.
 */
export function clientScanJson(o: { home: string; only?: string[]; extra: string[] }, c: LocalCtx & { grab?: (argv: string[]) => { code: number; out: string; err: string } }): { code: number; scan?: unknown; err?: string } {
  const { uid, gid } = ids(c);
  const mounts = mountPlan({ root: '', home: o.home }, { ...(o.only ? { only: o.only } : {}), extra: o.extra, platform: c.platform ?? process.platform });
  if (!mounts.length) return { code: 0, scan: { at: Date.now(), home: o.home, paths: [], findings: [], problems: [] } };
  const e = engineFor(c, undefined, loadSettings(localDir(c.env ?? process.env, c.home ?? homedir())).engine);
  if (typeof e === 'string') return { code: 1, err: `dop discover runs its scan in the dop image, and needs Docker or Podman for it: ${e}` };
  const argv = discoverInImage({ home: o.home, mounts, uid, gid, image: releaseImages(c.env ?? process.env).core, json: true, cli: e.cli, engine: e, platform: c.platform ?? process.platform, ...(o.only ? { only: o.only } : {}) });
  // the first run may pull the image: minutes, not the 30 s of a probe
  const grab = c.grab ?? ((a: string[]) => { const r = spawnSync(a[0]!, a.slice(1), { encoding: 'utf8', timeout: 600_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }); return { code: r.status ?? 1, out: r.stdout ?? '', err: r.error?.message ?? '' }; });
  const r = grab(argv);
  if (r.code !== 0) return { code: r.code || 1, err: `the scan did not finish (exit ${r.code})${r.err ? `: ${r.err}` : ''}` };
  try { return { code: 0, scan: JSON.parse(r.out) }; } catch { return { code: 1, err: 'the scan did not come out as JSON' }; }
}

export function clientScan(o: { home: string; json: boolean; only?: string[]; extra: string[] }, c: LocalCtx): number {
  const run = c.run ?? runInherit;
  const { uid, gid } = ids(c);
  const mounts = mountPlan({ root: '', home: o.home }, { ...(o.only ? { only: o.only } : {}), extra: o.extra, platform: c.platform ?? process.platform });
  if (!mounts.length) { c.io.out('Nothing found in the known config files.'); return 0; }
  const e = engineFor(c, undefined, loadSettings(localDir(c.env ?? process.env, c.home ?? homedir())).engine);
  if (typeof e === 'string') { c.io.err(`dop discover runs its scan in the dop image, and needs Docker or Podman for it (or use dop discover --print, no engine needed): ${e}`); return 1; }
  return run(discoverInImage({ home: o.home, mounts, uid, gid, image: releaseImages(c.env ?? process.env).core, json: o.json, cli: e.cli, engine: e, platform: c.platform ?? process.platform, ...(o.only ? { only: o.only } : {}) }));
}

/** Is this user a service account (dop's own user, not a person): the words of the hint. */
export function serviceUser(env: Env = process.env): boolean {
  const user = userName(env), home = env.HOME ?? '';
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  return env.DOP_SERVICE_USER === '1' || /^(dop|devops-operator|_?dop-.*|nobody|daemon|www-data)$/.test(user) || /^(\/nonexistent|\/var\/lib\/|\/srv\/|\/opt\/|\/run\/)/.test(home) || (process.platform === 'linux' && uid !== undefined && uid > 0 && uid < 1000);
}
export function userName(env: Env = process.env): string { try { return userInfo().username || env.USER || 'you'; } catch { return env.USER ?? 'you'; } }

export function nctx(c: LocalCtx): NativeCtx {
  const { uid } = ids(c);
  return { out: c.io.out, err: c.io.err, platform: c.platform ?? process.platform, home: c.home ?? homedir(), uid, ...(c.nativeCtx ?? {}) };
}

/** The settings of the native way, from the flags of this up and the ones kept from before. */
function nativeSettingsOf(f: UpFlags, prev: NativeSettings | undefined): Omit<NativeSettings, 'version' | 'self'> {
  const s: Omit<NativeSettings, 'version' | 'self'> = { ...(prev ?? {}) };
  delete (s as Partial<NativeSettings>).version; delete (s as Partial<NativeSettings>).self;
  if (f.dirs.length) s.dirs = f.dirs;
  if (f.wholeHome !== undefined) { if (f.wholeHome) s.wholeHome = true; else { delete s.wholeHome; delete s.wholeHomeRw; } }
  if (f.wholeHomeRw.length) s.wholeHomeRw = f.wholeHomeRw;
  if (f.outsideHome) s.outsideHome = true;
  if (f.credsFile === '') delete s.credsFile; else if (f.credsFile !== undefined) s.credsFile = f.credsFile;
  return s;
}

/** `dop local up --native` (native-kit.ts): core as a process of this user. */
async function nativeUp(f: UpFlags, c: LocalCtx): Promise<number> {
  const env = c.env ?? process.env, home = c.home ?? homedir(), platform = c.platform ?? process.platform;
  if (!c.full) {
    c.io.err(`dop local up --native runs dop's core as a process of yours, and this is the client build, which has no core. Install the full dop (${FULL_INSTALL_CMD}; or a checkout with npm ci && npm run build) and run dop local up --native with it; or run dop local up for the container way.`);
    return 2;
  }
  if (platform !== 'linux' && platform !== 'darwin') { c.io.err('dop local up --native: macOS and Linux only'); return 2; }
  const { uid } = ids(c);
  if (uid === 0) { c.io.err('dop local up --native: not as root (and not with sudo): core runs as you, or as a dedicated user of its own'); return 2; }
  const dir = localDir(env, home), paths = nativePaths(dir), n = nctx(c);
  const prev = loadSettings(dir);
  const settings: LocalSettings = { ...prev };
  if (f.soloOwner !== undefined) { if (f.soloOwner) settings.soloOwner = f.soloOwner; else delete settings.soloOwner; }
  if (f.noAuth !== undefined) { if (f.noAuth) settings.noAuth = true; else delete settings.noAuth; }
  if (f.port !== undefined) settings.port = f.port;
  const module = env.DOP_KURWA_ADDON ? resolve(env.DOP_KURWA_ADDON) : undefined;
  if (!module && c.full.root && !existsSync(join(c.full.root, 'node_modules', '@kurwa', 'core'))) {
    c.io.err(`dop local up: this dop came without the store module (a checkout: node hack/fetch-store-module.mjs ${platform}-${process.arch} node_modules; else ${FULL_INSTALL_CMD})`);
    return 2;
  }
  if (storeOf(paths.data) === 'sqlite') c.io.err(freshNote(join(paths.data, '<profile>', 'state.db')));
  const backups = join(dir, 'backups');
  const ns = nativeSettingsOf(f, prev.native);
  ns.store = 'kurwa';
  // the folders: each checked now (inside your home, yours, not the home itself); a refused one stops here
  const problems = (ns.dirs ?? []).map((d) => c.full!.dirProblem?.(d.replace(/:rw$/, ''), { home, uid, ...(ns.outsideHome ? { outside: true } : {}) })).filter((x): x is string => !!x);
  if (problems.length) { for (const p of problems) c.io.err(`dop local up --native --workspace-dir: ${p}`); return 2; }
  if (ns.credsFile && !existsSync(ns.credsFile)) { c.io.err(`dop local up --creds-file: ${ns.credsFile} is not there (dop connect --export ${ns.credsFile} writes it)`); return 2; }
  const probe = c.probe ?? c.run;
  const capture: Capture = c.capture ?? (probe ? (argv, e2) => ({ code: probe(argv, e2), out: '', err: '' }) : captureRun);
  const we = workerEngine({ env, platform, home, capture, ...(f.engine !== undefined ? { flag: f.engine } : {}), ...(prev.engine ? { saved: prev.engine } : {}) });
  const engine = 'error' in we ? undefined : we;
  if (engine) settings.engine = engine.name;
  const port = settings.port ?? 8770;
  let self = c.full.self, app: string | undefined;
  if (c.full.root && !f.dry) { try { app = snapshot(c.full.root, paths.apps, c.full.version); self = selfIn(c.full.self, app); } catch (e) { c.io.err(`note: no copy of the full dop for dop local update to go back to (${(e as Error).message.slice(0, 160)}); it runs in place`); } }
  const toolbox = releaseImages(env, c.full.version).toolbox;
  const coreEnv = nativeEnv({ paths, home, store: { backups, ...(module ? { module } : {}) }, ...(settings.soloOwner ? { soloOwner: settings.soloOwner } : {}), ...(engine ? { engine } : { engineProblem: 'error' in we ? we.error : undefined }), toolbox, dirs: ns.dirs ?? [], ...(ns.wholeHome ? { wholeHome: true, wholeHomeRw: ns.wholeHomeRw ?? [] } : {}), ...(ns.outsideHome ? { outsideHome: true } : {}), ...(ns.credsFile ? { credsFile: ns.credsFile } : {}) });
  const argv = nativeArgv(self, { paths, port, ...(settings.noAuth ? { noAuth: true } : {}), ...(env.DOP_MODEL ? { model: env.DOP_MODEL } : {}) });
  if (f.dry) { c.io.out(`# native core: ${argv.join(' ')}`); for (const [k, v] of Object.entries(coreEnv)) c.io.out(`${k}=${v}`); return 0; }

  if (!prev.native?.warned) {
    c.io.err(`warning: ${NATIVE_WARNING}.`);
    c.io.err('Agents\' commands still run only in toolbox containers of your own engine (rootless Podman first, else Docker), never on this machine; without an engine sandbox agents are off and chat agents still work.');
  }
  if (engine) { c.io.out(`workers: ${engine.label}`); if (engine.warn) c.io.err(`note: ${engine.warn}`); }
  else c.io.err(`note: sandbox agents are off: ${'error' in we ? we.error : 'no container engine'}`);
  if (ns.wholeHome) c.io.err(`warning: --whole-home: the whole home ${home} (its sign-ins too) goes read-only into each worker; the Inbox and Health show what agents get. Use it for a dedicated dop user only${(platform === 'linux' && uid === 1000) || (platform === 'darwin' && uid === 501) ? `: uid ${uid} is usually the first user of this machine, often the person's own` : ''}.`);

  const running = nativePid(paths, n);
  if (running !== undefined || prev.native?.installed) { const r = await stopNative(prev.native, paths, n); if (r.stopped) c.io.out(`stopped the native core that ran (${r.how})`); }
  prepareFolders(paths);
  const native: NativeSettings = { ...ns, version: c.full.version, self, ...(app ? { app } : {}), warned: true,
    ...(prev.native && prev.native.version !== c.full.version ? { previous: { version: prev.native.version, self: prev.native.self, ...(prev.native.app ? { app: prev.native.app } : {}) } } : {}) };
  if (f.uninstall && prev.native?.installed) { const r = installUnit({ platform, argv, env: coreEnv, paths, home, uid, remove: true }, n); delete native.installed; c.io.out(`removed ${r.path}: core no longer starts with your session`); }
  if (f.install) {
    const r = installUnit({ platform, argv, env: coreEnv, paths, home, uid }, n);
    if (!r.ok) { c.io.err(`dop local up --native --install: ${r.why}`); return 1; }
    native.installed = platform === 'darwin' ? 'launchd' : 'systemd';
    c.io.out(`installed ${r.path}: core starts with your session${platform === 'linux' ? ' (CLAUDE_CODE_OAUTH_TOKEN: put it in ~/.config/dop/claude.env, mode 600)' : ''}`);
  }
  settings.native = native;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  if (native.app) pruneApps(paths.apps, [native.app, ...(native.previous?.app ? [native.previous.app] : [])]);
  const st = startNative(native, { paths, argv, env: coreEnv }, n);
  if (!st.ok) { c.io.err(`dop local up --native: ${st.why}`); return 1; }
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.DOP_MODEL && !native.installed) c.io.err('note: CLAUDE_CODE_OAUTH_TOKEN is not set: dop starts, but works no task until it has Claude (claude setup-token, export it, dop local up --native again)');
  if (!f.wait) return 0;
  const url = `http://127.0.0.1:${port}`;
  const ready = c.ready ?? defaultReady, sleep = c.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const until = Date.now() + (c.waitMs ?? 120_000);
  for (;;) {
    if (await ready(`${url}/api/session`)) break;
    if (Date.now() >= until) { c.io.err(`dop did not answer on ${url} yet: dop local logs`); return 1; }
    await sleep(1000);
  }
  c.io.out(`dop is up (native${st.pid ? `, pid ${st.pid}` : ''}): ${url}`);
  c.io.out(`  store: the embedded store, a backup every day in ${backups}. Keep a copy of the key ${paths.key} in a password manager, it is in no backup: without it the connections you store cannot be opened`);
  for (const d of ns.dirs ?? []) c.io.out(`  local folder ${d.replace(/:rw$/, '')}: ${d.endsWith(':rw') ? 'read-write' : 'read-only'} in each worker`);
  if (ns.credsFile) c.io.out(`  credentials file ${ns.credsFile}: locked until a person enters its password in the Inbox`);
  if (settings.noAuth) c.io.out('no sign-in (--no-auth): anyone on this machine who opens it acts as "local"');
  else c.io.out(`first time: dop local admin api user add ${settings.soloOwner ?? '<you>'} --roles platform-lead   (prints an otpauth:// link once)`);
  c.io.out('check: dop local status · log: dop local logs · stop: dop local down');
  return 0;
}

/** down, status, ps, logs of the native way. */
async function nativeSub(sub: string, rest: string[], nat: NativeSettings, c: LocalCtx): Promise<number> {
  const env = c.env ?? process.env, home = c.home ?? homedir();
  const dir = localDir(env, home), paths = nativePaths(dir), n = nctx(c);
  if (sub === 'down') {
    if (!rest.every((x) => x === '-v' || x === '--volumes')) { c.io.err(`dop local down: [-v] only (got ${rest.join(' ')})`); return 2; }
    const r = await stopNative(nat, paths, n);
    c.io.out(r.stopped ? `stopped the native core (${r.how})` : 'the native core was not running');
    if (rest.length) { rmSync(paths.data, { recursive: true, force: true }); rmSync(dirname(paths.key), { recursive: true, force: true }); c.io.out(`deleted its data and the stored key (${paths.data}, ${dirname(paths.key)})`); }
    return 0;
  }
  if (sub === 'logs') return nativeLogs(paths, rest.includes('-f') || rest.includes('--follow'), n);
  if (sub === 'admin' || sub === 'run') {
    // the command with the full dop core runs, on the native data folder (core may keep running: as in the container way)
    if (!rest.length) { c.io.err(`dop local ${sub} <command>: e.g. ${sub === 'admin' ? 'doctor, api user add <you> --roles platform-lead' : 'task new PLAT-1 "Check the cluster"'}`); return 2; }
    let e: Record<string, string> = {};
    try { e = parseEnvFile(readFileSync(paths.env, 'utf8')); } catch { /* not started yet */ }
    const argv = [...nat.self, ...(sub === 'admin' ? ['admin'] : []), ...rest, '--data', paths.data, '--agents', paths.agents];
    return (c.run ?? runInherit)(argv, e);
  }
  // status, ps
  const port = loadSettings(dir).port ?? 8770, url = `http://127.0.0.1:${port}`;
  const pid = nativePid(paths, n);
  const answers = await (c.ready ?? defaultReady)(`${url}/api/session`);
  if (pid === undefined && !answers) { c.io.out(`native core: not running (dop ${nat.version}${nat.installed ? `, ${nat.installed} unit installed` : ''}): dop local up`); return 3; }
  c.io.out(`native core: ${answers ? 'running' : 'starting (does not answer yet)'}${pid !== undefined ? `, pid ${pid}` : nat.installed ? ` (${nat.installed})` : ''}, dop ${nat.version}, ${url}`);
  c.io.out(`  data ${paths.data} · log ${paths.log}${nat.app ? ` · runs ${nat.app}` : ''}`);
  return answers ? 0 : 1;
}
