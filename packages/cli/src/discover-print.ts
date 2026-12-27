/**
 * `dop discover --print`: the read-only mounts `dop local up --discover` would make (docs/discover.md). Apart from the
 * rest of discover so the small `dop` client binary carries it: Node's own modules and core's discover-paths only.
 */
import { homedir } from 'node:os';
import { mountPlan, type HostLayout } from '@devops-operator/core/discover-paths';
import { takeSend } from './discover-send.js';

export interface PrintIo { out(s: string): void; err(s: string): void }

export function printMounts(layout: HostLayout, o: { only?: string[]; extra: string[]; json: boolean }, io: PrintIo): number {
  const m = mountPlan(layout, { ...(o.only ? { only: o.only } : {}), extra: o.extra });
  if (o.json) { io.out(JSON.stringify(m, null, 2)); return 0; }
  if (!m.length) { io.out('nothing to mount: none of the known config files is here'); return 0; }
  io.out(`dop local up --discover would mount ${m.length} path${m.length === 1 ? '' : 's'}, read-only, into the host helper only:`);
  for (const x of m) io.out(`  ${x.host}${x.dir ? '/' : ''}  (${x.why})`);
  io.out('Nothing else of your home folder: no ~/.ssh key, no Claude transcript, no browser profile.');
  return 0;
}

/**
 * The client's `dop discover`: --print here (with --json, --paths, --add-path, --home); the scan through `scan` (in
 * dop's image); --send [<context|address>] through `send`: the scan's names to a dop signed in to (discover-send.ts).
 */
export function clientDiscover(args: string[], io: PrintIo, full: string, scan?: (o: { home: string; json: boolean; only?: string[]; extra: string[] }) => number,
  send?: (o: { home: string; only?: string[]; extra: string[]; target?: string }) => Promise<number>): number | Promise<number> {
  const s = takeSend(args);
  args = s.args;
  let print = false, json = false, only: string[] | undefined;
  const extra: string[] = [];
  let home = process.env.DOP_HOST_HOME ?? homedir();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = () => args[++i];
    if (a === '--print') print = true;
    else if (a === '--json') json = true;
    else if (a === '--paths') only = (val() ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    else if (a === '--add-path') { const v = val(); if (v) extra.push(v); }
    else if (a === '--home') home = val() ?? home;
    else { io.err(`dop discover: unknown argument ${a}`); return 2; }
  }
  if (s.send) {
    if (print || json) { io.err('dop discover: --send sends the scan itself; leave out --print and --json'); return 2; }
    if (!send) { io.err(`dop discover --send scans the config files: ${full}`); return 2; }
    return send({ home, ...(only ? { only } : {}), extra, ...(s.send.target ? { target: s.send.target } : {}) });
  }
  if (!print) {
    if (scan) return scan({ home, json, ...(only ? { only } : {}), extra });
    io.err(`dop discover without --print scans the config files: ${full}`); return 2;
  }
  return printMounts({ root: '', home }, { ...(only ? { only } : {}), extra, json }, io);
}
