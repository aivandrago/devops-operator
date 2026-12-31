/**
 * Command implementations, kept apart from main.ts so tests call them directly with captured output.
 */
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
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
  if (!dir) { io.err('missing the resource folder, e.g. images/core/agents'); return undefined; }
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

/**
 * `audit verify|export <profile folder>`: the chain in the profile's store, read only beside a running core. The path of
 * the state.db an older version had in that folder names the same profile.
 */
export async function audit(args: string[], io: Io): Promise<number> {
  const [sub, path] = args;
  if ((sub !== 'verify' && sub !== 'export') || !path) { io.err('usage: dop admin audit verify|export <data folder>/<profile>'); return 2; }
  const st = await import('@devops-operator/state');
  const dir = basename(path) === 'state.db' ? dirname(resolve(path)) : resolve(path);
  if (!st.profileDataExists(dir)) { io.err(`no profile data in ${dir}`); return 2; }
  const store = st.openProfileState(dirname(dir), basename(dir), { readOnly: true, waitLeaseMs: 0, log: (x) => io.err(x) });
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

/** `dop admin store cluster-status [--json]`: the replicas of the store cluster (DOP_STORE=kurwa); writes nothing. */
export async function storeAdmin(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== 'cluster-status') { io.err("usage: dop admin store cluster-status [--json]   the store cluster's replicas: leader, voters, applied index and lag of each"); return 2; }
  const st = await import('@devops-operator/state');
  let kv: InstanceType<typeof st.ClusterKv> | undefined;
  try {
    const cfg = st.clusterConfig(process.env);
    kv = new st.ClusterKv(cfg, { namespace: '', clientJs: st.clusterClientPath(process.env), fenced: false });
    // the worker looks at every replica at once; wait for that look (a few seconds at most)
    const end = Date.now() + Math.max(3000, cfg.timeoutMs + 1000);
    let v = kv.status();
    while (v.at === null && Date.now() < end) { await new Promise((r) => setTimeout(r, 100)); v = kv.status(); }
    if (rest.includes('--json')) io.out(JSON.stringify(v, null, 2));
    else {
      io.out(`leader ${v.leader ?? 'none'}${v.term !== null ? ` (term ${v.term})` : ''} · voters ${v.voters.join(', ') || '-'}${v.learners.length ? ` · learners ${v.learners.join(', ')}` : ''} · ${v.reachable} of ${v.addrs} replicas answer${v.clusterId ? ` · cluster ${v.clusterId}` : ''}`);
      for (const r of v.replicas) io.out(r.ok ? `  ${r.addr}: replica ${r.id} ${r.state}, applied ${r.applied}, ${r.lag} behind, snapshot at ${r.snapshot}` : `  ${r.addr}: unreachable (${r.error})`);
      const c = v.client;
      if (c) io.out(`client: ${c.tls ? 'mutual TLS' : 'no TLS'} · ${c.token ? 'client token' : 'no token'} · checkpoint key ${c.checkpointKeyId ?? 'none'} · ${c.features.length ? c.features.join(', ') : 'no newer calls'}${c.denied ? ` · token refused ${c.denied}×` : ''}`);
      if (v.replicas.some((r) => !r.ok && /KURWA_DENIED/.test(r.error ?? ''))) io.err('the cluster refused the client token: DOP_STORE_CLUSTER_TOKEN_FILE must hold a token of its clientTokens Secret');
    }
    return v.reachable && v.leader !== null ? 0 : 1;
  } catch (e) { io.err(String((e as Error).message)); return 2; } finally { kv?.close(); }
}

