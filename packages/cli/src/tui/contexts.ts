/**
 * Contexts of the terminal app, as kubectl has them (docs/tui.md): each dop signed in to has a short name.
 *
 *   dop contexts            the list; * marks the current one
 *   dop use <name>          the current one from now on
 *   --context <name>        one command against another one (also DOP_CONTEXT)
 *
 * `dop login <address> [--name <name>]` adds one (or signs in to it again) and makes it current; `dop logout [<name>]`
 * ends its session and forgets it.
 */
import { CredStore, normUrl } from './creds.js';

export interface CtxIo { out(s: string): void; err(s: string): void; creds?: CredStore; env?: NodeJS.ProcessEnv }

/** `--context <name>` (or `--context=<name>`) taken out of the arguments. */
export function takeContext(args: string[]): { args: string[]; context?: string; error?: string } {
  const rest: string[] = [];
  let context: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--context') {
      const v = args[++i];
      if (!v || v.startsWith('-')) return { args: rest, error: '--context needs a name (dop contexts lists them)' };
      context = v;
    } else if (a.startsWith('--context=')) context = a.slice(10);
    else rest.push(a);
  }
  return { args: rest, ...(context ? { context } : {}) };
}

/**
 * The address a command works on: an address or context name given as an argument, else --context, else
 * DOP_CONTEXT, else the current context. Undefined when nothing is signed in; throws for an unknown name.
 */
export function pickUrl(creds: CredStore, o: { arg?: string; context?: string; env?: NodeJS.ProcessEnv } = {}): string | undefined {
  const env = o.env ?? process.env;
  const want = o.arg ?? o.context ?? (env.DOP_CONTEXT || undefined);
  if (!want) return creds.current();
  const hit = creds.resolve(want);
  if (hit) return hit;
  // an address not signed in to yet: the command says so itself (not signed in to …)
  if (o.arg && (/^https?:\/\//i.test(o.arg) || o.arg.includes('.') || o.arg.includes(':'))) {
    try { return normUrl(o.arg); } catch { /* not an address either */ }
  }
  throw new Error(`no context "${want}": ${creds.contexts().map((x) => x.name).join(', ') || 'none yet (dop login <address>)'}`);
}

export async function contexts(args: string[], io: CtxIo): Promise<number> {
  if (args.length) { io.err('usage: dop contexts'); return 2; }
  const creds = io.creds ?? new CredStore();
  const list = creds.contexts();
  if (!list.length) { io.out('no contexts: dop login <address of dop>'); return 0; }
  const rows = [['', 'NAME', 'ADDRESS', 'PERSON', 'DEVICE', 'KEPT IN'], ...list.map((c) => [c.current ? '*' : '', c.name, c.url, c.person, c.device, c.store === 'keychain' ? 'Keychain' : 'file (600)'])];
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  for (const r of rows) io.out(r.map((x, i) => (i === r.length - 1 ? x : x.padEnd(w[i]!))).join('  ').trimEnd());
  return 0;
}

export async function use(args: string[], io: CtxIo): Promise<number> {
  const name = args.find((a) => !a.startsWith('-'));
  if (!name || args.length !== 1) { io.err('usage: dop use <context>   (dop contexts lists them)'); return 2; }
  const creds = io.creds ?? new CredStore();
  try {
    const c = creds.use(name);
    io.out(`now using ${c.name}: ${c.url} as ${c.person}`);
    return 0;
  } catch (e) { io.err((e as Error).message); return 1; }
}
