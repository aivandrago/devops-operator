/**
 * Estimates (SPEC §5.10.18) in a real browser: the chip of a job row ("~12 min left", "≈ 25 min", "running long",
 * "took 31 min"), the progress line under the stage chips of a job's session (elapsed against the estimate, the
 * per-stage estimates, amber past p80), "waiting for you … the rest takes … after you answer" on Needs you, estimate
 * against actual in History, and the Estimates block of Settings → AI → Models (accuracy per playbook; its own page until
 * 2026-12-27, the old address leads there); the phone at 390. A real serve with
 * a scripted model, sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440 and 390, dusk).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { noonZone } from './noon-zone.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;
const MIN = 60_000;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-eta-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  return { url: `http://127.0.0.1:${port}`, token, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const stages = { triage: { p50: MIN, p80: 2 * MIN }, plan: { p50: 4 * MIN, p80: 6 * MIN }, approval: { p50: 25 * MIN, p80: 60 * MIN }, executing: { p50: 15 * MIN, p80: 22 * MIN }, verifying: { p50: 3 * MIN, p80: 5 * MIN } };
const spent0 = { triage: 0, plan: 0, approval: 0, executing: 0, verifying: 0, waiting: 0 };
/** An estimate as /api/tasks answers it. */
const eta = (o: Record<string, unknown>) => ({ p50: 23 * MIN, p80: 35 * MIN, people: { p50: 25 * MIN, p80: 60 * MIN }, stages, basis: 'playbook', basisText: 'from 14 runs of p6-terraform-change', n: 14, confidence: 'medium', bias: 1,
  elapsed: 0, machineSpent: 0, peopleSpent: 0, spent: spent0, waiting: null, remaining: { p50: 23 * MIN, p80: 35 * MIN }, runningLong: false, stageLong: false, ...o });
const SAMPLE_TASKS = [
  { key: 'acme/infra#41', title: 'Resize the staging node group', state: 'Executing', playbook: 'p6-terraform-change', env: 'staging', created: now - 20 * MIN, updated: now - 4 * MIN, spent: 0.42,
    eta: eta({ stage: 'executing', elapsed: 11 * MIN, machineSpent: 11 * MIN, spent: { ...spent0, triage: MIN, plan: 4 * MIN, executing: 6 * MIN }, remaining: { p50: 12 * MIN, p80: 21 * MIN } }) },
  { key: 'OPS-120', title: 'Restart the stuck payment worker', state: 'AwaitingApproval', playbook: 'p2-restart-pod', env: 'prod-eu', created: now - 45 * MIN, updated: now - 40 * MIN, spent: 0.11,
    eta: eta({ stage: 'approval', basisText: 'from 9 runs of p2-restart-pod', elapsed: 45 * MIN, machineSpent: 5 * MIN, peopleSpent: 40 * MIN, waiting: 40 * MIN, remaining: { p50: 8 * MIN, p80: 12 * MIN } }) },
  { key: 'OPS-122', title: 'Rotate the bastion key', state: 'Executing', playbook: 'p1-access', env: 'prod-eu', created: now - 80 * MIN, updated: now - 50 * MIN, spent: 0.3,
    eta: eta({ stage: 'executing', p50: 20 * MIN, p80: 30 * MIN, basisText: 'from 6 runs of p1-access', elapsed: 75 * MIN, machineSpent: 75 * MIN, spent: { ...spent0, triage: MIN, plan: 4 * MIN, executing: 70 * MIN }, remaining: { p50: 3 * MIN, p80: 5 * MIN }, runningLong: true, stageLong: true }) },
  { key: 'OPS-123', title: 'Add a read replica for reports', state: 'Triaged', playbook: 'p6-terraform-change', env: 'staging', created: now - MIN, updated: now - MIN, spent: 0,
    eta: eta({ stage: 'plan', elapsed: MIN, machineSpent: 0 }) },
  { key: 'OPS-121', title: 'Renew the TLS certificate of shop', state: 'Done', playbook: 'p4-cert', env: 'prod-eu', created: now - 90 * MIN, updated: now - 30 * MIN, spent: 0.2,
    eta: eta({ elapsed: 60 * MIN, remaining: null, actual: { machine: 31 * MIN, people: 29 * MIN, total: 60 * MIN }, recorded: { p50: 25 * MIN, p80: 38 * MIN, basis: 'playbook', n: 11, confidence: 'medium', at: now - 90 * MIN }, accuracy: 1.24 }) },
];
const ACCURACY = { last: 30, recent: [], playbooks: [
  { playbook: 'p6-terraform-change', runs: 14, estimated: 12, medianRatio: 1.08, withinP80: 83, p50: 23 * MIN },
  { playbook: 'p2-restart-pod', runs: 9, estimated: 9, medianRatio: 0.92, withinP80: 89, p50: 6 * MIN },
  { playbook: 'p1-access', runs: 6, estimated: 4, medianRatio: 1.9, withinP80: 50, p50: 20 * MIN },
  { playbook: 'p4-cert', runs: 11, estimated: 10, medianRatio: 1.02, withinP80: 80, p50: 25 * MIN },
], all: { playbook: 'all', runs: 40, estimated: 35, medianRatio: 1.05, withinP80: 80, p50: 18 * MIN } };

