/**
 * Settings regrouped (owner 2026-12-22): Access is People · Permissions · Devices & sessions · Credentials (dop → others:
 * stored tokens and keys, keyless cloud accounts) · Tokens for dop (others → dop: MCP, webhooks); auto-filing is
 * AI → Findings → tickets (Infrastructure until 2026-12-27), Infrastructure → Repositories; Workspace has one Profiles item, the current profile first, its
 * settings in a card of their own under the profile cards. Every old address lands on the new page.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440, dusk).
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';
import { ddPick, ddValue, ddText } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
// a preview from the top of the page, without a toast over it
const shot = async (page: Page, name: string, full = false) => {
  if (!SHOTS) return;
  await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full });
};

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-profiles-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  // a rule that files findings, with a label a recipe matches
  const pol = join(res, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('  wip: 3\n', '  wip: 3\n  improve:\n    autoFile: { tracker: platform-jira, kinds: [theme, source], labels: [ci-red] }\n'));
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  // serve ends without listening when the folder does not start: say why instead of waiting for the test's timeout
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

const PAGES = ['workspace/profile', 'workspace/profiles', 'access/permissions', 'access/people', 'access/credentials', 'access/cloud', 'access/sign-ins', 'access/mcp', 'access/webhooks', 'access/tokens', 'ai/autofile', 'infrastructure/findings-tickets', 'ai/findings-tickets', 'infrastructure/repositories'];

describe.runIf(!!PW)('Settings regrouped', () => {
  it('Access by direction, Findings → tickets in AI, Repositories, one Profiles item; old addresses land', async () => {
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
      // previews of every page touched (before the change the old ones, after it where they land)
      for (const at of PAGES) {
        await page.goto(`${w.url}/#settings/${at}`);
        await page.waitForSelector('.sg-main').catch(() => undefined);
        await page.waitForTimeout(1200);
        await shot(page, `settings-${at.replace('/', '-')}-1440-dusk`, true);
      }
      // Access: by who and by direction
      await page.goto(`${w.url}/#settings/access`);
      await page.waitForSelector('[data-set-intro=access]');
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item^="access/"]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['access/people', 'access/rules', 'access/tokens']);
      expect(await page.$$eval('[data-settings-side] [data-set-item^="infrastructure/"]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['infrastructure/operators', 'infrastructure/servers', 'infrastructure/workers', 'infrastructure/pollers', 'infrastructure/repositories', 'infrastructure/health', 'infrastructure/hyperhands']);
      expect(await page.$$eval('[data-settings-side] [data-set-item^="ai/"]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['ai/agents', 'ai/models', 'ai/knowledge', 'ai/findings-tickets']);
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item^="workspace/"]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['workspace/profiles', 'workspace/deleted']);
      // the old addresses land
      // the sign-ins are Connections → All sign-ins now (owner 2026-12-28)
      for (const [from, to] of [['access/sign-ins', '#connections/audit'], ['access/sign-ins/cloud', '#connections/audit/cloud'], ['access/cloud', '#connections/audit/cloud'], ['access/credentials', '#connections/audit']] as const) {
        await page.goto(`${w.url}/#settings/${from}`);
        await page.waitForFunction((t) => location.hash === t, to);
      }
      for (const [from, to] of [['access/mcp', 'access/tokens/mcp'], ['access/webhooks', 'access/tokens/webhooks'],
        ['ai/autofile', 'ai/findings-tickets'], ['infrastructure/findings-tickets', 'ai/findings-tickets'], ['workspace/profile', 'workspace/profiles'], ['access/permissions', 'access/rules/permissions']] as const) {
        await page.goto(`${w.url}/#settings/${from}`);
        await page.waitForFunction((t) => location.hash === t, `#settings/${to}`);
      }
      // People: who signs in, their roles; read-only, with the way to add one on the server
      await page.goto(`${w.url}/#settings/access/people`);
      await page.waitForSelector('[data-person=anna]');
      expect(await page.textContent('[data-person=anna] [data-person-roles]')).toContain('platform-lead');
      expect(await page.textContent('[data-people-manage]')).toContain('dop admin api user add');
      await page.goto(`${w.url}/#settings/access/permissions`);
      await page.waitForSelector('[data-perm-people] a[href="#settings/access/people"]');
      // Credentials (Sign-ins until 2026-12-26): dop → others, two kinds with their badges; every credential says who uses it or that nobody does
      await page.goto(`${w.url}/#connections/audit/cloud`);
      await page.waitForSelector('[data-sign-group=cloud]');
      expect(await page.getAttribute('[data-direction]', 'data-direction')).toBe('out');
      expect(await page.textContent('[data-sign-group=cloud] [data-sign-badge]')).toBe('keyless');
      await page.goto(`${w.url}/#connections/audit/keys`);
      await page.waitForSelector('[data-sign-group=keys]');
      expect(await page.textContent('[data-sign-group=keys] [data-sign-badge]')).toBe('stored secret');
      const creds = await page.locator('[data-sign-group=keys] tr[data-res^="Credential/"]').count();
      expect(creds).toBeGreaterThan(0);
      expect(await page.locator('[data-sign-group=keys] [data-cred-used]').count()).toBe(creds);
      expect(await page.textContent('tr[data-res="Credential/gh-app"] [data-cred-used]')).toContain('Agent ci-fixer');
      // Tokens for dop: others → dop
      await page.goto(`${w.url}/#settings/access/tokens`);
      await page.waitForSelector('[data-sign-group=webhooks]');
      expect(await page.getAttribute('[data-direction]', 'data-direction')).toBe('in');
      expect(await page.locator('[data-sign-group=mcp]').count()).toBe(1);
      // Findings → tickets: plain words, an example, per source, what it would file
      await page.goto(`${w.url}/#settings/ai/findings-tickets`);
      // one switch, four plain fields, From as checkboxes, one line of what it did; no Policy words on the page
      await page.waitForSelector('[data-ft-card=on]');
      expect(await page.isChecked('[data-ft-switch]')).toBe(true);
      expect(await page.textContent('[data-ft-state]')).toMatch(/^On, but dop may not create tickets in Jira yet \(it is set to read-only\)\. Allow it in Rules/);
      expect(await page.getAttribute('[data-ft-allow]', 'href')).toBe('#settings/access/rules/may-do');
      expect(await ddText(page, '[data-ft-where]')).toBe('platform-jira · PLAT');
      expect(await ddValue(page, '[data-ft-where]')).toBe('platform-jira');
      expect(await page.inputValue('[data-ft-label]')).toBe('ci-red');
      expect(await page.isChecked('[data-ft-from=theme]')).toBe(true);
      expect(await page.isChecked('[data-ft-from=source]')).toBe(true);
      expect(await page.textContent('[data-ft-week]')).toBe('Last 7 days: 0 tickets · now: 0');
      const words = (await page.textContent('.sg-main'))!;
      for (const w of ['improve.autoFile', 'Policy default', 'dry-run', 'autonomy', 'triage']) expect(words).not.toContain(w);
      await shot(page, 'findings-tickets-on-1440-dusk');
      // edited here, saved through the normal save: severity and per day change
      await ddPick(page, '[data-ft-severity]', 'high');
      await page.fill('[data-ft-perday]', '3');
      await page.click('[data-ft-save]');
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toMatch(/Saved/);
      const pol = await (await ctx.request.get(`${w.url}/api/config/resources/Policy/default`)).json() as { doc: { spec: { improve?: { autoFile?: { minSeverity?: string; perDay?: number } } } } };
      if ((await page.textContent('#toast'))!.includes('applies now')) expect(pol.doc.spec.improve!.autoFile).toMatchObject({ minSeverity: 'high', perDay: 3 });
      // switched off: the fields go, the state says so
      await page.uncheck('[data-ft-switch]');
      expect(await page.isVisible('[data-ft-fields]')).toBe(false);
      await page.click('[data-ft-save]');
      await page.waitForSelector('#toast.on');
      // with no rule (given to the page): Off, in one sentence, nothing else to read
      await page.route('**/api/findings?limit=1', (r) => r.fulfill({ json: { findings: [], autoFile: { on: false, why: 'no rule', today: 0, perDay: 0, next: [], interrupted: [], week: 0, sources: [] } } }));
      await page.reload();
      await page.waitForSelector('[data-ft-card=off]');
      expect(await page.textContent('[data-ft-state]')).toBe('Off · findings only show in the Inbox');
      expect(await page.isVisible('[data-ft-fields]')).toBe(false);
      await shot(page, 'findings-tickets-off-1440-dusk');
      await page.unroute('**/api/findings?limit=1');
      // Profiles: the current one first, its settings in their own card under the cards
      await page.goto(`${w.url}/#settings/workspace/profiles`);
      await page.waitForSelector('[data-profile-card=acme][data-current]');
      await page.waitForSelector('[data-profile-settings=acme]');
      expect(await page.getAttribute('[data-profiles] > [data-profile-card]:first-child', 'data-profile-card')).toBe('acme');
      expect(await page.locator('[data-profile-settings=acme] [data-kind=Workspace]').count()).toBe(1);
      expect(await page.textContent('[data-profile-settings=acme] [data-profile-line=acme]')).toMatch(/own credentials, models, agents, rules and data/);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
