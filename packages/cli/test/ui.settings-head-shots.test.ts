/**
 * Screenshots of the Settings pages' head (one add action, right of the page title): every Settings item at Haze 1440,
 * Operators and Workers also at Haze 390 and Dusk 1440, and a list of the buttons above each page's content
 * (heads.json). Sample data only. Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PAGES = ['access/people', 'access/rules', 'access/devices', 'access/tokens', 'infrastructure/operators', 'infrastructure/servers',
  'infrastructure/workers', 'infrastructure/repositories', 'infrastructure/health', 'infrastructure/hyperhands',
  'finance/spend', 'ai/agents', 'ai/models', 'ai/knowledge', 'ai/findings-tickets', 'workspace/profiles', 'workspace/deleted'];

describe.runIf(!!PW && !!SHOTS)('settings head screenshots', () => {
  it('every Settings page at Haze 1440; Operators and Workers at Haze 390 and Dusk 1440', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-head-shots-'));
    const token = 'a'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    const errors: string[] = [];
    const heads: Record<string, unknown> = {};
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#settings`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-set-over]');
      const open = async (p: string) => {
        await page.goto(`http://127.0.0.1:${port}/#settings/${p}`);
        await page.reload();
        await page.waitForSelector(`[data-set-page="${p}"] .sg-main`);
        await page.waitForTimeout(1200);
      };
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      for (const p of PAGES) {
        await open(p);
        // the buttons of the head row, the title row and the first blocks of the page (above its content)
        heads[p] = await page.evaluate(() => {
          const t = (e: Element) => (e.textContent || '').trim().replace(/\s+/g, ' ');
          const btn = (root: Element | null) => (root ? [...root.querySelectorAll('a.btn, button.btn, summary.btn')].filter((e) => (e as HTMLElement).offsetParent).map(t) : []);
          const main = document.querySelector('.sg-main');
          const kids = main ? [...main.children].slice(1, 4) : [];
          return { top: btn(document.querySelector('.phd')), title: btn(document.querySelector('.sg-head')), under: kids.map((k) => ({ tag: k.tagName.toLowerCase(), cls: k.className, buttons: btn(k).slice(0, 6) })) };
        });
        await page.screenshot({ path: join(SHOTS!, `${pre}${p.replace('/', '-')}-1440-haze.png`) });
      }
      writeFileSync(join(SHOTS!, `${pre}heads.json`), JSON.stringify(heads, null, 1));
      for (const [theme, w, hgt] of [['haze', 390, 844], ['dark', 1440, 900]] as const) {
        await page.setViewportSize({ width: w, height: hgt });
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        for (const p of ['infrastructure/operators', 'infrastructure/workers']) {
          await open(p);
          await page.screenshot({ path: join(SHOTS!, `${pre}${p.replace('/', '-')}-${w}-${theme === 'dark' ? 'dusk' : theme}.png`) });
        }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; delete process.env.DOP_TOKEN; }
  }, 300_000);
});
