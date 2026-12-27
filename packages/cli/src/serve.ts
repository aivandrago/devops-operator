/**
 * `dop server serve`: the core loop (operator on every active task, watches, the outbox) and the HTTP API the
 * dashboard uses (SPEC §11), on 127.0.0.1 by default.
 * `dop admin api token add|rm|ls`: personal API tokens; the name is who approves, retries and replies.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Io } from './commands.js';
import type { KubeApi } from '@devops-operator/core';
import { open, parse, profilesKnown } from './task.js';
import { EXECUTION_HELP, executionConfig } from './execution.js';

export const SERVE_HELP = `dop server serve: run the core loop and the dashboard API

usage:
  serve [--listen 127.0.0.1:8770] [--every 30s]   the loop every --every, the API on --listen
        [--wip 3]                                 how many tickets work at once (each with its own agent)
        [--ws a,b | --ws all]                     several profiles on one address, with a switcher: /w/<name>/
  serve --no-auth [--as <name>] [--roles a,b]     no sign-in: everyone on this machine acts as --as (default: local);
                                                  only on a loopback address, or in the container compose publishes
                                                  on the host's 127.0.0.1 (DOP_IN_CONTAINER=1)
  how work is done (without --docker or --workers kubernetes, commands run on this host with no credentials: dry-run and development only):
${EXECUTION_HELP}
  sign-in by environment: DOP_TOKEN (32 characters or more) signs in as DOP_TOKEN_NAME (default admin) with
  DOP_TOKEN_ROLES (a,b); without it, and with nobody set up below, each start makes a token and prints it
  api token add <name> [--roles a,b]              a personal API token (shown once); the name acts in the dashboard
  api token rm <name>
  api token ls                                    personal tokens, then poller tokens
  api token add-poller <name> [--groups intakes,sources,checks] [--receiver] [--no-pollers]
                                                  a token for poller pods (shown once): it may only use the internal
                                                  API (heartbeats, pushes), never sign in, read a task or approve;
                                                  --receiver also lets it forward Alertmanager webhooks
  api token rm-poller <name>
  api token add-mcp <name> [--scopes a,b]         an MCP token (shown once) for POST /api/mcp and dop admin mcp;
                                                  scopes: tasks:read findings:read approvals:read health:read
                                                  knowledge:read (the default: all of these) tasks:message tasks:open
                                                  decisions:ask decisions:read work:report.
                                                  It never signs in and nothing it calls approves (docs/mcp.md)
  api token rm-mcp <name>
  DOP_MCP=off                                     no /api/mcp at all
  DOP_HYPERHANDS=off                              the Hyperhands service cannot be linked (Sources → Systems → List)
  DOP_HYPERHANDS_URL=<https://…>                  the service address offered when linking (default https://hyperhands.dev)
  pollers in their own pods (SPEC §11.1.1):
  DOP_POLLERS=inline|external                     inline (default): core runs every poller. external: poller pods run
                                                  the intakes, sources and the looks of the waits (checks); core runs
                                                  a group itself when no pod of it beats
  DOP_POLLER_EGRESS=direct|proxy                  proxy: poller pods reach their services only through core's egress
                                                  proxy (DOP_EGRESS), to the hosts of their assignment
                                                  (DOP_POLLER_EGRESS_URL: the proxy as pods reach it)
  --internal-listen 0.0.0.0:8771                  the internal API for poller pods on its own port (DOP_INTERNAL_LISTEN);
                                                  the dashboard's port then refuses it
  DOP_POLLER_TOKEN_FILE=<file>                    a poller token core accepts for every group and the receiver; made
                                                  (0600) when the file does not exist
  DOP_POLLER_TOKENS_DIR=<dir>                     one token per deployment: files intakes, sources, checks, receiver; each
                                                  may run only its group (receiver: only forward webhooks); a missing
                                                  file is made (0600) when the folder is writable
  api machine add <skt source> <machine>          a token for skt-agent on a plain machine: it may only send the report of
                                                  that machine to that source (Source with machines: true); shown once
  api machine rm <skt source> <machine>
  api machine ls
  api user add <name> [--roles a,b]               sign-in with a one-time code: prints an otpauth:// link once,
                                                  add it to an authenticator app (new seed if the user exists)
  api user rm <name>
  api user ls
  DOP_SOLO_OWNER=<name>                           solo owner mode: one person uses this install, so a change that waits
                                                  for a second person would wait forever. <name> may approve their own
                                                  change, with a typed confirmation, while the users above (api user ls)
                                                  are exactly <name>; a second user turns it off. Tokens never can.
                                                  Set here only: nothing in the dashboard or the API turns it on
  DOP_TWO_PERSON=true|false                       the two-person rule where the Policy does not set approvals.twoPerson
                                                  (default true: a W1 change waits for a second person, never its
                                                  author). false: any person signed in with a code approves any change,
                                                  their own too; agents, MCP, Hyperhands and API tokens never do
  cloud accounts by federation (SPEC §5.18, docs/cloud-identity.md):
  DOP_OIDC_ISSUER=<https://dashboard>             dop's OIDC issuer: clouds fetch /.well-known/openid-configuration and
                                                  /.well-known/jwks.json there; tokens carry it as iss
  DOP_OIDC_KEYS=<dir>                             its signing keys (a mounted Secret): current.pem signs, next.pem and
                                                  previous.pem are published too (rotation with overlap). RSA, 2048+
  DOP_CLOUD=off                                   no cloud accounts and no cloud poller
  DOP_CLOUD_POLLER=off                            cloud accounts without the poller (Check access and Read now only)
  DOP_CANVAS=all|<profile>,<profile>|off          the Canvas view (one map of the profile to pan and zoom) as the
                                                  start page in these profiles, for people who did not choose
                                                  themselves (Settings → Appearance). Default off
  source token <name>                             the webhook token of a pushed Alertmanager source (receive: true):
                                                  made and printed once; it may only POST that source's webhook
  source token <name> --rotate                    a new token; the old one stops working at once
  source token <name> --revoke                    no token: every webhook to it is refused
  source tokens                                   which pushed sources have a token, and since when

common flags: --agents <dir> --data <dir> --ws <name> --model claude`;

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

/** This build: DOP_BUILD (the image tag) when set, else a hash of the dashboard page and the code that runs, so a page from an older build can tell. */
export function buildId(dir = UI_DIR, code = fileURLToPath(import.meta.url)): string {
  if (process.env.DOP_BUILD && /^[\w.-]{1,64}$/.test(process.env.DOP_BUILD)) return process.env.DOP_BUILD;
  const h = createHash('sha256');
  for (const f of [join(dir, 'index.html'), code]) if (existsSync(f)) h.update(readFileSync(f));
  return h.digest('hex').slice(0, 12);
}

