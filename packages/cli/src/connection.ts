/**
 * `dop connection ls|set|test|rm`: the stored credentials of a work profile from the terminal, the same
 * as Connections → All sign-ins. Secret fields are typed at a hidden prompt (or piped); nothing prints them.
 */
import { createInterface } from 'node:readline/promises';
import type { Io } from './commands.js';
import { readHidden } from './secret.js';
import { askCore, type InCore } from './core-door.js';
import { open, parse } from './task.js';

export const CONNECTION_HELP = `dop connection: credentials of a work profile, stored encrypted in its store

usage:
  connection providers                          the services and their fields
  connection ls                                 names, public fields, last test; never values
  connection set <name> --provider <id> --by <you> [--field key=value …]
                                                asks for what is missing; secrets at a hidden prompt
  connection set <name> --provider <id> --by <you> --stdin
                                                all fields as one JSON object on stdin
  connection test <name> --by <you>             one read-only call to the service
  connection rm <name> --by <you>

--store-key <file>  the key of the store (env DOP_STORE_KEY_FILE; default in your config folder, never in --data)
common flags: --agents <dir> --data <dir> --ws <name> [--roles a,b]`;

async function readAll(stdin: NodeJS.ReadableStream): Promise<string> {
  let s = '';
  for await (const c of stdin) s += c.toString();
  return s;
}

export async function connection(args: string[], io: Io, o: { stdin?: NodeJS.ReadStream; core?: InCore } = {}): Promise<number> {
  const fields: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--field') { rest.push(args[i]!); continue; }
    const [k, ...v] = (args[++i] ?? '').split('=');
    if (!k || !v.length) { io.err('--field key=value'); return 2; }
    fields[k] = v.join('=');
  }
  const [sub, ...more] = rest;
  if (!sub || sub === 'help' || sub === '--help') { io.out(CONNECTION_HELP); return 0; }
  const fl = parse(more);
  const core = await import('@devops-operator/core');
  if (sub === 'providers') {
    for (const p of core.PROVIDERS) io.out(`${p.id.padEnd(11)} ${p.title}: ${p.fields.map((f) => `${f.name}${f.secret ? ' (secret)' : ''}${f.optional ? ' (optional)' : ''}`).join(', ')}`);
    return 0;
  }
  const name = fl.pos[0];
  if (!['ls', 'set', 'test', 'rm'].includes(sub) || (sub !== 'ls' && !name)) { io.err(CONNECTION_HELP); return 2; }
  if (sub !== 'ls' && !fl.f.by) { io.err('--by <you>: who does this is kept in the audit'); return 2; }
  const stdin = o.stdin ?? process.stdin;
  let input: Record<string, unknown> = {};
  // the fields are asked for here, at this terminal, also when core stores them
  if (sub === 'set' && o.core) input = JSON.parse(o.core.input ?? '{}') as Record<string, unknown>;
  else if (sub === 'set') try {
    const p = core.provider(fl.f.provider ?? '');
    if (!p) { io.err(`--provider is one of ${core.PROVIDERS.map((x) => x.id).join(', ')}`); return 2; }
    for (const k of Object.keys(fields)) if (p.fields.find((f) => f.name === k)?.secret) { io.err(`${k} is a secret: not on the command line, where other programs see it; type it at the prompt or use --stdin`); return 2; }
    input = fields;
    if (fl.f.stdin !== undefined) {
      let j: unknown;
      // the parser's own message would quote the text, secrets included
      try { j = JSON.parse(await readAll(stdin)); } catch { io.err('--stdin takes one JSON object with the fields'); return 2; }
      input = { ...fields, ...(j as Record<string, unknown>) };
    } else for (const f of p.fields) {
      if (fields[f.name] !== undefined) continue;
      if (f.multiline) { io.err(`${f.label} has several lines: pass the fields as JSON with --stdin, or use Connections → All sign-ins`); return 2; }
      if (f.secret) fields[f.name] = await readHidden(`${f.label} (not shown): `, io, stdin);
      else {
        if (f.optional && !stdin.isTTY) continue;
        if (!stdin.isTTY) { io.err(`--field ${f.name}=… is needed`); return 2; }
        const rl = createInterface({ input: stdin, output: process.stderr });
        fields[f.name] = await rl.question(`${f.label}${f.optional ? ' (optional)' : ''}: `);
        rl.close();
      }
    }
  } catch (e) { io.err((e as Error).message); return 1; }
  if (!o.core) { const code = await askCore(fl.f.data ?? 'data', 'connection', args, io, process.env, sub === 'set' ? JSON.stringify(input) : undefined); if (code !== undefined) return code; }
  const w = o.core?.w ?? await open({ ...fl, f: { ...fl.f, model: 'none' } }, io);
  if (!w) return 2;
  try {
    const roles = fl.f.roles ? fl.f.roles.split(',') : [];
    if (sub === 'ls') {
      const l = w.connections.list();
      io.out(l.length ? l.map((c) => `${c.name}  ${c.title}  ${Object.entries(c.public).map(([k, v]) => `${k}=${v}`).join(' ')}  ${c.test ? (c.test.ok ? `ok: ${c.test.note}` : `FAILED: ${c.test.note}`) : 'not tested'}  ${c.usedBy.length ? `used by ${c.usedBy.join(', ')}` : 'not used yet'}`).join('\n') : 'no connections');
      return 0;
    }
    if (sub === 'rm') { w.connections.remove(name!, fl.f.by!, roles); io.out(`${name} deleted`); return 0; }
    if (sub === 'test') {
      const r = await w.connections.test(name!, fl.f.by!, roles);
      io.out(`${name}: ${r.ok ? 'ok' : 'FAILED'}: ${r.note}`);
      return r.ok ? 0 : 1;
    }
    const c = w.connections.save({ name: name!, provider: fl.f.provider!, fields: input }, fl.f.by!, roles);
    io.out(`${c.name} stored, encrypted (v${c.version}); check it: dop connection test ${c.name} --by ${fl.f.by}`);
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    if (!o.core) { w.store.close(); w.config.close(); }
  }
}
