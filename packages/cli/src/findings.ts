/** `devops-operator findings`: the flow scan's findings (SPEC §5.11.1). */
import type { Io } from './commands.js';
import { open, parse } from './task.js';

export const FINDINGS_HELP = `devops-operator findings [--scan] [--status open|dismissed|ticketed] [--json]
  the flow scan's findings: where tickets wait, who they wait on, what keeps coming back
  --scan                      scan now (serve scans daily by itself)
devops-operator findings draft <id>           the ticket a "Create ticket" would file
devops-operator findings dismiss <id> --as <name>
                                              quiet for 30 days, unless its figure gets twice as bad
devops-operator findings ticket <id> <KEY> --as <name>
                                              record the ticket you filed for it
`;

export async function findings(args: string[], io: Io): Promise<number> {
  const fl = parse(args);
  if (fl.f.help !== undefined || fl.pos[0] === 'help') { io.out(FINDINGS_HELP); return 0; }
  const w = await open({ ...fl, f: { ...fl.f, model: 'none' } }, io);
  if (!w) return 2;
  const core = await import('@devops-operator/core');
  const [verb, idArg, key] = fl.pos;
  try {
    if (!verb) {
      if (fl.f.scan !== undefined) {
        const r = core.flowScan(w.store, { workspace: w.ws });
        w.store.audit({ actor: fl.f.as || 'cli', kind: 'flow.scan', data: { findings: r.findings.length, new: r.findings.filter((x) => x.change === 'new').length } });
        const g = r.figures;
        io.out(`scanned ${r.days} days: ${g.approvals} approval(s)${g.medianWaitHours === null ? '' : `, median wait ${g.medianWaitHours} h`}, ${g.blocked} block(s), ${g.reopened} reopened`);
      }
      const status = (fl.f.status || 'open') as 'open' | 'dismissed' | 'ticketed';
      const list = w.store.listFindings({ workspace: w.ws, status });
      if (fl.f.json !== undefined) { io.out(JSON.stringify(list, null, 2)); return 0; }
      if (!list.length) { io.out(`no ${status} findings`); return 0; }
      for (const f of list) {
        io.out(`#${f.id}  ${f.title}${f.hours !== null ? `  (~${f.hours} h a month)` : ''}  seen ${f.seen}×${f.ticket ? `  ${f.ticket}` : ''}`);
        io.out(`      ${f.proposal}`);
      }
      return 0;
    }
    const id = Number(idArg);
    const f = Number.isInteger(id) ? w.store.getFinding(id) : undefined;
    if (!f || f.workspace !== w.ws) { io.err(`no finding ${idArg ?? ''} in ${w.ws}`); return 2; }
    if (verb === 'draft') {
      const d = core.findingTicketDraft(f);
      io.out(d.summary);
      io.out('');
      io.out(d.description);
      return 0;
    }
    if (verb !== 'dismiss' && verb !== 'ticket') { io.err(FINDINGS_HELP); return 2; }
    if (!fl.f.as) { io.err(`${verb} needs --as <your name>: it is audited`); return 2; }
    if (f.status !== 'open') { io.err(`finding #${f.id} is ${f.status}`); return 1; }
    if (verb === 'dismiss') {
      w.store.audit({ actor: fl.f.as, kind: 'finding.dismissed', data: { id: f.id, key: f.key, figure: f.figure } });
      w.store.dismissFinding(f.id, fl.f.as);
      io.out(`#${f.id} dismissed: quiet for 30 days unless it gets twice as bad`);
      return 0;
    }
    if (!key || !/^[A-Za-z][A-Za-z0-9_]*-\d+$|^https:\/\//.test(key)) { io.err('ticket <id> <KEY>: a key like PLAT-12 or an https link'); return 2; }
    w.store.audit({ actor: fl.f.as, kind: 'finding.ticket', data: { id: f.id, key: f.key, ticket: key } });
    w.store.ticketFinding(f.id, key);
    io.out(`#${f.id} → ${key}`);
    return 0;
  } finally {
    w.store.close();
    w.config.close();
  }
}