/** Equal strings, compared in constant time (tokens). */
function sameText(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

/**
 * DOP_CANVAS: in which profiles the Canvas view is on for people who did not choose (SPEC §11.4). Empty, off, false, no,
 * 0: none; all, on, true, yes, 1: every profile; else a comma-separated list of profile names (an old name of a renamed
 * profile counts too). Anything else is an error.
 */
export function parseCanvas(v: string | undefined): (ws: string, aliases?: string[]) => boolean {
  const t = (v ?? '').trim().toLowerCase();
  if (!t || ['off', 'false', 'no', '0'].includes(t)) return () => false;
  if (['all', 'on', 'true', 'yes', '1'].includes(t)) return () => true;
  const names = t.split(',').map((x) => x.trim()).filter(Boolean);
  const bad = names.find((x) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(x));
  if (bad !== undefined) throw new Error(`DOP_CANVAS is all, off, or profile names separated by commas: "${bad}" is not a profile name`);
  return (ws, aliases = []) => names.includes(ws) || aliases.some((a) => names.includes(a));
}

/**
 * The IPv4 gateways of the default routes in /proc/net/route. In the core container, a connection to the port Docker
 * publishes on the host's 127.0.0.1 arrives from there, so `--no-auth` counts it as this machine.
 */
export function defaultGateways(route: string): string[] {
  const out: string[] = [];
  for (const l of route.split('\n').slice(1)) {
    const [, dest, gw, flags] = l.trim().split(/\s+/);
    // the default route (destination 0), through a gateway (flag RTF_GATEWAY = 2); the address is little-endian hex
    if (dest !== '00000000' || !gw || !/^[0-9A-Fa-f]{8}$/.test(gw) || !(parseInt(flags ?? '0', 16) & 2)) continue;
    const ip = [3, 2, 1, 0].map((i) => parseInt(gw.slice(i * 2, i * 2 + 2), 16)).join('.');
    if (ip !== '0.0.0.0' && !out.includes(ip)) out.push(ip);
  }
  return out;
}

/** The dashboard's files, from the package's ui folder only. */
export function uiFile(path: string, dir = UI_DIR): { type: string; body: Buffer } | undefined {
  let name: string;
  // a bad escape (`/%ff`) is a missing file, never an exception in the request handler
  try { name = decodeURIComponent(path); } catch { return undefined; }
  if (name.includes('\0')) return undefined;
  const full = resolve(dir, `.${name}`);
  if (!full.startsWith(resolve(dir) + sep)) return undefined;
  const type = TYPES[extname(full)];
  if (!type || !existsSync(full) || !statSync(full).isFile()) return undefined;
  return { type, body: readFileSync(full) };
}

function tokensPath(fl: { f: Record<string, string> }, ws: string): string {
  return join(fl.f.data ?? 'data', ws, 'api-tokens.json');
}

function machinesPath(fl: { f: Record<string, string> }, ws: string): string {
  return join(fl.f.data ?? 'data', ws, 'machine-tokens.json');
}

function sourceTokensPath(fl: { f: Record<string, string> }, ws: string): string {
  return join(fl.f.data ?? 'data', ws, 'source-tokens.json');
}

function pollerTokensPath(fl: { f: Record<string, string> }, ws: string): string {
  return join(fl.f.data ?? 'data', ws, 'poller-tokens.json');
}

function mcpTokensPath(fl: { f: Record<string, string> }, ws: string): string {
  return join(fl.f.data ?? 'data', ws, 'mcp-tokens.json');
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
  if (!['token', 'user', 'machine'].includes(what ?? '') || !['add', 'rm', 'ls', ...(what === 'token' ? ['add-poller', 'rm-poller', 'add-mcp', 'rm-mcp'] : [])].includes(sub ?? '')) { io.err(SERVE_HELP); return 2; }
  const fl = parse(rest);
  const k = await profilesKnown(fl.f.agents ?? 'agents', fl.f.data ?? 'data', { archived: true });
  const ws = await pickWs(fl, k, io);
  if (!ws) return 2;
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(fl.f.data ?? 'data', ws), { recursive: true, mode: 0o700 });
  const core = await import('@devops-operator/core');
  const roles = fl.f.roles ? fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean) : [];
  if (what === 'user') {
    // the people of the profile: Settings → People keeps them in config.db (seeds encrypted); this command writes the
    // older file, which a running core takes in when it changes, and removes from both
    const { openProfileConfig, peopleStoreFor } = await import('@devops-operator/state');
    const data = fl.f.data ?? 'data';
    const table = peopleStoreFor(openProfileConfig(data, ws), ws, () => undefined);
    const u = new core.ApiUsers(usersPath(fl, ws));
    if (sub === 'ls') {
      const inTable = table.list();
      const l = [...inTable, ...u.list().filter((e) => !inTable.some((x) => x.name === e.name))].sort((a, b) => a.name.localeCompare(b.name)) as { name: string; roles: string[]; created: number; email?: string }[];
      io.out(l.length ? l.map((e) => `${e.name}${e.roles.length ? ` (${e.roles.join(', ')})` : ''}${e.email ? ` <${e.email}>` : ''}  ${new Date(e.created).toISOString().slice(0, 10)}`).join('\n') : 'no users');
      return 0;
    }
    const name = fl.pos[0];
    if (!name) { io.err(`usage: dop admin api user ${sub} <name>`); return 2; }
    if (sub === 'rm') {
      const a = u.remove(name);
      const b = table.remove(name);
      if (!a && !b) { io.err(`no user ${name}`); return 1; }
      io.out(`user ${name} removed`);
      return 0;
    }
    try {
      const r = u.add(name, roles, `devops-operator ${ws}`);
      io.out(`${r.uri}\n\nadd this link to ${name}'s authenticator app (or type the key ${r.secret}); it is shown only now.\nThen sign in to the dashboard with the name ${name} and the 6-digit code.`);
      return 0;
    } catch (e) { io.err((e as Error).message); return 1; }
  }
  if (what === 'machine') {
    // a machine token may only send the skt-agent report of that machine to that source
    const m = new core.ApiTokens(machinesPath(fl, ws));
    if (sub === 'ls') {
      const l = m.list();
      io.out(l.length ? l.map((e) => `${e.name}  ${new Date(e.created).toISOString().slice(0, 10)}`).join('\n') : 'no machine tokens');
      return 0;
    }
    const [source, node] = fl.pos;
    if (!source || !node) { io.err(`usage: dop admin api machine ${sub} <skt source> <machine>`); return 2; }
    if (sub === 'rm') {
      if (!m.remove(`${source}.${node}`)) { io.err(`no token for ${node} in ${source}`); return 1; }
      io.out(`token of ${node} in ${source} removed; its last report stays until: dop admin api machine forget`);
      return 0;
    }
    // the catalogue in force (config.db over the folder): a source added in the dashboard counts once it is approved
    const { open } = await import('./task.js');
    const w = await open({ ...fl, f: { ...fl.f, ws, model: 'none' } }, io);
    if (!w) return 2;
    let spec: { type?: string; machines?: boolean } | undefined;
    try {
      const src = w.settings.catalogue.ofKind('Source').find((e) => e.name === source && (!e.workspace || e.workspace === ws));
      spec = src?.resource?.spec as typeof spec;
    } finally { w.store.close(); w.config.close(); }
    if (spec?.type !== 'skt' || !spec.machines) { io.err(`no skt source "${source}" with machines: true in force in workspace ${ws} (a new one waits for its approval first)`); return 1; }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(node)) { io.err('a machine name is its node name in the report: letters, digits, . _ -'); return 2; }
    try {
      const token = m.add(`${source}.${node}`, [`source:${source}`, `node:${node}`]);
      io.out(`${token}\n\nthe token of ${node} for ${source}; it is shown only now. On the machine:\n  install -m 600 /dev/stdin /etc/skt/report-token   (paste it, then Ctrl-D)\nand in /etc/skt/config.yaml:\n  report:\n    url: https://<this dashboard>/w/${ws}/api/skt/report\n    tokenFile: /etc/skt/report-token`);
      return 0;
    } catch (e) { io.err((e as Error).message); return 1; }
  }
  const t = new core.ApiTokens(tokensPath(fl, ws));
  const pt = new core.ApiTokens(pollerTokensPath(fl, ws));
  const mt = new core.ApiTokens(mcpTokensPath(fl, ws));
  if (sub === 'ls') {
    const l = t.list();
    const p = pt.list();
    const m = mt.list();
    io.out([l.length ? l.map((e) => `${e.name}${e.roles.length ? ` (${e.roles.join(', ')})` : ''}  ${new Date(e.created).toISOString().slice(0, 10)}`).join('\n') : 'no tokens',
      ...(p.length ? ['poller tokens:', ...p.map((e) => `  ${e.name} (${e.roles.join(', ')})  ${new Date(e.created).toISOString().slice(0, 10)}`)] : []),
      ...(m.length ? ['MCP tokens:', ...m.map((e) => `  ${e.name} (${e.roles.map((r) => r.replace(/^scope:/, '')).join(', ')})  ${new Date(e.created).toISOString().slice(0, 10)}`)] : [])].join('\n'));
    return 0;
  }
  if (sub === 'add-mcp' || sub === 'rm-mcp') {
    const name = fl.pos[0];
    if (!name) { io.err(`usage: dop admin api token ${sub} <name>${sub === 'add-mcp' ? ' [--scopes a,b]' : ''}`); return 2; }
    if (sub === 'rm-mcp') {
      if (!mt.remove(name)) { io.err(`no MCP token ${name}`); return 1; }
      io.out(`MCP token ${name} removed: its calls are refused from now on`);
      return 0;
    }
    const scopes = fl.f.scopes ? fl.f.scopes.split(',').map((x) => x.trim()).filter(Boolean) : core.READ_SCOPES;
    // control is never a static token's: only a person's Claude connector (OAuth) carries it
    const bad = scopes.filter((x) => !core.isMcpScope(x) || x === 'control');
    if (bad.length || !scopes.length) { io.err(`--scopes: some of ${core.STATIC_SCOPES.join(', ')} (control only through the Claude connector)`); return 2; }
    try {
      const token = mt.add(name, [...new Set(scopes)].map((x) => `scope:${x}`), 'dopmcp_');
      io.out(`${token}\n\nthe MCP token ${name} for workspace ${ws} (${scopes.join(', ')}); it is shown only now. It opens only POST /api/mcp: give it to dop admin mcp (--token-file) or to an MCP client as a Bearer token.`);
      return 0;
    } catch (e) { io.err((e as Error).message); return 1; }
  }
  if (sub === 'add-poller' || sub === 'rm-poller') {
    const name = fl.pos[0];
    if (!name) { io.err(`usage: dop admin api token ${sub} <name>`); return 2; }
    if (sub === 'rm-poller') {
      if (!pt.remove(name)) { io.err(`no poller token ${name}`); return 1; }
      io.out(`poller token ${name} removed: its pods are refused from now on`);
      return 0;
    }
    const groups = fl.f.groups ? fl.f.groups.split(',').map((g) => g.trim()).filter(Boolean) : [];
    const bad = groups.filter((g) => !core.POLLER_GROUPS.includes(g as never));
    if (bad.length) { io.err(`--groups: ${core.POLLER_GROUPS.join(', ')}`); return 2; }
    const pollers = fl.f['no-pollers'] === undefined;
    if (!pollers && fl.f.receiver === undefined) { io.err('--no-pollers without --receiver: the token could do nothing'); return 2; }
    const r = [...(pollers ? ['pollers', ...groups.map((g) => `group:${g}`)] : []), ...(fl.f.receiver !== undefined ? ['receiver'] : [])];
    try {
      const token = pt.add(name, r, 'doppl_');
      io.out(`${token}\n\nthe poller token ${name} for workspace ${ws} (${r.join(', ')}); it is shown only now. It opens only the internal API: put it in the Secret or file the poller pod reads (--token-file).`);
      return 0;
    } catch (e) { io.err((e as Error).message); return 1; }
  }
  const name = fl.pos[0];
  if (!name) { io.err(`usage: dop admin api token ${sub} <name>`); return 2; }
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

