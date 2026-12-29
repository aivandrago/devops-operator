/**
 * Connections → Found on this machine (Sources → Discover before) in the browser (docs/discover.md): a real serve with the host helper in-process over a FAKE home
 * folder (sample data, never a real config). The grouped findings with their warnings, ticking and proposing (the
 * proposals wait: nothing is approved here), the diff of a re-run, the memory preview with skipped secrets and the
 * import to To review. No secret value of the fixture is ever on the page.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes screenshots (1440 and 390, dusk).
 */
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { HOME, SECRET_VALUES, TREE, fakeHome } from '../../core/test/discover-fixture.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS ? join(process.env.DOP_SHOTS, 'dop-discover') : undefined;
type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-discover-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'tree.yaml'), TREE);
  const root = join(dir, 'host');
  fakeHome(root);
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  Object.assign(process.env, { DOP_CLOUD_POLLER: 'off', DOP_HOST_HELPER: 'local', DOP_HOST_ROOT: root, DOP_HOST_HOME: HOME });
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, cloudFetch: offline }); });
  for (const k of ['DOP_CLOUD_POLLER', 'DOP_HOST_HELPER', 'DOP_HOST_ROOT', 'DOP_HOST_HOME']) delete process.env[k];
  return { url: `http://127.0.0.1:${port}`, anna, root, stop: async () => { ac.abort(); await done; } };
}

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}
const noSecretOn = async (page: Page) => { const t = await page.content(); for (const s of SECRET_VALUES) expect(t.includes(s), `a secret is on the page (${s.slice(0, 8)}…)`).toBe(false); };

