/**
 * `dop watch`: supervise your own AI coding agents in dop (docs/watch.md). Ships what an agent does, as metadata only,
 * to the log of a work item; dop shows it live as the job's Terminal (Inbox → Jobs). No model is called.
 *
 *   dop watch claude [--projects DIR] [--tasks DIR]... [--map work|session|project]   Claude Code transcripts
 *   dop watch file <path> --item <key> [--steps <regex>] [--from-start]               a log file, line by line
 *   dop watch run <key> [--title T] -- <command…>                                     a command and its output
 *   dop watch token set [<address>] [--from-file F] · token check · token remove      the work:report token
 *   dop watch install [--system] [--now] [--name N] -- <watch arguments…>             a service that keeps it running
 *
 * Common: --context <name> or --to <address> (default: the current context), --every <seconds> (5), --dry-run
 * [--out FILE] (nothing is sent: the lines are written there), --state FILE, --once, --inbox FILE (people's messages
 * in the items' chats, as JSON lines).
 *
 * The token is an MCP token with the scope work:report only (Settings → MCP in the dashboard). It is read from the
 * macOS Keychain or from ~/.config/dop/watch-tokens.json (600), or from the file DOP_WATCH_TOKEN_FILE names; never
 * from the command line. A token that can do more than report work is refused.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CredStore, macKeychain, normUrl, type Keychain } from './tui/creds.js';
import { pickUrl, takeContext } from './tui/contexts.js';
import { VERSION } from './tui/remote.js';
import { ClaudeAdapter, redact, type WatchAdapter, type WatchLine, type WatchSource, type WatchStream } from './watch-claude.js';

export interface WatchIo { out(s: string): void; err(s: string): void; env?: NodeJS.ProcessEnv; fetch?: typeof fetch; creds?: CredStore; keychain?: Keychain | null; signal?: AbortSignal }

export const WATCH_HELP = `dop watch: supervise your own AI coding agents in dop (docs/watch.md)

  dop watch claude [--projects DIR] [--tasks DIR]... [--map work|session|project] [--backfill MIN]
        follow Claude Code transcripts (default ~/.claude/projects): the tool an agent calls, a shell
        command's description and first line, its exit status, the agent's short text, progress steps.
        Never tool output, file contents, prompts, thinking or the environment.
        --map work (default): the item a transcript names (dop work start|update <key>, work.py start|update <key>);
        session or project: one item a session or a project, made when it first ships.
  dop watch file <path> --item <key> [--steps <regex>] [--from-start]
        follow a log file: each new line goes to the item's log (redacted); --steps: lines that start a step
  dop watch run <key> [--title <title>] -- <command…>
        run a command, show and ship its output and exit code; the item is made if it is not there
  dop watch token set [<address>] [--from-file F] · dop watch token check · dop watch token remove
        keep the work:report token (read from stdin or the file; never an argument)
  dop watch install [--system] [--now] [--name N] -- <watch arguments…>
        a systemd unit (Linux; --system: for the whole machine) or a LaunchAgent (macOS) that runs dop watch

  --context <name> | --to <address>   which dop (default: the current context)
  --every <seconds>                   how often lines are sent (default 5)
  --dry-run [--out FILE]              send nothing: write the lines as JSON there (default stdout)
  --state FILE · --once               where offsets are kept · one pass, then exit
  --inbox FILE                        (claude) append what people write in the items' chats there, as JSON lines
                                      (a note to the agent, never an approval)`;

// ---------------------------------------------------------------- options
interface Opts { flags: Set<string>; vals: Map<string, string[]>; pos: string[]; rest: string[] }
const VALUED = new Set(['--inbox', '--projects', '--tasks', '--map', '--backfill', '--since-hours', '--item', '--steps', '--title', '--every', '--out', '--state', '--to', '--from-file', '--name', '--stream']);
function opts(args: string[]): Opts {
  const o: Opts = { flags: new Set(), vals: new Map(), pos: [], rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') { o.rest = args.slice(i + 1); break; }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (VALUED.has(name)) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v === undefined) throw new Error(`${name} needs a value`);
      o.vals.set(name, [...(o.vals.get(name) ?? []), v]);
    } else if (a.startsWith('--')) o.flags.add(a);
    else o.pos.push(a);
  }
  return o;
}
const one = (o: Opts, k: string) => o.vals.get(k)?.at(-1);
const KNOWN_FLAGS = new Set(['--dry-run', '--once', '--from-start', '--system', '--now', '--no-check']);

// ---------------------------------------------------------------- the token
const tokenFile = (creds: CredStore) => join(creds.dir, 'watch-tokens.json');
function readTokens(creds: CredStore): Record<string, string> {
  try { return JSON.parse(readFileSync(tokenFile(creds), 'utf8')) as Record<string, string>; } catch { return {}; }
}
function writeTokens(creds: CredStore, t: Record<string, string>): void {
  mkdirSync(creds.dir, { recursive: true, mode: 0o700 });
  chmodSync(creds.dir, 0o700);
  const tmp = `${tokenFile(creds)}.tmp`;
  writeFileSync(tmp, JSON.stringify(t, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, tokenFile(creds));
}
const kcOf = (io: WatchIo, env: NodeJS.ProcessEnv): Keychain | undefined => {
  if (env.DOP_KEYCHAIN === 'off') return undefined;
  if (io.keychain !== undefined) return io.keychain ?? undefined;
  return process.platform === 'darwin' && existsSync('/usr/bin/security') ? macKeychain : undefined;
};
export function loadToken(url: string, io: WatchIo): string | undefined {
  const env = io.env ?? process.env;
  if (env.DOP_WATCH_TOKEN_FILE) {
    const st = statSync(env.DOP_WATCH_TOKEN_FILE);
    if ((st.mode & 0o077) !== 0) throw new Error(`${env.DOP_WATCH_TOKEN_FILE} can be read by others: chmod 600 it`);
    return readFileSync(env.DOP_WATCH_TOKEN_FILE, 'utf8').trim() || undefined;
  }
  const kc = kcOf(io, env);
  const fromKc = kc?.get(`watch:${url}`);
  if (fromKc) return fromKc;
  return readTokens(io.creds ?? new CredStore({ env }))[url];
}

/** The work tools a work:report token sees; anything more and the token is refused. */
const WORK_TOOLS = new Set(['work_start', 'work_update', 'work_done', 'work_log', 'work_messages', 'list_work']);

