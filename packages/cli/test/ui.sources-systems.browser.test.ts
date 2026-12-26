/**
 * Sources → Systems (owner 2026-12-22) in a
 * real browser: one section, one card per outside system with how dop signs in and whether that works (Test
 * connection), and under it what dop uses it for: tickets from (the intake's feed row with its switch, 24 h of volume
 * and the hour of the last one), code access (the agents and playbooks a credential is given to), tools, operators
 * read through it, the model. A failing intake makes its card red; a stored connection nothing uses says so and
 * offers removal; "+ Add" on a card opens the editor with a draft through the same connection; "+ Add a system" is a
 * connection first. Folded: the cards with tickets or trouble stay; the old anchors (#sources/connections,
 * #sources/tickets, #settings/services) land here; the raw lists in Settings link both ways. Contrast in both themes,
 * a 390 px phone. /api/services and /api/connections are stubbed with sample data in the shape core sends; the intakes
 * and the catalogue are the real examples. With DOP_SHOTS=<dir> it writes the previews.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-sys-'));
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

const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim() && !e.closest('.off')).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return { r: Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100, t: e.className + ' ' + e.textContent.slice(0, 30) }; });
})()`;

describe.runIf(!!PW)('Sources: Systems, the connections and the tickets as one card per system', () => {
  it('cards, uses, failing intake, unused, + Add, fold, anchors, raw lists both ways, contrast, 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.route('**/api/services', (r) => r.fulfill({ json: SERVICES }));
      await page.route('**/api/connections', (r) => r.fulfill({ json: CONNS }));
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.removeItem('dop-conns-open'); });
      await page.goto(`${w.url}/#sources`);
      await page.reload();
      await page.waitForSelector('[data-blk=services] [data-service="conn:jira-acme"]');

      // ---- one section: no Connections block and no Tickets and chats block beside it
      expect(await page.locator('[data-blk=feeds]').count()).toBe(0);
      expect(await page.locator('section.blk[data-blk=services]').count()).toBe(1);
      expect(await page.textContent('#systems')).toMatch(/^Systems \(8\) · 2 ticket intakes$/);
      expect(await page.locator('h2:has-text("Connections ("), h3:has-text("Tickets and chats")').count()).toBe(0);

      // ---- folded: the cards with tickets or trouble stay, the rest wait behind Show all
      expect(await page.getAttribute('#connlist', 'data-conns')).toBe('folded');
      const shown = await page.$$eval('[data-service]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-service')));
      expect(shown).toEqual(['conn:jira-acme', 'conn:slack-bot']);
      expect(await page.textContent('[data-conns-toggle]')).toBe('Show all (8)');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-1440-dusk-folded.png'), fullPage: true });
      await page.click('[data-conns-toggle]');
      await page.waitForSelector('[data-conns=open]');
      // the cards with tickets first, then by state (trouble first), then by name
      expect(await page.$$eval('[data-service]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-service')))).toEqual(
        ['conn:jira-acme', 'conn:slack-bot', 'conn:old-linear', 'keychain:ssh', 'conn:claude', 'conn:gitea-main', 'conn:gh-app-key', 'cluster']);

      // ---- a failing intake: its card is red and says which tickets are not read; the feed row with its switch is on it
      const jira = '[data-service="conn:jira-acme"]';
      expect(await page.getAttribute(jira, 'class')).toContain('bad');
      expect(await page.getAttribute(jira, 'data-tickets-failing')).toBe('1');
      expect(await page.textContent(`${jira} [data-tickets-error]`)).toContain('Tickets from platform-jira are not read: 401 Unauthorized: the token was revoked');
      // the reason once (the red line), and the fix right there
      expect(await page.locator(`${jira} .reason`).count()).toBe(0);
      expect(await page.getAttribute(`${jira} [data-tickets-error] [data-fix-conn]`, 'href')).toBe('#connection/jira-acme');
      expect(await page.textContent(`${jira} [data-fix-conn]`)).toBe('Replace token');
      expect(await page.locator(`${jira} [data-use=tickets] [data-feed="Intake/platform-jira"]`).count()).toBe(1);
      // one line per intake: name · state · today · last, the switch and ›; no poller chip, no box in the box
      const jl = `${jira} [data-feed="Intake/platform-jira"]`;
      expect(await page.getAttribute(`${jl} [data-feed-head]`, 'title')).toContain('Jira · project = PLAT');
      expect(await page.textContent(`${jl} [data-feed-line]`)).toMatch(/^\d+ tickets? today · last (—|\d\d:\d\d–\d\d:\d\d)$/);
      expect(await page.locator(`${jl} [data-feed-head] [data-poller-zero], ${jira} [data-spark]`).count()).toBe(0);
      expect(await page.locator(`${jl} [data-sw-quick]`).count()).toBe(1);
      expect(await page.locator(`${jira} [data-test-conn=jira-acme]`).count()).toBe(1);
      expect(await page.textContent(`${jira} [data-test-conn]`)).toBe('Test connection');
      await page.click(`${jira} [data-feed="Intake/platform-jira"] [data-feed-head]`);
      expect(await page.isVisible(`${jira} [data-feed="Intake/platform-jira"] button[data-sw]`)).toBe(true);
      // the flow of 24 h: a number, never invented
      expect(await page.textContent('[data-service="conn:slack-bot"] [data-feed-line]')).toMatch(/^\d+ \w+ today · last /);

      // ---- code access: the agents and playbooks a credential is given to, from the specs, each a link
      const gh = '[data-service="conn:gh-app-key"]';
      expect(Number(await page.getAttribute(`${gh} [data-use=code] [data-code-users]`, 'data-code-users'))).toBeGreaterThanOrEqual(3);
      const users = await page.$$eval(`${gh} [data-code-users] a`, (xs) => xs.map((x) => x.textContent));
      expect(users).toEqual(expect.arrayContaining(['Agent ci-fixer', 'Agent task-default', 'Agent terraform-specialist']));
      expect(await page.textContent(`[data-service="conn:gitea-main"] [data-code-users]`)).toBe('no agent or playbook has it yet');
      // tools with their tiers and who has them; operators read through a system link to their tile; the model
      expect(await page.locator('[data-service=cluster] [data-use=tools] .tier').count()).toBe(4);
      expect(await page.getAttribute('[data-service=cluster] [data-use=operators] [data-op-link=skt-staging]', 'href')).toBe('#settings/infrastructure/operators/skt-staging');
      expect(await page.locator('[data-service="conn:claude"] [data-use=model] [data-item="ModelConfig/default"]').count()).toBe(1);

      // ---- a stored connection nothing uses: says so, and where to remove it
      const lin = '[data-service="conn:old-linear"]';
      expect(await page.getAttribute(lin, 'data-system-unused')).toBe('');
      expect((await page.textContent(`${lin} [data-not-used]`))!.replace(/\s+/g, ' ').trim()).toBe('Unused · Remove · + Add a use');
      expect(await page.getAttribute(`${lin} [data-remove-conn]`, 'href')).toBe('#connection/old-linear');
      await page.click(`${lin} [data-add-use]`);
      await page.waitForSelector(`${lin} [data-sys-add][open]`);
      expect(await page.locator('[data-system-unused]').count()).toBe(1);

      // ---- + Add on a card: another use through the same connection, straight into the editor with a draft
      const gt = '[data-service="conn:gitea-main"]';
      await page.click(`${gt} [data-sys-add] > summary`);
      expect(await page.$$eval(`${gt} [data-sys-use]`, (xs) => xs.map((x) => x.getAttribute('data-sys-use')))).toEqual(['tickets', 'code', 'tools']);
      expect(await page.textContent(`${gt} [data-sys-use=tickets] small`)).toBe('through gitea-main, nothing to enter again');
      expect(await page.$$eval(`${lin} [data-sys-use]`, (xs) => xs.map((x) => x.getAttribute('data-sys-use')))).toEqual(['tickets']);
      expect(await page.getAttribute('[data-add-system]', 'href')).toBe('#connection/new');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-1440-dusk-add.png'), fullPage: false });
      await page.click(`${gt} [data-sys-use=tickets]`);
      await page.waitForSelector('#edyaml');
      const y = await page.inputValue('#edyaml');
      expect(y).toContain('kind: Intake');
      expect(y).toContain('type: gitea');
      expect(y).toContain('credential: gitea-bot');

      // ---- the old addresses land on the systems, opened
      await page.goto(`${w.url}/#sources/connections`);
      await page.waitForSelector('[data-conns=open]');
      expect(await page.evaluate(() => Math.round(document.getElementById('systems')!.getBoundingClientRect().top))).toBeLessThan(200);
      await page.goto(`${w.url}/#sources/tickets`);
      await page.waitForSelector('[data-service="conn:jira-acme"]');
      await page.goto(`${w.url}/#settings/services`);
      await page.waitForFunction(() => location.hash === '#sources/systems');
      await page.waitForSelector('[data-conns=open]');

      // ---- the raw lists, both ways
      expect(await page.getAttribute('[data-raw-conns]', 'href')).toBe('#sources/systems?view=list');
      expect(await page.getAttribute('[data-raw-creds]', 'href')).toBe('#settings/access/credentials');
      await page.goto(`${w.url}/#settings/access/credentials`);
      await page.waitForSelector('[data-systems-link]');
      expect(await page.getAttribute('[data-systems-link]', 'href')).toBe('#sources/systems');

      // ---- Cards | List (owner 2026-12-22): Settings → Connections lives here; its old addresses land on the List
      await page.goto(`${w.url}/#sources/systems`);
      await page.waitForSelector('[data-service="conn:gh-app-key"] [data-sys-signin=gh-app]', { state: 'attached' });
      expect(await page.getAttribute('[data-service="conn:gh-app-key"] [data-sys-signin=gh-app]', 'href')).toBe('#config/Credential/gh-app');
      for (const old of ['#settings/infrastructure/connections', '#settings/connections']) {
        await page.goto(`${w.url}/${old}`);
        await page.waitForFunction(() => location.hash === '#sources/systems?view=list');
      }
      // the List of the last address: a draw of the address before it (on its way when the address moved on) may show
      // the list under the old menu item for a moment, then the page is drawn again
      await expect.poll(() => page.getAttribute('nav a.on', 'href')).toBe('#sources');
      await page.waitForSelector('[data-conn-table] tr[data-conn]');
      expect(await page.getAttribute('[data-sys-view=list]', 'aria-pressed')).toBe('true');
      expect(await page.locator('[data-service]').count()).toBe(0);
      expect(await page.$$eval('[data-conn-table] thead th', (xs) => xs.map((x) => x.textContent))).toEqual(['Name', 'Kind', 'Address', 'Credential', 'Status', 'Last check', 'Used by', '']);
      expect(await page.$$eval('[data-conn-table] tr[data-conn]', (xs) => xs.map((x) => x.getAttribute('data-conn')))).toEqual(CONNS.connections.map((c) => c.name));
      expect(await page.textContent('[data-conn=gitea-main] td.addr')).toBe('https://git.example.com');
      expect(await page.textContent('[data-conn=jira-acme]')).toContain('test failed');
      // Used by is what the card of the same system shows (owner 2026-12-22: the List read core's own list before)
      expect(await page.textContent('[data-conn=gitea-main] [data-conn-used]')).toBe('Credential gitea-bot, Tools gitea');
      expect(await page.textContent('[data-conn=claude] [data-conn-used]')).toBe('Model default');
      expect(await page.textContent('[data-conn=gh-app-key] [data-conn-used]')).toMatch(/^Credential gh-app → Agent ci-fixer, /);
      expect(await page.textContent('[data-conn=old-linear] [data-conn-used]')).toBe('not used yet');
      for (const sv of SERVICES.services.filter((x) => x.connection)) {
        const want = sv.items.length ? String(sv.items.length) : '0';
        expect([sv.id, await page.getAttribute(`[data-conn="${sv.connection!.name}"] [data-conn-used]`, 'data-conn-used')]).toEqual([sv.id, want]);
      }
      // one add button, top right: on Sources → Systems it is "+ Add connection" (owner 2026-12-26: contextual); the page's links are one line
      expect(await page.locator('[data-add-source]').count()).toBe(0);
      expect(await page.textContent('.phd [data-add="#connection/new"]')).toBe('+ Add connection');
      expect(await page.locator('main .btn:has-text("+ Add a system"), main .btn:has-text("+ Connect a service")').count()).toBe(0);
      expect(await page.textContent('[data-sources-more]')).toBe('Agents · Pollers · Credential checks · Hyperhands service · MCP access');
      for (const c of CONNS.connections) {
        expect(await page.getAttribute(`[data-conn="${c.name}"] [data-conn-edit]`, 'href')).toBe(`#connection/${c.name}`);
        expect(await page.locator(`[data-conn="${c.name}"] [data-conn-test]`).count()).toBe(1);
        expect(await page.locator(`[data-conn="${c.name}"] [data-conn-del]`).count()).toBe(1);
      }
      expect(await page.getAttribute('#connnew', 'href')).toBe('#connection/new');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-list-1440-dusk.png'), fullPage: true });
      await page.click('[data-sys-view=cards]');
      await page.waitForFunction(() => location.hash === '#sources/systems?view=cards');
      await page.waitForSelector('[data-service="conn:gitea-main"]');
      expect(await page.locator('[data-conn-table]').count()).toBe(0);
      // Settings → Infrastructure has no Connections item
      await page.goto(`${w.url}/#settings/infrastructure`);
      await page.waitForSelector('[data-set-intro=infrastructure]');
      expect(await page.locator('[data-set-item="infrastructure/connections"], [data-set-card="infrastructure/connections"]').count()).toBe(0);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-settings-infrastructure-1440-dusk.png'), fullPage: false });

      // ---- contrast, both themes: body text 7:1, the small labels AA
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.goto(`${w.url}/#sources/systems`);
        await page.reload();
        await page.waitForSelector('[data-conns=open] [data-service="conn:gitea-main"]');
        const body = await page.evaluate(contrastOf('.sys .ti, .sys .reason, .sys .unused, .sys li .key, .sys .tixhd .key')) as { r: number; t: string }[];
        expect(body.length).toBeGreaterThan(10);
        for (const x of body) expect(x.r, `${theme}: ${x.t}`).toBeGreaterThanOrEqual(7);
        const small = await page.evaluate(contrastOf('.sys .muted, .sys .use h4, .sys .kd, .sys .tier, .sys .ferr, .sys .tixhd .fline')) as { r: number; t: string }[];
        for (const x of small) expect(x.r, `${theme}: ${x.t}`).toBeGreaterThanOrEqual(4.5);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `new-1440-${theme === 'dark' ? 'dusk' : 'day'}.png`), fullPage: true });
      }

      // ---- a 390 px phone: one column, nothing wider than the screen
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#sources/systems`);
      await page.reload();
      await page.waitForSelector('[data-conns=open] [data-service="conn:gitea-main"]');
      const xs = await page.$$eval('[data-service]:not([hidden])', (els) => els.map((x) => Math.round(x.getBoundingClientRect().x)));
      expect(new Set(xs).size).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-390-dusk.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
