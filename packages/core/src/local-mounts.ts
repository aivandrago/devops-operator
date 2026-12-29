/**
 * Local folders in the workers of a native dop (docs/laptop.md §dop under a second user on a laptop, §A dedicated dop
 * user): `dop local up --native --workspace-dir <path>[:rw]` and `--whole-home`.
 *
 * - A folder is mounted into the task's worker container at /work/local/<name>, read-only unless the person ticked it
 *   read-write (the flag's `:rw`, or the tick in Connections → Repositories → Local folders, a person only).
 * - Never the whole home folder (that is --whole-home, on purpose), never a folder outside the home of the user dop
 *   runs as (unless DOP_WORKSPACE_OUTSIDE_HOME=1 says so), never a folder of another user (its owner must be this uid).
 * - `--whole-home`: the home of the user dop runs as, with its sign-ins, at /work/home, read-only; subfolders ticked
 *   read-write are mounted again over it. Startup and sign-in files stay read-only even inside a read-write subfolder:
 *   an existing one is mounted read-only over it, a missing protected folder is made (empty) first, and .ssh is never
 *   read-write.
 * - The container's user is this uid and gid, so the files keep their owner: Docker `--user uid:gid`; rootless Podman
 *   `--userns=keep-id` too. SELinux: a folder is relabelled for the container (`:z`); the whole home is not (that would
 *   relabel .ssh for sshd too): its worker runs with `label=disable` instead.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';

export interface LocalDir { path: string; rw: boolean }

/** Inside the home folder: always read-only in a worker, whatever is ticked (shell startup, autostart, ssh, git). */
export const PROTECTED_FILES = [
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.zlogout',
  '.pam_environment', '.xprofile', '.xsessionrc', '.xinitrc', '.gitconfig', '.ssh/authorized_keys', '.ssh/authorized_keys2', '.ssh/config', '.ssh/rc', '.ssh/environment',
] as const;
/** Folders of the same kind: made empty when missing, so they can be mounted read-only. */
export const PROTECTED_DIRS = ['.config/fish', '.config/autostart', '.config/systemd/user', '.config/environment.d', '.config/git', 'Library/LaunchAgents', '.local/share/systemd/user'] as const;

