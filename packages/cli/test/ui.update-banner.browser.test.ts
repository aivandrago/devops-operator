/**
 * "dop X is out" (docs/upgrade.md): one quiet line above the page when a newer dop is out, with What's new and the one
 * command of a local install; Dismiss hides it until the next version (for this person, on the server); Appearance →
 * New versions turns it off, and then the dashboard does not ask at all. The server reads the release server once.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import type { Feed } from '../src/release-feed.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const NEW = '99.0.0';
const NOTES = `# Changelog\n\n## [${NEW}] - 2027-02-01\n\n- **Faster Inbox.** It draws at once.\n- **Needs a step from you: a new volume.** Add it to your compose override.\n\n## [0.0.1] - 2020-01-01\n\n- **Old.** Not shown.\n`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-update-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const secrets: Record<string, string> = {};
  for (const name of ['anna', 'bob']) {
    const out: string[] = [];
    await run(['api', 'user', 'add', name, '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
    secrets[name] = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  }
  const reads: string[] = [];
  const enc = (s: string) => new TextEncoder().encode(s);
  const feed: Feed = { base: 'https://releases.example.com', get: async (p) => { reads.push(p); return p === 'latest/VERSION' ? enc(`${NEW}\n`) : p === `v${NEW}/CHANGELOG.md` ? enc(NOTES) : null; } };
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) },
      { signal: ac.signal, onListen: r, release: { feed, env: { DOP_INSTALL: 'local' } } });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  const last: Record<string, number> = {};
  const code = (name: string) => { const now = stepAt(Date.now()); const l = Math.max(now - 1, (last[name] ?? -Infinity) + 1); last[name] = l; return totp(secrets[name]!, l); };
  return { url: `http://127.0.0.1:${port}`, code, reads, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('the "a new dop is out" line', () => {
  it('shows once with What\'s new and the command, Dismiss keeps it away, the off switch stops the asking', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code('anna') } })).status()).toBe(200);
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/#inbox`);
      const ban = page.locator(`main > [data-update-banner="${NEW}"]`);
      await ban.waitFor();
      expect(await ban.getAttribute('data-install')).toBe('local');
      expect(await ban.locator('b').textContent()).toBe(`dop ${NEW} is out`);
      expect(await ban.textContent()).toContain('1 change needs a step from you');
      expect(await ban.locator('[data-update-cmd]').textContent()).toBe('dop local update');
      // What's new: folded, then the notes, what needs a step first
      expect(await ban.locator('[data-update-notes]').isVisible()).toBe(false);
      await ban.locator('[data-update-what]').click();
      expect(await ban.locator('[data-update-what]').getAttribute('aria-expanded')).toBe('true');
      expect(await ban.locator('[data-update-notes] li').allTextContents()).toEqual([`${NEW} · 2027-02-01`, 'Needs a step from you: a new volume', 'Faster Inbox']);
      // another page keeps it, once
      await page.evaluate(() => { location.hash = '#sources'; });
      await page.waitForURL(/#sources/);
      await page.waitForTimeout(300);
      expect(await page.locator('main > [data-update-banner]').count()).toBe(1);
      // Dismiss: gone, and after a reload too (kept for anna on the server)
      await ban.locator('[data-update-dismiss]').click();
      expect(await page.locator('[data-update-banner]').count()).toBe(0);
      await page.waitForTimeout(800); // the preference reaches the server (a short debounce)
      await page.reload();
      await page.waitForSelector('main > *');
      await page.waitForTimeout(800);
      expect(await page.locator('[data-update-banner]').count()).toBe(0);
      // the server read the release server once, for every page and reload
      expect(w.reads.filter((p) => p === 'latest/VERSION')).toHaveLength(1);

      // bob: Appearance → New versions → Off; then the dashboard does not ask
      const ctx2 = await b.newContext({ viewport: { width: 1440, height: 900 } });
      expect((await ctx2.request.post(`${w.url}/api/session`, { data: { name: 'bob', code: w.code('bob') } })).status()).toBe(200);
      const p2 = await ctx2.newPage();
      p2.setDefaultTimeout(20_000);
      p2.on('pageerror', (e) => errors.push(e.message));
      const asks: string[] = [];
      p2.on('request', (r) => { if (r.url().includes('/api/release')) asks.push(r.url()); });
      await p2.goto(`${w.url}/#inbox`);
      await p2.locator('main > [data-update-banner]').waitFor();
      expect(asks).toHaveLength(1);
      await p2.evaluate(() => { location.hash = '#settings/workspace/appearance'; });
      await p2.locator('[data-ap-row=updates]').waitFor();
      expect(await p2.locator('[data-update-choice=on]').isChecked()).toBe(true);
      await p2.locator('[data-ap-row=updates] label', { hasText: 'Off' }).click();
      expect(await p2.locator('[data-update-choice=off]').isChecked()).toBe(true);
      await p2.locator('[data-appearance-close]').click();
      expect(await p2.locator('[data-update-banner]').count()).toBe(0);
      await p2.waitForTimeout(800);
      await p2.reload();
      await p2.waitForSelector('main > *');
      await p2.waitForTimeout(1000);
      expect(await p2.locator('[data-update-banner]').count()).toBe(0);
      expect(asks).toHaveLength(1); // no ask after the switch
      // on again: the line is back (bob never dismissed it)
      await p2.evaluate(() => { location.hash = '#settings/workspace/appearance'; });
      await p2.locator('[data-ap-row=updates] label', { hasText: 'Tell me' }).click();
      await p2.locator('main > [data-update-banner]').waitFor({ state: 'attached' });
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
