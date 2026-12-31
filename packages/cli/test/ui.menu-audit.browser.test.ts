/**
 * The menus as a whole (owner 2026-12-29): every address the router knows is
 * reachable from a menu, or is a known old address that lands on one, or a deep link that a page of a menu opens;
 * no two items of the menus lead to the same page; and every screen of a menu draws at 1440 px (the top-level ones
 * at 390 px too) with its title as the menu names it, at most one primary add, nothing wider than the window and no
 * empty state without words. The structure check runs everywhere; the browser part only with
 * DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes a screenshot of each screen (Haze) and
 * menu-audit.json (what was measured on each).
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SYSTEMS, connectHref } from '@devops-operator/core';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
// the page's script (the router, drawPage, and CN_TOKEN_SYS) and every script of the page, parts included
const HTML = readFileSync(join(import.meta.dirname, '../ui/shell.js'), 'utf8');
const UI_JS = readdirSync(join(import.meta.dirname, '../ui')).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(import.meta.dirname, '../ui', f), 'utf8')).join('\n');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

/** The first part of every address the router (drawPage) takes, and how a person gets there. */
const ROUTES: Record<string, { menu: string } | { from: string } | { lands: string }> = {
  // in the top bar
  inbox: { menu: 'top bar: Inbox' }, connections: { menu: 'top bar: Connections' }, knowledge: { menu: 'top bar: Knowledge' }, settings: { menu: 'top bar: Settings' },
  // in the person's menu
  help: { menu: 'person menu: Help (and "?")' },
  // deep links: opened from a page of a menu
  task: { from: 'Inbox → Tasks: a task row' },
  op: { from: 'Settings → Infrastructure → Operators: an operator\'s dashboard' },
  config: { from: 'the editors of a resource, and "+ Add" (#config/new) in the Settings head' },
  connect: { from: 'Connections: + Connect a system (every system a card on one page; #connections/add/other lands there)' },
  connection: { from: 'Connections → All sign-ins: a stored connection (Edit); #connection/new… lands on #connections/add' },
  device: { from: 'a terminal (dop login, dop tui) shows this link to confirm its sign-in' },
  invite: { from: 'Settings → Access → People: the one-time invite link' },
  // old addresses: each lands on its place in a menu
  tasks: { lands: '#inbox/tasks (Tasks → Why tasks fail is #tasks/failures)' }, day: { lands: '#inbox/tasks' }, sources: { lands: '#connections?f=reads' },
  fleet: { lands: 'Settings → Infrastructure' }, chat: { lands: '#inbox' }, health: { lands: '#settings/infrastructure/health' },
  improve: { lands: '#inbox/findings' }, usage: { lands: '#settings/finance/spend' }, pollers: { lands: '#connections/pollers' },
  canvas: { lands: '#inbox (the Canvas is gone)' }, services: { lands: '#connections' }, hyperhands: { lands: '#settings/infrastructure/hyperhands' }, mcp: { lands: '#settings/access/tokens/mcp' },
};
/** The views the router takes, read from drawPage itself (so a new page without a menu place fails here). */
function routerViews(): string[] {
  const at = HTML.indexOf('async function drawPage(');
  const body = HTML.slice(at, HTML.indexOf('\n}\n', at));
  return [...new Set([...body.matchAll(/view === '([a-z-]+)'/g)].map((m) => m[1]!))].sort();
}

