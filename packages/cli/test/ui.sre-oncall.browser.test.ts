/**
 * The SRE on call agent and agent schedules (owner 2026-12-28), in a real browser against a real serve with its own
 * profile (agent-tools-world.ts plus an agent with a schedule): the New agent gallery finds "SRE on call" by "sre",
 * "on call" and «дежурный», its form has the Schedule section; the Agent form of any agent has it too; the agent's
 * Schedule tab paints the week, saves at once, sends a test page that is acknowledged, proposes a night action (a
 * Policy change, never at once); the tile has its duty badge and Health its line.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze 1440 and 390).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { TOOLS_PROFILE } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PRE = process.env.DOP_SHOT_PREFIX ?? '';
type Page = import('playwright-core').Page;

// around the clock: on duty whenever the test runs
const SRE = `---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: night-watch, workspace: acme, annotations: { dop.hypersurgery.dev/title: SRE on call } }
spec:
  role: task
  model: sonnet-exec
  instructions: |
    Watch production at night.
    Read first.
  schedule:
    timezone: Europe/Amsterdam
    watch: [{ days: [mon, tue, wed, thu, fri, sat, sun], from: "00:00", to: "24:00" }]
    holidays: { calendars: [NL], allDay: true }
    escalate: [{ person: anna, channels: [bell] }]
`;

async function sreWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-sre-'));
  const res = join(dir, 'res');
  mkdirSync(res);
  writeFileSync(join(res, 'all.yaml'), TOOLS_PROFILE + SRE);
  const common = ['--agents', res, '--data', join(dir, 'data'), '--ws', 'acme'];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  // a second person: the escalation editor suggests both (GET /api/oncall people)
  await run(['api', 'user', 'add', 'bob', '--roles', 'dev', ...common], { out: () => undefined, err: () => undefined });
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  process.env.DOP_TWO_PERSON = 'false';
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  delete process.env.DOP_TWO_PERSON;
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('SRE on call: the template and agent schedules', () => {
  it('gallery search and form, the Agent form section, the Schedule tab (grid, save, test page, acknowledge, night action), badge, Health', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await sreWorld();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const get = async (path: string) => (await ctx.request.get(`${w.url}${path}`)).json();
      const shot = async (p: Page, name: string, sel?: string) => {
        if (!SHOTS) return;
        await p.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
        await p.waitForTimeout(300);
        if (sel) await p.locator(sel).first().screenshot({ path: join(SHOTS, `${PRE}${name}.png`) });
        else await p.screenshot({ path: join(SHOTS, `${PRE}${name}.png`), fullPage: true });
      };
      if (SHOTS) { await page.goto(`${w.url}/#settings/ai/agents`); await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); await page.reload(); }

      // the New agent gallery has the card; the template search finds it by its words, English and Russian
      await page.goto(`${w.url}/#config/new/Agent`);
      await page.waitForSelector('[data-gallery=Agent] [data-template=agent-sre-oncall]');
      expect(await page.textContent('[data-gallery=Agent] [data-template=agent-sre-oncall]')).toContain('SRE on call');
      await page.goto(`${w.url}/#config/new`);
      await page.waitForSelector('[data-template-search]');
      for (const q of ['sre', 'on call', 'дежурный']) {
        await page.fill('[data-template-search]', q);
        await page.waitForSelector('[data-search-results] [data-template=agent-sre-oncall]');
      }
      expect(await page.textContent('[data-search-results] [data-template=agent-sre-oncall]')).toContain('SRE on call');
      await page.fill('[data-template-search]', '');
      // its card opens the Agent form prefilled, the Schedule section right in it
      await page.goto(`${w.url}/#config/new/t/agent-sre-oncall`);
      await page.waitForSelector('[data-schedule-editor] [data-sc-grid]');
      expect(await page.inputValue('input[data-input=name]')).toBe('sre-oncall');
      expect(await page.textContent('[data-sc-summary]')).toBe('Mon–Fri 19:00–09:00 · Mon 00:00–09:00 · Sat–Sun all day');
      await page.fill('input[data-input=model]', 'sonnet-exec');
      // NL holidays and a time zone: the YAML follows
      await page.click('[data-sc-cal=NL]');
      await page.fill('[data-sc-tz]', 'Europe/Amsterdam');
      await page.click('[data-advanced] summary');
      await expect.poll(async () => page.inputValue('#tplyaml')).toContain('timezone: Europe/Amsterdam');
      expect(await page.inputValue('#tplyaml')).toMatch(/calendars:\s*\n\s*- NL/);
      await page.click('[data-advanced] summary');
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await shot(page, `template-form-${width}-haze`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });

      // the Agent form of any agent: a Schedule section, off for an agent without one
      await page.goto(`${w.url}/#config/Agent/fixer/acme/edit`);
      await page.waitForSelector('[data-sc-form]');
      expect(await page.isChecked('[data-sc-form-on]')).toBe(false);
      await page.check('[data-sc-form-on]');
      await page.waitForSelector('[data-sc-form-body] [data-sc-grid]');

      // the tile: its duty badge
      await page.goto(`${w.url}/#settings/ai/agents`);
      await page.waitForSelector('[data-agent-card="night-watch"] [data-agent-duty=on]');
      expect(await page.locator('[data-agent-card="fixer"] [data-agent-duty]').count()).toBe(0);
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await shot(page, `agents-shelf-${width}-haze`, '[data-agent-card="night-watch"]');
      }
      await page.setViewportSize({ width: 1440, height: 900 });

      // the Schedule tab: on duty, its windows; paint Monday 08:00 off and save (at once: a schedule widens nothing)
      await page.goto(`${w.url}/#settings/ai/agents/night-watch`);
      await page.waitForSelector('[data-agent-page="night-watch"] ~ [data-blk=access]');
      expect(await page.getAttribute('[data-agent-tabs]', 'data-agent-tabs')).toBe('overview');
      await page.click('[data-agent-tab=schedule]');
      await page.waitForURL(/#settings\/ai\/agents\/night-watch\/schedule$/);
      await page.waitForSelector('[data-agent-schedule="night-watch"] [data-sc-grid]').catch(async (e) => { console.error('schedule tab:', await page.evaluate(() => { const g = document.querySelector('[data-sc-grid]'); const r = g?.getBoundingClientRect(); return JSON.stringify({ grid: !!g, rect: r && [r.width, r.height], root: document.querySelectorAll('[data-agent-schedule]').length, html: document.querySelector('[data-agent-schedule]')?.outerHTML.slice(0, 2500) }); })); throw e; });
      expect(await page.getAttribute('[data-sc-now]', 'data-sc-now')).toBe('on');
      expect(await page.textContent('[data-sc-summary]')).toBe('Mon–Sun all day');
      expect(await page.isDisabled('[data-sc-save]')).toBe(true);
      // who it pages: the people of the profile are suggested (the datalist fills from GET /api/oncall)
      await page.waitForFunction(() => document.querySelectorAll('#sc-people option').length >= 2);
      expect(await page.$$eval('#sc-people option', (xs) => xs.map((x) => (x as HTMLOptionElement).value))).toEqual(['anna', 'bob']);
      await page.click('[data-sc-cell="mon-8"]');
      expect(await page.getAttribute('[data-sc-cell="mon-8"]', 'aria-pressed')).toBe('false');
      expect(await page.textContent('[data-sc-summary]')).toContain('Mon 00:00–08:00');
      expect(await page.locator('[data-agent-schedule][data-unsaved]').count()).toBe(1);
      await page.click('[data-sc-save]');
      await expect.poll(async () => ((await get('/api/agents/night-watch/schedule')) as { schedule: { watch: { days: string[]; from: string; to: string }[] } }).schedule.watch).toEqual(expect.arrayContaining([{ days: ['mon'], from: '00:00', to: '08:00' }, { days: ['mon'], from: '09:00', to: '24:00' }]));
      // a drag paints several hours at once
      // the saved schedule, drawn afresh
      await page.reload();
      await page.waitForSelector('[data-agent-schedule]:not([data-unsaved]) [data-sc-cell="mon-8"][aria-pressed=false]');
      await page.locator('[data-sc-grid]').scrollIntoViewIfNeeded();
      const c1 = (await page.locator('[data-sc-cell="tue-1"]').boundingBox())!;
      const c4 = (await page.locator('[data-sc-cell="tue-4"]').boundingBox())!;
      await page.mouse.move(c1.x + 3, c1.y + 3);
      await page.mouse.down();
      await page.mouse.move(c4.x + 3, c4.y + 3, { steps: 6 });
      await page.mouse.up();
      expect(await page.$$eval('[data-sc-cell^="tue-"]', (xs) => xs.filter((x) => x.getAttribute('aria-pressed') === 'false').map((x) => x.getAttribute('data-sc-cell')))).toEqual(['tue-1', 'tue-2', 'tue-3', 'tue-4']);
      // presets put the nights back; saving again
      await page.click('[data-sc-preset=nights]');
      expect(await page.textContent('[data-sc-summary]')).toBe('Mon–Fri 19:00–09:00 · Mon 00:00–09:00 · Sat–Sun all day');
      await page.click('[data-sc-preset=always]');
      await page.click('[data-sc-save]');
      await expect.poll(async () => ((await get('/api/agents/night-watch/schedule')) as { schedule: { watch: unknown[] } }).schedule.watch).toEqual([{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '00:00', to: '24:00' }]);

      // test page now, then acknowledge it on the tab
      await page.waitForSelector('[data-sc-test]:not([disabled])');
      await page.click('[data-sc-test]');
      await page.waitForSelector('[data-sc-pages] [data-sc-page][data-status=open] [data-sc-ack]');
      expect(await page.textContent('[data-sc-pages]')).toContain('Test page from SRE on call, asked by anna');
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await shot(page, `schedule-tab-${width}-haze`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.click('[data-sc-ack]');
      await page.waitForSelector('[data-sc-page][data-status=acked]');

      // a night action: proposed as a Policy change, never in force by itself
      expect(await page.textContent('[data-sc-night-none]')).toContain('every fix waits for a person');
      await page.click('[data-sc-na-form] summary');
      await page.fill('[data-sc-na=id]', 'restart-web');
      await page.fill('[data-sc-na=playbook]', 'ops-pod-crashloop');
      await page.fill('[data-sc-na=step]', 'restart');
      await page.fill('[data-sc-na=namespace]', 'shop');
      await page.fill('[data-sc-na=name]', 'web');
      await page.fill('[data-sc-na=why]', 'web crash-loops after a node drain');
      await page.click('[data-sc-na-propose]');
      await expect.poll(async () => ((await get('/api/config/proposals')) as { kind: string }[]).map((p) => p.kind)).toContain('Policy');
      expect(((await get('/api/agents/night-watch/schedule')) as { nightActions: unknown[] }).nightActions).toEqual([]);

      // Health: the watch line
      await page.goto(`${w.url}/#settings/infrastructure/health`);
      await page.waitForSelector('[data-health-oncall="night-watch"][data-on=on]');
      expect(await page.textContent('[data-health-oncall="night-watch"]')).toContain('SRE watch: on duty');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 240_000);
});
