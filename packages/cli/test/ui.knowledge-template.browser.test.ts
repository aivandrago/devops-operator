/**
 * A knowledge template asks only for its top node (owner 2026-12-31): the
 * company name is the one field, **Create company** makes just that node; the rest is folded under "Add more now
 * (optional)", and a part left empty makes nothing. The same on the agency template, with one client part filled in.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps Haze screenshots at 1440 px
 * (DOP_SHOT_TAG=<prefix>, "after" by default).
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
const TAG = process.env.DOP_SHOT_TAG || 'after';

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ktpl-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { Authorization: `Bearer ${anna}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return await r.json() as any;
  };
  return { url, anna, call, stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${TAG}-${name}-1440-haze.png`), fullPage: true }); };
const treeNodes = async (w: Awaited<ReturnType<typeof world>>) => ((await w.call('GET', '/api/knowledge')).nodes as { id: string; kind: string }[])
  .filter((n) => ['company', 'department', 'team', 'service'].includes(n.kind)).map((n) => n.id).sort();
const enabled = (page: Page) => page.waitForFunction(() => !(document.querySelector('[data-knowledge-make]') as HTMLButtonElement).disabled);

async function signIn(page: Page, url: string, token: string) {
  await page.goto(`${url}/`);
  await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
  await page.reload();
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}

describe.runIf(!!PW)('a knowledge template asks only for its top node', () => {
  it('product company: only the name, Create company makes one company node; the agency: one client part filled in makes its team and service', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const b = await chromium.launch();
    const errors: string[] = [];
    let w = await world();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w.url, w.anna);
      await page.goto(`${w.url}/#knowledge/template/knowledge-product-company`);
      await page.waitForSelector('#ktplform [data-input]');
      await page.waitForSelector('[data-summary] h3');
      await shot(page, 'product-company');

      // one field above the fold, the rest folded; nothing marked red on an empty form; the button waits for the name
      expect(await page.$$eval('#ktplform [data-input]', (xs) => xs.filter((x) => !x.closest('details:not([open])')).map((x) => x.getAttribute('data-input')))).toEqual(['companyTitle']);
      expect(await page.getAttribute('[data-ktpl-more]', 'open')).toBeNull();
      expect(await page.textContent('[data-ktpl-more] > summary')).toBe('Add more now (optional)');
      expect(await page.textContent('[data-knowledge-make]')).toBe('Create company');
      expect(await page.isDisabled('[data-knowledge-make]')).toBe(true);
      expect(await page.locator('#ktplform .fld.bad').count()).toBe(0);
      expect(await page.textContent('[data-ktpl-note]')).toBe('Fill in the company name to go on.');
      expect(await page.locator('[data-summary] [data-plan-item]').count()).toBe(0);

      await page.fill('#ktplform [data-input=companyTitle]', 'Initech Corp.');
      await page.waitForSelector('[data-summary] [data-plan-item="OrgUnit/initech-corp"][data-action=create]');
      await enabled(page);
      expect(await page.locator('[data-summary] [data-plan-item]').count()).toBe(1);
      expect(await page.locator('[data-summary] [data-starter-fact]').count()).toBe(0);
      await shot(page, 'product-company-name');
      await page.click('[data-ktpl-more] > summary');
      expect(await page.$$eval('[data-ktpl-part]', (xs) => xs.map((x) => x.getAttribute('data-ktpl-part')))).toEqual(['Company', 'Platform team', 'First product team', 'Second product team', 'Starter facts']);
      await shot(page, 'product-company-more');
      await page.click('[data-ktpl-more] > summary');
      await page.click('[data-knowledge-make]');
      await page.waitForSelector('[data-see-tree]');
      expect(await page.$$eval('[data-plan-item]', (xs) => xs.map((x) => [x.getAttribute('data-plan-item'), x.getAttribute('data-action')]))).toEqual([['OrgUnit/initech-corp', 'saved']]);
      expect(await page.locator('[data-fill-facts], [data-starter-fact]').count()).toBe(0);
      expect(await treeNodes(w)).toEqual(['org:initech-corp']);
      await page.click('[data-see-tree]');
      await page.waitForSelector('[data-tree] [data-node="org:initech-corp"]');
      await w.stop();

      // another template, a fresh profile: the agency with its first client filled in, the second left empty
      w = await world();
      await signIn(page, w.url, w.anna);
      await page.goto(`${w.url}/#knowledge/template/knowledge-agency`);
      await page.waitForSelector('#ktplform [data-input=companyTitle]');
      expect(await page.textContent('[data-knowledge-make]')).toBe('Create agency');
      await page.fill('#ktplform [data-input=companyTitle]', 'Studio');
      await page.waitForSelector('[data-summary] [data-plan-item="OrgUnit/studio"]');
      await page.click('[data-ktpl-more] > summary');
      // a service without its client is marked, and the button waits
      await page.fill('#ktplform [data-input=client1Service]', 'client-a-site');
      await page.waitForSelector('#ktplform [data-fieldbox=client1Service].bad');
      expect(await page.isDisabled('[data-knowledge-make]')).toBe(true);
      await page.fill('#ktplform [data-input=client1Title]', 'Client A');
      await page.waitForSelector('#ktplform [data-fieldbox=client1Service]:not(.bad)');
      await page.waitForSelector('[data-summary] [data-plan-item="Service/client-a-site"]');
      await enabled(page);
      expect(await page.$$eval('[data-summary] [data-plan-item]', (xs) => xs.map((x) => x.getAttribute('data-plan-item')))).toEqual(['OrgUnit/studio', 'OrgUnit/client-a', 'Service/client-a-site']);
      await shot(page, 'agency-one-client');
      await page.click('[data-knowledge-make]');
      await page.waitForSelector('[data-see-tree]');
      expect(await page.locator('[data-plan-item][data-action=saved]').count()).toBe(3);
      expect(await treeNodes(w)).toEqual(['org:client-a', 'org:studio', 'service:client-a-site']);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
