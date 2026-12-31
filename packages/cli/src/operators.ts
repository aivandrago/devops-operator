/**
 * `dop operators`: Settings → Operators on the command line (SPEC §5.11.2).
 * Each switch is a new version in the store with who, when and why; turning on a connection that was never on is W1.
 */
import type { Io } from './commands.js';
import { askCore, type InCore } from './core-door.js';
import { open, parse } from './task.js';

export const OPERATORS_HELP = `dop operators: switch the operators a workspace reads (Sources and Intakes)

usage:
  operators ls
  operators off <name> --by <you> [--why <text>]
  operators on <name> --by <you> [--why <text>]        a connection never on before waits for a second person
  operators approve <id> --by <you> [--roles a,b]      approve a proposal (never your own)
  operators reject <id> --by <you> --comment <text>
  operators install <alert|skt|subnet>                 the commands that install one of our operators in a cluster
  operators access [--namespace <ns>] [--service-account <name>]
                                                       the read-only rights core needs to read them (pipe to kubectl apply -f -)
  operators access cluster                             the same for reading the cluster itself: pods, logs, events (no Secrets)
  operators access changes --namespaces a,b            a Role per namespace for approved restarts, scales and roll backs
  operators access settings                            get and patch on the settings of SKT, Alert and Subnet Operator (approved changes only)

<name> is the Source or Intake name, or Source/<name> and Intake/<name> when both exist.
common flags: --agents <dir> --data <dir> --ws <name>`;

const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

export async function operators(args: string[], io: Io, o: { core?: InCore } = {}): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'install' || sub === 'access') {
    const { OPERATORS, readerManifest, clusterReaderManifest, clusterChangesManifest, settingsChangesManifest } = await import('@devops-operator/core');
    const f = parse(rest);
    if (sub === 'access' && f.pos[0] === 'changes') {
      const ns = (f.f.namespaces ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      if (!ns.length || ns.some((x) => !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(x))) { io.err('--namespaces a,b: the namespaces of spec.changes of the kubernetes ToolServer (never cluster-wide)'); return 2; }
      io.out(clusterChangesManifest(ns, f.f['service-account'], f.f.namespace));
      return 0;
    }
    if (sub === 'access' && f.pos[0] === 'settings') { io.out(settingsChangesManifest(f.f['service-account'], f.f.namespace)); return 0; }
    if (sub === 'access') { io.out((f.pos[0] === 'cluster' ? clusterReaderManifest : readerManifest)(f.f['service-account'], f.f.namespace)); return 0; }
    const o = OPERATORS.find((x) => x.type === f.pos[0]);
    if (!o) { io.err(`which one? ${OPERATORS.map((x) => `${x.type} (${x.title})`).join(', ')}`); return 2; }
    io.out([`# ${o.title}: ${o.what}`, `# Needs: ${o.needs}`, ...(o.note ? [`# ${o.note}`] : []), '# Run these with a kubeconfig that may change the cluster:', ...o.install,
      '# Then let core read it, and connect it in Settings → Infrastructure → Operators:', 'dop operators access | kubectl apply -f -'].join('\n'));
    return 0;
  }
  if (!['ls', 'on', 'off', 'approve', 'reject'].includes(sub ?? '')) { io.err(OPERATORS_HELP); return sub === undefined || sub === 'help' ? 0 : 2; }
  const fl = parse(rest);
  if (!o.core) { const code = await askCore(fl.f.data ?? 'data', 'operators', args, io); if (code !== undefined) return code; }
  const w = o.core?.w ?? await open({ ...fl, f: { ...fl.f, model: 'none' } }, io);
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
    const hit = hits[0]!;
    const r = w.settings.set(hit.kind, hit.name, sub === 'on', by, fl.f.why);
    if (r.status === 'proposed') {
      io.out(`${hit.kind}/${hit.name} was never on with this connection: proposal #${r.id} waits for a second person${r.approvers.length ? ` (${r.approvers.join(', ')})` : ''}\n  dop operators approve ${r.id} --by <them>`);
    } else {
      io.out(`${hit.kind}/${hit.name} is ${sub} (v${r.version})${r.resumed.length ? `; continuing ${r.resumed.join(', ')}` : ''}${sub === 'off' ? `\n  ${hit.impact}` : ''}`);
    }
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    if (!o.core) { w.store.close(); w.config.close(); }
  }
}
