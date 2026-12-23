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
 * Node's own modules and core's dependency-free discover-paths only: the client binary carries this file.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mountPlan, type Mount } from '@devops-operator/core/discover-paths';
import { VERSION } from './tui/remote.js';

export interface LocalIo { out(s: string): void; err(s: string): void }
/** Runs a command with the terminal attached; returns its exit code. */
export type Runner = (argv: string[]) => number;
export const runInherit: Runner = (argv) => spawnSync(argv[0]!, argv.slice(1), { stdio: 'inherit' }).status ?? 1;
/** The same without output: is Docker there. */
export const runQuiet: Runner = (argv) => { const r = spawnSync(argv[0]!, argv.slice(1), { stdio: 'ignore' }); return r.error ? 127 : r.status ?? 1; };

/** Where the released images are: public, anonymous pull, amd64 and arm64. DOP_REGISTRY replaces it. */
export const RELEASE_REGISTRY = 'ghcr.io/aivandrago';
export const IMAGE_NAMES = { core: 'dop', hostHelper: 'dop-host-helper', toolbox: 'dop-toolbox' } as const;

export interface Env { [k: string]: string | undefined }

/** The images of this release (each can be replaced: DOP_IMAGE, DOP_HOST_HELPER_IMAGE, DOP_TOOLBOX). */
export function releaseImages(env: Env = process.env, version = VERSION): { core: string; hostHelper: string; toolbox: string } {
  const reg = (env.DOP_REGISTRY?.trim() || RELEASE_REGISTRY).replace(/\/+$/, '');
  const tag = env.DOP_IMAGE_TAG?.trim() || version;
  return {
    core: env.DOP_IMAGE?.trim() || `${reg}/${IMAGE_NAMES.core}:${tag}`,
    hostHelper: env.DOP_HOST_HELPER_IMAGE?.trim() || `${reg}/${IMAGE_NAMES.hostHelper}:${tag}`,
    toolbox: env.DOP_TOOLBOX?.trim() || `${reg}/${IMAGE_NAMES.toolbox}:${tag}`,
  };
}

/** dop's own folder for the compose files of the release way. */
export function localDir(env: Env = process.env, home = homedir()): string {
  if (env.DOP_LOCAL_DIR?.trim()) return resolve(env.DOP_LOCAL_DIR.trim());
  const data = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
  return join(data, 'dop', 'local');
}

/** Settings kept between runs of `local up` (in settings.json of the folder). */
export interface LocalSettings { soloOwner?: string; noAuth?: boolean; port?: number }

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
    '      DOP_TOKEN: ${DOP_TOKEN:-}',
    '      DOP_TOKEN_NAME: ${DOP_TOKEN_NAME:-admin}',
    '      DOP_TOKEN_ROLES: ${DOP_TOKEN_ROLES:-}',
    `      DOP_SOLO_OWNER: ${q(s.soloOwner ?? '')}`,
    '    ports:',
    `      - "127.0.0.1:${s.port ?? 8770}:8770"   # this machine only`,
    '    volumes:',
    '      - data:/op/data   # state.db, config.db, sign-in files',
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
    '',
  ].join('\n');
}

/**
 * The compose override of `up --discover`: the host helper as the person's own user, their files read-only. `image`
 * names the helper's image; `build` (the source way) builds it from the checkout instead.
 */
export function discoverOverride(o: { home: string; uid: number; gid: number; mounts: { host: string; container: string }[]; at: string; platform: NodeJS.Platform; image?: string; build?: boolean }): string {
  const image = o.image ?? 'dop-host-helper:latest';
  const lines = [
    `# made by \`dop local up --discover\` on ${o.at} (docs/discover.md). Your config files, read-only, for the host helper only:`,
    '# core never mounts them, and dop keeps no secret of them. Re-run up --discover to change the list; delete this file to stop.',
    'services:',
    '  core:',
    '    environment:',
    '      DOP_HOST_HELPER: unix:///run/dop-host/helper.sock',
    `    group_add: [${q(String(o.gid))}]`,
    '    volumes:',
    '      - dop-host:/run/dop-host',
    '    depends_on: [host-helper]',
    '  host-helper:',
    `    image: \${DOP_HOST_HELPER_IMAGE:-${image}}`,
    ...(o.build ? ['    build: { context: ., dockerfile: images/host-helper/Dockerfile }'] : []),
    `    command: ["--listen", "/run/dop-host/helper.sock", "--root", "/host/root", "--home", ${q(o.home)}]`,
    `    user: ${q(`${o.uid}:${o.gid}`)}             # your own user: files of mode 600 stay readable${o.platform === 'darwin' ? ' (Docker Desktop shares /Users)' : ''}`,
    '    read_only: true',
    '    tmpfs: [/tmp]',
    '    cap_drop: [ALL]',
    '    security_opt: ["no-new-privileges:true"]',
    '    environment:',
    `      HOME: ${q(`/host/root${o.home}`)}`,
    '      CLOUDSDK_CORE_DISABLE_PROMPTS: "1"',
    '      GH_PROMPT_DISABLED: "1"',
    '    restart: unless-stopped',
    '    volumes:',
    '      - dop-host:/run/dop-host',
    ...o.mounts.map((m) => `      - ${q(`${m.host}:${m.container}:ro`)}`),
    'volumes:',
    '  # the socket between core and the helper, in memory, owned by your user and group',
    '  dop-host:',
    '    driver_opts:',
    '      type: tmpfs',
    '      device: tmpfs',
    `      o: ${q(`uid=${o.uid},gid=${o.gid},mode=0770,size=1m`)}`,
    '',
  ];
  return lines.join('\n');
}

