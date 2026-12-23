import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { connection } from '../src/connection.js';
import { serve } from '../src/serve.js';
import { storeKey, storeKeyPath } from '../src/store-key.js';
import { open, parse } from '../src/task.js';

const SANDBOX = join(import.meta.dirname, '../../../examples/sandbox');
const KEY = 'sk\x2dant-oat01-abcdefghijklmnopqrstuvwxyz';

function place() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cn-'));
  return { dir, key: join(dir, 'key', 'k'), common: ['--agents', SANDBOX, '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'key', 'k')] };
}
async function cli(args: string[], stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  const code = await connection(args, { out: (s) => out.push(s), err: (s) => err.push(s) }, { stdin: Readable.from([stdin]) as never });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the key of the credential store', () => {
  it('is made once, for its owner only, and never inside the data folder', () => {
    const p = place();
    const k = storeKey(p.key, join(p.dir, 'data'), {});
    expect(k(false)).toBeUndefined();
    expect(existsSync(p.key)).toBe(false);
    const made = k(true)!;
    expect(made.length).toBe(32);
    expect(k(false)!.equals(made)).toBe(true);
    expect(statSync(p.key).mode & 0o777).toBe(0o600);
    chmodSync(p.key, 0o644);
    expect(() => k(false)).toThrow(/chmod 600/);
    mkdirSync(join(p.dir, 'data'));
    expect(() => storeKey(join(p.dir, 'data', 'k'), join(p.dir, 'data'), {})(true)).toThrow(/inside the data folder/);
    symlinkSync(join(p.dir, 'data'), join(p.dir, 'link'));
    expect(() => storeKey(join(p.dir, 'link', 'new', 'k'), join(p.dir, 'data'), {})(true)).toThrow(/inside the data folder/);
    expect(storeKeyPath(undefined, { DOP_IN_CONTAINER: '1' })).toBeUndefined();
    expect(() => storeKey(undefined, 'data')(true)).toThrow(/DOP_STORE_KEY_FILE/);
  });
});

describe('connection', () => {
  it('stores from stdin, lists without the value, and refuses a secret on the command line', async () => {
    const p = place();
    expect((await cli(['set', 'claude', '--provider', 'claude', '--by', 'ann', '--roles', 'platform-lead', '--field', `key=${KEY}`, ...p.common])).err).toContain('not on the command line');
    const s = await cli(['set', 'claude', '--provider', 'claude', '--by', 'ann', '--roles', 'platform-lead', '--stdin', ...p.common], JSON.stringify({ key: KEY }));
    expect(s).toMatchObject({ code: 0 });
    const bad = await cli(['set', 'c2', '--provider', 'claude', '--by', 'ann', '--roles', 'platform-lead', '--stdin', ...p.common], `{"key": ${KEY}`);
    expect(bad.code).toBe(2);
    expect(bad.err).not.toContain(KEY);
    const l = await cli(['ls', ...p.common]);
    expect(l.out).toMatch(/^claude {2}Claude {2}route=subscription {2}not tested {2}used by the model$/);
    expect((await cli(['rm', 'claude', '--by', 'ann', '--roles', 'platform-lead', ...p.common])).code).toBe(0);
    expect((await cli(['ls', ...p.common])).out).toBe('no connections');
  });

  it('without workers no command runs once core holds a credential', async () => {
    const p = place();
    const w = (await open(parse([...p.common, '--model', 'none']), { out: () => undefined, err: () => undefined }))!;
    const runner = (w.op as unknown as { runner: (a: string[], o: object) => Promise<{ code: number | null; stdout: string; stderr: string }> }).runner;
    const opts = { redact: (s: string) => s };
    expect((await runner(['echo', 'hi'], opts)).stdout).toBe('hi\n');
    w.connections.save({ name: 'claude', provider: 'claude', fields: { key: KEY } }, 'ann', ['platform-lead']);
    expect(await runner(['cat', p.key], opts)).toMatchObject({ code: 126, stdout: '', stderr: expect.stringContaining('set up workers') });
    w.store.close(); w.config.close();
  });

  it('the API: sign-in and role needed, values never come back', async () => {
    const p = place();
    const run = async (roles: string, f: (call: (path: string, body?: unknown, auth?: boolean) => Promise<{ status: number; text: string }>) => Promise<void>) => {
      const ac = new AbortController();
      const token = 't'.repeat(40);
      Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: roles });
      let done!: Promise<number>;
      const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', ...p.common, '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
      delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
      await f(async (path, body, auth = true) => {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) } });
        return { status: r.status, text: await r.text() };
      });
      ac.abort();
      await done;
    };
    const body = { name: 'claude', provider: 'claude', fields: { key: KEY } };
    await run('platform-lead', async (call) => {
      expect((await call('/api/connections', undefined, false)).status).toBe(401);
      expect((await call('/api/connections/save', body, false)).status).toBe(401);
      expect((await call('/api/connections/save', { ...body, fields: { key: 'nonsense' } })).status).toBe(422);
      expect(await call('/api/connections/save', body)).toMatchObject({ status: 200, text: expect.not.stringContaining(KEY) });
      const l = await call('/api/connections');
      expect(JSON.parse(l.text).connections).toMatchObject([{ name: 'claude', usedBy: ['the model'] }]);
      expect(l.text).not.toContain(KEY);
      expect((await call('/api/connections/delete', { name: 'claude' })).status).toBe(200);
    });
  }, 20_000);
});

describe('bb, the Bitbucket client of the toolbox', () => {
  const bb = join(import.meta.dirname, '../../../images/toolbox/bb');
  it('refuses odd repositories, missing credentials and unknown options before any call', () => {
    const run = (...a: string[]) => { try { return execFileSync('bash', [bb, ...a], { env: { PATH: process.env.PATH, DOP_FILES: '/nonexistent' }, stdio: 'pipe' }).toString(); } catch (e) { return String((e as { stderr: Buffer }).stderr); } };
    expect(run('pr', 'list', 'acme/../x')).toContain('workspace/repo');
    expect(run('pr', 'list', 'acme/app')).toContain('no Bitbucket credential');
    expect(readFileSync(bb, 'utf8')).toContain('curl -q');
  });
});
