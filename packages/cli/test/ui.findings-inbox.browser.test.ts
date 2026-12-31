/**
 * Inbox → Findings (owner 2026-12-26): Fleet → Findings moved into the Inbox as its third tab, with the chat on the
 * right as on Needs you and Jobs, and the long page in sub-tabs (?view=): Proposals, Filed, Resolved alerts, Recipes and
 * tags. Every old address lands on it with its filter; a finding's link opens the sub-tab that holds it. The tab
 * count, the sub-tab counts, back/forward, a live redraw, 1440 and 390 layout, contrast in light and dark. The answers
 * of core are stubbed with page.route in the shape core sends (the groups by core's own findingGroups); the rest is a
 * real serve. Sample data only. With DOP_SHOTS=<dir> it also writes the screenshots.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findingGroups, inboxRank } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fi-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const base = { workspace: 'acme', first: now - 5 * 86_400_000, last: now - 600_000, seen: 4, hours: null, fixKind: 'pr' };
const alert = (id: number, name: string, host: string, sev: string, status = 'open') => ({ ...base, id, key: `alert:prom:${name}:${host}`, kind: 'alert', status, severity: sev, figure: sev === 'high' ? 4 : 2,
  title: `${name} on ${host}`, proposal: 'Follow the runbook of the alert.',
  data: { source: 'prom', alert: name, host, state: status === 'resolved' ? 'resolved' : 'firing', severity: sev, labels: { cluster: 'eu-prod' }, ...(status === 'resolved' ? { resolvedAt: new Date(now - 3_600_000).toISOString() } : {}) } });
const OPEN = [alert(101, 'DiskFilling', 'web-1', 'high'), alert(102, 'DiskFilling', 'web-2', 'high'), alert(103, 'NodeHighCPU', 'db-1', 'medium'),
  { ...base, id: 104, key: 'source:sec:eu-prod/wl:web-1', kind: 'source', status: 'open', severity: 'high', ward: true, figure: 70, title: 'High: Privileged container · Node web-1 in cluster eu-prod', proposal: 'Drop privileged.',
    data: { source: 'sec', checkID: 'WL-001', level: 'high', severity: 'high', subject: 'Node web-1', node: 'web-1', cluster: 'eu-prod' } }];
const FILED = [{ ...base, id: 201, key: 'approval-wait', kind: 'flow', status: 'ticketed', ticket: 'PLAT-99', severity: 'medium', figure: 9, hours: 31.5, title: 'Approvals wait 9 h (median of 12)', proposal: 'A second approver.', data: {} }];
const RESOLVED = [alert(301, 'ClockSkew', 'db-2', 'medium', 'resolved')];
const findingsBody = (u: URL) => {
  const st = u.searchParams.get('status') ?? 'open';
  return { findings: st === 'open' ? OPEN : st === 'ticketed' ? FILED : st === 'resolved' ? RESOLVED : [], muted: [], person: true, tracker: null, dryRun: true, mayFile: true,
    autoFile: { rule: null, on: false, next: [], interrupted: [], today: 0, perDay: 0 } };
};
const groupsOf = (u: URL) => {
  const hp = u.searchParams.get('hosts') ?? '5';
  const g = findingGroups(OPEN as unknown as Parameters<typeof findingGroups>[0], { now, hosts: hp === 'all' ? 'all' : Number(hp), envOf: () => 'production' });
  const problems = g.rules.length;
  if (u.searchParams.get('order') === 'inbox') g.rules.sort(inboxRank);
  const limit = u.searchParams.get('limit');
  return { ...g, problems, rules: limit === null ? g.rules : g.rules.slice(0, Number(limit)) };
};

/** Text colour against the first opaque background behind it: the WCAG ratio. */
const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim()).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100; });
})()`;

type Page = import('playwright-core').Page;
const hash = (page: Page) => page.evaluate(() => location.hash);
const views = (page: Page) => page.$$eval('[data-fd-views] [data-fd-view]', (xs) => xs.map((x) => [x.getAttribute('data-fd-view'), x.getAttribute('aria-selected'), x.querySelector('[data-fd-view-n]')?.textContent ?? null]));

describe.runIf(!!PW)('Inbox → Findings', () => {
  it('the third Inbox tab: sub-tabs with their addresses, old links, a finding link, back/forward; 1440 and 390; contrast', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route(/\/api\/findings(\?.*)?$/, safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        await r.fulfill({ json: findingsBody(new URL(r.request().url())) });
      }));
      await page.route((u) => u.pathname === '/api/findings/groups', (r) => r.fulfill({ json: groupsOf(new URL(r.request().url())) }));
      // the counts of the sub-tabs, as core counts the lists above
      const n = (status: string) => (findingsBody(new URL(`http://x/api/findings?status=${status}`)) as { findings: unknown[] }).findings.length;
      await page.route((u) => u.pathname === '/api/findings/counts', (r) => r.fulfill({ json: { open: n('open'), ticketed: n('ticketed'), resolved: n('resolved') } }));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });
      const shot = async (name: string) => { if (SHOTS) { await page.mouse.move(0, 0); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); } };

      // ---- the tabs of the Inbox: Needs you · Findings (N) · Jobs (owner 2026-12-29: Findings before Jobs); N as By problem counts
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-itab=findings] [data-fd-count]');
      expect(await page.$$eval('[data-itab]', (xs) => xs.map((x) => x.getAttribute('data-itab')))).toEqual(['needs', 'findings', 'tasks']);
      const total = await page.getAttribute('[data-itab=findings] [data-fd-count]', 'data-fd-count');
      expect(Number(total)).toBeGreaterThan(0);
      // the Fleet findings block is on the Findings tab now (owner 2026-12-29): nothing of it in Needs you
      expect(await page.locator('[data-fd-inbox], [data-fd-ib-rule], main [data-finding]').count()).toBe(0);
      const needsBox = await page.$eval('.desk.withchat', (d) => ({ items: d.querySelector(':scope > .items')!.getBoundingClientRect().width, chat: d.querySelector(':scope > [data-chatpanel], :scope > .sidechat')!.getBoundingClientRect().width }));
      await page.click('[data-itab=findings]');

      // ---- Proposals (default): By problem, the open findings, the chat column at the same widths as Needs you
      await page.waitForSelector('[data-blk=by-problem] .fd-row');
      expect(await hash(page)).toBe('#inbox/findings');
      expect(await page.getAttribute('[data-itab=findings]', 'aria-selected')).toBe('true');
      expect(await views(page)).toEqual([['proposals', 'true', '4'], ['filed', 'false', '1'], ['resolved', 'false', '1'], ['muted', 'false', expect.any(String)], ['recipes', 'false', expect.any(String)]]);
      expect(await page.locator('[data-findings] [data-finding]').count()).toBe(OPEN.length);
      // its numbers head By problem: the same count as the tab
      expect(await page.getAttribute('[data-fd-sum] [data-fd-open]', 'data-fd-open')).toBe(total);
      expect(await page.locator('[data-filed], [data-resolved], [data-improve]').count()).toBe(0);
      const fdBox = await page.$eval('.desk.withchat', (d) => ({ items: d.querySelector(':scope > .items')!.getBoundingClientRect().width, chat: d.querySelector(':scope > [data-chatpanel], :scope > .sidechat')!.getBoundingClientRect().width }));
      expect(Math.abs(fdBox.items - needsBox.items)).toBeLessThan(2);
      expect(Math.abs(fdBox.chat - needsBox.chat)).toBeLessThan(2);
      expect(await page.locator('[data-fleet-tab]').count()).toBe(0);
      // no stray "null" text in the list (replaceChildren writes a null as text)
      expect(await page.textContent('[data-fd-list]')).not.toContain('null');
      await shot('inbox-findings-proposals-by-problem-1440');
      // the Proposals list starts folded (owner 2026-12-28); opened by hand it stays open on the next visits
      expect(await page.getAttribute('[data-fold-toggle=proposals]', 'aria-expanded')).toBe('false');
      await page.click('[data-fold-toggle=proposals]');
      // Discuss opens the chat column in place: no drawer, the same address
      await page.click('[data-findings] [data-discuss="101"]');
      await page.waitForTimeout(400);
      expect(await page.locator('[data-chatpanel=drawer]').count()).toBe(0);
      expect(await hash(page)).toBe('#inbox/findings');

      // ---- each sub-tab its own address; back and forward walk them; a live redraw keeps the one open
      await page.click('[data-fd-view=filed]');
      await page.waitForSelector('[data-filed] [data-finding="approval-wait"]');
      expect(await hash(page)).toBe('#inbox/findings?view=filed');
      expect((await views(page)).find((x) => x[0] === 'filed')![1]).toBe('true');
      expect(await page.locator('[data-findings]').count()).toBe(0);
      await shot('inbox-findings-filed-1440');
      await page.click('[data-fd-view=resolved]');
      await page.waitForSelector(`[data-resolved] [data-finding="${RESOLVED[0]!.key}"]`);
      expect(await hash(page)).toBe('#inbox/findings?view=resolved');
      await shot('inbox-findings-resolved-1440');
      await page.click('[data-fd-view=recipes]');
      await page.waitForSelector('[data-blk=recipes-and-tags]');
      expect(await hash(page)).toBe('#inbox/findings?view=recipes');
      await shot('inbox-findings-recipes-1440');
      await page.evaluate('refresh(true)');
      await page.waitForTimeout(300);
      await page.waitForSelector('[data-blk=recipes-and-tags]');
      expect((await views(page)).find((x) => x[0] === 'recipes')![1]).toBe('true');
      await page.goBack();
      await page.waitForSelector(`[data-resolved] [data-finding="${RESOLVED[0]!.key}"]`);
      await page.goBack();
      await page.waitForSelector('[data-filed] [data-finding="approval-wait"]');
      await page.goBack();
      await page.waitForSelector('[data-findings] [data-finding]');
      expect(await hash(page)).toBe('#inbox/findings');
      await page.goForward();
      await page.waitForSelector('[data-filed] [data-finding="approval-wait"]');
      expect(await hash(page)).toBe('#inbox/findings?view=filed');
      // filters stay with the sub-tab: sort and search in the address, back keeps them
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('[data-blk=by-problem] .fd-row');
      await page.click('[data-fd-sort=severity]');
      expect(await hash(page)).toBe('#inbox/findings?sort=severity');
      await page.click('[data-fd-view=filed]');
      await page.waitForSelector('[data-filed]');
      expect(await hash(page)).toBe('#inbox/findings?view=filed&sort=severity');
      await page.goBack();
      await page.waitForSelector('[data-blk=by-problem] .fd-row');
      expect(await page.getAttribute('[data-fd-sort=severity]', 'aria-pressed')).toBe('true');

      // ---- old addresses land on the tab with the same filter and sub-tab
      const lands = async (from: string, to: string, ready: string) => {
        await page.goto(`${w.url}/#inbox/tasks`);
        await page.waitForSelector('[data-itab=tasks][aria-selected=true]');
        await page.goto(`${w.url}/${from}`);
        await page.waitForFunction((x) => decodeURIComponent(location.hash) === decodeURIComponent(x), to);
        await page.waitForSelector(ready);
        expect(await page.locator('main .kill').count(), from).toBe(0);
      };
      await lands('#fleet/findings', '#inbox/findings', '[data-findings] [data-finding]');
      await lands('#fleet/findings?sort=rising&q=disk', '#inbox/findings?sort=rising&q=disk', '[data-fd-sort=rising][aria-pressed=true]');
      expect(await page.inputValue('[data-fd-filter]')).toBe('disk');
      await lands('#fleet/findings?rule=am:DiskFilling', '#inbox/findings?rule=am:DiskFilling', '[data-fd-rule-view]');
      await lands('#fleet/findings?view=filed', '#inbox/findings?view=filed', '[data-filed]');
      await lands('#improve?view=recipes', '#inbox/findings?view=recipes', '[data-blk=recipes-and-tags]');
      await lands('#improve?group=alertmanager', '#inbox/findings?group=alertmanager', '[data-cloud-filter]:not([hidden])');
      // a filed ticket's link and a resolved alert's link: their own sub-tab, the finding marked
      await lands('#fleet/findings/approval-wait', '#inbox/findings/approval-wait?view=filed', '[data-filed] [data-finding="approval-wait"][data-linked]');
      const rk = encodeURIComponent(RESOLVED[0]!.key);
      await lands(`#fleet/findings/${rk}`, `#inbox/findings/${rk}?view=resolved`, '[data-resolved] [data-linked]');
      await lands(`#inbox/findings/${encodeURIComponent(OPEN[2]!.key)}`, `#inbox/findings/${encodeURIComponent(OPEN[2]!.key)}`, '[data-findings] [data-linked]');
      // gone: the list and a plain note; a dismissed one says so
      await lands('#inbox/findings/alert%3Agone', '#inbox/findings/alert%3Agone', '[data-fd-gone-key="alert:gone"]');
      await page.waitForSelector('[data-findings] [data-finding]');

      // ---- contrast of the tabs and their counts, light and dark
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.dataset.theme = t; }, theme);
        await page.goto(`${w.url}/#inbox/findings?view=filed`);
        await page.reload();
        await page.waitForSelector('[data-filed]');
        const c = await page.evaluate(contrastOf('[data-itab], [data-itab] .tabn, [data-fd-views] [data-fd-view], [data-fd-views] .tabn')) as number[];
        expect(c.length, theme).toBeGreaterThan(6);
        expect(Math.min(...c), `${theme}: ${c.join(' ')}`).toBeGreaterThanOrEqual(4.5);
        if (theme === 'dark') { await page.goto(`${w.url}/#inbox/findings`); await page.waitForSelector('[data-blk=by-problem] .fd-row'); await shot('inbox-findings-proposals-dark-1440'); }
      }
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'light'); document.documentElement.dataset.theme = 'light'; });

      // ---- a phone: nothing wider than the screen, the sub-tabs one row that scrolls
      await page.setViewportSize({ width: 390, height: 844 });
      for (const v of ['', '?view=filed', '?view=resolved', '?view=muted', '?view=recipes']) {
        await page.goto(`${w.url}/#inbox/findings${v}`);
        await page.reload();
        await page.waitForSelector('[data-fd-views]');
        await page.waitForSelector(v ? '[data-fd-view].on' : '[data-blk=by-problem] .fd-row');
        expect(await page.evaluate(() => document.scrollingElement!.scrollWidth), v).toBeLessThanOrEqual(391);
        const row = await page.$eval('[data-fd-views]', (e) => ({ wrap: getComputedStyle(e).flexWrap, ox: getComputedStyle(e).overflowX, top: [...e.children].map((c) => Math.round(c.getBoundingClientRect().top)) }));
        expect(row.wrap, v).toBe('nowrap');
        expect(row.ox, v).toBe('auto');
        expect(new Set(row.top).size, v).toBe(1);
        await shot(`inbox-findings-${v ? v.slice(6) : 'proposals'}-390`);
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
