/**
 * `discover`, `up --discover` and `host-helper` (docs/discover.md).
 *
 *   dop discover [--print] [--json] [--send [<context|address>]] [--paths a,b] [--add-path p] [--home dir]
 *       what this machine is signed in to, names only, no network ($0); --print: what `up --discover` would mount;
 *       --send: the scan's names to a dop signed in to with `dop login` (one that cannot see this machine)
 *   dop local up [--discover] [--paths a,b] [--add-path p] [--dry-run] [-f compose.yaml]…
 *       start dop with Docker Compose; --discover also starts the host helper with your config files mounted read-only
 *   dop server host-helper --listen <socket> [--root /host/root] --home <abs>
 *       the helper itself (in its container): scan, memory, resolve, on a unix socket only core reaches
 */
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { Io } from './commands.js';
import { printMounts } from './discover-print.js';
import { sendScan, takeSend } from './discover-send.js';
import { takeContext } from './tui/contexts.js';
import { localUp } from './local-kit.js';

export const DISCOVER_HELP = `usage:
  dop discover [--print] [--json] [--cli] [--send [<context|address>]] [--paths <ids>] [--add-path <path>] [--home <dir>]
      what this machine is signed in to: gh, gcloud, aws, kubectl, bkt, jira-cli, glab, az, doctl, ssh hosts,
      docker registries, git, Claude Code (MCP servers, claude.ai connectors, permissions, CLAUDE.md, memory). Names
      only: no value of a token, key or password is read into the output. No model; the one program that may reach
      the network is \`claude mcp list\` (Claude Code checks its servers; DOP_CLAUDE_MCP_LIST=off leaves it out).
      --print   the read-only mounts \`up --discover\` would make (nothing else of your home folder)
      --send    the scan's names to the dop you signed in to (dop login), e.g. one in a cluster that cannot see
                this machine; then Connections → Found on this machine there. The only network call: that one POST
      --paths   only these (ids: gh,gcloud,aws,kube,bkt,jira,glab,az,doctl,ssh,docker,git,claude)
      --cli     also ask the CLIs themselves who they are signed in as (gh auth status, glab auth status, git
                credential fill for Bitbucket and the hosts of your checkouts' remotes, ~/.netrc, acli): metadata only
                (host, account, scopes, expiry), each with a time limit, never a prompt; gh and glab may ask their
                server whether the token still works. What dop local offers in its Inbox (docs/cli-credentials.md)
  dop local up [--discover] [--paths <ids>] [--add-path <path>] [--dry-run] [-f <compose file>]…
      docker compose up -d; with --discover it writes compose.discover.yaml beside the compose file: the host helper
      as your own user (uid:gid), your config files read-only, a socket only core reaches. --dry-run prints it only.
  dop server host-helper --listen <socket> [--root /host/root] --home <abs path>
      the helper in its container (started by up --discover)`;

interface DiscoverFlags { cli: boolean; print: boolean; json: boolean; only?: string[]; extra: string[]; home: string; root: string; dry: boolean; files: string[]; discover: boolean; listen?: string }

function flags(args: string[], io: Io): DiscoverFlags | undefined {
  const f: DiscoverFlags = { cli: false, print: false, json: false, extra: [], home: process.env.DOP_HOST_HOME ?? homedir(), root: process.env.DOP_HOST_ROOT ?? '', dry: false, files: [], discover: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    try {
      if (a === '--print') f.print = true;
      else if (a === '--cli') f.cli = true;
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

export async function discover(args: string[], io: Io, deps: { send?: typeof sendScan; cliExec?: import('@devops-operator/core').CliExec } = {}): Promise<number> {
  const tc = takeContext(args);
  if (tc.error) { io.err(`dop discover: ${tc.error}`); return 2; }
  const sent = takeSend(tc.args);
  const f = flags(sent.args, io);
  if (!f) return args.includes('-h') || args.includes('--help') ? 0 : 2;
  const core = await import('@devops-operator/core');
  const layout = { root: f.root, home: f.home };
  if (sent.send && (f.print || f.json)) { io.err('dop discover: --send sends the scan itself; leave out --print and --json'); return 2; }
  if (f.print) return printMounts(layout, { ...(f.only ? { only: f.only } : {}), extra: f.extra, json: f.json }, io);
  // Claude Code itself (on this machine, as you): claude.ai connectors and servers no known file holds; names only
  const askClaude = !f.root && process.env.DOP_CLAUDE_MCP_LIST !== 'off' && (!f.only || f.only.includes('claude'));
  const mcpList = askClaude ? await core.runMcpList({ exec: deps.cliExec ?? core.cliExec, home: f.home, path: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    env: Object.fromEntries(['USER', 'LOGNAME', 'CLAUDE_CONFIG_DIR'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))) }) : undefined;
  const d = core.scanHost(layout, Date.now(), { ...(mcpList ? { mcpList } : {}), ...(!f.root ? { cwd: process.cwd() } : {}) });
  const only = f.only;
  const findings = only ? d.findings.filter((x) => only.some((o) => x.id.startsWith(`${o === 'kube' ? 'kube' : o}:`) || (o === 'claude' && x.tool === 'claude'))) : d.findings;
  if (sent.send) return (deps.send ?? sendScan)({ ...d, findings }, sent.send.target, io, tc.context ? { context: tc.context } : {});
  // --cli: the CLIs asked themselves (cli-creds.ts): names, accounts, scopes; never a token
  const cli = f.cli ? await core.scanCliSignIns({ layout, ...(deps.cliExec ? { exec: deps.cliExec } : {}) }) : undefined;
  if (f.json) { io.out(JSON.stringify({ ...d, findings, ...(cli ? { cli: { ...cli, items: cli.items.map(({ credential: _c, ...x }) => x) } } : {}) }, null, 2)); return 0; }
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
  if (cli) {
    io.out('\nSigned in with your CLIs (asked just now)');
    if (!cli.items.length) io.out('  none');
    for (const x of cli.items) {
      io.out(`  ${x.title}${x.cannot ? '  (shown only)' : ''}`);
      for (const l of x.facts) io.out(`      ${l}`);
      if (x.cannot) io.out(`    ! ${x.cannot}`);
    }
    for (const s of cli.skipped) io.out(`  skipped ${s.what}: ${s.why}`);
  }
  for (const p of d.problems) io.out(`problem: ${p}`);
  io.out('\nNothing is proposed from here: open Connections → Found on this machine in dop (started with up --discover) to propose what you tick, or send these names to a dop elsewhere: dop discover --send');
  return 0;
}

export { discoverOverride } from './local-kit.js';

/** `dop local up` (docs/laptop.md): the released images outside a checkout, the checkout's compose files inside one. */
export async function up(args: string[], io: Io, run?: (argv: string[]) => number): Promise<number> {
  return localUp(args, { io, ...(run ? { run } : {}) });
}

export async function hostHelperCmd(args: string[], io: Io, o: { signal?: AbortSignal; onListen?: () => void } = {}): Promise<number> {
  const f = flags(args, io);
  if (!f) return 2;
  if (!f.listen) { io.err('host-helper: --listen <socket path> is needed'); return 2; }
  if (!f.home.startsWith('/')) { io.err('host-helper: --home is the absolute path of your home folder on your machine'); return 2; }
  const core = await import('@devops-operator/core');
  const helper = new core.LocalHostHelper({ layout: { root: f.root, home: f.home }, exec: core.helperExec, owner: 'root' });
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
