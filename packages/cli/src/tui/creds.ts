/**
 * Where a terminal keeps its sign-in (dop login): the macOS Keychain when there is one, else a 600 file.
 *
 * - The session (access and refresh token) is a secret: on macOS it goes to the login Keychain (service "dop", the
 *   address as the account), written through `security -i` so the secret never shows in a process list.
 * - Elsewhere, or with DOP_KEYCHAIN=off: ~/.config/dop/credentials.json, mode 600, in a 700 folder.
 * - ~/.config/dop/config.json (not secret) says which address was signed in last and where its session is kept.
 * - Contexts, as kubectl has them: every address signed in to has a short name (`dop contexts`, `dop use <name>`,
 *   `--context <name>`). A config.json of dop 1.2 and older has no names: they are made from the address when it is
 *   read (the host, or host-profile for an address with /w/<profile>) and written at the next save.
 * - DOP_CONFIG_DIR moves the folder (tests, a second profile).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Saved {
  url: string;
  name: string;
  device: string;
  session: string;
  access: string;
  refresh: string;
  accessUntil: number;
  refreshUntil: number;
}

interface Server { name: string; device: string; store: 'keychain' | 'file'; context?: string }
interface Config { current?: string; servers: Record<string, Server> }

/** A context: a short name for an address signed in to, the person and device of its session, and where it is kept. */
export interface Context { name: string; url: string; person: string; device: string; store: 'keychain' | 'file'; current: boolean }

export const CONTEXT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

/** The name an address gets when it has none: its host (a port with a dash), and -<profile> for /w/<profile>. */
export function contextNameOf(url: string): string {
  const x = new URL(normUrl(url));
  const prof = /^\/w\/([a-z0-9-]+)/.exec(x.pathname)?.[1];
  const base = x.host.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '') || 'dop';
  return `${base}${prof ? `-${prof}` : ''}`.slice(0, 63);
}

/** Every address with its name: the stored one, else one made from the address, unique (a -2, -3 when taken). */
function named(c: Config): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const [u, s] of Object.entries(c.servers)) if (s.context && CONTEXT_NAME.test(s.context) && !taken.has(s.context)) { out.set(u, s.context); taken.add(s.context); }
  for (const u of Object.keys(c.servers)) {
    if (out.has(u)) continue;
    const b = contextNameOf(u);
    let n = b;
    for (let i = 2; taken.has(n); i++) n = `${b}-${i}`;
    out.set(u, n);
    taken.add(n);
  }
  return out;
}

