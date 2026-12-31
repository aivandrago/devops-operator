#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, audit, get, schema, storeAdmin, validate, type Io } from './commands.js';
import { task } from './task.js';
import { secret } from './secret.js';
import { dockerProxy } from './docker-proxy.js';
import { egressRelay } from './egress-relay.js';
import { api, serve, source } from './serve.js';
import { operators } from './operators.js';
import { kube } from './kube.js';
import { config } from './config.js';
import { doctor } from './doctor.js';
import { findings } from './findings.js';
import { connection } from './connection.js';
import { knowledgeWorker, poller, receiver } from './pollers.js';
import { toolbox } from './toolbox.js';
import { backup, restore } from './backup.js';
import { licence } from './licence.js';
import { mcp } from './mcp.js';
import { tui } from './dop.js';
import { cluster } from './tui/cluster.js';
import { login, logout, whoami } from './tui/login.js';
import { contexts, use } from './tui/contexts.js';
import { profile } from './tui/profile-cmd.js';
import { knowledge } from './tui/knowledge-cmd.js';
import { envFromFiles } from './env-files.js';
import { migrateResources } from './migrate-resources.js';
import { discover, hostHelperCmd } from './discover-cmd.js';
import { connect, helper } from './connect-cmd.js';
import { local, localUp } from './local-kit.js';
import { selfUpdate } from './update.js';
import { watch } from './watch.js';
import { linkCommand } from './link.js';

async function version(rest: string[], io: Io): Promise<number> {
  const { buildInfo, buildLine } = await import('@devops-operator/core');
  if (rest.includes('--json')) io.out(JSON.stringify(buildInfo()));
  else io.out(`dop ${buildLine()}`);
  return 0;
}

type Cmd = (rest: string[], io: Io) => number | Promise<number>;

/**
 * The command tree (docs/cli.md). `dop server …` runs dop's own processes, `dop admin …` looks after an install
 * (on its data folder), `dop local …` runs dop on this machine; the client and resource commands are at the top.
 */
export const SERVER: Record<string, Cmd> = {
  serve, poller, receiver, 'knowledge-worker': knowledgeWorker, toolbox, 'docker-proxy': dockerProxy, 'egress-relay': egressRelay, 'host-helper': hostHelperCmd,
};
export const ADMIN: Record<string, Cmd> = {
  doctor, backup, restore, store: storeAdmin, 'migrate-resources': migrateResources, audit, secret, validate, schema, config, licence, mcp, api,
};
/**
 * The full dop as `dop local up --native` starts it (native-kit.ts): this node and this main.js, the install folder
 * (node_modules and packages/ in it) for the copy `dop local update` can go back to, and core's folder checks.
 */
export async function fullDop(): Promise<import('./native-kit.js').FullDop> {
  const core = await import('@devops-operator/core');
  const main = realpathSync(fileURLToPath(import.meta.url));
  let root: string | undefined;
  for (let d = dirname(main), i = 0; i < 6; d = dirname(d), i++) if (existsSync(join(d, 'node_modules', '@devops-operator', 'core')) && existsSync(join(d, 'packages', 'cli'))) { root = d; break; }
  return { self: [process.execPath, join(dirname(main), 'main.js')], ...(root ? { root } : {}), version: core.buildInfo().version, dirProblem: (p, o) => core.dirProblem(p, o) };
}
const localSub = (sub: string): Cmd => async (rest, io) => local([sub, ...rest], { io, ...(sub === 'update' || sub === 'admin' || sub === 'run' ? { full: await fullDop() } : {}) });
export const LOCAL: Record<string, Cmd> = {
  up: async (rest, io) => localUp(rest, { io, full: await fullDop() }), status: localSub('status'), down: localSub('down'), ps: localSub('ps'), logs: localSub('logs'), admin: localSub('admin'), run: localSub('run'), compose: localSub('compose'), dir: localSub('dir'),
  update: localSub('update'),
};
/** The flat forms that once existed (`dop up`); the newer `dop local …` commands have none. */
const NO_FLAT = new Set(['down', 'status', 'ps', 'logs', 'admin', 'run', 'compose', 'dir', 'update']);
export const TOP: Record<string, Cmd> = {
  // the terminal client of a remote dop (docs/tui.md); the same commands as the small `dop` binary
  login, logout, whoami, tui, contexts, use, profile, knowledge, cluster, clusters: cluster, version, discover, watch, link: linkCommand, connect, helper,
  // the single binary replaces itself; the npm package and the image say how they are updated (docs/upgrade.md)
  update: (rest, io) => selfUpdate(rest, { io }),
  // resources and work of a dop
  get, task, source, operators, kube, connection, findings,
};
export const GROUPS: Record<string, Record<string, Cmd>> = { server: SERVER, admin: ADMIN, local: LOCAL };

