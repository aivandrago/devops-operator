/**
 * The Inbox without History (owner 2026-12-25) in a real browser: two tabs; #inbox/history (and an old link to it) lands
 * on Jobs, Done, 14 days; Done picks its period (Today · 7 days · 14 days); Jobs switches List | Timeline (the timeline
 * of where the time went, its period and totals, owner 2026-12-25); an
 * ended row says how its estimate did; the decided ones (answered and withdrawn) are in the fold of Needs you; the
 * approval card of a waiting job stays in Needs you and works there, its row links to the job, and the job's row in
 * Jobs unfolds the same card (one request either way). A real serve with a scripted model, sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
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
const D = 86_400_000, MIN = 60_000;
const SAMPLE_TASKS = [
  { key: 'acme/api#41', title: 'Bump the base image of api', state: 'Executing', playbook: 'pb-dependency-bump', env: 'staging', created: now - 90 * MIN, updated: now - MIN, spent: 0.42 },
  { key: 'OPS-120', title: 'Restart the stuck payment worker', state: 'AwaitingApproval', playbook: 'p2-restart-pod', env: 'prod-eu', created: now - 120 * MIN, updated: now - 5 * MIN, spent: 0.11 },
  { key: 'OPS-121', title: 'Renew the TLS certificate of shop', state: 'Done', playbook: 'p4-cert', env: 'prod-eu', created: now - 90 * MIN, updated: now - 30 * MIN, spent: 0.2,
    eta: { actual: { machine: 31 * MIN }, recorded: { p50: 25 * MIN, p80: 38 * MIN, n: 11, basis: '11 runs of p4-cert' }, accuracy: 1.24 } },
  { key: 'OPS-99', title: 'Clean old CI caches', state: 'Done', playbook: 'p1-cleanup', env: 'ci', created: now - 3 * D, updated: now - 2 * D, spent: 0.05 },
  { key: 'OPS-90', title: 'Move the logs bucket', state: 'Failed', playbook: 'p9-storage', env: 'prod-eu', created: now - 10 * D - 3_600_000, updated: now - 10 * D, spent: 0.3 },
  { key: 'OPS-80', title: 'Drop the old staging database', state: 'Done', playbook: 'p1-cleanup', env: 'staging', created: now - 20 * D, updated: now - 20 * D, spent: 0.1 },
];
const APPROVAL = { task: 'OPS-120', step: 'restart', title: 'Restart the stuck payment worker', tier: 'W1', env: 'prod-eu', since: now - 5 * MIN, does: 'kubectl rollout restart deploy/payment-worker' };
const dec = (id: number, title: string, x: Record<string, unknown>) => ({ id, title, question: `${title}?`, urgency: 'medium', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], allowText: true, you: true, mayAnswer: [], history: [], tags: [], createdBy: 'bob', created: now - 20 * D, revision: 1, ...x });
const DECISIONS = [dec(5, 'Keep the old cluster', { status: 'open' }), dec(4, 'Turn on the cost alerts', { status: 'answered', chosen: 'Yes', answer: { option: 'a' }, answeredBy: 'lee', answeredAt: now - 4 * D }),
  dec(3, 'Move the build cache', { status: 'cancelled', cancelledBy: 'lee', cancelledAt: now - 9 * D, cancelReason: 'done another way' })];

/** Sample jobs over the real ones; an approval that waits until it is approved (counted); the decisions. */
async function sample(page: Page, posted: string[]) {
  let waiting = true;
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: [...(await res.json() as unknown[]), ...SAMPLE_TASKS.map((t) => ({ workspace: 'acme', ...t }))] });
  }));
  await page.route('**/api/tasks/OPS-120/approve', safeRoute(async (r) => { posted.push(r.request().postData() ?? ''); waiting = false; await r.fulfill({ json: { ok: true } }); }));
  await page.route('**/api/work?status=all', safeRoute((r) => r.fulfill({ json: { items: [], products: [], counts: { active: 0, running: 0, waiting: 0, done: 0, all: 0 } } })));
  await page.route('**/api/decisions?*', safeRoute((r) => { const st = new URL(r.request().url()).searchParams.get('status') ?? 'all'; return r.fulfill({ json: { decisions: DECISIONS.filter((d) => st === 'all' || d.status === st), tags: [] } }); }));
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json() as Record<string, unknown>;
    j.approvals = waiting ? [APPROVAL] : [];
    await r.fulfill({ json: j });
  }));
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

