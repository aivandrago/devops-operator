/**
 * `devops-operator secret set|rm|ls`: a person puts root secrets into the OS keychain (SPEC §9.1.2).
 * Values are typed at a hidden prompt (or piped with --stdin), written straight to the keychain, and never printed,
 * logged or stored in a file. The bridge allow file gets the name only. Agents cannot run this: it is built-in X.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import type { Io } from './commands.js';

const WS = /^[a-z0-9-]{1,64}$/;
const ITEM = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export interface KeychainWriter {
  name: string;
  set(service: string, value: string): Promise<void>;
  remove(service: string): Promise<void>;
}

function tool(cmd: string, args: string[], input: string): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code: code ?? -1, stderr }));
    p.stdin.end(input);
  });
}

/** macOS: `security -i` reads the command from stdin, so the value is never in a process argument list. */
const quote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
export const macKeychain: KeychainWriter = {
  name: 'macOS Keychain',
  async set(service, value) {
    // `security -i` reads one line: a multi-line value (a private key) is kept as "base64:…"; the broker decodes it
    const v = /[\r\n]/.test(value) ? `base64:${Buffer.from(value, 'utf8').toString('base64')}` : value;
    const r = await tool('security', ['-i'], `add-generic-password -U -s ${quote(service)} -a devops-operator -w ${quote(v)}\n`);
    if (r.code !== 0 || /error/i.test(r.stderr)) throw new Error(`security: ${r.stderr.trim().split('\n')[0]}`);
  },
  async remove(service) {
    const r = await tool('security', ['delete-generic-password', '-s', service], '');
    if (r.code !== 0) throw new Error(`security: ${r.stderr.trim().split('\n')[0]}`);
  },
};

/** Linux Secret Service: `secret-tool store` reads the value from stdin. */
export const secretService: KeychainWriter = {
  name: 'Secret Service',
  async set(service, value) {
    const r = await tool('secret-tool', ['store', '--label', service, 'service', service], value);
    if (r.code !== 0) throw new Error(`secret-tool: ${r.stderr.trim().split('\n')[0]}`);
  },
  async remove(service) {
    const r = await tool('secret-tool', ['clear', 'service', service], '');
    if (r.code !== 0) throw new Error(`secret-tool: ${r.stderr.trim().split('\n')[0]}`);
  },
};

export function defaultAllowFile(): string {
  const cfg = process.env.XDG_CONFIG_HOME ?? (platform() === 'darwin' ? join(homedir(), 'Library', 'Application Support') : join(homedir(), '.config'));
  return join(cfg, 'devops-operator', 'keyring-allow');
}

function readAllow(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean) : [];
}
/** For the dashboard: is <workspace>/<item> set? From the allow list, so names only and never a value. */
export function secretIsSet(ws: string, allowFile = defaultAllowFile()): (item: string) => boolean {
  return (item) => readAllow(allowFile).includes(`${ws}/${item}`);
}

function writeAllow(path: string, names: string[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, [...new Set(names)].sort().join('\n') + '\n', { mode: 0o600 });
}

/** Read a value without echoing it. */
export async function readHidden(prompt: string, io: Io, stdin: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (!stdin.isTTY) throw new Error('no terminal: type the value at a prompt, or pipe it with --stdin');
  io.err(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let v = '';
    const on = (d: Buffer) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n') { done(); resolve(v); return; }
        if (ch === '\u0003') { done(); reject(new Error('cancelled')); return; }
        if (ch === '\u007f') v = v.slice(0, -1);
        else v += ch;
      }
    };
    const done = () => { stdin.off('data', on); stdin.setRawMode(false); stdin.pause(); };
    stdin.on('data', on);
  });
}

async function readAll(stdin: NodeJS.ReadableStream): Promise<string> {
  let s = '';
  for await (const c of stdin) s += c.toString();
  return s.replace(/\r?\n$/, '');
}

export const SECRET_HELP = `devops-operator secret: root secrets in the OS keychain (a person only; agents cannot run this)

usage:
  secret set <workspace> <name> [--stdin]   type the value at a hidden prompt, or pipe it with --stdin
  secret rm <workspace> <name>              delete it from the keychain and the allow list
  secret ls [workspace]                     names only, never values

The item is stored as devops-operator/<workspace>/<name>; the keychain bridge may then read it.
--allow <file> changes the bridge allow file (default ${defaultAllowFile()}).`;

export interface SecretDeps { writer?: KeychainWriter; stdin?: NodeJS.ReadStream; allowFile?: string }

export async function secret(args: string[], io: Io, deps: SecretDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  const flags = new Set(rest.filter((a) => a.startsWith('--') && a !== '--allow'));
  const ai = rest.indexOf('--allow');
  const allow = deps.allowFile ?? (ai >= 0 ? rest[ai + 1]! : defaultAllowFile());
  const pos = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--allow');
  if (!sub || sub === 'help' || sub === '--help') { io.out(SECRET_HELP); return 0; }
  const writer = deps.writer ?? (platform() === 'darwin' ? macKeychain : platform() === 'linux' ? secretService : undefined);

  if (sub === 'ls') {
    const names = readAllow(allow).filter((n) => !pos[0] || n.startsWith(`${pos[0]}/`));
    io.out(names.length ? names.join('\n') : 'no secrets');
    return 0;
  }
  if (sub !== 'set' && sub !== 'rm') { io.err(`unknown secret command "${sub}"\n\n${SECRET_HELP}`); return 2; }
  const [ws, name] = pos;
  if (!ws || !name) { io.err(`usage: devops-operator secret ${sub} <workspace> <name>`); return 2; }
  if (!WS.test(ws) || !ITEM.test(name)) { io.err('workspace: a-z 0-9 -; name: a-z 0-9 . _ - (starting with a letter or digit)'); return 2; }
  if (!writer) { io.err(`no keychain writer for ${platform()} yet`); return 2; }
  const service = `devops-operator/${ws}/${name}`;
  try {
    if (sub === 'rm') {
      await writer.remove(service);
      writeAllow(allow, readAllow(allow).filter((n) => n !== `${ws}/${name}`));
      io.out(`removed ${service}`);
      return 0;
    }
    const stdin = deps.stdin ?? process.stdin;
    const value = flags.has('--stdin') ? await readAll(stdin) : await readHidden(`value for ${service} (not shown): `, io, stdin);
    if (!value) { io.err('empty value, nothing stored'); return 1; }
    await writer.set(service, value);
    writeAllow(allow, [...readAllow(allow), `${ws}/${name}`]);
    io.out(`stored ${service} in the ${writer.name}; the bridge may read it now`);
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  }
}