export const LOCAL_HELP = `usage:
  dop local up [--discover] [--solo-owner <name>] [--no-auth|--auth] [--port <n>] [--pull] [--no-wait]
               [--paths <ids>] [--add-path <path>] [--dry-run] [--source|--release] [--build] [-f <compose file>]…
      start dop with Docker Compose and wait until it answers on http://127.0.0.1:8770.
      Outside a checkout (the release way) dop writes its own compose files to ${'~'}/.local/share/dop/local
      (DOP_LOCAL_DIR) with the images of this version, and pulls them: nothing is built. Inside a checkout of
      the repository, or with -f, the checkout's compose files are used and Compose builds the images.
      --discover      also the host helper with your config files read-only (docs/discover.md)
      --solo-owner    you alone approve your own changes (DOP_SOLO_OWNER); kept for the next up, '' clears it
      --no-auth       no sign-in, for you alone on this machine (compose.no-auth.yaml); --auth switches it back
      --pull          pull the images again even when they are here
  dop local down [-v]              stop it; -v also deletes its data (state, config, sign-in, the stored key)
  dop local ps | logs [-f] [<service>]   its containers · their logs
      (in a checkout with other compose files: --file <f> before the command's own arguments, once per file)
  dop local admin <command>…       a dop admin command in a core container: e.g. dop local admin api user add
                                   <you> --roles platform-lead, dop local admin doctor
  dop local run <command>…         any other dop command in a core container: e.g. dop local run task new PLAT-1 "…"
  dop local compose <args>…        docker compose itself, with dop's files
  dop local dir                    the folder of the release way's compose files`;

interface UpFlags {
  discover: boolean; dry: boolean; files: string[]; only?: string[]; extra: string[]; home: string; root: string;
  pull: boolean; wait: boolean; build: boolean; mode?: 'source' | 'release'; soloOwner?: string; noAuth?: boolean; port?: number;
}

function upFlags(args: string[], env: Env, home: string): UpFlags | string {
  const f: UpFlags = { discover: false, dry: false, files: [], extra: [], home: env.DOP_HOST_HOME ?? home, root: env.DOP_HOST_ROOT ?? '', pull: false, wait: true, build: false };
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
      else if (a === '--port') {
        const p = Number(val());
        if (!Number.isInteger(p) || p < 1 || p > 65535) return '--port: a port number';
        f.port = p;
      } else return `unknown argument ${a}`;
    } catch (e) { return (e as Error).message; }
  }
  if (f.soloOwner && !/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(f.soloOwner)) return '--solo-owner: a user name (letters, digits, . _ -), the one you add with dop local admin api user add';
  if (f.mode === 'release' && f.files.length) return '-f is for the source way (a checkout); the release way writes its own files';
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
  return ['compose.yaml', 'compose.discover.yaml', 'compose.override.yaml'].map((f) => join(dir, f)).filter((p) => existsSync(p));
}

export interface LocalCtx {
  io: LocalIo;
  run?: Runner;
  /** Runs a check without output (docker compose version); defaults to runQuiet, or to run when run is given. */
  probe?: Runner;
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
}

