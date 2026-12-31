/**
 * `dop admin config`: the resource editor on the command line (SPEC §5.10.6). Versions go to the store with
 * who and why; W1 changes (Policy, Credential, widening an Agent or a ToolServer, a new Source connection) wait for a
 * second person.
 */
import { readFileSync, statSync } from 'node:fs';
import type { Io } from './commands.js';
import { askCore, type InCore } from './core-door.js';
import { open, parse } from './task.js';

export const CONFIG_HELP = `dop admin config: edit resources; every save is a version in the store

usage:
  config ls                                         every resource of the workspace and where its version comes from
  config show <Kind/name> [--shared]                its YAML, history and what waits
  config apply -f <file|dir> --by <you> [--why t]   check and save each document (W1 changes wait for a second person)
  config apply -f <file|dir> --dry-run              check only: errors, what it breaks, tier, changes, defaults, diff
  config history <Kind/name> [--shared]             also of a deleted resource
  config revert <Kind/name> <version> --by <you> [--shared]   also restores a deleted one
  config delete <Kind/name> --by <you> [--why t] [--shared]   refused while other resources use it
  config import                                     make the store the source of truth (new stores do this on start)
  config approve <id> --by <you> [--roles a,b]      approve a proposal (never your own); reject with operators reject

--shared addresses a shared resource (no metadata.workspace). A new resource from a file belongs to this
workspace unless it says another one or --shared is given; a folder keeps its meaning (no workspace = shared).
Left-out fields get their defaults (docs/settings.md); config show lists them.
common flags: --agents <dir> --data <dir> --ws <name>`;

const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

type Doc = { doc?: Record<string, unknown>; error?: string; shared: boolean; /** The profile a folder's resource names. */ ws?: string };

/** The documents of `config apply -f`: a folder's resources (the same files validate reads), or those of a file. */
async function docsOf(file: string, shared: boolean): Promise<Doc[]> {
  const { parseMany, loadCatalogue } = await import('@devops-operator/resources');
  return statSync(file).isDirectory()
    // a folder keeps its own meaning: no metadata.workspace is shared
    ? loadCatalogue(file).entries.map((e) => ({ ...(e.workspace ? { ws: e.workspace } : {}), ...(e.resource ? { doc: e.resource as unknown as Record<string, unknown> } : { error: `${e.kind}/${e.name}: ${e.errors.join('; ')}` }), shared: true }))
    : parseMany(readFileSync(file, 'utf8')).map((d) => ({ ...d, shared }));
}