// ---------------------------------------------------------------- the client
export class WorkClient {
  private n = 0;
  constructor(readonly url: string, private readonly token: string, private readonly f: typeof fetch = fetch) {}

  async rpc(method: string, params: unknown): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      let r: Response;
      try {
        r = await this.f(`${this.url}/api/mcp`, { method: 'POST', signal: AbortSignal.timeout(30_000),
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': `dop-watch/${VERSION}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.n, method, params }) });
      } catch (e) {
        if (attempt < 3) { await sleep(2000 * (attempt + 1)); continue; }
        throw new Error(`dop did not answer: ${(e as Error).message}`);
      }
      if ((r.status === 429 || r.status >= 502) && attempt < 3) { await sleep(Math.min(30, Number(r.headers.get('retry-after')) || 3 * (attempt + 1)) * 1000); continue; }
      if (r.status === 401) throw new Error('dop refused the token (401): set a new one with dop watch token set');
      if (!r.ok) throw new Error(`dop answered HTTP ${r.status}`);
      const j = await r.json() as { result?: Record<string, unknown>; error?: { message?: string } };
      if (j.error) throw new Error(`dop: ${j.error.message ?? 'error'}`);
      return j.result ?? {};
    }
  }

  async tools(): Promise<string[]> { return ((await this.rpc('tools/list', {})).tools as { name: string }[] ?? []).map((t) => t.name); }

  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await this.rpc('tools/call', { name, arguments: args }) as { isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, unknown> };
    if (r.isError) throw new ToolError(r.content?.[0]?.text ?? `${name} failed`);
    return r.structuredContent ?? {};
  }
}
export class ToolError extends Error {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the shipper
/** Lines waiting to be sent, by work item; sent in calls of at most 200; an item that is not there is made. */
export class Shipper {
  private readonly q = new Map<string, { lines: WatchLine[]; title?: string }>();
  private readonly made = new Set<string>();
  sent = 0;
  constructor(private readonly o: { client?: WorkClient; dry?: (s: string) => void; log: (s: string) => void; max?: number }) {}

