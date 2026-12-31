/**
 * Why a task is not moving (core task-why.ts, owner 2026-12-29), in a real browser: the banner at the top of the task
 * page ("Stopped: … · since 14:02 · [next action]", who may press it, when dop expects it to move), the job's view, the
 * one-line status of its Inbox row, the row of Needs you for a task that stalled; its button works (Approve of a real
 * step). A real serve with a scripted model; the other causes are sample answers shaped like the live ones (the daily
 * budget spent, the check after a change failed, a stall). Runs only with DOP_PLAYWRIGHT=<path to playwright-core>;
 * DOP_SHOTS=<dir> also writes the previews (Haze, 1440 and 390).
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
const SHOTS = process.env.DOP_SHOTS ? join(process.env.DOP_SHOTS, 'dop-why-stopped') : undefined;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-whyst-ui-'));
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
  const waiting = async (title: string) => {
    const t = await call('POST', '/api/tasks', { title });
    for (let i = 0; i < 80 && (await call('GET', `/api/tasks/${t.task as string}`) as { task: { state: string } }).task.state !== 'AwaitingApproval'; i++) await new Promise((r) => setTimeout(r, 100));
    return t.task as string;
  };
  const a = await waiting('Which of our nightly exports still write to the old bucket?');
  const b = await waiting('Roll back the task changes into one clean pull request');
  const c = await waiting('Back up the code host every night');
  return { url, token, a, b, c, call, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const act = (id: string, label: string, href: string, whoText: string, api?: Record<string, unknown>) => ({ id, label, href, who: [], whoText, ...(api ? { api } : {}) });
/** The daily budget spent (live CHAT-1). */
const BUDGET = (key: string) => ({
  task: key, state: 'Blocked', waitingOn: 'person', code: 'budget-day', since: now - 3 * 3_600_000, stalled: null, working: null,
  reason: 'the daily model budget of $10 is spent; it does not go on by itself, even tomorrow',
  headline: 'Stopped: the daily model budget of $10 is spent; it does not go on by itself, even tomorrow',
  nextAction: act('raise-budget', 'Raise the daily budget', '#settings/finance/spend', 'a person who may change the Policy (its approvers)'),
  also: [act('retry', 'Retry (after the budget is raised or tomorrow)', `#task/${key}`, 'anyone signed in', { method: 'POST', path: `/api/tasks/${key}/retry` })],
  eta: { at: now + 5 * 3_600_000, what: 'the daily budget renews then (00:00 UTC); press Retry after' },
});
/** The check after the change failed, every step done (live MCP-15). */
const VERIFY = (key: string) => ({
  task: key, state: 'Blocked', waitingOn: 'person', code: 'verify-failed', since: now - 2 * 3_600_000, stalled: null, working: null, eta: null,
  reason: 'the check after the change failed: PR #67 names the ticket, but it holds a file the plan left out; step pr wrote already: a person decides',
  headline: 'Stopped: the check after the change failed: PR #67 names the ticket, but it holds a file the plan left out; step pr wrote already: a person decides',
  nextAction: act('check-again', 'Check again', `#task/${key}`, 'anyone signed in', { method: 'POST', path: `/api/tasks/${key}/retry` }),
  also: [act('fix', 'Open playbook code-change', '#config/Playbook/code-change/edit', 'anyone signed in'), act('stop', 'Stop task', `#task/${key}`, 'anyone signed in', { method: 'POST', path: `/api/tasks/${key}/stop`, body: { reason: 'stopped from the banner' } })],
});
/** A step that stopped writing for 38 minutes. */
const STALLED = (key: string) => ({
  task: key, state: 'Executing', waitingOn: 'dop', code: 'stalled', since: now - 38 * 60_000, eta: null,
  reason: 'no progress for 38 min while step research: find why the checkout holds one commit; last it was searching the knowledge for "old master" (step research)',
  headline: 'Stalled: no progress for 38 min while step research: find why the checkout holds one commit; last it was searching the knowledge for "old master" (step research)',
  stalled: { minutes: 38, last: 'searching the knowledge for "old master" (step research)', lastAt: now - 38 * 60_000 },
  working: { step: 'research', doing: 'step research: find why the checkout holds one commit', lastAt: now - 38 * 60_000 },
  nextAction: act('open-session', 'Open the session', `#inbox/tasks/${key}`, 'anyone signed in'),
  also: [act('stop', 'Stop task', `#task/${key}`, 'anyone signed in', { method: 'POST', path: `/api/tasks/${key}/stop`, body: { reason: 'stopped from the banner' } })],
});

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

