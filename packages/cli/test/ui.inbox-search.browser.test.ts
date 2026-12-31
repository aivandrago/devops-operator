/**
 * The Inbox's search (owner 2026-12-29) in a real browser: one field under the tabs of
 * every Inbox tab; words filter the tab as they are typed and are marked, "N of M · Clear"; a key that the tab does not
 * show offers "Open <key>" in any state; core finds words in a task's questions; the words are the address's ?q= (a
 * reload, a tab and Back keep them); "/" focuses the field, Esc clears it. A real serve with a scripted model, sample
 * data only. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the previews (Haze 1440
 * and 390, Dusk 1440).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-isearch-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], quiet);
  await run(['task', 'new', 'PLAT-8', 'Rotate the bastion key', ...common], quiet);
  // a question asked on PLAT-8: only core's search finds its words (the list does not hold them)
  const st = openProfileState(join(dir, 'data'), 'acme');
  st.audit({ task: 'PLAT-8', actor: 'core', kind: 'ask.asked', data: { kind: 'preflight', questions: [{ id: 'q1', text: 'Which jumphost fingerprint is the right one?', node: 'svc' }] } });
  st.close();
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  return { url: `http://127.0.0.1:${port}`, token, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const SAMPLE_TASKS = [
  { key: 'acme/api#41', title: 'Bump the base image of api', state: 'Executing', playbook: 'pb-dependency-bump', env: 'staging', created: now - 5_400_000, updated: now - 60_000, spent: 0.42 },
  { key: 'OPS-120', title: 'Restart the stuck payment worker', state: 'AwaitingApproval', playbook: 'p2-restart-pod', env: 'prod-eu', created: now - 7_200_000, updated: now - 300_000, spent: 0.11 },
  { key: 'OPS-121', title: 'Renew the TLS certificate of shop', state: 'Done', playbook: 'p4-cert', env: 'prod-eu', created: now - 9_000_000, updated: now - 1_800_000, spent: 0.2 },
  { key: 'OPS-4', title: 'Clean old CI caches', state: 'Failed', playbook: 'p1-cleanup', env: 'ci', created: now - 30 * 86_400_000, updated: now - 29 * 86_400_000, spent: 0.05 },
];
const WORK = [
  { id: 31, title: 'Inbox restructure', status: 'running', progress: 'Jobs tab: list and session', repo: 'acme/dop', product: 'dop', kind: 'feature', links: [], created: now - 3_600_000, updated: now - 120_000, duration: 3_480_000 },
];

async function sample(page: Page) {
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: [...(await res.json() as unknown[]), ...SAMPLE_TASKS.map((t) => ({ workspace: 'acme', ...t }))] });
  }));
  await page.route('**/api/work?status=all', safeRoute((r) => r.fulfill({ json: { items: WORK, products: ['dop'], counts: { active: 1, running: 1, waiting: 0, done: 0, all: 1 } } })));
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json() as Record<string, unknown>;
    j.approvals = [{ task: 'OPS-120', step: 'restart', title: 'Restart the stuck payment worker', tier: 'W1', env: 'prod-eu', since: now - 300_000, does: 'kubectl rollout restart deploy/payment-worker' }];
    await r.fulfill({ json: j });
  }));
}

async function signIn(page: Page, url: string, token: string, hash: string) {
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  if (!await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 10_000 }).then(() => true, () => false)) {
    await page.reload();
    if (await page.$('input[aria-label="API token"]')) { await page.fill('input[aria-label="API token"]', token); await page.click('button:has-text("Sign in")'); }
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 });
  }
}
const hash = (page: Page) => page.evaluate(() => decodeURIComponent(location.hash));
const Q = '[data-isearch-q]';
/** The rows of Needs you that are shown (not hidden by the search). */
const needRows = (page: Page) => page.$$eval('[data-needs-top] .nrow', (xs) => xs.filter((x) => !(x as HTMLElement).closest('[hidden]')).map((x) => x.getAttribute('data-key')));
const jobRows = (page: Page) => page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.map((x) => x.getAttribute('data-job-row')));
const count = (page: Page) => page.getAttribute('[data-isearch-count]', 'data-isearch-count').catch(() => null);

