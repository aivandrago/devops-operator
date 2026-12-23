/**
 * The terminal client (dop login, dop tui): its parts, the device sign-in against a test dop, the app driven by keys
 * in-process and in a pseudo-terminal (the built `dop` script under `script`), and the refusals.
 * DOP_TUI_SHOTS=<dir> with DOP_PLAYWRIGHT also writes screenshots (text, HTML and PNG) of each screen.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { KeyReader } from '../src/tui/keys.js';
import { Screen, asciify, colorDepth, fit, glyphsOf, meter, paint, segments, spark, themeOf, to256, width, wrap, clean } from '../src/tui/term.js';
import { CredStore, normUrl } from '../src/tui/creds.js';
import { Remote, SignInNeeded } from '../src/tui/remote.js';
import { login, logout, whoami } from '../src/tui/login.js';
import { App, NEED_KINDS, QUICK_HOLD_MS, feedState, needOf, quickLeft, quickOrder, tierChip, touched, type QuickQ, type ScreenId } from '../src/tui/app.js';
import { openWorkspaceState } from '@devops-operator/state';
import { dop } from '../src/dop.js';
import { Vt, sample, until, world, type Sample, type World } from './tui-world.js';

const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

describe('terminal parts', () => {
  it('keys: arrows, pages, Enter, Esc, Backspace, Ctrl-C, UTF-8, a paste, a sequence split across reads', () => {
    const k = new KeyReader();
    expect(k.feed('\x1b[A\x1b[B\x1bOC\x1b[5~\x1b[6~\r\x7f\x03\tjé')).toEqual([{ name: 'up' }, { name: 'down' }, { name: 'right' }, { name: 'pgup' }, { name: 'pgdn' }, { name: 'enter' }, { name: 'backspace' }, { name: 'ctrl-c' }, { name: 'tab' }, { name: 'char', ch: 'j' }, { name: 'char', ch: 'é' }]);
    expect(k.feed('\x1b[')).toEqual([]);
    expect(k.waiting).toBe(true);
    expect(k.feed('6~')).toEqual([{ name: 'pgdn' }]);
    expect(k.feed('\x1b')).toEqual([]);
    expect(k.flush()).toEqual([{ name: 'esc' }]);
    expect(k.feed('\x1b[200~12 34\x1b[201~')).toEqual([{ name: 'paste', text: '12 34' }]);
    expect(k.feed('\x1b[Z')).toEqual([{ name: 'backtab' }]);
  });

  it('width and fit: wide characters, escape codes not counted, cut with …, padded', () => {
    expect(width('abc')).toBe(3);
    expect(width('\x1b[31mabc\x1b[39m')).toBe(3);
    expect(width('日本')).toBe(4);
    expect(strip(fit('hello world', 8))).toBe('hello w…');
    expect(strip(fit('hi', 5))).toBe('hi   ');
    expect(width(fit('\x1b[1m日本語テキスト\x1b[22m', 7))).toBe(7);
    expect(wrap('one two three four', 9)).toEqual(['one two', 'three', 'four']);
    expect(clean('a\x1b[2Jb\x07c\u009bd')).toBe('abcd');
  });

  it('colours: depth from the environment, the Nordic palette in truecolor, 256 and 16, none with NO_COLOR', () => {
    expect(colorDepth({ COLORTERM: 'truecolor', TERM: 'xterm' })).toBe(24);
    expect(colorDepth({ TERM: 'xterm-256color' })).toBe(256);
    expect(colorDepth({ TERM: 'xterm' })).toBe(16);
    expect(colorDepth({ TERM: 'xterm-256color', NO_COLOR: '1' })).toBe(0);
    expect(colorDepth({ TERM: 'xterm', DOP_COLOR: '256' })).toBe(256);
    expect(colorDepth({ TERM_PROGRAM: 'iTerm.app', TERM: 'xterm-256color' })).toBe(24);
    expect(themeOf({ COLORFGBG: '15;0' })).toBe('dark');
    expect(themeOf({ COLORFGBG: '0;15' })).toBe('light');
    expect(themeOf({ DOP_THEME: 'light' })).toBe('light');
    expect(themeOf({})).toBe('auto');
    expect(paint(24, 'dark').fg('ok', 'x')).toBe('\x1b[38;2;179;203;169mx\x1b[39m');
    expect(paint(256, 'light').fg('pri', 'x')).toBe(`\x1b[38;5;${to256('#3d5a80')}mx\x1b[39m`);
    expect(paint(16, 'auto').fg('bad', 'x')).toBe('\x1b[31mx\x1b[39m');
    expect(paint(0, 'auto').fg('bad', 'x')).toBe('x');
    expect(to256('#000000')).toBe(16);
    expect(to256('#ffffff')).toBe(231);
  });

  it('the screen rewrites only the lines that changed (a slow link carries little)', () => {
    let w = '';
    const s = new Screen({ columns: 40, rows: 10, write: (x: string) => { w += x; } });
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    expect(s.draw(lines)).toBeGreaterThan(300);
    w = '';
    expect(s.draw(lines)).toBe(0);
    lines[3] = 'changed';
    const n = s.draw(lines);
    expect(n).toBeLessThan(60);
    expect(w).toContain('\x1b[4;1H');
    expect(w).not.toContain('line 2');
  });

  it('bars: eighths of a column, ASCII [##..]; segments sized by count; sparklines; glyphs from the locale and colours', () => {
    expect(meter(0.5, 12, 'utf')).toEqual({ fill: '██████', rest: '░░░░░░' });
    expect(meter(0.76, 12, 'utf')).toEqual({ fill: '█████████▏', rest: '░░' });
    expect(meter(1.4, 4, 'utf')).toEqual({ fill: '████', rest: '' });
    expect(meter(0, 4, 'utf')).toEqual({ fill: '', rest: '░░░░' });
    expect(meter(0.001, 4, 'utf').fill).toBe('▏');
    expect(meter(0.5, 12, 'ascii')).toEqual({ fill: '[#####', rest: '.....]' });
    expect(meter(0, 6, 'ascii')).toEqual({ fill: '[', rest: '....]' });
    expect(segments([{ n: 4, ch: '█' }, { n: 1, ch: '░' }, { n: 1, ch: '▓' }], 12)).toEqual(['████████', '░░', '▓▓']);
    expect(segments([{ n: 10, ch: '#' }, { n: 0, ch: '-' }, { n: 1, ch: '!' }], 10)).toEqual(['#########', '', '!']);
    expect(segments([{ n: 100, ch: '#' }, { n: 1, ch: '-' }, { n: 1, ch: '!' }], 3).map((x) => x.length)).toEqual([1, 1, 1]);
    expect(segments([{ n: 0, ch: '#' }], 5)).toEqual(['']);
    expect(spark([0, 1, 2, 4, 8], 'utf').join('')).toBe('▁▂▃▅█');
    expect(spark([0, 1, 2, 4, 8], 'ascii').join('')).toBe('_.:=#');
    expect(glyphsOf({ LANG: 'C', TERM: 'xterm-256color' })).toEqual({ text: 'ascii', bars: 'ascii' });
    expect(glyphsOf({ LANG: 'en_US.UTF-8', TERM: 'xterm' })).toEqual({ text: 'utf', bars: 'ascii' });
    expect(glyphsOf({ LANG: 'en_US.UTF-8', TERM: 'xterm-256color' })).toEqual({ text: 'utf', bars: 'utf' });
    expect(glyphsOf({ LC_ALL: 'C.UTF-8', LANG: 'C', TERM: 'xterm-256color' })).toEqual({ text: 'utf', bars: 'utf' });
    expect(glyphsOf({ TERM: 'linux', LANG: 'en_US.UTF-8' })).toEqual({ text: 'utf', bars: 'ascii' });
    expect(glyphsOf({ DOP_ASCII: '1', TERM: 'xterm-256color' })).toEqual({ text: 'ascii', bars: 'ascii' });
    expect(glyphsOf({ DOP_ASCII: '0', LANG: 'C', TERM: 'xterm' })).toEqual({ text: 'utf', bars: 'utf' });
    expect(asciify('● ok · 3 → ▸ é 日')).toBe('* ok | 3 > > e ??');
    expect(width(asciify('╭─ … ─╮'))).toBe(width('╭─ … ─╮'));
  });

  it('feeds: the same states as the dashboard; the tier and environment as one chip, production in lingonberry', () => {
    const now = 10 * 3_600_000;
    expect(feedState(undefined, null, now)).toBe('failing');
    expect(feedState({ enabled: false }, null, now)).toBe('never');
    expect(feedState({ enabled: false }, { last: { at: 1, ok: true } }, now)).toBe('paused');
    expect(feedState({ enabled: true }, { on: true, last: { at: now, ok: false } }, now)).toBe('failing');
    expect(feedState({ enabled: true }, null, now)).toBe('silent');
    expect(feedState({ enabled: true }, { on: true, warn: true, last: { at: now, ok: true } }, now)).toBe('silent');
    expect(feedState({ enabled: true }, { on: true, everyMs: 60_000, last: { at: now - 3_600_000, ok: true } }, now)).toBe('silent');
    expect(feedState({ enabled: true }, { on: true, everyMs: 60_000, last: { at: now - 60_000, ok: true } }, now)).toBe('flowing');
    expect(tierChip('W1', 'staging')).toEqual({ text: 'W1 · staging', role: 'pri' });
    expect(tierChip('W1', 'production')).toEqual({ text: 'W1 · production', role: 'bad' });
    expect(tierChip('W2', undefined)).toEqual({ text: 'W2', role: 'pri' });
  });

  it('which screens an audit row changes', () => {
    expect(touched('decision.answered')).toEqual(['audit', 'inbox']);
    expect(touched('task.state')).toEqual(expect.arrayContaining(['inbox', 'tasks']));
    expect(touched('config.proposed')).toEqual(expect.arrayContaining(['proposals', 'sources']));
    expect(touched('work.reported')).toContain('dev');
    expect(touched('knowledge.quick.answer')).toEqual(['audit', 'knowledge', 'inbox']);
  });

  it('what needs you: the same list as the dashboard (NEED_KINDS), the quick questions count as one', () => {
    expect(NEED_KINDS.map(([k]) => k)).toEqual(['decisions', 'knowledge', 'approvals', 'ssh', 'issues', 'sql', 'profiles', 'config', 'blocked', 'outbox', 'workyou']);
    expect(needOf({})).toBe(0);
    // a work item counts only while it waits on something not listed on its own; a stale or covered one never
    const wk = (needsOwner: string, covered?: boolean) => ({ status: 'waiting-owner', needsOwner, ...(covered ? { covered } : {}) });
    expect(needOf({ work: { active: [wk('actionable'), wk('actionable', true), wk('stale'), { status: 'running' }] } })).toBe(1);
    expect(needOf({ knowledgeQuick: 6 })).toBe(1);
    expect(needOf({ decisions: [1, 2], approvals: [1], knowledgeQuick: 3, sshCommands: [1], issues: [1], sql: [1], profiles: 2, config: [1], blocked: [1], outbox: [1], asks: [1, 2] })).toBe(2 + 1 + 1 + 1 + 1 + 1 + 2 + 1 + 1 + 3);
  });

  it('quick answers: the answers in key order (skip and edit last), the time left; the hold is 10 s as in the dashboard', () => {
    const q = { answers: [{ id: 'edit', label: 'Edit…', action: 'edit' }, { id: 'accept', label: 'Yes', action: 'accept', recommended: true }, { id: 'skip', label: 'Not sure — skip', action: 'snooze' }, { id: 'reject', label: 'No', action: 'reject' }] } as QuickQ;
    expect(quickOrder(q).map((a) => a.id)).toEqual(['accept', 'reject', 'edit', 'skip']);
    expect(quickLeft(0)).toBe('');
    expect(quickLeft(3)).toBe('under a minute left');
    expect(quickLeft(21, 8)).toBe('about 3 min left');
    expect(QUICK_HOLD_MS).toBe(10_000);
  });

  it('a session signed in at /w/<name>: another profile is <origin>/w/<other>, not nested', () => {
    const c = credsAt();
    c.save({ url: 'https://dop.example.com/w/hs', name: 'anna', device: 'mac', session: 's', access: 'a', refresh: 'r', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 });
    const r = new Remote({ url: 'https://dop.example.com/w/hs', creds: c });
    expect(r.base).toBe('https://dop.example.com/w/hs');
    r.prefix = '/w/globex';
    expect(r.base).toBe('https://dop.example.com/w/globex');
    const c2 = credsAt();
    c2.save({ url: 'https://dop.example.com', name: 'anna', device: 'mac', session: 's', access: 'a', refresh: 'r', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 });
    const r2 = new Remote({ url: 'https://dop.example.com', creds: c2 });
    r2.prefix = '/w/globex';
    expect(r2.base).toBe('https://dop.example.com/w/globex');
  });

  it('the store: a 600 file in a 700 folder (no Keychain here); the address is normalised; config.json has no secret', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-creds-')), 'dop');
    const c = new CredStore({ dir, keychain: null });
    expect(c.where).toBe('file');
    expect(normUrl('dop.example.com/')).toBe('https://dop.example.com');
    expect(normUrl('https://dop.example.com/w/acme/#inbox')).toBe('https://dop.example.com/w/acme');
    expect(() => normUrl('https://u:p@dop.example.com')).toThrow('without a user name');
    c.save({ url: 'https://dop.example.com/', name: 'anna', device: 'mac', session: 'abc', access: 'dopd_secret', refresh: 'dopr_secret', accessUntil: 1, refreshUntil: 2 });
    expect(statSync(join(dir, 'credentials.json')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).not.toContain('dopd_');
    expect(c.current()).toBe('https://dop.example.com');
    expect(c.load('dop.example.com')!.refresh).toBe('dopr_secret');
    c.remove('https://dop.example.com');
    expect(c.load('https://dop.example.com')).toBeUndefined();
  });

  it('the store: a Keychain gets the session, the file never; a Keychain that refuses falls back to the file', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-creds-')), 'dop');
    const kept = new Map<string, string>();
    const kc = { get: (a: string) => kept.get(a), set: (a: string, s: string) => { kept.set(a, Buffer.from(s).toString('base64')); }, remove: (a: string) => { kept.delete(a); } };
    const c = new CredStore({ dir, keychain: kc });
    c.save({ url: 'https://d.example.com', name: 'anna', device: 'mac', session: 's', access: 'dopd_x', refresh: 'dopr_x', accessUntil: 1, refreshUntil: 2 });
    expect(existsSync(join(dir, 'credentials.json'))).toBe(false);
    expect(c.load('https://d.example.com')!.access).toBe('dopd_x');
    const warned: string[] = [];
    const bad = new CredStore({ dir, keychain: { ...kc, set: () => { throw new Error('locked'); } } });
    bad.warn = (s) => warned.push(s);
    bad.save({ url: 'https://e.example.com', name: 'anna', device: 'mac', session: 's', access: 'dopd_y', refresh: 'dopr_y', accessUntil: 1, refreshUntil: 2 });
    expect(warned[0]).toContain('locked');
    expect(bad.load('https://e.example.com')!.access).toBe('dopd_y');
  });
});

// ---------------------------------------------------------------- against a test dop
let w: World | undefined;
afterEach(() => { w?.stop(); w = undefined; });

const credsAt = () => new CredStore({ dir: join(mkdtempSync(join(tmpdir(), 'dop-cfg-')), 'dop'), keychain: null });
const capture = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; };

async function signedIn(name = 'anna', world_ = w!) {
  const creds = credsAt();
  const t = await world_.device(name);
  creds.save({ ...t, url: world_.base });
  return creds;
}

describe('dop login: the device sign-in', () => {
  it('shows the code and the address, the person confirms in the dashboard, the session is kept; whoami; logout ends it', async () => {
    w = await world();
    const creds = credsAt();
    const c = capture();
    let opened = '';
    const code = await login([w.base, '--device', 'anna laptop'], { ...c.io, creds, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
      openUrl: (u) => { opened = u; void (async () => { const ck = await w!.signIn('anna'); await w!.call('POST', '/api/device/approve', { cookie: ck, body: { code: u.split('#device/')[1] } }); })(); } });
    expect(c.err).toEqual([]);
    expect(code).toBe(0);
    expect(opened).toMatch(new RegExp(`^${w.base}/#device/[A-Z]{4}-[A-Z]{4}$`));
    expect(c.out[0]).toContain(opened.split('#device/')[1]);
    expect(c.out.at(-1)).toContain('Signed in to');
    const s = creds.load(w.base)!;
    expect(s).toMatchObject({ name: 'anna', device: 'anna laptop' });
    const who = capture();
    expect(await whoami([], { ...who.io, creds })).toBe(0);
    expect(who.out[0]).toContain('anna (platform-lead)');
    expect((await w.call('GET', '/api/me', { token: s.access })).status).toBe(200);
    const lo = capture();
    expect(await logout([], { ...lo.io, creds })).toBe(0);
    expect((await w.call('GET', '/api/me', { token: s.access })).status).toBe(401);
    expect(creds.load(w.base)).toBeUndefined();
  });

  it('takes no token, and no plain http to another machine', async () => {
    const c = capture();
    expect(await login(['https://dop.example.com', '--token', 'dop_x'], c.io)).toBe(2);
    expect(c.err[0]).toContain('takes no token');
    expect(await login(['http://dop.example.com'], c.io)).toBe(2);
    expect(c.err[1]).toContain('use https');
  });

  it('denied: the terminal says so', async () => {
    w = await world();
    const creds = credsAt();
    const c = capture();
    let first = true;
    const code = await login([w.base, '--no-browser'], { ...c.io, creds,
      sleep: async () => { if (first) { first = false; const ck = await w!.signIn('anna'); const ucode = /#device\/([A-Z-]+)/.exec(c.out.join('\n'))![1]; await w!.call('POST', '/api/device/deny', { cookie: ck, body: { code: ucode } }); } } });
    expect(code).toBe(1);
    expect(c.err[0]).toContain('denied');
    expect(creds.load(w.base)).toBeUndefined();
  });

  it('expired: the terminal says so', async () => {
    const creds = credsAt();
    const c = capture();
    let t = 0;
    const fetch = (async (url: string) => new Response(JSON.stringify(String(url).endsWith('/start') ? { deviceCode: 'dopc_x', userCode: 'BCDF-GHJK', expiresIn: 600, interval: 5 } : { status: 'expired' }), { status: 200 })) as unknown as typeof globalThis.fetch;
    expect(await login(['https://dop.example.com', '--no-browser'], { ...c.io, creds, fetch, sleep: async () => { t += 5000; }, now: () => t })).toBe(1);
    expect(c.err[0]).toContain('ended before it was confirmed');
  });

  it('a refresh when the access token ends; a revoked session asks to sign in again', async () => {
    w = await world();
    const creds = await signedIn();
    const s = creds.load(w.base)!;
    creds.save({ ...s, accessUntil: 0 });
    const r = new Remote({ url: w.base, creds });
    expect((await r.call('GET', '/api/me')).name).toBe('anna');
    expect(creds.load(w.base)!.refresh).not.toBe(s.refresh);
    // two calls at once refresh once (two refreshes would end the session as a stolen token)
    creds.save({ ...creds.load(w.base)!, accessUntil: 0 });
    const r2 = new Remote({ url: w.base, creds });
    await Promise.all([r2.call('GET', '/api/me'), r2.call('GET', '/api/inbox'), r2.call('GET', '/api/tasks')]);
    const ck = await w.signIn('anna');
    await w.call('POST', `/api/devices/${s.session}/revoke`, { cookie: ck, body: {} });
    await expect(new Remote({ url: w.base, creds }).call('GET', '/api/me')).rejects.toBeInstanceOf(SignInNeeded);
  });
});

// ---------------------------------------------------------------- the app, in-process
function term(cols = 110, rows = 32) {
  const vt = new Vt(cols, rows);
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
  const output = { columns: cols, rows, write: (s: string) => { vt.write(s); return true; }, on: () => undefined, off: () => undefined };
  return { vt, input, output, keys: async (s: string) => { input.write(s); await new Promise((r) => setTimeout(r, 120)); } };
}

async function app(creds: CredStore, start?: ScreenId, env: NodeJS.ProcessEnv = { TERM: 'xterm-256color', COLORTERM: 'truecolor' }) {
  const t = term();
  const a = new App({ remote: new Remote({ url: w!.base, creds }), input: t.input, output: t.output, env, ...(start ? { start } : {}) });
  const done = a.run();
  const see = (s: string | RegExp, ms = 8000) => until(() => (typeof s === 'string' ? t.vt.text().includes(s) : s.test(t.vt.text())), ms, `"${s}" on the screen:\n${t.vt.text()}`);
  return { ...t, a, done, see };
}

describe('dop tui: the screens, driven by keys', () => {
  it('Inbox: a decision answered with its option counts as the person; then the answer is changed', async () => {
    w = await world();
    const id = await w.ask({ title: 'Which region first', question: 'Where do we start the rollout?', options: [{ label: 'eu-west', recommended: true }, { label: 'us-east' }], urgency: 'high' });
    const creds = await signedIn();
    const x = await app(creds);
    await x.see('Which region first');
    await x.see('Needs your decision');
    await x.see(/\d+ needs? you →/);
    await x.keys('\r');
    await x.see('Where do we start the rollout?');
    await x.see('1 eu-west');
    await x.keys('1');
    await x.see('Note (optional)');
    await x.keys('\r');
    await x.see(`#${id} answered: eu-west`);
    const d = (await w.call('GET', `/api/decisions/${id}`, { token: creds.load(w.base)!.access })).json;
    expect(d).toMatchObject({ status: 'answered', answeredBy: 'anna', chosen: 'eu-west' });
    await x.see('Answered by anna');
    await x.keys('c');
    await x.see('Change the answer');
    await x.keys('\x1b[B');
    await x.keys('the US team is ready\r');
    await x.see(`#${id} changed: us-east`);
    expect((await w.call('GET', `/api/decisions/${id}`, { token: creds.load(w.base)!.access })).json).toMatchObject({ chosen: 'us-east', revision: 2 });
    await x.keys('q');
    expect(await x.done).toBe(0);
  }, 30_000);

  it('Proposals: your own W1 change waits for a second person; the TUI does not send it', async () => {
    w = await world({ people: ['anna', 'boris'] });
    const creds = await signedIn();
    const ck = await w.signIn('anna');
    const p = await w.call('POST', '/api/settings/operators/Source/alert-prom-staging', { cookie: ck, body: { on: true, why: 'try it' } });
    expect(p.json.status).toBe('proposed');
    const x = await app(creds, 'proposals');
    await x.see('alert-prom-staging');
    await x.see('yours');
    await x.keys('\r');
    await x.see('a approve my own (solo owner)');
    await x.keys('a');
    await x.see('a second person approves it');
    expect((await w.call('GET', '/api/config/proposals', { cookie: ck })).json).toHaveLength(1);
    // boris, in his own terminal, approves it as the second person
    const bc = await signedIn('boris');
    const y = await app(bc, 'proposals');
    await y.see('alert-prom-staging');
    await y.keys('\r');
    // the detail loads over the network: a key sent before it is drawn would go to the list
    await y.see('W1: a second person (you may)');
    await y.keys('a');
    await y.see('W1: you approve it as the second person');
    await y.keys('\r');
    await y.see('is in force');
    expect((await w.call('GET', '/api/config/proposals', { cookie: ck })).json).toHaveLength(0);
    await x.keys('q'); await y.keys('q');
    await Promise.all([x.done, y.done]);
  }, 30_000);

  it('Proposals: the solo owner approves their own with the typed name and a fresh code; a wrong code is refused', async () => {
    w = await world({ owner: 'anna' });
    const creds = await signedIn();
    const ck = await w.signIn('anna');
    await w.call('POST', '/api/settings/operators/Source/alert-prom-staging', { cookie: ck, body: { on: true, why: 'try it' } });
    const x = await app(creds, 'proposals');
    await x.see('alert-prom-staging');
    await x.keys('\r');
    await x.see('a approve my own (solo owner)');
    // the diff is drawn as lines, not as "[object Object]"
    expect(x.vt.text()).not.toContain('[object Object]');
    await x.see('+ ');
    await x.keys('a');
    await x.see('Type alert-prom-staging');
    await x.keys('alert-prom-staging\r123456\r');
    await x.see('wrong one-time code');
    expect((await w.call('GET', '/api/config/proposals', { cookie: ck })).json).toHaveLength(1);
    await x.keys('\x7f'.repeat(6) + w.code('anna') + '\r');
    await x.see('self-approved, solo owner');
    expect((await w.call('GET', '/api/config/proposals', { cookie: ck })).json).toHaveLength(0);
    await x.keys('q');
    await x.done;
  }, 30_000);

  it('Tasks, Sources, Fleet, Audit, search and help; live audit rows; a revoked terminal is told to sign in', async () => {
    w = await world();
    const creds = await signedIn();
    // a helper reports its work; the board shows it, with its links
    const rpc = await fetch(`${w.base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${w.mcpToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'work_start', arguments: { title: 'Rotate the ingress certificates', product: 'edge', links: [{ url: 'https://git.example.com/pr/12', kind: 'pr' }] } } }) });
    expect(rpc.status).toBe(200);
    const x = await app(creds, 'dev');
    await x.see('Rotate the ingress certificates');
    await x.keys('\r');
    await x.see('https://git.example.com/pr/12');
    await x.see('mcp:helper');
    await x.keys('\x1b');
    await x.keys('3');
    await x.see('PLAT-7');
    await x.keys('\r');
    await x.see('── log');
    await x.keys('\x1b');
    await x.keys('4');
    await x.see('Operators and alerts');
    await x.keys('5');
    await x.see(/clusters\s+servers\s+findings/);
    await x.keys('\t');
    await x.keys('7');
    await x.see('device.signin');
    await x.keys('/');
    await x.keys('signin');
    await x.see('/signin');
    await x.keys('\x1b');
    await x.keys('?');
    await x.see('Keys');
    // the help is taller than the screen: Space scrolls it, Esc closes it
    await x.keys(' ');
    await x.see('Knowledge (8): quick answers');
    await x.keys('\x1b');
    // a row written now arrives over the event stream
    const ck = await w.signIn('anna');
    await x.see('api.signin', 6000);
    await w.call('POST', `/api/devices/${creds.load(w.base)!.session}/revoke`, { cookie: ck, body: {} });
    await x.keys('3');
    await x.keys('r');
    await x.see('dop login', 10_000);
    await x.keys('q');
    await x.done;
  }, 40_000);
});

describe('dop tui: approvals and the kill switch against a test dop (the server\'s rules stand)', () => {
  it('an approval: one chip for tier and environment; Approve asks no comment; Reject needs text, Esc cancels', async () => {
    w = await world();
    const ck = await w.signIn('anna');
    await until(async () => (await w!.call('GET', '/api/inbox', { cookie: ck })).json.approvals.length > 0, 15_000, 'an approval');
    const a = (await w.call('GET', '/api/inbox', { cookie: ck })).json.approvals[0];
    const creds = await signedIn();
    const x = await app(creds);
    await x.see('Approvals');
    await x.see(`${a.tier} · ${a.env}`);
    await x.keys('\r');
    await x.see(`Approve ${a.task} / ${a.step}`);
    await x.keys('a');
    await until(() => /Enter approve \(or y\)|second person/.test(x.vt.text()), 8000, 'the approve box or the four-eyes note');
    expect(x.vt.text()).not.toContain('Comment (optional)');
    await x.keys('\x1b');
    await x.keys('x');
    await x.see(`Reject ${a.task} / ${a.step}`);
    await x.see('Reject stays off until "Why" has text');
    await x.keys('\r');
    await x.see('Reject stays off until "Why" has text');
    expect((await w.call('GET', '/api/inbox', { cookie: ck })).json.approvals).toHaveLength(1);
    await x.keys('\x1b');
    await until(() => !x.vt.text().includes('stays off'), 4000, 'the box to close');
    expect((await w.call('GET', '/api/inbox', { cookie: ck })).json.approvals).toHaveLength(1);
    await x.keys('x');
    await x.keys('too big for a Friday\r');
    await x.see(`${a.task}/${a.step} rejected`);
    expect((await w.call('GET', '/api/inbox', { cookie: ck })).json.approvals).toHaveLength(0);
    await x.keys('q');
    await x.done;
  }, 40_000);

  it('`!`: anyone stops everything with a reason, the banner follows every screen; only a W1 approver turns it off', async () => {
    w = await world({ people: ['anna', 'boris'], roles: { boris: 'developer' } });
    const ck = await w.signIn('anna');
    const bc = await signedIn('boris');
    const y = await app(bc);
    await y.see('● live');
    await y.keys('!');
    await y.see('Stop everything in this workspace?');
    await y.keys('\r');
    await y.see('Stop everything stays off until "Reason" has text');
    expect((await w.call('GET', '/api/inbox', { cookie: ck })).json.killed).toBeNull();
    await y.keys('disk full on the runner\r');
    await y.see('Everything is stopped: disk full on the runner (boris)');
    expect((await w.call('GET', '/api/inbox', { cookie: ck })).json.killed?.reason).toContain('disk full on the runner');
    for (const k of ['3', '5', '7']) { await y.keys(k); await y.see('Everything is stopped:'); }
    await y.keys('!');
    await y.see('Turn the kill switch off?');
    await y.keys('\r');
    await y.see('only W1 approvers');
    expect((await w.call('GET', '/api/inbox', { cookie: ck })).json.killed?.reason).toContain('disk full on the runner');
    await y.keys('\x1b');
    const x = await app(await signedIn('anna'), 'tasks');
    await x.see('Everything is stopped: disk full on the runner (boris)');
    await x.keys('!');
    await x.see('Turn the kill switch off?');
    await x.keys('y');
    await x.see('The kill switch is off');
    expect((await w.call('GET', '/api/inbox', { cookie: ck })).json.killed).toBeNull();
    await until(() => !x.vt.text().includes('Everything is stopped:'), 4000, 'the banner to go');
    // boris's terminal follows the event: the banner goes there too
    await until(() => !y.vt.text().includes('Everything is stopped:'), 8000, "the banner to go on boris's screen");
    await x.keys('q'); await y.keys('q');
    await Promise.all([x.done, y.done]);
  }, 40_000);
});

// ---------------------------------------------------------------- in a pseudo-terminal
const DOP = join(import.meta.dirname, '../dist/dop.js');
const hasScript = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;

async function pty(args: string[], env: NodeJS.ProcessEnv, cols = 110, rows = 32) {
  const vt = new Vt(cols, rows);
  const cmd = `stty rows ${rows} cols ${cols}; exec '${process.execPath}' '${DOP}' ${args.map((a) => `'${a}'`).join(' ')}`;
  const ch = spawn('script', ['-qfec', cmd, '/dev/null'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let raw = '';
  // decoded as a stream: a character split between two reads (→ is three bytes) is not two replacement marks
  ch.stdout.setEncoding('utf8');
  ch.stdout.on('data', (d: string) => { raw += d; vt.write(d); });
  const exit = new Promise<number>((r) => ch.on('exit', (c) => r(c ?? -1)));
  return { vt, ch, exit, raw: () => raw, keys: async (s: string) => { ch.stdin.write(s); await new Promise((r) => setTimeout(r, 200)); },
    see: (s: string, ms = 10_000) => until(() => vt.text().includes(s), ms, `"${s}" in the pseudo-terminal:\n${vt.text()}`) };
}

describe.runIf(hasScript && existsSync(DOP))('dop tui in a pseudo-terminal (the built script)', () => {
  it('opens on the Inbox with the decision, answers it, quits and gives the terminal back', async () => {
    w = await world();
    const id = await w.ask({ title: 'Approve the maintenance window', question: 'Saturday 02:00 UTC?', options: [{ label: 'yes', recommended: true }, { label: 'next week' }] });
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-pty-')), 'dop');
    const creds = new CredStore({ dir, keychain: null });
    creds.save({ ...(await w.device('anna')), url: w.base });
    const t = await pty(['tui', w.base], { DOP_CONFIG_DIR: dir, DOP_KEYCHAIN: 'off', TERM: 'xterm-256color', COLORTERM: 'truecolor' });
    await t.see('Approve the maintenance window');
    await t.see('● live');
    const snap = t.vt.text().split('\n');
    expect(snap[0]).toMatch(/^ dop {2}acme .*127\.0\.0\.1:\d+ ● live/);
    expect(snap[0]).not.toContain('anna');
    expect(snap[1]).toContain(' 1 Inbox');
    expect(snap[1]).toContain('7 Audit');
    expect(snap.find((l) => l.includes('Needs your decision'))).toBe(' Needs your decision');
    expect(snap[2]).toMatch(/^ \d+ needs? you →/);
    expect(snap.at(-1)).toContain('↑↓ move · Enter open');
    expect(t.raw()).toContain('\x1b[?1049h');
    await t.keys('\r');
    await t.see('Saturday 02:00 UTC?');
    await t.keys('2');
    await t.keys('\r');
    await t.see(`#${id} answered: next week`);
    await t.keys('q');
    expect(await t.exit).toBe(0);
    expect(t.raw()).toContain('\x1b[?1049l');
    expect(t.raw()).toContain('\x1b[?25h');
    expect((await w.call('GET', `/api/decisions/${id}`, { token: creds.load(w.base)!.access })).json).toMatchObject({ answeredBy: 'anna', chosen: 'next week' });
  }, 40_000);

  it('`dop` without a session says how to sign in; `dop version`; `dop help`', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-pty-')), 'dop');
    const r = spawnSync(process.execPath, [DOP, 'tui', 'https://dop.example.com'], { env: { ...process.env, DOP_CONFIG_DIR: dir }, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    const v = spawnSync(process.execPath, [DOP, 'version'], { encoding: 'utf8' });
    expect(v.stdout).toMatch(/^dop \d+\.\d+\.\d+/);
    const h = capture();
    expect(await dop(['help'], h.io)).toBe(0);
    expect(h.out[0]).toContain('dop login <address>');
  });
});

// ---------------------------------------------------------------- snapshots of the screens, SAMPLE data, in a pseudo-terminal
const SNAP = (n: string) => join(import.meta.dirname, '__snapshots__', 'tui', `${n}.txt`);
/** The screen as text, the test address written as dop.example.com. */
const screen = (vt: Vt) => { vt.swap(/127\.0\.0\.1:\d+/, 'dop.example.com'); return `${vt.text()}\n`; };
let sm: Sample | undefined;
afterEach(() => { sm?.stop(); sm = undefined; });

