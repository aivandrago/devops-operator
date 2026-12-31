/**
 * A person steps into a running task (SPEC §5.13), in a real browser: under the task's session screen the box "Write
 * to the agent…" sends the message (POST /api/tasks/<key>/message) and the screen shows "You → agent: …", then
 * "delivered at <time>"; Pause and Resume on the task page and under the screen; "Paused by <who> at <time>". A real
 * serve with a scripted model; the running session is sample data shaped like a live one. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze, 1440 and 390).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS ? join(process.env.DOP_SHOTS, 'dop-session-join') : undefined;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-join-ui-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'q', playbook: 'p0-unknown', why: 'nothing else fits', environment: 'prod', inputs: [], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return await r.json() as Record<string, unknown>;
  };
  const t = await call('POST', '/api/tasks', { title: 'Free space on the build host: the root disk is 91% full' });
  for (let i = 0; i < 80 && (await call('GET', `/api/tasks/${t.task as string}`) as { task: { state: string } }).task.state !== 'AwaitingApproval'; i++) await new Promise((r) => setTimeout(r, 100));
  return { url, token, key: t.task as string, call, stop: async () => { ac.abort(); await done; } };
}

async function signIn(page: Page, url: string, token: string, hash = '#inbox') {
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  if (!await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 10_000 }).then(() => true, () => false)) {
    await page.reload();
    if (await page.$('input[aria-label="API token"]')) { await page.fill('input[aria-label="API token"]', token); await page.click('button:has-text("Sign in")'); }
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 });
  }
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const now = Date.now();
/** A running step's screen, as the session API gives it (sample data). */
const EVENTS = (key: string) => {
  const at = (s: number) => now - 240_000 + s * 1000;
  return [
    { seq: 1, task: key, at: at(0), kind: 'note', step: 'triage', text: 'triage: picks the playbook from 4 offered · claude-sonnet-5-5', data: { stage: 'triage', phase: 'start' } },
    { seq: 2, task: key, at: at(4), kind: 'note', step: 'triage', text: 'triage answered: playbook ops-disk-space, environment prod · $0.0121', data: { stage: 'triage', phase: 'end', costUsd: 0.0121 } },
    { seq: 3, task: key, at: at(9), kind: 'step', step: 'measure', text: 'measure: on build-1, read-only: df -h and du of the mount', data: { phase: 'start', by: 'agent', agent: 'server-agent', model: 'claude-sonnet-5-5' } },
    { seq: 4, task: key, at: at(12), kind: 'text', step: 'measure', text: 'Measuring the root disk first.' },
    { seq: 5, task: key, at: at(13), kind: 'tool', step: 'measure', text: 'ssh_run', data: { input: { host: 'build-1', argv: '["df","-h","/"]' } } },
    { seq: 6, task: key, at: at(14), kind: 'result', step: 'measure', text: '/dev/vda2  80G  73G  7G  91% /', data: { tool: 'ssh_run', ms: 812 } },
  ];
};
const SENT = (key: string, by: string) => [
  { seq: 7, task: key, at: now - 60_000, kind: 'note', step: 'measure', text: `${by} → agent: Leave the qa image alone, it is still in use.`, data: { kind: 'message', id: 'm1', by } },
];
const DELIVERED = (key: string) => [
  { seq: 8, task: key, at: now - 50_000, kind: 'tool', step: 'measure', text: 'ssh_run', data: { input: { host: 'build-1', argv: '["docker","system","df"]' } } },
  { seq: 9, task: key, at: now - 49_000, kind: 'note', step: 'measure', text: 'delivered to the agent', data: { kind: 'message.delivered', id: 'm1', via: 'turn' } },
  { seq: 10, task: key, at: now - 45_000, kind: 'text', step: 'measure', text: 'Understood: the qa image stays. Build cache is 41G and can go.' },
];

