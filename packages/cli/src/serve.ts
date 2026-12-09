/**
 * `devops-operator serve`: the core loop (operator on every active task, watches, the outbox) and the HTTP API the
 * dashboard uses (SPEC §11), on 127.0.0.1 by default.
 * `devops-operator api token add|rm|ls`: personal API tokens; the name is who approves, retries and replies.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Io } from './commands.js';
import { open, parse } from './task.js';
import { EXECUTION_HELP, executionConfig } from './execution.js';

export const SERVE_HELP = `devops-operator serve: run the core loop and the dashboard API

usage:
  serve [--listen 127.0.0.1:8770] [--every 30s]   the loop every --every, the API on --listen
        [--wip 3]                                 how many tickets work at once (each with its own agent)
  serve --no-auth [--as <name>] [--roles a,b]     no sign-in: everyone on this machine acts as --as (default: local);
                                                  only on a loopback address, or in the container compose publishes
                                                  on the host's 127.0.0.1 (DOP_IN_CONTAINER=1)
  how work is done (without --docker, commands run on this host with no credentials: dry-run and development only):
${EXECUTION_HELP}
  api token add <name> [--roles a,b]              a personal API token (shown once); the name acts in the dashboard
  api token rm <name>
  api token ls
  api user add <name> [--roles a,b]               sign-in with a one-time code: prints an otpauth:// link once,
                                                  add it to an authenticator app (new seed if the user exists)
  api user rm <name>
  api user ls

common flags: --agents <dir> --data <dir> --ws <name> --model claude | scripted:<file.json>`;

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

/** The dashboard's files, from the package's ui folder only. */
export function uiFile(path: string, dir = UI_DIR): { type: string; body: Buffer } | undefined {
  const full = resolve(dir, `.${decodeURIComponent(path)}`);
  if (!full.startsWith(resolve(dir) + sep)) return undefined;
  const type = TYPES[extname(full)];
  if (!type || !existsSync(full) || !statSync(full).isFile()) return undefined;
  return { type, body: readFileSync(full) };
}

function tokensPath(fl: { f: Record<string, string> }, ws: string): string {
  return join(fl.f.data ?? 'data', ws, 'api-tokens.json');
}

function usersPath(fl: { f: Record<string, string> }, ws: string): string {
  return join(fl.f.data ?? 'data', ws, 'api-users.json');
}

function seconds(s: string): number {
  const m = /^(\d+)(ms|s|m)?$/.exec(s);
  if (!m) throw new Error(`bad duration ${s} (e.g. 30s, 2m)`);
  const n = Number(m[1]);
  return m[2] === 'ms' ? n : m[2] === 'm' ? n * 60_000 : n * 1000;
}

export async function api(args: string[], io: Io): Promise<number> {
  const [what, sub, ...rest] = args;
  if (!['token', 'user'].includes(what ?? '') || !['add', 'rm', 'ls'].includes(sub ?? '')) { io.err(SERVE_HELP); return 2; }
  const fl = parse(rest);
  const { loadCatalogue } = await import('@devops-operator/resources');
  const cat = loadCatalogue(fl.f.agents ?? 'agents');
  const wss = cat.ofKind('Workspace').map((e) => e.name);
  const ws = fl.f.ws ?? wss[0];
  if (!ws || !wss.includes(ws)) { io.err(`unknown workspace "${ws ?? ''}"`); return 2; }
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(fl.f.data ?? 'data', ws), { recursive: true, mode: 0o700 });
  const core = await import('@devops-operator/core');
  const roles = fl.f.roles ? fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean) : [];
  if (what === 'user') {
    const u = new core.ApiUsers(usersPath(fl, ws));
    if (sub === 'ls') {
      const l = u.list();
      io.out(l.length ? l.map((e) => `${e.name}${e.roles.length ? ` (${e.roles.join(', ')})` : ''}  ${new Date(e.created).toISOString().slice(0, 10)}`).join('\n') : 'no users');
      return 0;
    }
    const name = fl.pos[0];
    if (!name) { io.err(`usage: devops-operator api user ${sub} <name>`); return 2; }
    if (sub === 'rm') {
      if (!u.remove(name)) { io.err(`no user ${name}`); return 1; }
      io.out(`user ${name} removed`);
      return 0;
    }
    try {
      const r = u.add(name, roles, `devops-operator ${ws}`);
      io.out(`${r.uri}\n\nadd this link to ${name}'s authenticator app (or type the key ${r.secret}); it is shown only now.\nThen sign in to the dashboard with the name ${name} and the 6-digit code.`);
      return 0;
    } catch (e) { io.err((e as Error).message); return 1; }
  }
  const t = new core.ApiTokens(tokensPath(fl, ws));
  if (sub === 'ls') {
    const l = t.list();
    io.out(l.length ? l.map((e) => `${e.name}${e.roles.length ? ` (${e.roles.join(', ')})` : ''}  ${new Date(e.created).toISOString().slice(0, 10)}`).join('\n') : 'no tokens');
    return 0;
  }
  const name = fl.pos[0];
  if (!name) { io.err(`usage: devops-operator api token ${sub} <name>`); return 2; }
  if (sub === 'rm') {
    if (!t.remove(name)) { io.err(`no token for ${name}`); return 1; }
    io.out(`token of ${name} removed`);
    return 0;
  }
  try {
    const token = t.add(name, roles);
    io.out(`${token}\n\nthe token of ${name} for workspace ${ws}; it is shown only now. Sign in to the dashboard with it.`);
    return 0;
  } catch (e) { io.err((e as Error).message); return 1; }
}