async function samplePty(s: Sample, env: NodeJS.ProcessEnv, cols = 100, rows = 30) {
  const dir = join(mkdtempSync(join(tmpdir(), 'dop-sample-')), 'dop');
  new CredStore({ dir, keychain: null }).save({ url: s.base, name: 'anna', device: 'anna-mac', session: '0123456789ab', access: 'dopd_sample', refresh: 'dopr_sample', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 });
  return pty(['tui', s.base], { DOP_CONFIG_DIR: dir, DOP_KEYCHAIN: 'off', LC_ALL: '', LC_CTYPE: '', DOP_ASCII: '', NO_COLOR: '', ...env }, cols, rows);
}

const UTF = { LANG: 'en_US.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor', DOP_THEME: 'dark' };
const ASCII = { LANG: 'C', TERM: 'xterm', COLORTERM: '' };

describe.runIf(hasScript && existsSync(DOP))('dop tui screens with SAMPLE data (snapshots)', () => {
  it('UTF-8: the Inbox header and bars, numbers on i, an approval chip, reject, Sources folded and open, stop and the banner', async () => {
    sm = await sample();
    const t = await samplePty(sm, UTF);
    await t.see('Make the staging cluster private');
    await t.see('● live');
    await t.see('Jobs');
    let x = screen(t.vt);
    expect(x).toContain('4 need you →');
    expect(x).toMatch(/Spend █{9}▏░░/);
    expect(x).toContain('1 failing');
    expect(x).not.toContain('$7.60');
    expect(x).not.toContain('Needs your decision (');
    expect(x).toContain('W1 · production');
    expect(x).toContain('W2 · staging');
    await expect(x).toMatchFileSnapshot(SNAP('inbox-utf'));
    await t.keys('i');
    await t.see('Spend $7.60 of $10 today');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('inbox-numbers-utf'));
    await t.keys('i');
    await t.keys('jj\r');
    await t.see('What it does');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('approval-utf'));
    await t.keys('x');
    await t.see('Reject PLAT-7 / apply');
    await t.keys('\r');
    await t.see('Reject stays off until "Why" has text');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('reject-empty-utf'));
    expect(sm.sent.filter((r) => r.path.endsWith('/reject'))).toEqual([]);
    await t.keys('\x1b');
    await until(() => !t.vt.text().includes('Reject PLAT-7 / apply'), 4000, 'the box to close');
    await t.keys('x');
    await t.keys('not during the freeze\r');
    await t.see('PLAT-7/apply rejected');
    expect(sm.sent.filter((r) => r.path.endsWith('/reject'))).toEqual([{ method: 'POST', path: '/api/tasks/PLAT-7/reject', body: { step: 'apply', comment: 'not during the freeze' } }]);
    await t.keys('\x1b');
    await t.keys('4');
    await t.see('alert-prod');
    await t.keys('\x1b');
    x = screen(t.vt);
    expect(x).toContain('Tickets and chats (3)');
    expect(x).toContain('Proposal #21 by boris');
    await expect(x).toMatchFileSnapshot(SNAP('sources-utf'));
    await t.keys('jjj\r');
    await t.see('Waiting for it: PLAT-9');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('sources-open-utf'));
    await t.keys('o');
    await t.see('Turn Source alert-prod off');
    await t.keys('\x1b');
    await t.keys('!');
    await t.see('Stop everything in this workspace?');
    await t.keys('\r');
    await t.see('Stop everything stays off until "Reason" has text');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('stop-empty-utf'));
    await t.keys('bad deploy on prod\r');
    await t.see('Everything is stopped: bad deploy on prod (anna)');
    expect(sm.sent.find((r) => r.path === '/api/kill')?.body).toEqual({ on: true, reason: 'bad deploy on prod' });
    await t.keys('3');
    await t.see('Everything is stopped:');
    await t.keys('1');
    await t.see('Make the staging cluster private');
    await t.keys('\x1b');
    await new Promise((r) => setTimeout(r, 300));
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('banner-inbox-utf'));
    await t.keys('!');
    await t.see('Turn the kill switch off?');
    await t.keys('\r');
    await until(() => !t.vt.text().includes('Everything is stopped:'), 6000, 'the banner to go');
    expect(sm.state.killed).toBeNull();
    await t.keys('q');
    expect(await t.exit).toBe(0);
  }, 60_000);

  it('ASCII (LANG=C, 16 colours): the same screens without a byte above 127; turning off is refused for a person who is not a W1 approver', async () => {
    sm = await sample({ killed: 'maintenance window (anna)', mayStart: false });
    const t = await samplePty(sm, ASCII);
    await t.see('Make the staging cluster private');
    await t.see('Everything is stopped: maintenance window (anna)');
    await t.see('Jobs');
    // the live dot is in the frame: wait for the stream (a busy machine connects it late)
    await t.see('* live');
    const x = screen(t.vt);
    expect(x).toContain('4 need you >');
    expect(x).toMatch(/Spend \[#{8}\.\.\]/);
    await expect(x).toMatchFileSnapshot(SNAP('inbox-ascii'));
    await t.keys('4');
    await t.see('alert-prod');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('sources-ascii'));
    await t.keys('jjj\r');
    await t.see('Waiting for it: PLAT-9');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('sources-open-ascii'));
    await t.keys('!');
    await t.see('Turn the kill switch off?');
    await t.keys('\r');
    await t.see('only W1 approvers');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('kill-refused-ascii'));
    expect(sm.state.killed).toBe('maintenance window (anna)');
    await t.keys('\x1b');
    await t.keys('q');
    expect(await t.exit).toBe(0);
    // after the terminal is set up, nothing but ASCII
    const raw = t.raw();
    const frames = raw.slice(raw.indexOf('\x1b[?1049h'));
    expect([...frames].filter((c) => c.charCodeAt(0) > 127)).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------- screenshots
const SHOTS = process.env.DOP_TUI_SHOTS;
const PW = process.env.DOP_PLAYWRIGHT;
describe.runIf(!!SHOTS && hasScript && existsSync(DOP))('dop tui screenshots', () => {
  it('every screen, dark and light, as text, HTML and PNG', async () => {
    w = await world({ owner: 'anna' });
    await w.ask({ title: 'Make the GitHub repository private', question: 'The repository is public since December. Make it private now?', context: 'Nothing links to it from the site any more.', options: [{ label: 'Private now', recommended: true, description: 'Forks stay; stars go.' }, { label: 'Keep it public' }], urgency: 'high', product: 'dop' });
    await w.ask({ title: 'First client for the pilot', question: 'Which team goes first?', allow_text: true, urgency: 'medium' });
    const ck = await w.signIn('anna');
    await w.call('POST', '/api/settings/operators/Source/alert-prom-staging', { cookie: ck, body: { on: true, why: 'alerts of staging' } });
    await until(async () => (await w!.call('GET', '/api/inbox', { cookie: ck })).json.approvals.length > 0, 15_000, 'an approval');
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-shot-')), 'dop');
    new CredStore({ dir, keychain: null }).save({ ...(await w.device('anna')), url: w.base });
    mkdirSync(SHOTS!, { recursive: true });
    const pages: [string, string][] = [];
    for (const theme of ['dark', 'light'] as const) {
      const t = await pty(['tui', w.base], { DOP_CONFIG_DIR: dir, DOP_KEYCHAIN: 'off', TERM: 'xterm-256color', COLORTERM: 'truecolor', DOP_THEME: theme }, 120, 34);
      await t.see('Make the GitHub repository private');
      const shot = async (name: string) => { await new Promise((r) => setTimeout(r, 500)); const f = `${theme}-${name}`; writeFileSync(join(SHOTS!, `${f}.txt`), t.vt.text()); writeFileSync(join(SHOTS!, `${f}.html`), t.vt.html(theme)); pages.push([f, t.vt.html(theme)]); };
      await shot('1-inbox');
      await t.keys('\r'); await t.see('Forks stay'); await shot('1-decision');
      await t.keys('1'); await shot('1-answer-form'); await t.keys('\x1b'); await t.keys('\x1b');
      await t.keys('3'); await t.see('PLAT-7'); await shot('3-tasks');
      await t.keys('\r'); await t.see('── log'); await shot('3-task-log'); await t.keys('\x1b');
      await t.keys('4'); await t.see('Sources'); await shot('4-sources');
      await t.keys('5'); await shot('5-fleet');
      await t.keys('6'); await t.see('alert-prom-staging'); await shot('6-proposals');
      await t.keys('\r'); await t.keys('a'); await t.see('Type alert-prom-staging'); await shot('6-solo-approve'); await t.keys('\x1b'); await t.keys('\x1b');
      await t.keys('7'); await t.see('device.signin'); await shot('7-audit');
      await t.keys('2'); await shot('2-our-development');
      await t.keys('?'); await shot('help');
      await t.keys('\x1b'); await t.keys('q');
      await t.exit;
    }
    if (PW) {
      const { chromium } = createRequire(import.meta.url)(PW) as typeof import('playwright-core');
      const b = await chromium.launch();
      try {
        const page = await b.newPage({ viewport: { width: 1180, height: 700 }, deviceScaleFactor: 1 });
        for (const [f, html] of pages) { await page.setContent(html); await page.screenshot({ path: join(SHOTS!, `${f}.png`), fullPage: true }); }
      } finally { await b.close(); }
    }
  }, 180_000);

  it('the simpler screens with SAMPLE data: UTF-8 dark and light, ASCII', async () => {
    const out = join(SHOTS!, 'sample');
    mkdirSync(out, { recursive: true });
    const pages: [string, string, 'dark' | 'light'][] = [];
    for (const [look, env] of [['dark', { ...UTF, DOP_THEME: 'dark' }], ['light', { ...UTF, DOP_THEME: 'light' }], ['ascii', ASCII]] as const) {
      const s = await sample();
      const t = await samplePty(s, env, 110, 30);
      const theme = look === 'light' ? 'light' : 'dark';
      const shot = async (name: string) => { await new Promise((r) => setTimeout(r, 500)); const f = `${look}-${name}`; const txt = screen(t.vt); writeFileSync(join(out, `${f}.txt`), txt); pages.push([f, t.vt.html(theme), theme]); };
      await t.see('Make the staging cluster private'); await t.see('Jobs');
      await shot('1-inbox');
      await t.keys('i'); await t.see('$7.60'); await shot('2-inbox-numbers'); await t.keys('i');
      await t.keys('jj\r'); await t.see('What it does'); await shot('3-approval');
      await t.keys('x'); await t.keys('\r'); await t.see('stays off'); await shot('4-reject-needs-text');
      await t.keys('not during the freeze'); await shot('5-reject-with-text'); await t.keys('\x1b'); await t.keys('\x1b');
      await t.keys('4'); await t.see('alert-prod'); await shot('6-sources');
      await t.keys('jjj\r'); await t.see('Waiting for it'); await shot('7-sources-open');
      await t.keys('!'); await t.see('Stop everything in this workspace?'); await t.keys('bad deploy on prod'); await shot('8-stop-everything');
      await t.keys('\r'); await t.see('Everything is stopped:'); await t.keys('1'); await t.see('Make the staging'); await shot('9-banner-inbox');
      await t.keys('?'); await shot('10-help'); await t.keys(' '); await shot('10-help-more'); await t.keys('\x1b');
      await t.keys('q');
      await t.exit;
      s.stop();
      // Knowledge: quick answers (dop 1.2.1)
      const k = await sample({ quick: true });
      const u = await samplePty(k, { ...env, DOP_NO_BROWSER: '1' }, 110, 30);
      const kshot = async (name: string) => { await new Promise((r) => setTimeout(r, 500)); const f = `${look}-${name}`; writeFileSync(join(out, `${f}.txt`), screen(u.vt).replace(/sent in \d+ s/, 'sent in 9 s')); pages.push([f, u.vt.html(theme), theme]); };
      await u.see('Knowledge: 3 quick questions'); await u.see('Jobs'); await kshot('11-inbox-knowledge');
      await u.keys('8'); await u.see('Which is current'); await kshot('12-quick-conflict');
      await u.keys('1'); await u.see('Accept all 3'); await kshot('13-quick-batch-undo');
      await u.keys('2'); await u.keys('3'); await u.keys('3'); await u.keys('3'); await u.see('fill in the blank'); await kshot('14-quick-fill');
      await u.keys('2'); await u.see('Edit in the web:'); await kshot('15-quick-edit-address');
      await u.keys('3'); await u.see('All answered'); await kshot('16-quick-done');
      await u.keys('q');
      await u.exit;
      k.stop();
    }
    if (PW) {
      const { chromium } = createRequire(import.meta.url)(PW) as typeof import('playwright-core');
      const b = await chromium.launch();
      try {
        const page = await b.newPage({ viewport: { width: 1080, height: 600 }, deviceScaleFactor: 1 });
        for (const [f, html] of pages) { await page.setContent(html); await page.screenshot({ path: join(out, `${f}.png`), fullPage: true }); }
      } finally { await b.close(); }
    }
  }, 180_000);
});

describe('dop tui: P switches the profile', () => {
  it('P lists the profiles with what needs you, Esc closes; Enter switches to /w/<name>, the screen in view stays', async () => {
    w = await world();
    const creds = await signedIn();
    const seen: string[] = [];
    const real = fetch;
    // a second profile, globex, answered by the same test dop under /w/globex (the session is valid in both)
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      seen.push(u.pathname);
      if (/^(\/w\/[a-z0-9-]+)?\/api\/profiles$/.test(u.pathname)) return Response.json([{ name: 'acme', title: 'ACME', need: 1 }, { name: 'globex', title: 'Globex', need: 3 }]);
      const g = /^\/w\/globex(\/.*)$/.exec(u.pathname);
      if (!g) return real(input, init);
      u.pathname = g[1]!;
      const r = await real(u, init);
      if (u.pathname !== '/api/me') return r;
      return Response.json({ ...(await r.json() as object), workspace: 'globex' });
    }) as typeof fetch;
    const t = term();
    const a = new App({ remote: new Remote({ url: w.base, creds, fetch: f }), input: t.input, output: t.output, env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' }, start: 'tasks', live: false });
    const done = a.run();
    const see = (s: string | RegExp, ms = 8000) => until(() => (typeof s === 'string' ? t.vt.text().includes(s) : s.test(t.vt.text())), ms, `"${s}" on the screen:\n${t.vt.text()}`);
    await see(/^ dop {2}acme /m);
    await see('PLAT-7');
    // the name is in the help only, not in the header
    expect(t.vt.text().split('\n')[0]).not.toContain('anna');
    await t.keys('?');
    await see(/anna.* in acme/);
    await t.keys('x');
    await t.keys('P');
    await see('Switch profile');
    await see('ACME (acme)');
    await see('Globex (globex)');
    await see('3 need you');
    await t.keys('\x1b');
    await until(() => !t.vt.text().includes('Switch profile'), 3000, 'the picker closes on Esc');
    await t.keys('P');
    await see('Globex (globex)');
    await t.keys('\x1b[B');
    await t.keys('\r');
    await see(/^ dop {2}globex /m);
    await see('Profile Globex');
    await see('PLAT-7');
    expect(seen).toContain('/w/globex/api/tasks');
    expect(seen.filter((p) => p === '/api/tasks').length).toBeGreaterThan(0);
    // the session stays the one signed in to: nothing went to /w/globex/api/device
    expect(seen.some((p) => p.startsWith('/w/globex/api/device'))).toBe(false);
    await t.keys('q');
    expect(await done).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------- Knowledge: quick answers (SPEC §5.6.8, dop 1.2.1)
describe.runIf(hasScript && existsSync(DOP))('dop tui: Knowledge quick answers with SAMPLE data (snapshots)', () => {
  it('UTF-8: the Inbox line, one question a screen, the recommended answer with why, an answer waits 10 s, u undoes, the next answer sends it', async () => {
    sm = await sample({ quick: true });
    const t = await samplePty(sm, { ...UTF, DOP_NO_BROWSER: '1' });
    await t.see('Knowledge: 3 quick questions →');
    await t.see('Jobs');
    await t.see('● live');
    let x = screen(t.vt);
    // the quick questions count as one, as in the dashboard: 2 decisions + 1 + 2 approvals
    expect(x).toContain('5 need you →');
    expect(x).toContain('8 Knowledge 3');
    await expect(x).toMatchFileSnapshot(SNAP('quick-inbox-utf'));
    // Enter on the line opens screen 8
    await t.keys('jj\r');
    await t.see('Which is current: CI runs on runner ci-old or on ci-new?');
    x = screen(t.vt);
    expect(x).toContain('1 of 3');
    expect(x).toMatch(/1 {3}ci-new \(after the move\) {3}Recommended/);
    expect(x).toContain('Why: Task globex/billing#25 moved CI to ci-new an hour ago.');
    expect(x).toContain('4   Not sure — skip');
    expect(x).toContain('5   Edit in the web…');
    expect(x).toContain('1-5 answer · s skip · e edit in the web · u undo');
    await expect(x).toMatchFileSnapshot(SNAP('quick-conflict-utf'));
    // answer 1: the next question at once, nothing sent yet (10 s to undo)
    await t.keys('1');
    await t.see('Accept all 3 learned facts from task globex/billing#25?');
    await t.see('Kept one');
    x = screen(t.vt);
    expect(x).toContain('2 of 3');
    expect(x).toMatch(/Kept one · sent in \d+ s · u undo/);
    await expect(x.replace(/sent in \d+ s/, 'sent in N s')).toMatchFileSnapshot(SNAP('quick-batch-pending-utf'));
    expect(sm.sent.filter((r) => r.path === '/api/knowledge/quick/answer')).toEqual([]);
    // u: the question comes back, nothing was changed
    await t.keys('u');
    await t.see('Undone: nothing was changed');
    await t.see('Which is current');
    expect(sm.sent.filter((r) => r.path === '/api/knowledge/quick/answer')).toEqual([]);
    // answer 2 (ci-old), then One by one on the batch: the first answer is sent at once by the next one
    await t.keys('2');
    await t.see('Accept all 3');
    await t.keys('2');
    await t.see('“The CI cache lives in /var/cache/ci on the runner.” — is that right for service:billing?');
    await t.keys('s');
    await until(() => sm!.sent.filter((r) => r.path === '/api/knowledge/quick/answer').length >= 1, 4000, 'the first answer to be sent');
    expect(sm.sent.filter((r) => r.path === '/api/knowledge/quick/answer')[0]!.body).toEqual({ id: 'G:F3,F4', answer: 'keep-F3', stamp: 'c0nf' });
    // e: the address of the item in the dashboard, the question stays
    await t.see('CI jobs time out after 30 minutes');
    await t.keys('e');
    await t.see('Edit in the web: http');
    x = screen(t.vt);
    expect(x).toMatch(/#knowledge\/review\/details\/F8/);
    // the answer that waited (skip F7) was sent before the edit
    await until(() => sm!.sent.some((r) => r.body?.id === 'F7'), 4000, 'the skip to be sent');
    expect(sm.sent.find((r) => r.body?.id === 'F7')!.body).toEqual({ id: 'F7', answer: 'skip', stamp: 'sF7' });
    await expect(x.replace(/http:\/\/127\.0\.0\.1:\d+/g, 'https://dop.example.com')).toMatchFileSnapshot(SNAP('quick-item-edit-utf'));
    // q: the answer that waits is sent before the terminal is given back
    await t.keys('1');
    await t.keys('q');
    expect(await t.exit).toBe(0);
    expect(sm.sent.filter((r) => r.path === '/api/knowledge/quick/answer').map((r) => `${r.body.id}=${r.body.answer}`)).toEqual(['G:F3,F4=keep-F3', 'F7=skip', 'F8=accept']);
  }, 60_000);

  it('ASCII: the same question without a byte above 127; a starter fact recommends filling it in the web', async () => {
    sm = await sample({ quick: true });
    sm.state.quick = [sm.state.quick[2], sm.state.quick[0]];
    const t = await samplePty(sm, { ...ASCII, DOP_NO_BROWSER: '1' });
    await t.see('Knowledge: 2 quick questions >');
    await t.see('* live');
    await t.keys('8');
    await t.see('can you fill in the blank?');
    const x = screen(t.vt);
    // the real answers first (1 drop it), then Fill it in and skip, as the dashboard numbers them
    expect(x).toMatch(/2 {3}Fill it in \(in the web\)~ {3}Recommended/);
    expect(x).toContain('1   Not true for us - drop it');
    expect(x).toContain('Why: Only a person knows this part.');
    await expect(x).toMatchFileSnapshot(SNAP('quick-fill-ascii'));
    await t.keys('1');
    await t.see('Which is current');
    await expect(screen(t.vt).replace(/sent in \d+ s/, 'sent in N s')).toMatchFileSnapshot(SNAP('quick-conflict-pending-ascii'));
    // Esc leaves for the Inbox and sends the answer that waits
    await t.keys('\x1b');
    await until(() => sm!.sent.some((r) => r.body?.id === 'F12'), 4000, 'the answer to be sent on leaving');
    expect(sm.sent.find((r) => r.body?.id === 'F12')!.body).toEqual({ id: 'F12', answer: 'reject', stamp: 'f1ll' });
    await t.see('Make the staging cluster private');
    await t.keys('q');
    expect(await t.exit).toBe(0);
    const raw = t.raw();
    expect([...raw.slice(raw.indexOf('\x1b[?1049h'))].filter((c) => c.charCodeAt(0) > 127)).toEqual([]);
  }, 60_000);
});

/** Review items in the test dop's knowledge (as the dashboard's quick-answers test seeds them): a conflict, a fact, a starter. */
function seedKnowledge(data: string) {
  const st = openWorkspaceState(data, 'acme');
  const know = st.knowledge('acme');
  const ciA = know.addFact({ node: 'org:acme', text: 'CI runs on runner ci-old.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const ciB = know.addFact({ node: 'org:acme', text: 'CI runs on runner ci-new since the move.', status: 'proposed', replaces: ciA.id, source: { kind: 'learned', by: 'learn', confidence: 0.85, learnedKind: 'fact' } } as never);
  const cert = know.addFact({ node: 'org:acme', text: 'Certificates for shop.example.com are renewed on host web-1 by certbot.', status: 'proposed', source: { kind: 'agent', by: 'core' } });
  st.close();
  return { ciA: ciA.id, ciB: ciB.id, cert: cert.id };
}

describe('dop tui: Knowledge quick answers against a test dop (the server\'s rules stand)', () => {
  it('the device session answers as the person: sent after the hold, in the audit as anna; u in time changes nothing; API and MCP tokens are refused', async () => {
    w = await world();
    const ids = seedKnowledge(join(w.dir, 'data'));
    const ck = await w.signIn('anna');
    const qv0 = (await w.call('GET', '/api/knowledge/quick', { cookie: ck })).json;
    const cert = qv0.questions.find((q: any) => q.id === `F${ids.cert}`);
    expect(cert).toBeTruthy();
    // the same rules as for the dashboard: a script's API token and an MCP token never answer
    expect((await w.call('POST', '/api/knowledge/quick/answer', { token: w.apiToken, body: { id: cert.id, answer: 'accept', stamp: cert.stamp } })).status).toBe(403);
    // an MCP token is not even valid outside /api/mcp
    expect([401, 403]).toContain((await w.call('POST', '/api/knowledge/quick/answer', { token: w.mcpToken, body: { id: cert.id, answer: 'accept', stamp: cert.stamp } })).status);
    const creds = await signedIn();
    const opened: string[] = [];
    const t = term();
    const a = new App({ remote: new Remote({ url: w.base, creds }), input: t.input, output: t.output, env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' }, live: false, quickHoldMs: 1500, openUrl: (u) => opened.push(u) });
    const done = a.run();
    const see = (s: string | RegExp, ms = 8000) => until(() => (typeof s === 'string' ? t.vt.text().includes(s) : s.test(t.vt.text())), ms, `"${s}" on the screen:\n${t.vt.text()}`);
    await see(/Knowledge: \d+ quick questions? →/);
    await t.keys('8');
    await see('Which is current');
    // u within the hold: nothing changes on the server
    await t.keys('1');
    await see('sent in');
    await t.keys('u');
    await see('Undone: nothing was changed');
    await new Promise((r) => setTimeout(r, 1800));
    expect((await w.call('GET', '/api/audit?last=50', { cookie: ck })).json.filter((r: any) => r.kind === 'knowledge.quick.answer')).toEqual([]);
    // 1 again: sent when the hold is over, as anna
    const conflict = (await w.call('GET', '/api/knowledge/quick', { cookie: ck })).json.questions[0];
    const rec = conflict.answers.find((x: any) => x.recommended);
    await t.keys('1');
    await until(async () => (await w!.call('GET', '/api/audit?last=50', { cookie: ck })).json.some((r: any) => r.kind === 'knowledge.quick.answer'), 8000, 'the answer in the audit');
    const row = (await w.call('GET', '/api/audit?last=50', { cookie: ck })).json.find((r: any) => r.kind === 'knowledge.quick.answer');
    expect(row).toMatchObject({ actor: 'anna', data: { question: conflict.id, answer: rec.id, recommended: true } });
    // e: the address of the item in the dashboard (opened by the default only on this computer)
    await see('Certificates for shop.example.com');
    await t.keys('e');
    await see('Edit in the web:');
    expect(opened).toEqual([`${w.base}/#knowledge/review/details/F${ids.cert}`]);
    // the question no longer waits on the server
    const after = (await w.call('GET', '/api/knowledge/quick', { cookie: ck })).json.questions.map((q: any) => q.id);
    expect(after).not.toContain(conflict.id);
    await t.keys('q');
    expect(await done).toBe(0);
  }, 40_000);
});

describe('dop tui: preferences kept on the server, the context in the help', () => {
  it('tui.start and tui.numbers from /api/me/prefs; `i` writes tui.numbers; `?` shows the context (snapshot); no prefs: defaults', async () => {
    sm = await sample();
    const real = fetch;
    const puts: unknown[] = [];
    let prefs: number = 200;
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.pathname === '/api/me/prefs') {
        if (init?.method === 'PUT') { puts.push(JSON.parse(String(init.body))); return Response.json({ global: {}, profile: {}, stored: true }); }
        return prefs === 200 ? Response.json({ global: { 'tui.start': 'sources', 'tui.numbers': true }, profile: {}, stored: true }) : Response.json({ error: 'not found' }, { status: 404 });
      }
      return real(input, init);
    }) as typeof fetch;
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-prefs-')), 'dop');
    const creds = new CredStore({ dir, keychain: null });
    creds.save({ url: sm.base, name: 'anna', device: 'anna-mac', session: '0123456789ab', access: 'dopd_sample', refresh: 'dopr_sample', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 }, 'acme-prod');
    const t = term(100, 40);
    const env = { LANG: 'en_US.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor', DOP_THEME: 'dark' };
    const a = new App({ remote: new Remote({ url: sm.base, creds, fetch: f }), input: t.input, output: t.output, env, live: false, context: { name: 'acme-prod', url: 'https://dop.example.com' } });
    const done = a.run();
    const see = (s: string | RegExp, ms = 8000) => until(() => (typeof s === 'string' ? t.vt.text().includes(s) : s.test(t.vt.text())), ms, `"${s}" on the screen:\n${t.vt.text()}`);
    // the start screen of the person's choice, with the numbers on
    await see('alert-prod');
    await see('i hide numbers');
    await t.keys('i');
    await until(() => puts.length === 1, 3000, 'the PUT of tui.numbers');
    expect(puts[0]).toEqual({ global: { 'tui.numbers': false } });
    await t.keys('?');
    await see('context acme-prod');
    await expect(screen(t.vt)).toMatchFileSnapshot(SNAP('help-context-utf'));
    await t.keys('x'); // any key but the scroll keys closes the help
    await t.keys('q');
    expect(await done).toBe(0);
    // an older dop (no /api/me/prefs): the Inbox, numbers off, nothing breaks
    prefs = 404;
    const t2 = term(100, 30);
    const b = new App({ remote: new Remote({ url: sm.base, creds, fetch: f }), input: t2.input, output: t2.output, env, live: false });
    const done2 = b.run();
    await until(() => t2.vt.text().includes('Make the staging cluster private'), 8000, 'the Inbox');
    expect(t2.vt.text()).toContain('i numbers');
    await t2.keys('?');
    await until(() => t2.vt.text().includes('Keys'), 3000, 'the help');
    expect(t2.vt.text()).not.toContain('context ');
    await t2.keys('x');
    await t2.keys('q');
    expect(await done2).toBe(0);
  }, 30_000);
});

describe('dop tui: the production badge', () => {
  it('a red PROD n in the title bar while production is red, amber STG n for staging only, none when fine (and on an older server)', async () => {
    w = await world();
    const creds = await signedIn();
    let prod: unknown = { status: 'red', count: 2, staging: 1 };
    const real = fetch;
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.pathname === '/api/prod') return prod === null ? new Response('{"error":"not found"}', { status: 404 }) : Response.json(prod);
      return real(input, init);
    }) as typeof fetch;
    const t = term();
    const a = new App({ remote: new Remote({ url: w.base, creds, fetch: f }), input: t.input, output: t.output, env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' }, live: false });
    const done = a.run();
    const top = () => t.vt.text().split('\n')[0]!;
    await until(() => /PROD 2/.test(top()), 8000, `PROD 2 in the title bar:\n${t.vt.text()}`);
    expect(top()).toMatch(/^ dop {2}acme .* PROD 2 .*127\.0\.0\.1/);
    prod = { status: 'amber', count: 0, staging: 1 };
    await t.keys('r');
    await until(() => /STG 1/.test(top()), 8000, `STG 1:\n${t.vt.text()}`);
    prod = { status: 'grey', count: 0, staging: 0 };
    await t.keys('r');
    await until(() => !/PROD|STG/.test(top()), 8000, `no badge:\n${t.vt.text()}`);
    prod = null;
    await t.keys('r');
    await new Promise((r) => setTimeout(r, 400));
    expect(top()).not.toMatch(/PROD|STG/);
    await t.keys('q');
    expect(await done).toBe(0);
  }, 30_000);
});