  push(key: string, lines: WatchLine[], title?: string): void {
    if (!lines.length) return;
    const x = this.q.get(key) ?? { lines: [] };
    if (title && !x.title) x.title = title;
    // never more than 5,000 waiting for one item: the oldest go (dop keeps the newest anyway)
    x.lines.push(...lines.map((l) => ({ ...l, text: redact(l.text).slice(0, 2000) })));
    const max = this.o.max ?? 5000;
    if (x.lines.length > max) x.lines.splice(0, x.lines.length - max);
    this.q.set(key, x);
  }

  get waiting(): number { let n = 0; for (const x of this.q.values()) n += x.lines.length; return n; }

  async flush(): Promise<void> {
    for (const [key, x] of [...this.q]) {
      while (x.lines.length) {
        const batch = x.lines.slice(0, 200);
        const ref = /^\d+$/.test(key) ? { id: Number(key) } : { key };
        if (this.o.dry) { for (const l of batch) this.o.dry(JSON.stringify({ item: key, ...l })); }
        else {
          try { await this.o.client!.call('work_log', { ...ref, lines: batch }); } catch (e) {
            // not there yet: made under this token with the key (and the title the transcript gave), then sent again
            if (e instanceof ToolError && /no work item/.test(e.message) && !('id' in ref) && !this.made.has(key)) {
              this.made.add(key);
              try { await this.o.client!.call('work_start', { key, title: (x.title || key).slice(0, 200), progress: 'followed by dop watch' }); continue; } catch (e2) { this.o.log(`${key}: ${(e2 as Error).message}`); }
            } else this.o.log(`${key}: ${(e as Error).message}`);
            // a refusal that will not change (another reporter's item): its lines go; anything else is tried next time
            if (e instanceof ToolError && !/an hour|refused now/.test(e.message)) x.lines.splice(0, batch.length);
            return;
          }
        }
        x.lines.splice(0, batch.length);
        this.sent += batch.length;
      }
      this.q.delete(key);
    }
  }
}

// ---------------------------------------------------------------- state (offsets), never secrets
interface FileState { offset: number; key?: string; session?: string; project?: string; title?: string; seen: number }
interface State { files: Record<string, FileState>; started?: number; inbox?: Record<string, number> }
const stateDir = (env: NodeJS.ProcessEnv) => join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'dop');
function loadState(path: string): State { try { return JSON.parse(readFileSync(path, 'utf8')) as State; } catch { return { files: {} }; } }
function saveState(path: string, s: State): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, path);
}

/** New whole lines of a file after an offset (at most 8 MB a pass); the offset after the last newline read. */
export function readNew(path: string, offset: number): { lines: string[]; offset: number } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < offset) offset = 0; // truncated or replaced: from the start
    if (size === offset) return { lines: [], offset };
    const len = Math.min(size - offset, 8 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, offset);
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return { lines: [], offset: len === 8 * 1024 * 1024 ? offset + len : offset };
    return { lines: buf.subarray(0, end).toString('utf8').split('\n'), offset: offset + end + 1 };
  } finally { closeSync(fd); }
}

/** A path whose name says it holds a secret is never read. */
const SECRET_NAME = /token|secret|\.key$|\.pem$|credential|passw|\.env$|id_rsa|id_ed25519|kubeconfig|netrc/i;

