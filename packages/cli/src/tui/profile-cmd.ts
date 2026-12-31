/**
 * dop profile export / import (docs/tui.md): a profile of a remote dop as a file, as the signed-in person.
 *
 *   dop profile export hs > hs.yaml                       YAML without secrets: each secret is a placeholder to fill in
 *   dop profile export hs --encrypt > hs.dop.age          an age file WITH the secrets (passphrase, scrypt)
 *   dop profile export hs --encrypt --recipient age1… > hs.dop.age     the same for an age public key
 *   dop profile import hs hs.dop.age [--identity key.txt] [--yes]
 *
 * - The server makes and opens the files: the terminal sends the passphrase (or identity) over the session's HTTPS for
 *   that one request, and never prints, logs or writes it. An encrypted export also needs a fresh one-time code and
 *   a second person's approval: the first run asks for it (exit 3, nothing written), the run after the approval exports.
 * - An import is never in force at once: the plan (a diff) is shown first, then each change becomes a proposal, and
 *   secrets wait for a W1 approval in the dashboard.
 * - Scripts: DOP_PASSPHRASE_FILE (a file with the passphrase on its first line) and DOP_TOTP (the one-time code).
 */
import { readFileSync } from 'node:fs';
import { CredStore } from './creds.js';
import { pickUrl, takeContext } from './contexts.js';
import { HttpErr, Remote, SignInNeeded } from './remote.js';

export interface ProfileIo {
  out(s: string): void;
  err(s: string): void;
  /** Writes bytes to stdout as they are (the age file, the YAML). */
  write?(b: Buffer | string): void;
  /** Asks on the terminal; `hidden`: no echo. Rejects when there is no terminal to ask on. */
  ask?(prompt: string, hidden: boolean): Promise<string>;
  /** Is stdout a terminal (an age file is not written there)? */
  stdoutTTY?: boolean;
  readFile?(path: string): Buffer;
  creds?: CredStore;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const PROFILE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const MIN_PASSPHRASE = 12;
const AGE_MAGIC = 'age-encryption.org/v1';
const AGE_ARMOR = '-----BEGIN AGE ENCRYPTED FILE-----';

/** Is this file an age file (binary or armoured)? */
export function isAge(b: Buffer): boolean {
  const head = b.subarray(0, 64).toString('latin1');
  return head.startsWith(AGE_MAGIC) || head.trimStart().startsWith(AGE_ARMOR);
}

/** The first AGE-SECRET-KEY-1… line of an identity file (comments and blank lines skipped). */
export function identityIn(text: string): string | undefined {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => /^AGE-SECRET-KEY-1[0-9A-Z]+$/.test(l));
}

/** A line of the terminal without echo (a passphrase), or with it; on stderr, so stdout stays the file. */
export function askTty(prompt: string, hidden: boolean): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) return Promise.reject(new Error('no terminal to ask on: set DOP_PASSPHRASE_FILE and DOP_TOTP for scripts'));
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let v = '';
    input.setRawMode?.(true);
    input.resume();
    const done = (err?: Error) => {
      input.off('data', on);
      input.setRawMode?.(false);
      input.pause();
      process.stderr.write('\n');
      if (err) reject(err); else resolve(v);
    };
    const on = (d: Buffer) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\x03') return done(new Error('cancelled'));
        if (ch === '\x7f' || ch === '\b') { v = [...v].slice(0, -1).join(''); continue; }
        if (ch < ' ') continue;
        v += ch;
        if (!hidden) process.stderr.write(ch);
      }
    };
    input.on('data', on);
  });
}

/** A refusal of the command line itself (exit 2). */
export class Refused extends Error {}

export function opts(args: string[], valued = new Set(['--recipient', '--identity', '--why'])): { pos: string[]; flags: Map<string, string | true> } {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags.set(a.slice(0, eq), a.slice(eq + 1));
      else if (valued.has(a)) { const v = args[++i]; if (v === undefined) throw new Refused(`${a} needs a value`); flags.set(a, v); }
      else flags.set(a, true);
    } else pos.push(a);
  }
  return { pos, flags };
}

