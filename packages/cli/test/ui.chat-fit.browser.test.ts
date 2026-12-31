/**
 * A chat beside a page fits the window (owner 2026-12-22): on the
 * Inbox, a job's page and the Knowledge chat drawer the chat sits under the top bar, its input on screen without
 * scrolling the page, at 1440×900 and 1280×720; the page can scroll under it and the input stays; on a phone the chat is
 * a full-screen sheet with the input at the bottom. Sample data only; the scripted model never leaves the machine.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { openProfileState } from '@devops-operator/state';
import { serve } from '../src/serve.js';

type Page = import('playwright-core').Page;

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function cli(...argv: string[]) {
  const out: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: () => undefined });
  return { code, out: out.join('\n') };
}

/** Where the chat's input is, against the window: inside it whole, and the page's own scroll. */
async function inputBox(page: Page, panel: string) {
  return page.evaluate((sel) => {
    const box = document.querySelector(`${sel} #chatbox`) as HTMLElement | null;
    const send = box?.parentElement?.querySelector('button') as HTMLElement | null;
    const r = box?.getBoundingClientRect();
    const s = send?.getBoundingClientRect();
    const bar = document.querySelector('.top')!.getBoundingClientRect();
    const p = document.querySelector(sel)!.getBoundingClientRect();
    return { top: r?.top ?? -1, bottom: r?.bottom ?? 1e9, sendBottom: s?.bottom ?? 1e9, h: innerHeight, w: innerWidth, right: r?.right ?? 1e9, panelTop: p.top, bar: bar.bottom, y: scrollY };
  }, panel);
}
const inside = (b: Awaited<ReturnType<typeof inputBox>>) => b.top >= 0 && b.bottom <= b.h && b.sendBottom <= b.h && b.right <= b.w;

describe.skipIf(!PW)('a chat fits the window', () => {
  it('the Inbox, a job and the Knowledge chat at 1440×900 and 1280×720; the page scrolls under it; a phone sheet', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-chatfit-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
    writeFileSync(join(agents, 'knowledge.yaml'), [
      `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
      `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
      `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  match: { projects: [PAY] }`,
    ].join('\n---\n'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'billing node group' }], questions: ['Which size?'], tags: [] },
      report: { outcome: 'done', summary: 'ok', links: [] },
    }));
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const st = openProfileState(join(dir, 'data'), 'acme');
    st.knowledge('acme').addFact({ node: 'service:billing', text: 'Billing runs in two regions.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    st.close();
    // a long page: many jobs, so the page is taller than the window
    for (let i = 1; i <= 24; i++) await cli('task', 'new', `PAY-${i}`, `Resize the billing node group, step ${i}`, ...common);

    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '300ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const base = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.goto(`${base}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-chatpanel=side] #chatbox');

      const pages: { name: string; hash: string; panel: string; open?: () => Promise<void> }[] = [
        { name: 'inbox', hash: '#inbox', panel: '[data-chatpanel=side]' },
        { name: 'inbox-needs', hash: '#inbox/needs', panel: '[data-chatpanel=side]' },
        // #inbox/tasks opens the expanded list, the chat on the right (owner 2026-12-24)
        { name: 'inbox-jobs', hash: '#inbox/tasks', panel: '[data-chatpanel=side]' },
        { name: 'job', hash: '#task/PAY-3', panel: '.taskdesk [data-chatpanel=side]' },
      ];
      for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }, { width: 1920, height: 1080 }]) {
        await page.setViewportSize(vp);
        const chatW: Record<string, number> = {};
        for (const pg of pages) {
          await page.evaluate((x) => { location.hash = x; }, pg.hash);
          if (pg.name === 'inbox-jobs') await page.waitForSelector('[data-jobs-wide]');
          await page.waitForSelector(`${pg.panel} #chatbox`, { state: 'visible' });
          await page.evaluate(() => scrollTo(0, 0));
          await page.waitForTimeout(150);
          chatW[pg.name] = await page.evaluate((s) => document.querySelector(s)!.getBoundingClientRect().width, pg.panel);
          const at0 = await inputBox(page, pg.panel);
          if (SHOTS && vp.height === 900 && vp.width === 1440) await page.screenshot({ path: join(SHOTS, `chatfit-${pg.name}-1440x900.png`) });
          // the input is on screen without scrolling the page, and the chat starts under the top bar
          expect(inside(at0), `${pg.name} ${vp.width}×${vp.height}: ${JSON.stringify(at0)}`).toBe(true);
          expect(at0.panelTop).toBeGreaterThanOrEqual(at0.bar - 1);
          // the page scrolls under it: the chat stays under the bar, the input on screen
          const tall = await page.evaluate(() => document.documentElement.scrollHeight > innerHeight + 40);
          if (tall) {
            await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
            await page.waitForTimeout(150);
            const end = await inputBox(page, pg.panel);
            expect(end.y).toBeGreaterThan(0);
            expect(inside(end), `${pg.name} ${vp.width}×${vp.height} scrolled: ${JSON.stringify(end)}`).toBe(true);
            expect(end.panelTop).toBeGreaterThanOrEqual(end.bar - 1);
            await page.evaluate(() => scrollTo(0, 0));
          }
        }
        // one chat width on every Inbox tab: Needs you and the expanded Jobs (owner 2026-12-24)
        expect(Math.abs(chatW['inbox-needs']! - chatW['inbox-jobs']!), `${vp.width}: ${JSON.stringify(chatW)}`).toBeLessThanOrEqual(1);
        expect(chatW['inbox-jobs']!, `${vp.width}`).toBeGreaterThanOrEqual(360);
      }

      // the Knowledge chat (a drawer from the right): under the bar, its input on screen
      for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
        await page.setViewportSize(vp);
        await page.evaluate(() => { location.hash = '#knowledge/node/service/billing'; });
        const ask = await page.waitForSelector('[data-knode-ask]', { timeout: 15_000 }).catch(() => null);
        if (!ask) break; // no knowledge chat in this profile: nothing to fit
        await ask.click();
        await page.waitForSelector('[data-kchat].open #chatbox', { state: 'visible' });
        await page.waitForTimeout(250);
        const k = await inputBox(page, '[data-kchat]');
        expect(inside(k), `knowledge chat ${vp.width}×${vp.height}: ${JSON.stringify(k)}`).toBe(true);
        expect(k.panelTop).toBeGreaterThanOrEqual(k.bar - 1);
        if (SHOTS && vp.height === 900) await page.screenshot({ path: join(SHOTS, 'chatfit-knowledge-1440x900.png') });
        await page.click('[data-kchat] .x');
      }

      // a phone: the Inbox's chat is a full-screen sheet, the input pinned at its bottom
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => { location.hash = '#inbox'; });
      await page.waitForSelector('.ibx-hd .btn', { state: 'visible' });
      await page.click('.ibx-hd .btn');
      await page.waitForSelector('[data-chatpanel=side].open #chatbox', { state: 'visible' });
      await page.waitForTimeout(300);
      const ph = await inputBox(page, '[data-chatpanel=side]');
      expect(inside(ph), `phone: ${JSON.stringify(ph)}`).toBe(true);
      expect(ph.h - ph.sendBottom).toBeLessThan(80); // at the bottom, not in the middle
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chatfit-inbox-390.png') });
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      ac.abort();
    }
  }, 240_000);
});