async function sample(page: Page, o: { accuracy?: boolean | object } = {}) {
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    await r.fulfill({ json: SAMPLE_TASKS.map((t) => ({ workspace: 'acme', ...t })) });
  }));
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json() as Record<string, unknown>;
    j.approvals = [{ task: 'OPS-120', step: 'restart', title: 'Restart the stuck payment worker', tier: 'W1', env: 'prod-eu', since: now - 40 * MIN, does: 'kubectl rollout restart deploy/payment-worker' }];
    await r.fulfill({ json: j });
  }));
  if (o.accuracy !== false) await page.route('**/api/estimates/accuracy', safeRoute((r) => r.fulfill({ json: typeof o.accuracy === 'object' ? o.accuracy : ACCURACY })));
  // the sample jobs are not in this serve's store: their chats are sample too (a real job's chat resolves its task)
  await page.route('**/api/chat/about?*', safeRoute(async (r) => {
    const ctx = new URL(r.request().url()).searchParams.get('context') ?? '';
    const t = SAMPLE_TASKS.find((x) => ctx === `task:${x.key}`);
    if (!t) return r.continue();
    await r.fulfill({ json: { id: null, context: ctx, group: 'tasks', label: `${t.key}: ${t.title}`, href: `#task/${encodeURIComponent(t.key)}`, level: 'info', tags: [] } });
  }));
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