describe.skipIf(!PW)('stepping into a running task, in the dashboard', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  /** The task page of a running task: its state Executing, the session sample data, the POSTs recorded. */
  const fresh = async (width = 1440, height = 900, o: { paused?: boolean; delivered?: boolean; sent?: boolean } = {}) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => { void d.accept(); });
    const posts: { path: string; body: unknown }[] = [];
    const state = { paused: !!o.paused, sent: !!o.sent || !!o.delivered, delivered: !!o.delivered };
    await page.route('**/api/tasks/*', safeRoute(async (r) => {
      const u = new URL(r.request().url());
      if (r.request().method() !== 'GET' || decodeURIComponent(u.pathname.split('/').pop()!) !== w.key) return r.continue();
      const j = await (await r.fetch()).json() as { task: Record<string, unknown> };
      await r.fulfill({ json: { ...j, task: { ...j.task, state: 'Executing' }, why: null, paused: state.paused ? { by: 'lee', at: now - 30_000, step: 'measure', waiting: true } : null } });
    }));
    await page.route('**/api/tasks/*/session*', safeRoute(async (r) => {
      const after = Number(new URL(r.request().url()).searchParams.get('after') ?? 0);
      const all = [...EVENTS(w.key), ...(state.sent ? SENT(w.key, 'lee') : []), ...(state.delivered ? DELIVERED(w.key) : [])];
      await r.fulfill({ json: { session: { task: w.key, running: true, started: now - 240_000, updated: now, worker: 'dop-acme-1', step: 'measure', agent: 'server-agent', model: 'claude-sonnet-5-5' }, events: all.filter((e) => e.seq > after) } });
    }));
    await page.route(/\/api\/tasks\/[^/]+\/(message|pause|resume)$/, safeRoute(async (r) => {
      const path = new URL(r.request().url()).pathname;
      posts.push({ path, body: r.request().postDataJSON() });
      if (path.endsWith('/message')) { state.sent = true; await r.fulfill({ status: 202, json: { task: w.key, message: 'm1', step: 'measure', state: 'Executing' } }); }
      else if (path.endsWith('/pause')) { state.paused = true; await r.fulfill({ json: { task: w.key, paused: true, step: 'measure' } }); }
      else { state.paused = false; await r.fulfill({ status: 202, json: { task: w.key, paused: false, woke: true } }); }
    }));
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
    await signIn(page, w.url, w.token);
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.key)}`);
    await page.waitForSelector(`[data-join="${w.key}"]`);
    await page.waitForSelector('[data-screen-log] [data-seq="6"]');
    return { page, posts, state };
  };
  const toScreen = (page: Page) => page.evaluate((k) => document.querySelector(`[data-join="${k}"]`)!.closest('.scrw')!.scrollIntoView({ block: 'center' }), w.key);

  it('the box sends the message; the screen shows it, then when the agent got it', async () => {
    const { page, posts, state } = await fresh();
    expect(await page.getAttribute(`[data-agent-msg="${w.key}"]`, 'placeholder')).toBe('Write to the agent…');
    await page.fill(`[data-agent-msg="${w.key}"]`, 'Leave the qa image alone, it is still in use.');
    await toScreen(page);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'message-box-1440-haze.png') });
    await page.click('[data-agent-send]');
    await page.waitForSelector('[data-msg="m1"]');
    expect(posts).toEqual([{ path: `/api/tasks/${encodeURIComponent(w.key)}/message`, body: { text: 'Leave the qa image alone, it is still in use.' } }]);
    expect(await page.inputValue(`[data-agent-msg="${w.key}"]`)).toBe('');
    expect(await page.textContent('[data-msg="m1"]')).toMatch(/^\d\d:\d\d:\d\dYou → agent: Leave the qa image alone, it is still in use\. · waits for its next turn$/);
    // the agent reads it between two turns: the next lines of the screen say so
    state.delivered = true;
    await page.reload();
    await page.waitForSelector('[data-msg-delivered="m1"]');
    expect(await page.getAttribute('[data-msg="m1"] .msgst', 'data-msg-state')).toBe('delivered');
    expect(await page.textContent('[data-msg="m1"] .msgst')).toMatch(/^ · delivered at \d\d:\d\d:\d\d$/);
    expect(await page.textContent('[data-msg-delivered="m1"]')).toMatch(/✓ delivered at \d\d:\d\d:\d\d, between two of its turns$/);
    await toScreen(page);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'message-delivered-1440-haze.png') });
    expect(errors).toEqual([]);
    await page.close();
  });

  it('Pause and Resume: the buttons, then "Paused by … at …" with Resume', async () => {
    const { page, posts } = await fresh();
    expect(await page.textContent(`.row [data-pause="${w.key}"]`)).toBe('Pause');
    await page.click(`[data-pause-row="${w.key}"] [data-pause]`);
    await page.waitForSelector(`[data-pause-row="${w.key}"] [data-resume]`);
    expect(posts.map((p) => p.path)).toEqual([`/api/tasks/${encodeURIComponent(w.key)}/pause`]);
    expect(await page.textContent(`[data-pause-row="${w.key}"] [data-paused]`)).toMatch(/^⏸ Paused by you at \d\d:\d\d:\d\d$/);
    expect(await page.textContent('[data-paused-line]')).toMatch(/^Paused by you at \d\d:\d\d:\d\d$/);
    await toScreen(page);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'paused-1440-haze.png') });
    await page.click(`.row [data-resume="${w.key}"]`);
    await page.waitForSelector(`[data-pause-row="${w.key}"] [data-pause]`);
    expect(posts.map((p) => p.path.split('/').pop())).toEqual(['pause', 'resume']);
    expect(errors).toEqual([]);
    await page.close();
  });

  it('at 390 px: nothing wider than the phone; the box, a delivered message and the paused state', async () => {
    for (const [name, o] of [['message-box', {}], ['message-delivered', { delivered: true }], ['paused', { paused: true, delivered: true }]] as const) {
      const { page } = await fresh(390, 844, o);
      if (name === 'paused') await page.waitForSelector(`[data-pause-row="${w.key}"] [data-resume]`);
      if (name === 'message-delivered') await page.waitForSelector('[data-msg-delivered="m1"]');
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      const box = await page.locator(`[data-agent-msg="${w.key}"]`).boundingBox();
      expect(box!.width).toBeGreaterThan(250);
      await toScreen(page);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}-390-haze.png`) });
      await page.close();
    }
    expect(errors).toEqual([]);
  });

  it('the server: Pause, Resume and a message are refused for an API token', async () => {
    for (const what of ['pause', 'resume', 'message', 'stop']) {
      const r = await fetch(`${w.url}/api/tasks/${encodeURIComponent(w.key)}/${what}`, { method: 'POST', headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, body: JSON.stringify({ text: 'hi' }) });
      expect(r.status, what).toBe(403);
    }
  });
});
