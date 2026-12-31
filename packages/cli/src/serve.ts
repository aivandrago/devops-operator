/**
 * `dop server serve`: the core loop (operator on every active task, watches, the outbox) and the HTTP API the
 * dashboard uses (SPEC §11), on 127.0.0.1 by default.
 * `dop admin api token add|rm|ls`: personal API tokens; the name is who approves, retries and replies.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Io } from './commands.js';
import type { AutofixConfig, KubeApi, TokenSeal } from '@devops-operator/core';
import { USERS_SEAL_MARK, fileSeal, storeKey, storeKeyPath, tokensSealMark } from './store-key.js';
import { open, parse, profilesKnown } from './task.js';
import { EXECUTION_HELP, executionConfig } from './execution.js';
import { ReleaseCheck, type Feed } from './release-feed.js';
import { startAutoBackup } from './auto-backup.js';
import { askCore, openDoor } from './core-door.js';
import { clusterConfig, namespaceClash, profileMaster, recordMode } from '@devops-operator/state';
import { UI_DIR, buildId as uiBuildId, uiFile } from './ui-files.js';

export { uiFile };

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
  api token add-poller <name> --groups intakes|sources|checks [--receiver] | --receiver --no-pollers | --all-groups
                                                  a token for poller pods (shown once): it may only use the internal
                                                  API (heartbeats, pushes), never sign in, read a task or approve;
                                                  one per poller deployment (--groups); --receiver also lets it
                                                  forward Alertmanager webhooks; --all-groups: one token for every
                                                  group (a laptop only: Health and doctor warn)
  api token add-poller <name> --knowledge        the knowledge worker's token (shown once): that and nothing else
  api token rm-poller <name>
  api token add-mcp <name> [--scopes a,b]         an MCP token (shown once) for POST /api/mcp and dop admin mcp;
                                                  scopes: tasks:read findings:read approvals:read health:read
                                                  knowledge:read (the default: all of these) tasks:message tasks:open
                                                  decisions:ask decisions:read work:report.
                                                  It never signs in and nothing it calls approves (docs/mcp.md)
  api token rm-mcp <name>
  DOP_MCP=off                                     no /api/mcp at all
  DOP_HYPERHANDS=off                              the Hyperhands service cannot be linked (Connections → All sign-ins)
  DOP_HYPERHANDS_URL=<https://…>                  the service address offered when linking (default https://hyperhands.dev)
  pollers in their own pods (SPEC §11.1.1):
  DOP_POLLERS=inline|external                     inline (default): core runs every poller. external: poller pods run
                                                  the intakes, sources and the looks of the waits (checks); core runs
                                                  a group itself when no pod of it beats
  DOP_POLLER_EGRESS=direct|proxy                  proxy: poller pods reach their services only through core's egress
                                                  proxy (DOP_EGRESS), to the hosts of their assignment
                                                  (DOP_POLLER_EGRESS_URL: the proxy as pods reach it)
  DOP_KNOWLEDGE_WORKER=inline|external|off        the knowledge worker (SPEC §5.22.8): inline (default) core scores new
                                                  knowledge items itself; external: its own process does the read-only
                                                  looks (dop server knowledge-worker); off: nothing is scored
  DOP_KNOWLEDGE_TOKEN_FILE=<file>                 the knowledge worker's token (made 0600 if missing; role knowledge only)
  --internal-listen 0.0.0.0:8771                  the internal API for poller pods on its own port (DOP_INTERNAL_LISTEN);
                                                  the dashboard's port then refuses it
  DOP_POLLER_TOKEN_FILE=<file>                    one poller token core accepts for every group and the receiver; made
                                                  (0600) when the file does not exist. A laptop only: doctor warns and
                                                  says how to move to DOP_POLLER_TOKENS_DIR
  DOP_POLLER_TOKENS_DIR=<dir>                     one token per deployment: files intakes, sources, checks, receiver; each
                                                  may run only its group (receiver: only forward webhooks); a missing
                                                  file is made (0600) when the folder is writable
  api machine add <skt source> <machine>          a token for skt-agent on a plain machine: it may only send the report of
                                                  that machine to that source (Source with machines: true); shown once
  api machine rm <skt source> <machine>
  api machine ls
  api key status|rotate|to-master                 the profile's own key (issue 574): rotate seals only this profile again;
                                                  to-master puts it back under the store key (before a rollback)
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
  DOP_UPDATE_CHECK=off                            no "a new dop is out" line in the dashboard, and no call for it
  DOP_AIR_GAPPED=1                                an air-gapped install: dop makes no call of its own to the release
                                                  server (the update check); DOP_BASE=<url> reads the releases elsewhere
  source token <name>                             the webhook token of a pushed Alertmanager source (receive: true):
                                                  made and printed once; it may only POST that source's webhook
  source token <name> --rotate                    a new token; the old one stops working at once
  source token <name> --revoke                    no token: every webhook to it is refused
  source tokens                                   which pushed sources have a token, and since when

common flags: --agents <dir> --data <dir> --ws <name> --model claude`;

/** This build: DOP_BUILD (the image tag) when set, else a hash of the dashboard's files and the code that runs, so a page from an older build can tell. */
export function buildId(dir = UI_DIR, code = fileURLToPath(import.meta.url)): string { return uiBuildId(dir, code); }

