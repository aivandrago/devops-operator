/**
 * "N need you →" on the Inbox header (SPEC §11.0) in a real browser, for every kind of thing that needs a person:
 * the button always goes somewhere. On Needs you it scrolls to and focuses the first item; from another tab it opens
 * Needs you first; every kind is one compact row (the knowledge quick questions one row) in the Needs you tab, the
 * first tab of the Inbox and the one #inbox opens while anything waits (owner 2026-12-21). The count
 * on the button is the sum of what the sections show. /api/inbox is stubbed with page.route (one kind at a time, in
 * the shape core sends); the rest is a real serve. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes previews.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-needs-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const at = Date.now() - 3_600_000;
/** One item of each kind, as GET /api/inbox carries it. */
const KINDS: Record<string, Record<string, unknown>> = {
  decisions: { decisions: [{ id: 7, status: 'open', you: true, allowText: true, urgency: 'high', title: 'Pick the window', question: 'When may the database restart?', options: [{ id: 'night', label: 'Tonight', recommended: true }, { id: 'later', label: 'Next week' }], mayAnswer: [], tags: [], createdBy: 'bob', created: at, history: [] }] },
  knowledge: { knowledgeQuick: 17 },
  approvals: { approvals: [{ task: 'globex/billing#3', step: 'apply', title: 'Scale the workers', tier: 'W1', env: 'staging', since: at, does: 'terraform apply' }] },
  ssh: { sshCommands: [{ id: 's1', requester: 'bob', at, chat: 'c1', tier: 'W1', user: 'ops', host: 'web-1', address: 'web-1.example.test', argv: ['uptime'], why: 'check the load', reason: 'a W1 host' }] },
  issues: { issues: [{ id: 'i1', requester: 'bob', at, chat: 'c2', title: 'Rotate the CI token', where: 'globex/billing', labels: ['ci'] }] },
  sql: { sql: [{ id: 'SQL-1', kind: 'update', state: 'pending', sql: 'UPDATE jobs SET state = \'done\' WHERE id = 4', server: 'app-db', type: 'postgres', database: 'app', user: 'app', bound: 100, by: 'bob', fourEyes: true, estimate: { dryRunRows: 1 } }] },
  profiles: { profiles: 1 },
  config: { config: [{ id: 3, kind: 'Policy', name: 'default', version: 2, by: 'bob', at, why: 'tighter budget', because: ['budget'], changes: ['budget 20 → 10'], diff: [{ op: '-', text: 'budget: 20' }, { op: '+', text: 'budget: 10' }] }] },
  blocked: { blocked: [{ task: 'globex/billing#9', step: 'plan', title: 'Upgrade the cluster', reason: 'the plan failed', since: at, retry: true }] },
  outbox: { outbox: [{ id: 'o1', kind: 'reply', target: 'slack', text: 'Done, the runner is back.', where: { label: '#ops' }, versions: [{ source: 'model', at }], lang: 'en', source: 'model', created: at }] },
  asks: { asks: [{ id: 'a1', groups: ['platform'], messages: 1, created: at, text: 'Is the runner down?', draft: null }] },
};
const SEC: Record<string, string> = { asks: 'outbox' };
/** Nothing is left out of the Needs you block: everything here waits for a person's decision (owner 2026-12-20). */
const BELOW: string[] = [];

