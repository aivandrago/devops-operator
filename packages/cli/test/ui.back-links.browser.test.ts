/**
 * Back links (owner 2026-12-22): no page has a "← Back to …" line at the top. The top menu, the tabs, the Settings side
 * menu and the browser's Back are the way back; a deep page (a job, a resource, a connection, the editor) shows where it
 * sits as a breadcrumb ("Inbox › Jobs › PLAT-7"). Every route of the menu, every tab and the deep pages, each reached by
 * a click from another screen (the case that used to add the line).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440, dusk).
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-back-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common, '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none', '--queue'], { out: () => undefined, err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

/** Follows a link from the page on screen, as a person's click: "where they came from" is this page. */
const follow = (page: Page, hash: string) => page.evaluate((x) => {
  const a = document.createElement('a');
  a.href = x; a.textContent = 'go';
  document.querySelector('main')!.append(a);
  a.click();
}, hash);

/** What reads as a way back on the page: "← …" links and buttons (not the in-panel ones: a chat's "← All", the map's groups), "Back to". */
const backs = (page: Page) => page.$$eval('main a, main button', (xs) => xs.filter((x) => (x as HTMLElement).offsetParent !== null && !x.matches('[data-chatback], [data-map-groups], [data-cv-back]')
  && (/^\s*←/.test(x.textContent || '') || /Back to/.test(x.textContent || ''))).map((x) => x.textContent!.trim()));

describe.runIf(!!PW)('back links', () => {
  it('no "← Back to …" on any route of the menu, its tabs, Settings or a deep page; deep pages show a breadcrumb', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-settings-side]');
      // the nav map: the top menu, the tabs of each of its pages, every Settings item and group
      const top = await page.$$eval('.top nav a', (xs) => xs.map((x) => x.getAttribute('href')!));
      const settings = await page.$$eval('[data-settings-side] a[data-set-item], [data-settings-side] a.sg-gl', (xs) => xs.map((x) => x.getAttribute('href')!));
      const tabs: string[] = [];
      for (const t of top) {
        await page.goto(`${w.url}/${t}`);
        await page.waitForTimeout(800);
        tabs.push(...await page.$$eval('main [role=tablist] a[href^="#"], main .tabs a[href^="#"], main [data-itab][href^="#"]', (xs) => xs.map((x) => x.getAttribute('href')!)));
      }
      const deep = ['#inbox/jobs/PLAT-7', '#task/PLAT-7', '#config/Credential/gh-app', '#config/Agent/ci-fixer/shared/edit', '#config/new', '#config/new/pack', '#connection/new', '#knowledge/tree',
        '#settings/deleted', '#settings/access/sign-ins/cloud', '#settings/access/tokens/mcp', '#settings/ai/agents/ci-fixer'];
      const all = [...new Set([...top, ...tabs, ...settings, ...deep])];
      expect(all.length).toBeGreaterThan(30);
      for (const at of all) {
        // arrived from another screen by a click: the case that used to add "← Back to …"
        await page.goto(`${w.url}/${at.startsWith('#inbox') ? '#fleet' : '#inbox/jobs'}`);
        await page.waitForTimeout(400);
        await follow(page, at);
        await page.waitForTimeout(900);
        expect(await page.locator('[data-nav-back], [data-page-back], [data-back]').count(), at).toBe(0);
        expect(await backs(page), at).toEqual([]);
        if (at === '#knowledge') await shot(page, 'knowledge-from-inbox-1440-dusk');
        if (at === '#task/PLAT-7') await shot(page, 'job-page-1440-dusk');
      }
      // deep pages say where they sit, and their steps up are links
      await page.goto(`${w.url}/#task/PLAT-7`);
      await page.waitForSelector('[data-crumbs]');
      expect(await page.textContent('[data-crumbs]')).toBe('Inbox›Jobs›PLAT-7');
      await page.goto(`${w.url}/#config/Credential/gh-app`);
      await page.waitForSelector('[data-crumbs] [data-kind-home]');
      expect(await page.textContent('[data-crumbs]')).toBe('Settings›Sign-ins›gh-app');
      expect(await page.getAttribute('[data-kind-home]', 'href')).toBe('#settings/access/sign-ins');
      await shot(page, 'resource-page-1440-dusk');
      await page.goto(`${w.url}/#connection/new`);
      await page.waitForSelector('[data-conn-back]');
      expect(await page.textContent('[data-crumbs]')).toBe('Sources›Systems›Connect a service');
      // the browser's Back is the way back
      await page.goto(`${w.url}/#settings/access/tokens`);
      await page.waitForSelector('[data-settings-side]');
      await follow(page, '#config/Credential/gh-app');
      await page.waitForSelector('[data-crumbs]');
      await page.goBack();
      await page.waitForFunction(() => location.hash === '#settings/access/tokens');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 300_000);
});