/** Equal strings, compared in constant time (tokens). */
function sameText(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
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

/**
 * The seal of a profile's token file (core TokenSeal): the store key, and the mark that it was sealed in the profile's
 * config meta (outside the file it guards). Every kind of token since 2026-12-31: API, MCP, poller, machine and source
 * tokens. API tokens made before with no roles get their name as an explicit role once (TokenSeal.nameRoles).
 */
type Meta = { meta(k: string): string | undefined; setMeta(k: string, v: string): void };
function tokenSeal(fl: { f: Record<string, string> }, config: Meta, writer = true, file = 'api-tokens.json'): TokenSeal {
  const s = fileSeal(profileMaster(config, storeKey(storeKeyPath(fl.f['store-key']), fl.f.data ?? 'data')), config, tokensSealMark(file), writer);
  const named = `tokens.named-roles/${file}`;
  return { ...s, ...(file === 'api-tokens.json' ? { nameRoles: { done: () => config.meta(named) === '1', mark: () => config.setMeta(named, '1') } } : {}) };
}

/**
 * The same for a command (`dop admin api …`, `dop source token`): it reads the mark from the profile's config each time
 * and never seals; once serve has sealed a file, what it adds there needs the store key.
 */
async function cliSeal(fl: { f: Record<string, string> }, ws: string, file: string): Promise<TokenSeal> {
  const { openProfileConfig } = await import('@devops-operator/state');
  const data = fl.f.data ?? 'data';
  const meta: Meta = {
    meta: (k) => { const c = openProfileConfig(data, ws); try { return c.meta(k); } finally { c.close(); } },
    setMeta: () => { throw new Error('a command does not mark a file sealed'); },
  };
  return tokenSeal(fl, meta, false, file);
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

export async function api(args: string[], io: Io, o: { inCore?: boolean } = {}): Promise<number> {
  const [what, sub, ...rest] = args;
  const keyCmd = what === 'key' && ['status', 'rotate', 'to-master'].includes(sub ?? '');
  if (!keyCmd && (!['token', 'user', 'machine'].includes(what ?? '') || !['add', 'rm', 'ls', ...(what === 'token' ? ['add-poller', 'rm-poller', 'add-mcp', 'rm-mcp'] : [])].includes(sub ?? ''))) { io.err(SERVE_HELP); return 2; }
  const fl = parse(rest);
  // a running core that keeps its record in the embedded store is its only writer: it runs the command (core-door.ts)
  if (!o.inCore) { const code = await askCore(fl.f.data ?? 'data', 'api', args, io); if (code !== undefined) return code; }
  const k = await profilesKnown(fl.f.agents ?? 'agents', fl.f.data ?? 'data', { archived: true });
  const ws = await pickWs(fl, k, io);
  if (!ws) return 2;
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(fl.f.data ?? 'data', ws), { recursive: true, mode: 0o700 });
  const core = await import('@devops-operator/core');
  const roles = fl.f.roles ? fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean) : [];
  if (what === 'key') {
    // the profile's own key (issue 574): its state, a new one (only this profile is sealed again), or none again for
    // a rollback to a build before 574 without restoring the store (`to-master`: then roll back before the next start)
    const st = await import('@devops-operator/state');
    const data = fl.f.data ?? 'data';
    const cfg = st.openProfileConfig(data, ws);
    try {
      if (sub === 'status') {
        io.out(`profile ${ws}: ${st.profileKeyState(cfg) === 'none' ? 'no key of its own yet (the store key): the next dop serve gives it one' : `a key of its own (${st.profileKeyState(cfg)}), id ${st.profileIdOf(cfg) ?? '?'}`}`);
        return 0;
      }
      const m = storeKey(storeKeyPath(fl.f['store-key']), data)(false);
      if (!m) { io.err('the key of the credential store is needed: --store-key or DOP_STORE_KEY_FILE'); return 1; }
      const mv = st.moveProfileKey(cfg, ws, () => m, sub === 'rotate' ? { rotate: true } : { toMaster: true });
      const files = core.resealProfileFiles(join(data, ws), cfg, m) ?? {};
      if (!mv.moved && st.profileKeyState(cfg) !== 'ready' && sub === 'rotate') { io.err(`profile ${ws} has no key of its own yet, or this process only reads it (dop serve writes it: run this while it is stopped, or through it)`); return 1; }
      io.out(`profile ${ws}: ${sub === 'rotate' ? 'a new key' : 'the store key again, no key of its own'}: ${mv.connections} connections, ${mv.people} people, ${mv.roles} roles and ${Object.values(files).reduce((a, b) => a + b, 0)} sign-in entries sealed again`);
      return 0;
    } catch (e) { io.err((e as Error).message); return 1; } finally { cfg.close(); }
  }
  if (what === 'user') {
    // the people of the profile: Settings → People keeps them in the store (seeds encrypted); this command writes the
    // older file, which a running core takes in when it changes, and removes from both
    const { openProfileConfig, peopleStoreFor } = await import('@devops-operator/state');
    const data = fl.f.data ?? 'data';
    const cfg = openProfileConfig(data, ws);
    const table = peopleStoreFor(cfg, ws, () => undefined);
    // once serve has sealed the file, a person added here carries a seal made with the store key (issue 578)
    const cmeta = { meta: (k: string) => cfg.meta(k), setMeta: () => { throw new Error('a command does not mark a file sealed'); } };
    const u = new core.ApiUsers(usersPath(fl, ws), undefined, fileSeal(profileMaster(cmeta, storeKey(storeKeyPath(fl.f['store-key']), data)), cmeta, USERS_SEAL_MARK, false));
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
    const m = new core.ApiTokens(machinesPath(fl, ws), undefined, await cliSeal(fl, ws, 'machine-tokens.json'));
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
    // the catalogue in force (the store over the folder): a source added in the dashboard counts once it is approved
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
  const t = new core.ApiTokens(tokensPath(fl, ws), undefined, await cliSeal(fl, ws, 'api-tokens.json'));
  const pt = new core.ApiTokens(pollerTokensPath(fl, ws), undefined, await cliSeal(fl, ws, 'poller-tokens.json'));
  const mt = new core.ApiTokens(mcpTokensPath(fl, ws), undefined, await cliSeal(fl, ws, 'mcp-tokens.json'));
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
    // --knowledge: the knowledge worker's token, which can do that and nothing else
    const knowledge = fl.f.knowledge !== undefined;
    if (knowledge && (groups.length || fl.f.receiver !== undefined || fl.f['all-groups'] !== undefined)) { io.err('--knowledge is a token of its own: no --groups, --receiver or --all-groups'); return 2; }
    const pollers = fl.f['no-pollers'] === undefined && !knowledge;
    if (!pollers && !knowledge && fl.f.receiver === undefined) { io.err('--no-pollers without --receiver: the token could do nothing'); return 2; }
    // SPEC §5.22.7: a token of its own for each part. One for every group is asked for by name (a laptop), never the default.
    const all = fl.f['all-groups'] !== undefined;
    if (all && groups.length) { io.err('--all-groups or --groups, not both'); return 2; }
    if (pollers && !groups.length && !all) {
      io.err(`name the group this token runs: --groups ${core.POLLER_GROUPS.join('|')} (one token per poller deployment), --receiver --no-pollers for the receiver; --all-groups makes one token for every group (compose on a laptop only)`);
      return 2;
    }
    const r = knowledge ? ['knowledge'] : [...(pollers ? ['pollers', ...groups.map((g) => `group:${g}`)] : []), ...(fl.f.receiver !== undefined ? ['receiver'] : [])];
    try {
      const token = pt.add(name, r, 'doppl_');
      io.out(`${token}\n\nthe poller token ${name} for workspace ${ws} (${r.join(', ')}); it is shown only now. It opens only the internal API: put it in the Secret or file the poller pod reads (--token-file).${all ? ' It opens every group: Health and dop doctor say so; give each part its own token where more than a laptop runs it.' : ''}`);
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
    // sealed with the store key once serve has sealed the file (their roles bound to them)
    const token = t.add(name, roles);
    io.out(`${token}\n\nthe token of ${name} for workspace ${ws}; it is shown only now. Sign in to the dashboard with it.`);
    return 0;
  } catch (e) { io.err((e as Error).message); return 1; }
}

export const SOURCE_HELP = `dop source: tokens of pushed sources (Source type alertmanager or datadog, receive: true)

usage:
  source token <name>              make the token of the source and print it once (only its hash is kept)
  source token <name> --rotate     a new token; the old one stops working at once
  source token <name> --revoke     remove its token: every webhook is refused until a new one is made
  source tokens                    the pushed sources and when their token was made

The Alertmanager sends it as "Authorization: Bearer <token>" to
  https://<dashboard>/api/sources/<name>/alertmanager      (with several profiles: /w/<profile>/api/sources/<name>/alertmanager)
Datadog's Webhooks integration sends it as the custom header "Authorization: Bearer <token>" to
  https://<dashboard>/api/sources/<name>/datadog            (the payload: docs/datadog.md)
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
export async function source(args: string[], io: Io, o: { inCore?: boolean } = {}): Promise<number> {
  const fl = parse(args);
  const [what, name] = fl.pos;
  if (what !== 'token' && what !== 'tokens') { io.err(SOURCE_HELP); return 2; }
  if (!o.inCore) { const code = await askCore(fl.f.data ?? 'data', 'source', args, io); if (code !== undefined) return code; }
  const k = await profilesKnown(fl.f.agents ?? 'agents', fl.f.data ?? 'data', { archived: true });
  const ws = await pickWs(fl, k, io);
  if (!ws) return 2;
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(fl.f.data ?? 'data', ws), { recursive: true, mode: 0o700 });
  const core = await import('@devops-operator/core');
  const t = new core.ApiTokens(sourceTokensPath(fl, ws), undefined, await cliSeal(fl, ws, 'source-tokens.json'));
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
  // the catalogue in force (the store over the folder): a source added in the dashboard counts once it is approved
  const w = await open({ ...fl, f: { ...fl.f, ws, model: 'none' } }, io);
  if (!w) return 2;
  let spec: { type?: string; alertmanager?: { receive?: boolean }; datadog?: { receive?: boolean } } | undefined;
  const pushes = (x: typeof spec) => (x?.type === 'alertmanager' && !!x.alertmanager?.receive) || (x?.type === 'datadog' && !!x.datadog?.receive);
  try {
    const src = w.settings.catalogue.ofKind('Source').find((e) => e.name === name && (!e.workspace || e.workspace === ws));
    spec = src?.resource?.spec as typeof spec;
    if (pushes(spec)) w.store.audit({ actor: process.env.USER || 'cli', kind: 'source.token', data: { source: name, change: old ? 'rotated' : 'made', via: 'cli' } });
  } finally { w.store.close(); w.config.close(); }
  if (!pushes(spec)) { io.err(`no alertmanager or datadog source "${name}" with receive: true in force in workspace ${ws} (a new one waits for its approval first)`); return 1; }
  const token = t.add(name, [`source:${name}`], 'dopam_');
  if (spec?.type === 'datadog') {
    io.out(`${token}\n\nthe webhook token of source ${name}; it is shown only now${old ? ' (the old one stops working now)' : ''}. In Datadog: Integrations → Webhooks → New webhook:\n  URL: https://<this dashboard>/api/sources/${name}/datadog\n  Custom headers: {"Authorization": "Bearer <the token above>"}\n  Payload: the one in docs/datadog.md\nthen add @webhook-<its name> to the message of each monitor (outside {{#is_alert}} blocks, so recoveries come too).`);
    return 0;
  }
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

