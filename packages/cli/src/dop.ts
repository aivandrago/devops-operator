#!/usr/bin/env node
/**
 * `dop`: the terminal client of a remote dop (docs/tui.md), one file with no dependencies, built into a single binary.
 *
 *   dop login <address> [--name <context>] [--device <name>] [--no-browser]   sign this terminal in as you
 *   dop tui [<context|address>] [--screen inbox|dev|tasks|…]     the terminal app (the default command)
 *   dop contexts · dop use <context>                             the dops signed in to, as kubectl's contexts
 *   dop whoami [<context>] · dop logout [<context>]              who this terminal is · end its session
 *   dop profile export|import …                                  a profile as YAML, or encrypted with its secrets
 *   dop knowledge export|import|imports|undo …                   the knowledge of a profile (or a branch) as JSON or Markdown
 *   dop cluster add|list|remove                                  other clusters through the DOP Cluster Agent
 *   dop discover [--print] [--send [<context>]]                  what this machine is signed in to (the scan runs in dop's image);
 *                                                                --send: its names to a dop signed in to (a cluster, a server)
 *   dop local up [--discover] · down · admin … · run … · update  dop itself on this machine, from the released images
 *   dop update [--check]                                         this binary to the newest release
 *   dop watch claude|file|run|token|install                      your own coding agents, live in dop (docs/watch.md)
 *   dop link [<context|address>] [--offer <id,…>] [--list]        your credentials stay on your laptop (docs/link.md)
 *   dop version
 *
 * --context <name> (or DOP_CONTEXT) picks a context for one command. This is the client build: the full `dop` (npm
 * package, image) has the same commands and also `dop server|admin …` and the resource commands (docs/cli.md); here
 * those print where to get it, and `dop local admin|run …` runs them in a core container.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { App, SCREENS, type ScreenId } from './tui/app.js';
import { CredStore } from './tui/creds.js';
import { CLUSTER_HELP, cluster } from './tui/cluster.js';
import { login, logout, whoami } from './tui/login.js';
import { contexts, pickUrl, takeContext, use } from './tui/contexts.js';
import { profile } from './tui/profile-cmd.js';
import { knowledge } from './tui/knowledge-cmd.js';
import { Remote, SignInNeeded, VERSION } from './tui/remote.js';
import { clientDiscover } from './discover-print.js';
import { clientScan, clientScanJson, local } from './local-kit.js';
import { sendScan } from './discover-send.js';
import { watch } from './watch.js';
import { linkCommand } from './link.js';
import { selfUpdate } from './update.js';
import { FULL_INSTALL_CMD } from './full-install.js';

/** Where the full dop is: server, admin and resource commands. */
export const FULL_DOP = 'https://hypersurgery.dev/dop/install/';
/** Commands of the full dop only (docs/cli.md), old flat forms included. */
const FULL_ONLY = new Set(['server', 'admin', 'get', 'task', 'source', 'operators', 'kube', 'connection', 'findings', 'api',
  'serve', 'poller', 'receiver', 'knowledge-worker', 'toolbox', 'docker-proxy', 'egress-relay', 'host-helper', 'doctor', 'backup', 'restore', 'store', 'migrate-resources',
  'audit', 'secret', 'validate', 'schema', 'config', 'licence', 'mcp', 'up', 'connect', 'helper']);
export const CLIENT_BUILD_HINT = `this is the client build; install the full dop: ${FULL_INSTALL_CMD} (${FULL_DOP})`;

export const DOP_HELP = `dop ${VERSION}: the terminal app of dop

  dop login <address> [--name <context>] [--device <name>] [--no-browser]
        sign this terminal in as you: it shows a code; you confirm it in the dashboard,
        signed in with your name and one-time code. The session is kept in the macOS
        Keychain (elsewhere in ~/.config/dop/credentials.json, mode 600). Each address is
        a context (default name: its host); the one signed in to last is the current one.
  dop tui [<context|address>] [--screen <name>]
        the terminal app (also when dop runs without a command). Screens: ${SCREENS.map(([id], i) => `${i + 1} ${id}`).join(', ')}.
  dop contexts                the dops this terminal is signed in to; * is the current one
  dop use <context>           make it the current one
  dop whoami [<context>]      who this terminal is signed in as
  dop logout [<context>]      end this terminal's session, on the server too, and forget it
  dop profile export <profile> [--facts] [--encrypt [--recipient age1…]]
        the profile as YAML without secrets; --encrypt: an age file WITH its secrets
        (asks a passphrase and a fresh one-time code; redirect it to a file)
  dop profile import <profile> <file> [--identity <file>] [--yes]
        shows what would change, then proposes it: nothing counts until it is approved
  dop knowledge export <profile> [--node <path>] [--format json|md] [--history] [--encrypt] [--out <folder>]
        the knowledge only (facts, learned nodes and links), of the profile or one branch:
        JSON (lossless) or Markdown files to read and edit; never secrets (they are masked)
  dop knowledge import <profile> <file|folder> [--keep-status] [--yes] · imports · undo <id>
        the plan first; facts come in as proposed (--keep-status: your own export keeps them)
${CLUSTER_HELP}
  dop discover [--print] [--json] [--send [<context|address>]] [--paths <ids>] [--add-path <path>]
        what this machine is signed in to, names only, no network; the scan runs in dop's
        image with only these files, read-only. --print: the files \`dop local up --discover\`
        would mount (no Docker needed). --send: the scan's names (never a token, key or
        password) to the dop you signed in to with dop login, e.g. one in a cluster that
        cannot see this machine; then Connections → Found on this machine there
  dop connect · dop helper
        your CLI sign-ins for a dop that runs as another user than you: in the full dop
        (npm package), as it reads them in this process (docs/cli-credentials.md);
        dop connect --export <file>: the same as an encrypted file (dop local up --creds-file)
  dop local up [--discover] [--solo-owner <you>] [--no-auth] [--engine docker|podman|auto]
        dop itself on this machine with Docker or Podman: the images of this version are
        pulled, nothing is built (dop local help: status, down, ps, logs, admin, run, update);
        --native (full dop): core as a process of yours, agents still in containers
  dop update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge]
        this binary to the newest release (checked as install.sh does). dop local update:
        dop on this machine too, with a backup first and back by itself if it fails
  dop watch claude|file|run|token|install
        your own coding agents, live in a work item's Terminal in dop: what they run and say,
        as metadata, redacted; never output, file contents or the environment (docs/watch.md)
  dop link [<context|address>] [--offer <tool>:<name>,…] [--laptop <name>] · dop link --list
        your credentials stay on this laptop: pick what dop may use (names only: kube contexts,
        AWS profiles, gcloud configurations, gh/glab hosts, ssh Hosts); while the link runs, your
        tasks' commands with them run here and only the result goes to dop. Ctrl+C ends it
        (docs/link.md)
  dop version

Server, admin and resource commands run in a core container: dop local admin|run <command>.

--context <name> (or DOP_CONTEXT) runs one command against another context.
Colours: DOP_THEME=light|dark, DOP_COLOR=0|16|256|24, NO_COLOR=1.`;

