/**
 * Profile and knowledge templates in a real browser: Settings → Profiles "Start from a template" with what will be
 * created and the next steps, and the Knowledge page started from a template, with a service added on a team and the
 * starter facts filled in before they are confirmed. Also on a 390 px wide phone.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;

async function token(common: string[], name: string) {
  const out: string[] = [];
  await run(['api', 'token', 'add', name, '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  return out.join('\n').split('\n')[0]!;
}

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-tpl-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const anna = await token(common, 'anna');
  const bob = await token(common, 'bob');
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  const post = async (tok: string, path: string, body: unknown = {}) => {
    const r = await fetch(url + path, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Record<string, unknown> };
  };
  return { url, anna, bob, post, stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
/** Nothing is wider than the screen. */
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

async function signIn(page: Page, url: string, tok: string) {
  await page.goto(`${url}/`);
  await page.fill('input[aria-label="API token"]', tok);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}

describe.runIf(!!PW)('templates in the browser', () => {
  it('a profile from a template: pick, rules, the org starter, what will be created, next steps, propose, approved, the card says what it did; a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w.url, w.anna);
      await page.goto(`${w.url}/#settings/profiles`);
      await page.click('[data-new-profile-open]');
      await page.fill('[data-f=name]', 'gh');
      await page.fill('[data-f=title]', 'GitHub work');
      await page.check('[data-start=template]');
      await page.waitForSelector('[data-profile-template=profile-github]');
      expect(await page.locator('[data-profile-template]').count()).toBe(5);
      await shot(page, 'profile-templates-list');
      await page.click('[data-profile-template=profile-github]');
      expect(await page.getAttribute('[data-profile-template=profile-github]', 'aria-pressed')).toBe('true');
      // the defaults of the template: sandbox rules, the subscription model, no org starter
      await page.waitForSelector('[data-input=rules] [data-value=rules-sandbox][aria-checked=true]');
      // the credential is saved with the pack; the agents it is granted to are proposed (W1)
      await page.waitForSelector('[data-profile-plan] [data-plan-item="Credential/github"][data-action=create]');
      await page.waitForSelector('[data-profile-plan] [data-plan-item="Agent/ci-fixer"][data-action=propose]');
      expect(await page.isChecked('[data-org]')).toBe(false);
      expect(await page.locator('[data-profile-plan] [data-plan-item^="OrgUnit/"]').count()).toBe(0);
      // careful rules, a connection name of our own, and the org starter
      await page.click('[data-input=rules] [data-value=rules-careful]');
      await page.fill('[data-pack-inputs] [data-input=codeConnection]', 'gh-bot');
      await page.check('[data-org]');
      await page.waitForSelector('[data-org-inputs] [data-input=company]');
      await page.waitForSelector('[data-profile-plan] [data-plan-item="OrgUnit/acme"][data-action=create]');
      await page.waitForSelector('[data-profile-plan] [data-next="gh-bot"]');
      expect(await page.getAttribute('[data-profile-plan] [data-next="gh-bot"] a', 'href')).toBe('/w/gh/#connections/add/other/github/gh-bot');
      expect(await page.textContent('[data-profile-plan]')).toContain('With the profile (approved together with it)');
      expect(await page.locator('[data-profile-plan] [data-plan-item="Policy/default"]').count()).toBe(1);
      // a wrong input is marked at its field
      await page.fill('[data-pack-inputs] [data-input=codeConnection]', 'GH Bot');
      await page.waitForSelector('[data-pack-inputs] [data-fieldbox=codeConnection].bad');
      await page.fill('[data-pack-inputs] [data-input=codeConnection]', 'gh-bot');
      await page.waitForSelector('[data-pack-inputs] [data-fieldbox=codeConnection]:not(.bad)');
      await page.fill('[data-pack-inputs] [data-input=repositories]', 'acme/app');
      await page.waitForTimeout(400);
      await shot(page, 'profile-template-plan');

      // the phone: the same form fits
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await fits(page)).toBe(true);
      await shot(page, 'profile-template-plan-390');
      await page.setViewportSize({ width: 1360, height: 900 });

      await page.click('[data-create-profile]');
      await page.waitForSelector('[data-profile-request][data-op=create]');
      expect(await page.textContent('[data-profile-request]')).toContain('from the template GitHub: CI and releases: rules Careful');
      await shot(page, 'profile-template-waiting');
      const id = await page.getAttribute('[data-profile-request]', 'data-profile-request');
      const ok = await w.post(w.bob, `/api/profiles/requests/${id}/approve`);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      await page.reload();
      await page.waitForSelector('[data-profile-card=gh] [data-template-outcome=profile-github]');
      const outcome = await page.textContent('[data-profile-card=gh] [data-template-outcome]');
      expect(outcome).toMatch(/From the template: GitHub: CI and releases · \d+ saved, \d+ proposed, \d+ waiting/);
      expect(await page.textContent('[data-profile-card=gh] [data-autonomy]')).toContain('assisted');
      await shot(page, 'profile-template-card');
      // the next step opens the connection form of the new profile with the name the credential expects (the old
      // address of the form lands on the same place: its card on Connect a system)
      await page.goto(`${w.url}/w/gh/#connection/new/github/gh-bot`);
      await page.waitForFunction(() => location.hash === '#connections/add/other/github/gh-bot');
      await page.waitForSelector('[data-field=name]');
      expect(await page.inputValue('[data-field=name]')).toBe('gh-bot');
      await shot(page, 'profile-template-connect');
      // the proposals of the pack wait in the new profile
      await page.goto(`${w.url}/w/gh/#knowledge/tree`);
      await page.waitForSelector('[data-node="org:acme"]');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it('knowledge from a template: an empty tree offers templates, the tree and starter facts are made, a service is added on a team, a fact is filled in before it is confirmed; a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w.url, w.anna);
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-tree-empty] [data-knowledge-template=knowledge-small-company]');
      expect(await page.locator('[data-tree-empty] [data-knowledge-template]').count()).toBe(3);
      await shot(page, 'knowledge-empty-templates');
      await page.click('[data-knowledge-template=knowledge-small-company]');
      await page.waitForSelector('#ktplform [data-input=companyTitle]');
      await page.fill('#ktplform [data-input=companyTitle]', 'Globex');
      await page.waitForSelector('[data-summary] [data-plan-item="OrgUnit/globex"]');
      // the rest is folded and optional: a team, two services, the starter facts
      await page.click('[data-ktpl-more] > summary');
      await page.fill('#ktplform [data-input=teamTitle]', 'Platform team');
      await page.fill('#ktplform [data-input=service1]', 'billing');
      await page.fill('#ktplform [data-input=repo1]', 'globex/billing');
      await page.fill('#ktplform [data-input=service2]', 'shop');
      await page.check('#ktplform [data-input=facts]');
      await page.waitForSelector('[data-summary] [data-plan-item="Service/shop"]');
      await page.waitForFunction(() => document.querySelectorAll('[data-summary] [data-starter-fact]').length === 6);
      expect(await page.textContent('[data-summary] [data-starter-facts]')).toContain('[to fill:');
      // a wrong name is marked, then fixed
      await page.fill('#ktplform [data-input=team]', 'Platform Team');
      await page.waitForSelector('#ktplform [data-fieldbox=team].bad');
      expect(await page.isDisabled('[data-knowledge-make]')).toBe(true);
      await page.fill('#ktplform [data-input=team]', 'platform');
      await page.waitForSelector('#ktplform [data-fieldbox=team]:not(.bad)');
      await page.waitForFunction(() => !(document.querySelector('[data-knowledge-make]') as HTMLButtonElement).disabled);
      await shot(page, 'knowledge-template-form');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await fits(page)).toBe(true);
      await shot(page, 'knowledge-template-form-390');
      await page.setViewportSize({ width: 1360, height: 900 });
      await page.click('[data-knowledge-make]');
      await page.waitForSelector('[data-fill-facts]');
      expect(await page.locator('[data-plan-item][data-action=saved]').count()).toBe(4);
      expect(await page.locator('[data-starter-fact][data-action=proposed]').count()).toBe(6);
      await shot(page, 'knowledge-template-done');

      // the tree, and a service from a template on the team
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-node="org:globex"]');
      await page.waitForSelector('[data-node="org:platform"] [data-add-service=platform]');
      await shot(page, 'knowledge-tree');
      await page.click('[data-add-service=platform]');
      await page.waitForSelector('[data-service-templates] [data-knowledge-template=knowledge-service-worker]');
      await shot(page, 'knowledge-service-templates');
      await page.click('[data-knowledge-template=knowledge-service-worker]');
      await page.waitForSelector('#ktplform [data-input=team]');
      expect(await page.inputValue('#ktplform [data-input=team]')).toBe('platform');
      await page.fill('#ktplform [data-input=name]', 'mailer');
      await page.click('[data-ktpl-more] > summary');
      await page.fill('#ktplform [data-input=title]', 'Mailer');
      await page.waitForSelector('[data-summary] [data-plan-item="Service/mailer"][data-action=create]');
      await page.click('[data-knowledge-make]');
      await page.waitForSelector('[data-fill-facts]');
      await page.goto(`${w.url}/#knowledge/tree`);
      await page.waitForSelector('[data-node="service:mailer"]');

      // To review: a starter fact cannot be confirmed with its [to fill] part; filled in, it can
      await page.goto(`${w.url}/#knowledge/review/details`);
      await page.waitForSelector('[data-rv-all]');
      if (await page.isHidden('[data-rv-drawer]')) await page.click('[data-rv-all]'); // the list is in its drawer
      await page.waitForSelector('[data-rv-row][data-to-fill]');
      expect(await page.locator('[data-rv-row][data-to-fill]').count()).toBe(9);
      const fid = (await page.locator('[data-rv-row]', { hasText: 'The on-call rotation lives in' }).first().getAttribute('data-rv-row'))!.slice(1);
      await page.click(`[data-rv-open="F${fid}"]`);
      await page.waitForSelector(`[data-fact="${fid}"] [data-to-fill]`);
      expect(await page.isDisabled(`[data-fact-fill="${fid}"]`)).toBe(true);
      await shot(page, 'knowledge-review-to-fill');
      // the blank is an input in the sentence; Save and confirm saves the text and confirms it (anna, a person who may)
      await page.fill(`[data-fact="${fid}"] input[data-blank="0"]`, 'the team calendar');
      await page.click(`[data-fact-fill="${fid}"]`);
      await page.waitForSelector(`[data-fact="${fid}"]`, { state: 'detached' });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await fits(page)).toBe(true);
      await shot(page, 'knowledge-review-390');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
