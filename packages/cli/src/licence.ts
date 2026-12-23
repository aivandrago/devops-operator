/**
 * `dop admin licence`: show the licence state, install a licence file (docs/licence.md). Works offline.
 */
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import type { Io } from './commands.js';
import { parse } from './task.js';

export const LICENCE_HELP = `dop admin licence: the licence file (only with DOP_LICENCE_CHECK=1)

usage:
  licence show [--data <dir>] [--json]       trial days left, the licence's customer and end, or why read-only
  licence install <file> [--data <dir>]      check a licence file and put it in place (<data>/licence.json or DOP_LICENCE_FILE)
  licence check <file>                       check a file only

Nothing is sent anywhere: the file is checked with keys built into this version.`;

export async function licence(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || !['show', 'install', 'check'].includes(sub)) { io.out(LICENCE_HELP); return sub && sub !== 'help' ? 2 : 0; }
  const fl = parse(rest);
  const core = await import('@devops-operator/core');
  const dataRoot = fl.f.data ?? 'data';
  if (sub === 'check' || sub === 'install') {
    const file = fl.pos[0];
    if (!file || !existsSync(file)) { io.err(`no licence file ${file ?? ''}`.trim()); return 2; }
    const c = core.checkLicence(readFileSync(file, 'utf8'));
    if (!c.ok) { io.err(`not a valid licence: ${c.why}`); return 1; }
    io.out(`valid licence ${c.terms.id} for ${c.terms.customer}, ${c.terms.issued} to ${c.terms.expires}`);
    if (sub === 'check') return 0;
    const to = core.licencePath({ dataRoot });
    copyFileSync(file, to);
    io.out(`installed in ${to}; core reads it within a minute`);
    if (process.env.DOP_LICENCE_CHECK !== '1') io.out('note: the licence check is off here (DOP_LICENCE_CHECK is not 1)');
    return 0;
  }
  const v = core.licenceView(core.licenceState({ dataRoot }));
  if (fl.f.json !== undefined) { io.out(JSON.stringify(v)); return 0; }
  if (v.mode === 'off') io.out('licence check: off (DOP_LICENCE_CHECK is not 1)');
  else if (v.mode === 'trial') io.out(`trial: ${String(v.daysLeft)} day(s) left (started ${String(v.started).slice(0, 10)})`);
  else if (v.mode === 'licensed') io.out(`licensed to ${String(v.customer)} until ${String(v.expires)} (${String(v.daysLeft)} days left), licence ${String(v.id)}`);
  else io.out(`read-only: ${String(v.why)}`);
  return v.mode === 'expired' ? 1 : 0;
}