export const HELP = `dop: an AI DevOps operator (docs/cli.md)

usage: dop <command> [args]

the terminal client of a remote dop (also in the small dop binary, docs/tui.md):
  dop login <address> [--device <name>]    sign this terminal in to a remote dop as you
  dop tui [<address>]                      the terminal app of a remote dop
  dop whoami | logout [<context>]          who this terminal is · end its session
  dop contexts | use <context>             the dops this terminal is signed in to (as kubectl's contexts)
  dop profile export|import <profile> …    a profile as YAML, or an encrypted file with its secrets
  dop knowledge export|import <profile> …  the knowledge of a profile or a branch: JSON or Markdown, plan first
  dop cluster add|list|remove              other clusters through the DOP Cluster Agent
  dop discover [--print] [--json]          what this machine is signed in to (names only, no network): gh, gcloud,
                                           aws, kubectl, ssh, docker, Claude Code MCP, permissions, memory;
                                           --print: the read-only mounts of dop local up --discover;
                                           --send [<context>]: the names to the dop you signed in to (dop login)
  dop connect [<context>] [--copy] [--yes]  share your CLI sign-ins (gh, glab, git, ~/.netrc) with a dop that runs
                                           as another user: by reference through your helper, or a stored copy
  dop helper [--socket <p>] [--group <g>] [--install]   your own helper for dop connect (a unix socket dop's
                                           user may use; answers only for what you shared, each request audited)
  dop watch claude|file|run|token|install  your own coding agents, live in a work item's Terminal (metadata only,
                                           redacted; docs/watch.md)
  dop link [<context>] [--offer <id,…>]    your credentials stay on your laptop: offer kube contexts, AWS profiles,
                                           gcloud, gh/glab, ssh Hosts by name; your tasks' commands with them run
                                           there, only the result goes to dop; Ctrl+C ends it (docs/link.md)
  dop version [--json]                     version, commit and build date
  dop update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge]   the single binary to the newest release
                                           (checked as install.sh does); the npm package and the image say how instead

resources and work:
  dop get <dir> [kind] [name] [-o json]    list resources of a folder
  dop task new|list|show|approve|reject|run|resume|tick   work tickets (task help)
  dop source token <name> [--rotate|--revoke]  the webhook token of a pushed Alertmanager source
  dop operators ls|on|off <name>           switch the operators a workspace reads (Settings → Infrastructure → Operators)
  dop kube token-manifest <ns>/<sa> …      RBAC for core to mint short tokens of these ServiceAccounts
  dop connection ls|set|test|rm            credentials of a work profile, encrypted in its store
  dop findings [--scan]                    where tickets wait and what keeps coming back (draft, dismiss, ticket)

dop's own processes (in its containers and pods):
  dop server serve [--listen 127.0.0.1:8770]   the core loop and the dashboard API
  dop server poller --core <url> --token-file <f>    core's pollers in a pod of their own (DOP_POLLERS=external)
  dop server knowledge-worker --core <url> --token-file <f>  scores knowledge items in a process of its own (DOP_KNOWLEDGE_WORKER=external)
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
  dop admin store cluster-status [--json]  the replicas of the store cluster (DOP_STORE=kurwa)
  dop admin migrate-resources [--dry-run] [--back]   stored resources to apiVersion dop.hypersurgery.dev/v1alpha1
  dop admin audit verify|export <data>/<profile>   check or export the audit chain
  dop admin secret set|rm|ls               root secrets in the OS keychain (a person only)
  dop admin validate <dir> [--json]        check every resource in a folder
  dop admin schema [kind]                  JSON Schema of the resource kinds
  dop admin config ls|show|apply|history|revert   edit resources; every save is a version
  dop admin licence show|install|check     the licence file (with DOP_LICENCE_CHECK=1), offline
  dop admin mcp --core <url> --token-file <f>    dop as an MCP server on stdio, for Claude Code and other clients
  dop admin api user add|rm|ls <name>      people who sign in with a one-time code
  dop admin api token add|rm|ls <name>     personal API tokens for the dashboard
  dop admin api token add-poller|rm-poller <name>   tokens of poller pods and the webhook receiver
  dop admin api token add-mcp|rm-mcp <name>    MCP tokens with scopes (docs/mcp.md)

dop on this machine:
  dop local up [--discover] [--solo-owner <name>] [--no-auth] [--dry-run]   dop with Docker Compose: outside a checkout
                                           the released images, pulled (docs/laptop.md); inside one, built from it;
                                           --discover: your config files read-only for the host helper (docs/discover.md);
                                           --engine docker|podman (DOP_CONTAINER_ENGINE), else the one that works;
                                           --creds-file <file>: an encrypted credentials file (dop connect --export)
  dop local up --native [--install] [--workspace-dir <path>[:rw]]… [--whole-home]   core as a process of yours,
                                           your sign-ins from your home; agents' commands still only in containers of
                                           your own engine (docs/laptop.md#native)
  dop local status                         does it run (native: its process; else its containers)
  dop local down [-v]                      stop it; -v also deletes its data
  dop local ps                             its containers
  dop local logs [-f] [<service>]          their logs
  dop local admin <command>…               an admin command in a core container (api user add, doctor, …)
  dop local run <command>…                 any other dop command in a core container (task new, …)
  dop local compose <args>…                compose itself (Docker's or the one for Podman), with dop's files
  dop local dir                            the folder of the release way's compose files
  dop local update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge]   dop on this machine to the newest
                                           release: what changes, a backup, the binary and the images (by digest,
                                           signatures checked), a health check, back by itself if it fails (docs/upgrade.md)

The old flat forms (dop serve, dop doctor, …) and the old name (devops-operator) still work for two releases,
with a one-line note on stderr.`;
