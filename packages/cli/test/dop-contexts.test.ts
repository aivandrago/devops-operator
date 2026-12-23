/**
 * Contexts of the terminal app (docs/tui.md): names for the dops signed in to, as kubectl has them. A config.json of
 * dop 1.2 (no names) keeps working; --context and DOP_CONTEXT pick one for one command.
 */
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredStore, contextNameOf } from '../src/tui/creds.js';
import { contexts, pickUrl, takeContext, use } from '../src/tui/contexts.js';
import { cluster } from '../src/tui/cluster.js';
import { login, logout, whoami } from '../src/tui/login.js';
import { world, type World } from './tui-world.js';

const dirAt = () => join(mkdtempSync(join(tmpdir(), 'dop-ctx-')), 'dop');
const sess = (url: string, name = 'anna') => ({ url, name, device: 'anna-mac', session: 's1', access: 'dopd_secret', refresh: 'dopr_secret', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 });
const capture = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; };

let w: World | undefined;
afterEach(() => { w?.stop(); w = undefined; });

describe('contexts', () => {
  it('names from the address: the host, host-profile for /w/<profile>, a port with a dash', () => {
    expect(contextNameOf('https://dop.example.com')).toBe('dop.example.com');
    expect(contextNameOf('https://dop.example.com/w/hs')).toBe('dop.example.com-hs');
    expect(contextNameOf('http://127.0.0.1:8770')).toBe('127.0.0.1-8770');
  });

  it('a config.json of dop 1.2 without names keeps working; the names are written at the next save', () => {
    const dir = dirAt();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ current: 'https://a.example.com', servers: { 'https://a.example.com': { name: 'anna', device: 'mac', store: 'file' }, 'https://b.example.com/w/hs': { name: 'boris', device: 'mac', store: 'file' } } }));
    writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ 'https://a.example.com': sess('https://a.example.com') }), { mode: 0o600 });
    const c = new CredStore({ dir, keychain: null });
    expect(c.contexts().map((x) => [x.name, x.current])).toEqual([['a.example.com', true], ['b.example.com-hs', false]]);
    expect(c.current()).toBe('https://a.example.com');
    expect(c.load('a.example.com')!.access).toBe('dopd_secret');
    expect(c.resolve('b.example.com-hs')).toBe('https://b.example.com/w/hs');
    c.save(sess('https://c.example.com'), 'prod');
    const cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(Object.values(cfg.servers).map((x: any) => x.context)).toEqual(['a.example.com', 'b.example.com-hs', 'prod']);
    expect(cfg.current).toBe('https://c.example.com');
    expect(JSON.stringify(cfg)).not.toContain('dopd_');
    expect(statSync(join(dir, 'credentials.json')).mode & 0o777).toBe(0o600);
  });

  it('a name stays with its address on a refresh; a name another address has is refused; two hosts alike get -2', () => {
    const c = new CredStore({ dir: dirAt(), keychain: null });
    c.save(sess('https://dop.example.com'), 'prod');
    c.save({ ...sess('https://dop.example.com'), access: 'dopd_new' });
    expect(c.contexts()[0]!.name).toBe('prod');
    expect(() => c.save(sess('https://other.example.com'), 'prod')).toThrow('taken by https://dop.example.com');
    expect(() => c.save(sess('https://other.example.com'), 'no spaces')).toThrow('a context name');
    c.save(sess('https://x.example.com'), 'dop.example.com');
    c.save(sess('https://dop.example.com/w/a'), 'dop.example.com-a');
    c.save(sess('http://dop.example.com'));
    expect(c.contexts().map((x) => x.name)).toEqual(['prod', 'dop.example.com', 'dop.example.com-a', 'dop.example.com-2']);
  });

  it('dop cluster follows the contexts: the current one, --context, --address <context>; an unknown name is refused', async () => {
    const c = new CredStore({ dir: dirAt(), keychain: null });
    c.save(sess('https://a.example.com'), 'a');
    c.save(sess('https://b.example.com'), 'b');
    const asked: string[] = [];
    const fetch = (async (input: string | URL | Request) => { asked.push(new URL(String(input)).origin); return Response.json({ clusters: [] }); }) as typeof globalThis.fetch;
    for (const args of [['list'], ['list', '--context', 'a'], ['list', '--address', 'a']]) {
      const k = capture();
      expect(await cluster(args, { ...k.io, creds: c, fetch, env: {} })).toBe(0);
    }
    expect(asked).toEqual(['https://b.example.com', 'https://a.example.com', 'https://a.example.com']);
    const k = capture();
    expect(await cluster(['list', '--context', 'nope'], { ...k.io, creds: c, fetch, env: {} })).toBe(2);
    expect(k.err.join('\n')).toContain('no context "nope"');
  });

  it('dop use, dop contexts; --context and DOP_CONTEXT pick one; an unknown name is refused', async () => {
    const c = new CredStore({ dir: dirAt(), keychain: null });
    c.save(sess('https://dop.example.com'), 'prod');
    c.save(sess('https://staging.example.com', 'boris'), 'staging');
    expect(c.current()).toBe('https://staging.example.com');
    const u = capture();
    expect(await use(['prod'], { ...u.io, creds: c })).toBe(0);
    expect(u.out[0]).toBe('now using prod: https://dop.example.com as anna');
    expect(c.current()).toBe('https://dop.example.com');
    const bad = capture();
    expect(await use(['nope'], { ...bad.io, creds: c })).toBe(1);
    expect(bad.err[0]).toContain('no context "nope": prod, staging');
    const l = capture();
    expect(await contexts([], { ...l.io, creds: c })).toBe(0);
    expect(l.out).toEqual([
      '   NAME     ADDRESS                      PERSON  DEVICE    KEPT IN',
      '*  prod     https://dop.example.com      anna    anna-mac  file (600)',
      '   staging  https://staging.example.com  boris   anna-mac  file (600)',
    ]);
    expect(takeContext(['--screen', 'tasks', '--context', 'staging'])).toEqual({ args: ['--screen', 'tasks'], context: 'staging' });
    expect(takeContext(['--context=prod']).context).toBe('prod');
    expect(takeContext(['--context']).error).toContain('needs a name');
    expect(pickUrl(c, { env: {} })).toBe('https://dop.example.com');
    expect(pickUrl(c, { context: 'staging', env: {} })).toBe('https://staging.example.com');
    expect(pickUrl(c, { env: { DOP_CONTEXT: 'staging' } })).toBe('https://staging.example.com');
    expect(pickUrl(c, { arg: 'prod', context: 'staging', env: {} })).toBe('https://dop.example.com');
    expect(pickUrl(c, { arg: 'https://new.example.com', env: {} })).toBe('https://new.example.com');
    expect(() => pickUrl(c, { context: 'nope', env: {} })).toThrow('no context "nope"');
    const empty = capture();
    expect(await contexts([], { ...empty.io, creds: new CredStore({ dir: dirAt(), keychain: null }) })).toBe(0);
    expect(empty.out[0]).toContain('dop login');
  });

  it('dop login --name against a test dop: the context is named and current; whoami --context; logout by name forgets it', async () => {
    w = await world();
    const creds = new CredStore({ dir: dirAt(), keychain: null });
    creds.save(sess('https://other.example.com'), 'other');
    const c = capture();
    const code = await login([w.base, '--name', 'local', '--device', 'anna laptop'], { ...c.io, creds, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
      openUrl: (u) => { void (async () => { const ck = await w!.signIn('anna'); await w!.call('POST', '/api/device/approve', { cookie: ck, body: { code: u.split('#device/')[1] } }); })(); } });
    expect(c.err).toEqual([]);
    expect(code).toBe(0);
    expect(c.out.at(-1)).toContain('Context local, now the current one');
    expect(creds.contexts().map((x) => [x.name, x.current])).toEqual([['other', false], ['local', true]]);
    // a name another address has is refused before anything is asked
    const taken = capture();
    expect(await login([w.base, '--name', 'other'], { ...taken.io, creds })).toBe(2);
    expect(taken.err[0]).toContain('taken by https://other.example.com');
    creds.use('other');
    const who = capture();
    expect(await whoami(['--context', 'local'], { ...who.io, creds })).toBe(0);
    expect(who.out[0]).toContain('(context local)');
    const who2 = capture();
    expect(await whoami(['local'], { ...who2.io, creds })).toBe(0);
    expect(who2.out[0]).toContain('anna (platform-lead)');
    const lo = capture();
    expect(await logout(['local'], { ...lo.io, creds })).toBe(0);
    expect(lo.out[0]).toContain('signed out of');
    expect(creds.contexts().map((x) => x.name)).toEqual(['other']);
    expect(creds.current()).toBe('https://other.example.com');
  }, 30_000);
});