export async function serve(args: string[], io: Io, opts: { signal?: AbortSignal; onListen?: (port: number) => void } = {}): Promise<number> {
  const fl = parse(args);
  if (fl.pos[0] === 'help' || fl.f.help !== undefined) { io.out(SERVE_HELP); return 0; }
  let everyMs: number;
  try { everyMs = seconds(fl.f.every ?? '30s'); } catch (e) { io.err((e as Error).message); return 2; }
  const wip = Number(fl.f.wip ?? '3');
  if (!Number.isInteger(wip) || wip < 1 || wip > 50) { io.err('--wip is a whole number from 1 to 50'); return 2; }
  const [host, portS] = (fl.f.listen ?? '127.0.0.1:8770').split(/:(?=\d+$)/);
  const port = Number(portS);
  if (!host || !Number.isInteger(port)) { io.err('--listen host:port'); return 2; }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (fl.f['no-auth'] !== undefined && !loopback && process.env.DOP_IN_CONTAINER !== '1') {
    io.err(`--no-auth only listens on 127.0.0.1: anyone who reaches ${host} could approve production steps`);
    return 2;
  }
  if (!loopback && process.env.DOP_IN_CONTAINER !== '1') io.err(`warning: the API listens on ${host}: put it behind TLS and keep it off the internet`);

  const exec = executionConfig(fl.f);
  if (typeof exec === 'string') { io.err(exec); return 2; }
  const w = await open(fl, io, exec);
  if (!w) return 2;
  for (const line of w.exec?.summary ?? []) io.err(line);
  // containers left by a crash: a ticket that is not active any more has no worker
  if (w.exec?.workers) {
    try {
      const gone = await w.exec.workers.reap(() => false);
      if (gone.length) io.err(`workers: removed ${gone.length} left from before (${gone.join(', ')})`);
    } catch (e) { io.err(`workers: Docker does not answer at ${exec.docker}: ${(e as Error).message}`); w.store.close(); w.config.close(); await w.exec.close(); return 2; }
  }
  const core = await import('@devops-operator/core');
  const tokens = new core.ApiTokens(tokensPath(fl, w.ws));
  const users = new core.ApiUsers(usersPath(fl, w.ws));
  const noAuth = fl.f['no-auth'] !== undefined
    ? { name: fl.f.as || 'local', roles: fl.f.roles ? fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean) : [] }
    : undefined;
  if (noAuth) {
    io.err(`warning: no sign-in: everyone on this machine acts as ${noAuth.name}${noAuth.roles.length ? ` (${noAuth.roles.join(', ')})` : ''} and is recorded so in the audit`);
    // 127.0.0.1 is one address for every OS user of the machine: another account's programs reach it too
    io.err('warning: other user accounts on this computer reach 127.0.0.1 too; with more than one account in use, sign in instead (api user add)');
    w.store.audit({ actor: noAuth.name, kind: 'api.no-auth', data: { roles: noAuth.roles, listen: `${host}:${port}` } });
  } else if (!tokens.list().length && !users.list().length) io.err(`warning: nobody can sign in yet; add someone: devops-operator api user add <name> --ws ${w.ws}`);
  // one set of runs for the loop and the API: a ticket never runs twice at once, at most --wip run side by side
  const runs = new core.TaskRuns((k) => w.op.run(k), { wip, log: (s) => io.err(s) });
  const daemon = new core.Daemon({ operator: w.op, store: w.store, watcher: w.watcher, flowScan: { workspace: w.ws }, runs, settleMs: 1000, ...(w.exec?.broker ? { probes: { broker: w.exec.broker } } : {}), log: (s) => io.err(s) });
  const server = new core.ApiServer({
    store: w.store, operator: w.op, runs, catalogue: w.settings.catalogue, settings: w.settings, workspace: w.ws, tokens, users, ...(noAuth ? { noAuth } : {}),
    health: () => core.credentialHealth(w.store, w.ws), log: (s) => io.err(s), ui: (p) => uiFile(p),
  });
  const ac = new AbortController();
  const stop = () => ac.abort();
  opts.signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const a = await server.listen(port, host);
    io.out(`devops-operator ${w.ws}: API on http://${host}:${a.port}, loop every ${everyMs / 1000}s, up to ${wip} tickets at once`);
    opts.onListen?.(a.port);
    await daemon.serve(everyMs, ac.signal);
    return 0;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await server.close();
    await w.exec?.close();
    w.store.close();
    w.config.close();
  }
}
