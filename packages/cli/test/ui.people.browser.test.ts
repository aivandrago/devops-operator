/**
 * Settings → Access → People (owner 2026-12-22): an admin (a person signed in with a code, with a W1 role) adds a
 * person and gets a one-time invite link; the link opens without signing in, shows a QR code and the key once, then
 * no more; the new person signs in with it; the admin changes roles and removes people at once; the last admin cannot
 * be removed; a dashboard opened with a token sees no controls. Devices & sessions is a section of the page (2026-12-29):
 * a person's terminals with Revoke, ?devices=<name>, the old address redirected. Runs only with DOP_PLAYWRIGHT; DOP_SHOTS writes previews.
 */
import { cpSync, mkdtempSync } from 'node:fs';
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
// a preview from the top of the page, without a toast over it
const shot = async (page: Page, name: string, full = false) => {
  if (!SHOTS) return;
  await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full });
};

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-people-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const tok: string[] = [];
  await run(['api', 'token', 'add', 'lead-bot', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => tok.push(s), err: () => undefined });
  const token = tok.join('\n').split('\n')[0]!.trim();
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
  return { url: `http://127.0.0.1:${port}`, code, token, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('People: add with an invite link, change, remove', () => {
  it('an admin adds boris, the link shows his key once, he signs in, his role changes, he is removed; tokens see no controls', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      page.on('dialog', (d) => { void d.accept(); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      // a terminal signed in as anna (dop login): its device sign-in, confirmed with her browser session
      const st = await (await ctx.request.post(`${w.url}/api/device/start`, { data: { device: 'anna-mac' } })).json();
      expect((await ctx.request.post(`${w.url}/api/device/approve`, { data: { code: st.userCode }, headers: { 'X-DOP': '1' } })).status()).toBe(200);
      expect((await (await ctx.request.post(`${w.url}/api/device/token`, { data: { deviceCode: st.deviceCode } })).json()).status).toBe('ok');
      await page.goto(`${w.url}/#settings/access/people`);
      await page.waitForSelector('[data-people-add]');
      // Devices & sessions is a section of People (owner 2026-12-29): each person's "N sessions" shows only theirs
      await page.waitForSelector('[data-blk=devices] [data-device-person=anna]');
      expect(await page.textContent('[data-blk=devices] h2')).toBe('Devices & sessions');
      expect(await page.getAttribute('[data-person-devices=anna]', 'href')).toBe('#settings/access/people?devices=anna');
      expect(await page.getAttribute('[data-people-devices]', 'href')).toBe('#settings/access/people?devices');
      await page.click('[data-person-devices=anna]');
      await page.waitForSelector('[data-devices=anna] [data-device-person=anna]');
      expect(await page.locator('[data-devices-all]').count()).toBe(1);
      expect(await page.locator('[data-settings-side] [data-set-item="access/devices"]').count()).toBe(0);
      expect(await page.getAttribute('[data-set-item="access/people"]', 'aria-current')).toBe('page');
      // the old address lands here, its query kept
      await page.goto(`${w.url}/#settings/access/devices?x=1`);
      await page.waitForURL(/#settings\/access\/people\?x=1&devices$/);
      await page.waitForSelector('[data-blk=devices] [data-device-revoke]');
      await page.goto(`${w.url}/#settings/devices`);
      await page.waitForURL(/#settings\/access\/people\?devices$/);
      await page.waitForSelector('[data-blk=devices] [data-device-revoke]');
      await shot(page, 'people-devices-1440');
      // Revoke ends it, as on the old page
      await page.click('[data-blk=devices] [data-device-revoke]');
      await page.waitForSelector('[data-blk=devices] [data-device-row]', { state: 'detached' });
      expect(await page.textContent('[data-person=anna] [data-person-sessions]')).toBe('none');
      // the person's menu leads to the same section
      await page.click('[data-user-menu] .um-btn');
      expect(await page.getAttribute('[data-user-devices]', 'href')).toBe('#settings/access/people?devices');
      await page.keyboard.press('Escape');
      await page.goto(`${w.url}/#settings/access/people`);
      await page.waitForSelector('[data-people-add]');
      // the last admin cannot be removed
      expect(await page.isDisabled('[data-person-remove=anna]')).toBe(true);
      await page.fill('[data-new-person]', 'boris');
      await page.fill('[data-new-person-email]', 'boris@example.com');
      await page.click('[data-new-person-add]');
      await page.waitForSelector('[data-invite-link=boris]');
      const link = await page.inputValue('[data-invite-url]');
      expect(link).toMatch(/\/w\/acme\/#invite\/[A-Za-z0-9_-]{40,}$/);
      expect(await page.textContent('[data-person=boris] [data-person-last]')).toBe('invited, not signed in yet');
      await shot(page, 'people-1440-dusk', true);
      // the link, in a browser that is not signed in: the key once, as a QR code and as text
      const guest = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      await guest.goto(link.replace(/^https?:\/\/[^/]+/, w.url));
      await guest.click('[data-invite-open]');
      await guest.waitForSelector('[data-invite-qr]');
      const key = (await guest.textContent('[data-invite-secret]'))!.replace(/\s/g, '');
      expect(key).toMatch(/^[A-Z2-7]{32}$/);
      expect(await guest.getAttribute('[data-invite-uri]', 'href')).toContain(`secret=${key}`);
      await shot(guest, 'people-invite-390-dusk', true);
      expect(guest.url()).not.toContain('#invite/');
      await guest.goto(link.replace(/^https?:\/\/[^/]+/, w.url));
      await guest.reload();
      await guest.click('[data-invite-open]');
      await guest.waitForSelector('[data-invite-error]');
      // boris signs in with the key from the link
      const bctx = await b.newContext();
      expect((await bctx.request.post(`${w.url}/api/session`, { data: { name: 'boris', code: totp(key, stepAt(Date.now())) } })).status()).toBe(200);
      // anna makes him an admin too, then removes him: at once, his session ends
      await page.click('[data-invite-link=boris] button:has-text("Done")');
      await page.click('[data-person-change=boris]');
      await page.check('[data-person-edit=boris] input[value=platform-lead]');
      await page.click('[data-person-save=boris]');
      await page.waitForSelector('[data-person=boris] [data-role-link=platform-lead]');
      expect(await page.getAttribute('[data-person=boris] [data-role-link=platform-lead]', 'href')).toBe('#settings/access/rules/permissions');
      await page.click('[data-person-remove=boris]');
      await page.waitForSelector('[data-person=boris]', { state: 'detached' });
      expect((await bctx.request.get(`${w.url}/api/me`)).status()).toBe(401);
      // a dashboard opened with a token sees the people, no controls, and the API refuses it
      const tctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      expect((await tctx.request.post(`${w.url}/api/session`, { data: { token: w.token } })).status()).toBe(200);
      const tp = await tctx.newPage();
      await tp.goto(`${w.url}/#settings/access/people`);
      await tp.waitForSelector('[data-people-why]');
      expect(await tp.locator('[data-people-add], [data-person-remove]').count()).toBe(0);
      expect((await tctx.request.post(`${w.url}/api/people`, { data: { name: 'eve' }, headers: { 'X-DOP': '1' } })).status()).toBe(403);
      expect((await tctx.request.post(`${w.url}/api/people`, { data: { name: 'eve' }, headers: { Authorization: `Bearer ${w.token}` } })).status()).toBe(403);
      // a phone
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await page.waitForSelector('[data-people-add]');
      await shot(page, 'people-390-dusk', true);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
