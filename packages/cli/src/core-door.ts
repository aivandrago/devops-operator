/**
 * Commands beside a running core whose record is the embedded store (DOP_STORE=kurwa-embedded). One process writes that
 * store, so a second one could only be refused. Core listens on a socket in its own data folder and runs the command
 * itself, on the profile it has open: a saved resource or connection is in force at once.
 *
 * - The socket is `<data>/.core.sock`, mode 0600: who can open it can read and write the data folder already.
 * - Only the commands of CORE_COMMANDS, always on core's own --data and --agents; the answer is the command's own output.
 * - What a command reads on its side (the files of `config apply`, the typed secrets of `connection set`) goes along as
 *   `input`; it is never logged and no error quotes it.
 * - No socket, or nobody behind it (core is stopped): the command runs in its own process, as before.
 */
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import { recordMode } from '@devops-operator/state';
import type { Io } from './commands.js';
import type { open as openProfile } from './task.js';

type Opened = NonNullable<Awaited<ReturnType<typeof openProfile>>>;

export const CORE_COMMANDS = ['api', 'source', 'doctor', 'config', 'connection', 'operators', 'findings', 'task'] as const;
export type CoreCommand = (typeof CORE_COMMANDS)[number];
const MAX = 16 * 1024 * 1024;
/** Doctor asks services that may not answer. */
const WAIT_MS = 120_000;
/** The path of a socket is short on every system (104 bytes on macOS). */
const MAX_PATH = 100;

export const doorPath = (data: string): string => resolve(data, '.core.sock');
const isSocket = (p: string) => { try { return lstatSync(p).isSocket(); } catch { return false; } };

type Line = { s: string; err?: true };
/** Given to a command that runs in core: the profile core has open (not the command's to close), and the input. */
export interface InCore { w: Opened; input?: string }
interface Answer { code: number; lines: Line[] }

/** `args` without the folders: core uses its own. */
export function withoutFolders(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--data' || a === '--agents') { i++; continue; }
    if (/^--(data|agents)=/.test(a)) continue;
    out.push(a);
  }
  return out;
}

/** Core's side. `run` runs one of the commands in this process. Undefined (with a line in the log): no socket here. */
export async function openDoor(o: { data: string; agents: string; run: (cmd: CoreCommand, args: string[], io: Io, input?: string) => Promise<number>; log: (s: string) => void }): Promise<{ close(): Promise<void> } | undefined> {
  const path = doorPath(o.data);
  if (Buffer.byteLength(path) > MAX_PATH) { o.log(`commands beside core are off: the path ${path} is too long for a socket (stop core to run them)`); return undefined; }
  // one process holds the store of this folder, and it is this one: a socket here is one a killed core left
  if (isSocket(path)) unlinkSync(path);
  const server: Server = createServer({ allowHalfOpen: true }, (c) => {
    const got: Buffer[] = [];
    let size = 0;
    c.setTimeout(WAIT_MS, () => c.destroy());
    c.on('error', () => c.destroy());
    c.on('data', (b: Buffer) => { got.push(b); size += b.length; if (size > MAX) c.destroy(); });
    c.on('end', () => { void answer(Buffer.concat(got).toString('utf8')).then((a) => { c.end(JSON.stringify(a)); }); });
  });
  const answer = async (text: string): Promise<Answer> => {
    const lines: Line[] = [];
    const io: Io = { out: (s) => { lines.push({ s }); }, err: (s) => { lines.push({ s, err: true }); } };
    let q: { cmd?: unknown; args?: unknown; input?: unknown };
    // the parser's own message would quote the text
    try { q = JSON.parse(text) as typeof q; } catch { return { code: 2, lines: [{ s: 'core could not read this command', err: true }] }; }
    try {
      if (!CORE_COMMANDS.includes(q.cmd as CoreCommand) || !Array.isArray(q.args) || !q.args.every((x) => typeof x === 'string')) return { code: 2, lines: [{ s: 'core does not run this command', err: true }] };
      const code = await o.run(q.cmd as CoreCommand, [...withoutFolders(q.args as string[]), '--data', o.data, '--agents', o.agents], io, typeof q.input === 'string' ? q.input : undefined);
      return { code, lines };
    } catch (e) { return { code: 2, lines: [...lines, { s: (e as Error).message, err: true }] }; }
  };
  try {
    await new Promise<void>((ok, bad) => {
      server.once('error', bad);
      // made with its mode, not opened to others and closed again a moment later
      const mask = process.umask(0o177);
      try { server.listen(path, () => { server.off('error', bad); ok(); }); } finally { process.umask(mask); }
    });
    chmodSync(path, 0o600);
  } catch (e) { o.log(`commands beside core are off: ${(e as Error).message} (stop core to run them)`); server.close(); return undefined; }
  server.unref();
  return { close: () => new Promise((r) => { server.close(() => r()); }) };
}

/** The other side: run the command in the core of `data`, or undefined when no core is there to run it. */
export async function askCore(data: string, cmd: CoreCommand, args: string[], io: Io, env: NodeJS.ProcessEnv = process.env, input?: string): Promise<number | undefined> {
  if (recordMode(env) !== 'kurwa-embedded') return undefined;
  const path = doorPath(data);
  if (!isSocket(path)) return undefined;
  const ask = JSON.stringify({ cmd, args, ...(input !== undefined ? { input } : {}) });
  if (Buffer.byteLength(ask) > MAX) throw new Error('more than 16 MB for one command: apply the files in parts');
  const text = await new Promise<string | undefined>((done, bad) => {
    const got: Buffer[] = [];
    let up = false;
    const c = connect({ path, allowHalfOpen: true }, () => { up = true; c.end(ask); });
    c.setTimeout(WAIT_MS, () => c.destroy(new Error('core did not answer in two minutes')));
    c.on('data', (b: Buffer) => { got.push(b); });
    // nobody listens: the socket of a core that was killed
    c.on('error', (e) => { if (up) bad(e); else done(undefined); });
    c.on('end', () => done(Buffer.concat(got).toString('utf8')));
  });
  if (text === undefined) return undefined;
  let a: Answer;
  try { a = JSON.parse(text) as Answer; } catch { throw new Error('core closed the connection before it answered: look whether the change was made before you try again'); }
  for (const l of a.lines) (l.err ? io.err : io.out)(l.s);
  return a.code;
}
