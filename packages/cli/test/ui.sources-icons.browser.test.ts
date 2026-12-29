/**
 * Sources → Systems: the system icons (owner 2026-12-22) in a
 * real browser: a glyph per kind of system on its accent (the two-letter tile for a kind without one), a ring in the
 * colour of the state (works, not checked yet, failing), a tip with the state in words ("Jira · failing: 401
 * Unauthorized · last check 9m ago"; a failing intake names its own reason) on hover and on keyboard focus, the card lifts and the icon grows; with reduced
 * motion nothing moves but the ring still brightens. A click on the icon opens what the card's Open opens. The List
 * view's Kind column has the same icons. Tip and glyph contrast in dusk and day, a 390 px phone. /api/services and
 * /api/connections are stubbed in the shape core sends. With DOP_SHOTS=<dir> it writes the previews.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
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

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-sico-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const conn = (name: string, provider: string, title: string, ok = true, pub: Record<string, unknown> = {}) => ({ name, provider, title, public: pub, test: { ok, note: ok ? 'signed in' : '401 Unauthorized', at: now - 9 * 60_000 }, usedBy: [] });
const CONNS = { connections: [conn('gitea-main', 'gitea', 'Gitea', true, { url: 'https://git.example.com' }), conn('jira-acme', 'jira', 'Jira', false, { site: 'https://example.atlassian.net' }), conn('slack-bot', 'slack', 'Slack'),
  conn('gh-app-key', 'github-app', 'GitHub App', true, { appId: 123456 }), conn('old-linear', 'linear', 'Linear'), conn('claude', 'claude', 'Claude', true, { route: 'api' })], intakes: [] };
const svc = (id: string, title: string, provider: string, state: string, reason: string, items: Record<string, unknown>[], c?: string) => ({ id, title, provider, state, reason, checkedAt: now - 9 * 60_000, items,
  ...(c ? { connection: { name: c, stored: true, testable: true, test: { ok: state !== 'failing', note: 'checked', at: now - 9 * 60_000 } } } : {}) });
const SERVICES = { summary: { ok: 5, attention: 2, unset: 0 }, services: [
  svc('conn:gitea-main', 'Gitea', 'gitea', 'ok', 'all 2 things that use it work', [
    { kind: 'Credential', name: 'gitea-bot', state: 'ok', reason: 'a test credential was made and revoked', at: now - 9 * 60_000 },
    { kind: 'ToolServer', name: 'gitea', state: 'ok', reason: 'signs in with gitea-bot', tools: [{ name: 'issues', tier: 'R' }, { name: 'pulls', tier: 'R' }, { name: 'comment', tier: 'W1' }], agents: ['task-default'] }], 'gitea-main'),
  svc('conn:jira-acme', 'Jira', 'jira', 'failing', 'failing: 401 Unauthorized', [{ kind: 'Intake', name: 'platform-jira', state: 'failing', reason: 'failing: 401 Unauthorized: the token was revoked', at: now - 3 * 60_000 }], 'jira-acme'),
  svc('conn:slack-bot', 'Slack', 'slack', 'ok', 'the one thing that uses it works', [{ kind: 'Intake', name: 'devops-slack', state: 'ok', reason: 'read on its last round', at: now - 60_000 }], 'slack-bot'),
  svc('conn:gh-app-key', 'GitHub App', 'github-app', 'ok', 'the one thing that uses it works', [{ kind: 'Credential', name: 'gh-app', state: 'ok', reason: 'a test credential was made and revoked', at: now - 9 * 60_000 }], 'gh-app-key'),
  svc('cluster', 'This cluster', 'cluster', 'ok', 'all 2 things that use it work', [
    { kind: 'ToolServer', name: 'cluster', state: 'ok', reason: "reads with the pod's service account", tools: [{ name: 'list', tier: 'R' }, { name: 'get', tier: 'R' }, { name: 'logs', tier: 'R' }, { name: 'events', tier: 'R' }], agents: ['task-default', 'ci-fixer'] },
    { kind: 'Source', name: 'skt-staging', state: 'unknown', reason: 'skt operator: not read yet' }]),
  svc('keychain:ssh', 'SSH key (keychain)', 'ssh', 'unknown', 'not checked yet', [{ kind: 'Credential', name: 'ssh-bastion', state: 'unknown', reason: 'not checked yet' }]),
  svc('conn:old-linear', 'Linear', 'linear', 'unknown', 'stored, not tested and not used yet', [], 'old-linear'),
  svc('conn:claude', 'Claude', 'claude', 'ok', 'the connection test passed; used by 1', [{ kind: 'ModelConfig', name: 'default', state: 'ok', reason: 'claude-sonnet through api: last worked in a task', at: now - 30 * 60_000 }], 'claude'),
] };

const lumJs = `const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };`;
/** Every icon: its glyph (or tile text) against its accent, and the tip text against the tip. */
const iconContrast = `(() => { ${lumJs}
  return [...document.querySelectorAll('.sico')].filter((e) => e.offsetParent).map((e) => { const m = e.querySelector('.mono'); const t = e.querySelector('.sico-tip');
    return { p: e.dataset.sysIcon, glyph: ratio(getComputedStyle(m).color, getComputedStyle(m).backgroundColor), tip: ratio(getComputedStyle(t).color, getComputedStyle(t).backgroundColor) }; });
})()`;
const sel = (id: string) => `[data-service="${id}"] .svh .sico`;
const look = (s: string) => `(() => { const i = document.querySelector(${JSON.stringify(s)}); const card = i.closest('.svc') || i.closest('tr'); const m = i.querySelector('.mono'); const t = i.querySelector('.sico-tip');
  return { card: getComputedStyle(card).transform, mono: getComputedStyle(m).transform, ring: getComputedStyle(m).boxShadow, tip: getComputedStyle(t).opacity, vis: getComputedStyle(t).visibility }; })()`;
