/**
 * `dop local up --native` (docs/laptop.md §Native: core as your own process): dop's core (and its dashboard) as a
 * process of the person's own user, no core container. Its references resolve straight from their home folder (the
 * host helper runs inside core, `DOP_HOST_HELPER=local`), so a token gh rotates is followed. Agents' commands still
 * run only in toolbox containers of a container engine of this user (rootless Podman first, else Docker); never on the
 * host. Without an engine, sandbox agents are off and chat agents still work.
 *
 * Its folder is the one of the release way (~/.local/share/dop/local, DOP_LOCAL_DIR) with native/ in it: data/ (the
 * state, as in the container's /op/data), key/ (the key of the stored connections, never in a backup), agents/ (the
 * starter resources), app/<version> (a copy of the full dop it runs, so `dop local update` can go back to it),
 * core.log, core.pid, core.env (no secret: the DOP_* settings only).
 *
 * `--install`: a systemd --user unit (Linux) or a launchd agent (macOS) starts it with the session instead.
 * `dop local down|status|logs` stop it, say if it runs, print its log; `dop local update` swaps the copy of the full
 * dop it runs to this one (a backup first) and goes back by itself if the new one does not come up.
 *
 * Starting it needs the full dop (the npm package, or a checkout): the client binary has no core. Node's own modules
 * only: the client binary carries this file (for down, status, logs and the hint).
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { EngineName } from './container-engine.js';

/** What the full dop hands to `dop local up --native`: how to start itself, and where it is installed. */
export interface FullDop {
  /** The command that runs this dop: [node, …/packages/cli/dist/main.js]. */
  self: string[];
  /** The folder of the install (node_modules and packages/ in it), copied to native/app/<version>; none: run in place. */
  root?: string;
  version: string;
  /** Why a --workspace-dir may not be mounted (core's local-mounts.ts dirProblem). */
  dirProblem?: (path: string, o: { home: string; uid?: number; outside?: boolean }) => string | undefined;
}

export interface NativeSettings {
  /** Where the state is kept; absent: an install from before there was a choice (its data folder says). */
  store?: 'kurwa' | 'sqlite';
  version: string;
  /** The command core runs with (the copy in app/<version>, or the full dop in place). */
  self: string[];
  /** The copy it runs, and the one before it (dop local update's way back). */
  app?: string;
  previous?: { version: string; self: string[]; app?: string };
  installed?: 'systemd' | 'launchd';
  wholeHome?: boolean;
  wholeHomeRw?: string[];
  dirs?: string[];
  outsideHome?: boolean;
  credsFile?: string;
  warned?: boolean;
}

export const NATIVE_WARNING = 'native: dop core can read your home folder; only signed-in sources you tick are used';
export const SYSTEMD_UNIT = 'dop-core.service';
export const LAUNCHD_LABEL = 'dev.hypersurgery.dop-core';

/** The starter resources of a new install (images/core/agents/main.yaml; a test keeps the two equal). */
export const STARTER_AGENTS = `# The base install: one profile and its rules, nothing else. No agent, tool server, playbook, intake, source or
# credential is active until you add one (Settings: "Add from template", or your own folder mounted at /op/agents).
# The built-in fallback playbooks (answer, investigate, ops-*) ship with dop itself and are not resources here.
# The examples (examples/agents in the repository and the release kit) are a catalogue to copy from; core never
# loads them by itself. Imported into the store on the first start; from then on Settings is the place to change it.
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: main }
spec:
  title: Main
  keychainPrefix: devops-operator/main/
  policy: default
---
# The strictest rules: plans only (dry-run), every write approved by two people. Raise them in Settings → Access → Rules & approvals.
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: default, workspace: main }
spec:
  autonomy: dry-run
  environments:
    dev:     { W0: approve, W1: approve, fourEyes: true }
    staging: { W0: approve, W1: approve, fourEyes: true }
    prod:    { W0: approve, W1: approve, fourEyes: true }
  approvers: { W1: ["platform-lead"] }
  never:
    - "delete account | project | cluster | database"
    - "disable audit logging or MFA"
    - "change the bot's own permissions"
    - "force-push to a default branch"
  budgets: { usdPerTask: 2, usdPerDay: 10 }
  wip: 1
`;

export interface NativePaths { dir: string; data: string; key: string; agents: string; apps: string; log: string; pid: string; env: string }
export function nativePaths(localDir: string): NativePaths {
  const dir = join(localDir, 'native');
  return { dir, data: join(dir, 'data'), key: join(dir, 'key', 'connections.key'), agents: join(dir, 'agents'), apps: join(dir, 'app'), log: join(dir, 'core.log'), pid: join(dir, 'core.pid'), env: join(dir, 'core.env') };
}

