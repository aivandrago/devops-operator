/**
 * Which container engine `dop local …` and the client's `dop discover` use: Docker or Podman (docs/laptop.md, Podman).
 *
 * The choice: `--engine docker|podman` (or `auto`), else DOP_CONTAINER_ENGINE, else the one the last `dop local up`
 * used, else the first that works: Docker whose daemon answers, then Podman. Compose always is Docker Compose v2: the
 * docker compose plugin, or with Podman `podman compose` when its provider is docker-compose, else docker-compose
 * itself pointed at Podman's socket (DOCKER_HOST). podman-compose (the Python one) is refused: it does not run dop's
 * compose files the same way (tmpfs volumes with owners, the pull policy, healthchecks).
 *
 * Every probe is a command without the terminal; each failure has its own message with the command that fixes it.
 * Node's own modules only: the client binary carries this file.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readlinkSync } from 'node:fs';

export type EngineName = 'docker' | 'podman';
export const ENGINE_NAMES: readonly EngineName[] = ['docker', 'podman'];

export interface Env { [k: string]: string | undefined }

/** What a probe saw. Code 127: the program is not there. */
export interface ProbeResult { code: number; out: string; err: string }
/** Runs a command without the terminal and keeps its output. */
export type Capture = (argv: string[], env?: Env) => ProbeResult;

