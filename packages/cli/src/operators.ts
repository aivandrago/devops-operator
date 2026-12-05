/**
 * `devops-operator operators`: Settings → Operators on the command line (SPEC §5.11.2).
 * Each switch is a new version in config.db with who, when and why; turning on a connection that was never on is W1.
 */
import type { Io } from './commands.js';
import { open, parse } from './task.js';

export const OPERATORS_HELP = `devops-operator operators: switch the operators a workspace reads (Sources and Intakes)

usage:
  operators ls
  operators off <name> --by <you> [--why <text>]
  operators on <name> --by <you> [--why <text>]        a connection never on before waits for a second person
  operators approve <id> --by <you> [--roles a,b]      approve a proposal (never your own)
  operators reject <id> --by <you> --comment <text>

<name> is the Source or Intake name, or Source/<name> and Intake/<name> when both exist.
common flags: --agents <dir> --data <dir> --ws <name>`;

const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

export async function operators(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (!['ls', 'on', 'off', 'approve', 'reject'].includes(sub ?? '')) { io.err(OPERATORS_HELP); return sub === undefined || sub === 'help' ? 0 : 2; }
  const fl = parse(rest);
  const w = await open({ ...fl, f: { ...fl.f, model: 'none' } }, io);
  if (!w) return 2;
  try {
    const list = w.settings.list();
    if (sub === 'ls') {
      if (!list.length) { io.out(`workspace ${w.ws} has no Sources or Intakes`); return 0; }
      for (const o of list) {
        io.out(`${o.enabled ? 'on ' : 'off'}  ${o.kind}/${o.name}  (${o.type}${o.shared ? ', shared' : ''})${o.changed ? `  v${o.changed.version} by ${o.changed.by} ${at(o.changed.at)}: ${o.changed.why}` : ''}`);
        if (o.pending) io.out(`     proposal #${o.pending.id} to turn it on, by ${o.pending.by}: waits for a second person (operators approve ${o.pending.id})`);
        if (o.waiting.length) io.out(`     waiting for it: ${o.waiting.join(', ')}`);
      }
      return 0;
    }
    const by = fl.f.by;
    if (!by) { io.err('--by <you> is needed: the switch is recorded with who did it'); return 2; }
    const target = fl.pos[0];
    if (!target) { io.err(OPERATORS_HELP); return 2; }
    if (sub === 'approve' || sub === 'reject') {
      const id = Number(target);
      if (!Number.isInteger(id)) { io.err(`not a proposal id: ${target}`); return 2; }
      if (sub === 'reject') {
        if (!fl.f.comment) { io.err('a rejection needs --comment'); return 2; }
        w.settings.reject(id, by, fl.f.comment);
        io.out(`proposal #${id} rejected`);
        return 0;
      }
      const roles = fl.f.roles ? [by, ...fl.f.roles.split(',').map((r) => r.trim()).filter(Boolean)] : [by];
      const r = w.settings.approve(id, by, roles, fl.f.comment);
      io.out(`proposal #${id} approved: v${r.status === 'running' ? r.version : '?'} is in force${r.status === 'running' && r.resumed.length ? `; continuing ${r.resumed.join(', ')}` : ''}`);
      return 0;
    }
    const [k, n] = target.includes('/') ? target.split('/', 2) as [string, string] : [undefined, target];
    const hits = list.filter((o) => o.name === n && (!k || o.kind === k));
    if (!hits.length) { io.err(`no Source or Intake "${target}" in workspace ${w.ws}`); return 1; }
    if (hits.length > 1) { io.err(`"${n}" is both ${hits.map((h) => `${h.kind}/${h.name}`).join(' and ')}: say which`); return 2; }
    const o = hits[0]!;
    const r = w.settings.set(o.kind, o.name, sub === 'on', by, fl.f.why);
    if (r.status === 'proposed') {
      io.out(`${o.kind}/${o.name} was never on with this connection: proposal #${r.id} waits for a second person${r.approvers.length ? ` (${r.approvers.join(', ')})` : ''}\n  devops-operator operators approve ${r.id} --by <them>`);
    } else {
      io.out(`${o.kind}/${o.name} is ${sub} (v${r.version})${r.resumed.length ? `; continuing ${r.resumed.join(', ')}` : ''}${sub === 'off' ? `\n  ${o.impact}` : ''}`);
    }
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    w.store.close();
    w.config.close();
  }
}