describe.runIf(!!PW)('Sources → Discover, in the browser', () => {
  it('findings, warnings, propose, the diff, memory preview and import', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
        const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
        page.on('pageerror', (e) => errors.push(e.message));
        await signIn(page, w);
        if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });
        // dusk (the default theme)
        expect(await page.evaluate(() => document.documentElement.dataset.theme ?? 'dark')).not.toBe('light');

        // Found on this machine is a view of Connections (owner 2026-12-28); the old address lands there
        await page.goto(`${w.url}/#connections`);
        await page.waitForSelector('[data-cn-view=found]');
        expect(await page.getAttribute('[data-cn-view=found]', 'href')).toBe('#connections/found');
        await page.goto(`${w.url}/#sources/discover`);
        await page.waitForFunction(() => location.hash === '#connections/found');
        await page.waitForSelector('[data-disc-finding="aws:profile:prod-admin"]', { state: 'attached' });
        expect(await page.locator('[data-disc-group]').count()).toBe(10);
        expect(await page.textContent('[data-disc-finding="aws:profile:prod-admin"] [data-disc-warn=admin]')).toContain('use the profile prod-read (read-only) instead');
        expect(await page.getAttribute('[data-disc-finding="gh:host:github.acme.example"] [data-disc-action=keychain-only]', 'href')).toBe('#connect');
        expect(await page.textContent('[data-disc-finding="claude:mcp:global:jira"] [data-disc-warn=secret-in-file]')).toContain('references this file and key');
        expect(await page.locator('[data-disc-finding="claude:mcp:global:jira"] [data-disc-alt]').count()).toBe(1);
        await noSecretOn(page);
        if (width === 1440) {
          // the defaults: safe ones ticked, admin-looking and keychain-only ones not
          expect(await page.isChecked('[data-disc-draft="Credential/aws-prod-read"] input')).toBe(true);
          expect(await page.isChecked('[data-disc-draft="Credential/aws-prod-admin"] input')).toBe(false);
          expect(await page.isChecked('[data-disc-draft="Credential/gh-github-acme-example-anna"] input')).toBe(false);
          expect(await page.textContent('[data-disc-propose]')).toMatch(/^Propose \d+ selected$/);
          // laconic: one line per finding, details folded; groups with nothing ticked folded
          expect(await page.isVisible('[data-disc-finding="aws:profile:prod-admin"] [data-disc-warn=admin]')).toBe(false);
          expect(await page.getAttribute('[data-disc-group=servers]', 'data-open')).toBe('false');
          expect(await page.getAttribute('[data-disc-group=cloud]', 'data-open')).toBe('true');
          expect(await page.textContent('[data-disc-finding="aws:profile:prod-admin"] [data-disc-chip=admin]')).toBe('⚠ admin');
          await page.click('[data-disc-open="aws:profile:prod-admin"]');
          expect(await page.isVisible('[data-disc-finding="aws:profile:prod-admin"] [data-disc-warn=admin]')).toBe(true);
          await page.click('[data-disc-open="aws:profile:prod-admin"]');
          // the whole sample in about one and a half screens
          expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThan(1000 * 2.2);
          // a warning chip filters: only the admin-looking ones
          await page.click('[data-disc-filter=admin]');
          await page.waitForSelector('[data-disc-filter=admin][aria-pressed=true]');
          const vis = await page.$$eval('[data-disc-finding]', (xs) => xs.filter((x) => (x as HTMLElement).offsetParent).map((x) => x.getAttribute('data-disc-codes')));
          expect(vis.length).toBeGreaterThan(0);
          for (const c of vis) expect(c).toContain('admin');
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `discover-filter-${width}.png`), fullPage: true });
          await page.click('[data-disc-filter=admin]');
          await page.waitForSelector('[data-disc-filter=admin][aria-pressed=false]');
          // the box of a finding ticks all its proposals
          expect(await page.isChecked('[data-disc-finding="aws:profile:prod-read"] .disc-box')).toBe(true);
        }
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `discover-${width}.png`), fullPage: true });

        if (width === 1440) {
          await page.click('[data-disc-open="claude:mcp:global:fromenv"]');
          await page.uncheck('[data-disc-draft="ToolServer/mcp-fromenv"] input');
          expect(await page.textContent('[data-disc-group=claude-mcp] [data-dg-sel]')).toMatch(/^\d+ selected$/);
          await page.click('[data-disc-propose]');
          await page.waitForSelector('[data-disc-draft="Credential/aws-prod-read"][data-disc-plan=waiting]', { state: 'attached' });
          expect(await page.textContent('[data-disc-draft="Credential/aws-prod-read"] [data-plan]')).toMatch(/^proposal #\d+ waits$/);
          expect(await page.isDisabled('[data-disc-draft="Credential/aws-prod-read"] input')).toBe(true);
          expect(await page.getAttribute('[data-disc-draft="ToolServer/mcp-fromenv"]', 'data-disc-plan')).toBe('new');
          // the machine changes; Scan again shows the diff
          appendFileSync(join(w.root, HOME, '.config/gh/hosts.yml'), 'git.example.org:\n  user: anna2\n');
          writeFileSync(join(w.root, HOME, '.ssh/config'), 'Host bastion\n  HostName bastion.acme.example\n  User anna\n');
          await page.click('[data-disc-rescan]');
          await page.waitForSelector('[data-disc-gone="ssh:host:db-1"]', { state: 'attached' });
          expect(await page.textContent('[data-disc-n=new]')).toBe('1 new');
          expect(await page.getAttribute('[data-disc-finding="gh:host:git.example.org"]', 'data-disc-change')).toBe('new');
          expect(await page.getAttribute('[data-disc-finding="ssh:host:bastion"]', 'data-disc-change')).toBe('changed');
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `discover-diff-${width}.png`), fullPage: true });
        }

        // memory: preview, the skipped ones by reason, the node of each
        await page.click('[data-mem-preview]');
        await page.waitForSelector('[data-mem-cand]');
        expect(await page.textContent('[data-mem-skipped]')).toContain('skipped, looks like a secret (a private e-mail address)');
        await noSecretOn(page);
        if (width === 1440) {
          const shop = page.locator('[data-mem-cand]', { hasText: 'Shop deploys' });
          expect(await shop.locator('.dd').evaluate((e) => (e as HTMLElement & { value: string }).value)).toBe('service:shop');
          expect(await page.locator('[data-mem-as=preference] .dd').first().evaluate((e) => (e as HTMLElement & { value: string }).value)).toBe('');
          if (SHOTS) { await page.locator('[data-blk=discover-memory]').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, `discover-memory-${width}.png`), fullPage: true }); }
          await page.click('[data-mem-import]');
          await page.waitForSelector('[data-mem-imported]');
          expect(await page.locator('[data-mem-cand] [data-mem-imported]').count()).toBe(await page.locator('[data-mem-cand]').count());
          // they wait under Knowledge → To review
          await page.goto(`${w.url}/#knowledge/review`);
          await page.waitForSelector('text=laptop memory', { timeout: 15_000 }).catch(() => undefined);
          expect(await page.content()).toContain('Shop deploys');
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `knowledge-review-from-memory-${width}.png`), fullPage: true });
        } else if (SHOTS) await page.screenshot({ path: join(SHOTS, `discover-memory-${width}.png`), fullPage: true });
        await page.close();
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 240_000);
});