export const captureRun: Capture = (argv, env) => {
  const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { code: (r.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 1, out: '', err: r.error.message };
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
};

export interface Engine {
  name: EngineName;
  /** The command before compose's own arguments: docker compose, podman compose or docker-compose. */
  compose: string[];
  /** Added to the environment of every compose call (DOCKER_HOST at Podman's socket). */
  composeEnv: Env;
  /** The CLI for a single container (docker run …): docker or podman. */
  cli: string;
  /** Podman without root: uid 0 in a container is you on the host (Linux; a podman machine that is not rootful). */
  rootless: boolean;
  /** One line for the person: the engine and how compose reaches it. */
  label: string;
}

export interface DetectOpts {
  env: Env;
  platform: NodeJS.Platform;
  home: string;
  capture: Capture;
  /** --engine of the command line (auto: as if not given). */
  flag?: string;
  /** The engine the last `dop local up` used (settings.json of the release way). */
  saved?: EngineName;
  /** Where a socket that is a link points (/var/run/docker.sock → a user's own); defaults to readlink. */
  readlink?: (p: string) => string | undefined;
  /** Is the socket file there (Linux); defaults to existsSync. */
  exists?: (p: string) => boolean;
}

const defaultReadlink = (p: string) => { try { return readlinkSync(p); } catch { return undefined; } };

export type Detected = Engine | { error: string };

/** The engine asked for: the flag, DOP_CONTAINER_ENGINE, the saved one; undefined: find one. A string: an error. */
export function wantedEngine(o: { flag?: string; env: Env; saved?: EngineName }): { want?: EngineName; from: string } | string {
  const pick = (v: string | undefined, from: string) => {
    const x = v?.trim().toLowerCase();
    if (!x) return undefined;
    if (x === 'auto') return { from };
    if ((ENGINE_NAMES as string[]).includes(x)) return { want: x as EngineName, from };
    return `${from}: docker, podman or auto (got ${v})`;
  };
  const r = pick(o.flag, '--engine') ?? pick(o.env.DOP_CONTAINER_ENGINE, 'DOP_CONTAINER_ENGINE');
  if (r) return r;
  return o.saved ? { want: o.saved, from: 'the last dop local up' } : { from: 'auto' };
}

const text = (r: ProbeResult) => `${r.out}\n${r.err}`;
const firstLine = (r: ProbeResult) => (r.err.trim() || r.out.trim()).split('\n').map((l) => l.replace(/^Error:\s*/i, '').trim()).find(Boolean) ?? `exit code ${r.code}`;

/** The unix socket a Docker error names (unix:///…/docker.sock), if any. */
function socketOf(s: string): string | undefined {
  return (/unix:\/\/(\/[^\s"':;,]+)/.exec(s)?.[1] ?? /dial unix (\/[^\s:;,]+)/.exec(s)?.[1])?.replace(/\.+$/, '');
}

/** /Users/<someone else>/… or /home/<someone else>/…: another user's engine. */
function otherUsersPath(p: string | undefined, home: string): string | undefined {
  if (!p) return undefined;
  const m = /^\/(Users|home)\/([^/]+)\//.exec(p);
  if (!m) return undefined;
  return p.startsWith(home.replace(/\/+$/, '') + '/') ? undefined : m[2];
}

export const MSG = {
  noEngine: (platform: NodeJS.Platform) =>
    'dop local needs a container engine and finds neither docker nor podman on PATH. ' +
    (platform === 'darwin'
      ? 'On macOS: OrbStack (brew install orbstack) or Docker Desktop, or Podman, which runs a machine of your own macOS user (no admin needed with the release package: docs/laptop.md, Podman).'
      : 'On Linux: Docker Engine with the compose plugin, or Podman without root (podman, then systemctl --user enable --now podman.socket).'),
  composeMissing: (platform: NodeJS.Platform) =>
    'Docker answers, but Docker Compose v2 is not there (neither docker compose nor docker-compose). ' +
    (platform === 'darwin'
      ? 'OrbStack and Docker Desktop bring it; with another engine (colima…): brew install docker-compose, or put the docker-compose release binary in ~/.docker/cli-plugins/docker-compose (chmod +x).'
      : 'Install the compose plugin (the docker-compose-plugin package), or put the docker-compose release binary in ~/.docker/cli-plugins/docker-compose (chmod +x).'),
  dockerNotRunning: (platform: NodeJS.Platform, line: string) =>
    `Docker is installed but its daemon does not answer (${line}). ` +
    (platform === 'darwin' ? 'Start it: open -a OrbStack (or open -a Docker for Docker Desktop), then run this again.' : 'Start it: sudo systemctl start docker, then run this again.'),
  otherUsersDocker: (platform: NodeJS.Platform, who: string | undefined, socket: string | undefined) =>
    `The Docker here belongs to ${who ? `another user (${who})` : 'another user'}${socket ? `: ${socket}` : ''}, and you may not use it. ` +
    (platform === 'darwin'
      ? 'On macOS, OrbStack and Docker Desktop run for the macOS user who started them; a second user of the Mac does not see them. Run your own engine: Podman (a machine per macOS user, docs/laptop.md, Podman), or OrbStack/Docker Desktop signed in as yourself; or run dop as that user.'
      : 'Use your own engine (rootless Podman: docs/laptop.md, Podman), or ask for the docker group: sudo usermod -aG docker $USER, then sign out and in.'),
  dockerDenied: (platform: NodeJS.Platform, socket: string | undefined) =>
    `You may not use Docker's socket${socket ? ` (${socket})` : ''}: permission denied. ` +
    (platform === 'darwin'
      ? 'It is most likely the engine of another macOS user: OrbStack and Docker Desktop run per user. Start your own (Podman: docs/laptop.md, Podman), or set DOCKER_HOST to the socket of yours.'
      : 'Add yourself to the docker group (sudo usermod -aG docker $USER, then sign out and in), or use rootless Podman: DOP_CONTAINER_ENGINE=podman.'),
  dockerOther: (line: string) => `Docker does not work here: ${line}`,
  podmanNoMachine: () =>
    'Podman is installed, but it has no machine yet (on macOS the containers run in a small Linux machine of your own user). Make it once and start it:\n' +
    '  podman machine init --cpus 4 --memory 4096\n  podman machine start\nthen run this again.',
  podmanMachineStopped: (state: string) => `Podman's machine is ${state || 'not running'}. Start it: podman machine start, then run this again.`,
  podmanDown: (line: string) => `Podman does not answer: ${line}. On macOS: podman machine start; on Linux: podman info shows what is wrong.`,
  podmanNoSocket: (rootless: boolean, path: string) =>
    `Podman runs, but its API socket ${path || ''} is not there (docker compose talks to Podman through it). Turn it on: ` +
    (rootless ? 'systemctl --user enable --now podman.socket' : 'sudo systemctl enable --now podman.socket') + ', then run this again.',
  podmanSocketDenied: (path: string) => `You may not use Podman's socket ${path}: permission denied. Run dop as the user whose Podman it is, or use your own (rootless: systemctl --user enable --now podman.socket).`,
  podmanCompose: () =>
    'Podman is here, but its compose is podman-compose (the Python one), and dop does not use it: it runs dop\'s compose files differently (tmpfs volumes with owners, the pull policy, healthchecks). ' +
    'Install Docker Compose v2 instead (macOS: brew install docker-compose; or the docker-compose release binary in ~/.docker/cli-plugins/docker-compose, chmod +x): podman compose then uses it, and so does dop.',
  podmanComposeMissing: () =>
    'Podman is here, but no Docker Compose v2 to run dop\'s compose files with it. Install docker-compose (macOS: brew install docker-compose; Linux: the docker-compose-plugin package, ' +
    'or the docker-compose release binary in ~/.docker/cli-plugins/docker-compose, chmod +x), then run this again.',
  noPodman: () => 'DOP_CONTAINER_ENGINE (or --engine) is podman, but podman is not on PATH. Install it (docs/laptop.md, Podman) or choose docker.',
  noDocker: () => 'DOP_CONTAINER_ENGINE (or --engine) is docker, but docker is not on PATH. Install it, or choose podman.',
} as const;

function docker(o: DetectOpts): Detected | 'absent' {
  const v = o.capture(['docker', 'version', '--format', '{{.Server.Version}}']);
  if (v.code === 127) return 'absent';
  // podman-docker: a docker that is Podman itself; its own path is the better one
  if (/podman/i.test(text(v)) && !/docker engine/i.test(text(v))) return 'absent';
  if (v.code !== 0) {
    const all = text(v), sock = socketOf(all);
    const target = sock ? (o.readlink ?? defaultReadlink)(sock) : undefined;
    const who = otherUsersPath(sock, o.home) ?? otherUsersPath(target, o.home);
    if (who) return { error: MSG.otherUsersDocker(o.platform, who, target ? `${sock} → ${target}` : sock) };
    if (/permission denied/i.test(all)) return { error: MSG.dockerDenied(o.platform, sock) };
    if (/cannot connect|is the docker daemon running|no such file or directory|connection refused|error during connect|daemon.*not running/i.test(all)) return { error: MSG.dockerNotRunning(o.platform, firstLine(v)) };
    return { error: MSG.dockerOther(firstLine(v)) };
  }
  if (o.capture(['docker', 'compose', 'version']).code === 0) return { name: 'docker', compose: ['docker', 'compose'], composeEnv: {}, cli: 'docker', rootless: false, label: 'Docker (docker compose)' };
  if (o.capture(['docker-compose', 'version']).code === 0) return { name: 'docker', compose: ['docker-compose'], composeEnv: {}, cli: 'docker', rootless: false, label: 'Docker (docker-compose)' };
  return { error: MSG.composeMissing(o.platform) };
}

/** Podman's API socket and whether it runs without root: from the machine on macOS/Windows, from podman info on Linux. */
function podmanSocket(o: DetectOpts): { socket: string; rootless: boolean } | { error: string } {
  if (o.platform !== 'linux') {
    const m = o.capture(['podman', 'machine', 'inspect', '--format', '{{.State}}|{{.ConnectionInfo.PodmanSocket.Path}}|{{.Rootful}}']);
    if (m.code !== 0) return { error: /does not exist|no such machine|not found/i.test(text(m)) ? MSG.podmanNoMachine() : MSG.podmanDown(firstLine(m)) };
    const [state = '', socket = '', rootful = ''] = m.out.trim().split('\n')[0]!.split('|');
    if (state.trim().toLowerCase() !== 'running') return { error: MSG.podmanMachineStopped(state.trim()) };
    if (!socket.trim()) return { error: MSG.podmanDown('the machine names no API socket (podman machine inspect)') };
    return { socket: socket.trim(), rootless: rootful.trim() !== 'true' };
  }
  const i = o.capture(['podman', 'info', '--format', '{{.Host.Security.Rootless}}|{{.Host.RemoteSocket.Path}}|{{.Host.RemoteSocket.Exists}}']);
  if (i.code !== 0) return { error: MSG.podmanDown(firstLine(i)) };
  const [rl = '', path = '', exists = ''] = i.out.trim().split('\n')[0]!.split('|');
  const rootless = rl.trim() === 'true', socket = path.trim().replace(/^unix:\/\//, '');
  // podman info may say it exists when nothing listens (no systemd in a container): the file itself decides
  if (exists.trim() !== 'true' || !socket || !(o.exists ?? existsSync)(socket)) return { error: MSG.podmanNoSocket(rootless, socket) };
  return { socket, rootless };
}

function podman(o: DetectOpts): Detected | 'absent' {
  const v = o.capture(['podman', 'version', '--format', '{{.Client.Version}}']);
  if (v.code === 127) return 'absent';
  const s = podmanSocket(o);
  if ('error' in s) return s;
  const host: Env = { DOCKER_HOST: `unix://${s.socket}` };
  // the socket answers, and is ours
  const ping = o.capture(['podman', 'info', '--format', '{{.Version.Version}}']);
  if (ping.code !== 0) return { error: /permission denied/i.test(text(ping)) ? MSG.podmanSocketDenied(s.socket) : MSG.podmanDown(firstLine(ping)) };
  const base = { name: 'podman' as const, cli: 'podman', rootless: s.rootless };
  // DOCKER_HOST for podman compose too: it keeps one that is set already (another engine's), and its provider follows it
  const quiet: Env = { ...host, PODMAN_COMPOSE_WARNING_LOGS: 'false' };
  const pc = o.capture(['podman', 'compose', 'version'], quiet);
  const pcText = text(pc);
  if (pc.code === 0 && /docker compose version/i.test(pcText)) return { ...base, compose: ['podman', 'compose'], composeEnv: quiet, label: `Podman${s.rootless ? ' (rootless)' : ''} (podman compose with docker-compose)` };
  if (o.capture(['docker-compose', 'version'], host).code === 0) return { ...base, compose: ['docker-compose'], composeEnv: host, label: `Podman${s.rootless ? ' (rootless)' : ''} (docker-compose at ${s.socket})` };
  if (o.capture(['docker', 'compose', 'version'], host).code === 0) return { ...base, compose: ['docker', 'compose'], composeEnv: host, label: `Podman${s.rootless ? ' (rootless)' : ''} (docker compose at ${s.socket})` };
  return { error: /podman-compose/i.test(pcText) ? MSG.podmanCompose() : MSG.podmanComposeMissing() };
}

/** Finds the engine to use, or says precisely what is missing and the command that fixes it. */
export function detectEngine(o: DetectOpts): Detected {
  const w = wantedEngine({ ...(o.flag !== undefined ? { flag: o.flag } : {}), env: o.env, ...(o.saved ? { saved: o.saved } : {}) });
  if (typeof w === 'string') return { error: w };
  if (w.want === 'docker') { const d = docker(o); return d === 'absent' ? { error: MSG.noDocker() } : d; }
  if (w.want === 'podman') { const p = podman(o); return p === 'absent' ? { error: MSG.noPodman() } : p; }
  const d = docker(o);
  if (d !== 'absent' && !('error' in d)) return d;
  const p = podman(o);
  if (p !== 'absent') return 'error' in p && d !== 'absent' ? { error: `${p.error}\n(Docker: ${d.error})` } : p;
  return d === 'absent' ? { error: MSG.noEngine(o.platform) } : d;
}

/**
 * The engine of a native dop's workers (docs/laptop.md, Native): no compose, only the engine's API socket, for the
 * user dop runs as. Rootless Podman first (a per-user engine, no root), then Docker when this user may use it (the
 * docker group is as good as root on that machine: `warn` says so). --engine / DOP_CONTAINER_ENGINE pick one.
 */
export function workerEngine(o: DetectOpts): { name: EngineName; socket: string; rootless: boolean; label: string; warn?: string } | { error: string } {
  const w = wantedEngine({ ...(o.flag !== undefined ? { flag: o.flag } : {}), env: o.env, ...(o.saved ? { saved: o.saved } : {}) });
  if (typeof w === 'string') return { error: w };
  const pod = (): ReturnType<typeof workerEngine> | 'absent' => {
    const v = o.capture(['podman', 'version', '--format', '{{.Client.Version}}']);
    if (v.code === 127) return 'absent';
    const s = podmanSocket(o);
    if ('error' in s) return s;
    const ping = o.capture(['podman', 'info', '--format', '{{.Version.Version}}']);
    if (ping.code !== 0) return { error: /permission denied/i.test(text(ping)) ? MSG.podmanSocketDenied(s.socket) : MSG.podmanDown(firstLine(ping)) };
    return { name: 'podman', socket: s.socket, rootless: s.rootless, label: `Podman${s.rootless ? ' (rootless)' : ''} at ${s.socket}`, ...(s.rootless ? {} : { warn: 'Podman runs with root here: its containers are root on this machine; rootless Podman is safer' }) };
  };
  const dock = (): ReturnType<typeof workerEngine> | 'absent' => {
    const v = o.capture(['docker', 'version', '--format', '{{.Server.Version}}']);
    if (v.code === 127) return 'absent';
    if (/podman/i.test(text(v)) && !/docker engine/i.test(text(v))) return 'absent';
    if (v.code !== 0) {
      const all = text(v), sock = socketOf(all);
      const who = otherUsersPath(sock, o.home);
      if (who) return { error: MSG.otherUsersDocker(o.platform, who, sock) };
      if (/permission denied/i.test(all)) return { error: MSG.dockerDenied(o.platform, sock) };
      return { error: MSG.dockerNotRunning(o.platform, firstLine(v)) };
    }
    const dh = o.env.DOCKER_HOST?.trim();
    let socket = dh?.startsWith('unix://') ? dh.slice(7) : '';
    if (!socket) {
      const c = o.capture(['docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
      const h = c.code === 0 ? c.out.trim().split('\n')[0]!.trim() : '';
      socket = h.startsWith('unix://') ? h.slice(7) : '/var/run/docker.sock';
    }
    const rootless = /\/run\/user\/\d+\/docker\.sock$|\/\.docker\/run\/docker\.sock$|\/\.orbstack\/run\/docker\.sock$/.test(socket);
    return { name: 'docker', socket, rootless: false, label: `Docker at ${socket}`, ...(o.platform === 'linux' && !rootless ? { warn: 'Docker here is the system daemon: whoever may use its socket (the docker group) is as good as root on this machine; rootless Podman keeps dop to this user' } : {}) };
  };
  if (w.want === 'podman') { const p = pod(); return p === 'absent' ? { error: MSG.noPodman() } : p; }
  if (w.want === 'docker') { const d = dock(); return d === 'absent' ? { error: MSG.noDocker() } : d; }
  const p = pod();
  if (p !== 'absent' && !('error' in p)) return p;
  const d = dock();
  if (d !== 'absent' && !('error' in d)) return d;
  if (p === 'absent' && d === 'absent') return { error: MSG.noEngine(o.platform) };
  return { error: [p !== 'absent' && 'error' in p ? `Podman: ${p.error}` : '', d !== 'absent' && 'error' in d ? `Docker: ${d.error}` : ''].filter(Boolean).join('\n') };
}
