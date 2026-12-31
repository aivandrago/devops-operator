/**
 * Inbox → Jobs, the expanded list (owner 2026-12-22) in a real browser: ⤢ gives the jobs the full width with the
 * columns that do not fit beside the session (status, step, running for, cost, waiting on, last update); the same
 * button, Esc or a click on a job folds it (the job opens in the split); #inbox/tasks opens it, the chat on the right, until
 * the person folds it (⤡ or Esc keep dop-jobs-fold, ⤢ clears it; owner 2026-12-24); #inbox/tasks?wide[&f=…][&q=…] survives a reload
 * and Back/Forward; its chips count as the list's own chips do (one number everywhere); live redraws keep the mode,
 * the filter, the words and the focus; a phone has no button. A real serve with a scripted model, sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the preview (1440, dusk).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { noonZone } from './noon-zone.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

const QUESTION = 'Which node group: blue or green?';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-jobs-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: [QUESTION], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], quiet);
  await run(['task', 'new', 'PLAT-8', 'Rotate the bastion key', ...common], quiet);
  // PLAT-8 could not use its Credential: the job shows the access card instead of failing
  const st = openProfileState(join(dir, 'data'), 'acme');
  st.audit({ task: 'PLAT-8', actor: 'broker', kind: 'cred.failed', data: { credential: 'ssh-bastion', error: 'no connection "ssh-bastion" in workspace acme' } });
  st.close();
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) as unknown };
  };
  return { url, token, call, audit: (kinds: string[]) => { const s = openProfileState(join(dir, 'data'), 'acme'); try { return s.auditOf(kinds, {}); } finally { s.close(); } }, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const SAMPLE_TASKS = [
  { key: 'acme/api#41', title: 'Bump the base image of api', state: 'Executing', playbook: 'pb-dependency-bump', env: 'staging', created: now - 5_400_000, updated: now - 60_000, spent: 0.42 },
  { key: 'OPS-120', title: 'Restart the stuck payment worker', state: 'AwaitingApproval', playbook: 'p2-restart-pod', env: 'prod-eu', created: now - 7_200_000, updated: now - 300_000, spent: 0.11 },
  { key: 'OPS-121', title: 'Renew the TLS certificate of shop', state: 'Done', playbook: 'p4-cert', env: 'prod-eu', created: now - 9_000_000, updated: now - 1_800_000, spent: 0.2 },
  { key: 'OPS-99', title: 'Clean old CI caches', state: 'Done', playbook: 'p1-cleanup', env: 'ci', created: now - 3 * 86_400_000, updated: now - 2 * 86_400_000, spent: 0.05 },
];
const WORK = [
  { id: 31, title: 'Inbox restructure', status: 'running', progress: 'Jobs tab: list and session', repo: 'acme/dop', product: 'dop', kind: 'feature', links: [], created: now - 3_600_000, updated: now - 120_000, duration: 3_480_000 },
  { id: 32, title: 'Release notes for 1.2', status: 'done', progress: 'published', repo: 'acme/site', product: 'site', kind: 'docs', links: [], created: now - 86_400_000, updated: now - 4_000_000, duration: 80_000_000 },
];

/** Sample jobs over the real ones; our own development; an approval of a real job in Needs you; the connection test. */
async function sample(page: Page) {
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: [...(await res.json() as unknown[]), ...SAMPLE_TASKS.map((t) => ({ workspace: 'acme', ...t }))] });
  }));
  await page.route('**/api/work?status=all', safeRoute((r) => r.fulfill({ json: { items: WORK, products: ['dop', 'site'], counts: { active: 1, running: 1, waiting: 0, done: 1, all: 2 } } })));
  await page.route('**/api/work/31', safeRoute((r) => r.fulfill({ json: { ...WORK[0], history: [{ at: now - 3_600_000, status: 'running', progress: 'started' }] } })));
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json() as Record<string, unknown>;
    j.approvals = [{ task: 'OPS-120', step: 'restart', title: 'Restart the stuck payment worker', tier: 'W1', env: 'prod-eu', since: now - 300_000, does: 'kubectl rollout restart deploy/payment-worker' }];
    await r.fulfill({ json: j });
  }));
  // Test connection is read-only; here it never leaves the machine
  await page.route('**/api/connections/test', safeRoute((r) => r.fulfill({ json: { ok: true, note: 'signed in as dop-bot (sample)' } })));
}

