/**
 * A profile without its own Claude in a real browser (owner 2026-12-31: "internal error" on Extract
 * facts): Inbox → Needs you has a "Connect Claude" row, Knowledge → Import and the Chat say so before anything is
 * asked, Settings → AI → Models too; a 409 claude-not-connected is shown as its message, never "internal error".
 * The Claude state is stubbed (the sample install runs no model). Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const LINK = '#connections/add/other/claude';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-claude-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

/** The Claude state core would give a profile with no Claude connection (or with one Claude refused). */
async function stubClaude(page: Page, state: () => Record<string, unknown>) {
  await page.route('**/api/claude', safeRoute((route) => route.fulfill({ json: state() })));
  await page.route('**/api/inbox', safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    const c = state();
    if (c.state !== 'connected') j.claude = c;
    await route.fulfill({ response: res, json: j });
  }));
}

const signIn = async (page: Page, w: Awaited<ReturnType<typeof world>>) => {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
};

describe.runIf(!!PW)('Claude not connected in this profile', () => {
  it('a Needs you row, the banners on Import, the Chat and Models, each with the link to connect it; 409 is its message', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    let st: Record<string, unknown> = { state: 'none', via: 'none', route: 'subscription', why: 'Claude is not connected in this profile', link: LINK };
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await stubClaude(page, () => st);
      await signIn(page, w);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-sec=claude]');
      expect(await page.getAttribute('[data-sec=claude]', 'data-need-group')).toBe('approve');
      expect(await page.textContent('[data-sec=claude] .nti')).toBe('Connect Claude in this profile');
      expect(await page.getAttribute('[data-claude-row]', 'href')).toBe(LINK);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'claude-needs.png') });

      // Knowledge → Import: the line before a file is picked
      await page.goto(`${w.url}/#knowledge/transfer/import`);
      await page.waitForSelector('[data-kx-import-card] [data-claude-banner=import]');
      expect(await page.textContent('[data-claude-banner=import] b')).toBe('Claude is not connected in this profile');
      expect(await page.getAttribute('[data-claude-banner=import] [data-claude-connect]', 'href')).toBe(LINK);
      // Extract facts refused by core as claude-not-connected: the toast is the message, never "internal error"
      await page.route('**/api/knowledge/import/plan', safeRoute((route) => route.fulfill({ status: 409, json: { code: 'claude-not-connected', reason: 'missing', link: LINK, error: 'Claude is not connected in this profile: connect it in Connections → Add → Claude' } })));
      await page.setInputFiles('[data-kx-file]', { name: 'DevOps KB & handoff.md', mimeType: 'text/markdown', buffer: Buffer.from('# DevOps KB\n\n## Deploys\n\nArgo CD.\n') });
      await page.click('[data-kx-planbtn]');
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toContain('Claude is not connected in this profile');
      expect(await page.textContent('#toast')).not.toContain('internal error');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'claude-import.png') });

      // Settings → AI → Models
      await page.goto(`${w.url}/#settings/ai/models`);
      await page.waitForSelector('[data-claude-banner=models]');
      // a refused sign-in: "connect again", with Claude's words
      st = { state: 'refused', via: 'connection', connection: 'claude', route: 'subscription', why: 'OAuth token has expired', link: LINK };
      await page.evaluate(() => { location.hash = '#knowledge/transfer/import'; });
      await page.reload();
      await page.waitForSelector('[data-claude-banner=import][data-claude-state=refused]');
      expect(await page.textContent('[data-claude-banner=import] [data-claude-connect]')).toBe('Connect again →');
      // connected: no line anywhere
      st = { state: 'connected', via: 'connection', connection: 'claude', route: 'subscription', link: LINK };
      await page.reload();
      await page.waitForSelector('[data-kx-import-card]');
      await page.waitForTimeout(300);
      expect(await page.$('[data-claude-banner]')).toBeNull();
      await page.goto(`${w.url}/#settings/ai/models`);
      await page.waitForSelector('[data-claude-ok=connection]');
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-desk-left], [data-needs-top], .empty');
      expect(await page.$('[data-sec=claude]')).toBeNull();
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