export async function config(args: string[], io: Io, o: { core?: InCore } = {}): Promise<number> {
  const [sub, ...rest] = args;
  if (!['ls', 'show', 'apply', 'history', 'revert', 'approve', 'delete', 'import'].includes(sub ?? '')) { io.err(CONFIG_HELP); return sub === undefined || sub === 'help' ? 0 : 2; }
  const fl = parse(rest);
  let docs: Doc[] = [];
  if (sub === 'apply') {
    if (!fl.f.f) { io.err('config apply -f <file.yaml>'); return 2; }
    if (fl.f['dry-run'] === undefined && !fl.f.by) { io.err('--by <you> is needed: every save is recorded with who did it'); return 2; }
    // the files are read here: core may run in another folder, or in a container that does not have them
    try { docs = o.core ? JSON.parse(o.core.input ?? '[]') as Doc[] : await docsOf(fl.f.f, fl.f.shared !== undefined); } catch (e) { io.err((e as Error).message); return 1; }
  }
  if (!o.core) { const code = await askCore(fl.f.data ?? 'data', 'config', args, io, process.env, sub === 'apply' ? JSON.stringify(docs) : undefined); if (code !== undefined) return code; }
  const w = o.core?.w ?? await open({ ...fl, f: { ...fl.f, model: 'none' } }, io);
  if (!w) return 2;
  const s = w.settings;
  const ws = fl.f.shared !== undefined ? undefined : w.ws;
  const target = (t: string | undefined): [string, string] | undefined => {
    const m = /^([A-Za-z]+)\/([a-z0-9-]+)$/.exec(t ?? '');
    return m ? [m[1]!, m[2]!] : undefined;
  };
  try {
    if (sub === 'import') {
      const n = s.importFolder(fl.f.agents ?? 'agents');
      io.out(`imported ${n} resource(s); the store is now the source of truth for workspace ${w.ws}`);
      return 0;
    }
    if (sub === 'ls') {
      const d = s.drift();
      io.out(s.storeMode ? `# the store is the source of truth${d.differs.length || d.newInFolder.length ? `; the folder differs: ${[...d.differs, ...d.newInFolder.map((x) => `${x} (new)`)].join(', ')} (config apply -f <folder> brings them in)` : ''}` : '# the folder is the base layer, config.db versions on top');
      for (const x of s.deleted()) io.out(`deleted ${x.kind}/${x.name}${x.workspace ? '' : ' (shared)'}  v${x.version} by ${x.by}: ${x.why}`);
      for (const r of s.resources()) {
        io.out(`${r.status === 'Invalid' ? 'INVALID' : 'ok     '} ${r.kind}/${r.name}${r.workspace ? '' : ' (shared)'}  ${r.origin}${r.pending ? `  proposal #${r.pending} waits` : ''}${r.secret ? `  secret ${r.secret.item}: ${r.secret.set === null ? 'unknown' : r.secret.set ? 'set' : `missing (${r.secret.command})`}` : ''}`);
      }
      return 0;
    }
    if (sub === 'approve') {
      const by = fl.f.by;
      const id = Number(fl.pos[0]);
      if (!by || !Number.isInteger(id)) { io.err('usage: config approve <id> --by <you>'); return 2; }
      const roles = fl.f.roles ? [by, ...fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean)] : [by];
      const r = s.approve(id, by, roles, fl.f.comment);
      io.out(`proposal #${id} approved: v${r.status === 'running' ? r.version : '?'} is in force`);
      return 0;
    }
    if (sub === 'apply') {
      const dry = fl.f['dry-run'] !== undefined;
      let bad = 0;
      for (const d of docs) {
        if (d.ws && d.ws !== w.ws) continue;
        if (d.error) { io.out(`error: ${d.error}`); bad++; continue; }
        const c = s.check({ doc: d.doc!, shared: d.shared });
        const id = `${c.kind ?? '?'}/${c.name ?? '?'}`;
        if (!c.ok) { io.out(`${id}: refused\n${[...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].map((e) => `  ${e}`).join('\n')}`); bad++; continue; }
        if (c.unchanged) { io.out(`${id}: unchanged`); continue; }
        if (dry) {
          io.out(`${id}: ${c.isNew ? 'new' : 'changed'}, ${c.tier === 'W1' ? `W1 (${c.why.join('; ')})` : 'in force at once'}`);
          for (const x of c.changes) io.out(`  ${x}`);
          for (const x of c.defaults) io.out(`  default ${x.path}: ${JSON.stringify(x.value)} (${x.why})`);
          for (const l of c.diff.filter((x) => x.op !== ' ')) io.out(`  ${l.op} ${l.text}`);
          continue;
        }
        const r = s.save({ doc: d.doc!, shared: d.shared }, fl.f.by!, fl.f.why);
        io.out(r.status === 'proposed'
          ? `${id}: W1 (${r.why.join('; ')}): proposal #${r.id} waits for a second person${r.approvers.length ? ` (${r.approvers.join(', ')})` : ''}`
          : `${id}: v${r.version} in force`);
      }
      return bad ? 1 : 0;
    }
    const t = target(fl.pos[0]);
    if (!t) { io.err(`say which resource: Kind/name, e.g. Agent/terraform-specialist\n\n${CONFIG_HELP}`); return 2; }
    if (sub === 'delete') {
      if (!fl.f.by) { io.err('--by <you> is needed'); return 2; }
      const r = s.remove(t[0], t[1], ws, fl.f.by, fl.f.why);
      io.out(`${t[0]}/${t[1]} deleted (v${r.version}); restore it with: dop admin config revert ${t[0]}/${t[1]} ${r.version - 1}${ws ? '' : ' --shared'} --by <you>`);
      return 0;
    }
    if (sub === 'history') {
      const hist = s.history(t[0], t[1], ws);
      if (!hist.length) io.out(`${t[0]}/${t[1]}: no version saved here`);
      for (const h of hist) io.out(`v${h.version}  ${(h.deleted ? 'deleted' : h.status).padEnd(10)}  ${at(h.at)}  ${h.by}${h.decidedBy ? ` (approved by ${h.decidedBy})` : ''}: ${h.why}`);
      return 0;
    }
    if (sub === 'revert') {
      const version = Number(fl.pos[1]);
      if (!fl.f.by || !Number.isInteger(version)) { io.err('usage: config revert <Kind/name> <version> --by <you>'); return 2; }
      const r = s.revert(t[0], t[1], ws, version, fl.f.by, fl.f.why);
      io.out(r.status === 'proposed' ? `W1: proposal #${r.id} waits for a second person` : `${t[0]}/${t[1]}: v${r.version} in force (back to v${version})`);
      return 0;
    }
    const v = s.resource(t[0], t[1], ws);
    io.out(`# ${t[0]}/${t[1]} from ${v.origin}${v.status === 'Invalid' ? `  INVALID: ${v.errors.join('; ')}` : ''}`);
    if (v.secret) io.out(`# secret ${v.secret.item}: ${v.secret.set === null ? 'unknown' : v.secret.set ? 'set' : 'missing'}; set it with: ${v.secret.command}`);
    if (v.pending) io.out(`# proposal #${v.pending.id} by ${v.pending.by} waits: ${v.pending.why}`);
    if (v.defaults.length) {
      io.out('# filled in by default (not written in the saved version):');
      for (const x of v.defaults) io.out(`#   ${x.path}: ${JSON.stringify(x.value)}  (${x.why})`);
    }
    io.out(v.yaml.trimEnd());
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    if (!o.core) { w.store.close(); w.config.close(); }
  }
}
