/**
 * The receiver replicas on Connections → What dop reads → Pollers (SPEC §5.22.3, §5.22.7 Health): beside the poller
 * pods, each replica with its version, last heartbeat and live or silent, from the receiver line of GET /api/health.
 * A core with no receiver and inline pollers shows no such part. /api/pollers and /api/health are stubbed in the shape
 * core sends. 1440 and 390 px. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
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

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-rcv-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '60s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('the Pollers page lists the receiver replicas', () => {
  it('each replica: version, last heartbeat, live or silent; nothing when there is no receiver; 390 px', async () => {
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

      // inline pollers and no receiver (the core as it is): no receiver part
      await page.goto(`${w.url}/#connections/pollers`);
      await page.waitForSelector('[data-pollers-total]');
      expect(await page.locator('[data-receivers-head]').count()).toBe(0);

      // pods and two receiver replicas, one silent
      const now = Date.now();
      await page.route((u) => u.pathname === '/api/pollers', async (r) => {
        const j = await (await r.fetch()).json();
        j.placement = { mode: 'external', groups: [{ group: 'intakes', at: 'pod', pod: 'dop-pollers-intakes-0', beat: now - 4000, fallback: false }],
          pods: [{ pod: 'dop-pollers-intakes-0', groups: ['intakes'], only: [], at: now - 4000, first: now - 600_000, silent: false, version: 'go-0.3.0' }] };
        await r.fulfill({ json: j });
      });
      await page.route((u) => u.pathname === '/api/health', async (r) => {
        const j = await (await r.fetch()).json();
        const rcv = j.components.find((c: { id: string }) => c.id === 'receiver');
        Object.assign(rcv, { state: 'live', line: '1 replica(s) live, 1 silent', parts: [
          { pod: 'dop-receiver-7d9-a', at: now - 5000, silent: false, version: 'node-0.40.0' },
          { pod: 'dop-receiver-7d9-b', at: now - 120_000, silent: true },
        ] });
        await r.fulfill({ json: j });
      });
      await page.goto(`${w.url}/#connections`);
      await page.goto(`${w.url}/#connections/pollers`);
      await page.waitForSelector('[data-receivers] [data-receiver-row="dop-receiver-7d9-a"]');
      expect(await page.textContent('[data-receivers-head]')).toBe('Receiver replicas (2)');
      const a = '[data-receiver-row="dop-receiver-7d9-a"]';
      expect(await page.textContent(`${a} td.key`)).toBe('dop-receiver-7d9-anode-0.40.0');
      expect(await page.getAttribute(`${a} [data-silent]`, 'data-silent')).toBe('no');
      expect(await page.textContent(`${a} td:nth-child(2)`)).toMatch(/^\ds ago$/);
      const bRow = '[data-receiver-row="dop-receiver-7d9-b"]';
      expect(await page.getAttribute(`${bRow} [data-silent]`, 'data-silent')).toBe('yes');
      expect(await page.textContent(`${bRow} [data-silent]`)).toBe('silent');
      expect(await page.textContent(`${bRow} td:nth-child(2)`)).toBe('2m ago');
      // the poller pods are still there, above it
      expect(await page.locator('[data-pods] [data-pod-row="dop-pollers-intakes-0"]').count()).toBe(1);

      // 390 px: the table scrolls inside its box, the page does not
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForSelector('[data-receivers]');
      const wide = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(wide).toBeLessThanOrEqual(390);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
