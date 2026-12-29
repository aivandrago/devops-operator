/**
 * Run now of a poller (SPEC §11.1.2) in a real browser: the button on a row of Connections → What dop reads → Pollers,
 * on a poller's page and on a feed of the Sources tab says "Running…", then what came of it, in place (read, new, or the
 * error), and the row's last and next look follow. The flow scan is run for real by core's loop (woken at once); a
 * second click within 30 s is refused in words. The feed's intake is run by a poller pod: /api/pollers and its run are
 * stubbed in the shape core sends. 1440 and 390 px; with DOP_SHOTS=<dir> it writes the previews.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-run-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  // a loop of a minute: only Run now makes it tick again soon (its first tick runs the day's flow scan)
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '60s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('Run now of a poller', () => {
  it('a row, a poller page and a feed: Running…, then the result in place; the gap; 390 px', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // the Pollers tab: the flow scan can be run; Slack is pushed, so it has no button
      await page.goto(`${w.url}/#connections/reads/pollers`);
      const scan = '[data-pollers] [data-poller="scan:flow"]';
      await page.waitForSelector(`${scan} [data-run-now="scan:flow"]`);
      expect(await page.locator('[data-pollers] [data-poller^="slack:"] [data-run-now]').count()).toBe(0);
      await page.click(`${scan} [data-run-now]`);
      await page.waitForSelector(`${scan} [data-run-now][aria-busy=true]`);
      expect(await page.textContent(`${scan} [data-run-now]`)).toBe('Running…');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pollers-running-1440.png'), fullPage: false });
      await page.waitForSelector(`${scan} [data-run-result=done]`, { timeout: 30_000 });
      expect(await page.textContent(`${scan} [data-run-result]`)).toMatch(/^Done( in [\d.]+ (ms|s))?: (no|\d+) tickets? read, 0 new$/);
      // the row is drawn again from the new look: its last run is now, its next look a day on
      expect(await page.getAttribute(`${scan} [data-last]`, 'data-last')).toBe('ok');
      expect(await page.textContent(`${scan} [data-last]`)).toMatch(/\ds ago/);
      expect(await page.textContent(`${scan} [data-next-look]`)).toMatch(/^next look \d\d:\d\d$/);
      expect(await page.textContent(`${scan} [data-run-now]`)).toBe('Run now');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pollers-done-1440.png'), fullPage: false });
      // again within 30 s: refused, the reason in place
      await page.click(`${scan} [data-run-now]`);
      await page.waitForSelector(`${scan} [data-run-result=failed]`);
      expect(await page.textContent(`${scan} [data-run-result]`)).toMatch(/was asked to run \d+ s ago: once in 30 s, again in \d+ s/);

      // the poller's page: Last run, Next look and Run now; a watch kind with nothing waiting says why it cannot run
      await page.goto(`${w.url}/#connections/reads/pollers/${encodeURIComponent('scan:flow')}`);
      await page.waitForSelector('[data-poller-page="scan:flow"]');
      await page.waitForSelector('[data-run-now-dd] [data-run-now]');
      expect(await page.textContent('[data-run-now-dd] [data-run-result]')).toMatch(/once in 30 s/);   // the state stays while the page changes
      expect(await page.textContent('dl [data-next-look]')).toMatch(/^\d\d:\d\d$/);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'poller-page-1440.png'), fullPage: false });
      await page.goto(`${w.url}/#connections/reads/pollers/${encodeURIComponent('watch:http')}`);
      await page.waitForSelector('[data-run-now-dd] [data-run-why]');
      expect(await page.textContent('[data-run-now-dd]')).toContain('Not available: nothing of this kind waits');

      // a feed on the Sources tab whose intake a poller pod reads: the pod's heartbeat, then its look
      let asks = 0;
      let lookAt = 0;
      await page.route((u) => u.pathname === '/api/pollers', async (r) => {
        const j = await (await r.fetch()).json();
        const row = j.components.find((c: { id: string }) => c.id === 'intake:jira:platform-jira');
        Object.assign(row, { on: true, why: null, everyMs: 60_000, where: { at: 'pod', pod: 'dop-pollers-intakes-0', beat: Date.now() - 4000 }, run: { can: true, why: null, asked: null },
          last: { at: lookAt || Date.now() - 50_000, ok: true, read: lookAt ? 3 : 2, error: null } });
        await r.fulfill({ json: j });
      });
      await page.route((u) => u.pathname === `/api/pollers/${encodeURIComponent('intake:jira:platform-jira')}/run`, async (r) => {
        asks++;
        await r.fulfill({ status: 202, json: { poller: 'intake:jira:platform-jira', name: 'Jira intake platform-jira', at: Date.now(), where: { at: 'pod', pod: 'dop-pollers-intakes-0' }, said: 'poller pod dop-pollers-intakes-0 runs it at its next heartbeat' } });
        lookAt = Date.now() + 2000;
      });
      await page.route((u) => u.pathname === `/api/pollers/${encodeURIComponent('intake:jira:platform-jira')}`, async (r) => {
        const j = await (await r.fetch()).json();
        j.runs = lookAt && Date.now() >= lookAt ? [{ component: 'intake:jira:platform-jira', ok: true, read: 3, byCode: 2, byModel: 1, at: lookAt, ms: 420, run: true }] : [];
        await r.fulfill({ json: j });
      });
      await page.goto(`${w.url}/#connections/reads`);
      const feed = '[data-feed="Intake/platform-jira"]';
      await page.waitForSelector(`${feed} [data-feed-head]`);
      if ((await page.getAttribute(`${feed} [data-feed-head]`, 'aria-expanded')) !== 'true') await page.click(`${feed} [data-feed-head]`);
      await page.click(`${feed} [data-run-now]`);
      await page.waitForSelector(`${feed} [data-run-result=running]:has-text("poller pod dop-pollers-intakes-0 takes it at its next heartbeat")`);
      expect(await page.textContent(`${feed} [data-run-now]`)).toBe('Running…');
      await page.waitForSelector(`${feed} [data-run-result=done]`, { timeout: 20_000 });
      expect(await page.textContent(`${feed} [data-run-result]`)).toBe('Done in 420 ms: 3 tickets read, 1 new');
      expect(asks).toBe(1);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'feed-done-1440.png'), fullPage: false });

      // 390 px: the row's button and its result fit
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#connections/reads/pollers/${encodeURIComponent('intake:jira:platform-jira')}`);
      await page.waitForSelector('[data-run-now-dd] [data-run-result=done]');
      const box = await page.locator('[data-run-now-dd] [data-run-now]').boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'poller-page-390.png'), fullPage: true });
      await page.goto(`${w.url}/#connections/reads/pollers`);
      await page.waitForSelector('[data-pollers] [data-poller="scan:flow"] [data-run-now]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pollers-390.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