export const SOURCE_HELP = `dop source: tokens of pushed Alertmanager sources (Source type alertmanager, receive: true)

usage:
  source token <name>              make the token of the source and print it once (only its hash is kept)
  source token <name> --rotate     a new token; the old one stops working at once
  source token <name> --revoke     remove its token: every webhook is refused until a new one is made
  source tokens                    the pushed sources and when their token was made

The Alertmanager sends it as "Authorization: Bearer <token>" to
  https://<dashboard>/api/sources/<name>/alertmanager      (with several profiles: /w/<profile>/api/sources/<name>/alertmanager)
The token is not a sign-in: it opens nothing else, and a person's token is not taken there.

common flags: --agents <dir> --data <dir> --ws <name>`;

/**
 * The profile of --ws (a former name opens the profile itself; SPEC §9.1.7), or the first one. Refused while the
 * data of a former name still waits to move: the next start of core (or any command that opens it) moves it.
 */
async function pickWs(fl: { f: Record<string, string> }, k: Awaited<ReturnType<typeof profilesKnown>>, io: Io): Promise<string | undefined> {
  const wss = [...k.folder, ...k.made];
  const asked = fl.f.ws;
  const ws = asked ? (wss.includes(asked) ? asked : k.aliases[asked]) : wss[0];
  if (!ws || !wss.includes(ws)) { io.err(`unknown workspace "${asked ?? ''}"`); return undefined; }
  const { renamePending } = await import('@devops-operator/core');
  const old = Object.entries(k.aliases).find(([a, w]) => w === ws && renamePending(fl.f.data ?? 'data', a, ws));
  if (old) { io.err(`profile ${ws} was renamed from ${old[0]} and its data has not moved yet: start core (serve) once, then run this again`); return undefined; }
  return ws;
}

/** `dop source token <name> [--rotate|--revoke]`, `source tokens`. */
export async function source(args: string[], io: Io): Promise<number> {
  const fl = parse(args);
  const [what, name] = fl.pos;
  if (what !== 'token' && what !== 'tokens') { io.err(SOURCE_HELP); return 2; }
  const k = await profilesKnown(fl.f.agents ?? 'agents', fl.f.data ?? 'data', { archived: true });
  const ws = await pickWs(fl, k, io);
  if (!ws) return 2;
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(fl.f.data ?? 'data', ws), { recursive: true, mode: 0o700 });
  const core = await import('@devops-operator/core');
  const t = new core.ApiTokens(sourceTokensPath(fl, ws));
  const have = t.list();
  if (what === 'tokens') {
    io.out(have.length ? have.map((e) => `${e.name}  ${new Date(e.created).toISOString().slice(0, 16).replace('T', ' ')} UTC`).join('\n') : 'no source tokens');
    return 0;
  }
  if (!name) { io.err('usage: dop source token <name> [--rotate | --revoke]'); return 2; }
  if (fl.f.rotate && fl.f.revoke) { io.err('--rotate or --revoke, not both'); return 2; }
  const old = have.find((e) => e.name === name);
  if (fl.f.revoke) {
    if (!t.remove(name)) { io.err(`source ${name} has no token`); return 1; }
    io.out(`token of ${name} removed: its webhooks are refused (401) until a new one is made`);
    return 0;
  }
  if (old && !fl.f.rotate) {
    io.err(`source ${name} has a token since ${new Date(old.created).toISOString().slice(0, 10)}; it was shown once and only its hash is kept.\nA new one (the old one stops working at once): dop source token ${name} --rotate`);
    return 1;
  }
  // the catalogue in force (config.db over the folder): a source added in the dashboard counts once it is approved
  const w = await open({ ...fl, f: { ...fl.f, ws, model: 'none' } }, io);
  if (!w) return 2;
  let spec: { type?: string; alertmanager?: { receive?: boolean } } | undefined;
  try {
    const src = w.settings.catalogue.ofKind('Source').find((e) => e.name === name && (!e.workspace || e.workspace === ws));
    spec = src?.resource?.spec as typeof spec;
    if (spec?.type === 'alertmanager' && spec.alertmanager?.receive) w.store.audit({ actor: process.env.USER || 'cli', kind: 'source.token', data: { source: name, change: old ? 'rotated' : 'made', via: 'cli' } });
  } finally { w.store.close(); w.config.close(); }
  if (spec?.type !== 'alertmanager' || !spec.alertmanager?.receive) { io.err(`no alertmanager source "${name}" with receive: true in force in workspace ${ws} (a new one waits for its approval first)`); return 1; }
  const token = t.add(name, [`source:${name}`], 'dopam_');
  io.out(`${token}\n\nthe webhook token of source ${name}; it is shown only now${old ? ' (the old one stops working now)' : ''}. On the Alertmanager host:\n  install -m 600 -o <alertmanager user> /dev/stdin /etc/alertmanager/devops-operator.token   (paste it, then Ctrl-D)\nand in alertmanager.yml a receiver with\n  webhook_configs:\n    - url: https://<this dashboard>/api/sources/${name}/alertmanager\n      send_resolved: true\n      http_config: { authorization: { type: Bearer, credentials_file: /etc/alertmanager/devops-operator.token } }`);
  return 0;
}

