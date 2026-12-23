/**
 * `discover`, `up --discover` and `host-helper` (docs/discover.md).
 *
 *   dop discover [--print] [--json] [--paths a,b] [--add-path p] [--home dir]
 *       what this machine is signed in to, names only, no network ($0); --print: what `up --discover` would mount
 *   dop local up [--discover] [--paths a,b] [--add-path p] [--dry-run] [-f compose.yaml]…
 *       start dop with Docker Compose; --discover also starts the host helper with your config files mounted read-only
 *   dop server host-helper --listen <socket> [--root /host/root] --home <abs>
 *       the helper itself (in its container): scan, memory, resolve, on a unix socket only core reaches
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Io } from './commands.js';
import { printMounts } from './discover-print.js';

export const DISCOVER_HELP = `usage:
  dop discover [--print] [--json] [--paths <ids>] [--add-path <path>] [--home <dir>]
      what this machine is signed in to: gh, gcloud, aws, kubectl, bkt, jira-cli, glab, az, doctl, ssh hosts,
      docker registries, git, Claude Code (MCP servers, permissions, CLAUDE.md, memory). Names only: no value of a
      token, key or password is read into the output. No network, no model.
      --print   the read-only mounts \`up --discover\` would make (nothing else of your home folder)
      --paths   only these (ids: gh,gcloud,aws,kube,bkt,jira,glab,az,doctl,ssh,docker,git,claude)
  dop local up [--discover] [--paths <ids>] [--add-path <path>] [--dry-run] [-f <compose file>]…
      docker compose up -d; with --discover it writes compose.discover.yaml beside the compose file: the host helper
      as your own user (uid:gid), your config files read-only, a socket only core reaches. --dry-run prints it only.
  dop server host-helper --listen <socket> [--root /host/root] --home <abs path>
      the helper in its container (started by up --discover)`;

interface DiscoverFlags { print: boolean; json: boolean; only?: string[]; extra: string[]; home: string; root: string; dry: boolean; files: string[]; discover: boolean; listen?: string }

function flags(args: string[], io: Io): DiscoverFlags | undefined {
  const f: DiscoverFlags = { print: false, json: false, extra: [], home: process.env.DOP_HOST_HOME ?? homedir(), root: process.env.DOP_HOST_ROOT ?? '', dry: false, files: [], discover: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    try {
      if (a === '--print') f.print = true;
      else if (a === '--json') f.json = true;
      else if (a === '--paths') f.only = val().split(',').map((x) => x.trim()).filter(Boolean);
      else if (a === '--add-path') f.extra.push(val());
      else if (a === '--home') f.home = resolve(val());
      else if (a === '--root') f.root = val();
      else if (a === '--dry-run') f.dry = true;
      else if (a === '-f' || a === '--file') f.files.push(val());
      else if (a === '--discover') f.discover = true;
      else if (a === '--listen') f.listen = val();
      else if (a === '-h' || a === '--help') { io.out(DISCOVER_HELP); return undefined; }
      else { io.err(`unknown argument ${a}\n\n${DISCOVER_HELP}`); return undefined; }
    } catch (e) { io.err((e as Error).message); return undefined; }
  }
  return f;
}

export async function discover(args: string[], io: Io): Promise<number> {
  const f = flags(args, io);
  if (!f) return args.includes('-h') || args.includes('--help') ? 0 : 2;
  const core = await import('@devops-operator/core');
  const layout = { root: f.root, home: f.home };
  if (f.print) return printMounts(layout, { ...(f.only ? { only: f.only } : {}), extra: f.extra, json: f.json }, io);
  const d = core.scanHost(layout);
  const only = f.only;
  const findings = only ? d.findings.filter((x) => only.some((o) => x.id.startsWith(`${o === 'kube' ? 'kube' : o}:`) || (o === 'claude' && x.tool === 'claude'))) : d.findings;
  if (f.json) { io.out(JSON.stringify({ ...d, findings }, null, 2)); return 0; }
  if (!findings.length) io.out('Nothing found in the known config files.');
  for (const [g, title] of Object.entries(core.GROUP_TITLES)) {
    const xs = findings.filter((x) => x.group === g);
    if (!xs.length) continue;
    io.out(`\n${title}`);
    for (const x of xs) {
      io.out(`  ${x.title}  (${x.file})`);
      for (const l of x.facts) io.out(`      ${l}`);
      for (const w of x.warnings) io.out(`    ! ${w.text}`);
      for (const p of x.drafts) io.out(`    + would propose ${p.label}`);
    }
  }
  for (const p of d.problems) io.out(`problem: ${p}`);
  io.out('\nNothing is proposed from here: open Sources → Discover in dop (started with up --discover) to propose what you tick.');
  return 0;
}

/** The compose override of `up --discover`: the host helper as the person's own user, their files read-only. */
export function discoverOverride(o: { home: string; uid: number; gid: number; mounts: { host: string; container: string }[]; at: string; platform: NodeJS.Platform }): string {
  const q = (s: string) => JSON.stringify(s);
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
    '    image: ${DOP_HOST_HELPER_IMAGE:-dop-host-helper:latest}',
    '    build: { context: ., dockerfile: images/host-helper/Dockerfile }',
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

export async function up(args: string[], io: Io, run: (argv: string[]) => number = (argv) => spawnSync(argv[0]!, argv.slice(1), { stdio: 'inherit' }).status ?? 1): Promise<number> {
  const f = flags(args, io);
  if (!f) return args.includes('-h') || args.includes('--help') ? 0 : 2;
  const given = f.files.length ? f.files : ['compose.yaml'];
  const missing = given.find((x) => !existsSync(resolve(x)));
  if (missing) { io.err(`no ${missing} here: run up in the folder of dop's compose file, or give -f <file> (more than once for compose.workers.yaml and others)`); return 2; }
  const compose = resolve(given[0]!);
  const files = given.flatMap((x) => ['-f', resolve(x)]);
  if (f.discover) {
    const core = await import('@devops-operator/core');
    const mounts = core.mountPlan({ root: f.root, home: f.home }, { ...(f.only ? { only: f.only } : {}), extra: f.extra });
    const u = userInfo();
    const uid = typeof process.getuid === 'function' ? process.getuid() : u.uid;
    const gid = typeof process.getgid === 'function' ? process.getgid() : u.gid;
    const text = discoverOverride({ home: f.home, uid, gid, mounts, at: new Date().toISOString().slice(0, 10), platform: process.platform });
    const out = join(dirname(compose), 'compose.discover.yaml');
    if (f.dry) { io.out(text); return 0; }
    writeFileSync(out, text, { mode: 0o644 });
    io.out(`wrote ${out}: ${mounts.length} path${mounts.length === 1 ? '' : 's'} read-only into the host helper (dop discover --print lists them)`);
    files.push('-f', out);
  } else if (f.dry) { io.out(`docker compose ${files.join(' ')} up -d`); return 0; }
  return run(['docker', 'compose', ...files, 'up', '-d', ...(f.discover ? ['--build'] : [])]);
}

export async function hostHelperCmd(args: string[], io: Io, o: { signal?: AbortSignal; onListen?: () => void } = {}): Promise<number> {
  const f = flags(args, io);
  if (!f) return 2;
  if (!f.listen) { io.err('host-helper: --listen <socket path> is needed'); return 2; }
  if (!f.home.startsWith('/')) { io.err('host-helper: --home is the absolute path of your home folder on your machine'); return 2; }
  const core = await import('@devops-operator/core');
  const helper = new core.LocalHostHelper({ layout: { root: f.root, home: f.home }, exec: core.helperExec });
  const server = core.hostHelperServer(helper, (s) => io.out(`host-helper: ${s}`));
  const sock = f.listen;
  mkdirSync(dirname(sock), { recursive: true });
  if (existsSync(sock)) unlinkSync(sock);
  await new Promise<void>((r) => server.listen(sock, r));
  // the socket for core's group only (compose group_add): the volume itself is in memory, mode 0770
  chmodSync(sock, 0o660);
  io.out(`host-helper: listening on ${sock}; your files at ${f.root || '/'}${f.home}, read-only; names only leave this process, except credentials asked for by core at use time`);
  o.onListen?.();
  await new Promise<void>((r) => {
    const stop = () => server.close(() => r());
    if (o.signal) o.signal.addEventListener('abort', stop, { once: true });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  return 0;
}
