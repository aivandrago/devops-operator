/**
 * Command implementations, kept apart from main.ts so tests call them directly with captured output.
 */
import { existsSync, statSync } from 'node:fs';
import { KINDS, jsonSchemas, loadCatalogue, type Entry, type Kind } from '@devops-operator/resources';

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

const where = (e: Entry) => `${e.file}#${e.doc}`;
const scope = (e: Entry) => e.workspace ?? '(shared)';

function table(rows: string[][]): string {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!))).join('  ')).join('\n');
}

function folder(dir: string | undefined, io: Io): string | undefined {
  if (!dir) { io.err('missing the resource folder, e.g. examples/agents'); return undefined; }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) { io.err(`not a folder: ${dir}`); return undefined; }
  return dir;
}

/** `validate <dir> [--json]`: exit 0 when every resource is Ready (warnings allowed), 1 otherwise. */
export function validate(args: string[], io: Io): number {
  const json = args.includes('--json');
  const dir = folder(args.find((a) => !a.startsWith('--')), io);
  if (!dir) return 2;
  const cat = loadCatalogue(dir);
  if (json) {
    io.out(JSON.stringify(cat.entries.map(({ resource: _r, ...e }) => e), null, 2));
    return cat.ok ? 0 : 1;
  }
  for (const e of cat.entries) {
    io.out(`${e.status === 'Ready' ? 'ok     ' : 'INVALID'} ${e.kind}/${e.name} ${scope(e)}  ${where(e)}`);
    for (const m of e.errors) io.out(`        error: ${m}`);
    for (const m of e.warnings) io.out(`        warning: ${m}`);
  }
  const bad = cat.invalid.length;
  io.out(`\n${cat.entries.length} resources, ${cat.entries.length - bad} ready, ${bad} invalid`);
  return bad ? 1 : 0;
}

/** `get <dir> [kind] [name] [-o json]`: list resources, or print them as JSON. */
export function get(args: string[], io: Io): number {
  const pos = args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '-o');
  const oAt = args.indexOf('-o');
  const output = oAt >= 0 ? args[oAt + 1] : undefined;
  const dir = folder(pos[0], io);
  if (!dir) return 2;
  const cat = loadCatalogue(dir);
  const kindArg = pos[1];
  const kind = kindArg
    ? KINDS.find((k) => k.toLowerCase() === kindArg.toLowerCase() || `${k.toLowerCase()}s` === kindArg.toLowerCase())
    : undefined;
  if (kindArg && !kind) { io.err(`unknown kind "${kindArg}" (one of ${KINDS.join(', ')})`); return 2; }
  let list = kind ? cat.ofKind(kind as Kind) : cat.entries;
  if (pos[2]) list = list.filter((e) => e.name === pos[2]);
  if (pos[2] && !list.length) { io.err(`${kind}/${pos[2]} not found`); return 1; }
  if (output === 'json') {
    io.out(JSON.stringify(list.map((e) => e.resource ?? { kind: e.kind, name: e.name, errors: e.errors }), null, 2));
    return 0;
  }
  const rows = [['KIND', 'NAME', 'WORKSPACE', 'STATUS', 'HASH', 'FILE']];
  for (const e of list) rows.push([e.kind, e.name, scope(e), e.status, e.hash ? e.hash.slice(0, 12) : '-', where(e)]);
  io.out(table(rows));
  return 0;
}

/** `schema [kind]`: JSON Schema of one kind, or all of them. */
export function schema(args: string[], io: Io): number {
  const all = jsonSchemas();
  const k = args[0];
  if (!k) { io.out(JSON.stringify(all, null, 2)); return 0; }
  const hit = Object.keys(all).find((x) => x.toLowerCase() === k.toLowerCase());
  if (!hit) { io.err(`unknown kind "${k}" (one of ${KINDS.join(', ')})`); return 2; }
  io.out(JSON.stringify(all[hit], null, 2));
  return 0;
}