/** The Remote of the context, pointed at the profile: no prefix when the context is that profile already. */
export async function remoteFor(profile: string, context: string | undefined, io: ProfileIo): Promise<Remote> {
  if (!PROFILE.test(profile)) throw new Refused(`not a profile name: ${profile}`);
  const creds = io.creds ?? new CredStore();
  const url = pickUrl(creds, { ...(context ? { context } : {}), ...(io.env ? { env: io.env } : {}) });
  if (!url) throw new Refused('not signed in: dop login <address of dop>');
  const r = new Remote({ url, creds, ...(io.fetch ? { fetch: io.fetch } : {}) });
  const me = await r.call<{ workspace: string }>('GET', '/api/me');
  if (me.workspace === profile) return r;
  if (/\/w\/[a-z0-9-]+$/.test(new URL(r.url).pathname)) throw new Refused(`this context is profile ${me.workspace} (${r.url}): sign in to ${profile} with dop login <address>/w/${profile}, or pick its context with --context`);
  r.prefix = `/w/${profile}`;
  return r;
}

export async function passphrase(io: ProfileIo, twice: boolean): Promise<string> {
  const env = io.env ?? process.env;
  if (env.DOP_PASSPHRASE_FILE) {
    const v = (io.readFile ?? readFileSync)(env.DOP_PASSPHRASE_FILE).toString('utf8').split(/\r?\n/)[0] ?? '';
    if (!v) throw new Refused('DOP_PASSPHRASE_FILE: the first line is empty');
    if (twice && [...v].length < MIN_PASSPHRASE) throw new Refused(`the passphrase protects every secret of the profile: at least ${MIN_PASSPHRASE} characters`);
    return v;
  }
  const ask = io.ask ?? askTty;
  const a = await ask('Passphrase: ', true);
  if (!twice) return a;
  if ([...a].length < MIN_PASSPHRASE) throw new Refused(`the passphrase protects every secret of the profile: at least ${MIN_PASSPHRASE} characters (several words are easy to type and hard to guess)`);
  const b = await ask('The passphrase again: ', true);
  if (a !== b) throw new Refused('the two passphrases differ: nothing was exported');
  return a;
}

async function totp(io: ProfileIo): Promise<string> {
  const env = io.env ?? process.env;
  const v = env.DOP_TOTP ?? await (io.ask ?? askTty)('A fresh one-time code (an export with secrets needs it): ', false);
  if (!/^\d{6}$/.test(v.trim())) throw new Refused('the one-time code is six digits');
  return v.trim();
}

