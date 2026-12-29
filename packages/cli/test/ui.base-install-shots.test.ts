/**
 * Screenshots of Settings → Infrastructure → Tools on a fresh install: before (the image's folder was a copy of the
 * examples) and after (the base install, images/core/agents). Haze at 1440. Runs only with DOP_PLAYWRIGHT and
 * DOP_SHOTS=<dir>; files tools-before-1440-haze.png and tools-after-1440-haze.png.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';

const ROOT = join(import.meta.dirname, '../../..');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.runIf(!!PW && !!SHOTS)('base install screenshots', () => {
  it('the Tools page with the examples and with the base install; Haze 1440', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      for (const [name, folder] of [['before', join(ROOT, 'examples/agents')], ['after', join(ROOT, 'images/core/agents')]] as const) {
        const dir = mkdtempSync(join(tmpdir(), 'dop-base-shots-'));
        const token = 'c'.repeat(40);
        Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
        const ac = new AbortController();
        let done!: Promise<number>;
        const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '60m', '--agents', folder, '--data', join(dir, 'data'), '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
        delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
        try {
          const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
          page.on('pageerror', (e) => errors.push(e.message));
          await page.goto(`http://127.0.0.1:${port}/#settings/ai/tools`);
          await page.fill('input[aria-label="API token"]', token);
          await page.click('button:has-text("Sign in")');
          await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
          await page.reload();
          await page.waitForSelector('.sg-main');
          await page.waitForTimeout(1200);
          await page.screenshot({ path: join(SHOTS!, `tools-${name}-1440-haze.png`), fullPage: true });
          await page.close();
        } finally { ac.abort(); await done; delete process.env.DOP_TOKEN; }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); }
  }, 180_000);
});
