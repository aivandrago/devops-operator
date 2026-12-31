/**
 * Settings → Security → Changes folded away (owner 2026-12-22): nothing it showed is lost.
 * - what waits for approval: Inbox → Needs you (the same proposals, the same card);
 * - drift (the YAML folder differs from what is in force): a line on Health & build, "Review ▸" opens a drawer;
 * - deleted resources and Restore: Settings → Workspace → Recently deleted (it was a link at the bottom of the Settings start), and each one's own page
 *   (deleted, Restore, its History).
 * The old addresses open the drift drawer when something drifted, else Recently deleted.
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

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string, full = false) => {
  if (!SHOTS) return;
  await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full });
};

/** Sample data: the examples, then one resource deleted, one change waiting, one folder file edited (drift). */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-changes-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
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
  // the folder edited after it was imported: the Policy in the folder is not the one in force
  const drift = () => { const p = join(res, 'policy.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace('  wip: 3\n', '  wip: 4\n')); };
  return { url: `http://127.0.0.1:${port}`, code, drift, stop: async () => { ac.abort(); await done; } };
}

type Ctx = import('playwright-core').BrowserContext;
/** One resource deleted, one change that gives more access waiting for a second person. */
async function sample(ctx: Ctx, url: string) {
  const rows = await (await ctx.request.get(`${url}/api/config/resources`)).json() as { kind: string; name: string; workspace: string | null }[];
  const src = rows.find((r) => r.kind === 'Source' && r.name === 'subnet-aws-org')!;
  expect((await ctx.request.post(`${url}/api/config/delete`, { data: { kind: 'Source', name: src.name, workspace: src.workspace || undefined, why: 'not watched any more' }, headers: { 'X-DOP': '1' } })).status()).toBe(200);
  const ag = rows.find((r) => r.kind === 'Agent' && r.name === 'terraform-specialist')!;
  const cur = await (await ctx.request.get(`${url}/api/config/resources/Agent/terraform-specialist${ag.workspace ? `?workspace=${ag.workspace}` : ''}`)).json() as { yaml: string };
  const r = await ctx.request.post(`${url}/api/config/save`, { data: { yaml: cur.yaml.replace(/allow:\n(\s+)- fmt/, 'allow:\n$1- apply\n$1- fmt'), why: 'let it apply in staging', ...(ag.workspace ? {} : { shared: true }) }, headers: { 'X-DOP': '1' } });
  expect((await r.json() as { status: string }).status).toBe('proposed');
}

describe.runIf(!!PW)('Settings → Changes folded', () => {
  it('previews (1440, dusk): the pages that held or now hold what Changes showed', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await sample(ctx, w.url);
      w.drift();
      // before the change these are the Changes page and its group; after it, where its content went
      for (const [at, name] of [['#settings', 'settings-home'], ['#settings/security', 'settings-security'], ['#settings/security/changes', 'settings-security-changes'],
        ['#settings/infrastructure/health', 'health'], ['#settings/infrastructure/health/drift', 'health-drift-drawer'], ['#settings/deleted', 'recently-deleted'],
        ['#config/Source/subnet-aws-org', 'deleted-resource-page'], ['#inbox/config', 'inbox-needs-you-config']] as const) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForTimeout(1500);
        await shot(page, `${name}-1440-dusk`, !at.startsWith('#inbox'));
      }
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);

  it('waiting in the Inbox, drift on Health, deleted on the Settings start and its own page; old addresses land', async () => {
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

      // nothing drifted, nothing deleted: the old address lands on Recently deleted, empty; Health has no drift line
      await page.goto(`${w.url}/#settings/security/changes`);
      await page.waitForFunction(() => location.hash === '#settings/workspace/deleted');
      await page.waitForSelector('[data-no-deleted]');
      await page.goto(`${w.url}/#settings/infrastructure/health`);
      await page.waitForSelector('[data-health-creds]');
      expect(await page.locator('[data-drift-line]').count()).toBe(0);
      await page.goto(`${w.url}/#settings/infrastructure/health/drift`);
      await page.waitForFunction(() => location.hash === '#settings/infrastructure/health');

      // the Changes item is gone, and the Security group with it: Rules & approvals is in Access, right after People (Permissions is one of its tabs)
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-set-over]');
      expect(await page.locator('[data-set-item="security/changes"], [data-set-card="security/changes"]').count()).toBe(0);
      // Recently deleted is an item of Workspace (owner 2026-12-29), no link at the foot of the start any more
      expect(await page.locator('[data-recently-deleted]').count()).toBe(0);
      expect(await page.getAttribute('[data-set-card="workspace/deleted"]', 'href')).toBe('#settings/workspace/deleted');
      expect(await page.locator('[data-set-group=security]').count()).toBe(0);
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item^="access/"]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['access/people', 'access/rules', 'access/tokens']);
      await page.goto(`${w.url}/#settings/security`);
      await page.waitForFunction(() => location.hash === '#settings/access/rules');
      await page.goto(`${w.url}/#settings/security/rules`);
      await page.waitForFunction(() => location.hash === '#settings/access/rules');
      // drift is found by the search, on Health & build
      await page.fill('[data-settings-search]', 'drift');
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['infrastructure/health']);

      await sample(ctx, w.url);
      w.drift();

      // waiting: the Rules page points to the Inbox, and Needs you has the proposal with its card
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-set-over]');
      await page.goto(`${w.url}/#settings/access/rules`);
      await page.waitForSelector('[data-waits-link] a[href="#inbox/config"]');
      expect(await page.textContent('[data-waits-link]')).toContain('1 waiting for approval.');
      // the two-person rule is a chip in the head, not a sentence (owner 2026-12-30); it opens where it is set
      expect(await page.getAttribute('[data-set-meta] [data-two-person-chip]', 'href')).toBe('#settings/access/rules/may-do');
      expect(await page.textContent('[data-two-person-chip]')).toMatch(/^Two-person rule: (on|off)$/);
      expect(await page.textContent('.sg-main')).not.toContain('Every change is kept with who, when and why');
      await page.click('[data-waits-link] a');
      await page.waitForSelector('[data-needs-top] [data-sec=config]');
      expect(await page.textContent('[data-needs-top] [data-sec=config]')).toContain('terraform-specialist');

      // the old address with drift: the drawer over Health & build
      await page.goto(`${w.url}/#settings/security/changes`);
      await page.waitForFunction(() => location.hash === '#settings/infrastructure/health/drift');
      await page.waitForSelector('[data-drift-drawer] [data-drift-item="Policy/default"]');
      expect(await page.textContent('[data-drift-line]')).toBe('1 resource differs from the folder. Review ▸');
      expect(await page.textContent('[data-drift-drawer] [data-drift]')).toContain('dop admin config apply -f <folder> --dry-run');
      expect(await page.getAttribute('[data-drift-item="Policy/default"] a', 'href')).toMatch(/^#config\/Policy\/default/);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => location.hash === '#settings/infrastructure/health');
      await page.waitForSelector('[data-drift-drawer]', { state: 'detached' });
      await page.click('[data-drift-review]');
      await page.waitForSelector('[data-drift-drawer]');
      await page.click('[data-drift-close]');
      await page.waitForSelector('[data-drift-drawer]', { state: 'detached' });

      // deleted: Settings → Workspace → Recently deleted (the old address lands there) says so, with Restore and History
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-set-card="workspace/deleted"]');
      await page.click('[data-set-card="workspace/deleted"]');
      await page.waitForSelector('[data-deleted-list] [data-deleted="Source/subnet-aws-org"]');
      expect(await page.getAttribute('[data-set-n]', 'data-set-n')).toBe('1');
      expect(await page.textContent('[data-set-title]')).toBe('Recently deleted');
      expect(await page.textContent('[data-deleted="Source/subnet-aws-org"]')).toContain('not watched any more');
      await page.click('[data-deleted="Source/subnet-aws-org"] [data-deleted-page]');
      await page.waitForSelector('[data-deleted-page="Source/subnet-aws-org"]');
      expect(await page.locator('[data-deleted-history] tbody tr').count()).toBeGreaterThanOrEqual(2);
      expect(await page.textContent('[data-deleted-history] tbody tr:first-child')).toContain('deleted');
      await page.click('[data-restore="Source/subnet-aws-org"]');
      // restored: the same address is its editor again
      await page.waitForSelector('#edsave');
      expect(await page.locator('[data-deleted-page]').count()).toBe(0);
      await page.goto(`${w.url}/#settings/deleted`);
      await page.waitForFunction(() => location.hash === '#settings/workspace/deleted');
      await page.waitForSelector('[data-no-deleted]');

      // deleting from its page leads to that page, deleted, with Restore
      await page.goto(`${w.url}/#config/Source/subnet-aws-org`);
      await page.waitForSelector('#eddelete');
      page.once('dialog', (d) => void d.accept());
      await page.click('#eddelete');
      await page.waitForSelector('[data-deleted-page="Source/subnet-aws-org"] ~ [data-deleted] [data-restore]');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