describe.skipIf(!PW)('Estimates', () => {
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
  const fresh = async (width = 1440, height = 900, o: { accuracy?: boolean | object } = {}) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce', timezoneId: noonZone() });
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page, o);
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.setItem('dop-jobs-f', 'all'); });
    await signIn(page, w.url, w.token);
    return page;
  };
  const chip = (page: Page, key: string) => page.locator(`[data-job-row="${key}"] [data-eta]`);

  it('a job row says how long: left, about, running long (amber), took; the tooltip has p80 and the runs it comes from', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-job-row="acme/infra#41"] [data-eta]');
    expect(await chip(page, 'acme/infra#41').textContent()).toBe('~12 min left');
    expect(await chip(page, 'acme/infra#41').getAttribute('title')).toBe('p50 23 min, p80 35 min of machine time · from 14 runs of p6-terraform-change · medium confidence · waiting for people adds about 25 min');
    expect(await chip(page, 'OPS-123').textContent()).toBe('≈ 23 min');
    expect(await chip(page, 'OPS-120').textContent()).toBe('then ~8 min');
    expect(await chip(page, 'OPS-122').textContent()).toBe('running long');
    expect(await chip(page, 'OPS-122').getAttribute('data-eta')).toBe('long');
    expect(await chip(page, 'OPS-122').getAttribute('class')).toContain('long');
    // an ended row: what it took against its estimate (was History's line)
    expect(await page.textContent('[data-job-row="OPS-121"] [data-done-eta]')).toBe(' · took 31 min, est. 25 min (×1.24)');
    expect(await page.getAttribute('[data-job-row="OPS-121"] [data-done-eta]', 'title')).toContain('estimated 25 min (p80 38 min)');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'jobs-list-1440-dusk.png') });
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('the session: elapsed against the estimate with the per-stage estimates, done-around in local time, amber past p80, the actual once ended', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks/${encodeURIComponent('acme/infra#41')}`);
    await page.waitForSelector('[data-job-detail="acme/infra#41"] [data-eta-progress]');
    const p = page.locator('[data-job-detail="acme/infra#41"] [data-eta-progress]');
    expect(await p.getAttribute('data-eta-progress')).toBe('running');
    const text = (await p.textContent())!;
    expect(text).toMatch(/^11 min of ≈ 23 min · ~12 min left, done around \d{2}:\d{2}from/);
    // the clock is the browser's own time zone
    const want = await page.evaluate((ms) => [ms, ms - 60_000].map((x) => new Date(x).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })), Date.now() + 12 * MIN);
    // the 24-hour clock, never AM/PM
    expect(text).not.toMatch(/[AP]M/);
    expect(want.some((x) => text.includes(`done around ${x}`))).toBe(true);
    expect(text).toContain('from 14 runs of p6-terraform-change · medium confidence');
    expect(await page.$$eval('[data-job-detail="acme/infra#41"] [data-stage-eta]', (xs) => xs.map((x) => `${x.getAttribute('data-stage-eta')} ${x.textContent}`))).toEqual(['triage ~1 min', 'plan ~4 min', 'approval ~25 min', 'executing ~15 min', 'verifying ~3 min']);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'job-session-1440-dusk.png') });
    await page.goto(`${w.url}/#inbox/tasks/OPS-122`);
    await page.waitForSelector('[data-job-detail="OPS-122"] [data-eta-progress=long]');
    expect(await page.textContent('[data-job-detail="OPS-122"] [data-eta-long]')).toBe('Running long');
    expect(await page.getAttribute('[data-job-detail="OPS-122"] [data-eta-progress]', 'class')).toContain('long');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'job-running-long-1440-dusk.png') });
    await page.goto(`${w.url}/#inbox/tasks/OPS-120`);
    await page.waitForSelector('[data-job-detail="OPS-120"] [data-eta-progress=waiting]');
    expect(await page.textContent('[data-job-detail="OPS-120"] [data-eta-progress]')).toMatch(/^Waiting for a person 40 min · the rest takes ~8 min after the answer/);
    await page.goto(`${w.url}/#inbox/tasks/OPS-121`);
    await page.waitForSelector('[data-job-detail="OPS-121"] [data-eta-progress=ended]');
    expect(await page.textContent('[data-job-detail="OPS-121"] [data-eta-progress]')).toBe('Took 31 min of machine time · estimated 25 min (p80 38 min) · ×1.24 of the estimate · waited for people 29 min');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Needs you: how long it waited for you and what is left after the answer; Done in Jobs: estimate against actual', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-need-eta="OPS-120"]');
    expect(await page.textContent('[data-need-eta="OPS-120"]')).toBe('waiting for you 40 min; the rest takes ~8 min after you answer');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'needs-you-1440-dusk.png') });
    // the old History lands on Done in Jobs: an ended row says how its estimate did
    await page.goto(`${w.url}/#inbox/history`);
    await page.waitForSelector('[data-job-row="OPS-121"] [data-done-eta]');
    expect(await page.getAttribute('[data-job-row="OPS-121"] [data-done-eta]', 'data-done-eta')).toBe('1.24');
    expect(await page.textContent('[data-job-row="OPS-121"] [data-done-eta]')).toBe(' · took 31 min, est. 25 min (×1.24)');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'jobs-done-1440-dusk.png') });
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Settings → AI → Models → Estimates: accuracy per playbook, a far-off ratio marked; the old page leads there; with no finished task, one quiet line (the real endpoint)', async () => {
    const page = await fresh();
    // the old address of the page lands on the block of Models
    await page.goto(`${w.url}/#settings/ai/estimates`);
    await page.waitForFunction(() => location.hash === '#settings/ai/models/estimates');
    await page.waitForSelector('[data-blk=estimates] [data-estimates="4"]');
    expect(await page.isVisible('[data-models]')).toBe(true);
    expect(await page.getAttribute('[data-set-item="ai/models"]', 'aria-current')).toBe('page');
    // it opens scrolled to the block: its head near the top, or as far as the page scrolls with the block in view
    expect(await page.locator('[data-blk=estimates]').evaluate((e) => {
      const se = document.scrollingElement as HTMLElement; const top = e.getBoundingClientRect().top;
      return top >= 0 && top < innerHeight - 40 && (top < 200 || se.scrollTop >= se.scrollHeight - se.clientHeight - 2);
    })).toBe(true);
    expect(await page.$$eval('[data-est-row]', (xs) => xs.map((x) => x.getAttribute('data-est-row')))).toEqual(['p6-terraform-change', 'p2-restart-pod', 'p1-access', 'p4-cert', 'all']);
    expect(await page.textContent('[data-est-row="p6-terraform-change"]')).toBe('p6-terraform-change141223 min×1.0883%');
    expect(await page.$$eval('.esttab th', (xs) => xs.map((x) => x.textContent))).toEqual(['Playbook', 'Runs', 'Estimated', 'Usually', 'Actual / est.', 'On time']);
    expect(await page.getAttribute('.esttab th:last-child', 'title')).toBe('finished within the 80% estimate');
    expect(await page.textContent('[data-est-explain]')).toContain('Usually: the median run');
    expect(await page.getAttribute('[data-est-row="p1-access"] [data-est-ratio]', 'class')).toContain('badc');
    expect(await page.getAttribute('[data-est-row="p2-restart-pod"] [data-est-ratio]', 'class')).not.toContain('badc');
    expect(await page.$('[data-est-none]')).toBeNull();
    // the Settings sidebar has no Estimates item now; its search finds Models by the old words
    expect(await page.$('[data-set-item="ai/estimates"]')).toBeNull();
    await page.fill('[data-settings-search]', 'estimates');
    expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['ai/models']);
    await page.fill('[data-settings-search]', 'how long');
    expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['ai/models']);
    await page.fill('[data-settings-search]', '');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-estimates-1440-dusk.png') });
    const real = await fresh(1440, 900, { accuracy: false });
    await real.goto(`${w.url}/#settings/ai/models`);
    await real.waitForSelector('[data-estimates="0"]');
    expect(await real.textContent('[data-estimates="0"]')).toContain('No task has finished yet');
    expect(await real.isVisible('[data-models]')).toBe(true);
    await real.close();
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('runs that failed are counted beside the done ones, and with no estimate yet the empty accuracy columns give way to one line that says why (live: 1 run, 0 estimated, – – for a playbook run 13 times)', async () => {
    const row = (playbook: string, runs: number, ended: number, p50: number | null) => ({ playbook, runs, estimated: 0, medianRatio: null, withinP80: null, p50, ended, failed: ended - runs });
    const live = { last: 30, recent: [], playbooks: [row('code-change', 1, 13, 213459), row('p6-terraform-change-gitea', 1, 6, 77313), row('(no playbook)', 0, 8, null)], all: row('all', 2, 27, 145386) };
    const page = await fresh(1440, 900, { accuracy: live });
    const consoleErrors: string[] = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    await page.goto(`${w.url}/#settings/ai/models/estimates`);
    await page.waitForSelector('[data-estimates="3"]');
    expect(await page.$$eval('.esttab th', (xs) => xs.map((x) => x.textContent))).toEqual(['Playbook', 'Runs', 'Usually']);
    expect(await page.textContent('[data-est-row="code-change"]')).toBe('code-change1 +12 failed4 min');
    expect(await page.getAttribute('[data-est-row="code-change"] [data-est-runs]', 'title')).toBe('1 done of 13 finished; 12 failed or stopped (they do not count)');
    expect(await page.textContent('[data-est-row="(no playbook)"]')).toBe('(no playbook)0 +8 failed–');
    expect(await page.$$eval('[data-est-ratio]', (xs) => xs.length)).toBe(0);
    expect(await page.textContent('[data-est-none]')).toContain('No finished task had an estimate yet');
    expect(await page.textContent('[data-est-none]')).toContain('2 so far');
    expect(await page.textContent('[data-est-none]')).not.toContain('NaN');
    expect(await page.textContent('[data-blk=estimates]')).not.toMatch(/NaN|undefined|null/);
    expect(consoleErrors).toEqual([]);
    if (SHOTS) {
      // the previews in Haze, the look most people have: the whole Models page, then the phone opened at the block
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      await page.goto(`${w.url}/#settings/ai/models`);
      await page.reload();
      await page.waitForSelector('[data-estimates="3"]');
      await page.screenshot({ path: join(SHOTS, 'models-estimates-1440-haze.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#settings/ai/models/estimates`);
      await page.reload();
      await page.waitForSelector('[data-estimates="3"]');
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: join(SHOTS, 'models-estimates-390-haze.png') });
      await page.screenshot({ path: join(SHOTS, 'models-estimates-390-haze-full.png'), fullPage: true });
    }
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('on a phone (390): the chips, the session progress, Needs you and the Estimates page fit without sideways scrolling', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-job-row="acme/infra#41"] [data-eta]');
    expect(await page.isVisible('[data-job-row="acme/infra#41"] [data-eta]')).toBe(true);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'jobs-list-390-dusk.png') });
    await page.click('[data-job-row="acme/infra#41"] .nti');
    await page.waitForSelector('[data-job-detail="acme/infra#41"] [data-eta-progress]');
    expect(await page.isVisible('[data-job-detail="acme/infra#41"] [data-eta-progress] .etabar')).toBe(true);
    const bar = await page.locator('[data-job-detail="acme/infra#41"] .etabar').boundingBox();
    expect(bar!.width).toBeGreaterThan(200);
    expect(bar!.x + bar!.width).toBeLessThanOrEqual(390);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: join(SHOTS, 'job-session-390-dusk.png') }); }
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-need-eta="OPS-120"]');
    expect(await page.isVisible('[data-need-eta="OPS-120"]')).toBe(true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'needs-you-390-dusk.png') });
    await page.goto(`${w.url}/#settings/ai/models/estimates`);
    await page.waitForSelector('[data-estimates="4"]');
    expect(await page.locator('.esttab').evaluate((t) => t.scrollWidth <= (t.parentElement as HTMLElement).clientWidth + 1)).toBe(true);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-estimates-390-dusk.png') });
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
