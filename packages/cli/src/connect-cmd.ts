/**
 * `dop connect` and `dop helper` (docs/cli-credentials.md §dop under a separate user or in podman): for a dop that
 * runs as another user than you (a service account, rootless Podman under it, a container without the host helper).
 * That dop cannot see your sign-ins, and does not try: they are in your account. In your own terminal, as yourself:
 *
 *   dop connect   asks your CLIs who you are signed in as (gh, glab, git's credential helper, ~/.netrc), lists them
 *                 (names only), and shares the ones you pick with the dop you signed in to (dop login):
 *                 - by reference (the default when that dop reaches a helper of yours): your helper answers dop's
 *                   requests at use time, so a token gh rotates is followed; nothing is copied;
 *                 - or "Store a copy in dop" (--copy, or when no helper is reachable, after you say yes): the value,
 *                   read here, stored encrypted in dop; when it stops working dop asks you to run dop connect again.
 *   dop helper    the small helper of yours: a unix socket dop's user may use (a shared folder, its group), answering
 *                 only for the sign-ins you shared; each request is written to ~/.local/state/dop/helper-audit.jsonl.
 *                 --install: started with your session (systemd --user, or a launchd agent on macOS).
 *
 * Never as root, never with sudo, never another user's home folder.
 */
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { CredStore } from './tui/creds.js';
import { pickUrl } from './tui/contexts.js';
import { HttpErr, Remote, SignInNeeded } from './tui/remote.js';

export interface ConnectIo { out(s: string): void; err(s: string): void }
type Kit = typeof import('@devops-operator/core/person-kit');
type SignIn = import('@devops-operator/core/person-kit').CliSignIn;
type Src = Record<string, string | undefined>;

export interface ConnectDeps {
  kit?: Kit;
  home?: string;
  uid?: number;
  /** PATH of the CLI calls (tests: the fake CLIs). */
  path?: string;
  creds?: CredStore;
  fetch?: typeof fetch;
  context?: string;
  /** A question in the terminal; none and no terminal: the defaults of the flags only. */
  ask?: (q: string) => Promise<string>;
  /** systemctl / launchctl (tests). */
  run?: (argv: string[]) => { code: number; err: string };
  platform?: NodeJS.Platform;
  /** The command that starts this dop (the unit's ExecStart). */
  self?: string[];
  /** A password in the terminal, not echoed (tests: given). */
  secret?: (q: string) => Promise<string>;
  /** Standard input, for --password-stdin (tests). */
  stdin?: () => Promise<string>;
  now?: () => Date;
}

const uidOf = (d: ConnectDeps) => d.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
const kitOf = async (d: ConnectDeps): Promise<Kit> => d.kit ?? await import('@devops-operator/core/person-kit');
const isRef = (s: Src | undefined) => !!s && (!!s.cli || !!s['git-credential'] || !!s.netrc);
const srcOf = (i: SignIn) => (i.credential?.spec as { source?: Src } | undefined)?.source;
const typeOf = (i: SignIn) => String((i.credential?.spec as { type?: string } | undefined)?.type ?? '');

/** Where the helper listens: --socket, else the one dop connect or dop helper used before, else ~/.local/state/dop/helper.sock. */
export function defaultSocket(home: string, kit: Kit): string { return kit.readHelperConfig(home).socket ?? join(home, '.local', 'state', 'dop', 'helper.sock'); }

function asker(d: ConnectDeps): ((q: string) => Promise<string>) | undefined {
  if (d.ask) return d.ask;
  if (!process.stdin.isTTY) return undefined;
  return async (q) => { const rl = createInterface({ input: process.stdin, output: process.stderr }); try { return await rl.question(q); } finally { rl.close(); } };
}