/** The worker engine of a native dop, as up found it. */
export interface WorkerEngine { name: EngineName; socket: string; rootless: boolean }

/** core's environment (no secret: CLAUDE_CODE_OAUTH_TOKEN and DOP_TOKEN come from the shell, never from this file). */
export function nativeEnv(o: { paths: NativePaths; home: string; soloOwner?: string; engine?: WorkerEngine; engineProblem?: string; toolbox: string; dirs: string[]; store: { backups: string; module?: string }; wholeHome?: boolean; wholeHomeRw?: string[]; outsideHome?: boolean; credsFile?: string }): Record<string, string> {
  return {
    DOP_NATIVE: '1',
    DOP_INSTALL: 'local-native',
    DOP_STORE_KEY_FILE: o.paths.key,
    // the whole state in the embedded store, a backup of it every day
    DOP_STORE: 'kurwa-embedded', DOP_BACKUP_DIR: o.store.backups, ...(o.store.module ? { DOP_KURWA_ADDON: o.store.module } : {}),
    // the host helper inside core: the person's own CLIs and files, as them (docs/cli-credentials.md)
    DOP_HOST_HELPER: 'local',
    DOP_HOST_HOME: o.home,
    ...(o.soloOwner ? { DOP_SOLO_OWNER: o.soloOwner } : {}),
    ...(o.engine ? { DOP_DOCKER: `unix://${o.engine.socket}`, DOP_WORKER_ENGINE: o.engine.name, ...(o.engine.rootless ? { DOP_WORKER_ROOTLESS: '1' } : {}), DOP_TOOLBOX: o.toolbox } : { DOP_WORKER_ENGINE_PROBLEM: (o.engineProblem ?? 'no container engine for this user').replace(/\s+/g, ' ').slice(0, 400) }),
    ...(o.dirs.length ? { DOP_WORKSPACE_DIRS: o.dirs.join('\n') } : {}),
    ...(o.outsideHome ? { DOP_WORKSPACE_OUTSIDE_HOME: '1' } : {}),
    ...(o.wholeHome ? { DOP_WHOLE_HOME: '1', ...(o.wholeHomeRw?.length ? { DOP_WHOLE_HOME_RW: o.wholeHomeRw.join('\n') } : {}) } : {}),
    ...(o.credsFile ? { DOP_CREDS_FILE: o.credsFile } : {}),
  };
}

/** core's command line: serve on this machine only, with the native folders. */
export function nativeArgv(self: string[], o: { paths: NativePaths; port: number; noAuth?: boolean; model?: string }): string[] {
  return [...self, 'server', 'serve', '--listen', `127.0.0.1:${o.port}`, '--data', o.paths.data, '--agents', o.paths.agents, '--model', o.model ?? 'claude',
    ...(o.noAuth ? ['--no-auth', '--as', 'local', '--roles', 'platform-lead'] : [])];
}

/** The env file, one KEY=value per line (systemd's EnvironmentFile and core.env); values on one line. */
export function envFile(env: Record<string, string>): string {
  return `# written by dop local up --native: no secret here (CLAUDE_CODE_OAUTH_TOKEN stays in your shell or ~/.config/dop/claude.env)\n${Object.entries(env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('\n')}\n`;
}