/** Stubs GET /api/inbox: the real answer with nothing waiting, then `extra` over it. */
async function stub(page: Page, extra: () => Record<string, unknown>) {
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const real = await (await r.fetch()).json() as Record<string, unknown>;
    const none = { approvals: [], sshCommands: [], sql: [], issues: [], blocked: [], asks: [], outbox: [], config: [], profiles: 0, decisions: [], knowledgeQuick: 0, decided: [] };
    await r.fulfill({ json: { ...real, ...none, ...extra() } });
  }));
}
/** "N need you →" is the first thing of the slim summary line on top of the Inbox (owner 2026-12-22). */
async function goFirst(page: Page) {
  await page.click('[data-istrip] [data-need-go]');
}
const need = (page: Page) => page.getAttribute('[data-sources-strip]', 'data-need').then(Number);
/** The section that has the focus (the block around the heading, or the heading): its data-sec, and whether its top is on screen. */
const focused = (page: Page) => page.evaluate(() => {
  const a = document.activeElement as HTMLElement | null;
  const s = a ? (a.matches('[data-sec]') ? a : a.querySelector<HTMLElement>('[data-sec]')) : null;
  const r = a ? a.getBoundingClientRect() : null;
  return { sec: s ? s.dataset.sec || null : null, seen: !!r && r.top >= -1 && r.top < window.innerHeight };
});
/** Waits until the focus is on the section `s` (see focused). */
const focusOn = (page: Page, s: string) => page.waitForFunction((x) => {
  const a = document.activeElement as HTMLElement | null;
  const e = a ? (a.matches('[data-sec]') ? a : a.querySelector<HTMLElement>('[data-sec]')) : null;
  return !!e && e.dataset.sec === x;
}, s, { timeout: 10_000 });