/** `audit verify|export <state.db>`. node:sqlite is loaded lazily, so the other commands work on any Node. */
export async function audit(args: string[], io: Io): Promise<number> {
  const [sub, file] = args;
  if ((sub !== 'verify' && sub !== 'export') || !file) { io.err('usage: dop admin audit verify|export <state.db>'); return 2; }
  if (!existsSync(file)) { io.err(`no such file: ${file}`); return 2; }
  const { SqliteStateStore } = await import('@devops-operator/state');
  const store = new SqliteStateStore(file);
  try {
    if (sub === 'export') { io.out(store.exportAudit().trimEnd()); return 0; }
    const r = store.verifyAudit();
    if (r.ok) { io.out(`audit chain ok: ${r.rows} rows`); return 0; }
    io.out(`audit chain BROKEN at row ${r.brokenAt}: ${r.reason}`);
    return 1;
  } finally {
    store.close();
  }
}

/**
 * `migrate-store <state.db> [--dry-run] [--part p] [--force] [--json]`: copy the parts the double write follows
 * (DOP_STORE=embedded-dual, DOP_STORE_DUAL) from SQLite into the embedded store beside the file, verify counts, hashes and
 * sample searches, and record the result in audit. Idempotent: a part copied already is only verified. `serve` does the
 * same at start; this command is for a stopped dop, a dry run, or a copy made again (--force).
 */
export async function migrateStore(args: string[], io: Io): Promise<number> {
  const file = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--part');
  if (!file) { io.err('usage: dop admin migrate-store <state.db> [--dry-run] [--part knowledge] [--force] [--json]'); return 2; }
  if (!existsSync(file)) { io.err(`no such file: ${file}`); return 2; }
  const part = args.includes('--part') ? args[args.indexOf('--part') + 1] : undefined;
  const { SqliteStateStore, STORE_PARTS } = await import('@devops-operator/state');
  if (part && !STORE_PARTS.includes(part as never)) { io.err(`--part: one of ${STORE_PARTS.join(', ')}`); return 2; }
  if (process.env.DOP_STORE !== 'embedded-dual') { io.err('the double write is off: set DOP_STORE=embedded-dual (and DOP_STORE_DUAL) as serve has it'); return 2; }
  const store = new SqliteStateStore(file, { dualStart: false, log: (x) => io.err(x) });
  try {
    const h = store.storeHealth();
    if (h && !h.open) { io.err(`${h.error}${/held by another/.test(h.error ?? '') ? ': serve copies at its start (restart it), or stop it and run this again' : ''}`); return 1; }
    const reps = store.migrateStore({ ...(args.includes('--dry-run') ? { dryRun: true } : {}), ...(args.includes('--force') ? { force: true } : {}), ...(part ? { parts: [part as never] } : {}) });
    if (args.includes('--json')) io.out(JSON.stringify(reps, null, 2));
    else for (const r of reps) {
      io.out(`${r.part}: ${r.result}${r.ok ? '' : ' (NOT OK)'} in ${r.ms} ms`);
      for (const [k, c] of Object.entries(r.counts)) io.out(`  ${k}: SQLite ${c.sqlite}, store ${c.store}${r.hashes[k] ? (r.hashes[k]!.sqlite === r.hashes[k]!.store ? ', same contents' : ', contents DIFFER') : ''}`);
      if (r.searches) io.out(`  sample searches: ${r.searches.same} of ${r.searches.compared} the same${r.searches.differ.length ? ` (differ: ${r.searches.differ.join(', ')})` : ''}`);
      for (const p of r.problems) io.out(`  problem: ${p}`);
    }
    return reps.every((r) => r.ok) ? 0 : 1;
  } finally {
    store.close();
  }
}

