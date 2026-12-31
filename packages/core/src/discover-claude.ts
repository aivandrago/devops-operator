/**
 * What Claude Code itself says about its MCP servers (docs/discover.md §5a), for what discover cannot find in a file:
 * claude.ai connectors (remote MCP servers the person connected in claude.ai; their sign-in is held by claude.ai and
 * synced into Claude Code for the signed-in account), plugin servers, and servers of scopes outside the known files.
 *
 * - `parseMcpList`: the text of `claude mcp list`, one server per line, as NAMES only: the name, the transport, the
 *   host of its address (and the address itself when it has no query), the status word. Never the command line of a
 *   stdio server (its arguments can hold a value) and never the words after a failure.
 * - `runMcpList`: runs it as the person (the host helper, or `dop discover` on their machine), in an EMPTY temporary
 *   folder: an untrusted folder, so Claude Code starts none of the person's stdio servers and reads no project file;
 *   with a time limit and a cache, because Claude Code checks each server.
 *
 * No dependency on the scanner: discover.ts turns the entries into findings.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type McpListStatus = 'connected' | 'failed' | 'needs-auth' | 'not-configured' | 'not-checked' | 'pending' | 'unknown';
export interface McpListEntry {
  /** As Claude Code names it: `claude.ai Slack`, `plugin:<plugin>:<server>`, or the server's own name. */
  name: string;
  /** A claude.ai connector (its sign-in is in claude.ai, not on this machine). */
  connector: boolean;
  /** A server of a Claude Code plugin: the plugin's name. */
  plugin?: string;
  transport: 'claude.ai' | 'http' | 'sse' | 'ws' | 'stdio';
  /** The host of its address; never a path or a query. */
  host?: string;
  /** The address of an http/sse server when it carries no query string (a query can hold a key). */
  url?: string;
  status: McpListStatus;
}

const MARK = /^(.+?): (.*) - (✔|✓|✘|✗|!|⏸|-) (.*)$/u;
const STATUS: [RegExp, McpListStatus][] = [
  [/^connected/i, 'connected'], [/^failed/i, 'failed'], [/^needs auth/i, 'needs-auth'], [/^not configured/i, 'not-configured'],
  [/^not checked/i, 'not-checked'], [/^pending/i, 'pending'],
];

/** One server per line of `claude mcp list`; anything else (the "Checking…" line, an empty list) is no entry. */
export function parseMcpList(text: string): McpListEntry[] {
  const out: McpListEntry[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const m = MARK.exec(raw.trim());
    if (!m) continue;
    const name = m[1]!.trim();
    if (!name || name.length > 120 || seen.has(name)) continue;
    let target = m[2]!.trim();
    const word = m[4]!.trim();
    const mark = m[3]!;
    const status: McpListStatus = mark === '✔' || mark === '✓' ? 'connected' : mark === '✘' || mark === '✗' ? 'failed' : mark === '⏸' ? 'pending' : STATUS.find(([re]) => re.test(word))?.[1] ?? 'unknown';
    let transport: McpListEntry['transport'] | undefined;
    const t = /\s*\((HTTP|SSE|WS|WebSocket|stdio)\)$/i.exec(target);
    if (t) { const k = t[1]!.toLowerCase(); transport = k === 'websocket' || k === 'ws' ? 'ws' : k as McpListEntry['transport']; target = target.slice(0, t.index).trim(); }
    const connector = /^claude\.ai\s+\S/.test(name);
    const plugin = /^plugin:([^:]+):./.exec(name)?.[1];
    let host: string | undefined;
    let url: string | undefined;
    if (/^(https?|wss?):\/\//i.test(target)) {
      try {
        const u = new URL(target);
        host = u.hostname;
        if (!u.search && !u.username && !u.password && /^https?:$/.test(u.protocol)) url = `${u.protocol}//${u.host}${u.pathname}`;
      } catch { /* not an address */ }
      transport ??= connector ? 'claude.ai' : 'http';
    } else transport ??= 'stdio';
    if (connector) transport = 'claude.ai';
    seen.add(name);
    out.push({ name, connector, ...(plugin ? { plugin } : {}), transport, ...(host ? { host } : {}), ...(url && !connector ? { url } : {}), status });
  }
  return out;
}

export type McpListExec = (argv: string[], o: { env: Record<string, string>; timeoutMs: number; cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;
export interface McpListRun { at: number; entries: McpListEntry[]; /** Why there is no list: not installed, no answer in time, an error. */ problem?: string }

/** Where Claude Code is usually installed, besides the PATH: the native installer, the old local install, Homebrew. */
export function claudePath(home: string, path: string): string {
  return [...path.split(':').filter(Boolean), join(home, '.local/bin'), join(home, '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin'].filter((x, i, a) => a.indexOf(x) === i).join(':');
}

/**
 * `claude mcp list` as the person, in an empty folder of its own (removed after): their HOME, their PATH, no prompt.
 * Only the entries come back; its words on a failure are not kept (they can name a value).
 */
export async function runMcpList(o: { exec: McpListExec; home: string; path: string; timeoutMs?: number; now?: () => number; tmp?: string; env?: Record<string, string> }): Promise<McpListRun> {
  const at = (o.now ?? Date.now)();
  const dir = mkdtempSync(join(o.tmp ?? tmpdir(), 'dop-claude-'));
  try {
    const env: Record<string, string> = { HOME: o.home, PATH: claudePath(o.home, o.path), LANG: 'C.UTF-8', NO_COLOR: '1', TERM: 'dumb', ...(o.env ?? {}) };
    const r = await o.exec(['claude', 'mcp', 'list'], { env, timeoutMs: o.timeoutMs ?? 45_000, cwd: dir });
    if (r.code === 127) return { at, entries: [], problem: 'Claude Code (claude) is not installed here' };
    if (r.timedOut) return { at, entries: [], problem: `claude mcp list gave no answer within ${Math.round((o.timeoutMs ?? 45_000) / 1000)} s` };
    const entries = parseMcpList(r.stdout);
    if (r.code !== 0 && !entries.length) return { at, entries: [], problem: `claude mcp list stopped (exit ${r.code})` };
    return { at, entries };
  } catch (e) {
    return { at, entries: [], problem: `claude mcp list could not run (${(e as Error).message.slice(0, 120)})` };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * The list, at most once per `ttlMs`: Claude Code checks every server, which takes seconds. A list older than that is
 * returned at once and asked again in the background; the first ask waits for its answer.
 */
export class McpListCache {
  private last?: McpListRun;
  private running?: Promise<McpListRun>;
  constructor(private readonly ask: () => Promise<McpListRun>, private readonly ttlMs = 10 * 60_000, private readonly now: () => number = Date.now) {}
  async get(o: { fresh?: boolean } = {}): Promise<McpListRun> {
    const age = this.last ? this.now() - this.last.at : Infinity;
    if (this.last && age < this.ttlMs && !o.fresh) return this.last;
    const p = this.running ??= this.ask().catch((e: Error) => ({ at: this.now(), entries: [], problem: `claude mcp list could not run (${String(e?.message).slice(0, 120)})` }))
      .then((r: McpListRun) => { this.last = r; return r; }).finally(() => { this.running = undefined; });
    return this.last && !o.fresh ? this.last : p;
  }
}
