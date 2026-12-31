/** Commands beside a running core with the embedded store: core runs them on the profile it has open (core-door.ts). */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadKurwa } from '@devops-operator/state';

const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const EXAMPLES = fileURLToPath(new URL('../../../examples/agents', import.meta.url));
const able = (() => { try { return !!process.env.DOP_KURWA_ADDON && !!loadKurwa().Store.backup && existsSync(MAIN); } catch { return false; } })();
const SECRET = 'fixture-not-a-real-value-0123456789';

describe.skipIf(!able)('commands beside a running core with the embedded store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dop-bc-'));
  const data = join(dir, 'data');
  const agents = join(dir, 'agents');
  const env = { ...process.env, DOP_STORE: 'kurwa-embedded', DOP_BACKUP_DIR: join(dir, 'b'), DOP_STORE_KEY_FILE: join(dir, 'k'), DOP_TOKEN: 'a'.repeat(40), HOME: dir };
  const common = ['--agents', agents, '--data', data, '--ws', 'acme'];
  let core: ChildProcess;
  let log = '';
  let url = '';
  // every command is a process of its own, as at a terminal
  const dop = (args: string[], stdin?: string) => new Promise<{ code: number; out: string; err: string }>((done) => {
    const p = spawn(process.execPath, [MAIN, ...args], { env, cwd: dir });
    let out = '', err = '';
    p.stdout.on('data', (b) => { out += String(b); }); p.stderr.on('data', (b) => { err += String(b); });
    p.stdin.end(stdin ?? '');
    p.on('close', (code) => done({ code: code ?? -1, out, err }));
  });
  const get = async (path: string) => (await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${env.DOP_TOKEN}` } })).json() as Promise<Record<string, unknown>>;

  beforeAll(async () => {
    mkdirSync(data);
    cpSync(EXAMPLES, agents, { recursive: true });
    core = spawn(process.execPath, [MAIN, 'server', 'serve', '--listen', '127.0.0.1:0', '--every', '60m', '--model', 'none', '--agents', agents, '--data', data, '--ws', 'acme'], { env, cwd: dir });
    core.stdout!.on('data', (b) => { log += String(b); }); core.stderr!.on('data', (b) => { log += String(b); });
    for (let i = 0; i < 400 && !(/API on http/.test(log) && existsSync(join(data, '.core.sock'))); i++) await new Promise((r) => setTimeout(r, 50));
    url = /API on (http:\/\/[\d.:]+)/.exec(log)?.[1] ?? '';
    expect(url, log).not.toBe('');
  }, 30_000);
  afterAll(async () => {
    if (core && core.exitCode === null) { const end = new Promise((r) => core.once('exit', r)); core.kill('SIGTERM'); await end; }
    rmSync(dir, { recursive: true, force: true });
  });

  it('config apply: the file is read at the terminal, core saves it and it is in force at once', async () => {
    const before = await dop(['admin', 'config', 'show', 'Source/skt-staging', ...common]);
    expect(before, before.err).toMatchObject({ code: 0 });
    // a relative path, and a folder core does not know
    mkdirSync(join(dir, 'mine'));
    writeFileSync(join(dir, 'mine', 'm.yaml'), readFileSync(join(EXAMPLES, 'models.yaml'), 'utf8').split(/^---\s*$/m).find((d) => d.includes('name: opus-plan'))!.replace('name: opus-plan', 'name: beside'));
    const dry = await dop(['admin', 'config', 'apply', '-f', 'mine/m.yaml', '--dry-run', ...common]);
    expect(dry.out + dry.err).toMatch(/ModelConfig\/beside: new/);
    const r = await dop(['admin', 'config', 'apply', '-f', 'mine/m.yaml', '--by', 'dana', '--why', 'try', ...common]);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toMatch(/ModelConfig\/beside: v\d+ in force/);
    expect((await dop(['admin', 'config', 'ls', ...common])).out).toContain('ModelConfig/beside');
    expect(JSON.stringify(await get('/api/config/resources'))).toContain('beside');
    const gone = await dop(['admin', 'config', 'delete', 'ModelConfig/beside', '--by', 'dana', ...common]);
    expect(gone, gone.err).toMatchObject({ code: 0 });
    expect((await dop(['admin', 'config', 'apply', '-f', 'nowhere.yaml', '--by', 'dana', ...common]))).toMatchObject({ code: 1 });
  }, 60_000);

  it('connection set: the secret goes along, is stored encrypted and shown nowhere', async () => {
    const r = await dop(['connection', 'set', 'mygit', '--provider', 'github', '--by', 'dana', '--roles', 'platform-lead', '--stdin', ...common], JSON.stringify({ token: SECRET }));
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('mygit stored, encrypted');
    const l = await dop(['connection', 'ls', ...common]);
    expect(l.out).toContain('mygit');
    expect(r.out + r.err + l.out + l.err + log).not.toContain(SECRET);
    expect((await dop(['connection', 'rm', 'mygit', '--by', 'dana', '--roles', 'platform-lead', ...common])).out).toContain('mygit deleted');
  }, 60_000);

  it('task new: core takes it in; a key taken before is refused', async () => {
    const r = await dop(['task', 'new', 'OPS-77', 'Disk is full on db-1', '--requester', 'dana', ...common]);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('OPS-77: queued');
    expect(JSON.stringify(await get('/api/tasks'))).toContain('OPS-77');
    expect((await dop(['task', 'new', 'OPS-77', 'again', ...common])).err).toContain('taken before');
    expect((await dop(['task', 'list', ...common])).out).toContain('OPS-77');
  }, 60_000);

  it('operators and findings; a profile core does not run is said', async () => {
    const off = await dop(['operators', 'off', 'Source/skt-staging', '--by', 'dana', ...common]);
    expect(off, off.err).toMatchObject({ code: 0 });
    expect((await dop(['operators', 'ls', ...common])).out).toMatch(/off +Source\/skt-staging/);
    expect(await dop(['findings', '--scan', ...common])).toMatchObject({ code: 0 });
    const no = await dop(['admin', 'config', 'ls', '--data', data, '--agents', agents, '--ws', 'nobody']);
    expect(no.code).toBe(2);
    expect(no.err).toContain('"nobody" does not run in this core (it runs acme)');
  }, 60_000);

  it('core stopped: the same command works on the store itself, and what core saved is there', async () => {
    const end = new Promise((r) => core.once('exit', r)); core.kill('SIGTERM'); await end;
    const r = await dop(['task', 'show', 'OPS-77', ...common]);
    expect(r.out).toContain('Disk is full on db-1');
    const c = await dop(['connection', 'set', 'mygit', '--provider', 'github', '--by', 'dana', '--roles', 'platform-lead', '--stdin', ...common], JSON.stringify({ token: SECRET }));
    expect(c, c.err).toMatchObject({ code: 0 });
  }, 60_000);
});