/** Browser profiles: their cookies and saved passwords would be in the whole home too. */
export const BROWSER_PROFILES = ['.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge', 'snap/firefox',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Safari', 'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge'];

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** DOP_WORKSPACE_DIRS: one folder per line, `:rw` at the end for read-write. */
export function parseDirs(text: string | undefined): LocalDir[] {
  return (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => (/:rw$/.test(l) ? { path: l.slice(0, -3), rw: true } : { path: l.replace(/:ro$/, ''), rw: false }));
}
export const formatDirs = (d: LocalDir[]) => d.map((x) => `${x.path}${x.rw ? ':rw' : ''}`).join('\n');

/**
 * Why this folder may not be mounted, or undefined. `outside`: the person allowed folders outside the home folder.
 * The real path decides (a link into another user's folder is refused).
 */
export function dirProblem(path: string, o: { home: string; uid?: number; outside?: boolean; wholeHome?: boolean }): string | undefined {
  if (!path.startsWith('/')) return `${path}: an absolute path`;
  let real: string;
  try { real = realpathSync(path); } catch { return `${path}: not there`; }
  let st;
  try { st = statSync(real); } catch { return `${path}: cannot be read`; }
  if (!st.isDirectory()) return `${path}: not a folder`;
  let home = o.home;
  try { home = realpathSync(o.home); } catch { /* as given */ }
  if (real === home) return `${path} is the whole home folder: give --whole-home for that (docs/laptop.md, A dedicated dop user), or a folder inside it`;
  if (inside(home, real)) return `${path} holds the home folder: give a folder inside it`;
  if (!o.outside && !inside(real, home)) return `${path} is outside the home folder of the user dop runs as (${o.home}): DOP_WORKSPACE_OUTSIDE_HOME=1 allows it on purpose`;
  if (o.uid !== undefined && st.uid !== o.uid) return `${path} belongs to another user (uid ${st.uid}): dop never mounts another user's folder`;
  return undefined;
}

export interface MountPlan {
  /** Docker's HostConfig.Binds, in order (a nested mount after its parent). */
  binds: string[];
  user: string;
  /** Podman: keep-id. */
  userns?: string;
  securityOpt: string[];
  /** Env of each command: where the tools find their files in the whole home. */
  env: string[];
  /** Protected folders that are missing and are made (empty) before the worker starts. */
  make: string[];
  /** What each mount is, for the session screen and the audit. */
  shown: { host: string; at: string; rw: boolean }[];
  problems: string[];
}

export interface MountInput {
  engine: 'docker' | 'podman';
  rootless: boolean;
  platform: NodeJS.Platform;
  uid: number;
  gid: number;
  home: string;
  dirs: LocalDir[];
  /** --whole-home, with the subfolders (relative to the home, or absolute inside it) ticked read-write. */
  wholeHome?: { rw: string[] };
  outside?: boolean;
  exists?: (p: string) => boolean;
  isDir?: (p: string) => boolean;
  /** Skip the checks of the folders (they ran when they were given; tests with paths that are not there). */
  trusted?: boolean;
}

/** The mounts, user and options of a native dop's worker (see the top of this file). */
export function mountPlan(i: MountInput): MountPlan {
  const exists = i.exists ?? existsSync;
  const isDir = i.isDir ?? ((p: string) => { try { return lstatSync(p).isDirectory(); } catch { return false; } });
  const podman = i.engine === 'podman';
  const z = podman && i.platform === 'linux' ? ',z' : '';
  const out: MountPlan = { binds: [], user: `${i.uid}:${i.gid}`, securityOpt: [], env: [], make: [], shown: [], problems: [] };
  if (podman && i.rootless) out.userns = 'keep-id';
  const rwMounts: { host: string; at: string }[] = [];
  const bind = (host: string, at: string, rw: boolean, label = z) => { out.binds.push(`${host}:${at}:${rw ? 'rw' : 'ro'}${label}`); out.shown.push({ host, at, rw }); if (rw) rwMounts.push({ host, at }); };
  const names = new Set<string>();
  for (const d of i.dirs) {
    const p = i.trusted ? undefined : dirProblem(d.path, { home: i.home, uid: i.uid, ...(i.outside ? { outside: true } : {}) });
    if (p) { out.problems.push(p); continue; }
    if (d.rw && /(^|\/)\.ssh(\/|$)/.test(relative(i.home, d.path))) { out.problems.push(`${d.path}: .ssh is never read-write in a worker`); continue; }
    let n = basename(d.path).replace(/[^A-Za-z0-9._-]/g, '-') || 'folder';
    for (let k = 2; names.has(n); k++) n = `${basename(d.path)}-${k}`;
    names.add(n);
    bind(d.path, `/work/local/${n}`, d.rw);
  }
  if (i.wholeHome) {
    // the whole home is never relabelled (its .ssh would get the container's label, and sshd stop reading it)
    if (podman && i.platform === 'linux') out.securityOpt.push('label=disable');
    bind(i.home, '/work/home', false, '');
    for (const r of i.wholeHome.rw) {
      const abs = resolve(i.home, r);
      const rel = relative(i.home, abs);
      if (!rel || rel.startsWith('..') || abs === i.home) { out.problems.push(`${r}: a subfolder of the home folder (the home folder itself stays read-only)`); continue; }
      if (/^\.ssh(\/|$)/.test(rel)) { out.problems.push(`${r}: .ssh is never read-write in a worker`); continue; }
      if (!isDir(abs)) { out.problems.push(`${r}: not a folder of the home folder`); continue; }
      bind(abs, `/work/home/${rel}`, true, '');
    }
    out.env.push('GH_CONFIG_DIR=/work/home/.config/gh', 'AWS_CONFIG_FILE=/work/home/.aws/config', 'AWS_SHARED_CREDENTIALS_FILE=/work/home/.aws/credentials',
      'KUBECONFIG=/work/home/.kube/config', 'DOCKER_CONFIG=/work/home/.docker', 'CLOUDSDK_CONFIG=/work/home/.config/gcloud', 'NETRC=/work/home/.netrc',
      'GIT_SSH_COMMAND=ssh -F /work/home/.ssh/config -o UserKnownHostsFile=/work/home/.ssh/known_hosts');
  }
  // the protected files and folders inside a read-write mount: read-only over it (made first when a folder is missing)
  for (const m of rwMounts) {
    for (const rel of [...PROTECTED_FILES, ...PROTECTED_DIRS]) {
      const abs = join(i.home, rel);
      if (!inside(abs, m.host) || abs === m.host) continue;
      const at = `${m.at}/${relative(m.host, abs)}`;
      if (exists(abs)) { out.binds.push(`${abs}:${at}:ro${m.at.startsWith('/work/home') ? '' : z}`); out.shown.push({ host: abs, at, rw: false }); }
      else if ((PROTECTED_DIRS as readonly string[]).includes(rel)) { out.make.push(abs); out.binds.push(`${abs}:${at}:ro${m.at.startsWith('/work/home') ? '' : z}`); out.shown.push({ host: abs, at, rw: false }); }
    }
    // a folder ticked read-write that IS a protected folder stays read-only
    for (const rel of PROTECTED_DIRS) if (join(i.home, rel) === m.host) { out.problems.push(`${m.host}: a startup folder, never read-write`); }
  }
  if (out.problems.some((p) => p.endsWith('never read-write'))) {
    // drop the read-write mount of a protected folder itself: it is mounted read-only by the parent (or not at all)
    out.binds = out.binds.filter((b) => !PROTECTED_DIRS.some((rel) => b.startsWith(`${join(i.home, rel)}:`) && b.includes(':rw')));
  }
  return out;
}

/** Make the missing protected folders (empty, 0700), so they can be mounted read-only. */
export function makeProtected(paths: string[]): void { for (const p of paths) mkdirSync(p, { recursive: true, mode: 0o700 }); }

export class LocalFoldersError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/**
 * The local folders of a native dop, from its environment (written by `dop local up --native`): DOP_WORKSPACE_DIRS
 * (one per line, `:rw` ticked at up), DOP_WHOLE_HOME=1 with DOP_WHOLE_HOME_RW (subfolders, one per line), the engine
 * (DOP_WORKER_ENGINE docker|podman, DOP_WORKER_ROOTLESS=1). A person may tick a listed folder read-write (or back) in
 * Connections → Repositories → Local folders; that tick is kept in <data>/local-folders.json. Which folders: only the
 * command line of the person's own terminal says.
 */
export class LocalFolders {
  private statePath: string | undefined;
  private mem: { rw: Record<string, boolean> } = { rw: {} };
  constructor(private readonly env: NodeJS.ProcessEnv, private readonly o: { uid: number; gid: number; home: string; platform: NodeJS.Platform }) {}
  configure(statePath: string): void { this.statePath ??= statePath; }
  private ticks(): Record<string, boolean> {
    if (!this.statePath) return this.mem.rw;
    try { return (JSON.parse(readFileSync(this.statePath, 'utf8')) as { rw?: Record<string, boolean> }).rw ?? {}; } catch { return {}; }
  }
  wholeHome(): boolean { return this.env.DOP_WHOLE_HOME === '1'; }
  engine(): 'docker' | 'podman' { return this.env.DOP_WORKER_ENGINE === 'podman' ? 'podman' : 'docker'; }
  dirs(): LocalDir[] {
    const t = this.ticks();
    return parseDirs(this.env.DOP_WORKSPACE_DIRS).map((d) => ({ path: d.path, rw: t[d.path] ?? d.rw }));
  }
  plan(): MountPlan {
    return mountPlan({
      engine: this.engine(), rootless: this.env.DOP_WORKER_ROOTLESS === '1', platform: this.o.platform, uid: this.o.uid, gid: this.o.gid, home: this.o.home,
      dirs: this.dirs(), ...(this.wholeHome() ? { wholeHome: { rw: parseDirs(this.env.DOP_WHOLE_HOME_RW).map((d) => d.path) } } : {}),
      ...(this.env.DOP_WORKSPACE_OUTSIDE_HOME === '1' ? { outside: true } : {}),
    });
  }
  view() {
    const p = this.plan();
    return { native: this.env.DOP_NATIVE === '1', engine: this.engine(), rootless: this.env.DOP_WORKER_ROOTLESS === '1', home: this.o.home, wholeHome: this.wholeHome(),
      dirs: this.dirs().map((d) => ({ ...d, at: p.shown.find((s) => s.host === d.path)?.at ?? null, problem: p.problems.find((x) => x.startsWith(`${d.path}`)) ?? null })),
      mounts: p.shown, problems: p.problems, user: p.user, ...(p.userns ? { userns: p.userns } : {}) };
  }
  /** Tick a listed folder read-write, or back to read-only (a person; the API checks it). */
  setRw(by: string, path: unknown, rw: unknown, audit?: (kind: string, data: Record<string, unknown>) => void): ReturnType<LocalFolders['view']> {
    if (typeof path !== 'string' || typeof rw !== 'boolean') throw new LocalFoldersError(400, 'path and rw (true or false)');
    if (!this.dirs().some((d) => d.path === path)) throw new LocalFoldersError(404, `${path} is not a local folder of this dop: folders are given in your own terminal (dop local up --native --workspace-dir <path>)`);
    if (rw && /(^|\/)\.ssh(\/|$)/.test(path)) throw new LocalFoldersError(400, '.ssh is never read-write in a worker');
    const t = { ...this.ticks(), [path]: rw };
    if (this.statePath) { mkdirSync(join(this.statePath, '..'), { recursive: true, mode: 0o700 }); writeFileSync(this.statePath, JSON.stringify({ rw: t }, null, 2), { mode: 0o600 }); } else this.mem.rw = t;
    audit?.('local-folders.access', { by, path, rw });
    return this.view();
  }
}