/** An address as the key of a session: no trailing slash, no hash, no query. */
export function normUrl(u: string): string {
  let x: URL;
  try { x = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`); } catch { throw new Error(`not an address: ${u}`); }
  if (x.protocol !== 'https:' && x.protocol !== 'http:') throw new Error(`not an address: ${u}`);
  if (x.username || x.password) throw new Error('an address without a user name or password in it');
  return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, '')}`;
}

export interface Keychain {
  get(account: string): string | undefined;
  set(account: string, secret: string): void;
  remove(account: string): void;
}

/** The macOS login Keychain through /usr/bin/security. */
export const macKeychain: Keychain = {
  get(account) {
    const r = spawnSync('/usr/bin/security', ['find-generic-password', '-s', 'dop', '-a', account, '-w'], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : undefined;
  },
  set(account, secret) {
    // the secret goes on stdin, never in argv; base64 keeps the command line free of quotes
    const b64 = Buffer.from(secret).toString('base64');
    const acc = account.replace(/["\\]/g, '');
    const r = spawnSync('/usr/bin/security', ['-i'], { input: `add-generic-password -U -s dop -l "dop sign-in" -a "${acc}" -w ${b64}\n`, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`the Keychain refused the session: ${(r.stderr || r.stdout).trim()}`);
  },
  remove(account) {
    spawnSync('/usr/bin/security', ['delete-generic-password', '-s', 'dop', '-a', account], { encoding: 'utf8' });
  },
};

export class CredStore {
  readonly dir: string;
  private readonly keychain?: Keychain;
  /** Told when the Keychain refuses and the file is used. */
  warn?: (s: string) => void;

  constructor(o: { dir?: string; keychain?: Keychain | null; env?: NodeJS.ProcessEnv } = {}) {
    const env = o.env ?? process.env;
    this.dir = o.dir ?? env.DOP_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'dop');
    const kc = o.keychain === undefined ? (process.platform === 'darwin' && existsSync('/usr/bin/security') ? macKeychain : undefined) : o.keychain ?? undefined;
    this.keychain = env.DOP_KEYCHAIN === 'off' ? undefined : kc;
  }

  /** Where a new session is kept. */
  get where(): 'keychain' | 'file' { return this.keychain ? 'keychain' : 'file'; }

  private path(n: string): string { return join(this.dir, n); }

  private readJson<T>(n: string, empty: T): T {
    try { return existsSync(this.path(n)) ? JSON.parse(readFileSync(this.path(n), 'utf8')) as T : empty; } catch { return empty; }
  }

  private writeJson(n: string, v: unknown): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const tmp = this.path(`${n}.tmp`);
    writeFileSync(tmp, JSON.stringify(v, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path(n));
  }

  private config(): Config { return this.readJson<Config>('config.json', { servers: {} }); }

  /** The address signed in last, or the one `dop use` chose. */
  current(): string | undefined { return this.config().current; }

  /** The contexts, in the order they were added. */
  contexts(): Context[] {
    const c = this.config();
    const n = named(c);
    return Object.entries(c.servers).map(([url, s]) => ({ name: n.get(url)!, url, person: s.name, device: s.device, store: s.store, current: c.current === url }));
  }

  /** The address of a context name, or of an address signed in to; undefined when neither. */
  resolve(nameOrUrl: string): string | undefined {
    const byName = this.contexts().find((x) => x.name === nameOrUrl);
    if (byName) return byName.url;
    try { const u = normUrl(nameOrUrl); return this.config().servers[u] ? u : undefined; } catch { return undefined; }
  }

  /** The context of an address. */
  contextOf(url: string): Context | undefined {
    let u: string;
    try { u = normUrl(url); } catch { return undefined; }
    return this.contexts().find((x) => x.url === u);
  }

  /** Make a context the current one (`dop use`). */
  use(name: string): Context {
    const url = this.resolve(name);
    if (!url) throw new Error(`no context "${name}": ${this.contexts().map((x) => x.name).join(', ') || 'none yet (dop login <address>)'}`);
    const c = this.config();
    c.current = url;
    this.writeJson('config.json', this.withNames(c));
    return this.contextOf(url)!;
  }

  /** The names written into the file, so that they stay what `dop contexts` showed. */
  private withNames(c: Config): Config {
    const n = named(c);
    for (const [u, s] of Object.entries(c.servers)) s.context = n.get(u)!;
    return c;
  }

  servers(): { url: string; name: string; device: string; store: string }[] {
    return Object.entries(this.config().servers).map(([url, s]) => ({ url, ...s }));
  }

  load(url: string): Saved | undefined {
    const u = normUrl(url);
    const c = this.config().servers[u];
    if (c?.store === 'keychain' && this.keychain) {
      const v = this.keychain.get(u);
      if (!v) return undefined;
      try { return JSON.parse(Buffer.from(v, 'base64').toString('utf8')) as Saved; } catch { return undefined; }
    }
    return this.readJson<Record<string, Saved>>('credentials.json', {})[u];
  }

  /**
   * Keep a session and make its address the current one. `context`: the name it gets (refused when another address
   * has it); without one an address keeps its name, a new one gets a name made from it.
   */
  save(s: Saved, context?: string): void {
    const u = normUrl(s.url);
    if (context !== undefined) {
      if (!CONTEXT_NAME.test(context)) throw new Error('a context name is letters, digits, . _ - (at most 63), starting with a letter or digit');
      const other = this.contexts().find((x) => x.name === context && x.url !== u);
      if (other) throw new Error(`the context name "${context}" is taken by ${other.url}: choose another, or dop logout ${context} first`);
    }
    const saved = { ...s, url: u };
    let store = this.where;
    if (store === 'keychain') {
      try { this.keychain!.set(u, JSON.stringify(saved)); } catch (e) {
        // a locked or missing Keychain: the 600 file, and say so once
        this.warn?.(`${(e as Error).message}; the session is kept in ${this.path('credentials.json')} (600) instead`);
        store = 'file';
      }
    }
    if (store === 'file') {
      const all = this.readJson<Record<string, Saved>>('credentials.json', {});
      all[u] = saved;
      this.writeJson('credentials.json', all);
    }
    const c = this.config();
    const had = c.servers[u]?.context;
    c.servers[u] = { name: s.name, device: s.device, store, ...(context ?? had ? { context: context ?? had } : {}) };
    c.current = u;
    this.writeJson('config.json', this.withNames(c));
  }

  remove(url: string): void {
    const u = normUrl(url);
    const c = this.config();
    if (c.servers[u]?.store === 'keychain') this.keychain?.remove(u);
    const all = this.readJson<Record<string, Saved>>('credentials.json', {});
    if (all[u]) { delete all[u]; if (Object.keys(all).length) this.writeJson('credentials.json', all); else rmSync(this.path('credentials.json'), { force: true }); }
    delete c.servers[u];
    if (c.current === u) c.current = Object.keys(c.servers)[0];
    this.writeJson('config.json', this.withNames(c));
  }
}