async function exportCmd(args: string[], io: ProfileIo, context?: string): Promise<number> {
  const { pos, flags } = opts(args);
  const [name, ...more] = pos;
  const known = new Set(['--facts', '--encrypt', '--recipient']);
  const bad = [...flags.keys()].find((k) => !known.has(k));
  if (!name || more.length || bad) throw new Refused(`${bad ? `unknown argument ${bad}\n` : ''}usage: dop profile export <profile> [--facts] [--encrypt [--recipient age1…]]`);
  const facts = flags.has('--facts');
  const recipient = flags.get('--recipient');
  if (recipient !== undefined && !flags.has('--encrypt')) throw new Refused('--recipient goes with --encrypt');
  const write = io.write ?? ((b: Buffer | string) => { process.stdout.write(b); });
  if (!flags.has('--encrypt')) {
    const r = await remoteFor(name, context, io);
    const x = await r.call<{ name: string; yaml: string; placeholders: number; facts: number }>('GET', `/api/profile/export${facts ? '?facts=1' : ''}`);
    write(x.yaml.endsWith('\n') ? x.yaml : `${x.yaml}\n`);
    io.err(`profile ${x.name}: exported without secrets${x.placeholders ? `; ${x.placeholders} secret${x.placeholders === 1 ? ' is a placeholder' : 's are placeholders'} to fill in` : ''}${facts ? `; ${x.facts} facts` : ''}`);
    return 0;
  }
  if (io.stdoutTTY ?? process.stdout.isTTY) throw new Refused('an encrypted export is a binary file: redirect it, e.g. dop profile export hs --encrypt > hs.dop.age');
  if (recipient !== undefined && (typeof recipient !== 'string' || !/^age1[02-9ac-hj-np-z]{58}$/.test(recipient))) throw new Refused('--recipient is an age public key: age1 and 58 more characters');
  const r = await remoteFor(name, context, io);
  const body: Record<string, unknown> = { facts };
  if (typeof recipient === 'string') body.recipient = recipient;
  else body.passphrase = await passphrase(io, true);
  body.totp = await totp(io);
  const x = await r.call<{ name: string; file: string; bytes: number; sha256: string } | { name: string; waiting: true; request: number; note: string }>('POST', '/api/profile/export/encrypted', body);
  // a second person approves an export with secrets first (docs/profile-export.md): nothing is written meanwhile
  if ('waiting' in x) { io.err(`profile ${x.name}: ${x.note}`); return 3; }
  const file = Buffer.from(x.file, 'base64');
  write(file);
  io.err(`profile ${x.name}: an encrypted export WITH its secrets, ${file.length} bytes, sha256 ${x.sha256}. Keep it like the secrets themselves; the export is in the audit.`);
  return 0;
}

export interface Plan {
  name: string;
  from?: string;
  items: { kind: string; name: string; status: 'new' | 'changed' | 'same' | 'invalid'; tier: 'now' | 'W1'; diff: { op: ' ' | '+' | '-'; text: string }[]; changes?: string[]; errors: string[] }[];
  connections: { name: string; provider: string; secret: 'filled' | 'placeholder' | 'none'; fields: string[] }[];
  facts: number;
  secrets: boolean;
  encrypted: boolean;
}

/** The plan as text: what changes, resource by resource, with the changed lines; the connections and the facts. */
export function planLines(p: Plan): string[] {
  const out: string[] = [`Import into profile ${p.name}${p.from ? ` (exported from ${p.from})` : ''}${p.encrypted ? ', from an encrypted file' : ''}:`, ''];
  const changed = p.items.filter((i) => i.status !== 'same');
  for (const i of changed) {
    out.push(`${i.status === 'new' ? '+' : i.status === 'invalid' ? '!' : '~'} ${i.kind}/${i.name}  ${i.status}${i.status === 'invalid' ? '' : ` · ${i.tier}`}`);
    for (const e of i.errors) out.push(`    ! ${e}`);
    for (const c of i.changes ?? []) out.push(`    · ${c}`);
    const lines = i.diff.filter((x) => x.op !== ' ');
    for (const d of lines.slice(0, 40)) out.push(`    ${d.op} ${d.text}`);
    if (lines.length > 40) out.push(`    … ${lines.length - 40} more lines`);
  }
  const same = p.items.length - changed.length;
  if (same) out.push(`  ${same} resource${same === 1 ? '' : 's'} unchanged`);
  if (!p.items.length) out.push('  no resources');
  if (p.connections.length) {
    out.push('', 'Connections:');
    for (const c of p.connections) out.push(`  ${c.name} (${c.provider}): ${c.secret === 'filled' ? `secret given (${c.fields.join(', ') || 'fields'}); waits for a W1 approval` : c.secret === 'placeholder' ? 'a placeholder: enter the secret in Connections → All sign-ins' : 'no secret'}`);
  }
  if (p.facts) out.push('', `Knowledge: ${p.facts} fact${p.facts === 1 ? '' : 's'}, proposed for review`);
  return out;
}