/** In dry-run nothing is written outside, also not a comment on the ticket: the plan is in the dashboard only. */
export function policyWrites(cat: import('@devops-operator/resources').Catalogue, ws: string): boolean {
  return (policyOf(cat, ws)?.spec.autonomy ?? 'dry-run') !== 'dry-run';
}

type Cat = import('@devops-operator/resources').Catalogue;
function policyOf(cat: Cat, ws: string): import('@devops-operator/resources').Policy | undefined {
  const w = cat.find('Workspace', ws)?.resource as import('@devops-operator/resources').Workspace | undefined;
  return cat.find('Policy', w?.spec.policy ?? 'default', ws)?.resource as import('@devops-operator/resources').Policy | undefined;
}

/** Sorting is cheap work: without a named model it never falls back to the profile's big one. */
export function slackModel(cat: Cat, ws: string, use: 'sort' | 'reply', config?: string): string {
  const w = cat.find('Workspace', ws)?.resource as import('@devops-operator/resources').Workspace | undefined;
  const name = config ?? (use === 'reply' ? w?.spec.model : undefined);
  const m = name ? (cat.find('ModelConfig', name, ws)?.resource as import('@devops-operator/resources').ModelConfig | undefined)?.spec.model : undefined;
  return m ?? (use === 'sort' ? 'claude-haiku-5-5' : 'claude-sonnet-5-5');
}

