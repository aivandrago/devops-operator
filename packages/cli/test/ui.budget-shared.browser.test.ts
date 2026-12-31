/**
 * A shared resource asked from this profile (owner 2026-12-27: #config/Workspace/<name> said `no Workspace "<name>" in
 * workspace <name>`): the page shows the shared one and its address says /shared; a profile's own resource keeps its
 * address. The budget per day and per task as a form in Settings → Finance → Spend & budget, found by "budget",
 * "limit" and "spend"; saving it proposes a Policy change, and the card says which proposal waits, with the way to the Inbox.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440, haze).
 */
import { appendFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full });
};

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-budget-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  // as on a real profile: the Workspace follows a Policy of its own (kept in the profile), the Workspace itself is shared
  const wsf = join(res, 'workspaces.yaml');
  writeFileSync(wsf, readFileSync(wsf, 'utf8').replace('  policy: default\n', '  policy: sandbox\n'));
  appendFileSync(join(res, 'policy.yaml'), '---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: sandbox, workspace: acme }\nspec:\n  environments:\n    sandbox: { W0: auto, W1: approve }\n  approvers: { W1: ["platform-lead"] }\n  budgets: { usdPerTask: 2, usdPerDay: 10 }\n  wip: 2\n');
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
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('budget and shared pages', () => {
  it('#config/Workspace/<name> opens the shared Workspace; the budget is a form in Spend & budget that proposes', async () => {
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
      await page.goto(`${w.url}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));

      // the shared Workspace, asked as the profile's: its page, its address says /shared, no "no Workspace" error
      await page.goto(`${w.url}/#config/Workspace/acme`);
      await page.waitForSelector('.edhd h1');
      expect(await page.textContent('.edhd h1')).toBe('acme');
      expect(await page.evaluate(() => location.hash)).toBe('#config/Workspace/acme/shared');
      expect(await page.locator('text=no Workspace').count()).toBe(0);
      await shot(page, 'config-workspace-shared-1440-haze');
      // its editor address too
      // (the same document: wait for the page of the new address, not the one still on screen)
      await page.goto(`${w.url}/#config/Workspace/acme/edit`);
      await page.waitForFunction(() => location.hash === '#config/Workspace/acme/shared/edit');
      // a resource of the profile keeps its address
      await page.goto(`${w.url}/#config/Credential/aws-nonprod`);
      await page.waitForFunction(() => document.querySelector('.edhd h1')?.textContent === 'aws-nonprod');
      expect(await page.evaluate(() => location.hash)).toBe('#config/Credential/aws-nonprod');
      // the Policy of the profile, by its plain address
      await page.goto(`${w.url}/#config/Policy/sandbox`);
      await page.waitForFunction(() => document.querySelector('.edhd h1')?.textContent === 'sandbox');
      expect(await page.evaluate(() => location.hash)).toBe('#config/Policy/sandbox');

      // the Settings search finds the budget by budget, limit, spend
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-settings-search]');
      for (const word of ['budget', 'limit', 'spend', 'budget per day']) {
        await page.fill('[data-settings-search]', word);
        expect(await page.locator('[data-set-li="finance/spend"]').isVisible(), word).toBe(true);
      }
      await page.fill('[data-settings-search]', 'budget');
      await shot(page, 'settings-search-budget-1440-haze');
      await page.press('[data-settings-search]', 'Enter');
      await page.waitForSelector('[data-budget-card=sandbox]');
      expect(await page.evaluate(() => location.hash)).toBe('#settings/finance/spend');

      // the form: the profile's Policy sandbox, its budgets
      expect(await page.inputValue('[data-budget-set=usdPerDay]')).toBe('10');
      expect(await page.inputValue('[data-budget-set=usdPerTask]')).toBe('2');
      expect(await page.getAttribute('[data-budget-policy]', 'href')).toBe('#config/Policy/sandbox');
      expect(await page.textContent('[data-budget-today]')).toContain('of $10');
      expect(await page.textContent('[data-budget-card]')).not.toContain('What the model may cost');
      await shot(page, 'spend-budget-form-1440-haze');
      // a wrong number is said, nothing is sent
      await page.fill('[data-budget-set=usdPerDay]', '-3');
      await page.click('[data-budget-save]');
      expect(await page.textContent('[data-budget-err]')).toContain('0 or more');
      // 10 → 30 a day: a Policy change, it waits for approval
      await page.fill('[data-budget-set=usdPerDay]', '30');
      await page.fill('[data-budget-why]', 'more room for the day');
      await page.click('[data-budget-save]');
      await page.waitForSelector('[data-budget-waits]');
      const id = await page.getAttribute('[data-budget-waits]', 'data-budget-waits');
      expect(Number(id)).toBeGreaterThan(0);
      expect(await page.textContent('#toast')).toContain(`Proposal #${id}`);
      expect(await page.getAttribute(`[data-budget-waits-link="${id}"]`, 'href')).toBe('#inbox/config');
      expect(await page.isDisabled('[data-budget-save]')).toBe(true);
      expect(await page.isDisabled('[data-budget-set=usdPerDay]')).toBe(true);
      // nothing in force yet: still 10 a day
      expect(await page.inputValue('[data-budget-set=usdPerDay]')).toBe('10');
      const prop = await ctx.request.get(`${w.url}/api/config/resources/Policy/sandbox?workspace=acme`).then((r) => r.json()) as { pending: { id: number; why: string }; doc: { spec: { budgets: Record<string, number> } } };
      expect(prop.pending).toMatchObject({ id: Number(id), why: 'more room for the day' });
      expect(prop.doc.spec.budgets).toEqual({ usdPerTask: 2, usdPerDay: 10 });
      await shot(page, 'spend-budget-waits-1440-haze');
      // the Inbox item it leads to
      await page.click(`[data-budget-waits-link="${id}"]`);
      await page.waitForSelector(`[data-proposal-approve="${id}"], [data-proposal-own], [data-solo-approve]`).catch(() => undefined);
      expect(await page.evaluate(() => location.hash)).toBe('#inbox/config');
      await shot(page, 'inbox-budget-proposal-1440-haze');

      // Rules & approvals says the budget and leads to the form
      await page.goto(`${w.url}/#settings/access/rules`);
      await page.waitForSelector('[data-rules-budget]');
      expect(await page.textContent('[data-rules-budget]')).toContain('$10 a day, $2 a task');
      expect(await page.getAttribute('[data-rules-budget-link]', 'href')).toBe('#settings/finance/spend');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
