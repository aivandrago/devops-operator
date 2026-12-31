/**
 * Inbox sections that start folded (owner 2026-12-28):
 * Needs you → Answered questions and Answered automatically, Findings → Proposals. Each is one header row with a
 * chevron and a line of preview (the newest item · how long ago); a click, Enter or Space opens it (aria-expanded), the
 * choice is kept per section (a reload, a live redraw); a link to an item inside opens it for that address and scrolls to
 * it, and an answer sent on the page shows its card open. What waits for the person (Needs you rows) is never folded.
 * The findings are stubbed with page.route in the shape core sends; the rest is a real serve. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze 1440 and 390).
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { addAsk, answerAsk, findingGroups, makeRedactor } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;

/** A profile with one question answered an hour ago (PAY-7) and one still open (PAY-8). */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ifold-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [`${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`, `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [staging, prod] }`].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  st.upsertTask({ key: 'PAY-7', workspace: 'acme', title: 'Raise the billing worker memory', state: 'Done' });
  st.upsertTask({ key: 'PAY-8', workspace: 'acme', title: 'Rotate the billing webhook secret', state: 'Done' });
  const r = makeRedactor();
  const a7 = addAsk(st, { task: 'PAY-7', kind: 'preflight', step: 'plan', by: 'core', mode: 'read-only', questions: [
    { id: 'owner', need: 'owner', label: 'Owner', text: 'Who owns this and decides about changes to it?', node: 'service:billing' },
    { id: 'window', need: 'change-window', label: 'Change window', text: 'When may changes go out, and who must be told before?', node: 'service:billing' }] }, r);
  answerAsk({ store: st, redact: r }, a7.id, 'anna', { answers: { owner: 'Dana Kim, lead of payments', window: 'Tue and Thu 10:00-16:00 UTC' }, save: { owner: false, window: false } });
  addAsk(st, { task: 'PAY-8', kind: 'step', step: 'rotate', by: 'task-agent', questions: [{ id: 'q1', text: 'Which services read the billing webhook secret?', node: 'service:billing' }] }, r);
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  const port = await new Promise<number>((res, rej) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: res });
    void done.then((c) => rej(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const base = { workspace: 'acme', last: now - 600_000, seen: 4, hours: null, fixKind: 'pr', status: 'open' };
const alert = (id: number, name: string, host: string, sev: string, ageH: number) => ({ ...base, id, key: `alert:prom:${name}:${host}`, kind: 'alert', severity: sev, figure: 2, first: now - ageH * 3_600_000,
  title: `${name} on ${host}`, proposal: 'Follow the runbook of the alert. Look at the disk, the log volume and the retention of the service before you resize anything.',
  data: { source: 'prom', alert: name, host, state: 'firing', severity: sev, labels: { cluster: 'eu-prod' } } });
const OPEN = [alert(101, 'DiskFilling', 'web-1', 'high', 30), alert(102, 'DiskFilling', 'web-2', 'high', 2), alert(103, 'NodeHighCPU', 'db-1', 'medium', 50),
  alert(104, 'ClockSkew', 'db-2', 'medium', 70), alert(105, 'NodeHighCPU', 'web-3', 'medium', 90), alert(106, 'DiskFilling', 'batch-1', 'high', 120)];
const findingsBody = (u: URL) => ({ findings: (u.searchParams.get('status') ?? 'open') === 'open' ? OPEN : [], muted: [], person: true, tracker: null, dryRun: true, mayFile: true,
  autoFile: { rule: null, on: false, next: [], interrupted: [], today: 0, perDay: 0 } });
const groupsOf = (u: URL) => {
  const hp = u.searchParams.get('hosts') ?? '5';
  const g = findingGroups(OPEN as unknown as Parameters<typeof findingGroups>[0], { now, hosts: hp === 'all' ? 'all' : Number(hp), envOf: () => 'production' });
  const limit = u.searchParams.get('limit');
  return { ...g, problems: g.rules.length, rules: limit === null ? g.rules : g.rules.slice(0, Number(limit)) };
};
/** Two Slack asks answered by themselves, one reviewed: the Answered automatically section. */
const AUTO = [{ id: 901, text: 'Is staging down? The login page times out for me.', reply: { text: 'Staging is up; the login page waits on the SSO, which restarts now.', at: now - 3 * 3_600_000 } },
  { id: 902, text: 'When does the TLS certificate of the API expire?', reply: { text: 'It was renewed today and is valid for 90 days.', at: now - 40 * 60_000, review: { verdict: 'good', by: 'anna' } } }];

async function open(b: import('playwright-core').Browser, w: { url: string; anna: string }, width: number) {
  const page = await b.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(20_000);
  await page.route(/\/api\/findings(\?.*)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    await r.fulfill({ json: findingsBody(new URL(r.request().url())) });
  }));
  await page.route((u) => u.pathname === '/api/findings/groups', (r) => r.fulfill({ json: groupsOf(new URL(r.request().url())) }));
  await page.route((u) => u.pathname === '/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const real = await (await r.fetch()).json() as Record<string, unknown>;
    await r.fulfill({ json: { ...real, answeredAutomatically: AUTO } });
  }));
  await page.goto(`${w.url}/`);
  await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
  if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });
  return page;
}
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};
const state = (page: Page, id: string) => page.evaluate((x) => {
  const s = document.querySelector(`main .blk[data-fold="${x}"]`);
  const t = s && s.querySelector(`[data-fold-toggle="${x}"]`);
  return s && t ? { open: s.getAttribute('data-open'), expanded: t.getAttribute('aria-expanded'), body: !(s.querySelector(':scope > .blkb') as HTMLElement).hidden } : null;
}, id);
const FOLDED = { open: '0', expanded: 'false', body: false };
const OPENED = { open: '1', expanded: 'true', body: true };