async function signIn(page: Page, url: string, token: string, hash = '#inbox') {
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  // once more if the first click landed while the form was drawn again
  if (!await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 10_000 }).then(() => true, () => false)) {
    await page.reload();
    if (await page.$('input[aria-label="API token"]')) { await page.fill('input[aria-label="API token"]', token); await page.click('button:has-text("Sign in")'); }
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 }).catch(async (e) => {
      const seen = await page.evaluate(() => `${location.hash} | ${(document.body.innerText || '').slice(0, 300).replace(/\s+/g, ' ')}`);
      throw new Error(`not signed in: ${seen} (${(e as Error).message.split('\n')[0]})`);
    });
  }
}
const hash = (page: Page) => page.evaluate(() => decodeURIComponent(location.hash));
const rows = (page: Page) => page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.map((x) => x.getAttribute('data-job-row')));
const visible = (page: Page, sel: string) => page.evaluate((s) => { const e = document.querySelector(s) as HTMLElement | null; return !!e && e.getClientRects().length > 0; }, sel);
/** The list's width, read in one go (a live redraw may swap the node between two calls). */
const listWidth = (page: Page) => page.waitForFunction(() => { const e = document.querySelector('[data-jobs-list]'); const r = e && e.getBoundingClientRect(); return r && r.width > 0 ? r.width : 0; }).then((x) => x.jsonValue() as Promise<number>);
const burst = (page: Page) => page.evaluate(async () => {
  const w = window as unknown as { refresh(byItself?: boolean): Promise<void> };
  await Promise.all(Array.from({ length: 5 }, () => w.refresh(true)));
  await new Promise((r) => setTimeout(r, 300));
});