export interface DopIo { out(s: string): void; err(s: string): void }

export async function tui(argv: string[], io: DopIo): Promise<number> {
  const tc = takeContext(argv);
  if (tc.error) { io.err(`dop tui: ${tc.error}`); return 2; }
  const args = tc.args;
  let url: string | undefined;
  let start: ScreenId | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--screen') {
      const s = args[++i] ?? '';
      const hit = SCREENS.find(([id], n) => id === s || String(n + 1) === s);
      if (!hit) { io.err(`--screen: one of ${SCREENS.map(([id]) => id).join(', ')}`); return 2; }
      start = hit[0];
    } else if (!a.startsWith('-') && !url) url = a;
    else { io.err(`dop tui: unknown argument ${a}`); return 2; }
  }
  const creds = new CredStore();
  try { url = pickUrl(creds, { ...(url ? { arg: url } : {}), ...(tc.context ? { context: tc.context } : {}) }); } catch (e) { io.err(`dop tui: ${(e as Error).message}`); return 2; }
  if (!url) { io.err('not signed in: dop login <address of dop>'); return 1; }
  if (!process.stdin.isTTY || !process.stdout.isTTY) { io.err('dop tui needs a terminal (stdin and stdout)'); return 2; }
  let remote: Remote;
  try { remote = new Remote({ url, creds }); } catch (e) { io.err((e as Error).message); return 1; }
  const ctx = creds.contextOf(remote.url);
  const app = new App({ remote, input: process.stdin, output: process.stdout, ...(start ? { start } : {}), ...(ctx ? { context: { name: ctx.name, url: ctx.url } } : {}) });
  const bye = () => app.quit(0);
  process.once('SIGTERM', bye);
  process.once('SIGHUP', bye);
  try {
    return await app.run();
  } catch (e) {
    io.err(e instanceof SignInNeeded ? `${e.message}\nrun: dop login ${remote.url}` : (e as Error).message);
    return 1;
  } finally {
    process.off('SIGTERM', bye);
    process.off('SIGHUP', bye);
  }
}

export async function dop(argv: string[], io: DopIo): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'login': return login(rest, io);
    case 'logout': return logout(rest, io);
    case 'whoami': return whoami(rest, io);
    case 'tui': return tui(rest, io);
    case 'cluster': case 'clusters': return cluster(rest, io);
    case 'contexts': return contexts(rest, io);
    case 'use': return use(rest, io);
    case 'profile': return profile(rest, io);
    case 'knowledge': return knowledge(rest, io);
    case 'discover': {
      const tc = takeContext(rest);
      if (tc.error) { io.err(`dop discover: ${tc.error}`); return 2; }
      return clientDiscover(tc.args, io, CLIENT_BUILD_HINT, (o) => clientScan(o, { io }), async (o) => {
        const r = clientScanJson(o, { io });
        if (r.err || r.code) { io.err(`dop discover --send: ${r.err ?? `exit ${r.code}`}`); return r.code || 1; }
        return sendScan(r.scan, o.target, io, tc.context ? { context: tc.context } : {});
      });
    }
    case 'local': return local(rest, { io });
    case 'update': return selfUpdate(rest, { io });
    case 'watch': return watch(rest, io);
    case 'link': return linkCommand(rest, io);
    case undefined: return tui([], io);
    case 'version': case '--version': case '-v': io.out(`dop ${VERSION} (${process.platform}-${process.arch})`); return 0;
    case 'help': case '--help': case '-h': io.out(DOP_HELP); return 0;
    default:
      // dop <address> is dop tui <address>
      if (/^https?:\/\//.test(cmd) || cmd.startsWith('--context')) return tui(argv, io);
      if (FULL_ONLY.has(cmd)) { io.err(CLIENT_BUILD_HINT); return 2; }
      io.err(`unknown command "${cmd}"\n\n${DOP_HELP}`);
      return 2;
  }
}

function isMain(): boolean {
  // a single binary (bun build --compile) has no script path of its own
  if ((globalThis as { Bun?: unknown }).Bun) return (import.meta as { main?: boolean }).main === true || !!process.argv[1]?.startsWith('/$bunfs/');
  try { return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) {
  const io: DopIo = { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') };
  dop(process.argv.slice(2), io).then(
    (code) => { process.exit(code); },
    (e: unknown) => { io.err(e instanceof Error ? e.message : String(e)); process.exit(2); },
  );
}