describe.runIf(!!PW)('Inbox: secondary sections start folded', () => {
  it('previews: Needs you and Findings → Proposals, Haze 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      for (const width of [1440, 390]) {
        const page = await open(b, w, width);
        await page.goto(`${w.url}/#inbox/needs`);
        await page.waitForSelector('[data-needs-top] [data-sec=questions]');
        await page.waitForTimeout(800);
        await shot(page, `inbox-needs-${width}-haze`);
        await page.goto(`${w.url}/#inbox/findings`);
        await page.waitForSelector('[data-blk=by-problem] .fd-row');
        await page.waitForTimeout(800);
        await shot(page, `inbox-findings-${width}-haze`);
        // opened by hand (only where the fold exists)
        if (await page.locator('[data-fold-toggle=proposals]').count()) {
          await page.click('[data-fold-toggle=proposals]');
          await shot(page, `inbox-findings-${width}-haze-opened`);
          await page.goto(`${w.url}/#inbox/needs`);
          await page.waitForSelector('[data-fold-toggle=questions-answered]');
          await page.click('[data-fold-toggle=questions-answered]');
          await shot(page, `inbox-needs-${width}-haze-opened`);
        }
        await page.close();
      }
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);

  it('folded at first, toggled by click, Enter and Space, kept over a reload and a live redraw; a deep link opens and scrolls', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await open(b, w, 1440);
      page.on('pageerror', (e) => errors.push(e.message));

      // ---- Needs you: the question that waits is a row as before; the answered one and the Slack answers are folded
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-needs-top] [data-sec=questions]');
      await page.waitForSelector('main .blk[data-fold=questions-answered]');
      expect(await page.isVisible('[data-needs-top] [data-sec=questions]')).toBe(true);
      expect(await state(page, 'questions-answered')).toEqual(FOLDED);
      expect(await state(page, 'answered-auto')).toEqual(FOLDED);
      expect(await page.textContent('[data-fold-toggle=questions-answered] .fold-n')).toBe('Answered questions (1)');
      expect(await page.textContent('[data-fold-toggle=questions-answered] [data-fold-preview]')).toMatch(/^Raise the billing worker memory · \d+[smh] ago$/);
      expect(await page.isVisible('[data-fold-toggle=questions-answered] [data-fold-preview]')).toBe(true);
      expect(await page.isVisible('[data-question-answered]')).toBe(false);
      expect(await page.textContent('[data-fold-toggle=answered-auto] .fold-n')).toBe('Answered automatically (2)');
      expect(await page.textContent('[data-fold-toggle=answered-auto] [data-fold-preview]')).toMatch(/^1 to review · When does the TLS certificate of the API expire\? · \d+m ago$/);
      expect(await page.getAttribute('[data-fold-toggle=questions-answered]', 'aria-controls')).toBe('fold-questions-answered');
      // the header row is compact: one line
      const hd = await page.$eval('main .blk[data-fold=questions-answered] > .blkh', (e) => e.getBoundingClientRect().height);
      expect(hd).toBeLessThan(40);

      // a click opens it (the preview gives way to the cards); a reload keeps it; Enter folds it, Space opens it
      await page.click('[data-fold-toggle=questions-answered]');
      expect(await state(page, 'questions-answered')).toEqual(OPENED);
      expect(await page.isVisible('[data-question-answered]')).toBe(true);
      expect(await page.isVisible('[data-fold-toggle=questions-answered] [data-fold-preview]')).toBe(false);
      await page.reload();
      await page.waitForSelector('main .blk[data-fold=questions-answered]');
      expect(await state(page, 'questions-answered')).toEqual(OPENED);
      expect(await state(page, 'answered-auto')).toEqual(FOLDED);
      await page.focus('[data-fold-toggle=questions-answered]');
      await page.keyboard.press('Enter');
      expect(await state(page, 'questions-answered')).toEqual(FOLDED);
      await page.keyboard.press('Space');
      expect(await state(page, 'questions-answered')).toEqual(OPENED);
      await page.keyboard.press('Enter');
      // a live redraw keeps each one as it was left
      await page.click('[data-fold-toggle=answered-auto]');
      await page.evaluate('refresh(true)');
      await page.waitForTimeout(600);
      expect(await state(page, 'questions-answered')).toEqual(FOLDED);
      expect(await state(page, 'answered-auto')).toEqual(OPENED);
      expect(await page.isVisible('[data-blk=answered-automatically] textarea[aria-label="corrected reply"]')).toBe(true);
      await page.click('[data-fold-toggle=answered-auto]');

      // an answer sent here: its card shows open below (saved · undo), for this address only
      await page.locator('[data-needs-top] .nrow', { hasText: 'Rotate the billing webhook secret' }).locator('[data-row-open]').click();
      const card = page.locator('[data-question]').filter({ hasText: 'Which services read' });
      await card.locator('[data-q-answer="q1"]').fill('billing-api and the ledger worker');
      await card.locator('[data-q-save="q1"]').uncheck();
      await card.locator('[data-q-send]').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-question-answered]').length === 2);
      expect(await state(page, 'questions-answered')).toEqual(OPENED);
      expect(await page.isVisible('[data-question-answered]:has-text("billing-api and the ledger worker")')).toBe(true);
      await page.goto(`${w.url}/#inbox/tasks`);
      await page.waitForSelector('[data-itab=tasks][aria-selected=true]');
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('main .blk[data-fold=questions-answered]');
      expect(await state(page, 'questions-answered')).toEqual(FOLDED);
      expect(await page.textContent('[data-fold-toggle=questions-answered] .fold-n')).toBe('Answered questions (2)');
      expect(await page.textContent('[data-fold-toggle=questions-answered] [data-fold-preview]')).toMatch(/^Rotate the billing webhook secret · \d+[sm] ago$/);

      // ---- Findings → Proposals: By problem stays open above; the proposals fold with the newest one in the preview
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('[data-blk=by-problem] .fd-row');
      await page.waitForSelector('main .blk[data-fold=proposals]');
      expect(await state(page, 'proposals')).toEqual(FOLDED);
      // "Proposals" once (owner 2026-12-29): the tab; the fold is the open findings, Scan now is the tab's head
      expect(await page.textContent('[data-fold-toggle=proposals] .fold-n')).toBe(`Every open finding (${OPEN.length})`);
      expect(await page.locator('main .blkh:has-text("Proposals"), main h2:has-text("Proposals")').count()).toBe(0);
      expect(await page.textContent('[data-fold-toggle=proposals] [data-fold-preview]')).toBe('newest: DiskFilling on web-2 · 2h ago');
      expect(await page.isVisible('[data-fd-scan-head] [data-scan]')).toBe(true);
      expect(await page.locator('[data-blk=proposals] [data-scan]').count()).toBe(0);
      expect(await page.isVisible('[data-findings] [data-finding]')).toBe(false);
      expect(await page.locator('[data-findings] [data-finding]').count()).toBe(OPEN.length);
      // a link to the oldest proposal: the fold opens for that address, the card is marked and on screen
      const key = encodeURIComponent(OPEN[5]!.key);
      await page.goto(`${w.url}/#inbox/findings/${key}`);
      await page.waitForSelector('[data-findings] [data-finding][data-linked]');
      expect(await state(page, 'proposals')).toEqual(OPENED);
      const inView = () => page.$eval('[data-findings] [data-linked]', (e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight; });
      expect(await inView()).toBe(true);
      // a live redraw on that address keeps it open
      await page.evaluate('refresh(true)');
      await page.waitForTimeout(600);
      expect(await state(page, 'proposals')).toEqual(OPENED);
      // the kept choice did not change: the list is folded again on its own address, also when a live redraw of the
      // link is still loading as the person goes on (it ends there later and must not open the fold of that page)
      await page.evaluate(() => { (globalThis as unknown as { refresh: (b: boolean) => void }).refresh(true); location.hash = '#inbox/findings'; });
      await page.waitForSelector('[data-findings] [data-finding][data-linked]', { state: 'detached' });
      await page.waitForTimeout(800);
      expect(await state(page, 'proposals')).toEqual(FOLDED);
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('main .blk[data-fold=proposals][data-open="0"]');
      // a filter picked (an operator's group) shows what it narrows: open
      await page.goto(`${w.url}/#inbox/findings?group=alertmanager`);
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      expect(await state(page, 'proposals')).toEqual(OPENED);
      // Show all, then another page: folded again when the page is opened next
      await page.click('[data-cloud-clear]');
      await page.goto(`${w.url}/#inbox/tasks`);
      await page.waitForSelector('[data-itab=tasks][aria-selected=true]');
      // opened by hand: kept over a reload
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('main .blk[data-fold=proposals][data-open="0"]');
      await page.click('[data-fold-toggle=proposals]');
      await page.reload();
      await page.waitForSelector('main .blk[data-fold=proposals]');
      expect(await state(page, 'proposals')).toEqual(OPENED);
      expect(await page.isVisible('[data-findings] [data-finding]')).toBe(true);
      // the stored choice is one per section
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('dop-folds') || '{}'))).toMatchObject({ 'sec:proposals': true, 'sec:questions-answered': false, 'sec:answered-auto': false });

      // a phone: the header row stays one line, nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.click('[data-fold-toggle=proposals]');
      expect(await page.$eval('main .blk[data-fold=proposals] > .blkh', (e) => e.getBoundingClientRect().height)).toBeLessThan(48);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