describe.skipIf(!PW)('Inbox → Jobs expanded', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (width = 1440, height = 900, at = '#inbox') => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce', timezoneId: noonZone() });
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page);
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.removeItem('dop-jobs-f'); });
    await signIn(page, w.url, w.token, at);
    return page;
  };

  it('#inbox/tasks opens the expanded list with the chat on the right; ⤡ and Esc fold it and the fold is kept, ⤢ clears it; a click on a job folds it', async () => {
    const page = await fresh();
    const fold = () => page.evaluate(() => localStorage.getItem('dop-jobs-fold'));
    const chatW = () => page.evaluate(() => document.querySelector('[data-chatpanel]')!.getBoundingClientRect().width);
    // Needs you: the chat column's width, the same on every Inbox tab (owner 2026-12-24)
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-needs-top]');
    await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'visible' });
    const needsChat = await chatW();
    expect(needsChat).toBeGreaterThanOrEqual(360);
    // #inbox/tasks: the expanded list (the address replaced, no history entry), its columns, the chat on the right
    const len = await page.evaluate(() => history.length);
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide');
    await page.waitForSelector('[data-jobs-wide=all] [data-jgroup]');
    const btn = '[data-jobs-expand]';
    expect(await page.getAttribute(btn, 'aria-label')).toBe('Collapse tasks');
    expect(await page.getAttribute(btn, 'aria-pressed')).toBe('true');
    expect(await page.getAttribute(btn, 'title')).toBeTruthy();
    expect(await page.textContent(btn)).toBe('⤡');
    expect(await page.$('[data-job-detail]')).toBeNull();
    expect(await visible(page, '[data-chatpanel]')).toBe(true);
    await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'visible' });
    expect(Math.abs((await chatW()) - needsChat)).toBeLessThanOrEqual(1);
    const geo = await page.evaluate(() => {
      const l = document.querySelector('[data-jobs-list]')!.getBoundingClientRect(), c = document.querySelector('[data-chatpanel]')!.getBoundingClientRect();
      return { listRight: l.right, chatLeft: c.left, scroll: document.documentElement.scrollWidth - innerWidth };
    });
    expect(geo.listRight).toBeLessThanOrEqual(geo.chatLeft + 1);
    expect(geo.scroll).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => history.length)).toBeLessThanOrEqual(len + 1);
    expect(await fold()).toBeNull();
    const wide = await listWidth(page);
    // the rows of Needs you (owner 2026-12-25), in three groups: Waits for you, Running, Done (with its period)
    expect(await page.$$eval('[data-jgroup]', (xs) => xs.map((x) => x.getAttribute('data-jgroup')))).toEqual(['you', 'running', 'done']);
    const api = page.locator('[data-job-row="acme/api#41"]');
    expect(await api.getAttribute('class')).toMatch(/\bnrow\b/);
    expect(await api.locator('.nkind').textContent()).toBeTruthy();
    expect(await api.locator('.nmeta').textContent()).toMatch(/stage 5 of 6.*\$0\.42/);
    expect(await api.getAttribute('data-jw-wait')).toBe('agent');
    expect(await api.getAttribute('data-jg')).toBe('running');
    for (const id of ['PLAT-7', 'OPS-120']) expect(await page.getAttribute(`[data-job-row="${id}"]`, 'data-jg'), id).toBe('you');
    expect(await page.getAttribute('[data-job-row="OPS-121"]', 'data-jg')).toBe('done');
    // the age: started for a running job, ended for a done one
    expect(await page.getAttribute('[data-job-row="OPS-121"] .nage', 'title')).toMatch(/^ended /);
    expect(await api.locator('.nage').getAttribute('title')).toMatch(/^started /);
    // Done shows today by default: the job that ended two days ago waits behind 7 days
    expect(await page.$('[data-job-row="OPS-99"]')).toBeNull();
    expect(await page.getAttribute('[data-jobs-p=today]', 'aria-pressed')).toBe('true');
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(SHOTS, 'jobs-wide-1440-dusk.png') });
    }
    // the same button (⤡) folds it, and the fold is kept: #inbox/tasks opens the list beside the session from then on
    await page.click(btn);
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-job-detail]');
    expect(await page.getAttribute(btn, 'aria-label')).toBe('Expand tasks');
    expect(await page.textContent(btn)).toBe('⤢');
    expect(await visible(page, '[data-chatpanel]')).toBe(true);
    expect(Math.abs((await chatW()) - needsChat)).toBeLessThanOrEqual(1);
    expect(await fold()).toBe('1');
    const narrow = await listWidth(page);
    expect(wide).toBeGreaterThan(narrow * 1.8);
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-job-detail]');
    await page.waitForTimeout(300);
    expect(await hash(page)).toBe('#inbox/tasks');
    // ⤢ clears it: #inbox/tasks opens expanded again
    await page.click(btn);
    await page.waitForSelector('[data-jobs-wide]');
    expect(await fold()).toBeNull();
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide');
    await page.waitForSelector('[data-jobs-wide]');
    // Esc folds it and keeps the fold too
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-job-detail]');
    expect(await fold()).toBe('1');
    // Esc folds it (not while the search has words: Esc clears those first, as the field does)
    await page.click(btn);
    await page.waitForSelector('[data-jobs-wide]');
    await page.fill('[data-jobs-search]', 'zzz');
    await page.press('[data-jobs-search]', 'Escape');
    await page.waitForTimeout(200);
    expect(await hash(page)).toMatch(/^#inbox\/tasks\?wide/);
    await page.fill('[data-jobs-search]', '');
    await page.press('[data-jobs-search]', 'Escape');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-job-detail]');
    // a click on a job: the split again, with its session and its conversation
    await page.click(btn);
    await page.waitForSelector('[data-jobs-wide] [data-job-row="PLAT-7"]');
    await page.click('[data-jobs-wide] [data-job-row="PLAT-7"] .nti');
    await page.waitForFunction(() => location.hash === '#inbox/tasks/PLAT-7');
    await page.waitForSelector('[data-job-detail="PLAT-7"]');
    expect(await page.$('[data-jobs-wide]')).toBeNull();
    await page.waitForFunction(() => document.querySelector('[data-chattitle]')?.textContent?.startsWith('PLAT-7'));
    expect(await visible(page, '[data-chatpanel]')).toBe(true);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('the address: ?wide with its filter and words survives a reload, Back and Forward step through it', async () => {
    const page = await fresh(1440, 900, '#inbox/tasks?wide&f=running&q=api');
    await page.waitForSelector('[data-jobs-wide=running]');
    expect(await page.getAttribute('[data-jobs-f=running]', 'aria-pressed')).toBe('true');
    expect(await page.inputValue('[data-jobs-search]')).toBe('api');
    expect(await rows(page)).toEqual(['acme/api#41']);
    await page.reload();
    await page.waitForSelector('[data-jobs-wide=running] [data-job-row="acme/api#41"]');
    expect(await page.inputValue('[data-jobs-search]')).toBe('api');
    // the words follow the address as they are typed, without a history entry per letter
    const len = await page.evaluate(() => history.length);
    await page.fill('[data-jobs-search]', '');
    await page.type('[data-jobs-search]', 'pay');
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide&f=running&q=pay');
    expect(await page.evaluate(() => history.length)).toBe(len);
    // a chip is an entry: Back and Forward come through it
    await page.fill('[data-jobs-search]', '');
    await page.click('[data-jobs-f=you]');
    await page.waitForSelector('[data-jobs-wide=you]');
    expect(await hash(page)).toBe('#inbox/tasks?wide&f=you');
    await page.click('[data-jobs-f=done]');
    await page.waitForSelector('[data-jobs-wide=done]');
    await page.goBack();
    await page.waitForSelector('[data-jobs-wide=you]');
    expect(await page.getAttribute('[data-jobs-f=you]', 'aria-pressed')).toBe('true');
    await page.goBack();
    await page.waitForSelector('[data-jobs-wide=running]');
    await page.goForward();
    await page.waitForSelector('[data-jobs-wide=you]');
    // folded, Back brings the expanded list back
    await page.click('[data-jobs-expand]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.goBack();
    await page.waitForSelector('[data-jobs-wide=you]');
    // an odd filter: All
    await page.goto(`${w.url}/#inbox/tasks?wide&f=nope`);
    await page.waitForSelector('[data-jobs-wide=all]');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('the chips count as the list and the summary line do: one number everywhere', async () => {
    const page = await fresh();
    await page.evaluate(() => localStorage.setItem('dop-jobs-fold', '1')); // the list beside the session first
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-jobs-f=running] b');
    const chip = async (sel: string) => Number(await page.textContent(`${sel} b`));
    const run = await chip('[data-jobs-f=running]');
    const all = await chip('[data-jobs-f=all]');
    const you = await chip('[data-jobs-f=you]');
    expect(await page.$$eval('[data-jobs-f]', (xs) => xs.map((x) => x.firstChild!.textContent))).toEqual(['All', 'Waits for you', 'Running', 'Done', 'Ours']);
    // the summary line counts the same jobs: open = waiting for you + running, on both tabs of the Inbox
    for (const tab of ['tasks', 'needs']) {
      await page.goto(`${w.url}/#inbox/${tab}`);
      await page.waitForSelector(`[data-itab=${tab}][aria-selected=true]`);
      await page.waitForSelector('[data-ist=jobs]');
      expect(await page.textContent('[data-ist=jobs]'), tab).toMatch(new RegExp(`^${run + you} open task`));
    }
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-jobs-f=running] b');
    const endedToday = await page.$$eval('[data-jobs-list] [data-job-row][data-jstate=ended]', (xs) => xs.length);
    expect(await page.textContent('[data-jgroup=done] > span')).toBe(`Done · ${endedToday}`);
    await page.click('[data-jobs-expand]');
    await page.waitForSelector('[data-jobs-wide]');
    expect(await chip('[data-jobs-f=running]')).toBe(run);
    expect(await chip('[data-jobs-f=all]')).toBe(all);
    expect(await chip('[data-jobs-f=done]')).toBe(endedToday);
    // every job waiting for you is one Needs you lists or one that asks you
    await page.waitForSelector('[data-jobs-wide=all]');
    const yours = await page.$$eval('[data-job-row][data-jw-wait=you]', (xs) => xs.map((x) => x.getAttribute('data-job-row')));
    expect(yours).toEqual(expect.arrayContaining(['PLAT-7', 'OPS-120']));
    expect(await chip('[data-jobs-f=you]')).toBe(yours.length);
    // each chip shows as many rows as it says
    for (const k of ['running', 'you', 'done', 'ours', 'all']) {
      await page.click(`[data-jobs-f=${k}]`);
      await page.waitForSelector(`[data-jobs-wide=${k}]`);
      expect((await rows(page)).length, k).toBe(await chip(`[data-jobs-f=${k}]`));
    }
    expect(errors).toEqual([]);
    await page.close();
  }, 90_000);

  it('live redraws keep the expanded list, its filter, the words being typed and the focus', async () => {
    const page = await fresh(1440, 900, '#inbox/tasks?wide&f=all');
    await page.waitForSelector('[data-jobs-wide=all] [data-job-row="OPS-121"]');
    await page.click('[data-jobs-search]');
    await page.keyboard.type('certif');
    await page.waitForFunction(() => document.querySelectorAll('[data-jobs-list] [data-job-row]').length === 1);
    await burst(page);
    expect(await hash(page)).toBe('#inbox/tasks?wide&q=certif');
    expect(await page.$('[data-jobs-wide=all]')).not.toBeNull();
    expect(await page.evaluate(() => { const a = document.activeElement as HTMLInputElement; return [a.matches('[data-jobs-search]'), a.value]; })).toEqual([true, 'certif']);
    // typing on after the redraws: no letter lost
    await page.keyboard.type('icate');
    await burst(page);
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement).value)).toBe('certificate');
    expect(await rows(page)).toEqual(['OPS-121']);
    // the filter too
    await page.fill('[data-jobs-search]', '');
    await page.click('[data-jobs-f=running]');
    await page.waitForSelector('[data-jobs-wide=running]');
    await burst(page);
    expect(await page.getAttribute('[data-jobs-f=running]', 'aria-pressed')).toBe('true');
    expect(await page.$('[data-jobs-wide=running]')).not.toBeNull();
    expect(errors).toEqual([]);
    await page.close();
  }, 90_000);

  it('a phone has no expand button: its list is full screen already', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-job-row="PLAT-7"]');
    expect(await page.$('[data-jobs-expand]')).toBeNull();
    // an expanded address on a phone: the phone's own list
    await page.goto(`${w.url}/#inbox/tasks?wide`);
    await page.waitForSelector('[data-job-row="PLAT-7"]');
    expect(await page.$('[data-jobs-wide]')).toBeNull();
    expect(await page.$('[data-jobs-expand]')).toBeNull();
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);
});
