/**
 * `devops-operator config`: the resource editor on the command line (SPEC §5.10.6). Versions go to config.db with
 * who and why; W1 changes (Policy, Credential, widening an Agent or a ToolServer, a new Source connection) wait for a
 * second person.
 */
import { readFileSync } from 'node:fs';
import type { Io } from './commands.js';
import { open, parse } from './task.js';

export const CONFIG_HELP = `devops-operator config: edit resources; every save is a version in config.db

usage:
  config ls                                         every resource of the workspace and where its version comes from
  config show <Kind/name> [--shared]                its YAML, history and what waits
  config apply -f <file.yaml> --by <you> [--why t]  check and save each document (W1 changes wait for a second person)
  config apply -f <file.yaml> --dry-run             check only: errors, what it breaks, tier, changes, diff
  config history <Kind/name> [--shared]
  config revert <Kind/name> <version> --by <you> [--shared]
  config approve <id> --by <you> [--roles a,b]      approve a proposal (never your own); reject with operators reject

--shared addresses a shared resource (no metadata.workspace).
common flags: --agents <dir> --data <dir> --ws <name>`;

const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

export async function config(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (!['ls', 'show', 'apply', 'history', 'revert', 'approve'].includes(sub ?? '')) { io.err(CONFIG_HELP); return sub === undefined || sub === 'help' ? 0 : 2; }
  const fl = parse(rest);
  const w = await open({ ...fl, f: { ...fl.f, model: 'none' } }, io);
  if (!w) return 2;
  const s = w.settings;
  const ws = fl.f.shared !== undefined ? undefined : w.ws;
  const target = (t: string | undefined): [string, string] | undefined => {
    const m = /^([A-Za-z]+)\/([a-z0-9-]+)$/.exec(t ?? '');
    return m ? [m[1]!, m[2]!] : undefined;
  };
  try {
    if (sub === 'ls') {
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
      const file = fl.f.f;
      if (!file) { io.err('config apply -f <file.yaml>'); return 2; }
      const { parseMany } = await import('@devops-operator/resources');
      const docs = parseMany(readFileSync(file, 'utf8'));
      const dry = fl.f['dry-run'] !== undefined;
      if (!dry && !fl.f.by) { io.err('--by <you> is needed: every save is recorded with who did it'); return 2; }
      let bad = 0;
      for (const d of docs) {
        if (d.error) { io.out(`error: ${d.error}`); bad++; continue; }
        const c = s.check({ doc: d.doc! });
        const id = `${c.kind ?? '?'}/${c.name ?? '?'}`;
        if (!c.ok) { io.out(`${id}: refused\n${[...c.errors, ...c.breaks.map((b) => `breaks ${b}`)].map((e) => `  ${e}`).join('\n')}`); bad++; continue; }
        if (c.unchanged) { io.out(`${id}: unchanged`); continue; }
        if (dry) {
          io.out(`${id}: ${c.isNew ? 'new' : 'changed'}, ${c.tier === 'W1' ? `W1 (${c.why.join('; ')})` : 'in force at once'}`);
          for (const x of c.changes) io.out(`  ${x}`);
          for (const l of c.diff.filter((x) => x.op !== ' ')) io.out(`  ${l.op} ${l.text}`);
          continue;
        }
        const r = s.save({ doc: d.doc! }, fl.f.by!, fl.f.why);
        io.out(r.status === 'proposed'
          ? `${id}: W1 (${r.why.join('; ')}): proposal #${r.id} waits for a second person${r.approvers.length ? ` (${r.approvers.join(', ')})` : ''}`
          : `${id}: v${r.version} in force`);
      }
      return bad ? 1 : 0;
    }
    const t = target(fl.pos[0]);
    if (!t) { io.err(`say which resource: Kind/name, e.g. Agent/terraform-specialist\n\n${CONFIG_HELP}`); return 2; }
    if (sub === 'revert') {
      const version = Number(fl.pos[1]);
      if (!fl.f.by || !Number.isInteger(version)) { io.err('usage: config revert <Kind/name> <version> --by <you>'); return 2; }
      const r = s.revert(t[0], t[1], ws, version, fl.f.by, fl.f.why);
      io.out(r.status === 'proposed' ? `W1: proposal #${r.id} waits for a second person` : `${t[0]}/${t[1]}: v${r.version} in force (back to v${version})`);
      return 0;
    }
    const v = s.resource(t[0], t[1], ws);
    if (sub === 'history') {
      if (!v.history.length) io.out(`${t[0]}/${t[1]}: as in ${v.origin}; no version saved here`);
      for (const h of v.history) io.out(`v${h.version}  ${h.status.padEnd(10)}  ${at(h.at)}  ${h.by}${h.decidedBy ? ` (approved by ${h.decidedBy})` : ''}: ${h.why}`);
      return 0;
    }
    io.out(`# ${t[0]}/${t[1]} from ${v.origin}${v.status === 'Invalid' ? `  INVALID: ${v.errors.join('; ')}` : ''}`);
    if (v.secret) io.out(`# secret ${v.secret.item}: ${v.secret.set === null ? 'unknown' : v.secret.set ? 'set' : 'missing'}; set it with: ${v.secret.command}`);
    if (v.pending) io.out(`# proposal #${v.pending.id} by ${v.pending.by} waits: ${v.pending.why}`);
    io.out(v.yaml.trimEnd());
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    w.store.close();
    w.config.close();
  }
}
