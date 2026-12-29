/**
 * dop login / logout / whoami: a terminal signs in as a person (device sign-in, docs/tui.md).
 *
 *   dop login https://dop.example.com [--name prod] [--device "my laptop"] [--no-browser]
 *
 * Each address signed in to is a context (contexts.ts): --name names it (default: the host, host-profile for /w/<p>).
 *
 * The terminal shows a code and an address; the person opens it, signs in with their name and one-time code, checks
 * the code and confirms. There is no way to sign in with a token here: a token is a script, not a person.
 */
import { spawn } from 'node:child_process';
import { hostname, userInfo } from 'node:os';
import { CONTEXT_NAME, CredStore, normUrl } from './creds.js';
import { pickUrl, takeContext } from './contexts.js';
import { deviceStart, devicePoll, Remote, SignInNeeded, HttpErr } from './remote.js';

export interface LoginIo {
  out(s: string): void;
  err(s: string): void;
  sleep?(ms: number): Promise<void>;
  openUrl?(url: string): void;
  fetch?: typeof fetch;
  creds?: CredStore;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

/** A name for this computer: user@host without the .local of macOS. */
export function defaultDevice(): string {
  let user = 'me';
  try { user = userInfo().username; } catch { /* no passwd entry in a container */ }
  const host = hostname().replace(/\.(local|lan|home)$/i, '');
  return `${user}@${host}`.replace(/[^\p{L}\p{N} ._'’()-]/gu, '-').slice(0, 63);
}

export function openInBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref(); } catch { /* no browser here: the address is printed */ }
}

const TOKEN_FLAGS = ['--token', '--token-file', '-t'];

export async function login(args: string[], io: LoginIo): Promise<number> {
  if (args.some((a) => TOKEN_FLAGS.includes(a.split('=')[0]!))) {
    io.err('dop login signs you in as a person, confirmed in the dashboard: it takes no token (an API token or DOP_TOKEN is a script\'s, not yours).');
    return 2;
  }
  let device = defaultDevice();
  let browser = true;
  let url: string | undefined;
  let name: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--name') name = args[++i] ?? '';
    else if (a.startsWith('--name=')) name = a.slice(7);
    else if (a === '--device') device = args[++i] ?? '';
    else if (a.startsWith('--device=')) device = a.slice(9);
    else if (a === '--no-browser') browser = false;
    else if (!a.startsWith('-') && !url) url = a;
    else { io.err(`dop login: unknown argument ${a}`); return 2; }
  }
  if (name !== undefined && !CONTEXT_NAME.test(name)) { io.err('dop login: --name is letters, digits, . _ - (at most 63), starting with a letter or digit'); return 2; }
  const creds = io.creds ?? new CredStore();
  // a context name signs in to its address again
  if (url && creds.resolve(url)) url = creds.resolve(url);
  url ??= creds.current();
  if (!url) { io.err('usage: dop login <address of dop> [--name <context>]   e.g. dop login https://dop.example.com --name prod'); return 2; }
  let base: string;
  try { base = normUrl(url); } catch (e) { io.err((e as Error).message); return 2; }
  if (name) {
    const other = creds.contexts().find((x) => x.name === name && x.url !== base);
    if (other) { io.err(`dop login: the context name "${name}" is taken by ${other.url}: choose another, or dop logout ${name} first`); return 2; }
  }
  if (base.startsWith('http://') && !/^http:\/\/(localhost|127\.|\[::1\])/.test(base)) { io.err('dop login: use https (a session must not cross the network in clear text); http only for localhost'); return 2; }
  const sleep = io.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = io.now ?? Date.now;
  let st: Awaited<ReturnType<typeof deviceStart>>;
  try { st = await deviceStart(base, device, io.fetch); } catch (e) { io.err(`dop login: ${(e as Error).message}`); return 1; }
  const verify = `${base}/#device/${st.userCode}`;
  io.out(`To sign in this terminal (${device}) as you:\n\n  1. open   ${verify}\n  2. sign in with your name and one-time code\n  3. check that the page shows  ${st.userCode}  and click Confirm\n\nWaiting for the confirmation (the code ends in ${Math.round(st.expiresIn / 60)} minutes; Ctrl-C cancels)…`);
  if (browser) (io.openUrl ?? openInBrowser)(verify);
  const until = now() + st.expiresIn * 1000;
  let interval = st.interval;
  while (now() < until + 5000) {
    await sleep(interval * 1000);
    let r: Awaited<ReturnType<typeof devicePoll>>;
    try { r = await devicePoll(base, st.deviceCode, io.fetch); } catch (e) {
      // a dropped link is not the end: try again at the next tick
      if (e instanceof HttpErr && e.status < 500 && e.status !== 429) { io.err(`dop login: ${e.message}`); return 1; }
      continue;
    }
    if (r.status === 'pending') continue;
    if (r.status === 'slow_down') { interval = r.interval; continue; }
    if (r.status === 'denied') { io.err('dop login: the request was denied in the dashboard. Nothing was signed in.'); return 1; }
    if (r.status === 'expired') { io.err('dop login: the code ended before it was confirmed. Run dop login again.'); return 1; }
    const { status: _s, ...s } = r;
    creds.save({ ...s, url: base }, name);
    const ctx = creds.contextOf(base)?.name ?? base;
    io.out(`\nSigned in to ${base} as ${s.name} on ${s.device} (session ${s.session}; kept in the ${creds.where === 'keychain' ? 'macOS Keychain' : `file ${creds.dir}/credentials.json`}).\nContext ${ctx}, now the current one (dop contexts lists them, dop use <name> switches).\nOpen the terminal app: dop tui`);
    return 0;
  }
  io.err('dop login: the code ended before it was confirmed. Run dop login again.');
  return 1;
}