export const HELP = `dop: an AI DevOps operator (docs/cli.md)

usage: dop <command> [args]

the terminal client of a remote dop (also in the small dop binary, docs/tui.md):
  dop login <address> [--device <name>]    sign this terminal in to a remote dop as you
  dop tui [<address>]                      the terminal app of a remote dop
  dop whoami | logout [<context>]          who this terminal is · end its session
  dop contexts | use <context>             the dops this terminal is signed in to (as kubectl's contexts)
  dop profile export|import <profile> …    a profile as YAML, or an encrypted file with its secrets
  dop cluster add|list|remove              other clusters through the DOP Cluster Agent
  dop discover [--print] [--json]          what this machine is signed in to (names only, no network): gh, gcloud,
                                           aws, kubectl, ssh, docker, Claude Code MCP, permissions, memory;
                                           --print: the read-only mounts of dop local up --discover
  dop watch claude|file|run|token|install  your own coding agents, live in a work item's Terminal (metadata only,
                                           redacted; docs/watch.md)
  dop version [--json]                     version, commit and build date

resources and work:
  dop get <dir> [kind] [name] [-o json]    list resources of a folder
  dop task new|list|show|approve|reject|run|resume|tick   work tickets (task help)
  dop source token <name> [--rotate|--revoke]  the webhook token of a pushed Alertmanager source
  dop operators ls|on|off <name>           switch the operators a workspace reads (Settings → Operators)
  dop kube token-manifest <ns>/<sa> …      RBAC for core to mint short tokens of these ServiceAccounts
  dop connection ls|set|test|rm            credentials of a work profile, encrypted in its config.db
  dop findings [--scan]                    where tickets wait and what keeps coming back (draft, dismiss, ticket)

dop's own processes (in its containers and pods):
  dop server serve [--listen 127.0.0.1:8770]   the core loop and the dashboard API
  dop server poller --core <url> --token-file <f>    core's pollers in a pod of their own (DOP_POLLERS=external)
  dop server receiver --core <url> --token-file <f>  the Alertmanager webhook on an address of its own
  dop server toolbox pin [--image <ref>]   the digest of the workers' image: the DOP_TOOLBOX line to pin it
  dop server docker-proxy --listen <socket> …   the restricted Docker API proxy for workers
  dop server egress-relay --listen <h:p> --to <h:p>   the workers' way to the egress proxy when core runs outside Docker
  dop server host-helper --listen <socket> …    the host helper in its container (started by dop local up --discover)

looking after an install:
  dop admin doctor [--online]              is this install ready: resources, storage, sign-in, Claude, secrets,
                                           workers, egress, keyring; --online reaches the connected services
  dop admin backup [--out <file.tar.gz>]   a consistent copy of the data folder (state, config, sign-in)
  dop admin restore <file.tar.gz>          put a backup back into the data folder (core stopped)
  dop admin migrate-store <state.db> [--dry-run] [--part p] [--force]   copy state into the embedded store and verify
  dop admin migrate-resources [--dry-run] [--back]   stored resources to apiVersion dop.hypersurgery.dev/v1alpha1
  dop admin audit verify|export <state.db> check or export the audit chain
  dop admin secret set|rm|ls               root secrets in the OS keychain (a person only)
  dop admin validate <dir> [--json]        check every resource in a folder
  dop admin schema [kind]                  JSON Schema of the resource kinds
  dop admin config ls|show|apply|history|revert   edit resources; every save is a version in config.db
  dop admin licence show|install|check     the licence file (with DOP_LICENCE_CHECK=1), offline
  dop admin mcp --core <url> --token-file <f>    dop as an MCP server on stdio, for Claude Code and other clients
  dop admin api user add|rm|ls <name>      people who sign in with a one-time code
  dop admin api token add|rm|ls <name>     personal API tokens for the dashboard
  dop admin api token add-poller|rm-poller <name>   tokens of poller pods and the webhook receiver
  dop admin api token add-mcp|rm-mcp <name>    MCP tokens with scopes (docs/mcp.md)

dop on this machine:
  dop local up [--discover] [--solo-owner <name>] [--no-auth] [--dry-run]   dop with Docker Compose: outside a checkout
                                           the released images, pulled (docs/laptop.md); inside one, built from it;
                                           --discover: your config files read-only for the host helper (docs/discover.md)
  dop local down [-v]                      stop it; -v also deletes its data
  dop local ps                             its containers
  dop local logs [-f] [<service>]          their logs
  dop local admin <command>…               an admin command in a core container (api user add, doctor, …)
  dop local run <command>…                 any other dop command in a core container (task new, …)
  dop local compose <args>…                docker compose itself, with dop's files
  dop local dir                            the folder of the release way's compose files

The old flat forms (dop serve, dop doctor, …) and the old name (devops-operator) still work for two releases,
with a one-line note on stderr.`;
