/**
 * The size of a knowledge import upload in a real browser (owner 2026-12-31: a zip under 1 MB got a bare HTTP 413):
 * the limit is said beside the picker before anything is sent, a larger file is refused on the page, and a 413 from a
 * proxy in front of dop (HTML, not core's JSON) says so with the limit. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { mkdtempSync } from 'node:fs';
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

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-limit-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('knowledge import: the upload limit', () => {
  it('says 25 MB before the upload; refuses a larger file on the page; a proxy 413 is explained, never a bare status', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#knowledge/transfer/import`);
      await page.waitForSelector('[data-kx-limit]');
      expect(await page.getAttribute('[data-kx-limit]', 'data-kx-limit')).toBe(String(25 * 1024 * 1024));
      expect(await page.textContent('[data-kx-limit]')).toMatch(/^Files up to 25 MB/);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'import-limit.png') });

      // a proxy in front of dop with a smaller body limit: its HTML 413, before dop sees the upload
      await page.route('**/api/knowledge/import/plan', safeRoute((route) => route.fulfill({ status: 413, contentType: 'text/html', body: '<html><body><h1>413 Request Entity Too Large</h1></body></html>' })));
      await page.setInputFiles('[data-kx-file]', { name: 'kb.zip', mimeType: 'application/zip', buffer: Buffer.alloc(900 * 1024, 1) });
      await page.click('[data-kx-planbtn]');
      await page.waitForSelector('#toast.on');
      const t = await page.textContent('#toast');
      expect(t).toContain('refused as too large by the server in front of dop (HTTP 413)');
      expect(t).toContain('files up to 25 MB');
      expect(t).toContain('client_max_body_size');
      await page.unroute('**/api/knowledge/import/plan');

      // core's own limit, smaller here: a larger file is refused on the page, nothing is sent
      let sent = 0;
      // (the list itself is for a person signed in with a code; this session has a token, so the answer is made here)
      await page.route('**/api/knowledge/imports', safeRoute((route) => route.fulfill({ json: { imports: [], maxBytes: 2000 } })));
      await page.route('**/api/knowledge/import/plan', safeRoute((route) => { sent++; return route.continue(); }));
      await page.reload();
      await page.waitForSelector('[data-kx-limit="2000"]');
      await page.evaluate(() => document.querySelector('#toast')!.classList.remove('on'));
      await page.setInputFiles('[data-kx-file]', { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.alloc(3000, 0x61) });
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toMatch(/notes\.md is 3 KB: an import takes files up to 2 KB/);
      await page.click('[data-kx-planbtn]');
      expect(sent).toBe(0);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
