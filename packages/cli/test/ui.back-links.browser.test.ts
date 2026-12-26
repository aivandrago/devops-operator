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

/** What reads as a way back on the page: "← …" links and buttons (the panels' own too: a chat, the map, the Canvas card), "Back to". */
const backs = (page: Page) => page.$$eval('main a, main button', (xs) => xs.filter((x) => (x as HTMLElement).offsetParent !== null
  && (/^\s*←/.test(x.textContent || '') || /Back to/.test(x.textContent || ''))).map((x) => x.textContent!.trim()));
/** Any "←" a person sees in what `sel` matches (visible elements only). */
const arrows = (page: Page, sel: string) => page.$$eval(sel, (xs) => xs.filter((x) => (x as HTMLElement).offsetParent !== null || getComputedStyle(x).position === 'fixed')
  .flatMap((x) => [...x.querySelectorAll('a, button, span, b, p, h2, h3')].filter((y) => (y as HTMLElement).offsetParent !== null && /←/.test(y.textContent || '')).map((y) => y.textContent!.trim())));
/** The text of the breadcrumb a person sees in `sel`. */
const crumbOf = (page: Page, sel: string) => page.$$eval(`${sel} [data-panel-crumb]`, (xs) => xs.filter((x) => (x as HTMLElement).offsetParent !== null).map((x) => x.textContent));
/** SAMPLE: 70 places on the map (past 60 its groups fold into a list in the side panel). */
const now = Date.now();
const MAP_OP = { kind: 'Source', name: 'tuning', type: 'skt', enabled: true, waiting: [], read: { ok: true, at: now, objects: 70, findings: 0,
  points: Array.from({ length: 70 }, (_, i) => { const c = i < 35 ? 'eu-1' : 'us-1'; const n = `${c}-node-${String(i + 1).padStart(2, '0')}`; return { id: `node:${n}`, name: n, cluster: c, clusterLabel: `Cluster ${c}`, kind: 'node', operator: 'skt', state: 'ok', facts: [['Kernel', '6.8']] }; }) } };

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
        '#settings/deleted', '#settings/access/credentials/cloud', '#settings/access/tokens/mcp', '#settings/ai/agents/ci-fixer'];
      const all = [...new Set([...top, ...tabs, ...settings, ...deep])];
      expect(all.length).toBeGreaterThan(30);
      for (const at of all) {
        // arrived from another screen by a click: the case that used to add "← Back to …"
        await page.goto(`${w.url}/${at.startsWith('#inbox') ? '#settings/infrastructure/servers' : '#inbox/jobs'}`);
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
      expect(await page.textContent('[data-crumbs]')).toBe('Settings›Credentials›gh-app');
      expect(await page.getAttribute('[data-kind-home]', 'href')).toBe('#settings/access/credentials');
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

  it('the panels say where they sit: a conversation, a place on the map, a Canvas card; their step up (and Esc) goes back; no "←" at 1440 or 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      for (const width of [1440, 390]) {
        const ctx = await b.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
        const page = await ctx.newPage();
        page.setDefaultTimeout(20_000);
        page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
        await page.route('**/api/fleet', async (r) => { const res = await r.fetch(); const j = await res.json(); j.operators.push(MAP_OP); return r.fulfill({ response: res, json: j }); });
        expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
        // ---- the chat beside the Inbox: a conversation is "Chats › <its title>"; Chats shows the list again
        await page.goto(`${w.url}/#inbox`);
        await page.waitForSelector('[data-chatpanel] [data-chatnew]', { state: 'attached' });
        if (await page.isVisible('[data-chat-sheet]')) await page.click('[data-chat-sheet]');
        else if (await page.isVisible('[data-chattoggle]')) await page.click('[data-chattoggle]');
        await page.waitForSelector('[data-chatpanel] [data-chatnew]', { state: 'visible' });
        expect(await page.textContent('[data-chattitle]'), `${width}`).toBe('Conversations');
        expect(await page.isVisible('[data-chatcrumb]')).toBe(false);
        await page.click('[data-chatpanel] [data-chatnew]');
        await page.waitForSelector('[data-chatcrumb]', { state: 'visible' });
        expect([await page.textContent('[data-chatcrumb]'), await page.textContent('[data-chattitle]')]).toEqual(['Chats›', 'New question']);
        expect(await arrows(page, '[data-chatpanel]'), `${width} chat`).toEqual([]);
        if (width === 1440) await shot(page, 'after-1440-dusk');
        await page.click('[data-chatback]');
        await page.waitForSelector('[data-chatcrumb]', { state: 'hidden' });
        expect(await page.textContent('[data-chattitle]')).toBe('Conversations');
        // (the Fleet map of 70 places is gone with Fleet, owner 2026-12-26: the map is Knowledge's alone)
        // ---- the Canvas: a card in the rail's (on a phone the sheet's) place is "Needs you › <what it is>"; the step up or Esc goes back
        await page.goto(`${w.url}/#settings/appearance`);
        await page.click('[data-canvas-choice=on]');
        await page.goto(`${w.url}/#canvas`);
        await page.waitForSelector('[data-canvas] .cv-core', { state: 'attached' });
        await page.$eval('[data-canvas] .cv-core', (x) => (x as HTMLElement).click());
        await expect.poll(() => crumbOf(page, '[data-canvas]')).toEqual(['Needs you›dop core']);
        expect(await arrows(page, '[data-canvas] .cv-rail, [data-canvas] .cv-sheet'), `${width} canvas`).toEqual([]);
        await page.$$eval('[data-canvas] [data-cv-back]', (xs) => { const x = xs.find((y) => (y as HTMLElement).offsetParent !== null) as HTMLElement; x.click(); });
        await expect.poll(() => page.locator('[data-cv-inspector]').count()).toBe(0);
        expect(await crumbOf(page, '[data-canvas]')).toEqual([]);
        await page.$eval('[data-canvas] .cv-core', (x) => (x as HTMLElement).click());
        await expect.poll(() => crumbOf(page, '[data-canvas]')).toEqual(['Needs you›dop core']);
        // Esc on the map (the stage; the live page may move the focus while it redraws, so the key is sent to the stage itself)
        await page.$eval('[data-canvas] .cv-stage', (x) => x.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        await expect.poll(() => crumbOf(page, '[data-canvas]')).toEqual([]);
        await page.goto(`${w.url}/#settings/appearance`);
        await page.click('[data-canvas-choice=default]');
        await ctx.close();
      }
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 300_000);
});
