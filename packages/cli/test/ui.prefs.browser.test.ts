/**
 * Preferences on the server (SPEC §11.5) and Settings → Profiles → Export and import (docs/profile-export.md) in a
 * real browser, against a real serve with sample data: a browser's old choices move to the server on the first visit,
 * a second browser gets them, Appearance → Chat is kept; YAML and encrypted export download, an import shows its
 * plan and diff and only proposes.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps the previews.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ageDecrypt, stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false }); };
// into view in one step in the page: a live redraw draws each card of Settings anew, and Playwright's
// scrollIntoViewIfNeeded gives up when its element is replaced while it waits for it to be stable
const into = (page: Page, sel: string) => page.waitForFunction((s) => { const e = document.querySelector(s); if (e) e.scrollIntoView({ block: 'nearest' }); return !!e; }, sel);

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-prefs-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  // a second person approves an export with secrets
  out.length = 0;
  await run(['api', 'user', 'add', 'boris', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const borisSecret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  // each code once: the step before now unless taken, else the next one (one step either side is accepted); a slow
  // machine that passes a step boundary between two codes still gets one in the window
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); const n = Math.max(now - 1, last + 1); if (n > now + 1) throw new Error('no fresh code in this step'); last = n; return totp(secret, last); };
  // the same, waiting for the next step when this one's codes are used up
  const codeWait = async () => { for (;;) { try { return code(); } catch { await new Promise((r) => setTimeout(r, 1000)); } } };
  let lastB = -Infinity;
  const borisCode = () => { const now = stepAt(Date.now()); lastB = Math.max(now - 1, lastB + 1); if (lastB > now + 1) throw new Error('no fresh code in this step'); return totp(borisSecret, lastB); };
  return { url: `http://127.0.0.1:${port}`, code, codeWait, borisCode, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('preferences and profile export in the browser', () => {
  it('moves, follows the person, exports and imports as proposals', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      // browser one: old choices in localStorage, then a sign-in with a code
      const one = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
      const p1 = await one.newPage();
      // the full suite runs many browsers at once on a small share of the CPU: generous waits
      p1.setDefaultTimeout(90_000);
      p1.on('pageerror', (e) => errors.push(e.message));
      await p1.goto(`${w.url}/`);
      // dop-range 1h: a range of before, kept as 24h (24 h, 7 days, 30 days since 2026-12-22)
      await p1.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.setItem('dop-range', '1h'); localStorage.setItem('dop-conns-open', '1'); });
      expect((await one.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await p1.goto(`${w.url}/#inbox`);
      await p1.reload();
      await p1.waitForSelector('[data-sources-strip]', { timeout: 15_000 });
      await expect.poll(async () => (await (await one.request.get(`${w.url}/api/me/prefs`)).json()), { timeout: 10_000 })
        .toMatchObject({ stored: true, global: { theme: 'dark' }, profile: { range: '24h', connsOpen: true } });

      // browser two: nothing in it; the server's choices come
      const two = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
      const p2 = await two.newPage();
      p2.setDefaultTimeout(90_000);
      p2.on('pageerror', (e) => errors.push(e.message));
      expect((await two.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await p2.goto(`${w.url}/#settings/appearance`);
      await p2.waitForSelector('[data-chat-choice=drawer]');
      expect(await p2.evaluate(() => [document.documentElement.dataset.theme, localStorage.getItem('dop-range')])).toEqual(['dark', '24h']);
      expect(await p2.getAttribute('[data-prefs-where]', 'data-prefs-where')).toBe('server');
      await shot(p2, 'prefs-appearance-1440-dark');
      await p2.click('[data-chat-choice=drawer]');
      await expect.poll(async () => (await (await two.request.get(`${w.url}/api/me/prefs`)).json()).global.chatPanel, { timeout: 10_000 }).toBe('drawer');
      expect(await p2.evaluate(() => document.documentElement.dataset.chatpos)).toBe('drawer');
      // and browser one, loaded again, has it too
      await p1.reload();
      await p1.waitForSelector('[data-sources-strip]', { timeout: 15_000 });
      expect(await p1.evaluate(() => document.documentElement.dataset.chatpos)).toBe('drawer');

      // Settings → Profiles → Export and import
      await p2.evaluate(() => { localStorage.setItem('dop-theme', 'light'); document.documentElement.dataset.theme = 'light'; });
      await p2.goto(`${w.url}/#settings/profiles`);
      await p2.waitForSelector('[data-export-yaml]');
      const [dl] = await Promise.all([p2.waitForEvent('download'), p2.click('[data-export-yaml]')]);
      expect(dl.suggestedFilename()).toBe('acme.dop.yaml');
      const yaml = readFileSync((await dl.path())!, 'utf8');
      expect(yaml).toContain('kind: ProfileExport');
      expect(yaml).not.toContain('globex');
      await p2.fill('[data-enc-pass]', 'sample passphrase words');
      await p2.fill('[data-enc-pass2]', 'sample passphrase words');
      await p2.fill('[data-enc-code]', w.code());
      await into(p2, '[data-export]');
      await shot(p2, 'export-1440-light');
      // the first click asks: the request waits for a second person, who approves it; then the export goes
      await p2.click('[data-export-encrypted]');
      await expect.poll(async () => ((await (await two.request.get(`${w.url}/api/profile/exports`)).json()).requests as { status: string }[]).map((r) => r.status), { timeout: 30_000 }).toEqual(['waiting']);
      const bc = await b.newContext();
      expect((await bc.request.post(`${w.url}/api/session`, { data: { name: 'boris', code: w.borisCode() } })).status()).toBe(200);
      expect((await bc.request.post(`${w.url}/api/profile/exports/1/approve`, { data: {}, headers: { 'X-DOP': '1' } })).status()).toBe(200);
      await bc.close();
      await p2.fill('[data-enc-code]', await w.codeWait());
      const [dl2] = await Promise.all([p2.waitForEvent('download', { timeout: 90_000 }), p2.click('[data-export-encrypted]')]);
      expect(dl2.suggestedFilename()).toBe('acme.dop.age');
      const file = readFileSync((await dl2.path())!);
      expect(file.subarray(0, 22).toString()).toBe('age-encryption.org/v1\n');
      expect(ageDecrypt(file, { passphrase: 'sample passphrase words' }).toString()).toContain('WITH SECRETS');

      // import a changed copy: the plan with its diff, then proposals only
      const changed = yaml.replace(/title: ACME \(main job\)/g, 'title: ACME sample import');
      await p2.setInputFiles('[data-import-file]', { name: 'acme.dop.yaml', mimeType: 'application/yaml', buffer: Buffer.from(changed) });
      await p2.click('[data-import-planbtn]');
      await p2.waitForSelector('[data-plan-item="Workspace/acme"][data-status=changed]');
      await p2.click('[data-plan-item="Workspace/acme"] summary');
      expect(await p2.textContent('[data-plan-item="Workspace/acme"] pre.diff')).toContain('+ ');
      expect(await p2.locator('[data-plan-edited]').count()).toBe(1);
      await into(p2, '[data-plan]');
      await shot(p2, 'import-plan-1440-light');
      await p2.click('[data-import-propose]');
      await expect.poll(async () => ((await (await two.request.get(`${w.url}/api/inbox`)).json()).config as unknown[]).length, { timeout: 10_000 }).toBe(1);
      expect((await (await two.request.get(`${w.url}/api/me`)).json()).name).toBe('anna');

      // the encrypted file: its passphrase box shows, and the plan says the same everywhere
      await p2.setInputFiles('[data-import-file]', { name: 'acme.dop.age', mimeType: 'application/octet-stream', buffer: file });
      await p2.waitForSelector('[data-import-pass]:not([hidden])');
      await p2.fill('[data-import-pass]', 'sample passphrase words');
      await p2.click('[data-import-planbtn]');
      await p2.waitForSelector('[data-plan]');
      expect(await p2.textContent('[data-plan]')).toContain('encrypted file');
      // a phone
      await p2.setViewportSize({ width: 390, height: 844 });
      await into(p2, '[data-plan]');
      await shot(p2, 'import-plan-390-light');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 400_000);
});
