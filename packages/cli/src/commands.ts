/**
 * Command implementations, kept apart from main.ts so tests call them directly with captured output.
 */
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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
 * `audit verify|export <state.db>`. node:sqlite is loaded lazily, so the other commands work on any Node. In the record
 * mode (DOP_STORE=kurwa, kurwa-embedded) the path names the profile directory's state.db as before; its record is read.
 */
export async function audit(args: string[], io: Io): Promise<number> {
  const [sub, file] = args;
  if ((sub !== 'verify' && sub !== 'export') || !file) { io.err('usage: dop admin audit verify|export <state.db>'); return 2; }
  const st = await import('@devops-operator/state');
  // the record mode: the profile's record (beside where its state.db was), read only beside a running core
  const rec = st.recordMode(process.env);
  if (!rec && !existsSync(file)) { io.err(`no such file: ${file}`); return 2; }
  const store = rec
    ? st.openProfileState(dirname(dirname(resolve(file))), basename(dirname(resolve(file))), { readOnly: true, waitLeaseMs: 0, log: (x) => io.err(x) })
    : new st.SqliteStateStore(file);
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
 * (DOP_STORE=kurwa-dual, DOP_STORE_DUAL) from SQLite into the embedded store beside the file, verify counts, hashes and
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
  if (process.env.DOP_STORE !== 'kurwa-dual') { io.err('the double write is off: set DOP_STORE=kurwa-dual (and DOP_STORE_DUAL) as serve has it'); return 2; }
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

/** The report of one part as `migrate-store` prints it. */
function printReports(io: Io, reps: { part: string; result: string; ok: boolean; ms: number; counts: Record<string, { sqlite: number; store: number }>; hashes: Record<string, { sqlite: string; store: string }>; searches?: { compared: number; same: number; differ: string[] }; problems: string[] }[]): void {
  for (const r of reps) {
    io.out(`${r.part}: ${r.result}${r.ok ? '' : ' (NOT OK)'} in ${r.ms} ms`);
    for (const [k, c] of Object.entries(r.counts)) io.out(`  ${k}: SQLite ${c.sqlite}, store ${c.store}${r.hashes[k] ? (r.hashes[k]!.sqlite === r.hashes[k]!.store ? ', same contents' : ', contents DIFFER') : ''}`);
    if (r.searches) io.out(`  sample searches: ${r.searches.same} of ${r.searches.compared} the same${r.searches.differ.length ? ` (differ: ${r.searches.differ.join(', ')})` : ''}`);
    for (const x of r.problems) io.out(`  problem: ${x}`);
  }
}

const STORE_USAGE = `usage:
  dop admin store cluster-seed <state.db> [--dry-run | --verify] [--part p] [--json]
      copy the parts of DOP_STORE_DUAL from the file into the store cluster (DOP_STORE=kurwa-cluster-dual,
      DOP_STORE_CLUSTER as serve has them), verify counts and contents; --verify: only compare (no write, core may run)
  dop admin store cluster-seed --from <embedded store dir> --init <kurwa-server> --dir <new replica dir>
      make the first replica of a new cluster from a COPY of an embedded store (kurwa-server cluster init --from)
  dop admin store cluster-seed --from <embedded store dir> [<state.db>] [--json]
      compare a copy of an embedded store with the cluster made from it (DOP_STORE_CLUSTER_NS=none), and the file
  dop admin store export-sqlite <state.db> --out <file> [--part rows|config] [--files <dir>]
      make a SQLite file from the rows the store keeps (parts rows, config) alone, then compare it row by row with
      the store; read only, no writer lease (core may run). The way back from the record mode, or a copy to read offline
  dop admin store verify-rows <state.db> [--json]
      apply the outbox of the parts rows and config (when no core holds the writer lease) and compare every row
  dop admin store cluster-status [--json]
      the cluster's replicas: leader, voters, applied index and lag of each`;

/**
 * `dop admin store …`: the store cluster (DOP_STORE=kurwa-cluster-dual). cluster-seed puts the parts into a cluster and
 * proves they are the same as the file's (or as the embedded store a cluster was made from); cluster-status shows the
 * replicas. Only the writer lease's holder writes: run the copy with core stopped (or before core is switched to the
 * cluster); --verify and cluster-status write nothing and may run beside core.
 */
export async function storeAdmin(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  const json = rest.includes('--json');
  const opt = (n: string) => (rest.includes(n) ? rest[rest.indexOf(n) + 1] : undefined);
  const valued = new Set(['--part', '--from', '--init', '--dir']);
  const file = rest.find((a, i) => !a.startsWith('--') && !valued.has(rest[i - 1] ?? ''));
  const st = await import('@devops-operator/state');
  if (sub === 'cluster-status') {
    let kv: InstanceType<typeof st.ClusterKv> | undefined;
    try {
      const cfg = st.clusterConfig(process.env);
      kv = new st.ClusterKv(cfg, { namespace: '', clientJs: st.clusterClientPath(process.env), fenced: false });
      // the worker looks at every replica at once; wait for that look (a few seconds at most)
      const end = Date.now() + Math.max(3000, cfg.timeoutMs + 1000);
      let v = kv.status();
      while (v.at === null && Date.now() < end) { await new Promise((r) => setTimeout(r, 100)); v = kv.status(); }
      if (json) io.out(JSON.stringify(v, null, 2));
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
  if (sub === 'export-sqlite') return exportSqlite(rest, io);
  if (sub === 'verify-rows') {
    if (!file || !existsSync(file)) { io.err(STORE_USAGE); return 2; }
    const parts = st.rowParts(process.env);
    if (!parts.size) { io.err('verify-rows needs the parts: DOP_STORE=kurwa-dual or kurwa-cluster-dual with rows and/or config in DOP_STORE_DUAL, as serve has them'); return 2; }
    const store = new st.SqliteStateStore(file, { log: (x) => io.err(x) });
    const cfg = parts.has('config') && existsSync(join(dirname(file), 'config.db')) ? new st.ConfigStore(join(dirname(file), 'config.db')) : undefined;
    try {
      const ms = store.storeMirror()?.rowsMirrors() ?? [];
      if (!ms.length) { io.err(`the store is not open: ${(store.storeHealth() as { error?: string } | undefined)?.error ?? 'unknown'}`); return 1; }
      const out = ms.map((m) => ({ part: m.part, ...m.verifyAll(), backlog: m.backlog() }));
      if (json) io.out(JSON.stringify(out, null, 2));
      else for (const v of out) {
        io.out(`${v.part}: ${v.ok ? 'every row the same' : 'DIFFERS'} · ${v.tables} tables, ${v.rows} rows in ${v.ms} ms · outbox ${v.backlog}`);
        for (const p of v.problems) io.out(`  problem: ${p}`);
      }
      return out.every((v) => v.ok && !v.backlog) ? 0 : 1;
    } finally { cfg?.close(); store.close(); }
  }
  if (sub !== 'cluster-seed') { io.err(STORE_USAGE); return 2; }
  const from = opt('--from');
  if (from) {
    if (!existsSync(from)) { io.err(`no such directory: ${from}`); return 2; }
    const init = opt('--init');
    if (init) {
      // a new cluster's first replica from a copy of an embedded store: the server makes it, dop only runs it
      const out = opt('--dir');
      if (!out) { io.err('--init needs --dir <new replica directory> (empty)'); return 2; }
      const { spawnSync } = await import('node:child_process');
      const r = spawnSync(init, ['cluster', 'init', '--from', from, '--dir', out], { encoding: 'utf8' });
      if (r.stdout) io.out(r.stdout.trimEnd());
      if (r.stderr) io.err(r.stderr.trimEnd());
      if (r.error) { io.err(`${init}: ${r.error.message}`); return 2; }
      if (r.status === 0) io.out('next: start this replica (ordinal 0) with the others, then run this command again with --from (without --init) to compare');
      return r.status ?? 1;
    }
    // the cluster made from that copy holds the same: names as they are (one profile, DOP_STORE_CLUSTER_NS=none)
    if ((process.env.DOP_STORE_CLUSTER_NS ?? 'profile') !== 'none') { io.err('--from compares a cluster made from one embedded store, whose names have no profile prefix: set DOP_STORE_CLUSTER_NS=none (as core will have it)'); return 2; }
    let local: ReturnType<ReturnType<typeof st.loadKurwa>['Store']['open']> | undefined;
    let kv: InstanceType<typeof st.ClusterKv> | undefined;
    try {
      local = st.loadKurwa(process.env).Store.open(from, { durability: 'never' });
      kv = new st.ClusterKv(st.clusterConfig(process.env), { namespace: '', clientJs: st.clusterClientPath(process.env), fenced: false });
      const parts = [...(st.dualParts({ ...process.env, DOP_STORE: 'kurwa-dual' }) ?? new Set())];
      const pick = (k: 'colls' | 'chains' | 'sets') => parts.flatMap((p) => st.PART_COLLS[p]?.[k] ?? []);
      const cache = [...parts.map((p) => `meta:migrated:${p}`), 'mirror:outbox:records', 'mirror:outbox:pollers', 'mirror:outbox:fleet', 'mirror:outbox:sessions', 'mirror:outbox:dedup'];
      let counters: string[] = ['mirror:outbox:counters'];
      if (file && parts.includes('spend')) {
        // the counters' names from the file, read only (core may hold it)
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(file, { readOnly: true });
        try { counters = [...st.counterTargets(db).keys(), ...counters].sort(); } finally { db.close(); }
      }
      const spec = { colls: pick('colls'), chains: pick('chains'), sets: pick('sets'), counters, cache };
      const a = st.storeDigest(local, spec), b = st.storeDigest(kv, spec);
      const keys = Object.keys(a);
      const differ = keys.filter((k) => a[k] !== b[k]);
      if (json) io.out(JSON.stringify({ same: !differ.length, compared: keys.length, differ: differ.map((k) => ({ what: k, embedded: a[k], cluster: b[k] })) }, null, 2));
      else {
        for (const k of keys) io.out(`${a[k] === b[k] ? 'same  ' : 'DIFFER'} ${k}: embedded ${a[k]}${a[k] === b[k] ? '' : `, cluster ${b[k]}`}`);
        io.out(differ.length ? `${differ.length} of ${keys.length} differ` : `all ${keys.length} the same`);
      }
      return differ.length ? 1 : 0;
    } catch (e) { io.err(String((e as Error).message).split('\n')[0]!); return 1; } finally { try { local?.close(); } catch { /* closed */ } kv?.close(); }
  }
  if (!file) { io.err(STORE_USAGE); return 2; }
  if (!existsSync(file)) { io.err(`no such file: ${file}`); return 2; }
  if (process.env.DOP_STORE !== 'kurwa-cluster-dual') { io.err('set DOP_STORE=kurwa-cluster-dual and DOP_STORE_CLUSTER (as serve will have them)'); return 2; }
  // the parts named exactly as core has them: opening the file with fewer would take the others' triggers away
  if (!process.env.DOP_STORE_DUAL) { io.err('set DOP_STORE_DUAL to the parts core writes double (the same list as its own): this command must not change which parts the file follows'); return 2; }
  const part = opt('--part');
  if (part && !st.STORE_PARTS.includes(part as never)) { io.err(`--part: one of ${st.STORE_PARTS.join(', ')}`); return 2; }
  const store = new st.SqliteStateStore(file, { dualStart: false, log: (x) => io.err(x) });
  try {
    const h = store.storeHealth();
    const m = store.storeMirror();
    if (!m || (h && !h.open && !('cluster' in h))) { io.err(h?.error ?? 'the store cluster cannot be opened'); return 1; }
    const parts = part ? [part as never] : [...m.parts];
    let reps;
    if (rest.includes('--verify')) reps = parts.map((p) => m.check(p));
    else if (rest.includes('--dry-run')) reps = parts.map((p) => m.migrate(p, { dryRun: true }));
    else {
      const no = m.writer();
      if (no) { io.err(`${no}: stop core (or the other command) first, or run --verify beside it`); return 1; }
      reps = store.migrateStore({ parts });
    }
    if (json) io.out(JSON.stringify(reps, null, 2));
    else printReports(io, reps);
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
  dop version [--json]                     version, commit and build date
  dop update [--check] [--yes] [--version <x.y.z>] [--channel stable|edge]   the single binary to the newest release
                                           (checked as install.sh does); the npm package and the image say how instead

resources and work:
  dop get <dir> [kind] [name] [-o json]    list resources of a folder
  dop task new|list|show|approve|reject|run|resume|tick   work tickets (task help)
  dop source token <name> [--rotate|--revoke]  the webhook token of a pushed Alertmanager source
  dop operators ls|on|off <name>           switch the operators a workspace reads (Settings → Infrastructure → Operators)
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
  dop admin store cluster-seed|cluster-status …   the store cluster (DOP_STORE=kurwa-cluster-dual): seed and verify it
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

/**
 * `store export-sqlite <state.db> --out <file> [--part rows|config]`: the file made from the store's rows alone, then
 * compared row by row. Opens the store read only (no writer lease, no copy), so it runs beside core.
 */
async function exportSqlite(rest: string[], io: Io): Promise<number> {
  const opt = (n: string) => (rest.includes(n) ? rest[rest.indexOf(n) + 1] : undefined);
  const file = rest.find((a, i) => !a.startsWith('--') && !['--out', '--part', '--files'].includes(rest[i - 1] ?? ''));
  const out = opt('--out');
  const part = (opt('--part') ?? 'rows') as 'rows' | 'config';
  if (!file || !out || !['rows', 'config'].includes(part)) { io.err('usage: dop admin store export-sqlite <state.db> --out <file> [--part rows|config] [--files <dir>]'); return 2; }
  const st = await import('@devops-operator/state');
  const mode = process.env.DOP_STORE ?? '';
  let kv: Parameters<typeof st.exportRows>[0] & { close(): void };
  if (mode === 'kurwa-cluster-dual' || mode === 'kurwa') {
    const cfg = st.clusterConfig(process.env);
    kv = new st.ClusterKv(cfg, { namespace: st.namespaceOf(file, cfg), clientJs: st.clusterClientPath(process.env), fenced: false });
  } else if (mode === 'kurwa-dual' || mode === 'kurwa-embedded') {
    const Store = st.loadKurwa(process.env).Store as unknown as { open(d: string, o?: unknown): typeof kv; openReadOnly?: (d: string) => typeof kv };
    const d = join(dirname(file), 'kurwa');
    kv = Store.openReadOnly ? Store.openReadOnly(d) : Store.open(d);
  } else { io.err('set DOP_STORE (and DOP_STORE_CLUSTER, DOP_KURWA_ADDON) as serve has them: the rows are read from that store'); return 2; }
  try {
    const prefix = st.ROW_PREFIX[part];
    const r = await st.exportRows(kv, prefix, out);
    // compared with the records again: the file holds what the store holds
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(out, { readOnly: true });
    let bad = 0;
    try {
      for (const t of st.rowTables(db)) {
        const mine = st.tableRecords(db, t);
        const coll = `${prefix}.t.${t.name}`;
        const ids = kv.ids(coll);
        if (ids.length !== mine.size) { bad++; io.err(`${t.name}: ${mine.size} rows in the file, ${ids.length} in the store`); continue; }
        for (let i = 0; i < ids.length; i += 2000) {
          const part2 = ids.slice(i, i + 2000);
          const bodies = kv.getBodies(coll, part2);
          if (part2.some((id, j) => mine.get(id) !== bodies[j])) { bad++; io.err(`${t.name}: rows differ`); break; }
        }
      }
    } finally { db.close(); }
    const rows = Object.values(r.counts).reduce((a, b) => a + b, 0);
    io.out(`${out}: ${Object.keys(r.counts).length} tables, ${rows} rows, schema ${r.userVersion}, in ${r.ms} ms; ${bad ? `${bad} tables DIFFER from the store` : 'every row the same as in the store'}`);
    // the profile's files kept in the record (tokens, device sign-ins…), back as files for SQLite as the record
    const filesDir = opt('--files');
    if (filesDir) {
      const names = st.exportFiles(kv, filesDir);
      io.out(`${filesDir}: ${names.length ? names.join(', ') : 'no files in the record'}`);
    }
    return bad ? 1 : 0;
  } catch (e) { io.err(String((e as Error).message)); return 1; } finally { kv.close(); }
}