export async function serve(args: string[], io: Io, opts: { signal?: AbortSignal; onListen?: (port: number) => void; kube?: KubeApi; sshRunner?: import('@devops-operator/core').SshRunner; /** Tests: how psql and mysql run, and where names resolve. */ db?: { exec?: import('@devops-operator/core').DbExec; resolve?: (host: string) => Promise<string[]> }; /** Tests: how cloud accounts reach their clouds (an emulator, or a refusal). */ cloudFetch?: import('@devops-operator/core').CloudFetch } = {}): Promise<number> {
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

  const pollersMode = (fl.f.pollers ?? process.env.DOP_POLLERS ?? 'inline').trim() || 'inline';
  if (pollersMode !== 'inline' && pollersMode !== 'external') { io.err('DOP_POLLERS (--pollers) is inline or external'); return 2; }
  const pollerEgress = (process.env.DOP_POLLER_EGRESS ?? 'direct').trim() || 'direct';
  if (pollerEgress !== 'direct' && pollerEgress !== 'proxy') { io.err('DOP_POLLER_EGRESS is direct or proxy'); return 2; }
  const internalAt = fl.f['internal-listen'] ?? process.env.DOP_INTERNAL_LISTEN;
  let internal: { host: string; port: number } | undefined;
  if (internalAt) {
    const [ih, ip] = internalAt.split(/:(?=\d+$)/);
    if (!ih || !Number.isInteger(Number(ip)) || (port !== 0 && Number(ip) === port)) { io.err('--internal-listen host:port, another port than --listen'); return 2; }
    internal = { host: ih, port: Number(ip) };
  }
  // the token poller pods and the receiver bring along: the same file in both (a shared volume, or one Secret)
  let pollerToken: string | undefined;
  const ptFile = process.env.DOP_POLLER_TOKEN_FILE;
  if (ptFile) {
    try { pollerToken = pollerTokenFile(ptFile); } catch (e) { io.err(`DOP_POLLER_TOKEN_FILE: ${(e as Error).message}`); return 2; }
  }
  // one token per poller deployment (pollers-intakes, pollers-sources, receiver): each may do only its own part
  const groupTokens: { name: string; roles: string[]; token: string }[] = [];
  const ptDir = process.env.DOP_POLLER_TOKENS_DIR;
  if (ptDir) {
    for (const [file, roles] of Object.entries(GROUP_TOKENS)) {
      try { groupTokens.push({ name: `pollers-${file}`, roles, token: pollerTokenFile(join(ptDir, file)) }); } catch (e) { io.err(`DOP_POLLER_TOKENS_DIR: ${file}: ${(e as Error).message}`); }
    }
    if (!groupTokens.length) { io.err(`DOP_POLLER_TOKENS_DIR: no token in ${ptDir} (files ${Object.keys(GROUP_TOKENS).join(', ')})`); return 2; }
  }

  const exec = executionConfig(fl.f);
  if (typeof exec === 'string') { io.err(exec); return 2; }
  const picked = await profileNames(fl, io);
  if (!picked) return 2;
  const names = picked.names;
  const withWorkers = !!(exec.docker || exec.kubernetes);
  if (picked.folder.length > 1 && withWorkers) {
    io.err('several profiles with workers: run one serve per profile (--ws <name>), so that no worker shares a Docker proxy, a workers namespace or an egress proxy with another profile');
    return 2;
  }
  type Opened = NonNullable<Awaited<ReturnType<typeof open>>>;
  // profiles made in Settings → Profiles share no workers: with workers they plan only (a serve of their own runs them)
  const openOne = (ws: string) => (withWorkers && !picked.folder.includes(ws) ? open({ ...fl, f: { ...fl.f, ws } }, io, undefined, { noHost: true, serve: true, ...(opts.db ? { db: opts.db } : {}) }) : open({ ...fl, f: { ...fl.f, ws } }, io, exec, { serve: true, ...(opts.db ? { db: opts.db } : {}) }));
  const opened: Opened[] = [];
  const closeOne = async (w: Opened) => { await w.exec?.close(); w.store.close(); w.config.close(); };
  const closeAll = async () => { for (const w of opened.splice(0)) await closeOne(w); };
  for (const ws of names) {
    const w = await openOne(ws);
    if (!w) { await closeAll(); return 2; }
    opened.push(w);
  }
  // commands that core starts must not inherit it
  // solo owner mode is read here only: the environment of the install, never the dashboard, the API or a resource
  const soloOwner = process.env.DOP_SOLO_OWNER?.trim() || undefined;
  if (soloOwner && !/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(soloOwner)) { io.err('DOP_SOLO_OWNER is a user name (api user add <name>): letters, digits, . _ -'); return 2; }
  const given = process.env.DOP_TOKEN?.trim();
  delete process.env.DOP_TOKEN;
  const core = await import('@devops-operator/core');
  // the two-person rule where the Policy does not say (two-person.ts): the environment of the install
  let twoPerson: boolean | undefined;
  try { twoPerson = core.parseTwoPerson(process.env.DOP_TWO_PERSON); } catch (e) { io.err((e as Error).message); return 2; }
  // dop's OIDC issuer (SPEC §5.18): the keys of a mounted Secret; without both settings nothing is minted
  let issuer: InstanceType<typeof core.OidcIssuer> | undefined;
  const issUrl = process.env.DOP_OIDC_ISSUER?.trim();
  const issKeys = process.env.DOP_OIDC_KEYS?.trim();
  if (issUrl || issKeys) {
    if (!issUrl || !issKeys) { io.err('DOP_OIDC_ISSUER and DOP_OIDC_KEYS go together: the issuer address and the folder of its keys'); return 2; }
    try { issuer = core.OidcIssuer.fromDir(issUrl, issKeys, { allowHttp: true }); } catch (e) { io.err(`OIDC issuer: ${(e as Error).message}`); return 2; }
    io.err(`OIDC issuer ${issuer.issuer}: ${issuer.info().keys.map((k) => `${k.role} ${k.kid.slice(0, 12)}`).join(', ')}`);
  }
  const cloudOff = process.env.DOP_CLOUD === 'off';
  const cloudPoll = process.env.DOP_CLOUD_POLLER !== 'off';
  let canvasIn: (ws: string, aliases?: string[]) => boolean;
  try { canvasIn = parseCanvas(process.env.DOP_CANVAS); } catch (e) { io.err((e as Error).message); return 2; }
  const { loadCatalogue } = await import('@devops-operator/resources');
  // in the core container (compose, not Kubernetes) the host's 127.0.0.1 port arrives from the default gateway
  let peers: string[] = [];
  if (fl.f['no-auth'] !== undefined && process.env.DOP_IN_CONTAINER === '1' && !process.env.KUBERNETES_SERVICE_HOST) {
    try { peers = defaultGateways(readFileSync('/proc/net/route', 'utf8')); } catch { /* not Linux: loopback only */ }
  }
  const noAuth = fl.f['no-auth'] !== undefined
    ? { name: fl.f.as || 'local', roles: fl.f.roles ? fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean) : [], ...(peers.length ? { peers } : {}) }
    : undefined;
  if (noAuth) {
    io.err(`warning: no sign-in: everyone on this machine acts as ${noAuth.name}${noAuth.roles.length ? ` (${noAuth.roles.join(', ')})` : ''} and is recorded so in the audit`);
    // 127.0.0.1 is one address for every OS user of the machine: another account's programs reach it too
    io.err('warning: other user accounts on this computer reach 127.0.0.1 too; with more than one account in use, sign in instead (api user add)');
  }
  // tests hand in a fake API server; otherwise the cluster core runs in, if any
  const kube = opts.kube ?? core.inCluster();
  let made: string | undefined;
  type Part = { w: Opened; daemon: InstanceType<typeof core.Daemon>; slack: InstanceType<typeof core.SlackService>; cloud?: InstanceType<typeof core.CloudService>; server: InstanceType<typeof core.ApiServer>; hyperhands: InstanceType<typeof core.HyperhandsLink>; ac: AbortController; done?: Promise<PromiseSettledResult<void>[]> };
  const parts: Part[] = [];
  const ac = new AbortController();
  const stop = () => ac.abort();
  const agents = fl.f.agents ?? 'agents';
  const dataRoot = fl.f.data ?? 'data';
  // signed-in browsers, kept over a restart (hashed ids only); a code session lasts DOP_CODE_SESSION_DAYS (30) from its last use
  const sessions = new core.Sessions({ path: join(dataRoot, 'browser-sessions.json'), codeDays: core.codeSessionDays(process.env.DOP_CODE_SESSION_DAYS) });
  // the people's own look (theme, Canvas, filters): one 600 file for every profile of this server (prefs.ts)
  const prefs = new core.UiPrefs(join(dataRoot, 'ui-prefs.json'));
  // the Claude connector (OAuth for /api/mcp, docs/mcp.md): one 600 file for every profile, hashes only; DOP_MCP=off or
  // DOP_MCP_OAUTH=off serves none. DOP_OAUTH_ISSUER pins the address; DOP_OAUTH_REDIRECTS adds allowed redirect URIs.
  const oauth = process.env.DOP_MCP === 'off' || process.env.DOP_MCP_OAUTH === 'off' ? undefined
    : new core.OAuthStore(join(dataRoot, 'mcp-oauth.json'), { redirects: (process.env.DOP_OAUTH_REDIRECTS ?? '').split(',').map((x) => x.trim()).filter(Boolean) });
  const oauthIssuer = process.env.DOP_OAUTH_ISSUER?.trim() || undefined;
  // the licence (docs/licence.md): off unless DOP_LICENCE_CHECK=1; read again at most once a minute
  let licenceAt = 0;
  let licenceNow: ReturnType<typeof core.licenceState> = { mode: 'off' };
  const licence = () => {
    if (Date.now() - licenceAt > 60_000) { licenceAt = Date.now(); licenceNow = core.licenceState({ dataRoot }); }
    return licenceNow;
  };
  { const l = core.licenceView(licence()); if (l.mode !== 'off') io.err(`licence: ${l.mode}${l.daysLeft !== undefined ? `, ${String(l.daysLeft)} day(s) left` : ''}${l.why ? ` (${String(l.why)})` : ''}`); }
  const folderNames = picked.all;
  let listener: InstanceType<typeof core.ApiServer> | undefined;
  // Settings → Profiles: make, archive, restore profiles while this server runs (SPEC §9.1.6)
  const profiles: InstanceType<typeof core.ProfileManager> = new core.ProfileManager({
    dataRoot, folderNames: () => folderNames,
    handles: () => parts.map((x) => ({ name: x.w.ws, settings: x.w.settings, store: x.w.store, config: x.w.config, connections: x.w.connections })),
    load: (overrides) => loadCatalogue(agents, { overrides, folder: false }),
    opens: (name, token) => (!!given && sameText(token, given)) || !!new core.ApiTokens(tokensPath(fl, name)).verify(token),
    start: async (name, grantFrom) => {
      if (parts.some((x) => x.w.ws === name)) throw new Error(`profile ${name} runs already`);
      const errs: string[] = [];
      const w = await openOne(name).catch((e: Error) => { errs.push(e.message); return undefined; });
      if (!w) throw new Error(`profile ${name} does not open${errs.length ? `: ${errs.join('; ')}` : ''}`);
      let joined = false;
      try {
        const x = await build(w, true);
        listener!.join(x.server);
        joined = true;
        run(x);
        if (grantFrom) listener!.grantSessions(grantFrom, name);
        io.err(`${name}: profile started (Settings → Profiles)`);
      } catch (e) {
        const i = parts.findIndex((p) => p.w === w);
        if (i >= 0) { parts[i]!.ac.abort(); await parts[i]!.done; parts.splice(i, 1); }
        if (joined) await listener!.leave(name);
        await closeOne(w);
        throw e;
      }
    },
    stop: async (name) => {
      const x = parts.find((p) => p.w.ws === name);
      if (!x) return;
      x.ac.abort();
      await x.done;
      await listener!.leave(name);
      parts.splice(parts.indexOf(x), 1);
      await closeOne(x.w);
      io.err(`${name}: profile archived: its loop and pollers stopped (Settings → Profiles)`);
    },
  });
  const build = async (w: Opened, later = false): Promise<Part> => {
    const log = later || opened.length > 1 ? (s: string) => io.err(`${w.ws}: ${s}`) : (s: string) => io.err(s);
    for (const line of w.exec?.summary ?? []) log(line);
    for (const i of w.connections.intakes()) log(`intake ${i.name} (${i.type}): ${i.connected ? i.note : `waits: ${i.note}`}`);
    // containers left by a crash: a ticket that is not active any more has no worker
    if (w.exec?.workers) {
      try {
        const gone = await w.exec.workers.reap(() => false);
        if (gone.length) log(`workers: removed ${gone.length} left from before (${gone.join(', ')})`);
      } catch (e) { throw new Error(exec.kubernetes ? `workers: the pods of namespace ${exec.kubernetes.namespace} cannot be listed: ${(e as Error).message}` : `workers: Docker does not answer at ${exec.docker}: ${(e as Error).message}`); }
    }
    if (w.exec?.dbRunner) {
      try {
        const n = await w.exec.dbRunner.reap();
        if (n) log(`databases: removed ${n} runner${n === 1 ? '' : 's'} (or their NetworkPolicies) left from before`);
      } catch (e) { log(`databases: cannot look for runners left from before: ${(e as Error).message}`); }
    }
    const tokens = new core.ApiTokens(tokensPath(fl, w.ws));
    const users = w.people;
    const machineTokens = new core.ApiTokens(machinesPath(fl, w.ws));
    const sourceTokens = new core.ApiTokens(sourceTokensPath(fl, w.ws));
    const pollerTokens = new core.ApiTokens(pollerTokensPath(fl, w.ws));
    if (pollerToken) pollerTokens.forThisRun('pollers', ['pollers', 'receiver'], pollerToken);
    for (const g of groupTokens) pollerTokens.forThisRun(g.name, g.roles, g.token);
    // DOP_POLLERS=external: poller pods read the intakes and sources; core runs them itself when no pod beats
    const egress = pollerEgress === 'proxy' ? pollerEgressOf(w.exec, process.env) : undefined;
    if (pollerEgress === 'proxy' && pollersMode === 'external' && typeof egress !== 'object') throw new Error(`DOP_POLLER_EGRESS=proxy: ${egress ?? 'no egress proxy'}`);
    const hub = pollersMode === 'external' ? new core.PollerHub({ mode: 'external', store: w.store, workspace: w.ws, log, ...(typeof egress === 'object' ? { egress } : {}) }) : undefined;
    if (hub) { hub.showOn(w.pollers); log(`pollers: external; core waits ${hub.graceMs / 1000} s for a poller pod, then runs them itself until one beats${later ? ` (a pod for this profile: poller --ws ${w.ws})` : ''}`); }
    if (noAuth) w.store.audit({ actor: noAuth.name, kind: 'api.no-auth', data: { roles: noAuth.roles, listen: `${host}:${port}` } });
    else if (given || (!tokens.list().length && !users.list().length)) {
      const name = process.env.DOP_TOKEN_NAME || 'admin';
      const roles = (process.env.DOP_TOKEN_ROLES ?? '').split(',').map((r) => r.trim()).filter(Boolean);
      try {
        const t = tokens.forThisRun(name, roles, given || made);
        if (given) log(`sign-in: the token in DOP_TOKEN, as ${name}`);
        else if (made) log(`sign-in: nobody is set up here either: the same token, as ${name}`);
        else { made = t; log(`sign-in: nobody is set up, so this run has its own token, as ${name}:\n\n  ${t}\n\nA restart makes a new one. To keep one, set DOP_TOKEN, or add a person: dop admin api user add <name> --ws ${w.ws}`); }
      } catch (e) { throw new Error(`DOP_TOKEN: ${(e as Error).message}`); }
    }
    // one set of runs for the loop and the API: a ticket never runs twice at once, at most --wip run side by side
    const runs = new core.TaskRuns((k) => w.op.run(k), { wip, log });
    const sources = new core.SourceReader({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, pollers: w.pollers, alertmanager: (n, f) => w.connections.alertmanager(n, f), ...(kube ? { kube } : {}), ...(hub ? { pollerHub: hub } : {}),
      // FinOps and Ward in other clusters through their DOP Cluster Agent; Ward's scores become facts on each cluster
      ...(w.clusters ? { clusters: w.clusters } : {}), know: () => w.knowledge, ...(process.env.DOP_CLUSTER_NAME ? { ownCluster: process.env.DOP_CLUSTER_NAME } : {}) });
    // one filer for "Create ticket" and the auto-filing rule: a finding never gets two tickets
    const filer = new core.FindingFiler(w.store);
    const blocked = () => {
      if (w.store.isDenied([`workspace:${w.ws}`])) return 'the kill switch is on';
      const max = policyOf(w.settings.catalogue, w.ws)?.spec.budgets?.usdPerDay;
      return max !== undefined && w.store.spent().day >= max ? `the daily budget of $${max} is spent` : undefined;
    };
    // every message core writes outside waits here for a person's Send (SPEC §7.2): the loop, the auto-filer and the API share it
    const outbox = new core.Outbox({ store: w.store, workspace: w.ws, policy: () => core.outboxPolicy(w.settings.catalogue, w.ws), model: w.model, modelId: () => slackModel(w.settings.catalogue, w.ws, 'reply'), blocked, log });
    const autoFiler = new core.AutoFiler({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, trackers: () => w.connections.trackers(), writes: () => policyWrites(w.settings.catalogue, w.ws), filer, outbox, log });
    // the docs import and the Knowledge page (SPEC §5.6): docs of the Service repositories, read with this profile's connections
    const docs = new core.DocsSync({ know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, hostFor: core.docsHostFor(w.connections), pollers: w.pollers, log });
    const knowledge = new core.KnowledgeView({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, docs });
    // the learn step (SPEC §5.6.5): finished tasks, chats with tool use and work items become knowledge (small model, own daily budget)
    const learner = new core.Learner({ store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, blocked, log });
    const knowSources = new core.KnowledgeSources({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, model: w.model, learner, hostFor: core.docsHostFor(w.connections), log });
    // recheck instead of asking (SPEC §5.6.19): the docs, the node's sources and, in a cluster, its Deployments; read only
    const recheckTree = () => new core.KnowledgeTree(w.settings.catalogue, w.ws, w.knowledge);
    const recheck = new core.Recheck({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, model: w.model, learner, log,
      readers: [core.docsReader(w.knowledge), core.sourcesReader(knowSources), ...(kube ? [core.clusterReader(kube, (node) => { const m = /^service:([^/]+)$/.exec(node); return m ? recheckTree().services.get(m[1]!)?.namespaces ?? [] : []; })] : [])] });
    const daemon = new core.Daemon({ paused: () => core.readOnlyReason(licence()), docs, learn: learner, vacuum: { tick: async () => { try { await vacuum.tick(); } finally { try { autoApply.tick(); second.tick(); } catch (e) { log(`auto-apply: ${(e as Error).message}`); } void knowSources.tick().catch((e) => log(`knowledge sources: ${(e as Error).message}`)); void recheck.tick().catch((e) => log(`recheck: ${(e as Error).message}`)); } } }, outbox, pollers: w.pollers, operator: w.op, store: w.store, sources, autoFile: autoFiler, watcher: w.watcher, flowScan: { workspace: w.ws, manualMinutes: core.playbookMinutes(() => w.settings.catalogue) }, deliverer: new core.Deliverer({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, credential: (n, f) => w.connections.forAgent(n, f), ...(kube ? { kube } : {}) }), trackers: () => w.connections.trackers(), trackersWrite: () => policyWrites(w.settings.catalogue, w.ws), runs, settleMs: 1000, taskLink: (k) => core.taskLink(w.settings.catalogue, w.ws, k), ...(w.exec?.broker ? { probes: { broker: w.exec.broker } } : {}), ...(hub ? { pollerHub: hub } : {}), log });
    hub?.connect({ intakes: daemon, sources, checks: w.watcher });
    if (hub) w.watcher.placedBy(hub);
    // the chat may propose a cluster change: a task that waits for approval, driven by the loop like any other
    const propose = async (by: string, input: Parameters<typeof w.op.proposeChange>[1]) => { const r = await w.op.proposeChange(by, input); void runs.kick(r.key); return r; };
    // commands on servers (ssh ToolServers): core runs OpenSSH itself; the key of the credential is read for one command
    const sshRunner = opts.sshRunner ?? core.opensshRunner();
    const ssh = { runner: sshRunner, key: (credential: string, usedFor: string) => w.connections.forAgent(credential, usedFor).value };
    // issues from the chat (Gitea, Jira, Linear): written through the outbox with the intakes' own clients
    let chatIssues: InstanceType<typeof core.ChatIssues> | undefined;
    // the chat creates when the person asks (chat-direct.ts): issues, dop tasks and new chats, with Undo
    let chatDirect: InstanceType<typeof core.ChatDirect> | undefined;
    // a conversation about a node of the knowledge tree (SPEC §5.6.12): answered from its facts and docs, fact changes only proposed
    // "remember: …" in any chat (SPEC §5.6.14): one confirmed fact of the person, Undo and Move on its card
    const memory = new core.ChatMemory({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws });
    // durable facts from a person's answers to dop's questions (SPEC §5.6.15): the learn step's model and budget
    const branch = new core.BranchConfirm({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws });
    const answerKnowledge = new core.AnswerKnowledge({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, model: w.model, learner, log });
    const knowledgeChat: InstanceType<typeof core.KnowledgeChat> = new core.KnowledgeChat({ store: w.store, know: w.knowledge, workspace: w.ws, view: () => knowledge, model: w.model, modelId: (): string => chat.modelOf() ?? core.LEARN_DEFAULTS.model });
    const chat = new core.ChatService({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, reads: w.reads, blocked, log, propose, ssh, sessions: w.op.sessions, knowledge: knowledgeChat, giteaHosts: () => w.connections.list().filter((c) => c.provider === 'gitea').map((c) => { try { return new URL(c.public.url ?? '').hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean), memory, ...(twoPerson !== undefined ? { twoPerson } : {}), issues: () => !!chatIssues && chatIssues.targets().length > 0 && !chatIssues.blocked(), direct: () => chatDirect });
    chatIssues = new core.ChatIssues({
      store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, chat, outbox, model: w.model, blocked, log,
      writes: () => policyWrites(w.settings.catalogue, w.ws), trackers: () => w.connections.trackers(),
      gitea: { repos: () => w.connections.giteaRepos(), issues: (repo) => w.connections.giteaIssues(repo) },
    });
    chatDirect = new core.ChatDirect({
      store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, issues: () => chatIssues, log,
      solo: () => !!apiRef?.solo().on,
      tasks: {
        // as `dop task new`: CHAT-n, the loop picks it up
        open: (by, i) => {
          const re = /^CHAT-(\d+)$/;
          const key = `CHAT-${1 + Math.max(0, ...w.store.listTasks({ workspace: w.ws }).map((t) => Number(re.exec(t.key)?.[1] ?? 0)))}`;
          const t = w.op.intake({ key, title: i.title, ...(i.body ? { body: i.body } : {}), requester: by }, 'chat');
          if (!t) throw new Error(`${key} was taken already; try again`);
          void runs.kick(key);
          return { key };
        },
        stop: (key, by, reason) => w.op.stop(key, by, reason),
        state: (key) => w.store.getTask(key)?.state,
      },
    });
    // Suggest with AI on Fill all: the chat's model proposes values for blanks from what this profile can read
    const suggester = new core.FactSuggester({
      store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, modelId: () => chat.modelOf(),
      blocked, repoHost: (spec) => docs.host(spec), log, // reads only: dry-run does not stop it
    });
    // Suggest answers on dop's questions (Clarifying): the small model proposes answers from what this profile can read
    const askSuggester = new core.AskSuggester({
      store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, configured: () => chat.modelOf(),
      blocked, lookups: (by, task) => chat.readLookups(by, task), log, // reads only: dry-run does not stop it
    });
    const reviewer = new core.Reviewer({ store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, learner, suggester, log });
    const quick = new core.QuickReview({ store: w.store, know: w.knowledge, workspace: w.ws, reviewer, learner, model: w.model, log });
    const vacuum = new core.Vacuum({ store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, reviewer, blocked, log });
    // Accept all recommended, the standing auto-apply policy (off until a person turns it on) and the second opinion
    const autoApply = new core.AutoApply({ store: w.store, know: w.knowledge, workspace: w.ws, quick, reviewer, vacuum, log });
    const second = new core.SecondOpinion({ store: w.store, workspace: w.ws, auto: autoApply, reviewer, learner, model: w.model, blocked, log });
    autoApply.onBatch = (b) => second.afterBatch(b);
    // the arbiter: a third opinion on the second opinion's disagreements; it only reads and never applies anything
    const arbiterAgent = () => {
      const e = w.settings.catalogue.ofKind('Agent').find((x) => x.name === core.ARBITER_AGENT && x.resource && (!x.workspace || x.workspace === w.ws));
      const spec = e?.resource ? (e.resource as { spec?: { model?: string; limits?: { budgetUsd?: number } } }).spec : undefined;
      return spec ? { ...(spec.model ? { model: spec.model } : {}), ...(spec.limits?.budgetUsd !== undefined ? { budgetUsd: spec.limits.budgetUsd } : {}) } : undefined;
    };
    const arbiter = new core.Arbiter({ store: w.store, know: w.knowledge, workspace: w.ws, auto: autoApply, second, learner, model: w.model, agent: arbiterAgent, blocked, log });
    second.afterRun = () => arbiter.afterSecond();
    w.op.sshCardsVia((task, person, server, d, why) => chat.taskCard(task, person, server, d, why));
    const slack = new core.SlackService({
      store: w.store, workspace: w.ws, model: w.model, logins: () => w.connections.slacks(), log, pollers: w.pollers,
      openTasks: () => w.store.listTasks({ workspace: w.ws }).filter((t) => t.state !== 'Done' && t.state !== 'Failed').map((t) => ({ key: t.key, title: t.title })),
      writes: () => policyWrites(w.settings.catalogue, w.ws),
      modelId: (use, config) => slackModel(w.settings.catalogue, w.ws, use, config),
      blocked,
    });
    // MCP (SPEC §5.3 b): tokens of their own, with scopes; DOP_MCP=off serves no /api/mcp
    const mcpTokens = process.env.DOP_MCP === 'off' ? undefined : new core.ApiTokens(mcpTokensPath(fl, w.ws));
    // the Hyperhands service (SPEC §5.14): off until a person links it; DOP_HYPERHANDS=off keeps it off
    let apiRef: InstanceType<typeof core.ApiServer> | undefined;
    const hyperhands = new core.HyperhandsLink({
      store: w.store, workspace: w.ws, connections: w.connections.rawStore, statePath: join(dataRoot, w.ws, 'hyperhands.json'),
      backend: () => apiRef!.mcpBackend(), version: core.buildInfo().version, disabled: process.env.DOP_HYPERHANDS === 'off', log,
      ...(process.env.DOP_HYPERHANDS_URL ? { defaultUrl: process.env.DOP_HYPERHANDS_URL } : {}),
    });
    // device sign-in (dop login, the TUI): sessions of people, confirmed in the dashboard; hashes only, 600
    const devices = users && !noAuth ? new core.DeviceLogins(join(dataRoot, w.ws, 'device-sessions.json'), { audit: (actor, kind, data) => w.store.audit({ actor, kind, data }) }) : undefined;
    // profile export and import (docs/profile-export.md): what waits for approval is kept next to the profile's state
    const transfer = new core.ProfileTransfer({ workspace: w.ws, store: w.store, settings: () => w.settings, connections: w.connections, know: w.knowledge, requestsPath: join(dataRoot, w.ws, 'imports.json') });
    // Sources → Discover (docs/discover.md): the person's machine through the host helper, names only, as proposals
    const hostHelper = core.hostHelperFromEnv();
    // without a host helper (dop in a cluster or on a server) the person sends the scan from their own machine
    const discover = new core.DiscoverService({ workspace: w.ws, store: w.store, settings: () => w.settings, know: w.knowledge, helper: () => hostHelper, statePath: join(dataRoot, w.ws, 'discover.json') });
    // cloud accounts by federation (SPEC §5.18): read-only, credentials in memory only; nothing minted without the issuer
    const cloud = cloudOff ? undefined : new core.CloudService({ workspace: w.ws, catalogue: () => w.settings.catalogue, ...(issuer ? { issuer } : {}), store: w.store, pollers: w.pollers, log, ...(opts.cloudFetch ? { fetch: opts.cloudFetch } : {}) });
    cloud?.register();
    const server = new core.ApiServer({
      ...(cloud ? { cloud } : {}), ...(issuer ? { issuer } : {}),
      licence, hyperhands, prefs, transfer, discover, ...(mcpTokens ? { mcpTokens } : {}), ...(oauth ? { oauth } : {}), ...(oauthIssuer ? { oauthIssuer } : {}), ...(devices ? { devices } : {}), ...(w.clusters ? { clusters: w.clusters } : {}),
      ...(w.model instanceof core.RoutedModel ? { models: w.model } : {}),
      replier: (a) => slack.replier(a), sources, chat, chatIssues, chatDirect, knowledgeChat, memory, answerKnowledge, branch, knowSources, recheck, suggester, askSuggester, learner, reviewer, quick, autoApply, second, arbiter, vacuum, ...(w.reads.db ? { db: w.reads.db } : {}), ...(w.reads.monitoring ? { monitoring: w.reads.monitoring } : {}), knowledge, sshRunner, sshKey: ssh.key, ...(process.env.DOP_EGRESS_IP ? { sshEgress: process.env.DOP_EGRESS_IP } : {}), machineTokens, sourceTokens, pollers: w.pollers, pollerTokens, ...(hub ? { pollerHub: hub } : {}), ...(internal ? { internalApart: true } : {}),
      build: buildId(), store: w.store, operator: w.op, runs, wip, ...(w.exec?.pools ? { workerPools: w.exec.pools } : {}), sessions, catalogue: w.settings.catalogue, settings: w.settings, connections: w.connections, workspace: w.ws, tokens, users, ...(noAuth ? { noAuth } : {}), ...(soloOwner ? { soloOwner } : {}), ...(twoPerson !== undefined ? { twoPerson } : {}), canvas: canvasIn(w.ws),
      trackers: () => w.connections.trackers(), trackersWrite: () => policyWrites(w.settings.catalogue, w.ws), filer, autoFiler, outbox, profiles,
      health: () => core.credentialHealth(w.store, w.ws, (n) => !!w.settings.catalogue.find('Credential', n, w.ws)?.resource), log, ui: (p) => uiFile(p),
      // production health (SPEC §11.6): environments people set and first-seen times beside the profile's state
      prod: { path: join(dataRoot, w.ws, 'prod.json'), facts: () => w.knowledge.listFacts({ status: ['confirmed'], limit: 3000 }).map((f) => ({ node: f.node, text: f.text })) },
    });
    apiRef = server;
    if (soloOwner) { const st = server.solo(); log(`solo owner mode: ${st.on ? `on for ${st.owner}` : `off (${st.why})`}`); }
    { const tp = server.twoPerson(); if (!tp.on) log(`two-person rule: off in ${w.ws} (${tp.why}): any person signed in with a code approves any change, their own too`); }
    const x: Part = { w, daemon, slack, server, hyperhands, ...(cloud ? { cloud } : {}), ac: new AbortController() };
    parts.push(x);
    return x;
  };
  // one profile's loop that fails ends the whole server, as with one profile: never half of it quietly; an archived
  // profile's loop ends alone
  const run = (x: Part) => {
    const end = () => x.ac.abort();
    if (ac.signal.aborted) end(); else ac.signal.addEventListener('abort', end, { once: true });
    x.hyperhands.start(x.ac.signal);
    // the production watch checks every 30 s while the profile runs (the bell, first-seen times, the outward hook)
    x.server.prod.start(x.ac.signal);
    x.done = Promise.allSettled([x.daemon.serve(everyMs, x.ac.signal), x.slack.run(x.ac.signal), ...(x.cloud && cloudPoll ? [x.cloud.run(x.ac.signal)] : [])].map((p) => p.catch((e) => { stop(); throw e; })));
  };
  try {
    for (const w of opened) await build(w);
  } catch (e) { io.err((e as Error).message); await closeAll(); return 2; }
  opened.length = 0;
  listener = core.ApiServer.together(parts.map((x) => x.server));
  const server = listener;
  opts.signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const a = await server.listen(port, host);
    io.out(`dop ${names.join(', ')}: API on http://${host}:${a.port}, loop every ${everyMs / 1000}s, up to ${wip} tickets at once${names.length > 1 ? ' in each profile' : ''}`);
    if (internal) {
      const ia = await server.listenInternal(internal.port, internal.host);
      io.out(`internal API for poller pods on http://${internal.host}:${ia.port} (pollers ${pollersMode})`);
    }
    for (const x of parts) run(x);
    opts.onListen?.(a.port);
    if (!ac.signal.aborted) await new Promise<void>((r) => ac.signal.addEventListener('abort', () => r(), { once: true }));
    const loops = (await Promise.all(parts.map((x) => x.done!))).flat();
    const bad = loops.find((r) => r.status === 'rejected');
    if (bad) throw (bad as PromiseRejectedResult).reason;
    return 0;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await server.close();
    for (const x of parts.splice(0)) { await x.done; await closeOne(x.w); }
  }
}