/** The address of a command's [<context|address>] and --context, or an error message. */
function target(args: string[], io: LoginIo, creds: CredStore): { url?: string; error?: string } {
  const t = takeContext(args);
  if (t.error) return { error: t.error };
  const extra = t.args.filter((a) => a.startsWith('-'));
  if (extra.length) return { error: `unknown argument ${extra[0]}` };
  try { return { url: pickUrl(creds, { ...(t.args[0] ? { arg: t.args[0] } : {}), ...(t.context ? { context: t.context } : {}), ...(io.env ? { env: io.env } : {}) }) }; } catch (e) { return { error: (e as Error).message }; }
}

export async function logout(args: string[], io: LoginIo): Promise<number> {
  const creds = io.creds ?? new CredStore();
  const tg = target(args, io, creds);
  if (tg.error) { io.err(`dop logout: ${tg.error}`); return 2; }
  const url = tg.url;
  if (!url) { io.err('not signed in anywhere'); return 1; }
  try {
    const r = new Remote({ url, creds, ...(io.fetch ? { fetch: io.fetch } : {}) });
    await r.logout();
    io.out(`signed out of ${r.url}: the session ended on the server too`);
    return 0;
  } catch (e) {
    // signed out already, or the server cannot be reached: forget it here all the same
    try { creds.remove(url); } catch { /* nothing kept */ }
    io.out(`forgot the session of ${normUrl(url)} here${e instanceof SignInNeeded ? ' (it had ended on the server)' : `; the server did not answer (${(e as Error).message}): end it in Settings → Access → Devices & sessions`}`);
    return 0;
  }
}

export async function whoami(args: string[], io: LoginIo): Promise<number> {
  const creds = io.creds ?? new CredStore();
  const tg = target(args, io, creds);
  if (tg.error) { io.err(`dop whoami: ${tg.error}`); return 2; }
  const url = tg.url;
  if (!url) { io.err('not signed in: dop login <address>'); return 1; }
  try {
    const r = new Remote({ url, creds, ...(io.fetch ? { fetch: io.fetch } : {}) });
    const me = await r.call<{ name: string; roles: string[]; workspace: string; build?: { version?: string } }>('GET', '/api/me');
    const ctx = creds.contextOf(r.url)?.name;
    io.out(`${me.name}${me.roles.length ? ` (${me.roles.join(', ')})` : ''} on ${r.url}${ctx ? ` (context ${ctx})` : ''}, profile ${me.workspace}, device ${r.who.device}${me.build?.version ? `, dop ${me.build.version}` : ''}`);
    return 0;
  } catch (e) { io.err((e as Error).message); return 1; }
}