const defaultReady = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } };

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

  if (source) {
    const given = f.files.length ? f.files : ['compose.yaml'];
    const missing = given.find((x) => !existsSync(resolve(cwd, x)));
    if (missing) { c.io.err(`no ${missing} here: run up in the folder of dop's compose file, give -f <file> (more than once for compose.workers.yaml and others), or leave the checkout to run the released images`); return 2; }
    if (f.soloOwner !== undefined || f.noAuth !== undefined || f.port !== undefined) { c.io.err('dop local up: --solo-owner, --no-auth and --port are for the release way; in a checkout put them in compose.override.yaml (DOP_SOLO_OWNER under services.core.environment) or give -f compose.no-auth.yaml'); return 2; }
    const compose = resolve(cwd, given[0]!);
    const files = given.flatMap((x) => ['-f', resolve(cwd, x)]);
    // as plain docker compose does: compose.override.yaml of the checkout, when no -f names the files
    if (!f.files.length && existsSync(join(cwd, 'compose.override.yaml'))) files.push('-f', join(cwd, 'compose.override.yaml'));
    if (f.discover) {
      const mounts = plan();
      const text = discoverOverride({ home: f.home, uid, gid, mounts, at, platform, build: true });
      const out = join(dirname(compose), 'compose.discover.yaml');
      if (f.dry) { c.io.out(text); return 0; }
      writeFileSync(out, text, { mode: 0o644 });
      c.io.out(`wrote ${out}: ${mounts.length} path${mounts.length === 1 ? '' : 's'} read-only into the host helper (dop discover --print lists them)`);
      files.push('-f', out);
    } else if (f.dry) { c.io.out(`docker compose ${files.join(' ')} up -d${f.build ? ' --build' : ''}`); return 0; }
    return run(['docker', 'compose', ...files, 'up', '-d', ...(f.discover || f.build ? ['--build'] : [])]);
  }

  if (f.build) { c.io.err('dop local up --build: building needs a checkout of the repository (run it there); the release way pulls the images'); return 2; }
  const dir = localDir(env, home);
  const prev = loadSettings(dir);
  const settings: LocalSettings = { ...prev };
  if (f.soloOwner !== undefined) { if (f.soloOwner) settings.soloOwner = f.soloOwner; else delete settings.soloOwner; }
  if (f.noAuth !== undefined) { if (f.noAuth) settings.noAuth = true; else delete settings.noAuth; }
  if (f.port !== undefined) settings.port = f.port;
  const images = releaseImages(env);
  const compose = releaseCompose({ image: images.core, version: VERSION, settings, at });
  const discover = f.discover ? discoverOverride({ home: f.home, uid, gid, mounts: plan(), at, platform, image: images.hostHelper }) : undefined;
  if (f.dry) {
    c.io.out(`# ${join(dir, 'compose.yaml')}\n${compose}`);
    if (discover) c.io.out(`# ${join(dir, 'compose.discover.yaml')}\n${discover}`);
    return 0;
  }
  if ((c.probe ?? (c.run ? run : runQuiet))(['docker', 'compose', 'version']) !== 0) { c.io.err('dop local up needs Docker with Compose v2: OrbStack or Docker Desktop on macOS, Docker Engine with the compose plugin on Linux; start it, then run this again'); return 1; }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'compose.yaml'), compose, { mode: 0o644 });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  const disc = join(dir, 'compose.discover.yaml');
  if (discover) {
    writeFileSync(disc, discover, { mode: 0o644 });
    const n = (discover.match(/:ro"$/gm) ?? []).length;
    c.io.out(`wrote ${disc}: ${n} path${n === 1 ? '' : 's'} read-only into the host helper (dop discover --print lists them)`);
  } else if (existsSync(disc)) c.io.out(`using ${disc} from an earlier up --discover (delete it to run without the host helper)`);
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.DOP_MODEL) c.io.err('note: CLAUDE_CODE_OAUTH_TOKEN is not set: dop starts, but works no task until it has Claude (claude setup-token, export it, dop local up again)');
  c.io.out(`dop ${VERSION}: ${images.core}${discover || existsSync(disc) ? `, ${images.hostHelper}` : ''}`);
  const code = run(['docker', 'compose', '--project-directory', dir, ...releaseFiles(dir).flatMap((p) => ['-f', p]), 'up', '-d', '--pull', f.pull ? 'always' : 'missing']);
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
  if (settings.noAuth) c.io.out('no sign-in (--no-auth): anyone on this machine who opens it acts as "local"');
  else {
    c.io.out(`first time: dop local admin api user add ${settings.soloOwner ?? '<you>'} --roles platform-lead   (prints an otpauth:// link once, for your authenticator app)`);
    if (!settings.soloOwner) c.io.out('alone on it? dop local up --solo-owner <you> lets you approve your own changes');
  }
  c.io.out('check: dop local admin doctor · stop: dop local down');
  return 0;
}