/** Sorting and replies: the named ModelConfig's model (a reply: the profile's), else claude-opus-5-6. */
export function slackModel(cat: Cat, ws: string, use: 'sort' | 'reply', config?: string): string {
  const w = cat.find('Workspace', ws)?.resource as import('@devops-operator/resources').Workspace | undefined;
  const name = config ?? (use === 'reply' ? w?.spec.model : undefined);
  const m = name ? (cat.find('ModelConfig', name, ws)?.resource as import('@devops-operator/resources').ModelConfig | undefined)?.spec.model : undefined;
  return m ?? 'claude-opus-5-6';
}

/**
 * The credential checks with the sign-ins that are gone from the person's machine (docs/cli-credentials.md): a gone one
 * is a failing line of its own until a later check of that credential passes.
 */
function withGone(probes: import('@devops-operator/core').CredentialProbe[], gone: { credential: string; at: number; why: string; kind?: 'gone' | 'offline' | 'stale' | 'locked' }[]): import('@devops-operator/core').CredentialProbe[] {
  const out = probes.filter((p) => !gone.some((g) => g.credential === p.credential && p.at <= g.at));
  const words = {
    gone: { pre: 'source gone: ', cause: 'the sign-in this credential refers to is not on your machine any more', fix: 'sign in again with that CLI on your machine (the credential follows it), or remove the credential' },
    offline: { pre: '', cause: 'this credential refers to a sign-in in a person\'s own account, through their dop helper, and the helper does not answer', fix: 'start it again in their terminal: dop helper (or dop helper --install, to start it with their session)' },
    stale: { pre: '', cause: 'the copy of the sign-in stored in dop was refused, or its expiry passed', fix: 'run dop connect again in your own terminal: it stores the new sign-in in place of this one' },
    locked: { pre: '', cause: 'this credential is an item of the encrypted credentials file, and the file is locked (at every start, after Lock now or the idle lock)', fix: 'enter the file\'s password in the Inbox (a person signed in with a code)' },
  };
  for (const g of gone) {
    if (out.some((p) => p.credential === g.credential)) continue;
    const w = words[g.kind ?? 'gone'];
    out.push({ credential: g.credential, ok: false, checked: 'none', at: g.at, ms: 0, error: `${w.pre}${g.why}`, cause: w.cause, fix: w.fix });
  }
  return out.sort((a, b) => a.credential.localeCompare(b.credential));
}