/** One line per sign-in: what, as whom, where it is kept; never a value. */
function line(i: SignIn, n: number, on: boolean): string {
  const bits = [i.scopes?.length ? `scopes ${i.scopes.join(', ')}` : '', i.expires ? `until ${i.expires.slice(0, 10)}` : '', i.stored ? `kept in ${i.stored}` : ''].filter(Boolean).join('; ');
  return `  [${on ? 'x' : ' '}] ${String(n).padStart(2)}  ${i.title}${bits ? `  (${bits})` : ''}`;
}

export const CONNECT_HELP = `usage: dop connect [<context|address>] [--copy|--reference] [--yes] [--only <id,…>] [--socket <path>] [--json]
       dop connect --export <file> [--update] [--yes] [--only <id,…>] [--password-stdin] [--public-metadata]

Share the sign-ins of your own CLIs (gh, glab, git's credential helper, ~/.netrc) with a dop that runs as another
user (a service account, Podman, a container): run it in your own terminal, as yourself, after dop login.
  --reference   your helper answers dop at use time (dop helper; the default when dop reaches it)
  --copy        store a copy of each value in dop, encrypted (when dop cannot reach a helper of yours)
  --yes         share the ticked ones without asking; --only <id,…> picks by id (--json lists the ids)
  --socket      the socket of your helper (default: the last one, else ~/.local/state/dop/helper.sock)
  --export      write the sign-ins you pick into an encrypted file instead (a password, asked twice; scrypt and
                AES-256-GCM): dop local up --creds-file <file> mounts it read-only, and a person unlocks it in the
                dashboard. --update: export again into the same file, each sign-in keeping its id (so the credentials
                made from it stay). --password-stdin: the password on standard input (with --update: the old one,
                which is kept). --public-metadata: the names of the items readable without the password (default:
                only their count and the dates)
Nothing is shared that you do not pick; dop never reads your home folder itself.`;

export const HELPER_HELP = `usage: dop helper [--socket <path>] [--group <name|gid>] [--install|--uninstall] [--dry-run]

Your own helper for dop connect: answers dop, over a unix socket, for the sign-ins you shared, nothing else.
  --socket      where it listens (default: the last one, else ~/.local/state/dop/helper.sock); put it in a folder
                dop's user can reach, e.g. one shared by a group (docs/cli-credentials.md)
  --group       the socket's group (one you are in, the one of dop's user): mode 0660
  --install     start it with your session: a systemd --user unit (Linux) or a launchd agent (macOS)
  --uninstall   stop that and remove it
Every request is written to ~/.local/state/dop/helper-audit.jsonl (time, sign-in, result; never a value).`;

function remoteFor(target: string | undefined, io: ConnectIo, d: ConnectDeps): Remote | number {
  const creds = d.creds ?? new CredStore();
  let url: string | undefined;
  try { url = pickUrl(creds, { ...(target ? { arg: target } : {}), ...(d.context ? { context: d.context } : {}) }); } catch (e) { io.err(`dop connect: ${(e as Error).message}`); return 2; }
  if (!url) { io.err('dop connect: which dop? sign in first: dop login <address of dop>'); return 1; }
  try { return new Remote({ url, creds, ...(d.fetch ? { fetch: d.fetch } : {}) }); } catch (e) { io.err((e as Error).message); return 1; }
}

interface DopView { helper: boolean; note?: string; runAs?: { user: string; container: boolean; service: boolean }; personHelper?: { configured: boolean; online?: boolean | null; why?: string }; items: { id: string; state: string }[] }