/** core.env back (KEY="value" lines). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of text.split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(l.trim());
    if (!m) continue;
    try { out[m[1]!] = JSON.parse(m[2]!) as string; } catch { out[m[1]!] = m[2]!; }
  }
  return out;
}

/** The unit of `--install`: systemd --user (Linux) or a launchd agent (macOS). */
export function nativeUnit(o: { platform: NodeJS.Platform; argv: string[]; env: Record<string, string>; paths: NativePaths; home: string }): { path: string; text: string } {
  if (o.platform === 'darwin') {
    const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const envXml = Object.entries(o.env).map(([k, v]) => `<key>${x(k)}</key><string>${x(v)}</string>`).join('');
    return {
      path: join(o.home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
      text: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${LAUNCHD_LABEL}</string>\n  <key>ProgramArguments</key><array>${o.argv.map((a) => `<string>${x(a)}</string>`).join('')}</array>\n  <key>EnvironmentVariables</key><dict>${envXml}</dict>\n  <key>WorkingDirectory</key><string>${x(o.paths.dir)}</string>\n  <key>StandardOutPath</key><string>${x(o.paths.log)}</string>\n  <key>StandardErrorPath</key><string>${x(o.paths.log)}</string>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n</dict></plist>\n`,
    };
  }
  const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);
  return {
    path: join(o.home, '.config', 'systemd', 'user', SYSTEMD_UNIT),
    text: `[Unit]\nDescription=dop core, native (dop local up --native)\n\n[Service]\nEnvironmentFile=${o.paths.env}\nEnvironmentFile=-%h/.config/dop/claude.env\nWorkingDirectory=${o.paths.dir}\nExecStart=${o.argv.map(q).join(' ')}\nStandardOutput=append:${o.paths.log}\nStandardError=append:${o.paths.log}\nRestart=on-failure\nRestartSec=5\nNoNewPrivileges=yes\n\n[Install]\nWantedBy=default.target\n`,
  };
}

export interface NativeCtx {
  out(s: string): void;
  err(s: string): void;
  platform: NodeJS.Platform;
  home: string;
  uid?: number;
  /** systemctl / launchctl (tests). */
  run?: (argv: string[]) => { code: number; out: string; err: string };
  /** Start core detached; returns its pid (tests: a fake). */
  spawnCore?: (argv: string[], env: Record<string, string>, log: string, cwd: string) => number;
  /** Is the process alive and ours (tests). */
  alive?: (pid: number) => boolean;
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const runDefault = (argv: string[]) => { const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: 30_000 }); return { code: r.status ?? (r.error ? 127 : 1), out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? r.error.message : '') }; };

export function spawnDetached(argv: string[], env: Record<string, string>, log: string, cwd: string): number {
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  const fd = openSync(log, 'a', 0o600);
  try {
    const p = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', fd, fd] });
    p.unref();
    return p.pid ?? 0;
  } finally { closeSync(fd); }
}

/** Is this pid alive and dop's core (its command line says server serve)? */
export function aliveDefault(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const cmd = existsSync(`/proc/${pid}/cmdline`) ? readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ') : spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout ?? '';
    return /server serve/.test(cmd) || /\bserve\b/.test(cmd);
  } catch { return true; }
}

export function readPid(paths: NativePaths): number | undefined {
  try { const n = Number(readFileSync(paths.pid, 'utf8').trim()); return Number.isInteger(n) && n > 0 ? n : undefined; } catch { return undefined; }
}

/** The running core's pid, when it runs (a stale pid file is removed). */
export function nativePid(paths: NativePaths, c: NativeCtx): number | undefined {
  const pid = readPid(paths);
  if (pid === undefined) return undefined;
  if ((c.alive ?? aliveDefault)(pid)) return pid;
  rmSync(paths.pid, { force: true });
  return undefined;
}

/** Copy the full dop to app/<version> (once per version): what it runs, and what `update` goes back to. */
export function snapshot(root: string, apps: string, version: string): string {
  const dest = join(apps, version);
  if (existsSync(join(dest, 'packages', 'cli', 'dist', 'main.js'))) return dest;
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true, mode: 0o755 });
  const keep = (src: string) => {
    const rel = src.slice(root.length).replace(/^\/+/, '');
    if (!rel) return true;
    const top = rel.split('/')[0]!;
    if (top === 'node_modules') return !/(^|\/)\.cache(\/|$)/.test(rel);
    if (top === 'package.json') return true;
    if (top !== 'packages') return false;
    const parts = rel.split('/');
    // packages/<name>/{package.json,dist,ui}
    return parts.length < 3 || ['package.json', 'dist', 'ui'].includes(parts[2]!);
  };
  cpSync(root, dest, { recursive: true, verbatimSymlinks: true, filter: keep });
  return dest;
}

/** Keep the copies in use (now and before); the older ones go. */
export function pruneApps(apps: string, keep: string[]): void {
  let names: string[] = [];
  try { names = readdirSync(apps); } catch { return; }
  for (const n of names) if (!keep.some((k) => basename(k) === n)) rmSync(join(apps, n), { recursive: true, force: true });
}

/** The self command inside a copy: the same node, the copy's main.js. */
export const selfIn = (self: string[], app: string) => [self[0]!, join(app, 'packages', 'cli', 'dist', 'main.js')];

/** Make the native folders and the starter resources (only when the agents folder is new). */
export function prepareFolders(paths: NativePaths): void {
  for (const d of [paths.dir, paths.data, dirname(paths.key), paths.apps]) mkdirSync(d, { recursive: true, mode: 0o700 });
  if (!existsSync(paths.agents)) { mkdirSync(paths.agents, { recursive: true, mode: 0o700 }); writeFileSync(join(paths.agents, 'main.yaml'), STARTER_AGENTS, { mode: 0o600 }); }
}

/** Start core: the unit when it is installed, else a detached process with core.pid. */
export function startNative(s: NativeSettings, o: { paths: NativePaths; argv: string[]; env: Record<string, string> }, c: NativeCtx): { ok: boolean; pid?: number; why?: string } {
  const run = c.run ?? runDefault;
  writeFileSync(o.paths.env, envFile(o.env), { mode: 0o600 });
  if (s.installed === 'systemd') { const r = run(['systemctl', '--user', 'restart', SYSTEMD_UNIT]); return r.code === 0 ? { ok: true } : { ok: false, why: `systemctl --user restart ${SYSTEMD_UNIT}: ${r.err.trim().slice(0, 200) || `exit ${r.code}`}` }; }
  if (s.installed === 'launchd') {
    const p = nativeUnit({ platform: 'darwin', argv: o.argv, env: o.env, paths: o.paths, home: c.home }).path;
    run(['launchctl', 'bootout', `gui/${c.uid ?? process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]);
    const r = run(['launchctl', 'bootstrap', `gui/${c.uid ?? process.getuid?.() ?? 0}`, p]);
    return r.code === 0 ? { ok: true } : { ok: false, why: `launchctl bootstrap: ${r.err.trim().slice(0, 200) || `exit ${r.code}`}` };
  }
  const pid = (c.spawnCore ?? spawnDetached)(o.argv, o.env, o.paths.log, o.paths.dir);
  if (!pid) return { ok: false, why: `${o.argv[0]} did not start` };
  writeFileSync(o.paths.pid, `${pid}\n`, { mode: 0o600 });
  return { ok: true, pid };
}

/** Stop core: the unit, or the process of core.pid (TERM, then KILL after 20 s). */
export async function stopNative(s: NativeSettings | undefined, paths: NativePaths, c: NativeCtx): Promise<{ stopped: boolean; how: string }> {
  const run = c.run ?? runDefault;
  if (s?.installed === 'systemd') { run(['systemctl', '--user', 'stop', SYSTEMD_UNIT]); return { stopped: true, how: `systemctl --user stop ${SYSTEMD_UNIT}` }; }
  if (s?.installed === 'launchd') { run(['launchctl', 'bootout', `gui/${c.uid ?? process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]); return { stopped: true, how: 'launchctl bootout' }; }
  const pid = nativePid(paths, c);
  if (pid === undefined) return { stopped: false, how: 'it was not running' };
  const kill = c.kill ?? ((p: number, sig: NodeJS.Signals) => process.kill(p, sig));
  const alive = c.alive ?? aliveDefault;
  const sleep = c.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  try { kill(pid, 'SIGTERM'); } catch { /* gone */ }
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(500);
  if (alive(pid)) { try { kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  rmSync(paths.pid, { force: true });
  return { stopped: true, how: `pid ${pid}` };
}

/** Print the log (the last 200 lines), or follow it (-f). */
export async function nativeLogs(paths: NativePaths, follow: boolean, c: NativeCtx & { signal?: AbortSignal }): Promise<number> {
  if (!existsSync(paths.log)) { c.err(`no log yet at ${paths.log}`); return 1; }
  const text = readFileSync(paths.log, 'utf8');
  c.out(text.split('\n').slice(-201).join('\n').replace(/\n$/, ''));
  if (!follow) return 0;
  let at = statSync(paths.log).size;
  const sleep = c.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  while (!c.signal?.aborted) {
    await sleep(1000);
    const size = statSync(paths.log).size;
    if (size > at) { const fd = openSync(paths.log, 'r'); const b = Buffer.alloc(size - at); try { (await import('node:fs')).readSync(fd, b, 0, b.length, at); } finally { closeSync(fd); } c.out(b.toString('utf8').replace(/\n$/, '')); at = size; }
    else if (size < at) at = 0;
  }
  return 0;
}

/** Install (or remove) the unit of the session. */
export function installUnit(o: { platform: NodeJS.Platform; argv: string[]; env: Record<string, string>; paths: NativePaths; home: string; uid?: number; remove?: boolean }, c: NativeCtx): { ok: boolean; path: string; why?: string } {
  const run = c.run ?? runDefault;
  const u = nativeUnit(o);
  if (o.remove) {
    if (o.platform === 'darwin') run(['launchctl', 'bootout', `gui/${o.uid ?? 0}/${LAUNCHD_LABEL}`]); else run(['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT]);
    rmSync(u.path, { force: true });
    return { ok: true, path: u.path };
  }
  mkdirSync(dirname(u.path), { recursive: true });
  writeFileSync(u.path, u.text, { mode: 0o600 });
  writeFileSync(o.paths.env, envFile(o.env), { mode: 0o600 });
  if (o.platform === 'linux') {
    for (const s of [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', SYSTEMD_UNIT]]) { const r = run(s); if (r.code !== 0) return { ok: false, path: u.path, why: `${s.join(' ')}: ${r.err.trim().slice(0, 200) || `exit ${r.code}`}` }; }
  }
  return { ok: true, path: u.path };
}
