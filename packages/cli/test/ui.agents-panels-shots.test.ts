/**
 * Screenshots of Settings → AI → Agents (the agent cards) next to Settings → Infrastructure → Operators (the tiles they
 * follow): Haze at 1440 and 390, Dusk at 1440, and the Operators page for reference. Sample runs only (a few tickets of
 * the sample recipes are added to the answer of GET /api/tasks). Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>;
 * DOP_SHOT_PREFIX names the files (before-, after-).
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const H = 3_600_000;

/** A few finished and running tickets of the sample recipes, so the cards show a state, a last run and today's spend. */
function runs(now: number) {
  const t = (key: string, playbook: string, state: string, ago: number, spent: number) => ({ key, workspace: 'acme', title: key, state, playbook, created: now - ago - H, updated: now - ago, spent, eta: null });
  return [t('PLAT-101', 'p5-red-ci', 'Done', 2 * H, 0.42), t('PLAT-102', 'p5-red-ci', 'Failed', 30 * H, 0.18), t('PLAT-103', 'p6-terraform-change', 'Executing', 0.2 * H, 0.95),
    t('PLAT-104', 'p1-access', 'Done', 50 * H, 0.07)];
}

describe.runIf(!!PW && !!SHOTS)('agents panels screenshots', () => {
  it('the Agents cards and the Operators tiles; Haze 1440 and 390, Dusk 1440', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-agents-shots-'));
    const token = 'a'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route(/\/api\/tasks(\?view=list)?$/, async (route) => { const res = await route.fetch(); const j = await res.json(); await route.fulfill({ response: res, json: Array.isArray(j) ? [...j, ...runs(Date.now())] : j }); });
      await page.goto(`http://127.0.0.1:${port}/#settings/ai/agents`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-agent-shelf] [data-agent-card]');
      for (const [theme, w, hgt] of [['haze', 1440, 900], ['haze', 390, 844], ['dark', 1440, 900]] as const) {
        await page.setViewportSize({ width: w, height: hgt });
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        for (const [name, hash, sel] of [['agents', '#settings/ai/agents', '[data-agent-shelf] [data-agent-card]'], ['operators', '#settings/infrastructure/operators', '[data-op-tile]']] as const) {
          if (name === 'operators' && w === 390) continue;
          await page.goto(`http://127.0.0.1:${port}/${hash}`);
          await page.reload();
          await page.waitForSelector(sel);
          await page.waitForTimeout(700);
          await page.screenshot({ path: join(SHOTS!, `${pre}${name}-${w}-${theme === 'dark' ? 'dusk' : theme}.png`), fullPage: true });
        }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; delete process.env.DOP_TOKEN; }
  }, 180_000);
});