export async function connect(args: string[], io: ConnectIo, d: ConnectDeps = {}): Promise<number> {
  let target: string | undefined, mode: 'copy' | 'reference' | undefined, yes = false, json = false, only: string[] | undefined, socket: string | undefined;
  let exportTo: string | undefined, update = false, pwStdin = false, publicMeta = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-h' || a === '--help') { io.out(CONNECT_HELP); return 0; }
    if (a === '--copy') mode = 'copy';
    else if (a === '--reference') mode = 'reference';
    else if (a === '--yes' || a === '-y') yes = true;
    else if (a === '--json') json = true;
    else if (a === '--only') only = (args[++i] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    else if (a === '--socket') socket = args[++i];
    else if (a === '--export') { exportTo = args[++i]; if (!exportTo) { io.err('dop connect --export <file>: the file to write'); return 2; } }
    else if (a === '--update') update = true;
    else if (a === '--password-stdin') pwStdin = true;
    else if (a === '--public-metadata') publicMeta = true;
    else if (!a.startsWith('-') && target === undefined) target = a;
    else { io.err(`dop connect: unknown argument ${a}\n\n${CONNECT_HELP}`); return 2; }
  }
  if (update && exportTo === undefined) { io.err('dop connect --update goes with --export <file>'); return 2; }
  if ((pwStdin || publicMeta) && exportTo === undefined) { io.err('dop connect: --password-stdin and --public-metadata go with --export <file>'); return 2; }
  if (exportTo !== undefined && (mode || target)) { io.err('dop connect --export writes a file: no dop to send to, no --copy or --reference'); return 2; }
  const uid = uidOf(d);
  if (uid === 0) { io.err('dop connect: run it as yourself, not as root (and not with sudo): it reads your own sign-ins, never another user\'s'); return 2; }
  const kit = await kitOf(d);
  if (update && exportTo !== undefined && !existsSync(resolve(exportTo))) { io.err(`dop connect --export --update: ${exportTo} is not there (leave out --update for a new file)`); return 2; }
  const home = d.home ?? homedir();
  const local = new kit.LocalHostHelper({ layout: { root: '', home }, exec: kit.helperExec, ...(d.path ? { path: d.path } : {}), ...(uid !== undefined ? { uid } : {}) });
  let scan: import('@devops-operator/core/person-kit').CliScan;
  try { scan = await local.cliScan({ skip: [] }); } catch (e) { io.err(`dop connect: ${(e as Error).message}`); return 1; }
  const found = scan.items.filter((i) => isRef(srcOf(i)));
  if (json) { io.out(JSON.stringify({ at: scan.at, items: found.map(({ credential: _c, ...x }) => x), denied: scan.denied, skipped: scan.skipped }, null, 2)); return 0; }
  for (const x of scan.skipped) io.err(`skipped ${x.what}: ${x.why}`);
  for (const x of scan.denied) io.err(`${x}: the keychain said no; not asked again now`);
  if (!found.length) { io.out('No sign-ins of gh, glab, git\'s credential helper or ~/.netrc found in your account.'); return 0; }
  io.out(`Signed in with your CLIs (${userInfoName()}; names only, nothing has left this machine):`);
  const ticked = new Set(found.filter((i) => i.checked).map((i) => i.id));
  found.forEach((i, n) => io.out(line(i, n + 1, ticked.has(i.id))));
  const ask = asker(d);
  let picks: SignIn[];
  if (only) {
    const missing = only.filter((id) => !found.some((i) => i.id === id));
    if (missing.length) { io.err(`dop connect: not found: ${missing.join(', ')} (dop connect --json lists the ids)`); return 2; }
    picks = found.filter((i) => only!.includes(i.id));
  } else if (yes || !ask) {
    if (!yes) { io.err('dop connect: no terminal to ask in: give --yes (the ticked ones) or --only <id,…>'); return 2; }
    picks = found.filter((i) => ticked.has(i.id));
  } else {
    const a = (await ask('Share which with dop? numbers (1,3), Enter: the ticked ones, n: none › ')).trim().toLowerCase();
    if (a === 'n' || a === 'no') { io.out('Nothing shared.'); return 0; }
    if (!a) picks = found.filter((i) => ticked.has(i.id));
    else {
      const ns = a.split(/[\s,]+/).map(Number);
      if (ns.some((n) => !Number.isInteger(n) || n < 1 || n > found.length)) { io.err(`dop connect: numbers from 1 to ${found.length}`); return 2; }
      picks = ns.map((n) => found[n - 1]!);
    }
  }
  if (!picks.length) { io.out('Nothing picked; nothing shared.'); return 0; }

  if (exportTo !== undefined) return exportFile(picks, resolve(exportTo), { update, pwStdin, publicMeta }, io, d, kit, local);

  const remote = remoteFor(target, io, d);
  if (typeof remote === 'number') return remote;
  const fail = (e: unknown): number => {
    if (e instanceof SignInNeeded) { io.err(`${e.message}\nrun: dop login ${remote.url}`); return 1; }
    if (e instanceof HttpErr && e.status === 403) { io.err(`dop connect: ${e.message}\nsign this terminal in as yourself: dop login ${remote.url}`); return 1; }
    io.err(`dop connect: ${(e as Error).message}`);
    return 1;
  };
  let view: DopView;
  try { view = await remote.call<DopView>('GET', '/api/cli-creds'); } catch (e) { return fail(e); }
  const reachable = !!view.personHelper?.configured;
  if (!mode) {
    if (reachable) mode = 'reference';
    else {
      io.out(`${remote.url} cannot reach a helper of yours${view.runAs ? ` (dop runs as user ${view.runAs.user}${view.runAs.container ? ' in a container' : ''})` : ''}: by reference needs dop helper and a socket dop's user can use (docs/cli-credentials.md).`);
      const a = ask && !yes ? (await ask('Store a copy of each in dop instead (encrypted; when one stops working dop asks you to run dop connect again)? [y/N] ')).trim().toLowerCase() : '';
      if (a !== 'y' && a !== 'yes') { io.err('Nothing shared. Give --copy to store copies, or set up your helper and run dop connect again.'); return 1; }
      mode = 'copy';
    }
  }

  if (mode === 'reference') {
    if (!reachable) { io.err(`dop connect --reference: ${remote.url} has no helper of yours configured (its admin starts it with dop local up --helper-socket <folder>, or DOP_PERSON_HELPER): use --copy, or ask for that`); return 1; }
    const sock = socket ?? defaultSocket(home, kit);
    kit.writeShared(home, picks.map((i) => ({ source: srcOf(i) as never, type: typeOf(i) as never, title: i.title, at: Date.now() })), { socket: sock });
    io.out(`Shared with your helper (${kit.helperConfigPath(home).replace(home, '~')}): ${picks.map((i) => i.title).join('; ')}`);
    let online = false;
    try { await new kit.SocketHostHelper(sock, 5_000).hello!(); online = true; } catch { /* not running */ }
    if (!online) { io.err(`your helper does not run on ${sock}: start it (dop helper --socket ${sock}, or dop helper --install), then run dop connect again`); return 1; }
    try {
      const v = await remote.call<DopView>('POST', '/api/cli-creds/scan', { force: true });
      const ids = picks.map((i) => i.id).filter((id) => v.items.some((x) => x.id === id && x.state !== 'connected'));
      const already = picks.length - ids.length;
      if (ids.length) {
        const r = await remote.call<{ connected: { credential: string; status: string }[]; failed: string[] }>('POST', '/api/cli-creds/connect', { ids });
        for (const c of r.connected) io.out(`connected ${c.credential} by reference (read-only until you allow write per repository)`);
        for (const f of r.failed) io.err(`not connected: ${f}`);
        if (r.failed.length) return 1;
      }
      if (already) io.out(`${already} connected before: dop uses them through your helper`);
      if (v.items.length < picks.length) io.err(`${remote.url} does not see all of them through your helper: is dop reaching ${sock}? (its Health says so)`);
    } catch (e) { return fail(e); }
    io.out(`dop asks your helper at use time; it works while the helper runs. Credentials: ${remote.url}/#settings/credentials`);
    return 0;
  }

  // a copy: the values are read here, as you, and sent once to dop, which stores them encrypted
  const values: Record<string, string> = {};
  for (const i of picks) {
    try { values[i.id] = (await local.secret(srcOf(i) as never, typeOf(i) as never)).value; } catch (e) { io.err(`${i.title}: ${(e as Error).message}`); }
  }
  const send = picks.filter((i) => values[i.id]);
  if (!send.length) return 1;
  try {
    const r = await remote.call<{ connected: { credential: string; replaced: boolean }[]; failed: string[] }>('POST', '/api/cli-creds/upload', { items: send, values });
    for (const c of r.connected) io.out(`${c.replaced ? 'renewed the stored copy of' : 'stored a copy as'} ${c.credential} (encrypted in dop; a rotation here is not followed: run dop connect again then)`);
    for (const f of r.failed) io.err(`not stored: ${f}`);
    return r.failed.length ? 1 : 0;
  } catch (e) { return fail(e); }
}