/** The compose files the other subcommands use: the checkout's when run in one, else dop's own folder. */
function composeArgs(c: LocalCtx, args: string[]): { files: string[]; rest: string[] } | string {
  const env = c.env ?? process.env, cwd = c.cwd ?? process.cwd();
  const rest: string[] = [];
  const given: string[] = [];
  let mode: 'source' | 'release' | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // --file only: -f is logs' own (follow)
    if (rest.length === 0 && a === '--file') { const v = args[++i]; if (!v) return `${a} needs a value`; given.push(v); }
    else if (rest.length === 0 && a === '--source') mode = 'source';
    else if (rest.length === 0 && a === '--release') mode = 'release';
    else rest.push(a);
  }
  if (mode === 'source' || (mode !== 'release' && (given.length || isCheckout(cwd)))) {
    const fs = given.length ? given.map((x) => resolve(cwd, x)) : [resolve(cwd, 'compose.yaml')];
    if (!given.length) for (const x of ['compose.override.yaml', 'compose.discover.yaml']) if (existsSync(join(cwd, x))) fs.push(join(cwd, x));
    return { files: fs.flatMap((p) => ['-f', p]), rest };
  }
  const dir = localDir(env, c.home ?? homedir());
  const files = releaseFiles(dir);
  if (!files.length) return 'dop is not set up on this machine yet: dop local up';
  return { files: ['--project-directory', dir, ...files.flatMap((p) => ['-f', p])], rest };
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
    return run(['docker', 'compose', ...ca.files, ...e]);
  };
  switch (sub) {
    case 'up': return localUp(rest, c);
    case 'down': return compose((r) => (r.every((x) => x === '-v' || x === '--volumes') ? ['down', ...r] : `dop local down: [-v] only (got ${r.join(' ')})`));
    case 'ps': return compose((r) => ['ps', ...r]);
    case 'logs': return compose((r) => ['logs', ...r]);
    case 'admin': return compose((r) => (r.length ? ['run', ...(tty ? [] : ['-T']), '--rm', 'core', 'admin', ...r] : 'dop local admin <command>: e.g. doctor, api user add <you> --roles platform-lead'));
    case 'run': return compose((r) => (r.length ? ['run', ...(tty ? [] : ['-T']), '--rm', 'core', ...r] : 'dop local run <dop command>: e.g. task new PLAT-1 "Check the cluster"'));
    case 'compose': return compose((r) => r);
    case 'dir': c.io.out(localDir(c.env ?? process.env, c.home ?? homedir())); return 0;
    case undefined: case 'help': case '--help': case '-h': c.io.out(LOCAL_HELP); return sub === undefined ? 2 : 0;
    default: c.io.err(`unknown command "dop local ${sub}"\n\n${LOCAL_HELP}`); return 2;
  }
}

/**
 * `dop discover` (the scan) where only the client binary is: the scan runs in the core image of this release, with
 * nothing but the paths `up --discover` would mount, read-only, as your own user, without network.
 */
export function discoverInImage(o: { home: string; mounts: Mount[]; uid: number; gid: number; image: string; json: boolean; only?: string[] }): string[] {
  return [
    'docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--user', `${o.uid}:${o.gid}`, '--tmpfs', '/tmp', '-e', 'HOME=/tmp',
    ...o.mounts.flatMap((m) => ['-v', `${m.host}:${m.container}:ro`]),
    o.image, 'discover', '--root', '/host/root', '--home', o.home, ...(o.json ? ['--json'] : []), ...(o.only ? ['--paths', o.only.join(',')] : []),
  ];
}

export function clientScan(o: { home: string; json: boolean; only?: string[]; extra: string[] }, c: LocalCtx): number {
  const run = c.run ?? runInherit;
  const { uid, gid } = ids(c);
  const mounts = mountPlan({ root: '', home: o.home }, { ...(o.only ? { only: o.only } : {}), extra: o.extra, platform: c.platform ?? process.platform });
  if (!mounts.length) { c.io.out('Nothing found in the known config files.'); return 0; }
  if ((c.probe ?? (c.run ? run : runQuiet))(['docker', 'version', '--format', '{{.Server.Version}}']) !== 0) { c.io.err('dop discover runs its scan in the dop image: start Docker (OrbStack or Docker Desktop), or use dop discover --print (no Docker needed)'); return 1; }
  return run(discoverInImage({ home: o.home, mounts, uid, gid, image: releaseImages(c.env ?? process.env).core, json: o.json, ...(o.only ? { only: o.only } : {}) }));
}
