/**
 * Close a failed or blocked task (core task-close.ts, owner 2026-12-30) in a real browser over a real serve: Close… on
 * the task page (the reasons, Duplicate of…, the closed line and Undo), Select on Jobs (the boxes, Select all, the bar,
 * one confirmation with the count, the Closed filter, Undo for all), the boxes of Why tasks fail (Select all of a cause,
 * Dismiss fixes); the phone at 390.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze, 1440 and 390).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-close-ui-'));
  const script = join(dir, 'script.json');
  // a playbook that was not offered: each task blocks before its plan
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'nope', environment: 'staging', inputs: [], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const blocked = async (title: string) => {
    const t = (await call('POST', '/api/tasks', { title })).body.task as string;
    for (let i = 0; i < 50 && (await call('GET', `/api/tasks/${t}`)).body.task.state !== 'Blocked'; i++) await new Promise((r) => setTimeout(r, 100));
    return t;
  };
  // four tasks: two failed (blocked, then stopped by a person), two blocked
  const keys = [await blocked('Rotate the staging certificate'), await blocked('Clean the build cache on the runner'), await blocked('Raise the disk of the database host'), await blocked('Add a runbook link to DiskSpaceHigh')];
  // only a person stops (SPEC §5.13): the token signs in as the dashboard does
  const cookie = (await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })).headers.get('set-cookie')!.split(';')[0]!;
  for (const k of keys.slice(0, 2)) await fetch(`${url}/api/tasks/${k}/stop`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-DOP': '1' }, body: JSON.stringify({ reason: 'done by hand' }) });
  return { url, token, keys, call, stop: async () => { ac.abort(); await done; } };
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

describe.skipIf(!PW)('Close a task', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  const dialogs: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (width = 1440, height = 900) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => { dialogs.push(d.message()); void d.accept(); });
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); localStorage.setItem('dop-jobs-f', 'all'); });
    await signIn(page, w.url, w.token);
    return page;
  };
  const closed = async () => (await w.call('GET', '/api/tasks?view=list')).body as unknown as { key: string; state: string; closed?: { by: string; reason: string; duplicateOf?: string } }[];

  it('the task page: Close… with a reason, Duplicate of… asks for the task; the closed line and Undo', async () => {
    const page = await fresh();
    const [a, b2] = w.keys;
    await page.goto(`${w.url}/#task/${encodeURIComponent(a!)}`);
    await page.click(`[data-task-close="${a}"]`);
    await page.waitForSelector('[data-close-form="1"]');
    expect(await page.$$eval('[data-close-why]', (xs) => xs.map((x) => x.textContent))).toEqual(['Obsolete', 'Done another way', 'Duplicate of…', 'Won\'t do']);
    // no reason: it says so and sends nothing
    await page.click('[data-close-go]');
    expect(await page.textContent('[data-close-form] .ferr')).toBe('Pick why it needs nothing more.');
    await page.click('[data-close-why="duplicate"]');
    expect(await page.isVisible('[data-close-dup]')).toBe(true);
    await page.click('[data-close-go]');
    expect(await page.textContent('[data-close-form] .ferr')).toBe('Say which task it repeats.');
    await page.fill('[data-close-dup]', b2!);
    await page.fill('[data-close-comment]', 'same certificate');
    if (SHOTS) { await page.locator('[data-close-form]').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'task-close-form-1440-haze.png') }); }
    await page.click('[data-close-go]');
    await page.waitForSelector('[data-task-closed="duplicate"]');
    expect(await page.textContent('[data-task-closed] .jclosed')).toMatch(new RegExp(`^Closed by lee: duplicate of ${b2} \\(same certificate\\)`));
    expect((await closed()).find((t) => t.key === a)!.closed).toMatchObject({ by: 'lee', reason: 'duplicate', duplicateOf: b2 });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-closed-1440-haze.png') });
    await page.click(`[data-task-closed] [data-close-undo="${a}"]`);
    await page.waitForSelector(`[data-task-close="${a}"]`);
    expect((await closed()).find((t) => t.key === a)!.closed).toBeUndefined();
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Jobs: Select, Select all, Close… once with the count; Closed lists them; Undo for all brings them back', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks?wide`);
    await page.waitForSelector('[data-jobs-select]');
    // no closed task yet: no Closed chip
    expect(await page.$('[data-jobs-f="closed"]')).toBeNull();
    await page.click('[data-jobs-select]');
    await page.waitForSelector('[data-tbulk-wrap]');
    expect(await page.$$eval('[data-tsel]', (xs) => xs.length)).toBe(4);
    expect(await page.isVisible('[data-tbulk]')).toBe(false);
    await page.check(`[data-tsel="${w.keys[0]}"]`);
    expect(await page.textContent('[data-tbulk-n]')).toBe('1 selected');
    await page.check('[data-tsel-all]');
    await page.waitForFunction(() => document.querySelector('[data-tbulk-n]')?.textContent === '4 selected');
    expect(await page.$$eval('[data-tsel]', (xs) => xs.every((x) => (x as HTMLInputElement).checked))).toBe(true);
    await page.click('[data-tbulk-close]');
    await page.click('[data-close-why="obsolete"]');
    expect(await page.textContent('[data-close-go]')).toBe('Close 4');
    expect(await page.textContent('[data-close-blocked]')).toContain('2 blocked tasks: Close stops them first');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'tasks-bulk-close-1440-haze.png') });
    await page.click('[data-close-go]');
    await page.waitForFunction(() => /Closed 4/.test(document.getElementById('toast')?.textContent ?? ''));
    expect(dialogs.at(-1)).toBe('Close 4 tasks as obsolete? 2 blocked tasks are stopped first. They leave the lists; Jobs → Closed keeps them.');
    const after = await closed();
    expect(w.keys.map((k) => after.find((t) => t.key === k)!.closed?.reason)).toEqual(['obsolete', 'obsolete', 'obsolete', 'obsolete']);
    expect(w.keys.map((k) => after.find((t) => t.key === k)!.state)).toEqual(['Failed', 'Failed', 'Failed', 'Failed']);
    // out of the default lists, under Closed with who and why
    await page.waitForSelector('[data-jobs-f="closed"]');
    expect(await page.$$eval('[data-job-row]', (xs) => xs.map((x) => x.getAttribute('data-job-row')))).not.toContain(w.keys[0]);
    expect(await page.textContent('[data-jobs-n="closed"]')).toBe('4');
    await page.click('[data-jobs-f="closed"]');
    await page.waitForSelector('[data-jgroup="closed"]');
    expect(await page.textContent('[data-jgroup="closed"]')).toBe('Closed · 4');
    expect(await page.$$eval('[data-job-row] [data-closed]', (xs) => xs.map((x) => x.textContent!.split(' · ')[0]))).toEqual(Array(4).fill('Closed by lee: obsolete'));
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'tasks-closed-1440-haze.png') });
    // the toast's Undo takes all four back
    await page.click('#toast button');
    await page.waitForFunction(() => /back in the lists/.test(document.getElementById('toast')?.textContent ?? ''));
    expect((await closed()).filter((t) => t.closed)).toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Why tasks fail: a box on each row, Select all of a cause, Close… and Dismiss fixes', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector('[data-tbulk-wrap]');
    const rows = await page.$$eval('[data-fail-item] [data-tsel]', (xs) => xs.map((x) => x.getAttribute('data-tsel')));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const group = await page.$('[data-tsel-group]');
    if (group) { await group.check(); await page.waitForFunction(() => /selected/.test(document.querySelector('[data-tbulk-n]')?.textContent ?? '') && !document.querySelector('[data-tbulk]')!.hasAttribute('hidden')); }
    else await page.check(`[data-tsel="${rows[0]}"]`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'failures-bulk-1440-haze.png') });
    const picked = Number((await page.textContent('[data-tbulk-n]'))!.split(' ')[0]);
    await page.click('[data-tbulk-dismiss]');
    await page.waitForFunction(() => /Dismissed/.test(document.getElementById('toast')?.textContent ?? ''));
    expect(dialogs.at(-1)).toBe(`Dismiss the fixes of ${picked} failure${picked === 1 ? '' : 's'}? They count as resolved in Why tasks fail; the tasks stay as they are.`);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('the phone at 390: Select and the bar fit; the Close form fits', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-jobs-select]');
    await page.click('[data-jobs-select]');
    await page.check(`[data-tsel="${w.keys[2]}"]`);
    await page.click('[data-tbulk-close]');
    await page.click('[data-close-why="wont-do"]');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'tasks-bulk-close-390-haze.png') });
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.keys[3]!)}`);
    await page.click(`[data-task-close="${w.keys[3]}"]`);
    await page.click('[data-close-why="done-another-way"]');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-close-form-390-haze.png') });
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