describe.runIf(!!PW)('"N need you →" in the browser', () => {
  it('goes to the first item of every kind; from another tab via Needs you; the count is what the block shows', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 640 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      let cur: Record<string, unknown> = {};
      await stub(page, () => cur);
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      for (const [kind, data] of Object.entries(KINDS)) {
        cur = data;
        const sec = SEC[kind] || kind;
        // from another tab: Needs you opens, then its first item (another page first: the same hash twice draws nothing new)
        await page.goto(`${w.url}/#fleet/all`);
        await page.goto(`${w.url}/#inbox/history`);
        await page.waitForSelector('[data-itab=history][aria-selected=true]');
        if (BELOW.includes(kind)) {
          // owner 2026-12-20: only what waits for a person's decision counts; these are listed below the block
          await page.waitForSelector('[data-sources-strip][data-need="0"]', { state: 'attached' });
          expect(await page.$('[data-need-first]'), kind).toBeNull();
          continue;
        }
        await page.waitForSelector('[data-istrip] [data-need-go]');
        expect(await need(page), kind).toBe(1);
        await goFirst(page);
        await page.waitForFunction(() => location.hash === '#inbox/needs', undefined, { timeout: 10_000 });
        await focusOn(page, sec).catch(async () => { throw new Error(`${kind}: focus on ${JSON.stringify(await focused(page))}`); });
        expect(await focused(page), kind).toEqual({ sec, seen: true });
        // it is a row of the Needs you tab, which is selected, amber, with the count
        expect(await page.evaluate((x) => !!document.querySelector(`[data-needs-top] [data-sec="${x}"].nrow`), sec), kind).toBe(true);
        expect(await page.getAttribute('[data-itab=needs]', 'aria-selected'), kind).toBe('true');
        expect(await page.textContent('[data-itab=needs] [data-need-count]'), kind).toBe('1');
        // on Needs you: scroll away, then the button brings the item back and focuses it
        await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); (document.activeElement as HTMLElement | null)?.blur(); });
        await goFirst(page);
        await focusOn(page, sec).catch(async () => { throw new Error(`${kind}: focus on ${JSON.stringify(await focused(page))}`); });
        expect(await focused(page), kind).toEqual({ sec, seen: true });
        expect(await page.evaluate(() => location.hash)).toBe('#inbox/needs');
      }

      // all at once: the count is what the block shows, the first is the decision on top
      cur = Object.assign({}, ...Object.values(KINDS), { outbox: KINDS.outbox!.outbox, asks: KINDS.asks!.asks });
      await page.goto(`${w.url}/#inbox/history`);
      await page.waitForSelector('[data-itab=history][aria-selected=true]');
      await page.goto(`${w.url}/#inbox`);
      await page.waitForSelector('[data-sources-strip][data-need="11"]', { state: 'attached' });
      // owner 2026-12-22: #inbox opens on Jobs even while things wait; Needs you is amber with its count
      await page.waitForSelector('[data-itab=jobs][aria-selected=true]');
      expect(await page.$$eval('[data-itab]', (xs) => xs.map((x) => x.getAttribute('data-itab')))).toEqual(['jobs', 'needs', 'history']);
      await page.click('[data-itab=needs]');
      await page.waitForSelector('[data-itab=needs][aria-selected=true]');
      expect(await page.textContent('[data-itab=needs] [data-need-count]')).toBe('11');
      // previews: every kind at once, dusk, a desktop and a phone; and a row opened
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
        for (const [width, height] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(200);
          await page.screenshot({ path: join(SHOTS, `needs-all-${width}-dusk.png`) });
        }
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.click('[data-needs-top] [data-sec=config] .ntog');
        await page.waitForSelector('[data-needs-top] [data-sec=config] [data-proposal]');
        await page.screenshot({ path: join(SHOTS, 'needs-open-1440-dusk.png') });
        await page.click('[data-needs-top] [data-sec=config] .ntog');
        await page.setViewportSize({ width: 1280, height: 640 });
      }
      await page.waitForSelector('[data-needs-top] [data-sec=outbox]');
      const shown = await page.$$eval('[data-needs-top] [data-sec]', (xs) => xs.reduce((s, x) => s + Number(x.getAttribute('data-n')), 0));
      expect(await need(page)).toBe(shown);
      expect(shown).toBe(11);
      expect(await page.getAttribute('[data-needs-top]', 'data-n')).toBe('11');
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await goFirst(page);
      await focusOn(page, 'decisions');
      // the Canvas as the start page: every kind is a pin there, so its pins are the same count; the Inbox opened from it works the same
      await page.evaluate(() => (window as unknown as { dopCanvas: { setPersonal(v: string): void } }).dopCanvas.setPersonal('on'));
      await page.goto(`${w.url}/#fleet/all`);
      await page.goto(`${w.url}/`);
      await page.waitForSelector('[data-canvas] [data-cv-need]');
      const onMap = Number(await page.getAttribute('[data-cv-need]', 'data-cv-need'));
      expect(onMap).toBe(11);
      expect(await page.locator('.cv-pin').count()).toBe(11);
      expect(await page.locator('[data-cv-elsewhere]').count()).toBe(0);
      expect((await page.locator('.cv-pin').evaluateAll((ps) => ps.map((p) => p.getAttribute('data-kind')))).sort()).toEqual(['approval', 'ask', 'blocked', 'config', 'decision', 'issue', 'knowledge', 'outbox', 'profile', 'sql', 'ssh']);
      expect(await page.textContent('[data-cv-page=inbox] .n')).toBe('11');
      await page.click('[data-cv-pages] summary');
      await page.click('[data-cv-page=inbox]');
      await page.waitForSelector('[data-istrip] [data-need-go]');
      expect(await need(page)).toBe(11);
      await goFirst(page);
      await focusOn(page, 'decisions');
      expect(await page.evaluate(() => location.hash)).toMatch(/^#inbox(\/needs)?$/);
      await page.evaluate(() => (window as unknown as { dopCanvas: { setPersonal(v: string): void } }).dopCanvas.setPersonal('off'));
      // without the decision the oldest of the most urgent is first: the approval
      cur = { ...Object.assign({}, ...Object.values(KINDS)), decisions: [] };
      await page.goto(`${w.url}/#inbox/decisions`);
      // a hash change: the Inbox of the page before may still be there for a moment; wait for the new count
      await page.waitForSelector('[data-sources-strip][data-need="10"]', { state: 'attached' });
      await page.waitForSelector('[data-istrip] [data-need-go]');
      expect(await need(page)).toBe(10);
      await goFirst(page);
      await focusOn(page, 'approvals');
      // nothing waits: All clear, no button; #inbox opens Jobs, the Needs you tab says so in one line, no count
      cur = {};
      await page.goto(`${w.url}/#fleet/all`);
      await page.goto(`${w.url}/#inbox`);
      await page.waitForSelector('[data-all-clear]', { state: 'attached' });
      await page.waitForSelector('[data-itab=jobs][aria-selected=true]');
      expect(await page.$('[data-need-first], [data-need-go]')).toBeNull();
      expect(await page.$('[data-itab=needs].hot, [data-itab=needs] [data-need-count]')).toBeNull();
      await page.click('[data-itab=needs]');
      await page.waitForSelector('[data-needs-top][data-n="0"]');
      expect(await page.textContent('[data-needs-top]')).toBe('Nothing needs you');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