/** DOP_POLLER_TOKENS_DIR: the file of each poller deployment, and what its token may do. */
export const GROUP_TOKENS: Record<string, string[]> = {
  intakes: ['pollers', 'group:intakes'],
  sources: ['pollers', 'group:sources'],
  receiver: ['receiver'],
  checks: ['pollers', 'group:checks'],
};

/**
 * DOP_POLLER_EGRESS=proxy: poller pods reach their services only through core's egress proxy (the workers' one, so
 * DOP_EGRESS and DOP_EGRESS_URL must be set); DOP_POLLER_EGRESS_URL when the pods reach it at another address.
 */
export function pollerEgressOf(exec: { egress?: import('@devops-operator/core').EgressProxy } | undefined, env: NodeJS.ProcessEnv): import('@devops-operator/core').PollerEgress | string {
  if (!exec?.egress) return 'core has no egress proxy: set DOP_EGRESS and DOP_EGRESS_URL (the workers\' proxy)';
  const url = env.DOP_POLLER_EGRESS_URL || env.DOP_EGRESS_URL;
  if (!url) return 'no address of the egress proxy for the pods: set DOP_POLLER_EGRESS_URL';
  try { new URL(url); } catch { return `DOP_POLLER_EGRESS_URL is a URL, not "${url}"`; }
  const host = env.KUBERNETES_SERVICE_HOST;
  const port = Number(env.KUBERNETES_SERVICE_PORT ?? 443);
  return { proxy: exec.egress, url, ...(host && Number.isInteger(port) ? { kube: { host, port } } : {}) };
}

