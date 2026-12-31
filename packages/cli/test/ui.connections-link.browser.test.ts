/**
 * "Connections: N set" on Settings → Profiles leads to the stored connections: Settings → Access → Credentials → Stored
 * by dop, whose count matches the card; another profile opens at its own address; each name to enter again opens its
 * form or the Credential that names it. The chips show one group; the settings search finds it by "connections".
 * A real serve; a second profile is added to the list with page.route.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots (Haze, 1440).
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.runIf(!!PW)('connections of a profile', () => {
  it('the card links to Stored by dop with the same count; other profile, names to enter again, chips, search', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-conn-'));
    const token = 'c'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--store-key', join(dir, 'k')], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const url = `http://127.0.0.1:${port}`;
    const save = await fetch(`${url}/api/connections/save`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'jira-main', provider: 'jira', fields: { site: 'https://acme.atlassian.net', email: 'bot@acme.example', token: 'not-a-real-token' } }) });
    expect(save.status, await save.clone().text()).toBe(200);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      // a second profile, copied without its secrets: one name from the copy (provider known), one a Credential names
      await page.route('**/api/profiles/manage', safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        const real = await (await r.fetch()).json() as { profiles: Record<string, unknown>[] };
        const lab = { ...real.profiles[0], name: 'lab', title: 'Lab', colour: '#0c8599', description: null, origin: 'created', created: null, template: null, need: 0,
          connections: { set: 0, missing: ['gitea-bot', 'jira-main'], named: { 'gitea-bot': { credential: 'gitea-bot', shared: false } } },
          placeholders: [{ name: 'jira-main', provider: 'jira', from: 'acme' }] };
        await r.fulfill({ json: { ...real, profiles: [...real.profiles, lab] } });
      }));
      await page.goto(`${url}/#settings/workspace/profiles`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-card=lab] [data-connections-link]');
      // this profile: a link on its own address; the count is the store's
      const here = '[data-profile-card=acme] [data-connections-link]';
      expect(await page.getAttribute(here, 'href')).toBe('#connections/audit/stored');
      expect(await page.textContent(here)).toBe('1 set');
      expect(await page.textContent('[data-profile-card=acme] [data-connections]')).toBe('Connections: 1 set · none missing');
      // another profile: its own address; each name to enter again opens where it is entered
      expect(await page.getAttribute('[data-profile-card=lab] [data-connections-link]', 'href')).toBe('/w/lab/#connections/audit/stored');
      expect(await page.textContent('[data-profile-card=lab] [data-connections]')).toBe('Connections: 0 set · 2 to enter again: gitea-bot, jira-main');
      expect(await page.getAttribute('[data-profile-card=lab] [data-missing]', 'data-missing')).toBe('gitea-bot,jira-main');
      expect(await page.getAttribute('[data-profile-card=lab] [data-enter-again=jira-main]', 'href')).toBe('/w/lab/#connections/add/other/jira/jira-main');
      expect(await page.getAttribute('[data-profile-card=lab] [data-enter-again=gitea-bot]', 'href')).toBe('/w/lab/#config/Credential/gitea-bot');
      if (SHOTS) await page.locator('[data-profile-card=acme]').screenshot({ path: join(SHOTS, 'profile-card-1440-haze.png') });

      // the link: Credentials with only the stored connections, the same count in the heading and the chip
      await page.click(here);
      await page.waitForFunction(() => location.hash === '#connections/audit/stored');
      await page.waitForSelector('[data-sign-group=stored] tr[data-conn=jira-main]');
      expect(await page.getAttribute('[data-sign-group=stored]', 'data-stored-count')).toBe('1');
      expect(await page.textContent('[data-sign-group=stored] [data-sign-badge]')).toBe('1 set');
      expect(await page.getAttribute('[data-cred-filter=stored]', 'data-n')).toBe('1');
      expect(await page.textContent('[data-cred-filter=stored]')).toBe('Stored by dop 1');
      expect(await page.getAttribute('[data-cred-filter=stored]', 'aria-pressed')).toBe('true');
      expect(await page.isVisible('[data-sign-group=keys]')).toBe(false);
      expect(await page.isVisible('[data-sign-group=cloud]')).toBe(false);
      expect(await page.getAttribute('[data-sign-group=stored] [data-conn-edit=jira-main]', 'href')).toBe('#connection/jira-main');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'credentials-stored-1440-haze.png'), fullPage: true });
      // All: one list of every sign-in grouped by kind (owner 2026-12-30); the chip of Tokens & keys counts its rows;
      // Keyless / cloud shows that group alone
      await page.click('[data-cred-filter=all]');
      await page.waitForFunction(() => location.hash === '#connections/audit');
      await page.waitForSelector('[data-signin-group=keys]');
      for (const g of ['stored', 'keys']) expect(await page.isVisible(`[data-signin-group=${g}]`), g).toBe(true);
      expect(await page.locator('[data-signin-row="connection/jira-main"]').count()).toBe(1);
      const keys = await page.locator('[data-signin-group=keys] tr[data-signin-row^="Credential/"]').count();
      expect(await page.getAttribute('[data-cred-filter=keys]', 'data-n')).toBe(String(keys));
      expect(await page.locator('[data-sign-group]').count()).toBe(0);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'credentials-all-1440-haze.png'), fullPage: true });
      await page.click('[data-cred-filter=cloud]');
      await page.waitForFunction(() => location.hash === '#connections/audit/cloud');
      await page.waitForSelector('[data-cred-filter=cloud][aria-pressed=true]');
      expect(await page.isVisible('[data-sign-group=cloud]')).toBe(true);
      expect(await page.isVisible('[data-sign-group=stored]')).toBe(false);

      // the settings search finds Credentials by the words of the card
      await page.goto(`${url}/#settings`);
      await page.waitForSelector('[data-settings-search]');
      const found = async (q: string) => { await page.fill('[data-settings-search]', q); return page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item'))); };
      for (const q of ['connections', 'connection', 'stored secrets']) expect(await found(q), q).toContain('access/connections');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-search-connections-1440-haze.png') });
      expect(errors).toEqual([]);
      await page.close();
    } finally {
      await b.close();
      ac.abort(); await done; delete process.env.DOP_TOKEN;
    }
  }, 120_000);
});
