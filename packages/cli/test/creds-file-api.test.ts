/**
 * The encrypted credentials file in a real serve (docs/cli-credentials.md, An encrypted credentials file): core starts
 * locked; the Inbox card and /api/me say so; an API token and an MCP token get 403 for unlock, a person signed in with
 * a code unlocks; the sign-ins become Credentials with source { file, item }; a wrong password counts; Lock now; no
 * value of the file in any answer, the log, the data folder or a backup made while it was unlocked.
 */
import { cpSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { encryptCredsFile, stepAt, totp } from '@devops-operator/core';
import { serve } from '../src/serve.js';
import { run } from '../src/main.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const VALUE = 'ghp\x5fFIXTUREcredsFileApi0000000000000000001';
const PW = 'the password of the fixture';
const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? filesUnder(p) : [p]; });

describe('the credentials file, the API', () => {
  it('locked at start; only a person with a code unlocks; credentials by file; lock now; never a value anywhere', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-creds-file-api-'));
    const agents = join(dir, 'agents'), data = join(dir, 'data');
    cpSync(EXAMPLES, agents, { recursive: true });
    const file = join(dir, 'laptop-creds');
    writeFileSync(file, await encryptCredsFile([{ id: 'i-0123456789', sid: 'gh:github.com:anna-dev', title: 'GitHub anna-dev (gh)', type: 'github-token', credential: 'github-anna-dev', value: VALUE }], PW), { mode: 0o600 });
    const common = ['--agents', agents, '--data', data, '--ws', 'acme'];
    const out: string[] = [];
    const cli = async (args: string[]) => { out.length = 0; expect(await run([...args, ...common], { out: (s) => out.push(s), err: (s) => out.push(s) })).toBe(0); return out.join('\n'); };
    const secret = /secret=([A-Z2-7]+)/.exec(await cli(['api', 'user', 'add', 'anna', '--roles', 'platform-lead']))![1]!;
    const mcp = (await cli(['api', 'token', 'add-mcp', 'bot', '--scopes', 'work:report'])).split('\n')[0]!;
    const token = 'e'.repeat(40);
    const vars = { DOP_CLOUD_POLLER: 'off', DOP_CLI_CREDS: 'off', DOP_TOKEN: token, DOP_TOKEN_NAME: 'ops', DOP_TOKEN_ROLES: 'platform-lead', DOP_CREDS_FILE: file };
    Object.assign(process.env, vars);
    const ac = new AbortController();
    let done!: Promise<number>;
    const logs: string[] = [];
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', ...common, '--store-key', join(dir, 'k'), '--model', 'none'], { out: (s) => logs.push(s), err: (s) => logs.push(s) }, { signal: ac.signal, onListen: r, cloudFetch: offline, cliFetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'anna-dev' }) }) as any }); });
    for (const k of Object.keys(vars)) delete process.env[k];
    const url = `http://127.0.0.1:${port}`;
    const bodies: string[] = [];
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown, as: 'token' | 'mcp' | 'person' = 'person') => {
      const auth = as === 'token' ? { Authorization: `Bearer ${token}` } : as === 'mcp' ? { Authorization: `Bearer ${mcp}` } : { Cookie: cookie };
      const r = await fetch(`${url}${path}`, { method, headers: { 'X-DOP': '1', 'Content-Type': 'application/json', ...auth }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const t = await r.text();
      bodies.push(t);
      return { status: r.status, j: (() => { try { return JSON.parse(t); } catch { return t; } })() as any };
    };
    try {
      const r = await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(secret, stepAt(Date.now())) }) });
      expect(r.status).toBe(200);
      cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
      // locked: /api/me, the Inbox card, the view
      expect((await call('GET', '/api/me')).j.credsFile).toMatchObject({ name: 'laptop-creds', locked: true, count: 1 });
      const ib = (await call('GET', '/api/inbox')).j;
      expect(ib.credsFile).toEqual([expect.objectContaining({ locked: true, name: 'laptop-creds', count: 1, canUnlock: true })]);
      expect(ib.credsFile[0].items).toBeUndefined();
      expect((await call('GET', '/api/inbox', undefined, 'token')).j.credsFile[0].canUnlock).toBe(false);
      // a token and an MCP token never unlock, even with the right password
      expect((await call('POST', '/api/creds-file/unlock', { password: PW }, 'token')).status).toBe(403);
      expect([401, 403]).toContain((await call('POST', '/api/creds-file/unlock', { password: PW }, 'mcp')).status);
      expect((await call('POST', '/api/creds-file/settings', { idleMinutes: 15 }, 'token')).status).toBe(403);
      // a wrong password counts
      const bad = await call('POST', '/api/creds-file/unlock', { password: 'not the password at all' });
      expect(bad.status).toBe(403);
      expect(bad.j.error).toMatch(/4 tries left/);
      expect((await call('POST', '/api/creds-file/unlock', { password: PW })).status).toBe(429); // one try every 2 s
      await new Promise((res) => setTimeout(res, 2100));
      const ok = await call('POST', '/api/creds-file/unlock', { password: PW });
      expect(ok.status).toBe(200);
      expect(ok.j).toMatchObject({ locked: false, count: 1, made: ['github-anna-dev'] });
      expect((await call('GET', '/api/me')).j.credsFile.locked).toBe(false);
      expect((await call('GET', '/api/inbox')).j.credsFile).toEqual([]);
      const res = (await call('GET', '/api/config/resources')).j as any[];
      const cred = res.find((x) => x.kind === 'Credential' && x.name === 'github-anna-dev');
      expect(cred).toBeTruthy();
      // a backup while unlocked: the value is nowhere in it
      const tgz = join(dir, 'b.tar.gz');
      expect(await run(['backup', '--data', data, '--out', tgz], { out: () => undefined, err: () => undefined })).toBe(0);
      const listing = execFileSync('tar', ['-xzOf', tgz], { maxBuffer: 256 * 1024 * 1024 }).toString('latin1');
      expect(listing.includes(VALUE)).toBe(false);
      // Lock now: a token may lock (never unlock)
      expect((await call('POST', '/api/creds-file/lock', {}, 'token')).j.locked).toBe(true);
      expect((await call('GET', '/api/inbox')).j.credsFile[0]).toMatchObject({ locked: true });
      const health = (await call('GET', '/api/health')).j;
      expect(health.credsFile).toMatchObject({ locked: true, name: 'laptop-creds' });
    } finally { ac.abort(); await done; }
    const all = [...bodies, ...logs, ...filesUnder(data).map((f) => readFileSync(f, 'latin1'))].join('\n');
    expect(all.includes(VALUE)).toBe(false);
    expect(all.includes(PW)).toBe(false);
  }, 60_000);
});
