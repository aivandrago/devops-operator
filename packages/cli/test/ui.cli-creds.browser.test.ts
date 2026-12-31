/**
 * Credentials from local CLIs in a real browser (docs/cli-credentials.md): the consent card in Inbox → Needs you
 * (Connect selected, Not now, Never for this one), Sources → Found on this machine, the Credentials page's source
 * pills, the credential's form (where the value comes from, what it reaches, write per repository), and the note
 * when dop runs as another user. FAKE gh, glab and git over a FAKE home (core/test/cli-creds-fixture.ts). A person
 * signs in with a one-time code (only a person connects). No token or password of the fixture is ever on a page.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes screenshots (1440 and 390, haze).
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { stepAt, totp, type ReachFetch } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { HOME, SECRET_VALUES, TREE } from '../../core/test/discover-fixture.js';
import { CLI_SECRET_VALUES, fakeCliHome } from '../../core/test/cli-creds-fixture.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS ? join(process.env.DOP_SHOTS, 'dop-cli-creds') : undefined;
type Page = import('playwright-core').Page;
type Ctx = import('playwright-core').BrowserContext;

const reach: ReachFetch = async (url) => {
  const ok = (body: unknown, headers: Record<string, string> = {}) => ({ ok: true, status: 200, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => body });
  if (url.startsWith('https://api.github.com/user/repos')) return ok([{ full_name: 'acme/infra', permissions: { push: true } }, { full_name: 'acme/docs', permissions: { push: false } }, { full_name: 'anna-dev/notes', permissions: { admin: true, push: true } }]);
  if (url.startsWith('https://api.github.com/user/orgs')) return ok([{ login: 'acme' }]);
  if (url.startsWith('https://api.github.com/user')) return ok({ login: 'anna-dev' }, { 'x-oauth-scopes': 'repo, workflow, read:org' });
  return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
};

async function world(o: { helper: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-cli-creds-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'tree.yaml'), TREE);
  const root = join(dir, 'host');
  const fx = fakeCliHome(root);
  const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme'];
  const out: string[] = [];
  expect(await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined })).toBe(0);
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const vars: Record<string, string> = o.helper
    ? { DOP_CLOUD_POLLER: 'off', DOP_HOST_HELPER: 'local', DOP_HOST_ROOT: root, DOP_HOST_HOME: HOME, DOP_HOST_PATH: fx.path }
    : { DOP_CLOUD_POLLER: 'off', DOP_SERVICE_USER: '1' };
  Object.assign(process.env, vars);
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, cloudFetch: offline, cliFetch: reach }); });
  for (const k of Object.keys(vars)) delete process.env[k];
  const url = `http://127.0.0.1:${port}`;
  return { url, secret, stop: async () => { ac.abort(); await done; } };
}

async function signIn(ctx: Ctx, w: { url: string; secret: string }) {
  expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: totp(w.secret, stepAt(Date.now())) } })).status()).toBe(200);
  // the scan at start runs in the background: wait until it is there
  for (let i = 0; i < 100; i++) { const v = await (await ctx.request.get(`${w.url}/api/cli-creds`, { headers: { 'X-DOP': '1' } })).json() as { at?: number; helper?: boolean }; if (v.at || !v.helper) break; await new Promise((r) => setTimeout(r, 100)); }
}
const noSecretOn = async (page: Page) => { const t = await page.content(); for (const s of [...CLI_SECRET_VALUES, ...SECRET_VALUES]) expect(t.includes(s), `a secret is on the page (${s.slice(0, 8)}…)`).toBe(false); };
const haze = async (page: Page) => { await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); await page.reload(); };

describe.runIf(!!PW)('credentials from local CLIs, in the browser', () => {
  it('the consent card, Found on this machine, the Credentials page and the form of a credential by reference', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world({ helper: true });
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    // one sign-in with a code (a code is used once), the pages in that browser
    const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    await signIn(ctx, w);
    try {
      for (const [width, height] of [[390, 844], [1440, 1000]] as const) {
        const page = await ctx.newPage();
        await page.setViewportSize({ width, height });
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`${w.url}/#inbox`);
        await haze(page);
        if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });
        await page.goto(`${w.url}/#inbox`);
        // one row in Needs you, the card under it
        const row = page.locator('[data-cli-row]');
        await row.waitFor();
        expect(await page.locator('[data-cli-row]').count()).toBe(1);
        await row.click();
        await page.waitForSelector('[data-cli-card]');
        expect(await page.textContent('[data-cli-explain]')).toMatch(/refers to the sign-in: dop asks the CLI for the value each time/);
        expect(await page.isChecked('[data-cli-item="gh:github.com:anna-dev"] input')).toBe(true);
        expect(await page.isChecked('[data-cli-item="kubeconfig:prod-admin"] input')).toBe(false);
        expect(await page.isDisabled('[data-cli-item="docker-config:registry.acme.example"] input')).toBe(true);
        expect(await page.textContent('[data-cli-item="gh:github.com:anna-dev"]')).toMatch(/scopes repo, workflow, read:org/);
        expect(await page.textContent('[data-cli-item="git-credential:bitbucket.org:anna-bb"] [data-cli-ref]')).toMatch(/→ Credential bitbucket-anna-bb \(bitbucket-token\), by reference: git credential · bitbucket\.org/);
        await noSecretOn(page);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `consent-card-${width}-haze.png`), fullPage: width === 1440 });
        if (width === 390) { await page.close(); continue; }

        // connect two, then Never for docker, Not now for the rest
        for (const id of await page.$$eval('[data-cli-card] [data-cli-item] input:checked', (xs) => xs.map((x) => x.closest('[data-cli-item]')!.getAttribute('data-cli-item')!))) {
          if (id !== 'gh:github.com:anna-dev' && id !== 'git-credential:bitbucket.org:anna-bb') await page.uncheck(`[data-cli-card] [data-cli-item="${id}"] input`);
        }
        expect(await page.textContent('[data-cli-connect]')).toBe('Connect 2 selected');
        await page.click('[data-cli-connect]');
        await page.waitForFunction(() => !document.querySelector('[data-cli-card] [data-cli-item="gh:github.com:anna-dev"]'));
        await page.click('[data-cli-card] [data-cli-never="glab:gitlab.com:anna"]');
        await page.waitForFunction(() => !document.querySelector('[data-cli-card] [data-cli-item="glab:gitlab.com:anna"]'));
        await page.click('[data-cli-later]');
        await page.waitForFunction(() => !document.querySelector('[data-cli-row]'));

        // Sources → Found on this machine: everything with its state
        await page.goto(`${w.url}/#connections/add`);
        await page.waitForSelector('[data-blk=cli-creds] [data-cli-fold=connected]');
        expect(await page.locator('[data-cli-fold=connected] [data-cli-item]').count()).toBe(2);
        expect(await page.getAttribute('[data-cli-fold=connected] [data-cli-cred="github-anna-dev"]', 'href')).toBe('#config/Credential/github-anna-dev');
        expect(await page.locator('[data-cli-fold=never] [data-cli-item="glab:gitlab.com:anna"]').count()).toBe(1);
        expect(await page.locator('[data-cli-fold=later] [data-cli-item]').count()).toBeGreaterThan(0);
        expect(await page.textContent('[data-cli-denied]')).toMatch(/The keychain said no for git-credential:git\.acme\.example/);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, 'found-on-this-machine-1440-haze.png'), fullPage: true });
        await noSecretOn(page);

        // Every sign-in: one row each, by reference; Tokens & keys: where the value comes from, read-only
        await page.goto(`${w.url}/#connections/audit`);
        await page.waitForSelector('[data-signin-row="Credential/github-anna-dev"]');
        expect(await page.textContent('[data-signin-row="Credential/github-anna-dev"]')).toContain('from gh');
        expect(await page.locator('[data-cli-hint]').count()).toBe(0);
        await page.goto(`${w.url}/#connections/audit/keys`);
        await page.waitForSelector('[data-cred-source]');
        expect(await page.getAttribute('tr[data-res="Credential/github-anna-dev"] [data-cred-source]', 'data-cred-source')).toBe('gh · github.com · anna-dev');
        expect(await page.textContent('tr[data-res="Credential/github-anna-dev"] [data-cred-write]')).toBe('read-only');
        expect(await page.textContent('tr[data-res="Credential/bitbucket-anna-bb"] [data-cred-source]')).toBe('from git credential · bitbucket.org');
        if (SHOTS) await page.screenshot({ path: join(SHOTS, 'credentials-page-1440-haze.png'), fullPage: true });

        // the form: the source, what it reaches, git may push to one repository
        await page.goto(`${w.url}/#config/Credential/github-anna-dev`);
        await page.waitForSelector('[data-cli-panel]');
        expect(await page.textContent('[data-cli-source]')).toContain('gh · github.com · anna-dev');
        await page.click('[data-cli-reach-show]');
        await page.waitForSelector('[data-cli-reach=GitHub]');
        expect(await page.locator('[data-cli-repo]').count()).toBe(3);
        await page.check('[data-cli-repo="acme/infra"] input');
        await page.click('[data-cli-write-save]');
        await page.goto(`${w.url}/#connections/audit/keys`);
        await page.waitForSelector('tr[data-res="Credential/github-anna-dev"] [data-cred-write="1"]');
        expect(await page.textContent('tr[data-res="Credential/github-anna-dev"] [data-cred-write]')).toBe('pushes to 1 repository');
        await page.goto(`${w.url}/#config/Credential/github-anna-dev`);
        await page.waitForSelector('[data-cli-panel]');
        if (SHOTS) await page.screenshot({ path: join(SHOTS, 'credential-source-1440-haze.png'), fullPage: true });
        await noSecretOn(page);
        await page.close();
      }
      // 390: the Credentials page and the form fit
      const page = await ctx.newPage();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#connections/audit/keys`);
      await haze(page);
      await page.waitForSelector('[data-cred-source]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'credentials-page-390-haze.png'), fullPage: true });
      await page.goto(`${w.url}/#config/Credential/github-anna-dev`);
      await page.waitForSelector('[data-cli-panel]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'credential-source-390-haze.png'), fullPage: true });
      await page.goto(`${w.url}/#connections/add`);
      await page.waitForSelector('[data-blk=cli-creds]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'found-on-this-machine-390-haze.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);

  it('dop runs as another user: the page says so and names dop connect', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world({ helper: false });
    const b = await chromium.launch();
    const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    await signIn(ctx, w);
    try {
      for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
        const page = await ctx.newPage();
        await page.setViewportSize({ width, height });
        // nothing of this machine to suggest (owner 2026-12-30): Add starts with the catalogue; Every sign-in says why
        await page.goto(`${w.url}/#connections/add`);
        await haze(page);
        await page.waitForSelector('[data-cn-catalogue]');
        expect(await page.locator('[data-cn-suggested]').count()).toBe(0);
        // one small hint (owner 2026-12-30), the why in Help; hidden, it stays hidden in this browser
        await page.goto(`${w.url}/#connections/audit`);
        await page.waitForSelector('[data-cli-hint]');
        expect(await page.textContent('[data-cli-hint]')).not.toMatch(/runs as user|does not read/);
        expect(await page.textContent('[data-cli-hint] [data-cli-connect-cmd]')).toBe('dop connect');
        expect(await page.getAttribute('[data-cli-hint] a', 'href')).toBe('#help/connections');
        if (width === 390) {
          await page.click('[data-cli-hint-off]');
          await page.reload();
          await page.waitForSelector('[data-signins]');
          expect(await page.locator('[data-cli-hint]').count()).toBe(0);
        }
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `another-user-${width}-haze.png`), fullPage: true });
        await page.close();
      }
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