export async function serve(args: string[], io: Io, opts: { signal?: AbortSignal; onListen?: (port: number) => void; kube?: KubeApi; sshRunner?: import('@devops-operator/core').SshRunner; /** Tests: how psql and mysql run, and where names resolve. */ db?: { exec?: import('@devops-operator/core').DbExec; resolve?: (host: string) => Promise<string[]> }; /** Tests: how cloud accounts reach their clouds (an emulator, or a refusal). */ cloudFetch?: import('@devops-operator/core').CloudFetch; /** Tests: what the read-only reach calls of a CLI credential answer. */ cliFetch?: import('@devops-operator/core').ReachFetch; /** Tests: the release server of the update check, and its environment. */ release?: { feed?: Feed; env?: NodeJS.ProcessEnv; now?: () => number } } = {}): Promise<number> {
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
  // the knowledge worker (SPEC §5.22.8): inline (default), external (its own process) or off
  const workerMode = (process.env.DOP_KNOWLEDGE_WORKER ?? 'inline').trim() || 'inline';
  if (!['inline', 'external', 'off'].includes(workerMode)) { io.err('DOP_KNOWLEDGE_WORKER is inline, external or off'); return 2; }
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
    io.err('DOP_POLLER_TOKEN_FILE: one token opens every poller group and the receiver; for more than a laptop give each part its own (DOP_POLLER_TOKENS_DIR; dop doctor says how)');
  }
  // one token per poller deployment (pollers-intakes, pollers-sources, receiver): each may do only its own part
  const groupTokens: { name: string; roles: string[]; token: string }[] = [];
  const ptDir = process.env.DOP_POLLER_TOKENS_DIR;
  if (ptDir) {
    for (const [file, roles] of Object.entries(GROUP_TOKENS)) {
      // the knowledge worker's file is read when it is there, never made: most installs run it inline
      if (OPTIONAL_TOKENS.has(file) && !existsSync(join(ptDir, file))) continue;
      try { groupTokens.push({ name: OPTIONAL_TOKENS.has(file) ? file : `pollers-${file}`, roles, token: pollerTokenFile(join(ptDir, file)) }); } catch (e) { io.err(`DOP_POLLER_TOKENS_DIR: ${file}: ${(e as Error).message}`); }
    }
    if (!groupTokens.length) { io.err(`DOP_POLLER_TOKENS_DIR: no token in ${ptDir} (files ${Object.keys(GROUP_TOKENS).join(', ')})`); return 2; }
  }

  // the knowledge worker's own token (role knowledge, nothing else): DOP_KNOWLEDGE_TOKEN_FILE (made 0600 if missing), or
  // the file knowledge-worker in DOP_POLLER_TOKENS_DIR when it is there (above)
  let knowledgeToken: string | undefined = groupTokens.find((g) => g.name === 'knowledge-worker')?.token;
  const ktFile = process.env.DOP_KNOWLEDGE_TOKEN_FILE;
  if (ktFile) {
    try { knowledgeToken = pollerTokenFile(ktFile); } catch (e) { io.err(`DOP_KNOWLEDGE_TOKEN_FILE: ${(e as Error).message}`); return 2; }
  }

  const exec = executionConfig(fl.f);
  if (typeof exec === 'string') { io.err(exec); return 2; }
  const picked = await profileNames(fl, io);
  if (!picked) return 2;
  const names = picked.names;
  // one cluster namespace per profile: two profiles in one (or several with DOP_STORE_CLUSTER_NS=none) would share state
  if (recordMode() === 'kurwa') {
    let cfg: ReturnType<typeof clusterConfig> | undefined;
    try { cfg = clusterConfig(); } catch { /* said when the profile opens */ }
    const clash = cfg ? namespaceClash(names.map((n) => join(fl.f.data ?? 'data', n)), cfg) : undefined;
    if (clash) { io.err(`DOP_STORE=kurwa: ${clash}`); return 2; }
  }
  const withWorkers = !!(exec.docker || exec.kubernetes);
  if (picked.folder.length > 1 && withWorkers) {
    io.err('several profiles with workers: run one serve per profile (--ws <name>), so that no worker shares a Docker proxy, a workers namespace or an egress proxy with another profile');
    return 2;
  }
  type Opened = NonNullable<Awaited<ReturnType<typeof open>>>;
  // profiles made in Settings → Profiles share no workers: with workers they plan only (a serve of their own runs them)
  const openOne = (ws: string) => (withWorkers && !picked.folder.includes(ws) ? open({ ...fl, f: { ...fl.f, ws } }, io, undefined, { noHost: true, serve: true, ...(opts.db ? { db: opts.db } : {}) }) : open({ ...fl, f: { ...fl.f, ws } }, io, exec, { serve: true, ...(opts.db ? { db: opts.db } : {}) }));
  const opened: Opened[] = [];
  const closeOne = async (w: Opened) => { await w.exec?.close(); w.clusters?.close(); w.links?.close(); w.store.close(); w.config.close(); };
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
  const credsStarted = new Set<object>();
  const ac = new AbortController();
  const stop = () => ac.abort();
  const agents = fl.f.agents ?? 'agents';
  const dataRoot = fl.f.data ?? 'data';
  // signed-in browsers, kept over a restart (hashed ids only); a code session lasts DOP_CODE_SESSION_DAYS (30) from its last use
  const sessions = new core.Sessions({ path: join(dataRoot, 'browser-sessions.json'), codeDays: core.codeSessionDays(process.env.DOP_CODE_SESSION_DAYS) });
  // the people's own look (theme, filters): one 600 file for every profile of this server (prefs.ts)
  const prefs = new core.UiPrefs(join(dataRoot, 'ui-prefs.json'));
  // a newer dop for the dashboard's quiet line: one check for every profile of this server, at most once a day
  const releaseCheck = new ReleaseCheck({ current: core.buildInfo().version, ...opts.release });
  const release = () => releaseCheck.view();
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
    // a new profile takes the sign-ins of the one it was asked in: only those whose seal holds there, sealed again
    // under its own key at its first start (issue 574)
    signinsFor: (from, file, text) => {
      const c = parts.find((x) => x.w.ws === from)?.w.config;
      let key: Buffer | undefined;
      try { key = c ? profileMaster(c, storeKey(storeKeyPath(fl.f['store-key']), dataRoot))(false) : undefined; } catch { key = undefined; }
      const sealed = !c || c.meta(file === 'api-users.json' ? USERS_SEAL_MARK : tokensSealMark(file)) === '1';
      return core.signinsForCopy(join(dataRoot, from, file), file, text, key, sealed);
    },
    opens: (name, token) => (!!given && sameText(token, given)) || !!new core.ApiTokens(tokensPath(fl, name), undefined, ((c) => (c ? tokenSeal(fl, c) : undefined))(parts.find((x) => x.w.ws === name)?.w.config)).verify(token),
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
        io.err(`${name}: profile started (Settings → Workspace → Profiles)`);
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
      io.err(`${name}: profile archived: its loop and pollers stopped (Settings → Workspace → Profiles)`);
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
    const tokens = new core.ApiTokens(tokensPath(fl, w.ws), undefined, tokenSeal(fl, w.config));
    // the first start with the key seals the tokens there (their roles bound to them); then a hand edit fails closed
    // every kind of token (2026-12-31): API, machine, source, poller and MCP tokens
    const sealStart = (t: import('@devops-operator/core').ApiTokens, what: string) => {
      try {
        const n = t.sealAll();
        if (n) log(`${what}: sealed ${n} token${n === 1 ? '' : 's'} of ${w.ws}`);
        const named = t.nameRolesOnce();
        if (named.length) log(`${what}: ${named.join(', ')} had no roles; each now has its name as its role, sealed (a token's name no longer counts by itself)`);
      } catch (e) { log(`${what}: not sealed: ${(e as Error).message}`); }
    };
    sealStart(tokens, 'api tokens');
    const users = w.people;
    const machineTokens = new core.ApiTokens(machinesPath(fl, w.ws), undefined, tokenSeal(fl, w.config, true, 'machine-tokens.json'));
    const sourceTokens = new core.ApiTokens(sourceTokensPath(fl, w.ws), undefined, tokenSeal(fl, w.config, true, 'source-tokens.json'));
    const pollerTokens = new core.ApiTokens(pollerTokensPath(fl, w.ws), undefined, tokenSeal(fl, w.config, true, 'poller-tokens.json'));
    sealStart(machineTokens, 'machine tokens');
    sealStart(sourceTokens, 'source tokens');
    sealStart(pollerTokens, 'poller tokens');
    if (pollerToken) pollerTokens.forThisRun('pollers', ['pollers', 'receiver'], pollerToken);
    for (const g of groupTokens) pollerTokens.forThisRun(g.name, g.roles, g.token);
    if (knowledgeToken && !groupTokens.some((g) => g.name === 'knowledge-worker')) pollerTokens.forThisRun('knowledge-worker', ['knowledge'], knowledgeToken);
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
    const sources = new core.SourceReader({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, pollers: w.pollers, alertmanager: (n, f) => w.connections.alertmanager(n, f), datadog: (n, f) => w.connections.datadog(n, f), ...(kube ? { kube } : {}), ...(hub ? { pollerHub: hub } : {}),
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
    // My sign-ins (person-signins.ts): a person's own Jira and Slack sign-in, in the profile's encrypted connections store;
    // the outbox uses one only on that person's own Send
    // each row bound to the person's immutable id (owner 2026-12-31): a new person of the same name inherits nothing
    const personId = (name: string) => { const p = w.people.get(name); return p ? core.personIdOf(w.ws, p) : undefined; };
    const signins = new core.PersonSignins({ connections: w.connections.rawStore, store: w.store, workspace: w.ws, log, personId });
    try { const a = signins.adopt(w.people.list()); if (a.adopted.length || a.left.length) log(`my sign-ins: ${a.adopted.length} bound to their person, ${a.left.length} older than their person left unused (revoke them in People)`); } catch (e) { log(`my sign-ins: ${(e as Error).message}`); }
    const outbox = new core.Outbox({ store: w.store, workspace: w.ws, policy: () => core.outboxPolicy(w.settings.catalogue, w.ws), model: w.model, modelId: () => slackModel(w.settings.catalogue, w.ws, 'reply'), blocked, log, signins: () => signins });
    const autoFiler = new core.AutoFiler({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, trackers: () => w.connections.trackers(), writes: () => policyWrites(w.settings.catalogue, w.ws), filer, outbox, log });
    // the docs import and the Knowledge page (SPEC §5.6): docs of the Service repositories, read with this profile's connections
    const docs = new core.DocsSync({ know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, hostFor: core.docsHostFor(w.connections), pollers: w.pollers, log });
    // a person's own documents (Knowledge → Import) are read with the learn step's model and budget: the learner is made just below
    const knowledge = new core.KnowledgeView({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, docs, model: w.model, learn: () => learner, ...(w.claudeModel ? { claude: () => w.connections.claudeStatus() } : {}) });
    // the learn step (SPEC §5.6.5): finished tasks, chats with tool use and work items become knowledge (small model, own daily budget)
    const learner = new core.Learner({ store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, blocked, log });
    // why tasks failed (SPEC §5.10.21): rules on every failed or blocked task, a small capped model call when they are not sure; the first turn classifies the old ones
    const failures = new core.FailureAnalyzer({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, blocked, log });
    // fixing failures by itself (SPEC §5.10.22): safe re-runs once per task and cause, config fixes as W1 proposals
    const autofix = new core.AutoFixer({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, failures, ops: w.op, config: w.settings as unknown as AutofixConfig, model: w.model, blocked, track: (k, p) => runs.track(k, p), log });
    const failuresLoop = { tick: async () => { const r = await failures.tick(); const a = await autofix.tick(); return { errors: [...r.errors, ...a.errors] }; } };
    // knowledge bases in git (docs/knowledge-repos.md): a repository with the role knowledge-base, read when its branch moves
    const kb = new core.KbSync({ know: w.knowledge, store: w.store, catalogue: () => w.settings.catalogue, workspace: w.ws, hostFor: core.docsHostFor(w.connections), pollers: w.pollers, log });
    // claims (SPEC §5.6.22): what each fact rests on, looked at again when a document changes and once a minute
    const claims = new core.Claims({ know: w.knowledge, store: w.store, workspace: w.ws, log });
    kb.onChange(claims.changed);
    const knowSources = new core.KnowledgeSources({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, model: w.model, learner, hostFor: core.docsHostFor(w.connections), log });
    // recheck instead of asking (SPEC §5.6.19): the docs, the node's sources and, in a cluster, its Deployments; read only
    const recheckTree = () => new core.KnowledgeTree(w.settings.catalogue, w.ws, w.knowledge);
    const recheck = new core.Recheck({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, model: w.model, learner, log,
      readers: [core.docsReader(w.knowledge), core.sourcesReader(knowSources), ...(kube ? [core.clusterReader(kube, (node) => { const m = /^service:([^/]+)$/.exec(node); return m ? recheckTree().services.get(m[1]!)?.namespaces ?? [] : []; })] : [])] });
    // knowledge after a task (SPEC §5.6.21): what a task used or touched, checked once it changed something and when its
    // pull request is merged; read-only looks through the cluster's read tools (never a write) and the docs search
    const lookTools = kube ? new Map(core.kubeTools({ server: 'cluster', kube, redact: core.makeRedactor() }).map((t) => [t.name, t])) : new Map();
    const look = (name: string) => { const t = lookTools.get(name); return t ? async (i: Record<string, string>) => { const r = await t.run(i, new AbortController().signal); if (r.isError) throw new Error(r.text); return r.text; } : undefined; };
    const afterTask = new core.AfterTask({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, model: w.model, blocked, log,
      verifiers: Object.fromEntries((['k8s_list', 'k8s_get', 'k8s_describe', 'k8s_events'] as const).flatMap((n) => { const f = look(n); return f ? [[n, f]] : []; })),
      prMerged: async (task, pr) => {
        const t = w.connections.trackers().find((x) => x.ticketState && x.repository && x.repository.toLowerCase() === pr.repo.toLowerCase());
        if (!t) return undefined;
        try { return (await t.ticketState!(task, pr)) === 'merged'; } catch { return undefined; }
      } });
    // learned facts about a team with a knowledge repository go there as a pull request (SPEC §5.20.4)
    const memoryPr = new core.MemoryProposer({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, writes: () => policyWrites(w.settings.catalogue, w.ws), log,
      writer: (credential) => {
        const g = w.connections.gitea(credential, 'learned facts pull request');
        const site = g.url.replace(/\/+$/, '');
        // its defaultBranch is the one Gitea reports: never a name assumed
        return core.giteaWriter({ url: site, token: g.token });
      } });
    // the API server of this profile, made below: the daemon's on-call rounds, the chat and Hyperhands reach it late
    let apiRef: InstanceType<typeof core.ApiServer> | undefined;
    // the files of tasks for the task page (Jira attachments, files of the Slack thread): a cache beside the profile, the
    // audit says what is kept (ticket-media.ts, slack-files.ts)
    const media = new core.TicketMedia({ dir: join(fl.f.data ?? 'data', w.ws, 'ticket-media'), store: w.store });
    const daemon = new core.Daemon({ media, paused: () => core.readOnlyReason(licence()), oncall: { tick: () => apiRef?.oncall.tick() ?? Promise.resolve() }, docs, learn: learner, failures: failuresLoop, vacuum: { tick: async () => { try { await vacuum.tick(); } finally { try { autoApply.tick(); second.tick(); } catch (e) { log(`auto-apply: ${(e as Error).message}`); } try { chatAccess?.tick(); } catch (e) { log(`chat access: ${(e as Error).message}`); } try { chatAnswers.tick(); } catch (e) { log(`chat answers: ${(e as Error).message}`); } try { claims.tick(); } catch (e) { log(`claims: ${(e as Error).message}`); } void knowSources.tick().catch((e) => log(`knowledge sources: ${(e as Error).message}`)); void kb.tick().catch((e) => log(`knowledge bases: ${(e as Error).message}`)); void recheck.tick().catch((e) => log(`recheck: ${(e as Error).message}`)); void knowWorker.tick().catch((e) => log(`knowledge worker: ${(e as Error).message}`)); void afterTask.tick().catch((e) => log(`knowledge after a task: ${(e as Error).message}`)); void memoryPr.tick().catch((e) => log(`memory pull requests: ${(e as Error).message}`)); } } }, outbox, pollers: w.pollers, operator: w.op, store: w.store, sources, autoFile: autoFiler, watcher: w.watcher, flowScan: { workspace: w.ws, manualMinutes: core.playbookMinutes(() => w.settings.catalogue) }, deliverer: new core.Deliverer({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, credential: (n, f) => w.connections.forAgent(n, f), ...(kube ? { kube } : {}) }), trackers: () => w.connections.trackers(), trackersWrite: () => policyWrites(w.settings.catalogue, w.ws), runs, settleMs: 1000, slack: () => slack.threads(), taskLink: (k) => core.taskLink(w.settings.catalogue, w.ws, k), ...(w.exec?.broker ? { probes: { broker: w.exec.broker } } : {}), ...(hub ? { pollerHub: hub } : {}), log });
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
    // rights from the chat (chat-access.ts): the minimal right as a card; the person's click, the normal W1 approval
    let chatAccess: InstanceType<typeof core.ChatAccess> | undefined;
    // answers from the chat (chat-answers.ts): the drafted answers a task waits for as a card; the person's click sends them
    const chatAnswers = new core.ChatAnswers({ store: w.store, workspace: w.ws, log });
    // budgets from the chat (chat-budget.ts): a budget change as a card; the person's click, the normal Policy approval
    const chatBudget = new core.ChatBudget({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, settings: () => core.accessSettings(w.settings, w.store), log });
    // a conversation about a node of the knowledge tree (SPEC §5.6.12): answered from its facts and docs, fact changes only proposed
    // "remember: …" in any chat (SPEC §5.6.14): one confirmed fact of the person, Undo and Move on its card
    const memory = new core.ChatMemory({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws });
    // durable facts from a person's answers to dop's questions (SPEC §5.6.15): the learn step's model and budget
    const branch = new core.BranchConfirm({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws });
    const answerKnowledge = new core.AnswerKnowledge({ store: w.store, know: w.knowledge, catalogue: () => w.settings.catalogue, workspace: w.ws, model: w.model, learner, log });
    const knowledgeChat: InstanceType<typeof core.KnowledgeChat> = new core.KnowledgeChat({ store: w.store, know: w.knowledge, workspace: w.ws, view: () => knowledge, model: w.model, modelId: (): string => chat.modelOf() ?? core.LEARN_DEFAULTS.model });
    const chat = new core.ChatService({ store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, reads: w.reads, onDuty: (ru) => apiRef?.oncall.whoWords(ru) ?? 'The on-call schedules are not read yet.', blocked, log, propose, ssh, ...(w.links ? { links: w.links } : {}), sessions: w.op.sessions, knowledge: knowledgeChat, know: w.knowledge, giteaHosts: () => w.connections.list().filter((c) => c.provider === 'gitea').map((c) => { try { return new URL(c.public.url ?? '').hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean), memory, ...(twoPerson !== undefined ? { twoPerson } : {}), issues: () => !!chatIssues && chatIssues.targets().length > 0 && !chatIssues.blocked(), direct: () => chatDirect, access: () => chatAccess, answers: () => chatAnswers, budget: () => chatBudget });
    chatAccess = new core.ChatAccess({
      store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, settings: () => core.accessSettings(w.settings, w.store), log,
      solo: () => !!apiRef?.solo().on, resume: (id, text) => { chat.resume(id, text); },
    });
    chatIssues = new core.ChatIssues({
      store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, chat, outbox, model: w.model, blocked, log,
      writes: () => policyWrites(w.settings.catalogue, w.ws), trackers: () => w.connections.trackers(),
      gitea: { repos: () => w.connections.giteaRepos(), issues: (repo) => w.connections.giteaIssues(repo) },
    });
    chatDirect = new core.ChatDirect({
      store: w.store, workspace: w.ws, catalogue: () => w.settings.catalogue, issues: () => chatIssues, log,
      solo: () => !!apiRef?.solo().on,
      // a task made in the chat carries the conversation's service (its page, or the one the person named)
      services: () => knowledge,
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
      // the question cards of a step's ask: the chat's model and its cost cap per reply
      chatModel: () => chat.modelOf(), usdPerReply: () => chat.usdPerReply(),
    });
    // Suggest on a finding's quick actions (Not current, Expected, Not needed): by the state and the knowledge, else the small model, capped
    const findingSuggester = new core.FindingSuggester({
      store: w.store, workspace: w.ws, search: (t, l) => knowledge.search(t, l), model: w.model, blocked, log, // reads only; never applies anything
      modelId: () => (chat.modelOf() ? askSuggester.modelId() : undefined),
    });
    const reviewer = new core.Reviewer({ store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, model: w.model, learner, suggester, log });
    const quick = new core.QuickReview({ store: w.store, know: w.knowledge, workspace: w.ws, reviewer, learner, model: w.model, log });
    const vacuum = new core.Vacuum({ store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, reviewer, blocked, log });
    // Accept all recommended, the standing auto-apply policy (off until a person turns it on) and the second opinion
    const autoApply = new core.AutoApply({ store: w.store, know: w.knowledge, workspace: w.ws, quick, reviewer, vacuum, dryRun: () => autofix.dryRun(), log });
    const second = new core.SecondOpinion({ store: w.store, workspace: w.ws, auto: autoApply, reviewer, learner, model: w.model, blocked, log });
    autoApply.onBatch = (b) => second.afterBatch(b);
    const desk = new core.ReviewDesk({ store: w.store, know: w.knowledge, workspace: w.ws, quick, auto: autoApply, learner });
    // the knowledge worker (SPEC §5.22.8): read-only looks at the code host of the profile's Service repositories
    // auto-discard's rule 4 asks the learn step's model about the drafts its patterns could not place (a small daily budget)
    const oneOff = new core.OneOffModel({ store: w.store, know: w.knowledge, workspace: w.ws, ...(w.model ? { model: w.model } : {}), modelName: () => learner.settings().model, log });
    const knowWorker = knowledgeWorkerFor(core, w, { mode: workerMode as import('@devops-operator/core').WorkerMode, quick, auto: autoApply, oneOff, log });
    if (workerMode === 'external') log(`knowledge worker: external; the items wait for its process (dop server knowledge-worker)${knowledgeToken ? '' : ' — no DOP_KNOWLEDGE_TOKEN_FILE: make a token with api token add-poller <name> --knowledge'}`);
    // the arbiter: a third opinion on the second opinion's disagreements; it only reads and never applies anything
    const arbiterAgent = () => {
      const e = w.settings.catalogue.ofKind('Agent').find((x) => x.name === core.ARBITER_AGENT && x.resource && (!x.workspace || x.workspace === w.ws));
      const spec = e?.resource ? (e.resource as { spec?: { model?: string; limits?: { budgetUsd?: number } } }).spec : undefined;
      return spec ? { ...(spec.model ? { model: spec.model } : {}), ...(spec.limits?.budgetUsd !== undefined ? { budgetUsd: spec.limits.budgetUsd } : {}) } : undefined;
    };
    const arbiter = new core.Arbiter({ store: w.store, know: w.knowledge, workspace: w.ws, auto: autoApply, second, learner, model: w.model, agent: arbiterAgent, blocked, log });
    second.afterRun = () => arbiter.afterSecond();
    w.op.sshCardsVia((task, person, server, d, why) => chat.taskCard(task, person, server, d, why), (task, person, d) => chat.taskAllowanceRan(task, person, d));
    const slack = new core.SlackService({
      store: w.store, workspace: w.ws, media, model: w.model, logins: () => w.connections.slacks(), log, pollers: w.pollers,
      openTasks: () => w.store.listTasks({ workspace: w.ws }).filter((t) => t.state !== 'Done' && t.state !== 'Failed').map((t) => ({ key: t.key, title: t.title })),
      writes: () => policyWrites(w.settings.catalogue, w.ws),
      modelId: (use, config) => slackModel(w.settings.catalogue, w.ws, use, config),
      blocked,
      // the buttons of a task's thread and `stop` typed in it: the operator's own checks (approvers, four eyes)
      ops: {
        approve: (key, step, by, decision, comment, roles) => { w.op.approve(key, step, by, decision, comment, roles); void runs.kick(key); },
        stop: (key, by, reason) => w.op.stop(key, by, reason),
        retry: async (key, by, step, roles) => { const r = await w.op.retry(key, by, step, roles); void runs.kick(key); return r; },
      },
    });
    // MCP (SPEC §5.3 b): tokens of their own, with scopes; DOP_MCP=off serves no /api/mcp
    const mcpTokens = process.env.DOP_MCP === 'off' ? undefined : new core.ApiTokens(mcpTokensPath(fl, w.ws), undefined, tokenSeal(fl, w.config, true, 'mcp-tokens.json'));
    if (mcpTokens) sealStart(mcpTokens, 'MCP tokens');
    // the Hyperhands service (SPEC §5.14): off until a person links it; DOP_HYPERHANDS=off keeps it off
    const hyperhands = new core.HyperhandsLink({
      store: w.store, workspace: w.ws, connections: w.connections.rawStore, statePath: join(dataRoot, w.ws, 'hyperhands.json'),
      backend: () => apiRef!.mcpBackend(), version: core.buildInfo().version, disabled: process.env.DOP_HYPERHANDS === 'off', log,
      ...(process.env.DOP_HYPERHANDS_URL ? { defaultUrl: process.env.DOP_HYPERHANDS_URL } : {}),
    });
    // device sign-in (dop login, the TUI): sessions of people, confirmed in the dashboard; hashes only, 600
    const devices = users && !noAuth ? new core.DeviceLogins(join(dataRoot, w.ws, 'device-sessions.json'), { audit: (actor, kind, data) => w.store.audit({ actor, kind, data }) }) : undefined;
    // a link ends with the terminal session that made it (Settings → Devices)
    if (devices && w.links) w.links.alive = (person, session) => devices.sessions(person).some((x) => x.id === session);
    // profile export and import (docs/profile-export.md): what waits for approval is kept next to the profile's state
    const transfer = new core.ProfileTransfer({ workspace: w.ws, store: w.store, settings: () => w.settings, connections: w.connections, know: w.knowledge, requestsPath: join(dataRoot, w.ws, 'imports.json') });
    // Sources → Discover (docs/discover.md): the person's machine through the host helper, names only, as proposals
    const hostHelper = core.hostHelperFromEnv();
    // without a host helper (dop in a cluster or on a server) the person sends the scan from their own machine
    const discover = new core.DiscoverService({ workspace: w.ws, store: w.store, settings: () => w.settings, know: w.knowledge, helper: () => hostHelper, statePath: join(dataRoot, w.ws, 'discover.json') });
    // the sign-ins of the person's own CLIs (docs/cli-credentials.md): asked at start where a host helper runs, offered
    // once in the Inbox, connected by a person only, by reference; DOP_CLI_CREDS=off asks nothing
    // dop under another user (a service account, Podman under it): the person's own helper (dop helper), DOP_PERSON_HELPER
    const personHelper = core.personHelperFromEnv();
    // the encrypted credentials file (dop local up --creds-file): one per core, locked at start, unlocked by a person
    const credsFile = core.credsFileFromEnv({ statePath: join(dataRoot, 'creds-file.json'), log });
    const credsCtx = { workspace: w.ws, settings: () => w.settings, store: w.store };
    // a native dop (dop local up --native): its local folders and, with --whole-home, what agents get from the home
    const native = core.nativeRuntime();
    native?.configure(dataRoot, log);
    // the opt-in typed confirmation of --whole-home: when this profile's Policy says spec.wholeHome.confirm: true
    native?.wholeHome?.confirmWhen(w.ws, () => policyOf(w.settings.catalogue, w.ws)?.spec.wholeHome?.confirm === true);
    const cliCreds = process.env.DOP_CLI_CREDS === 'off' ? undefined : new core.CliCredsService({
      workspace: w.ws, store: w.store, settings: () => w.settings, helper: () => hostHelper, ...(personHelper ? { personHelper: () => personHelper } : {}), runAs: core.runContext(),
      connections: w.connections, statePath: join(dataRoot, w.ws, 'cli-creds.json'), log,
      ...(opts.cliFetch ? { fetch: opts.cliFetch } : {}),
    });
    // cloud accounts by federation (SPEC §5.18): read-only, credentials in memory only; nothing minted without the issuer
    const cloud = cloudOff ? undefined : new core.CloudService({ workspace: w.ws, catalogue: () => w.settings.catalogue, ...(issuer ? { issuer } : {}), store: w.store, pollers: w.pollers, log, ...(opts.cloudFetch ? { fetch: opts.cloudFetch } : {}) });
    cloud?.register();
    const server = new core.ApiServer({
      ...(cloud ? { cloud } : {}), ...(issuer ? { issuer } : {}),
      licence, hyperhands, prefs, release, transfer, secondPath: join(dataRoot, w.ws, 'second-approvals.json'), discover, ...(cliCreds ? { cliCreds } : {}), ...(mcpTokens ? { mcpTokens } : {}), ...(oauth ? { oauth } : {}), ...(oauthIssuer ? { oauthIssuer } : {}), ...(devices ? { devices } : {}), ...(w.clusters ? { clusters: w.clusters } : {}), ...(devices && w.links ? { links: w.links } : {}),
      ...(w.model instanceof core.RoutedModel ? { models: w.model } : {}), ...(w.claudeModel ? { claudeStatus: () => w.connections.claudeStatus() } : {}),
      replier: (a) => slack.replier(a), slackThreads: () => slack.threads()?.threads, signins, sources, chat, chatIssues, chatDirect, chatAccess, chatAnswers, chatBudget, knowledgeChat, memory, answerKnowledge, branch, knowSources, kb, claims, recheck, afterTask, suggester, askSuggester, findingSuggester, learner, failures, autofix, reviewer, quick, autoApply, desk, knowledgeWorker: knowWorker, second, arbiter, vacuum, ...(w.reads.db ? { db: w.reads.db } : {}), ...(w.reads.monitoring ? { monitoring: w.reads.monitoring } : {}), knowledge, sshRunner, sshKey: ssh.key, ...(process.env.DOP_EGRESS_IP ? { sshEgress: process.env.DOP_EGRESS_IP } : {}), machineTokens, sourceTokens, media, ticketHooks: daemon, pollers: w.pollers, pollerTokens, ...(hub ? { pollerHub: hub } : {}), ...(internal ? { internalApart: true } : {}),
      build: buildId(), store: w.store, operator: w.op, runs, wip, ...(w.exec?.pools ? { workerPools: w.exec.pools } : {}), sessions, catalogue: w.settings.catalogue, settings: w.settings, connections: w.connections, workspace: w.ws, tokens, users, ...(noAuth ? { noAuth } : {}), ...(soloOwner ? { soloOwner } : {}), ...(twoPerson !== undefined ? { twoPerson } : {}),
      trackers: () => w.connections.trackers(), trackersWrite: () => policyWrites(w.settings.catalogue, w.ws), filer, autoFiler, outbox, profiles,
      health: () => withGone(core.credentialHealth(w.store, w.ws, (n) => !!w.settings.catalogue.find('Credential', n, w.ws)?.resource), [...(cliCreds?.health() ?? []), ...(credsFile?.health(credsCtx) ?? [])]), log, ui: (p) => uiFile(p),
      ...(credsFile ? { credsFile } : {}), ...(native ? { native } : {}),
      // production health (SPEC §11.6): environments people set and first-seen times beside the profile's state
      // on call (SPEC §5.21): a page leaves the bell through the connected Slack bot; e-mail and Telegram are not set up here
      page: {
        send: (channel, to, text) => (channel === 'slack' ? slack.page(to, text) : Promise.resolve({ ok: false, note: `no ${channel === 'email' ? 'e-mail' : 'Telegram'} sender in this install` })),
        channels: () => ({ slack: slack.canPage(), email: false, telegram: false }),
      },
      prod: { path: join(dataRoot, w.ws, 'prod.json'), facts: () => w.knowledge.listFacts({ status: ['confirmed'], limit: 3000 }).map((f) => ({ node: f.node, text: f.text })) },
    });
    apiRef = server;
    cliCreds?.start();
    // one timer for the file (the idle lock, end dates) and one scan of the home, whatever the number of profiles
    if (credsFile && !credsStarted.has(credsFile)) { credsStarted.add(credsFile); credsFile.start(); }
    if (native?.wholeHome && !credsStarted.has(native.wholeHome)) { credsStarted.add(native.wholeHome); native.wholeHome.start(); }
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
    // why a task is not moving (task-why.ts): the notice once a task waits on a person or stalls, every minute
    x.server.startWhy(x.ac.signal);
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
  const stray = await strayGuard(io);
  let door: Awaited<ReturnType<typeof openDoor>>;
  let backups: Promise<void> | undefined;
  try {
    const a = await server.listen(port, host);
    io.out(`dop ${names.join(', ')}: API on http://${host}:${a.port}, loop every ${everyMs / 1000}s, up to ${wip} tickets at once${names.length > 1 ? ' in each profile' : ''}`);
    if (internal) {
      const ia = await server.listenInternal(internal.port, internal.host);
      io.out(`internal API for poller pods on http://${internal.host}:${ia.port} (pollers ${pollersMode})`);
    }
    for (const x of parts) run(x);
    if (recordMode() === 'kurwa-embedded') {
      const data = resolve(fl.f.data ?? 'data');
      door = await openDoor({ data, agents: resolve(fl.f.agents ?? 'agents'), log: io.err, run: async (cmd, args2, io2, input) => {
        if (cmd === 'api') return api(args2, io2, { inCore: true });
        if (cmd === 'source') return source(args2, io2, { inCore: true });
        if (cmd === 'doctor') return (await import('./doctor.js')).doctor(args2, io2, process.env, { inCore: true });
        // the others work on a profile this core has open
        const asked = parse(args2).f.ws;
        const k = await profilesKnown(agents, dataRoot, { archived: true });
        const all = [...k.folder, ...k.made];
        const ws = asked ? (all.includes(asked) ? asked : k.aliases[asked]) : all[0];
        const live = parts.filter((x) => !x.ac.signal.aborted);
        const x = live.find((y) => y.w.ws === ws);
        if (!x) { io2.err(`profile "${asked ?? ws ?? ''}" does not run in this core (it runs ${live.map((y) => y.w.ws).join(', ') || 'none'})`); return 2; }
        const o2 = { core: { w: x.w, ...(input !== undefined ? { input } : {}) } };
        if (cmd === 'config') return (await import('./config.js')).config(args2, io2, o2);
        if (cmd === 'connection') return (await import('./connection.js')).connection(args2, io2, o2);
        if (cmd === 'operators') return (await import('./operators.js')).operators(args2, io2, o2);
        if (cmd === 'findings') return (await import('./findings.js')).findings(args2, io2, o2);
        return (await import('./task.js')).task(args2, io2, o2);
      } });
      backups = startAutoBackup({ data, log: io.err }, ac.signal);
    }
    opts.onListen?.(a.port);
    if (!ac.signal.aborted) await new Promise<void>((r) => ac.signal.addEventListener('abort', () => r(), { once: true }));
    const loops = (await Promise.all(parts.map((x) => x.done!))).flat();
    const bad = loops.find((r) => r.status === 'rejected');
    if (bad) throw (bad as PromiseRejectedResult).reason;
    return 0;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    stray.off();
    await door?.close();
    await backups;
    await server.close();
    for (const x of parts.splice(0)) { await x.done; await closeOne(x.w); }
  }
}

/**
 * The last guard of a serving core: a store that is away for now (its cluster busy, electing, a call over its budget)
 * must never end the process, wherever the failure surfaces. Each part catches it itself (the loop, the streams, the
 * requests); one that slips out of a timer or a promise nobody awaits is written to the log (at most once a minute)
 * and the process goes on. Anything else ends the process as Node would (its stack, exit 1), unless another handler
 * (a test runner) takes it.
 */
export async function strayGuard(io: Pick<Io, 'err'>, exit: (code: number) => void = (c) => process.exit(c)): Promise<{ off: () => void; skipped: () => number }> {
  const { storeAway } = await import('@devops-operator/state');
  let said = 0, skipped = 0;
  const onError = (e: unknown) => {
    if (storeAway(e)) {
      skipped++;
      if (Date.now() - said >= 60_000) { said = Date.now(); io.err(`store away: a background step skipped (${String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 200)}); ${skipped} since start`); }
      return;
    }
    if (process.listenerCount('uncaughtException') > 1) return;
    io.err(e instanceof Error ? (e.stack ?? e.message) : String(e));
    exit(1);
  };
  const onRejection = (r: unknown) => {
    if (storeAway(r)) return onError(r);
    // as without a handler: an unhandled rejection is an uncaught exception
    if (process.listenerCount('unhandledRejection') > 1) return;
    onError(r);
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onRejection);
  return { off: () => { process.off('uncaughtException', onError); process.off('unhandledRejection', onRejection); }, skipped: () => skipped };
}

/**
 * The knowledge worker of a profile (SPEC §5.22.8): its reads are the code host of the profile's Service repositories
 * (Gitea, GET only, with the credential the docs import uses), the live build is this build's commit, and the settings
 * a claim may name are core's own on/off ones (never a value that could be a secret).
 */
export function knowledgeWorkerFor(core: typeof import('@devops-operator/core'), w: { store: import('@devops-operator/state').StateStore; knowledge: import('@devops-operator/state').KnowledgeStore; ws: string; settings: { catalogue: import('@devops-operator/resources').Catalogue }; connections: { gitea(credential: string, usedFor: string): { url: string; token: string; repositories: string[] } } },
  o: { mode: import('@devops-operator/core').WorkerMode; quick?: import('@devops-operator/core').QuickReview; auto?: import('@devops-operator/core').AutoApply; oneOff?: import('@devops-operator/core').OneOffModel; log?: (s: string) => void; env?: NodeJS.ProcessEnv }): import('@devops-operator/core').KnowledgeWorker {
  const env = o.env ?? process.env;
  const signin = (repo: string) => {
    const tree = new core.KnowledgeTree(w.settings.catalogue, w.ws);
    for (const s of tree.services.values()) for (const r of s.repos ?? []) {
      if (r.host !== 'gitea' || r.repo.toLowerCase() !== repo.toLowerCase()) continue;
      try { return w.connections.gitea(r.credential, `knowledge check of ${repo}`); } catch { return undefined; }
    }
    return undefined;
  };
  const looks = new Map<string, import('@devops-operator/core').RepoLook | null>();
  const settings = () => {
    const out: Record<string, boolean | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      if (!/^DOP_[A-Z0-9_]+$/.test(k) || /TOKEN|SECRET|KEY|PASS|CRED/.test(k) || v === undefined) continue;
      const b = /^(on|true|1|yes|enabled)$/i.test(v) ? true : /^(off|false|0|no|disabled)$/i.test(v) ? false : undefined;
      if (b !== undefined) out[k] = b;
    }
    const p = o.auto?.policy();
    if (p) { out['auto mode'] = p.recommended; out['auto-apply'] = p.on; }
    return out;
  };
  const live = () => { const c = core.buildInfo().commit; return c && c !== 'unknown' ? c : undefined; };
  return new core.KnowledgeWorker({
    store: w.store, know: w.knowledge, workspace: w.ws, catalogue: () => w.settings.catalogue, mode: o.mode, ...(o.quick ? { quick: o.quick } : {}), ...(o.auto ? { auto: o.auto } : {}), ...(o.oneOff ? { oneOff: o.oneOff } : {}), live, settings,
    lookFor: (repo) => {
      if (!looks.has(repo)) { const s = signin(repo); looks.set(repo, s ? core.giteaLook(s) : null); }
      return looks.get(repo) ?? undefined;
    },
    signinFor: (repo) => { const s = signin(repo); return s ? { url: s.url, token: s.token } : undefined; },
    ...(o.log ? { log: o.log } : {}),
  });
}

/** DOP_POLLER_TOKENS_DIR: the file of each poller deployment, and what its token may do. */
export const GROUP_TOKENS: Record<string, string[]> = {
  intakes: ['pollers', 'group:intakes'],
  sources: ['pollers', 'group:sources'],
  receiver: ['receiver'],
  checks: ['pollers', 'group:checks'],
  'knowledge-worker': ['knowledge'],
};
/** Files of DOP_POLLER_TOKENS_DIR read only when there (never made). */
export const OPTIONAL_TOKENS = new Set(['knowledge-worker']);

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
  for (const x of want) if (k.archived.includes(x)) io.err(`warning: profile ${x} is archived in Settings → Workspace → Profiles; --ws serves it anyway`);
  const left = leftProfiles(fl.f.data ?? 'data', [...have, ...k.archived, ...Object.keys(k.aliases)]);
  if (left.length) io.err(`warning: ${left.join(', ')} ${left.length === 1 ? 'has' : 'have'} data in ${fl.f.data ?? 'data'} but ${left.length === 1 ? 'is' : 'are'} not in the resource folder ${agents}, so ${left.length === 1 ? 'it is' : 'they are'} not served: mount the folder ${left.length === 1 ? 'it' : 'they'} came from at /op/agents (or --agents); the image's own folder starts empty since the examples left it (docs/upgrade.md)`);
  return { names: want, folder: want.filter((x) => k.folder.includes(x)), all: k.folder };
}

/**
 * Profiles whose data is there (an embedded store) but that neither the folder nor Settings → Profiles names: a profile of
 * a folder that is no longer mounted, such as the examples the image once copied into /op/agents. Only said, never
 * opened: the data stays as it is.
 */
export function leftProfiles(data: string, known: string[]): string[] {
  let names: string[];
  try { names = readdirSync(data, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  return names.filter((n) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(n) && !known.includes(n) && existsSync(join(data, n, 'kurwa'))).sort();
}
