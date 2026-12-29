/**
 * The encrypted credentials file in the dashboard (docs/cli-credentials.md, An encrypted credentials file): the banner
 * on every page while it is locked, the Inbox card with the password, a wrong password said with the tries left,
 * Unlock, then Settings → Health with Lock now, and the banner back. Runs only with DOP_PLAYWRIGHT=<path to
 * playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze 1440 and 390).
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encryptCredsFile, stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { offline } from './no-real-cloud.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const VALUE = 'ghp\x5fFIXTUREbrowserCredsFile000000000000001';
const PASSWORD = 'the browser fixture password';

describe.runIf(!!PW)('the credentials file in the dashboard', () => {
  it('banner, the unlock card, a wrong password, Unlock, Lock now', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-creds-file-'));
    const res = join(dir, 'res');
    cpSync(EXAMPLES, res, { recursive: true });
    const file = join(dir, 'laptop-creds');
    writeFileSync(file, await encryptCredsFile([{ id: 'i-0123456789', sid: 'gh:github.com:anna-dev', title: 'GitHub anna-dev (gh)', type: 'github-token', credential: 'github-anna-dev', value: VALUE }], PASSWORD), { mode: 0o600 });
    const common = ['--agents', res, '--data', join(dir, 'data')];
    const out: string[] = [];
    await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
    const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
    const vars = { DOP_CLOUD_POLLER: 'off', DOP_CLI_CREDS: 'off', DOP_CREDS_FILE: file };
    Object.assign(process.env, vars);
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, cloudFetch: offline, cliFetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'anna-dev' }) }) as any }); });
    for (const k of Object.keys(vars)) delete process.env[k];
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      for (const width of [1440, 390]) {
        const ctx = await b.newContext({ viewport: { width, height: 900 } });
        expect((await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code: totp(secret, stepAt(Date.now()) - (width === 1440 ? 1 : 0)) } })).status()).toBe(200);
        const page = await ctx.newPage();
        page.setDefaultTimeout(20_000);
        page.on('pageerror', (e) => errors.push(e.message));
        await page.addInitScript(() => localStorage.setItem('dop-theme', 'haze'));
        await page.goto(`${url}/#inbox/needs`);
        const ban = page.locator('[data-credsfile-banner="laptop-creds"]');
        await ban.waitFor();
        expect(await ban.textContent()).toContain('Credentials file laptop-creds is locked');
        const row = page.locator('[data-key="creds-file:laptop-creds"]');
        await row.waitFor();
        expect(await row.locator('.nti').textContent()).toBe('Credentials file locked — enter password');
        await row.locator('[data-row-open]').click();
        const card = row.locator('[data-credsfile-card="laptop-creds"]');
        await card.waitFor();
        expect(await card.textContent()).toContain('names are encrypted too');
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `creds-file-locked-${width}-haze.png`), fullPage: width === 390 });
        if (width === 390) { await ctx.close(); continue; }
        // a wrong password: said, the field empty again
        await card.locator('[data-credsfile-password]').fill('not the password');
        await card.locator('[data-credsfile-unlock]').click();
        await page.locator('#toast', { hasText: 'tries left' }).waitFor();
        await page.waitForTimeout(2200);
        const card2 = page.locator('[data-credsfile-card="laptop-creds"]');
        if (!(await card2.isVisible())) await page.locator('[data-key="creds-file:laptop-creds"] [data-row-open]').click();
        await card2.locator('[data-credsfile-password]').fill(PASSWORD);
        await card2.locator('[data-credsfile-unlock]').click();
        await page.locator('#toast', { hasText: 'unlocked' }).waitFor();
        await page.waitForFunction(() => !document.querySelector('[data-credsfile-banner]'));
        // Settings → Health: unlocked, Lock now
        await page.goto(`${url}/#settings/infrastructure/health`);
        const line = page.locator('[data-health-credsfile="unlocked"]');
        await line.waitFor();
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `creds-file-health-${width}-haze.png`) });
        await line.locator('[data-credsfile-lock]').click();
        await page.locator('[data-health-credsfile="locked"]').waitFor();
        await page.locator('[data-credsfile-banner="laptop-creds"]').waitFor();
        expect(await page.content()).not.toContain(VALUE);
        await ctx.close();
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 120_000);
});