/** The group an old flat command moved into: `dop serve` is now `dop server serve`. */
export function groupOf(cmd: string): string | undefined {
  return Object.entries(GROUPS).find(([name, g]) => Object.hasOwn(g, cmd) && !(name === 'local' && NO_FLAT.has(cmd)))?.[0];
}

/** The one-line note of an old form, or undefined. `legacy`: run as `devops-operator`. */
export function deprecation(argv: string[], legacy: boolean): string | undefined {
  const [cmd] = argv;
  const group = cmd ? groupOf(cmd) : undefined;
  const bin = legacy ? 'devops-operator' : 'dop';
  if (group) return `note: \`${bin} ${cmd}\` is now \`dop ${group} ${cmd}\`; the old form works for two more releases (docs/cli.md)`;
  if (legacy) return 'note: `devops-operator` is now `dop`; the old name works for two more releases (docs/cli.md)';
  return undefined;
}

/** The lines of HELP under `dop <group>`, with their continuation lines. */
export function groupHelp(name: string): string {
  const out: string[] = [];
  let inside = false;
  for (const l of HELP.split('\n')) {
    if (/^ {2}dop /.test(l)) inside = l.startsWith(`  dop ${name} `);
    else if (!/^ {6,}/.test(l)) inside = false;
    if (inside) out.push(l);
  }
  return `usage: dop ${name} <command>\n\n${out.join('\n')}`;
}

export async function run(argv: string[], io: Io, o: { legacy?: boolean } = {}): Promise<number> {
  // DOP_TOKEN_FILE and friends: secrets mounted as files instead of environment variables
  const fileErr = envFromFiles();
  if (fileErr) { io.err(fileErr); return 2; }
  const note = deprecation(argv, !!o.legacy);
  if (note) io.err(note);
  const [cmd, ...rest] = argv;
  if (cmd !== undefined && Object.hasOwn(GROUPS, cmd)) {
    const g = GROUPS[cmd]!;
    const [sub, ...more] = rest;
    if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') { io.out(groupHelp(cmd)); return sub === undefined ? 2 : 0; }
    const f = Object.hasOwn(g, sub) ? g[sub] : undefined;
    if (!f) { io.err(`unknown command "dop ${cmd} ${sub}"\n\n${groupHelp(cmd)}`); return 2; }
    return f(more, io);
  }
  if (cmd !== undefined && Object.hasOwn(TOP, cmd)) return TOP[cmd]!(rest, io);
  // the old flat forms (`dop serve`, `devops-operator doctor`): still run, with the note above
  const group = cmd ? groupOf(cmd) : undefined;
  if (group) return GROUPS[group]![cmd!]!(rest, io);
  switch (cmd) {
    case '--version': return version(rest, io);
    case undefined: case 'help': case '--help': case '-h': io.out(HELP); return 0;
    default: io.err(`unknown command "${cmd}"\n\n${HELP}`); return 2;
  }
}

const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const io: Io = { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') };
  run(process.argv.slice(2), io).then(
    (code) => { process.exitCode = code; },
    (e: unknown) => { io.err(e instanceof Error ? e.message : String(e)); process.exitCode = 2; },
  );
}