describe.skipIf(!PW)('Inbox: History folded into Jobs and Needs you', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (posted: string[] = [], width = 1440, height = 900) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce', timezoneId: noonZone() });
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page, posted);
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.clear(); localStorage.setItem('dop-theme', 'dark'); });
    await signIn(page, w.url, w.token, '#inbox/needs');
    return page;
  };

  it('three tabs (Needs you, Findings, Jobs), no History; #inbox/history lands on Jobs, Done, 14 days (folded: the list beside the session; a phone: its own list)', async () => {
    const page = await fresh();
    await page.waitForSelector('[data-itab=needs][aria-selected=true]');
    expect(await page.$$eval('[data-itab]', (xs) => xs.map((x) => x.getAttribute('data-itab')))).toEqual(['needs', 'findings', 'tasks']);
    expect(await page.$('[data-itab=history]')).toBeNull();
    await page.goto(`${w.url}/#inbox/history`);
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide&f=done&p=14d');
    await page.waitForSelector('[data-jobs-wide=done] [data-job-row="OPS-90"]');
    expect(await page.getAttribute('[data-itab=tasks]', 'aria-selected')).toBe('true');
    expect(await page.getAttribute('[data-jobs-f=done]', 'aria-pressed')).toBe('true');
    expect(await page.getAttribute('[data-jobs-p="14d"]', 'aria-pressed')).toBe('true');
    // what ended in the last 14 days, newest first; nothing older, nothing still going
    expect(await rows(page)).toEqual(['OPS-121', 'OPS-99', 'OPS-90']);
    // folded: the list beside the session with the same filter and period
    await page.evaluate(() => localStorage.setItem('dop-jobs-fold', '1'));
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.goto(`${w.url}/#inbox/history`);
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-jobs-f=done][aria-pressed=true]');
    await page.waitForSelector('[data-job-detail]');
    expect(await page.$('[data-jobs-timeline]')).toBeNull(); // no folded timeline any more: Jobs → Timeline has it
    expect(await rows(page)).toEqual(['OPS-121', 'OPS-99', 'OPS-90']);
    await page.close();
    const phone = await fresh([], 390, 844);
    await phone.goto(`${w.url}/#inbox/history`);
    await phone.waitForFunction(() => location.hash === '#inbox/tasks');
    await phone.waitForSelector('[data-jobs-p="14d"][aria-pressed=true]');
    expect(await rows(phone)).toEqual(['OPS-121', 'OPS-99', 'OPS-90']);
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(errors).toEqual([]);
    await phone.close();
  }, 120_000);

  it('Done picks its period: today, 7 days, 14 days; in the address expanded, kept beside the session', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide');
    await page.waitForSelector('[data-jgroup=done] [data-jobs-p=today][aria-pressed=true]');
    const done = async () => (await rows(page)).filter((x) => ['OPS-121', 'OPS-99', 'OPS-90', 'OPS-80'].includes(x!));
    expect(await done()).toEqual(['OPS-121']);
    expect(await page.textContent('[data-jgroup=done] > span')).toBe('Done · 1');
    await page.click('[data-jobs-p="7d"]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide&p=7d');
    await page.waitForSelector('[data-job-row="OPS-99"]');
    expect(await done()).toEqual(['OPS-121', 'OPS-99']);
    await page.click('[data-jobs-p="14d"]');
    await page.waitForSelector('[data-job-row="OPS-90"]');
    expect(await done()).toEqual(['OPS-121', 'OPS-99', 'OPS-90']);
    expect(await page.textContent('[data-jobs-n=done]')).toBe('3');
    // a reload keeps it; Back goes to 7 days
    await page.reload();
    await page.waitForSelector('[data-jobs-p="14d"][aria-pressed=true]');
    await page.goBack();
    await page.waitForSelector('[data-jobs-p="7d"][aria-pressed=true]');
    // folded, the period stays and is the browser's own from then on
    await page.click('[data-jobs-expand]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-job-detail]');
    expect(await page.getAttribute('[data-jobs-p="7d"]', 'aria-pressed')).toBe('true');
    await page.click('[data-jobs-p=today]');
    await page.waitForSelector('[data-job-row="OPS-99"]', { state: 'detached' });
    expect(await page.evaluate(() => localStorage.getItem('dop-jobs-p'))).toBe('today');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('List | Timeline: the switch beside the chips, the address (with ?wide and folded), a reload keeps it, no timeline under the list', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide');
    await page.waitForSelector('[data-jobs-list] [data-job-row]');
    // List by default; the timeline is no longer folded under the list
    expect(await page.$$eval('.jtop [data-jobs-view]', (xs) => xs.map((x) => [x.getAttribute('data-jobs-view'), x.getAttribute('aria-pressed'), x.textContent]))).toEqual([['list', 'true', 'List'], ['timeline', 'false', 'Timeline'], ['failures', 'false', 'Why tasks fail']]);
    expect(await page.getAttribute('.jvsw', 'role')).toBe('group');
    expect(await page.$('[data-jobs-timeline]')).toBeNull();
    expect(await page.evaluate(() => { const s = document.querySelector('.jvsw')!.getBoundingClientRect(), c = document.querySelector('.jfilt')!.getBoundingClientRect(); return Math.abs(s.top - c.top) < 8 && s.right <= c.left + 1; })).toBe(true);
    // keyboard: Tab reaches the switch, Enter picks Timeline
    await page.focus('[data-jobs-view=list]');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement!.getAttribute('data-jobs-view'))).toBe('timeline');
    expect(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle)).toBe('solid');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide&view=timeline&period=24h');
    await page.waitForSelector('[data-jobs-view=timeline] [data-jobs-timeline="24h"] [data-day-bars="24"]');
    expect(await page.getAttribute('[data-jobs-view=timeline][aria-pressed]', 'aria-pressed')).toBe('true');
    expect(await page.$('[data-jobs-list]')).toBeNull();
    expect(await page.getAttribute('[data-itab=tasks]', 'aria-selected')).toBe('true');
    // the timeline takes the page column, the chat stays on the right
    const geo = await page.evaluate(() => { const t = document.querySelector('[data-jobs-timeline] .day')!.getBoundingClientRect(), c = document.querySelector('.sidechat, [data-side-chat], .chatcol')?.getBoundingClientRect(); return { w: t.width, chatLeft: c ? c.left : null, right: t.right }; });
    expect(geo.w).toBeGreaterThan(700);
    if (geo.chatLeft !== null) expect(geo.right).toBeLessThanOrEqual(geo.chatLeft + 1);
    // a reload keeps it; List goes back to the expanded list
    await page.reload();
    await page.waitForSelector('[data-jobs-timeline="24h"] [data-day-bars]');
    await page.click('[data-jobs-view=list]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide');
    await page.waitForSelector('[data-jobs-list] [data-job-row]');
    // folded: the switch above the list beside the session, Timeline keeps it folded on the way back
    await page.click('[data-jobs-expand]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-job-detail]');
    await page.click('[data-jobs-view=timeline]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks?view=timeline&period=24h');
    await page.waitForSelector('[data-jobs-timeline] [data-day-bars]');
    await page.click('[data-jobs-view=list]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-job-detail]');
    await page.waitForTimeout(300);
    expect(await hash(page)).toBe('#inbox/tasks');
    // the Jobs tab and an old link open List
    await page.goto(`${w.url}/#inbox/tasks?view=timeline&period=7d`);
    await page.waitForSelector('[data-jobs-timeline="7d"]');
    await page.click('[data-itab=tasks]');
    await page.waitForSelector('[data-jobs-list]');
    expect(await page.$('[data-jobs-timeline]')).toBeNull();
    // a job open: its session, no timeline
    await page.goto(`${w.url}/#inbox/tasks/OPS-121`);
    await page.waitForSelector('[data-job-detail="OPS-121"]');
    expect(await page.$('[data-jobs-timeline]')).toBeNull();
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Timeline: period chips in the address (24 h, 7 or 30 days), the period totals under the chart, a click opens the job', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks?wide&view=timeline`);
    await page.waitForSelector('[data-jobs-timeline="24h"] [data-tl-totals]');
    expect(await page.$$eval('[data-jobs-timeline] [data-range]', (xs) => xs.map((x) => [x.getAttribute('data-range'), x.getAttribute('aria-pressed')]))).toEqual([['24h', 'true'], ['7d', 'false'], ['30d', 'false']]);
    // the totals sit under the chart, above the log
    expect(await page.evaluate(() => { const c = document.querySelector('[data-jobs-timeline] .day')!.getBoundingClientRect(), t = document.querySelector('[data-tl-totals]')!.getBoundingClientRect(); return t.top >= c.bottom - 1; })).toBe(true);
    const tot = () => page.$$eval('[data-tl-total]', (xs) => Object.fromEntries(xs.map((x) => [x.getAttribute('data-tl-total'), x.querySelector('.jttv')!.textContent + (x.querySelector('.jttn') ? ` | ${x.querySelector('.jttn')!.textContent}` : '')])));
    const t24 = await tot();
    // OPS-121 ended 30 minutes ago: 31 min of machine time against 25 estimated (p80 38)
    expect(t24.accuracy).toBe('×1.24 | median of 1 run · 100% within p80');
    expect(t24.failed).toBe('0');
    expect(t24.machine).toContain('31 min');
    await page.click('[data-range="7d"]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks?wide&view=timeline&period=7d');
    await page.waitForSelector('[data-jobs-timeline="7d"] [data-day-bars="28"]');
    expect(await page.getAttribute('[data-range="7d"]', 'aria-pressed')).toBe('true');
    const t7 = await tot();
    expect(Number(t7.done) - Number(t24.done)).toBe(1); // OPS-99, two days ago
    await page.click('[data-range="30d"]');
    await page.waitForSelector('[data-jobs-timeline="30d"] [data-day-bars="30"]');
    const t30 = await tot();
    if (process.env.DOP_SHOTS) {
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.DOP_SHOTS, `jobs-timeline-1440-${theme}.png`) });
      }
    }
    expect(t30.failed).toBe('1'); // OPS-90
    expect(Number(t30.done) - Number(t7.done)).toBe(1); // OPS-80
    // a reload and Back keep the period
    await page.reload();
    await page.waitForSelector('[data-range="30d"][aria-pressed=true]');
    await page.goBack();
    await page.waitForSelector('[data-range="7d"][aria-pressed=true]');
    // no period in the address: the one picked last
    await page.goto(`${w.url}/#inbox/tasks?view=timeline`);
    await page.waitForSelector('[data-jobs-timeline="30d"]');
    // a click on a task's lane opens its job, as a row does; its key is that link for the keyboard
    await page.click('[data-range="24h"]');
    await page.waitForSelector('[data-jobs-timeline="24h"] [data-lane="PLAT-7"]');
    expect(await page.$('[data-lane="PLAT-7"][data-ctx]')).toBeNull();
    await page.click('[data-lane="PLAT-7"] .tr');
    await page.waitForFunction(() => location.hash === '#inbox/tasks/PLAT-7');
    await page.waitForSelector('[data-job-detail="PLAT-7"]');
    await page.goBack();
    await page.waitForSelector('[data-lane-job="PLAT-7"]');
    expect(await page.getAttribute('[data-lane-job="PLAT-7"]', 'href')).toBe('#inbox/tasks/PLAT-7');
    await page.focus('[data-lane-job="PLAT-7"]');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-job-detail="PLAT-7"]');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Timeline on a phone: the switch above the list, the timeline full width, no sideways scroll', async () => {
    const phone = await fresh([], 390, 844);
    await phone.goto(`${w.url}/#inbox/tasks`);
    await phone.waitForSelector('[data-jobs-list] [data-job-row]');
    expect(await phone.evaluate(() => { const s = document.querySelector('.jvsw')!.getBoundingClientRect(), l = document.querySelector('[data-jobs-list]')!.getBoundingClientRect(); return s.bottom <= l.top; })).toBe(true);
    await phone.click('[data-jobs-view=timeline]');
    await phone.waitForFunction(() => location.hash === '#inbox/tasks?view=timeline&period=24h');
    await phone.waitForSelector('[data-jobs-timeline] [data-tl-totals]');
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await phone.click('[data-range="7d"]');
    await phone.waitForSelector('[data-jobs-timeline="7d"]');
    if (process.env.DOP_SHOTS) await phone.screenshot({ path: join(process.env.DOP_SHOTS, 'jobs-timeline-390-dark.png'), fullPage: true });
    await phone.click('[data-jobs-view=list]');
    await phone.waitForSelector('[data-jobs-list]');
    expect(errors).toEqual([]);
    await phone.close();
  }, 90_000);

  it('an ended row says what it took against its estimate; the decided ones, answered and withdrawn, are in the fold of Needs you', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks?wide&f=done`);
    await page.waitForSelector('[data-job-row="OPS-121"] [data-done-eta]');
    expect(await page.textContent('[data-job-row="OPS-121"] [data-done-eta]')).toBe(' · took 31 min, est. 25 min (×1.24)');
    expect(await page.getAttribute('[data-job-row="OPS-121"] [data-done-eta]', 'data-done-eta')).toBe('1.24');
    expect(await page.textContent('[data-job-row="OPS-121"] .nkind')).toBe('Done');
    expect(await page.$('[data-job-row="OPS-99"] [data-done-eta]')).toBeNull(); // no estimate was recorded: nothing said
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-decided-fold]');
    if (await page.getAttribute('[data-decided-fold]', 'open') === null) await page.click('[data-decided-fold] > summary');
    await page.waitForSelector('[data-decided-body] [data-decision="3"]');
    expect(await page.getAttribute('[data-dec-status=decided]', 'aria-pressed')).toBe('true');
    expect(await page.$$eval('[data-decided-body] [data-decision]', (xs) => xs.map((x) => [x.getAttribute('data-decision'), x.getAttribute('data-status')]))).toEqual([['4', 'answered'], ['3', 'cancelled']]);
    expect(errors).toEqual([]);
    await page.close();
  }, 90_000);

  it('a waiting job: its approval card stays in Needs you and works there, the row links to the job; the job\'s row in Jobs unfolds the same card', async () => {
    const posted: string[] = [];
    const page = await fresh(posted);
    await page.goto(`${w.url}/#inbox/needs`);
    const row = '[data-needs-top] [data-key="step:OPS-120/restart"]';
    await page.waitForSelector(`${row} [data-approve="OPS-120/restart"]`);
    expect(await page.getAttribute(`${row} [data-job-link="OPS-120"]`, 'href')).toBe('#inbox/tasks/OPS-120');
    // Jobs: the same job waits for you; its row unfolds the very card (made when asked for, not twice in the page)
    await page.goto(`${w.url}/#inbox/tasks`);
    const jr = '[data-jobs-wide] [data-job-row="OPS-120"]';
    await page.waitForSelector(`${jr}[data-jg=you]`);
    expect(await page.$(`${jr} [data-approve]`)).toBeNull();
    await page.click(`${jr} [data-job-act]`);
    await page.waitForSelector(`${jr} .ndet:not([hidden]) [data-approve="OPS-120/restart"]`);
    expect(await page.textContent(`${jr} .ndet`)).toContain('kubectl rollout restart deploy/payment-worker');
    expect(await hash(page)).toBe('#inbox/tasks?wide');
    // approved in Needs you: one request; both places redraw from the Inbox, the card is gone from either
    await page.goto(`${w.url}/#inbox/needs`);
    await page.click(`${row} [data-approve="OPS-120/restart"]`);
    await page.waitForSelector(row, { state: 'detached' });
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0]!)).toMatchObject({ step: 'restart' });
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-jobs-wide] [data-job-row="OPS-120"]');
    // it stayed open from before (an open row is kept through redraws and visits, as on Needs you)
    expect(await page.getAttribute('[data-jobs-wide] [data-job-row="OPS-120"] .ntog', 'aria-expanded')).toBe('true');
    await page.waitForSelector('[data-jobs-wide] [data-job-row="OPS-120"] .ndet:not([hidden]) [data-job-card]');
    expect(await page.$('[data-jobs-wide] [data-approve="OPS-120/restart"]')).toBeNull();
    expect(posted).toHaveLength(1);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