/** A password, not echoed: the terminal in raw mode (Enter ends it, Ctrl-C stops). */
async function hidden(q: string): Promise<string> {
  const i = process.stdin;
  if (!i.isTTY) throw new Error('no terminal to ask the password in: give --password-stdin');
  process.stderr.write(q);
  return await new Promise<string>((res, rej) => {
    let v = '';
    i.setRawMode(true); i.resume(); i.setEncoding('utf8');
    const on = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { done(); res(v); return; }
        if (c === '\u0003') { done(); rej(new Error('stopped')); return; }
        if (c === '\u007f' || c === '\b') v = v.slice(0, -1); else v += c;
      }
    };
    const done = () => { i.off('data', on); i.setRawMode(false); i.pause(); process.stderr.write('\n'); };
    i.on('data', on);
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * `dop connect --export <file>`: the picked sign-ins' values, read here as you, into an encrypted file (creds-file.ts).
 * --update reads the old file first (its password) and keeps each sign-in's item id; the same password is kept unless
 * a new one is given. Nothing is sent anywhere.
 */
async function exportFile(picks: SignIn[], file: string, o: { update: boolean; pwStdin: boolean; publicMeta: boolean }, io: ConnectIo, d: ConnectDeps, kit: Kit, local: InstanceType<Kit['LocalHostHelper']>): Promise<number> {
  const ask = d.secret ?? hidden;
  let pw: string;
  let old: { id: string; sid: string }[] = [];
  let created: string | undefined;
  try {
    if (o.pwStdin) pw = ((await (d.stdin ?? readStdin)()).split('\n')[0] ?? '').replace(/\r$/, '');
    else pw = '';
    if (o.update) {
      const text = readFileSync(file, 'utf8');
      const oldPw = o.pwStdin ? pw : await ask(`Password of ${file}: `);
      let r;
      try { r = await kit.decryptCredsFile(text, oldPw); } catch (e) { io.err(`dop connect --export --update: ${(e as Error).message}`); return 1; }
      old = r.payload.items.map((i) => ({ id: i.id, sid: i.sid }));
      created = r.header.created;
      if (!o.pwStdin) {
        const n1 = await ask('New password (Enter: keep the same): ');
        if (n1) { const n2 = await ask('New password again: '); if (n1 !== n2) { io.err('dop connect --export: the two passwords differ; nothing written'); return 1; } pw = n1; } else pw = oldPw;
      } else pw = oldPw;
    } else if (!o.pwStdin) {
      const p1 = await ask(`Password for ${file} (at least ${kit.PASSWORD_MIN} characters): `);
      const p2 = await ask('Password again: ');
      if (p1 !== p2) { io.err('dop connect --export: the two passwords differ; nothing written'); return 1; }
      pw = p1;
    }
  } catch (e) { io.err(`dop connect --export: ${(e as Error).message}`); return 1; }
  if (pw.length < kit.PASSWORD_MIN) { io.err(`dop connect --export: the password needs at least ${kit.PASSWORD_MIN} characters; nothing written`); return 2; }
  const items: Omit<import('@devops-operator/core/person-kit').CredsItem, 'id'>[] = [];
  for (const i of picks) {
    let value: string;
    try { value = (await local.secret(srcOf(i) as never, typeOf(i) as never)).value; } catch (e) { io.err(`${i.title}: ${(e as Error).message}`); continue; }
    const src = srcOf(i) ?? {};
    items.push({ sid: i.id, title: i.title, type: typeOf(i), credential: String((i.credential?.metadata as { name?: string } | undefined)?.name ?? ''), from: Object.fromEntries(Object.entries(src).filter((e): e is [string, string] => typeof e[1] === 'string')), ...(i.expires ? { expires: i.expires } : {}), ...(i.workspace ? { workspace: i.workspace } : {}), value });
  }
  if (!items.length) { io.err('dop connect --export: no value could be read; nothing written'); return 1; }
  const withIds = kit.keepIds(items, old);
  let text: string;
  try { text = await kit.encryptCredsFile(withIds, pw, { publicMeta: o.publicMeta, ...(created ? { created } : {}), ...(d.now ? { now: d.now() } : {}) }); } catch (e) { io.err(`dop connect --export: ${(e as Error).message}`); return 1; }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  const kept = withIds.filter((i) => old.some((x) => x.id === i.id)).length;
  io.out(`wrote ${file} (${withIds.length} sign-in${withIds.length === 1 ? '' : 's'}, encrypted: scrypt N=2^17 and AES-256-GCM; ${o.publicMeta ? 'their names readable without the password' : 'only the count and the dates readable without the password'}${o.update ? `; ${kept} kept their id` : ''})`);
  for (const i of withIds) io.out(`  ${i.id}  ${i.title}`);
  io.out(o.update ? 'dop reads the new file at its next unlock: Lock now in the dashboard, then enter the password again (or restart dop)' : `use it: dop local up --creds-file ${file}   (dop starts locked; enter the password in the Inbox)`);
  return 0;
}

function userInfoName(): string { try { return `as ${userInfo().username}`; } catch { return 'as you'; } }

/** A group name (or number) as its gid: /etc/group, no lookup of anything else. */
function gidOf(g: string): number | undefined {
  if (/^\d+$/.test(g)) return Number(g);
  try { for (const l of readFileSync('/etc/group', 'utf8').split('\n')) { const [n, , id] = l.split(':'); if (n === g && id) return Number(id); } } catch { /* none */ }
  return undefined;
}

export function helperUnit(o: { self: string[]; socket: string; group?: string; platform: NodeJS.Platform }): { path: (home: string) => string; text: string } {
  const argv = [...o.self, 'helper', '--socket', o.socket, ...(o.group ? ['--group', o.group] : [])];
  if (o.platform === 'darwin') {
    const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return {
      path: (home) => join(home, 'Library', 'LaunchAgents', 'dev.hypersurgery.dop-helper.plist'),
      text: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>dev.hypersurgery.dop-helper</string>\n  <key>ProgramArguments</key><array>${argv.map((a) => `<string>${x(a)}</string>`).join('')}</array>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n</dict></plist>\n`,
    };
  }
  const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);
  return {
    path: (home) => join(home, '.config', 'systemd', 'user', 'dop-helper.service'),
    text: `[Unit]\nDescription=dop helper: your CLI sign-ins for dop, on request (dop connect)\n\n[Service]\nExecStart=${argv.map(q).join(' ')}\nRestart=on-failure\nRestartSec=5\nNoNewPrivileges=yes\n\n[Install]\nWantedBy=default.target\n`,
  };
}

export async function helper(args: string[], io: ConnectIo, d: ConnectDeps & { signal?: AbortSignal; onListen?: (sock: string) => void } = {}): Promise<number> {
  let socket: string | undefined, group: string | undefined, install = false, uninstall = false, dry = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-h' || a === '--help') { io.out(HELPER_HELP); return 0; }
    if (a === '--socket') socket = args[++i];
    else if (a === '--group') group = args[++i];
    else if (a === '--install') install = true;
    else if (a === '--uninstall') uninstall = true;
    else if (a === '--dry-run') dry = true;
    else { io.err(`dop helper: unknown argument ${a}\n\n${HELPER_HELP}`); return 2; }
  }
  const uid = uidOf(d);
  if (uid === 0) { io.err('dop helper: run it as yourself, not as root (and not with sudo): it answers for your own sign-ins only'); return 2; }
  const kit = await kitOf(d);
  const home = d.home ?? homedir();
  const sock = resolve(socket ?? defaultSocket(home, kit));
  const platform = d.platform ?? process.platform;
  const run = d.run ?? ((argv: string[]) => { const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }); return { code: r.status ?? 1, err: (r.stderr ?? '') + (r.error ? r.error.message : '') }; });
  if (install || uninstall) {
    const self = d.self ?? [process.execPath, ...(process.argv[1] ? [realpathSafe(process.argv[1])] : [])];
    const unit = helperUnit({ self, socket: sock, ...(group ? { group } : {}), platform });
    const p = unit.path(home);
    if (platform !== 'linux' && platform !== 'darwin') { io.err('dop helper --install: systemd --user (Linux) or launchd (macOS) only; elsewhere run dop helper when dop needs it'); return 2; }
    if (dry) { io.out(`# ${p}\n${unit.text}`); return 0; }
    const steps = platform === 'darwin'
      ? (uninstall ? [['launchctl', 'bootout', `gui/${uid}`, p]] : [['launchctl', 'bootstrap', `gui/${uid}`, p]])
      : (uninstall ? [['systemctl', '--user', 'disable', '--now', 'dop-helper.service']] : [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', 'dop-helper.service']]);
    if (uninstall) {
      for (const s of steps) run(s);
      if (existsSync(p)) rmSync(p);
      io.out(`removed ${p}; the helper does not start any more (dop says "helper offline" for what it answered)`);
      return 0;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, unit.text, { mode: 0o644 });
    kit.writeShared(home, [], { socket: sock });
    for (const s of steps) { const r = run(s); if (r.code !== 0) { io.err(`${s.join(' ')}: ${r.err.trim().slice(0, 300) || `exit ${r.code}`}`); io.err(`wrote ${p}; start it yourself, or run dop helper in a terminal`); return 1; } }
    io.out(`installed ${p}: your helper starts with your session and listens on ${sock}`);
    return 0;
  }

  const shared = kit.readHelperConfig(home).shared;
  const inner = new kit.LocalHostHelper({ layout: { root: '', home }, exec: kit.helperExec, ...(d.path ? { path: d.path } : {}), ...(uid !== undefined ? { uid } : {}) });
  const person = new kit.PersonHelper({ inner, home, log: (s) => io.out(`dop helper: ${s}`) });
  const server = kit.hostHelperServer(person);
  mkdirSync(dirname(sock), { recursive: true, mode: 0o750 });
  if (existsSync(sock)) unlinkSync(sock);
  await new Promise<void>((r, j) => { server.once('error', j); server.listen(sock, () => r()); });
  // the socket for you and the group of dop's user only
  chmodSync(sock, group ? 0o660 : 0o600);
  if (group) {
    const gid = gidOf(group);
    if (gid === undefined) { io.err(`dop helper: no group ${group} here`); server.close(); return 2; }
    try { chownSync(sock, uid ?? -1, gid); } catch (e) { io.err(`dop helper: the socket cannot be given to group ${group} (${(e as NodeJS.ErrnoException).code}): you must be in that group`); server.close(); return 1; }
  }
  kit.writeShared(home, [], { socket: sock });
  io.out(`dop helper: listening on ${sock}${group ? ` (group ${group}, mode 0660)` : ' (only you: give --group for dop\'s user)'}; answers for ${shared.length} shared sign-in${shared.length === 1 ? '' : 's'}; audit: ${kit.helperAuditPath(home).replace(home, '~')}`);
  d.onListen?.(sock);
  await new Promise<void>((r) => {
    const stop = () => server.close(() => r());
    if (d.signal) d.signal.addEventListener('abort', stop, { once: true });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  try { unlinkSync(sock); } catch { /* gone */ }
  return 0;
}

function realpathSafe(p: string): string { try { return realpathSync(p); } catch { return p; } }