describe('the router and the menus', () => {
  it('every address the router takes is in a menu, opened from one, or an old address that lands on one', () => {
    const views = routerViews();
    expect(views.filter((v) => !(v in ROUTES)), 'routes with no menu place: give them one, or list them in ROUTES').toEqual([]);
    expect(Object.keys(ROUTES).filter((v) => !views.includes(v)), 'ROUTES names a view the router no longer takes').toEqual([]);
  });
  it('one connect flow: the page sends a provider where core does (a system that takes a token, else its own form)', () => {
    // the page's own copy of which providers a system takes a new token for (shell.js CN_TOKEN_SYS)
    const m = /const CN_TOKEN_SYS = (\{[^}]*\});/.exec(HTML);
    expect(m, 'CN_TOKEN_SYS in shell.js').not.toBeNull();
    const page = Function(`return ${m![1]}`)() as Record<string, string>;
    expect(page).toEqual(Object.fromEntries(SYSTEMS.filter((x) => x.credential && x.provider).map((x) => [x.provider!, x.id])));
    for (const [p, sys] of Object.entries(page)) expect(connectHref(p)).toBe(`#connect/${sys}?token=${p}`);
    // the old form's addresses are gone from the page: each link goes to Connect a system
    expect(UI_JS.match(/['`"]#connection\/new/g) ?? []).toEqual([]);
    expect(readFileSync(join(import.meta.dirname, '../ui/connect.js'), 'utf8').match(/#connection\/new/g) ?? []).toEqual([]);
  });
});

/** Old addresses (and their query) and where each lands now: a page of a menu. */
const OLD: [string, RegExp][] = [
  ['#tasks', /^#inbox\/tasks(\?|$)/], ['#day', /^#inbox\/tasks(\?|$)/], ['#sources', /^#connections\?f=reads$/], ['#sources/jobs', /^#inbox\/tasks(\?|$)/], ['#inbox/jobs', /^#inbox\/tasks(\?|$)/], ['#inbox/jobs?view=timeline', /^#inbox\/tasks\?view=timeline/], ['#fleet', /^#settings\/infrastructure/],
  ['#chat', /^#inbox$/], ['#health', /^#settings\/infrastructure\/health$/], ['#improve', /^#inbox\/findings/], ['#usage', /^#settings\/finance\/spend$/],
  ['#pollers', /^#connections\/pollers$/], ['#settings/infrastructure/pollers', /^#connections\/pollers$/], ['#settings/pollers', /^#connections\/pollers$/], ['#services', /^#connections$/], ['#hyperhands', /^#settings\/infrastructure\/hyperhands$/], ['#mcp', /^#settings\/access\/tokens\/mcp$/],
  ['#settings/access/connections', /^#connections$/], ['#settings/connections', /^#connections\/audit\/stored$/],
  ['#settings/deleted', /^#settings\/workspace\/deleted$/], ['#connection/new', /^#connections\/add$/], ['#connection/new/gitea', /^#connections\/add\/gitea\?token=gitea$/],
  ['#connection/new/jenkins', /^#connections\/add\/other\/jenkins$/], ['#connections/add/other', /^#connections\/add$/], ['#connection/new/github/gh-bot', /^#connections\/add\/other\/github\/gh-bot$/],
  ['#settings/finance', /^#settings\/finance\/spend$/], ['#canvas', /^#inbox/], ['#nothing-here', /^#inbox/],
];

type Page = import('playwright-core').Page;
interface Measure { screen: string; hash: string; width: number; title: string; want: string; adds: string[]; overflow: number; emptyNoText: number; cramped: string[]; error: string }

describe.runIf(!!PW)('every screen of the menus', () => {
  it('each menu item once, each screen with its title, one add, nothing sideways, at 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-menu-audit-'));
    const token = 'm'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES; delete process.env.DOP_TOKEN;
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    const issues: string[] = [];
    const measured: Measure[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(30_000);
      page.on('pageerror', (e) => errors.push(`${page.url().replace(url, '')}: ${e.message}`));
      await page.goto(`${url}/#settings`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-set-over]');
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      await page.reload();
      await page.waitForSelector('[data-set-over]');

      // ---- the menus: every item, where it leads
      const links = (sel: string) => page.$$eval(sel, (xs) => xs.map((x) => [(x.textContent || '').replace(/\s+/g, ' ').trim(), x.getAttribute('href') || x.getAttribute('data-jobs-view') || x.getAttribute('data-set-item') || ''] as [string, string]));
      const top = await links('.top nav a[href]');
      expect(top.map((x) => x[0].replace(/\d+$/, '').trim())).toEqual(['Inbox', 'Connections', 'Knowledge', 'Settings']);
      const side = await links('[data-settings-side] li:not([hidden]) .sg-i');
      await page.click('[data-user-menu] .um-btn');
      const person = await links('[data-user-panel] a[href]');
      await page.keyboard.press('Escape');
      // a person's menu link that is a shortcut to a Settings page, on purpose (Devices & sessions: a section of People)
      const SHORTCUTS = new Set(['#settings/access/people']);
      const where = new Map<string, string>();
      for (const [menu, items] of [['top bar', top], ['Settings', side.map(([l, h]) => [l, h.startsWith('#') ? h : `#settings/${h}`] as [string, string])], ['person menu', person]] as const) {
        for (const [label, href] of items) {
          if (!href) continue;
          const key = href.replace(/\?.*$/, '');
          const was = where.get(key);
          if (was && !(menu === 'person menu' && SHORTCUTS.has(key))) issues.push(`${key} is in the menus twice: ${was} and ${menu} → ${label}`);
          if (!was) where.set(key, `${menu} → ${label}`);
        }
      }
      // Connections is in the top bar, so Settings lists it no more; its search still finds it, leading there
      expect(side.some(([, h]) => h === '#connections' || h === 'access/connections')).toBe(false);
      await page.fill('[data-settings-search]', 'credentials');
      expect(await page.getAttribute('[data-set-li="access/connections"]:not([hidden]) a', 'href')).toBe('#connections');
      // Pollers is a tab of What dop reads (owner 2026-12-29): the search still finds it, leading there
      await page.fill('[data-settings-search]', 'pollers');
      expect(await page.getAttribute('[data-set-li="infrastructure/pollers"]:not([hidden]) a', 'href')).toBe('#connections/pollers');
      await page.fill('[data-settings-search]', 'theme');
      expect(await page.isVisible('[data-set-li="workspace/appearance"]')).toBe(true);
      await page.fill('[data-settings-search]', '');

      // ---- old addresses land on a page of a menu
      for (const [from, to] of OLD) {
        await page.goto(`${url}/${from}`);
        try { await expect.poll(() => page.evaluate(() => location.hash), { message: from, timeout: 15_000 }).toMatch(to); } catch { issues.push(`${from} landed on ${await page.evaluate(() => location.hash)}`); }
      }

      // ---- every screen of the menus
      await page.goto(`${url}/#settings`);
      await page.waitForSelector('[data-settings-side] [data-set-item]');
      const SET_ITEMS = await page.evaluate(() => {
        // the Settings items as the sidebar lists them, with their labels (data from the page itself)
        return [...document.querySelectorAll('[data-settings-side] li')].map((li) => [li.getAttribute('data-set-li')!, (li.querySelector('.sg-i')!.textContent || '').replace('↗', '').trim(), li.querySelector('a.sg-i') ? 'page' : 'sheet'] as [string, string, string]);
      });
      const SET_SHOWN = await page.$$eval('[data-settings-side] li:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-set-li')!));
      const GROUPS = await page.$$eval('[data-settings-side] [data-set-group] > .sg-gl', (xs) => xs.map((x) => [x.getAttribute('href')!.replace('#settings/', ''), (x.textContent || '').trim()] as [string, string]));
      // the screens: [name, address, what the title says, the element that is there once it is drawn]
      const TOP: [string, string, string, string][] = [
        ['inbox-needs', '#inbox/needs', 'Inbox', '[data-itab=needs][aria-selected=true]'],
        ['inbox-jobs', '#inbox/tasks', 'Inbox', '[data-itab=tasks][aria-selected=true]'],
        ['inbox-jobs-timeline', '#inbox/tasks?view=timeline', 'Inbox', '[data-jobs-view=timeline][aria-pressed=true]'],
        ['inbox-jobs-why-tasks-fail', '#tasks/failures', 'Inbox', '[data-jobs-view=failures][aria-pressed=true]'],
        ['inbox-findings', '#inbox/findings', 'Inbox', '[data-itab=findings][aria-selected=true]'],
        ['connections', '#connections', 'Connections', '[data-cn-view=systems].on'],
        ['connections-audit', '#connections/audit', 'Connections', '[data-cn-view=audit].on'],
        ['connections-reads', '#connections?f=reads', 'Connections', '[data-cn-filter=reads][aria-pressed=true]'],
        ['connections-pollers', '#connections/pollers', 'Connections', '[data-pollers-title]'],
        ['connections-code', '#connections?f=code', 'Connections', '[data-cn-filter=code][aria-pressed=true]'],
        ['connections-add', '#connections/add', 'Connections', '[data-cn-tab=add].on'],
        ['knowledge', '#knowledge', 'Knowledge', '[data-knowledge-tab=map][aria-selected=true]'],
        ['knowledge-tree', '#knowledge/tree', 'Knowledge', '[data-knowledge-tab=tree][aria-selected=true]'],
        ['knowledge-review', '#knowledge/review', 'Knowledge', '[data-knowledge-tab=review][aria-selected=true]'],
        ['knowledge-learned', '#knowledge/learned', 'Knowledge', 'main h1'],
        ['knowledge-transfer', '#knowledge/transfer', 'Knowledge', 'main h1'],
        ['settings', '#settings', 'Settings', '[data-set-over]'],
        ['help', '#help', 'Help', '[data-help-section]'],
      ];
      const screens: [string, string, string, string, boolean][] = [
        ...TOP.map(([n, hsh, t, sel]) => [n, hsh, t, sel, true] as [string, string, string, string, boolean]),
        ...GROUPS.filter(([g]) => SET_SHOWN.filter((x) => x.startsWith(`${g}/`)).length > 1).map(([g, label]) => [`settings-${g}`, `#settings/${g}`, label, `[data-set-intro=${g}]`, false] as [string, string, string, string, boolean]),
        ...SET_ITEMS.filter(([id, , kind]) => kind === 'page' && SET_SHOWN.includes(id)).map(([id, label]) => [`settings-${id.replace('/', '-')}`, `#settings/${id}`, label, `[data-set-page="${id}"] .sg-main`, false] as [string, string, string, string, boolean]),
        ...['permissions', 'test', 'chat'].map((t) => [`settings-access-rules-${t}`, `#settings/access/rules/${t}`, 'Rules & approvals', `[data-page-tab=${t}].on`, false] as [string, string, string, string, boolean]),
      ];
      const measure = async (name: string, hash: string, want: string, width: number): Promise<Measure> => page.evaluate(({ name, hash, want, width }) => {
        const vis = (e: Element) => { const r = (e as HTMLElement).getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
        const txt = (e: Element | null) => (e ? (e.textContent || '').replace(/\s+/g, ' ').trim() : '');
        const title = txt(document.querySelector('[data-set-title]')) || txt(document.querySelector('main h1'));
        // the primary adds of the page: a main (pri) button or link whose words add something
        const adds = [...document.querySelectorAll('main a.btn.pri, main button.btn.pri, main summary.btn.pri')].filter(vis).map(txt).filter((t) => /^\+|^(add|new|connect)\b/i.test(t));
        const emptyNoText = [...document.querySelectorAll('main .empty')].filter((e) => vis(e) && !txt(e)).length;
        // what sticks out of the window sideways (not inside a box of its own that scrolls)
        const overflow = Math.max(0, document.documentElement.scrollWidth - innerWidth);
        const cramped: string[] = [];
        for (const e of document.querySelectorAll('main .phd, main .sg-trow, main .itabs, main [data-cn-views], main .jtop')) {
          if (!vis(e)) continue;
          const r = e.getBoundingClientRect();
          if (r.right > innerWidth + 1) cramped.push(`${e.className}: right edge ${Math.round(r.right)}`);
        }
        return { screen: name, hash, width, title, want, adds, overflow, emptyNoText, cramped, error: txt(document.querySelector('main > .kill')) };
      }, { name, hash, want, width });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width > 400 ? 900 : 844 });
        for (const [name, hash, want, sel, isTop] of screens) {
          if (width === 390 && !isTop) continue;
          await page.goto(`${url}/${hash}`);
          const drawn = await page.waitForSelector(sel, { timeout: 20_000, state: 'attached' }).then(() => true, () => false);
          await page.waitForTimeout(700);
          const m = await measure(name, hash, want, width);
          measured.push(m);
          const at = `${name} @${width}`;
          if (!drawn) issues.push(`${at}: ${sel} never drawn (on ${await page.evaluate(() => location.hash)})`);
          if (m.error) issues.push(`${at}: an error on the page: ${m.error}`);
          // on a phone a Settings item's title row is the page's own; the top-level titles are the menu's names
          if (m.title !== want && !(width === 390 && name === 'settings')) issues.push(`${at}: the title says "${m.title}", the menu "${want}"`);
          if (m.adds.length > 1) issues.push(`${at}: ${m.adds.length} primary adds (${m.adds.join(', ')})`);
          if (m.overflow > 1) issues.push(`${at}: ${m.overflow} px wider than the window`);
          if (m.cramped.length) issues.push(`${at}: out of the window: ${m.cramped.join('; ')}`);
          if (m.emptyNoText) issues.push(`${at}: an empty state without words`);
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}-${width}-haze.png`) });
        }
      }
      // the person's menu and Appearance, as they look
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${url}/#settings/access/people`);
      await page.waitForSelector('[data-set-page="access/people"]');
      await page.click('[data-user-menu] .um-btn');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'person-menu-1440-haze.png') });
      await page.click('[data-user-appearance]');
      await page.waitForSelector('dialog[data-appearance-sheet][open]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'appearance-1440-haze.png') });
      await page.keyboard.press('Escape');
      if (SHOTS) writeFileSync(join(SHOTS, 'menu-audit.json'), JSON.stringify({ top, side, person, measured, issues, errors }, null, 1));
      expect(issues).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 600_000);
});