describe.skipIf(!PW)('Inbox search', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (at: string, width = 1440, height = 900, theme?: string) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page);
    await page.goto(`${w.url}/`);
    await page.evaluate((t) => { if (t) localStorage.setItem('dop-theme', t); else localStorage.removeItem('dop-theme'); localStorage.removeItem('dop-jobs-f'); localStorage.setItem('dop-jobs-fold', '1'); }, theme ?? '');
    await signIn(page, w.url, w.token, at);
    return page;
  };

  it('words filter Needs you as they are typed, marked, "N of M · Clear"; the address keeps them; Esc clears; "/" focuses', async () => {
    const page = await fresh('#inbox/needs');
    await page.waitForSelector('[data-needs-top] .nrow[data-key="step:OPS-120/restart"]');
    // a label, a placeholder, a polite status
    expect(await page.getAttribute(Q, 'placeholder')).toBe('Search by number or word');
    expect(await page.textContent('label[for=isearch-q]')).toBe('Search by number or word');
    expect(await page.getAttribute('[data-isearch-n]', 'aria-live')).toBe('polite');
    const all = (await needRows(page)).length;
    expect(all).toBeGreaterThanOrEqual(1);
    // "/" goes to the field (not while typing elsewhere)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('/');
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).matches('[data-isearch-q]'))).toBe(true);
    const len = await page.evaluate(() => history.length);
    await page.keyboard.type('Payment');
    await expect.poll(() => needRows(page)).toEqual(['step:OPS-120/restart']);
    const m = Number((await count(page))!.split('/')[1]);
    expect(m).toBeGreaterThanOrEqual(all);
    expect(await count(page)).toBe(`1/${m}`);
    expect(await page.textContent('[data-isearch-n]')).toBe(`1 of ${m} · Clear`);
    expect(await page.textContent('[data-key="step:OPS-120/restart"] mark.qhit')).toBe('payment');
    expect(await hash(page)).toBe('#inbox/needs?q=Payment');
    expect(await page.evaluate(() => history.length)).toBe(len);
    // two words: both must be there, anywhere in the row
    await page.fill(Q, 'stuck  payment');
    await expect.poll(() => needRows(page)).toEqual(['step:OPS-120/restart']);
    await page.fill(Q, 'tls payment');
    await expect.poll(() => count(page)).toBe(`0/${m}`);
    // Clear, then Esc clears too
    await page.click('[data-isearch-clear]');
    await expect.poll(() => needRows(page).then((x) => x.length)).toBe(all);
    expect(await hash(page)).toBe('#inbox/needs');
    expect(await page.$('[data-isearch-count]')).toBeNull();
    await page.fill(Q, 'payment');
    await expect.poll(() => needRows(page)).toEqual(['step:OPS-120/restart']);
    await page.press(Q, 'Escape');
    await expect.poll(() => needRows(page).then((x) => x.length)).toBe(all);
    expect(await page.inputValue(Q)).toBe('');
    // a reload keeps the words
    await page.fill(Q, 'payment');
    await page.waitForFunction(() => location.hash === '#inbox/needs?q=payment');
    await page.reload();
    await page.waitForSelector('[data-isearch-count]');
    expect(await page.inputValue(Q)).toBe('payment');
    expect(await needRows(page)).toEqual(['step:OPS-120/restart']);
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, 'inbox-search-needs-1440-haze.png') });
    }
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('a key works across tabs and states: "Open OPS-121" from Needs you, an ended job in Jobs, a bare number, a tab keeps the words', async () => {
    const page = await fresh('#inbox/needs');
    await page.waitForSelector(Q);
    // OPS-121 ended (Done): Needs you does not show it, the way to it is offered
    await page.fill(Q, 'ops-121');
    await page.waitForSelector('[data-isearch-open="OPS-121"]');
    expect(await page.getAttribute('[data-isearch-open="OPS-121"]', 'href')).toBe('#task/OPS-121');
    expect(await page.textContent('[data-isearch-open="OPS-121"]')).toBe('Open OPS-121 · Done');
    // OPS-4 is a key of its own: never OPS-41 or OPS-120; a Failed task a month old
    await page.fill(Q, 'OPS-4');
    await page.waitForSelector('[data-isearch-open="OPS-4"]');
    expect(await page.$$eval('[data-isearch-open]', (xs) => xs.map((x) => x.getAttribute('data-isearch-open')))).toEqual(['OPS-4']);
    // the key in the tab: no "Open", the row is there
    await page.fill(Q, 'OPS-120');
    await expect.poll(() => needRows(page)).toEqual(['step:OPS-120/restart']);
    expect(await page.$('[data-isearch-open]')).toBeNull();
    // the tab keeps the words: Jobs filters by them
    await page.click('[data-itab=tasks]');
    await page.waitForSelector('[data-itab=tasks][aria-selected=true]');
    expect(await hash(page)).toBe('#inbox/tasks?q=OPS-120');
    await expect.poll(() => jobRows(page)).toEqual(['OPS-120']);
    expect(await page.inputValue(Q)).toBe('OPS-120');
    // a bare number is the end of a key: acme/api#41
    await page.fill(Q, '41');
    await expect.poll(() => jobRows(page)).toEqual(['acme/api#41']);
    // an issue key, whole
    await page.fill(Q, 'acme/api#41');
    await expect.poll(() => jobRows(page)).toEqual(['acme/api#41']);
    // the real PLAT-8 from Findings: "Open PLAT-8" opens its task page
    await page.click('[data-itab=findings]');
    await page.waitForSelector('[data-itab=findings][aria-selected=true]');
    await page.fill(Q, 'plat-8');
    await page.waitForSelector('[data-isearch-open="PLAT-8"]');
    await page.click('[data-isearch-open="PLAT-8"]');
    await page.waitForFunction(() => location.hash === '#task/PLAT-8');
    await page.waitForSelector('text=Rotate the bastion key');
    // Back: Findings with the words
    await page.goBack();
    await page.waitForFunction(() => location.hash.startsWith('#inbox/findings'));
    await page.waitForSelector('[data-isearch-open="PLAT-8"]');
    expect(await page.inputValue(Q)).toBe('plat-8');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Jobs: words filter and mark the rows; core finds a task by its question; Back restores the words and the scroll', async () => {
    const page = await fresh('#inbox/tasks', 1440, 600);
    await page.waitForSelector('[data-jobs-list] [data-job-row="PLAT-7"]');
    await page.fill(Q, 'node group');
    await expect.poll(() => jobRows(page)).toEqual(['PLAT-7']);
    expect(await page.$$eval('[data-job-row="PLAT-7"] .nti mark.qhit', (xs) => xs.map((x) => x.textContent))).toEqual(['node', 'group']);
    // the words of a question asked on PLAT-8 are not in the list: core's search finds them
    await page.fill(Q, 'jumphost fingerprint');
    await expect.poll(() => jobRows(page)).toEqual(['PLAT-8']);
    expect(await hash(page)).toBe('#inbox/tasks?q=jumphost fingerprint');
    // Back restores: the words in the field, the list filtered, the scroll where it was
    await page.fill(Q, 'a');
    await page.waitForFunction(() => location.hash === '#inbox/tasks?q=a' && document.querySelectorAll('[data-jobs-list] [data-job-row]').length > 2);
    await page.evaluate(() => window.scrollTo(0, 120));
    const y = await page.evaluate(() => scrollY);
    const before = await jobRows(page);
    await page.click('[data-job-row="PLAT-7"] .nti');
    await page.waitForFunction(() => location.hash === '#inbox/tasks/PLAT-7');
    await page.goBack();
    await page.waitForFunction(() => location.hash === '#inbox/tasks?q=a');
    await page.waitForSelector('[data-isearch-count]');
    expect(await page.inputValue(Q)).toBe('a');
    expect(await jobRows(page)).toEqual(before);
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(y);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('at phone width and in Dusk: the field takes the width, nothing runs off the page', async () => {
    const page = await fresh('#inbox/needs?q=payment', 390, 844);
    await page.waitForSelector('[data-isearch-count]');
    const geo = await page.evaluate(() => {
      const i = document.querySelector('[data-isearch-q]')!.getBoundingClientRect();
      return { left: i.left, right: i.right, over: document.documentElement.scrollWidth - innerWidth };
    });
    expect(geo.left).toBeGreaterThanOrEqual(0);
    expect(geo.right).toBeLessThanOrEqual(390);
    expect(geo.right - geo.left).toBeGreaterThan(250);
    expect(geo.over).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'inbox-search-needs-390-haze.png') });
    await page.close();
    const dusk = await fresh('#inbox/tasks?q=ops', 1440, 900, 'dark');
    await dusk.waitForSelector('[data-isearch-count]');
    if (SHOTS) {
      await dusk.screenshot({ path: join(SHOTS, 'inbox-search-jobs-1440-dusk.png') });
      await dusk.setViewportSize({ width: 390, height: 844 });
      await dusk.waitForTimeout(200);
      await dusk.screenshot({ path: join(SHOTS, 'inbox-search-jobs-390-dusk.png') });
    }
    expect(errors).toEqual([]);
    await dusk.close();
  }, 120_000);
});