describe.skipIf(!PW)('why a task is not moving, in the dashboard', () => {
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
  /** b: the daily budget spent; c: the check after the change failed; a stays real (its step waits for approval). */
  const fresh = async (width = 1440, height = 900, o: { stalled?: boolean } = {}) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => { void d.accept(); });
    const sample: Record<string, unknown> = { [w.b]: BUDGET(w.b), [w.c]: o.stalled ? STALLED(w.c) : VERIFY(w.c) };
    await page.route('**/api/tasks/*', safeRoute(async (r) => {
      const key = decodeURIComponent(new URL(r.request().url()).pathname.split('/').pop()!);
      if (r.request().method() !== 'GET' || !sample[key]) return r.continue();
      const j = await (await r.fetch()).json() as Record<string, unknown>;
      await r.fulfill({ json: { ...j, why: sample[key] } });
    }));
    await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
      if (r.request().method() !== 'GET') return r.continue();
      const real = await (await r.fetch()).json() as { key: string }[];
      await r.fulfill({ json: real.map((t) => (sample[t.key] ? { ...t, why: sample[t.key] } : t)) });
    }));
    await page.route('**/api/inbox', safeRoute(async (r) => {
      if (r.request().method() !== 'GET' || !o.stalled) return r.continue();
      const real = await (await r.fetch()).json() as Record<string, unknown>;
      // the sample says the task is past its approval and stalled: its approval row goes (as on the server, one row a task)
      const approvals = ((real.approvals as { task: string }[] | undefined) ?? []).filter((a) => a.task !== w.c);
      await r.fulfill({ json: { ...real, approvals, whyNeeds: [{ task: w.c, title: 'Back up the code host every night', why: STALLED(w.c) }] } });
    }));
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
    await signIn(page, w.url, w.token);
    return page;
  };

  it('the API: a real step waiting for approval says so, with Approve and who may press it', async () => {
    const v = await w.call('GET', `/api/tasks/${w.a}`) as { why: { waitingOn: string; code: string; headline: string; nextAction: { id: string; whoText: string } } };
    expect(v.why).toMatchObject({ waitingOn: 'person', code: 'approval', nextAction: { id: 'approve' } });
    expect(v.why.headline).toMatch(/^Stopped: step \S+ \(W\d\) waits for approval by /);
    const list = await w.call('GET', '/api/tasks') as unknown as { key: string; why?: { code: string } }[];
    expect(list.find((t) => t.key === w.a)!.why!.code).toBe('approval');
  });

  it('the task page opens with the banner: Stopped, since, the button, who, when it renews', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.b)}`);
    await page.waitForSelector('[data-why="budget-day"]');
    const text = await page.textContent('[data-why] [data-why-text]');
    expect(text).toMatch(/^Stopped: the daily model budget of \$10 is spent; it does not go on by itself, even tomorrow · since \d\d:\d\d$/);
    expect(await page.getAttribute('[data-why] [data-why-act="raise-budget"]', 'href')).toBe('#settings/finance/spend');
    expect(await page.textContent('[data-why] [data-why-act="retry"]')).toBe('Retry (after the budget is raised or tomorrow)');
    expect(await page.textContent('[data-why] [data-why-sub]')).toMatch(/^Raise the daily budget: a person who may change the Policy \(its approvers\) · The daily budget renews then \(00:00 UTC\); press Retry after: \d\d:\d\d$/);
    // the banner is the first thing under the title
    expect(await page.evaluate(() => document.querySelector('main h1')!.nextElementSibling!.hasAttribute('data-why'))).toBe(true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-budget-1440.png'), fullPage: false });
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.c)}`);
    await page.waitForSelector('[data-why="verify-failed"]');
    expect(await page.textContent('[data-why] [data-why-act="check-again"]')).toBe('Check again');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-verify-1440.png'), fullPage: false });
    expect(errors).toEqual([]);
    await page.close();
  });

  it('its button works: Approve on the banner of a real step makes the same call as the Approve under the step', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.a)}`);
    await page.waitForSelector('[data-why="approval"]');
    expect(await page.textContent('[data-why] [data-why-text]')).toMatch(/^Stopped: step \S+ \(W\d\) waits for approval by .* · since \d\d:\d\d$/);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-approval-1440.png'), fullPage: false });
    // the requester may not approve their own step (four eyes): the server says so, the call itself is what counts here
    const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/tasks/${encodeURIComponent(w.a)}/approve`));
    await page.click('[data-why] [data-why-act="approve"]');
    const body = (await sent).postDataJSON() as { step?: string };
    expect(body.step).toMatch(/\S/);
    expect(errors).toEqual([]);
    await page.close();
  }, 30_000);

  it('Inbox → Jobs: each task row has its status line; the row unfolds to the banner', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks?wide`);
    await page.waitForSelector(`[data-job-row="${w.b}"] [data-why-line]`);
    expect(await page.textContent(`[data-job-row="${w.b}"] [data-why-line]`)).toMatch(/^Stopped: the daily model budget of \$10 is spent; it does not go on by itself, even tomorrow · since \d\d:\d\d · Raise the daily budget$/);
    expect(await page.getAttribute(`[data-job-row="${w.a}"] [data-why-line]`, 'data-why-line')).toBe('approval');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'inbox-jobs-1440.png'), fullPage: false });
    expect(errors).toEqual([]);
    await page.close();
  });

  it('a task that stalled: one row of Needs you with its button, the banner as its card; the job says it too', async () => {
    const page = await fresh(1440, 900, { stalled: true });
    await page.goto(`${w.url}/#inbox`);
    await page.waitForSelector(`[data-key="why:${w.c}"]`);
    expect(await page.locator(`[data-key="why:${w.c}"]`).count()).toBe(1);
    expect(await page.locator(`[data-key^="step:${w.c}/"]`).count()).toBe(0);
    expect(await page.textContent(`[data-key="why:${w.c}"] [data-why-chip]`)).toBe('Stalled');
    expect(await page.textContent(`[data-key="why:${w.c}"] .nact [data-why-act]`)).toBe('Open the session');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'needs-you-stalled-1440.png'), fullPage: false });
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.c)}`);
    await page.waitForSelector('[data-why="stalled"]');
    expect(await page.getAttribute('[data-why]', 'data-why-stalled')).toBe('38');
    expect(await page.textContent('[data-why] [data-why-text]')).toMatch(/^Stalled: no progress for 38 min while step research/);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-stalled-1440.png'), fullPage: false });
    expect(errors).toEqual([]);
    await page.close();
  });

  it('the phone at 390: the banner wraps, its buttons fit, nothing scrolls sideways', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.b)}`);
    await page.waitForSelector('[data-why="budget-day"]');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-budget-390.png'), fullPage: false });
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.c)}`);
    await page.waitForSelector('[data-why="verify-failed"]');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-verify-390.png'), fullPage: false });
    expect(errors).toEqual([]);
    await page.close();
  });
});
