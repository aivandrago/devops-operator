/**
 * Screenshots of Settings, a resource form, the new-resource flow and the Inbox, for reviews of the design.
 * Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files (e.g. before-, after-).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.runIf(!!PW && !!SHOTS)('design screenshots', () => {
  it('settings, a form, a new resource, the inbox', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-shots-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const out: string[] = [];
    await run(['api', 'token', 'add', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
    const token = out[0]!.split('\n')[0]!;
    await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], { out: () => undefined, err: () => undefined });
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      const shot = (name: string) => page.screenshot({ path: join(SHOTS!, `${pre}${name}.png`), fullPage: true });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // #inbox opens Jobs (owner 2026-12-22): what waits for approval is on the Needs you tab
      await page.waitForSelector('[data-itab=needs]');
      await page.goto(`http://127.0.0.1:${port}/#inbox/needs`);
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]');
      await page.waitForTimeout(300);
      await shot('inbox');
      await page.goto(`http://127.0.0.1:${port}/#settings/ai/agents`);
      await page.waitForSelector('[data-agent-card]', { state: 'attached' });
      await page.waitForTimeout(300);
      await shot('settings');
      if (await page.locator('[data-settings-tab=services]').count()) {
        await page.goto(`http://127.0.0.1:${port}/#settings/services`);
        await page.waitForSelector('[data-service]', { state: 'attached' });
        await shot('services');
        await page.goto(`http://127.0.0.1:${port}/#settings/components`);
        await page.waitForSelector('[data-agent-shelf]', { state: 'attached' });
        await shot('components');
      }
      await page.goto(`http://127.0.0.1:${port}/#config/Intake/platform-jira/shared`);
      await page.waitForSelector('#edcheck [data-check]');
      await shot('resource-form');
      await page.goto(`http://127.0.0.1:${port}/#config/new`);
      await page.waitForTimeout(500);
      await shot('new-resource');
      if (await page.locator('[data-purpose="tickets"]').count()) {
        await page.click('[data-purpose="tickets"]');
        await page.click('[data-template="intake-gitea"]');
        await page.waitForSelector('#tplplan [data-plan]');
        await shot('new-resource-form');
      }
      // the coloured page blocks, light and dark, and on a phone
      for (const theme of ['light', 'dark']) {
        for (const [name, hash, sel, width] of [['patterns', '#inbox/findings', '[data-blk=proposals]', 1280], ['inbox', '#inbox', '[data-itab=needs]', 1280], ['servers', '#settings/infrastructure/servers', '[data-infra-table=places]', 1280],
          ['settings', '#settings/access/rules', '[data-q=rules]', 1280], ['sources', '#sources', '[data-blk=services]', 1280], ['patterns-390', '#inbox/findings', '[data-blk=proposals]', 390], ['settings-390', '#settings/access/rules', '[data-q=rules]', 390],
          ['inbox-390', '#inbox', '[data-sources-strip]', 390], ['sources-390', '#sources', '[data-blk=services]', 390]] as const) {
          if (width === 390 && theme === 'dark') continue;
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`http://127.0.0.1:${port}/${hash}`);
          await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
          await page.reload();
          // a screenshot of the page as it is: the block is there (on a phone some are folded away)
          await page.waitForSelector(sel, { state: 'attached' }).catch((e: Error) => { throw new Error(`${name} ${theme}: ${sel}: ${e.message}`); });
          await page.waitForTimeout(400);
          await shot(`blocks-${name}-${theme}`);
        }
      }
    } finally { await b.close(); ac.abort(); }
  }, 180_000);
});
