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
  if ((sub !== 'verify' && sub !== 'export') || !file) { io.err('usage: devops-operator audit verify|export <state.db>'); return 2; }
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

export const HELP = `devops-operator: an AI DevOps operator (v0.1 in progress)

usage:
  devops-operator validate <dir> [--json]          check every resource in a folder
  devops-operator get <dir> [kind] [name] [-o json]
  devops-operator schema [kind]                    JSON Schema of the resource kinds
  devops-operator audit verify|export <state.db>   check or export the audit chain
  devops-operator task new|list|show|approve|reject|run|resume|tick   work tickets (task help)
  devops-operator secret set|rm|ls                 root secrets in the OS keychain (a person only)
  devops-operator docker-proxy --listen <socket> …  the restricted Docker API proxy for workers
  devops-operator egress-relay --listen <h:p> --to <h:p>  the workers' way to the egress proxy when core runs outside Docker
  devops-operator findings [--scan]                where tickets wait and what keeps coming back (draft, dismiss, ticket)
  devops-operator doctor [--online]                is this install ready: resources, state, sign-in, Claude, secrets, Docker
  devops-operator serve [--listen 127.0.0.1:8770]   the core loop and the dashboard API
  devops-operator api token add|rm|ls <name>        personal API tokens for the dashboard
  devops-operator operators ls|on|off <name>        switch the operators a workspace reads (Settings → Operators)
  devops-operator config ls|show|apply|history|revert edit resources; every save is a version in config.db`;