/** The transcripts to follow: <projects>/<project>/*.jsonl and …/<session>/subagents/*.jsonl; <tasks>/*.output that link to a .jsonl. */
export function claudeSources(o: { projects: string[]; tasks: string[]; sinceMs: number; now?: number }): string[] {
  const now = o.now ?? Date.now();
  const out = new Set<string>();
  const fresh = (p: string) => { try { const st = statSync(p); return st.isFile() && now - st.mtimeMs <= o.sinceMs; } catch { return false; } };
  const ls = (d: string) => { try { return readdirSync(d); } catch { return []; } };
  for (const root of o.projects) {
    for (const proj of ls(root)) {
      const pd = join(root, proj);
      for (const f of ls(pd)) {
        const p = join(pd, f);
        if (f.endsWith('.jsonl') && !SECRET_NAME.test(f) && fresh(p)) out.add(realpathSync(p));
        const sub = join(p, 'subagents');
        for (const s of ls(sub)) if (s.endsWith('.jsonl') && !SECRET_NAME.test(s) && fresh(join(sub, s))) out.add(realpathSync(join(sub, s)));
      }
    }
  }
  for (const d of o.tasks) {
    for (const f of ls(d)) {
      const p = join(d, f);
      try {
        // a background shell's output is plain text: never read; only a link to an agent's JSONL transcript
        if (!f.endsWith('.jsonl') && !(f.endsWith('.output') && lstatSync(p).isSymbolicLink())) continue;
        const real = realpathSync(p);
        if (real.endsWith('.jsonl') && !SECRET_NAME.test(basename(real)) && fresh(real)) out.add(real);
      } catch { /* gone */ }
    }
  }
  return [...out].sort();
}

/** One pass over the transcripts: new lines parsed, mapped to items, queued. */
export class ClaudeWatch {
  private readonly adapters = new Map<string, WatchAdapter>();
  private readonly pending = new Map<string, WatchLine[]>();
  constructor(private readonly o: { state: State; shipper: Shipper; map: 'work' | 'session' | 'project'; backfillMs: number; now?: () => number; adapter?: () => WatchAdapter }) {
    o.state.started ??= (o.now ?? Date.now)();
  }

  private keyOf(s: FileState): string | undefined {
    if (this.o.map === 'session') return s.session ? `session-${s.session.slice(0, 8)}` : undefined;
    if (this.o.map === 'project') return s.project ? `project-${basename(s.project).replace(/[^\w.-]/g, '-').slice(0, 80)}` : undefined;
    return s.key;
  }

  /** The items the transcripts ship to. */
  keys(): string[] { return Object.values(this.o.state.files).map((s) => this.keyOf(s)).filter((k): k is string => !!k); }

  tick(files: string[]): void {
    const now = (this.o.now ?? Date.now)();
    for (const path of files) {
      const st = (this.o.state.files[path] ??= { offset: 0, seen: now });
      const ad = this.adapters.get(path) ?? (this.o.adapter ?? (() => new ClaudeAdapter()))();
      this.adapters.set(path, ad);
      let r: { lines: string[]; offset: number };
      try { r = readNew(path, st.offset); } catch { continue; }
      st.offset = r.offset;
      // what happened before dop watch first saw the file is skipped (beyond the backfill): it learns the item only
      const from = st.seen - this.o.backfillMs;
      const src: WatchSource = { ...(st.key ? { key: st.key } : {}), ...(st.session ? { session: st.session } : {}), ...(st.project ? { project: st.project } : {}), ...(st.title ? { title: st.title } : {}) };
      const got: WatchLine[] = [];
      for (const line of r.lines) {
        if (!line.trim()) continue;
        for (const l of ad.parse(line, src)) if (l.at >= from) got.push(l);
      }
      Object.assign(st, src);
      const key = this.keyOf(st);
      const waiting = this.pending.get(path) ?? [];
      if (!key) { waiting.push(...got); this.pending.set(path, waiting.slice(-300)); continue; }
      this.pending.delete(path);
      const title = this.o.map === 'work' ? st.title : this.o.map === 'session' ? `Agent session ${st.session?.slice(0, 8)}${st.project ? ` in ${basename(st.project)}` : ''}` : `Agents in ${basename(st.project ?? '')}`;
      this.o.shipper.push(key, [...waiting, ...got], title);
    }
    // a file not written for two days and not listed any more is forgotten
    for (const [p, s] of Object.entries(this.o.state.files)) if (!files.includes(p) && now - s.seen > 2 * 86_400_000) { try { if (now - statSync(p).mtimeMs < 2 * 86_400_000) continue; } catch { /* gone */ } delete this.o.state.files[p]; this.adapters.delete(p); }
  }
}

/**
 * People's messages to the agents (what they wrote in a work item's chat, SPEC §5.16.2): appended to a local inbox file
 * as JSON lines `{ item, id, at, by, text }`, for the agent or its coordinator to read. A message is a note, never an
 * approval. Asked at most every 30 seconds, only for the items this watch ships to.
 */
