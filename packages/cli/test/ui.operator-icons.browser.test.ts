/**
 * Operator icons, glass (owner 2026-12-25; he picked the glass style). On Settings → Infrastructure →
 * Operators every kind has its own strong colour and pictogram on a tile of tinted glass; the icon links to its dashboard;
 * every tile is one height with its bottom lined up; a glass "Dashboard" button at the bottom left and a glass gear at
 * the bottom right that opens its settings (an off operator: its details with the switch). Failing shows a dot on the
 * icon, off a desaturated icon. Pictogram and edges 3:1, words AA, both themes. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes light.png, dark.png, hover-icon.png,
 * hover-dashboard.png, hover-settings.png (1440x900) and phone-390-light.png, phone-390-dark.png.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-op-icons-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

type Tile = { key: string; type: string; health: string; height: number; ftBottom: number; ftInside: boolean; svg: boolean; letters: string; href: string; label: string; dashHref: string; dashText: string; dashLabel: string;
  setHref: string; setLabel: string; setTip: string; glyph: string; glyphOnIcon: number; iconEdge: number; dashEdge: number; setEdge: number; dashGlyph: number; setGlyph: number; dashWord: number; words: string; tipWord: number; dot: string; filter: string };
// every tile: its height, where its buttons end, its icon (pictogram, edge, state) and both buttons (address, edge, glyph, word)
const TILES = `(() => {
  const rgb = (c) => c.match(/[\\d.]+/g).slice(0, 3).map((v) => (c.startsWith('color(srgb') ? Number(v) * 255 : Number(v)));
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; const m = rgb(c); return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };
  const cs = (e, p) => getComputedStyle(e, p);
  return [...document.querySelectorAll('[data-op-tile]')].map((t) => {
    const i = t.querySelector('.opt-h > a[data-op-dashbtn]'), o = i.querySelector('.ob'), d = t.querySelector('.opt-ft > a[data-op-dashctl]'), s = t.querySelector('.opt-ft > a[data-op-setbtn]'), tip = s.querySelector('.opt-tip');
    const tr = t.getBoundingClientRect(), fr = t.querySelector('.opt-ft').getBoundingClientRect(), tb = cs(t).backgroundColor;
    return { key: t.dataset.opTile, type: t.dataset.opType, health: i.dataset.health, height: Math.round(tr.height), ftBottom: Math.round(tr.bottom - fr.bottom), ftInside: fr.left >= tr.left && fr.right <= tr.right,
      svg: !!o.querySelector('svg path.oi-l'), letters: o.dataset.opGlyph, href: i.getAttribute('href'), label: i.getAttribute('aria-label'),
      dashHref: d.getAttribute('href'), dashText: d.textContent, dashLabel: d.getAttribute('aria-label'), setHref: s.getAttribute('href'), setLabel: s.getAttribute('aria-label'), setTip: tip.textContent,
      glyph: cs(o).color, glyphOnIcon: ratio(cs(o).color, cs(o).backgroundColor), iconEdge: ratio(cs(o).borderTopColor, tb), dashEdge: ratio(cs(d).borderTopColor, tb), setEdge: ratio(cs(s).borderTopColor, tb),
      dashGlyph: ratio(cs(d.querySelector('svg')).color, cs(d).backgroundColor), setGlyph: ratio(cs(s.querySelector('svg')).color, cs(s).backgroundColor),
      dashWord: ratio(cs(d.querySelector('.opt-bl')).color, cs(d).backgroundColor), words: cs(d.querySelector('.opt-bl')).color + ' on ' + cs(d).backgroundColor, tipWord: ratio(cs(tip).color, cs(tip).backgroundColor), dot: cs(i, '::after').content, filter: cs(o).filter };
  });
})()`;
const NAME: Record<string, string> = { devops: 'dop', kurwadb: 'KurwaDB' };

describe.runIf(!!PW)('Operator icons: glass, one height, Dashboard and Settings buttons at the bottom', () => {
  it('seven kinds, seven colours; equal heights; both buttons and their addresses; 3:1 and AA both themes; state; hover; focus; 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      const glyphs: Record<string, string[]> = {};
      for (const theme of ['light', 'dark']) {
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        await page.goto(`${w.url}/#settings/infrastructure/operators`);
        await page.reload();
        await page.waitForSelector('[data-op-tile] [data-op-dashbtn] .ob svg');
        await page.mouse.move(0, 0);
        const tiles = await page.evaluate(TILES) as Tile[];
        // the fixture: dop core, its store and the five example operators, healthy, failing and off
        expect(tiles.map((x) => x.type).sort(), theme).toEqual(['alert', 'devops', 'finops', 'kurwadb', 'skt', 'subnet', 'ward']);
        expect(new Set(tiles.filter((x) => x.type !== 'kurwadb').map((x) => x.health)), theme).toEqual(new Set(['ok', 'bad', 'off']));
        // one height for every tile, the buttons at the same place at the bottom of each
        expect(new Set(tiles.map((x) => x.height)).size, `${theme} heights ${tiles.map((x) => x.height)}`).toBe(1);
        expect(new Set(tiles.map((x) => x.ftBottom)).size, `${theme} buttons line up`).toBe(1);
        for (const x of tiles) {
          const at = `${theme} ${x.key}`;
          const name = NAME[x.key] || x.key;
          expect(x.svg, `${at} pictogram`).toBe(true);
          expect(x.letters, `${at} letters kept as data`).toBe(({ devops: 'DO', skt: 'SK', subnet: 'SN', alert: 'AL', finops: 'FO', ward: 'WD', kurwadb: 'KW' } as Record<string, string>)[x.type]);
          const dash = x.type === 'devops' ? '#settings/infrastructure/health' : x.type === 'kurwadb' ? '#op/kurwadb/acme' : `#op/${x.type}/${x.key}`;
          expect([x.href, x.label], `${at} icon link`).toEqual([dash, `Open ${name} dashboard`]);
          expect([x.dashHref, x.dashText, x.dashLabel], `${at} Dashboard button`).toEqual([dash, 'Dashboard', `Open ${name} dashboard`]);
          // settings: dop core → Settings; the store → its block on Health; on → its page's Settings tab; off → its details with the switch
          const set = x.type === 'devops' ? '#settings' : x.type === 'kurwadb' ? '#settings/infrastructure/health/store' : x.health === 'off' ? `#settings/infrastructure/operators/${x.key}` : `#op/${x.type}/${x.key}/settings`;
          expect([x.setHref, x.setLabel, x.setTip], `${at} Settings button`).toEqual([set, `Settings of ${name}`, 'Settings']);
          expect(x.ftInside, `${at} buttons inside the tile`).toBe(true);
          for (const k of ['glyphOnIcon', 'iconEdge', 'dashEdge', 'setEdge', 'dashGlyph', 'setGlyph'] as const) expect(x[k], `${at} ${k}`).toBeGreaterThanOrEqual(3);
          expect(x.dashWord, `${at} Dashboard word ${x.words}`).toBeGreaterThanOrEqual(4.5);
          expect(x.tipWord, `${at} tooltip word`).toBeGreaterThanOrEqual(4.5);
          if (x.health === 'bad' || x.health === 'warn') expect(x.dot, `${at} dot`).not.toBe('none');
          else expect(x.dot, `${at} no dot`).toBe('none');
          if (x.health === 'off') expect(x.filter, `${at} off`).toMatch(/saturate/);
          else expect(x.filter, at).toBe('none');
        }
        expect(new Set(tiles.map((x) => x.glyph)).size, `${theme} one colour per kind`).toBe(tiles.length);
        glyphs[theme] = tiles.map((x) => x.glyph);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `${theme}.png`) });
        // hover: the Dashboard button a stronger tint and edge, the gear its tooltip and the kind's colour, the icon its ring
        const look = (sel: string) => page.$eval(sel, (e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.borderTopColor, (e as HTMLElement).offsetWidth, (e as HTMLElement).offsetHeight]; });
        const dsel = '[data-op-tile=skt-staging] [data-op-dashctl]', ssel = '[data-op-tile=subnet-aws-org] [data-op-setbtn]', isel = '[data-op-tile=skt-staging] [data-op-dashbtn]';
        const before = await look(dsel);
        await page.hover(dsel);
        await page.waitForTimeout(300);
        const hover = await look(dsel);
        expect(hover[0], `${theme} hover fill`).not.toBe(before[0]);
        expect(hover[1], `${theme} hover edge`).not.toBe(before[1]);
        expect(hover.slice(2)).toEqual(before.slice(2));
        if (SHOTS && theme === 'light') await page.screenshot({ path: join(SHOTS, 'hover-dashboard.png') });
        const sBefore = await look(ssel);
        await page.hover(ssel);
        await page.waitForTimeout(300);
        expect(await page.$eval(`${ssel} .opt-tip`, (e) => getComputedStyle(e).opacity), `${theme} tooltip`).toBe('1');
        expect((await look(ssel))[1], `${theme} gear edge`).not.toBe(sBefore[1]);
        if (SHOTS && theme === 'light') await page.screenshot({ path: join(SHOTS, 'hover-settings.png') });
        await page.hover(isel);
        await page.waitForTimeout(300);
        expect(await page.$eval(`${isel} .ob`, (e) => getComputedStyle(e, '::after').opacity), `${theme} icon ring`).toBe('1');
        if (SHOTS && theme === 'light') await page.screenshot({ path: join(SHOTS, 'hover-icon.png') });
        await page.mouse.move(0, 0);
        // the keyboard: a 2 px focus ring on the icon and on both buttons
        for (const sel of [isel, dsel, ssel]) {
          await page.focus(sel);
          await page.keyboard.press('Shift+Tab');
          await page.keyboard.press('Tab');
          expect(await page.evaluate(() => { const s = getComputedStyle(document.activeElement!); return [s.outlineStyle, s.outlineWidth]; }), `${theme} focus ${sel}`).toEqual(['solid', '2px']);
        }
      }
      expect(glyphs.dark).not.toEqual(glyphs.light);
      // an unknown kind: its two letters, no pictogram
      expect(await page.evaluate('(() => { const e = badge("kafka", true); return [e.textContent, !!e.querySelector("svg")]; })()')).toEqual(['KA', false]);
      // the buttons do what they say: Dashboard opens its page, the gear its settings; an off operator's gear its switch
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.click('[data-op-tile=skt-staging] [data-op-dashctl]');
      await page.waitForSelector('[data-op-dash=skt]');
      expect(page.url()).toMatch(/#op\/skt\/skt-staging$/);
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.click('[data-op-tile=skt-staging] [data-op-setbtn]');
      await page.waitForSelector('[data-op-dash=skt] [data-settings-tab].on');
      expect(page.url()).toMatch(/#op\/skt\/skt-staging\/settings$/);
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.click('[data-op-tile=ward-security] [data-op-setbtn]');
      await page.waitForSelector('[data-op-drawer].open');
      expect(page.url()).toMatch(/#settings\/infrastructure\/operators\/ward-security$/);
      expect(await page.locator('[data-op-drawer].open button:has-text("Turn on")').count(), 'its switch').toBeGreaterThan(0);
      await page.keyboard.press('Escape');
      // the same badge elsewhere: Ward's dashboard header has its pictogram in its colour
      await page.goto(`${w.url}/#op/ward/ward-security`);
      await page.waitForSelector('[data-op-dash=ward]');
      expect(await page.$eval('main .ob', (e) => [(e as HTMLElement).dataset.opGlyph, !!e.querySelector('svg')])).toEqual(['WD', true]);
      // a phone: one column, still one height, the buttons inside the tile
      await page.setViewportSize({ width: 390, height: 844 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        await page.goto(`${w.url}/#settings/infrastructure/operators`);
        await page.reload();
        await page.waitForSelector('[data-op-tile] [data-op-setbtn]');
        const tiles = await page.evaluate(TILES) as Tile[];
        expect(new Set(tiles.map((x) => x.height)).size, `390 ${theme} heights`).toBe(1);
        expect(tiles.every((x) => x.ftInside), `390 ${theme} buttons inside`).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth), `390 ${theme} no sideways scroll`).toBeLessThanOrEqual(390);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `phone-390-${theme}.png`) });
      }
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