/**
 * The poller token in DOP_POLLER_TOKEN_FILE; a new random one (0600) when the file does not exist yet, so that a
 * compose setup on a laptop needs no step: core makes it in a volume the poller service reads.
 */
export function pollerTokenFile(file: string): string {
  if (existsSync(file)) {
    const t = readFileSync(file, 'utf8').trim();
    if (t.length < 32) throw new Error(`the token in ${file} is shorter than 32 characters`);
    return t;
  }
  const t = `doppl_${randomBytes(32).toString('base64url')}`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${t}\n`, { mode: 0o600, flag: 'wx' });
  return t;
}

/**
 * `--ws a,b` or `--ws all`: the profiles this server shows; without it the first of the folder. Without --ws or with
 * all, the profiles made in Settings → Profiles (the registry in the data root) come too; archived ones do not.
 */
async function profileNames(fl: { f: Record<string, string> }, io: Io): Promise<{ names: string[]; folder: string[]; all: string[] } | undefined> {
  const agents = fl.f.agents ?? 'agents';
  if (!existsSync(agents)) { io.err(`no resource folder ${agents} (use --agents)`); return undefined; }
  const k = await profilesKnown(agents, fl.f.data ?? 'data');
  const live = k.folder.filter((x) => !k.archived.includes(x));
  const have = [...k.folder, ...k.made];
  const want = fl.f.ws === 'all' ? [...live, ...k.made] : fl.f.ws ? [...new Set(fl.f.ws.split(',').map((x) => x.trim()).filter(Boolean).map((x) => (have.includes(x) ? x : k.aliases[x] ?? x)))] : [...live.slice(0, 1), ...k.made];
  const no = want.filter((x) => !have.includes(x));
  if (no.length || !want.length) { io.err(`unknown workspace "${no.join(', ')}" (one of ${have.join(', ') || 'none'})`); return undefined; }
  for (const x of want) if (k.archived.includes(x)) io.err(`warning: profile ${x} is archived in Settings → Profiles; --ws serves it anyway`);
  return { names: want, folder: want.filter((x) => k.folder.includes(x)), all: k.folder };
}