export class Inbox {
  private next = 0;
  constructor(private readonly o: { client: WorkClient; file: string; state: State; log: (s: string) => void; now?: () => number }) {}
  async poll(keys: Iterable<string>): Promise<number> {
    const now = (this.o.now ?? Date.now)();
    if (now < this.next) return 0;
    this.next = now + 30_000;
    const seen = (this.o.state.inbox ??= {});
    let n = 0;
    for (const key of new Set(keys)) {
      const ref = /^\d+$/.test(key) ? { id: Number(key) } : { key };
      try {
        const r = await this.o.client.call('work_messages', { ...ref, since: seen[key] ?? 0 }) as { messages?: { id: number; at: number; by: string; text: string }[]; last?: number };
        for (const m of r.messages ?? []) { appendFileSync(this.o.file, `${JSON.stringify({ item: key, id: m.id, at: m.at, by: m.by, text: m.text })}\n`, { mode: 0o600 }); n++; }
        if (typeof r.last === 'number') seen[key] = r.last;
      } catch (e) { if (!(e instanceof ToolError && /no work item/.test(e.message))) this.o.log(`inbox ${key}: ${(e as Error).message}`); }
    }
    return n;
  }
}

// ---------------------------------------------------------------- the commands
const expand = (p: string, env: NodeJS.ProcessEnv) => (p.startsWith('~/') ? join(env.HOME ?? homedir(), p.slice(2)) : p);

function target(o: Opts, io: WatchIo, env: NodeJS.ProcessEnv, context?: string): string {
  const to = one(o, '--to');
  if (to) return normUrl(to);
  const url = pickUrl(io.creds ?? new CredStore({ env }), { ...(context ? { context } : {}), env });
  if (!url) throw new Error('which dop? sign in (dop login <address>), or give --to <address>');
  return url;
}

async function client(url: string, io: WatchIo): Promise<WorkClient> {
  const token = loadToken(url, io);
  if (!token) throw new Error(`no work:report token for ${url}: dop watch token set ${url} < token-file`);
  return new WorkClient(url, token, io.fetch ?? fetch);
}