async function importCmd(args: string[], io: ProfileIo, context?: string): Promise<number> {
  const { pos, flags } = opts(args);
  const [name, path, ...more] = pos;
  const known = new Set(['--identity', '--yes', '--why']);
  const bad = [...flags.keys()].find((k) => !known.has(k));
  if (!name || !path || more.length || bad) throw new Refused(`${bad ? `unknown argument ${bad}\n` : ''}usage: dop profile import <profile> <file> [--identity <file>] [--yes]`);
  const read = io.readFile ?? readFileSync;
  const raw = path === '-' ? readFileSync(0) : read(path);
  const body: Record<string, unknown> = {};
  if (isAge(raw)) {
    body.file = raw.toString('base64');
    const id = flags.get('--identity');
    if (typeof id === 'string') {
      const k = identityIn(read(id).toString('utf8'));
      if (!k) throw new Refused(`${id}: no AGE-SECRET-KEY-1… line in it`);
      body.identity = k;
    } else body.passphrase = await passphrase(io, false);
  } else {
    if (flags.has('--identity')) throw new Refused('--identity is for an encrypted file; this one is YAML');
    body.yaml = raw.toString('utf8');
  }
  const r = await remoteFor(name, context, io);
  const plan = await r.call<Plan>('POST', '/api/profile/import/plan', body);
  for (const l of planLines(plan)) io.out(l);
  if (plan.items.some((i) => i.status === 'invalid')) { io.err('\nnothing was proposed: fix the invalid resources first'); return 1; }
  const changes = plan.items.filter((i) => i.status === 'new' || i.status === 'changed').length + plan.connections.filter((c) => c.secret === 'filled').length + plan.facts;
  if (!changes) { io.out('\nNothing to change.'); return 0; }
  if (!flags.has('--yes')) {
    const a = await (io.ask ?? askTty)('\nPropose these changes? [y/N] ', false).catch(() => '');
    if (!/^y(es)?$/i.test(a.trim())) { io.out('nothing was proposed'); return 1; }
  }
  const why = flags.get('--why');
  const res = await r.call<{ proposals: number[]; request: number | null; facts: number; placeholders: string[] }>('POST', '/api/profile/import', { ...body, ...(typeof why === 'string' ? { why } : {}) });
  io.out('');
  if (res.proposals.length) io.out(`proposed: ${res.proposals.map((x) => `#${x}`).join(', ')} (Inbox → proposals; nothing counts until approved)`);
  if (res.request !== null) io.out(`secrets: import request #${res.request}, waits for a W1 approval in the dashboard (Settings → Workspace → Profiles → Imports)`);
  if (res.facts) io.out(`knowledge: ${res.facts} fact${res.facts === 1 ? '' : 's'} proposed for review`);
  if (res.placeholders.length) io.out(`to enter in Connections → All sign-ins: ${res.placeholders.join(', ')}`);
  return 0;
}

export async function profile(argv: string[], io: ProfileIo): Promise<number> {
  const t = takeContext(argv);
  if (t.error) { io.err(`dop profile: ${t.error}`); return 2; }
  const [sub, ...rest] = t.args;
  try {
    if (sub === 'export') return await exportCmd(rest, io, t.context);
    if (sub === 'import') return await importCmd(rest, io, t.context);
    io.err('usage: dop profile export <profile> [--facts] [--encrypt [--recipient age1…]]\n       dop profile import <profile> <file> [--identity <file>] [--yes]');
    return 2;
  } catch (e) {
    if (e instanceof Refused) { io.err(`dop profile ${sub}: ${e.message}`); return 2; }
    if (e instanceof SignInNeeded) { io.err(`${e.message}\nrun: dop login`); return 1; }
    if (e instanceof HttpErr && e.status === 404) { io.err(`dop profile ${sub}: this dop has no profile export yet (it is older than this terminal app)`); return 1; }
    io.err(`dop profile ${sub}: ${(e as Error).message}`);
    return 1;
  }
}