type Look = { card: string; mono: string; ring: string; tip: string; vis: string };

describe.runIf(!!PW)('Sources: the system icons', () => {
  it('glyphs, state rings, tip on hover and focus, lift, click = Open, reduced motion, List, contrast, 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'no-preference' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.route('**/api/services', (r) => r.fulfill({ json: SERVICES }));
      await page.route('**/api/connections', (r) => r.fulfill({ json: CONNS }));
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.setItem('dop-conns-open', '1'); });
      await page.goto(`${w.url}/#connections/reads`);
      await page.reload();
      await page.waitForSelector('[data-conns=open] [data-service="conn:gitea-main"]');

      // ---- one glyph per kind of system, a ring in the colour of its state, the tip in words
      const icons = await page.$$eval('[data-service] .svh .sico', (xs) => xs.map((x) => [x.closest('[data-service]')!.getAttribute('data-service'), x.getAttribute('data-glyph'), x.getAttribute('data-ring'), x.className, x.tagName, x.getAttribute('href'), x.getAttribute('aria-label')]));
      const by = Object.fromEntries(icons.map((r) => [r[0], r.slice(1)]));
      expect(by['conn:gitea-main']!.slice(0, 2)).toEqual(['branch', 'ok']);
      expect(by['conn:jira-acme']!.slice(0, 2)).toEqual(['ticket', 'bad']);
      expect(by['conn:slack-bot']![0]).toBe('chat');
      expect(by['conn:claude']![0]).toBe('sparkle');
      expect(by.cluster![0]).toBe('wheel');
      expect(by['keychain:ssh']!.slice(0, 2)).toEqual(['key', 'wait']);
      expect(by['conn:old-linear']!.slice(0, 2)).toEqual(['issue', 'wait']);
      expect(by['conn:gh-app-key']![0]).toBe('branch');
      expect(by['conn:jira-acme']![2]).toContain('ring-bad');
      expect(by['conn:gitea-main']![2]).toContain('ring-ok');
      expect(by['keychain:ssh']![2]).toContain('ring-wait');
      expect(by['conn:jira-acme']![5]).toBe('Jira · failing: 401 Unauthorized: the token was revoked · last check 9m ago');
      expect(by['conn:gitea-main']![5]).toBe('Gitea · works · last check 9m ago');
      expect(by['keychain:ssh']![5]).toBe('SSH key (keychain) · not checked yet · last check 9m ago');
      // a stored connection: the icon is a link to what Open opens; without one it is focusable for the tip only
      expect(by['conn:jira-acme']!.slice(3, 5)).toEqual(['A', '#connection/jira-acme']);
      expect(await page.getAttribute('[data-service="conn:jira-acme"] .row a.btn:has-text("Open")', 'href')).toBe('#connection/jira-acme');
      expect(by['keychain:ssh']!.slice(3, 5)).toEqual(['SPAN', null]);
      expect(await page.getAttribute(sel('keychain:ssh'), 'tabindex')).toBe('0');
      expect(await page.textContent(`${sel('conn:jira-acme')} .sico-tip`)).toBe('Jira · failing: 401 Unauthorized: the token was revoked · last check 9m ago');

      // ---- hover: the card lifts 2 px, the icon grows to 1.08 and glows, the ring brightens, the tip shows
      await page.mouse.move(5, 5);
      const rest = await page.evaluate(look(sel('conn:jira-acme'))) as Look;
      expect([rest.card, rest.mono, rest.tip, rest.vis]).toEqual(['none', 'none', '0', 'hidden']);
      await page.hover(sel('conn:jira-acme'));
      await page.waitForTimeout(400);
      const hov = await page.evaluate(look(sel('conn:jira-acme'))) as Look;
      expect(hov.card).toBe('matrix(1, 0, 0, 1, 0, -2)');
      expect(hov.mono).toBe('matrix(1.08, 0, 0, 1.08, 0, 0)');
      expect(hov.ring).not.toBe(rest.ring);
      expect([hov.tip, hov.vis]).toEqual(['1', 'visible']);
      const tipBox = (await page.locator(`${sel('conn:jira-acme')} .sico-tip`).boundingBox())!;
      const iconBox = (await page.locator(`${sel('conn:jira-acme')} .mono`).boundingBox())!;
      expect(tipBox.y + tipBox.height).toBeLessThanOrEqual(iconBox.y);
      if (SHOTS) {
        await page.screenshot({ path: join(SHOTS, 'icons-1440-dusk-hover.png'), fullPage: false });
        const card = (await page.locator('[data-service="conn:jira-acme"]').boundingBox())!;
        await page.screenshot({ path: join(SHOTS, 'icons-hover-card.png'), clip: { x: card.x - 24, y: card.y - 56, width: card.width + 48, height: Math.min(card.height + 80, 520) } });
      }
      // hovering the card (not the icon) lifts it and grows the icon; the tip waits for the icon
      await page.hover('[data-service="conn:gitea-main"] .reason');
      await page.waitForTimeout(400);
      const card2 = await page.evaluate(look(sel('conn:gitea-main'))) as Look;
      expect([card2.card, card2.mono, card2.tip]).toEqual(['matrix(1, 0, 0, 1, 0, -2)', 'matrix(1.08, 0, 0, 1.08, 0, 0)', '0']);

      // ---- keyboard: focus on the icon shows the tip and lifts the card too
      await page.mouse.move(5, 5);
      await page.keyboard.press('Tab');
      await page.focus(sel('keychain:ssh'));
      await page.waitForTimeout(400);
      const foc = await page.evaluate(look(sel('keychain:ssh'))) as Look;
      expect([foc.card, foc.mono, foc.tip, foc.vis]).toEqual(['matrix(1, 0, 0, 1, 0, -2)', 'matrix(1.08, 0, 0, 1.08, 0, 0)', '1', 'visible']);

      // ---- a click on the icon opens what the card's Open opens
      await page.click(sel('conn:jira-acme'));
      await page.waitForFunction(() => location.hash === '#connection/jira-acme');

      // ---- reduced motion: nothing moves, the ring still brightens and the tip still shows
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`${w.url}/#connections/reads`);
      await page.reload();
      await page.waitForSelector(`[data-conns=open] ${sel('conn:gitea-main')}`);
      await page.mouse.move(5, 5);
      const rRest = await page.evaluate(look(sel('conn:gitea-main'))) as Look;
      await page.hover(sel('conn:gitea-main'));
      const rHov = await page.evaluate(look(sel('conn:gitea-main'))) as Look;
      expect([rHov.card, rHov.mono, rHov.tip]).toEqual(['none', 'none', '1']);
      expect(rHov.ring).not.toBe(rRest.ring);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-service="conn:gitea-main"]')!).transitionDuration)).toMatch(/^0s/);
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      // ---- contrast in dusk and day: the glyph on its accent 3:1 (a graphic), the tip text AA; previews
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.goto(`${w.url}/#connections/reads`);
        await page.reload();
        await page.waitForSelector('[data-conns=open] [data-service="conn:gitea-main"]');
        const cs = await page.evaluate(iconContrast) as { p: string; glyph: number; tip: number }[];
        expect(cs.length).toBe(8);
        for (const x of cs) { expect(x.glyph, `${theme}: ${x.p}`).toBeGreaterThanOrEqual(3); expect(x.tip, `${theme}: ${x.p} tip`).toBeGreaterThanOrEqual(4.5); }
        await page.hover(sel('conn:jira-acme'));
        await page.waitForTimeout(300);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `icons-1440-${theme === 'dark' ? 'dusk' : 'day'}.png`), fullPage: true });
      }
      // dusk with the night sky behind (the darkest look)
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.setItem('dop-bg', 'space'); });
      await page.goto(`${w.url}/#connections/reads`);
      await page.reload();
      await page.waitForSelector('[data-conns=open] [data-service="conn:gitea-main"]');
      await page.hover(sel('conn:slack-bot'));
      await page.waitForTimeout(300);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'icons-1440-dark-space.png'), fullPage: false });
      await page.evaluate(() => localStorage.removeItem('dop-bg'));

      // ---- List: the Kind column has the same icons, its ring from the last test, the tip to the right
      await page.goto(`${w.url}/#connections/sign-ins/stored`);
      await page.waitForSelector('[data-conn-table] [data-conn-row="jira-acme"]');
      const row = await page.$$eval('[data-conn-row] .sico', (xs) => xs.map((x) => [x.closest('tr')!.getAttribute('data-conn-row'), x.getAttribute('data-glyph'), x.getAttribute('data-ring'), x.getAttribute('href'), x.getAttribute('aria-label')]));
      const rb = Object.fromEntries(row.map((r) => [r[0], r.slice(1)]));
      expect(rb['jira-acme']).toEqual(['ticket', 'bad', '#connection/jira-acme', 'Jira · failing: 401 Unauthorized · last check 9m ago']);
      expect(rb['gitea-main']!.slice(0, 2)).toEqual(['branch', 'ok']);
      await page.hover('[data-conn-row="jira-acme"] .sico');
      await page.waitForTimeout(300);
      const lh = await page.evaluate(look('[data-conn-row="jira-acme"] .sico')) as Look;
      expect([lh.tip, lh.mono]).toEqual(['1', 'matrix(1.08, 0, 0, 1.08, 0, 0)']);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'icons-list-1440-dusk-hover.png'), fullPage: false });

      // ---- a 390 px phone: the tips never widen the page
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#connections/reads`);
      await page.reload();
      await page.waitForSelector('[data-conns=open] [data-service="conn:gitea-main"]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.hover(sel('conn:jira-acme'));
      await page.waitForTimeout(300);
      const tb = (await page.locator(`${sel('conn:jira-acme')} .sico-tip`).boundingBox())!;
      expect(tb.x).toBeGreaterThanOrEqual(0);
      expect(tb.x + tb.width).toBeLessThanOrEqual(390);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'icons-390-dusk.png'), fullPage: false });
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