async function loop(every: number, once: boolean, io: WatchIo, pass: () => Promise<void>): Promise<void> {
  let stop = false;
  const end = () => { stop = true; };
  process.once('SIGTERM', end); process.once('SIGINT', end);
  try {
    for (;;) {
      try { await pass(); } catch (e) { io.err(`dop watch: ${(e as Error).message}`); }
      if (once || stop || io.signal?.aborted) return;
      await new Promise<void>((r) => { const t = setTimeout(r, every * 1000); io.signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
      if (stop || io.signal?.aborted) { await pass().catch(() => undefined); return; }
    }
  } finally { process.off('SIGTERM', end); process.off('SIGINT', end); }
}

function dryOut(o: Opts, io: WatchIo): (s: string) => void {
  const out = one(o, '--out');
  if (!out) return (s) => io.out(s);
  mkdirSync(dirname(out), { recursive: true });
  return (s) => appendFileSync(out, `${s}\n`, { mode: 0o600 });
}

export async function watch(argv: string[], io: WatchIo): Promise<number> {
  const env = io.env ?? process.env;
  const tc = takeContext(argv);
  if (tc.error) { io.err(`dop watch: ${tc.error}`); return 2; }
  const [sub, ...args] = tc.args;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { io.out(WATCH_HELP); return sub ? 0 : 2; }
  let o: Opts;
  try { o = opts(args); } catch (e) { io.err(`dop watch ${sub}: ${(e as Error).message}`); return 2; }
  const bad = [...o.flags].find((f) => !KNOWN_FLAGS.has(f));
  if (bad) { io.err(`dop watch ${sub}: unknown option ${bad}\n\n${WATCH_HELP}`); return 2; }
  const every = Number(one(o, '--every') ?? 5);
  if (!(every >= 1 && every <= 3600)) { io.err('--every: seconds, 1 to 3600'); return 2; }
  const dry = o.flags.has('--dry-run');
  const once = o.flags.has('--once');
  try {
    switch (sub) {
      case 'token': return await tokenCmd(o, io, env, tc.context);
      case 'install': return installCmd(o, io, env, tc.context ? ['--context', tc.context, ...o.rest] : o.rest);
      case 'claude': {
        const map = (one(o, '--map') ?? 'work') as 'work' | 'session' | 'project';
        if (!['work', 'session', 'project'].includes(map)) { io.err('--map: work, session or project'); return 2; }
        const projects = (o.vals.get('--projects') ?? ['~/.claude/projects']).map((p) => expand(p, env));
        const tasks = (o.vals.get('--tasks') ?? []).map((p) => expand(p, env));
        const backfillMs = Number(one(o, '--backfill') ?? 10) * 60_000;
        const sinceMs = Number(one(o, '--since-hours') ?? 24) * 3_600_000;
        const url = dry ? '' : target(o, io, env, tc.context);
        const shipper = new Shipper({ ...(dry ? { dry: dryOut(o, io) } : { client: await client(url, io) }), log: (s) => io.err(`dop watch: ${s}`) });
        const statePath = expand(one(o, '--state') ?? join(stateDir(env), `watch-claude${dry ? '-dry' : ''}.json`), env);
        const state = loadState(statePath);
        const w = new ClaudeWatch({ state, shipper, map, backfillMs });
        const inboxFile = one(o, '--inbox') ? expand(one(o, '--inbox')!, env) : undefined;
        const inbox = inboxFile && !dry ? new Inbox({ client: await client(url, io), file: inboxFile, state, log: (s) => io.err(`dop watch: ${s}`) }) : undefined;
        if (!once) io.err(`dop watch: following Claude Code transcripts in ${[...projects, ...tasks].join(', ')}${dry ? ' (dry run: nothing is sent)' : ` for ${url}`}`);
        await loop(every, once, io, async () => {
          w.tick(claudeSources({ projects, tasks, sinceMs }));
          await shipper.flush();
          if (inbox) await inbox.poll(w.keys());
          saveState(statePath, state);
        });
        return 0;
      }
      case 'file': {
        const path = o.pos[0];
        const key = one(o, '--item');
        if (!path || !key) { io.err('usage: dop watch file <path> --item <key> [--steps <regex>] [--from-start]'); return 2; }
        if (SECRET_NAME.test(basename(path))) { io.err(`dop watch file: ${basename(path)} looks like a secret; not read`); return 2; }
        const steps = one(o, '--steps') ? new RegExp(one(o, '--steps')!) : undefined;
        const stream = (one(o, '--stream') ?? 'out') as WatchStream;
        if (!['out', 'note', 'cmd'].includes(stream)) { io.err('--stream: out, note or cmd'); return 2; }
        const url = dry ? '' : target(o, io, env, tc.context);
        const shipper = new Shipper({ ...(dry ? { dry: dryOut(o, io) } : { client: await client(url, io) }), log: (s) => io.err(`dop watch: ${s}`) });
        let offset = 0;
        try { offset = o.flags.has('--from-start') ? 0 : statSync(path).size; } catch { /* not there yet: from its start */ }
        await loop(every, once, io, async () => {
          let r: { lines: string[]; offset: number };
          try { r = readNew(path, offset); } catch { return; }
          offset = r.offset;
          const now = Date.now();
          shipper.push(key, r.lines.filter((l) => l.trim()).map((l) => {
            const text = l.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trimEnd();
            return { at: now, stream: steps?.test(text) ? 'step' : stream, text };
          }), `${basename(path)}`);
          await shipper.flush();
        });
        return 0;
      }
      case 'run': {
        const key = o.pos[0];
        if (!key || !o.rest.length) { io.err('usage: dop watch run <key> [--title <title>] -- <command…>'); return 2; }
        const url = dry ? '' : target(o, io, env, tc.context);
        const c = dry ? undefined : await client(url, io);
        const shipper = new Shipper({ ...(dry ? { dry: dryOut(o, io) } : { client: c! }), log: (s) => io.err(`dop watch: ${s}`) });
        const line = o.rest.join(' ');
        const title = one(o, '--title') ?? line.slice(0, 200);
        if (c) await c.call('work_start', { key, title, progress: 'started by dop watch run' }).catch((e) => io.err(`dop watch: ${(e as Error).message}`));
        shipper.push(key, [{ at: Date.now(), stream: 'cmd', text: line.slice(0, 2000) }], title);
        const child = spawn(o.rest[0]!, o.rest.slice(1), { stdio: ['inherit', 'pipe', 'pipe'] });
        const split = (forward: (b: Buffer) => void) => { let rest = ''; return (b: Buffer) => { forward(b); rest += b.toString('utf8'); const parts = rest.split('\n'); rest = parts.pop() ?? ''; shipper.push(key, parts.filter((x) => x.trim()).map((x) => ({ at: Date.now(), stream: 'out' as const, text: x.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trimEnd() }))); }; };
        child.stdout.on('data', split((b) => process.stdout.write(b)));
        child.stderr.on('data', split((b) => process.stderr.write(b)));
        const timer = setInterval(() => { void shipper.flush(); }, every * 1000);
        const code = await new Promise<number>((r) => { child.on('error', (e) => { io.err(`dop watch run: ${e.message}`); r(127); }); child.on('close', (n, sig) => r(n ?? (sig ? 128 : 1))); });
        clearInterval(timer);
        shipper.push(key, [{ at: Date.now(), stream: 'out', text: `exit ${code}` }]);
        await shipper.flush();
        return code;
      }
      default:
        io.err(`unknown command "dop watch ${sub}"\n\n${WATCH_HELP}`);
        return 2;
    }
  } catch (e) {
    io.err(`dop watch ${sub}: ${(e as Error).message}`);
    return 1;
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('give the token on stdin (dop watch token set < file) or with --from-file');
  const parts: Buffer[] = [];
  for await (const c of process.stdin) parts.push(c as Buffer);
  return Buffer.concat(parts).toString('utf8');
}

async function tokenCmd(o: Opts, io: WatchIo, env: NodeJS.ProcessEnv, context?: string): Promise<number> {
  const [verb, addr] = o.pos;
  if (o.pos.length > 2) { io.err('dop watch token: the token is never an argument (it would stay in the shell history and the process list): give it on stdin or with --from-file'); return 2; }
  const url = addr ? normUrl(addr) : target(o, io, env, context);
  const creds = io.creds ?? new CredStore({ env });
  const kc = kcOf(io, env);
  if (verb === 'remove') {
    kc?.remove(`watch:${url}`);
    const t = readTokens(creds); delete t[url]; writeTokens(creds, t);
    io.out(`dop watch: the token for ${url} is forgotten (revoke it in the dashboard: Settings → Access → Tokens for dop → MCP)`);
    return 0;
  }
  if (verb !== 'set' && verb !== 'check') { io.err('usage: dop watch token set [<address>] [--from-file F] | check | remove'); return 2; }
  let token: string | undefined;
  if (verb === 'set') {
    const from = one(o, '--from-file');
    token = (from ? readFileSync(expand(from, env), 'utf8') : await readStdin()).trim();
    if (!/^[\x21-\x7e]{20,512}$/.test(token)) { io.err('dop watch token set: that is not a token (20 to 512 printable characters)'); return 2; }
  } else token = loadToken(url, io);
  if (!token) { io.err(`no token for ${url}: dop watch token set ${url} < token-file`); return 1; }
  if (!o.flags.has('--no-check')) {
    const names = await new WorkClient(url, token, io.fetch ?? fetch).tools();
    const extra = names.filter((n) => !WORK_TOOLS.has(n));
    if (extra.length) { io.err(`dop watch: this token can do more than report work (${extra.slice(0, 5).join(', ')}…): make one with the scope work:report only`); return 1; }
    if (!names.includes('work_log')) { io.err(`dop watch: ${url} does not serve work_log yet (an older dop) or the token lacks work:report`); return 1; }
  }
  if (verb === 'check') { io.out(`dop watch: the token for ${url} reports work only (work:report)`); return 0; }
  let where = 'file';
  if (kc) { try { kc.set(`watch:${url}`, token); where = 'Keychain'; } catch { /* the file below */ } }
  if (where === 'file') { const t = readTokens(creds); t[url] = token; writeTokens(creds, t); }
  io.out(`dop watch: token for ${url} kept in the ${where === 'Keychain' ? 'macOS Keychain' : `file ${tokenFile(creds)} (600)`}`);
  return 0;
}

/** How this dop is started again by a service: the single binary, or node with this script. */
function selfCommand(): string[] {
  const bun = (globalThis as { Bun?: unknown }).Bun;
  if (bun || !/node(\.exe)?$/.test(basename(process.execPath))) return [process.execPath];
  return [process.execPath, realpathSync(process.argv[1]!)];
}
const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);

function installCmd(o: Opts, io: WatchIo, env: NodeJS.ProcessEnv, watchArgs: string[]): number {
  if (!watchArgs.length || !['claude', 'file'].includes(watchArgs[0]!)) { io.err('usage: dop watch install [--system] [--now] [--name N] -- claude|file <arguments…>'); return 2; }
  if (watchArgs.includes('--dry-run') && !watchArgs.includes('--out')) { io.err('a dry run as a service needs --out FILE'); return 2; }
  const name = one(o, '--name') ? `dop-watch-${one(o, '--name')!.replace(/[^\w.-]/g, '-')}` : 'dop-watch';
  const cmd = [...selfCommand(), 'watch', ...watchArgs];
  const home = env.HOME ?? homedir();
  const cfg = new CredStore({ env }).dir;
  if (process.platform === 'darwin') {
    const path = join(home, 'Library', 'LaunchAgents', `dev.hypersurgery.${name}.plist`);
    const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.hypersurgery.${name}</string>
  <key>ProgramArguments</key><array>${cmd.map((a) => `<string>${x(a)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>DOP_CONFIG_DIR</key><string>${x(cfg)}</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ProcessType</key><string>Background</string><key>Nice</key><integer>10</integer>
  <key>StandardErrorPath</key><string>${x(join(home, 'Library', 'Logs', `${name}.log`))}</string>
</dict></plist>
`, { mode: 0o644 });
    io.out(`dop watch: wrote ${path}`);
    if (o.flags.has('--now')) { const r = spawnSync('launchctl', ['load', '-w', path], { encoding: 'utf8' }); if (r.status !== 0) { io.err(r.stderr.trim()); return 1; } io.out('started (launchctl load -w)'); }
    else io.out(`start it: launchctl load -w ${path}\nstop it:  launchctl unload -w ${path}`);
    return 0;
  }
  const system = o.flags.has('--system');
  if (system && process.getuid?.() !== 0) { io.err('--system writes /etc/systemd/system: run it as root'); return 1; }
  const dir = system ? '/etc/systemd/system' : join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'systemd', 'user');
  const path = join(dir, `${name}.service`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, `[Unit]
Description=dop watch: what your coding agents do, as metadata, to dop's work log
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${cmd.map(q).join(' ')}
Environment=DOP_CONFIG_DIR=${cfg}
Environment=HOME=${home}
Restart=on-failure
RestartSec=10
Nice=10
NoNewPrivileges=yes
PrivateTmp=no

[Install]
WantedBy=${system ? 'multi-user.target' : 'default.target'}
`, { mode: 0o644 });
  io.out(`dop watch: wrote ${path}`);
  const sc = (...a: string[]) => spawnSync('systemctl', [...(system ? [] : ['--user']), ...a], { encoding: 'utf8' });
  if (o.flags.has('--now')) {
    for (const a of [['daemon-reload'], ['enable', '--now', `${name}.service`]]) { const r = sc(...a); if (r.status !== 0) { io.err(`systemctl ${a.join(' ')}: ${r.stderr.trim()}`); return 1; } }
    io.out(`started and enabled: systemctl ${system ? '' : '--user '}status ${name}`);
  } else io.out(`start it: systemctl ${system ? '' : '--user '}daemon-reload && systemctl ${system ? '' : '--user '}enable --now ${name}${system ? '' : '\n(a user service runs only while you are signed in, unless: loginctl enable-linger)'}`);
  return 0;
}

/** For tests: forget a state file. */
export function resetState(path: string): void { rmSync(path, { force: true }); }
