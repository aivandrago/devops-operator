/**
 * `dop discover --send [<context|address>]` (docs/discover.md §6): the scan runs here, on this machine, and only its
 * names go to a dop that runs elsewhere (a cluster, a server), as the person signed in with `dop login`. That dop
 * cannot read this machine's files, and it never gets a token, key or password: the scan holds none (names only, the
 * same JSON `dop discover --json` prints), and the server cleans it again. In the dashboard: Sources → + Add → Found
 * on this machine, the same Propose flow; nothing is in force until a person approves it.
 */
import { CredStore } from './tui/creds.js';
import { pickUrl } from './tui/contexts.js';
import { HttpErr, Remote, SignInNeeded } from './tui/remote.js';

export interface SendIo { out(s: string): void; err(s: string): void }

/** `--send` with its optional target (a context or an address, the next argument when it is not a flag). */
export function takeSend(args: string[]): { args: string[]; send?: { target?: string } } {
  const rest: string[] = [];
  let send: { target?: string } | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--send') {
      const v = args[i + 1];
      send = v !== undefined && !v.startsWith('-') ? { target: v } : {};
      if (send.target !== undefined) i++;
    } else if (a.startsWith('--send=')) send = { target: a.slice(7) };
    else rest.push(a);
  }
  return { args: rest, ...(send ? { send } : {}) };
}

/** Post a scan (the object `dop discover --json` prints) to the dop signed in to. */
export async function sendScan(scan: unknown, target: string | undefined, io: SendIo, deps: { creds?: CredStore; fetch?: typeof fetch; context?: string } = {}): Promise<number> {
  const s = scan as { findings?: unknown[] } | null;
  if (!s || !Array.isArray(s.findings)) { io.err('dop discover --send: the scan did not come out as JSON'); return 1; }
  const creds = deps.creds ?? new CredStore();
  let url: string | undefined;
  try { url = pickUrl(creds, { ...(target ? { arg: target } : {}), ...(deps.context ? { context: deps.context } : {}) }); } catch (e) { io.err(`dop discover --send: ${(e as Error).message}`); return 2; }
  if (!url) { io.err('dop discover --send: which dop? sign in first: dop login <address of dop>'); return 1; }
  let remote: Remote;
  try { remote = new Remote({ url, creds, ...(deps.fetch ? { fetch: deps.fetch } : {}) }); } catch (e) { io.err((e as Error).message); return 1; }
  try {
    const r = await remote.call<{ findings: number; dropped: number }>('POST', '/api/discover/upload', { scan });
    io.out(`Sent ${r.findings} finding${r.findings === 1 ? '' : 's'} (names only, no token, key or password) to ${remote.url} as ${remote.who.name}.`);
    if (r.dropped) io.out(`${r.dropped} dropped by dop: a value looked like a secret (the page lists which).`);
    io.out(`Open ${remote.url}/#connections/found to tick what to propose; nothing is in force until a person approves it.`);
    return 0;
  } catch (e) {
    if (e instanceof SignInNeeded) { io.err(`${e.message}\nrun: dop login ${remote.url}`); return 1; }
    if (e instanceof HttpErr && e.status === 409) { io.err(`${remote.url} reads this machine itself (its host helper): open Connections → Found on this machine there and Scan again`); return 1; }
    io.err(`dop discover --send: ${(e as Error).message}`);
    return 1;
  }
}
