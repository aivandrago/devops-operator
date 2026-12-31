/**
 * The Terminal of a work item (SPEC §5.16.1) in a real browser: the reporter ships lines through MCP work_log; the
 * job's session shows its Timeline and under it the Terminal, live by the event stream (no reload): steps fold, the
 * search filters, it follows new lines until the person scrolls up and "Jump to live" brings it back; times in the
 * viewer's local 24-hour clock; a secret shipped by mistake is never on the page; the Jobs row shows the newest line,
 * muted, on one line; the phone layout (390) fits. A real serve with sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440 and 390, dusk).
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const GH = `ghp_${'Z9y8X7w6V5'.repeat(4)}`;

describe.skipIf(!PW)('work item Terminal', () => {
  it('Timeline + Terminal live, steps fold, search, jump to live, local times, no secret, Jobs row line, phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-work-log-'));
    const token = 'l'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const base = `http://127.0.0.1:${port}`;
    const mk = async (name: string, scopes: string[]) => (await (await fetch(`${base}/api/settings/mcp/${name}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make', scopes }) })).json() as { token: string }).token;
    const dev = await mk('dev-board', ['work:report']);
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = ((await (await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${dev}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, { id: number }> } }).result;
      if (r.isError) throw new Error(r.content[0]!.text);
      return r.structuredContent;
    };
    const t0 = Date.now() - 40 * 60_000;
    const id = (await tool('work_start', { title: 'Search: rank recent facts higher', kind: 'feature', product: 'dop', repo: 'acme/dop', key: 'rank', progress: 'targeted tests running', links: ['https://git.example.com/acme/dop/pulls/212'] })).item.id;
    await tool('work_update', { key: 'rank', status: 'running', progress: 'targeted tests running' });
    const at = (m: number) => t0 + m * 60_000;
    await tool('work_log', { key: 'rank', lines: [
      { at: at(0), stream: 'step', text: 'Read the ranking code' },
      { at: at(1), stream: 'cmd', text: 'Read · packages/core/src/knowledge-quick.ts' },
      { at: at(2), stream: 'cmd', text: 'Find the callers of rank() · grep -rn "rank(" packages/core/src' },
      { at: at(2), stream: 'out', text: 'exit 0' },
      { at: at(3), stream: 'note', text: 'Recent facts lose to old ones with more words; add a recency weight.' },
      { at: at(10), stream: 'step', text: 'Change and unit tests' },
      { at: at(11), stream: 'cmd', text: 'Edit · packages/core/src/knowledge-quick.ts' },
      ...Array.from({ length: 40 }, (_, i) => ({ at: at(12) + i * 1000, stream: 'cmd', text: `Run one test file · npx vitest run test/rank-${i}.test.ts` })),
      { at: at(14), stream: 'out', text: 'exit 1' },
      { at: at(15), stream: 'note', text: `fixing the fixture; pushed with ${GH}` },
      { at: at(20), stream: 'step', text: 'Targeted tests on the test worker' },
      { at: at(21), stream: 'cmd', text: 'Run the targeted tests · bash ci/targeted.sh' },
    ] });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.context().setDefaultTimeout(60_000);
      await page.goto(`${base}/`);
      // the list beside the session (#inbox/tasks opens the expanded list until the person folds it)
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.setItem('dop-jobs-f', 'ours'); localStorage.setItem('dop-jobs-fold', '1'); });
      await page.goto(`${base}/#inbox/tasks`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector(`[data-job-row="work-${id}"]`);
      // the Jobs row: the newest log line, muted, one line
      const row = `[data-job-row="work-${id}"] [data-job-log="${id}"]`;
      expect(await page.textContent(row)).toBe('$ Run the targeted tests · bash ci/targeted.sh');
      expect(await page.$eval(row, (e) => { const s = getComputedStyle(e); return [s.whiteSpace, s.textOverflow, s.overflow]; })).toEqual(['nowrap', 'ellipsis', 'hidden']);
      await page.click(`[data-job-row="work-${id}"] .nti`);
      await page.waitForSelector(`[data-job-detail="work-${id}"] [data-work-history="${id}"][open]`);
      await page.waitForSelector(`[data-term="${id}"][data-loaded="1"]`);
      // the Timeline is above the Terminal
      expect(await page.evaluate((i) => { const t = document.querySelector(`[data-work-history="${i}"]`)!, x = document.querySelector(`[data-term="${i}"]`)!; return !!(t.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING); }, id)).toBe(true);
      // every time in the viewer's zone, 24 h: the Timeline too; the PR is shown once (on the item, not again in its history)
      await page.waitForSelector(`[data-work-history="${id}"] .hat`);
      expect(await page.$$eval(`[data-work-history="${id}"] .hat`, (xs) => xs.map((x) => x.textContent))).toEqual(expect.arrayContaining([expect.not.stringMatching(/AM|PM/)]));
      expect(await page.textContent(`[data-work-history="${id}"]`)).not.toMatch(/\b(AM|PM)\b/);
      expect(await page.locator(`[data-job-detail="work-${id}"] [data-work-link=pr]`).count()).toBe(1);
      // the chat beside it: no setup hint for a work item, a note that its agent works outside dop
      await page.waitForSelector(`[data-chatpanel] [data-nochat-work="${id}"]`);
      expect(await page.locator('[data-chatpanel] [data-nochat]:has-text("Start with the ToolServer")').count()).toBe(0);
      const term = `[data-term-log="${id}"]`;
      expect(await page.locator(`${term} .tsh`).count()).toBe(3);
      expect(await page.locator(`${term} .ln:not(.tsh)`).count()).toBe(48);
      // monospace, the dark screen surface in any theme
      expect(await page.$eval(term, (e) => [getComputedStyle(e).fontFamily, getComputedStyle(e).backgroundColor])).toEqual([expect.stringMatching(/mono|Menlo|Consolas/i), 'rgb(13, 15, 18)']);
      // times in the viewer's own clock, 24 h
      const first = await page.$eval(`${term} .tsh .t`, (e) => e.textContent);
      expect(first).toBe(new Date(at(0)).toTimeString().slice(0, 8));
      expect(first).toMatch(/^\d\d:\d\d:\d\d$/);
      // nothing secret reaches the page
      expect(await page.textContent(term)).toContain('[REDACTED:github-token]');
      expect(await page.content()).not.toContain(GH);
      // it follows: at the end
      const atEnd = () => page.$eval(term, (e) => e.scrollHeight - e.scrollTop - e.clientHeight < 24);
      await expect.poll(atEnd).toBe(true);
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.evaluate(() => document.querySelector('[data-term-label]')!.scrollIntoView({ block: 'start' })); await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, 'work-terminal-1440-dusk.png') }); }
      // live: a new line arrives without a reload
      await tool('work_log', { key: 'rank', lines: [{ stream: 'out', text: 'exit 0 · 212 tests passed' }] });
      await page.waitForFunction((s) => (document.querySelector(s)!.textContent || '').includes('212 tests passed'), term, { timeout: 15_000 });
      await expect.poll(atEnd).toBe(true);
      await page.waitForFunction((r) => document.querySelector(r)?.textContent === '↳ exit 0 · 212 tests passed', row);
      expect(await page.locator(`${term} .ln.exit.ok`).count()).toBeGreaterThanOrEqual(2);
      expect(await page.locator(`${term} .ln.exit.bad`).count()).toBe(1);
      // scrolled up: it stops following and offers Jump to live; a new line does not move the view
      await page.$eval(term, (e) => { e.scrollTop = 0; e.dispatchEvent(new Event('scroll')); });
      await page.waitForSelector(`[data-term="${id}"] [data-term-jump]:not([hidden])`);
      await tool('work_log', { key: 'rank', lines: [{ stream: 'step', text: 'Merge' }, { stream: 'cmd', text: 'Merge the PR · tea pr merge 212' }] });
      await page.waitForFunction((s) => (document.querySelector(s)!.textContent || '').includes('tea pr merge 212'), term, { timeout: 15_000 });
      expect(await page.$eval(term, (e) => e.scrollTop)).toBe(0);
      await page.click(`[data-term="${id}"] [data-term-jump]`);
      await expect.poll(atEnd).toBe(true);
      expect(await page.isHidden(`[data-term="${id}"] [data-term-jump]`)).toBe(true);
      // a step folds and unfolds what follows it
      const sec = `${term} .tsec:nth-child(2)`;
      await page.click(`${sec} > .tsh`);
      expect(await page.isHidden(`${sec} > .tbody`)).toBe(true);
      expect(await page.getAttribute(`${sec} > .tsh`, 'aria-expanded')).toBe('false');
      // a redraw of the page (a work report) keeps the fold and the lines
      await tool('work_update', { key: 'rank', progress: 'merging' });
      await page.waitForFunction((i) => document.querySelector(`[data-work="${i}"] [data-work-progress]`)?.textContent === 'merging', id, { timeout: 15_000 });
      expect(await page.isHidden(`${sec} > .tbody`)).toBe(true);
      await page.click(`${sec} > .tsh`);
      expect(await page.isVisible(`${sec} > .tbody`)).toBe(true);
      // the search: only matching lines, a folded step with hits opens
      await page.click(`${sec} > .tsh`);
      await page.fill(`[data-term="${id}"] [data-term-search]`, 'rank-3');
      await expect.poll(() => page.locator(`${term} .tbody .ln:visible`).count()).toBe(11); // rank-3, rank-30..39
      expect(await page.textContent(`[data-term="${id}"] [data-term-count]`)).toMatch(/^11 lines match of \d+$/);
      await page.fill(`[data-term="${id}"] [data-term-search]`, '');
      await expect.poll(() => page.isHidden(`${sec} > .tbody`)).toBe(true);
      // phone: list, then the session full width, nothing sticks out
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const box = await page.locator(`[data-term="${id}"]`).boundingBox();
      expect(box!.width).toBeGreaterThan(300);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      if (SHOTS) { await page.locator(`[data-term="${id}"]`).scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, 'work-terminal-390-dusk.png') }); }
      await page.goto(`${base}/#inbox/tasks`);
      await page.waitForSelector(row);
      if (SHOTS) { await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, 'work-jobs-list-390-dusk.png') }); }
      await page.setViewportSize({ width: 1440, height: 900 });
      if (SHOTS) { await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, 'work-jobs-list-1440-dusk.png') }); }
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 180_000);
});
