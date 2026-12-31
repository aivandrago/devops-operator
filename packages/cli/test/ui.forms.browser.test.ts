/**
 * The "new …" forms in a real browser (owner 2026-12-27): every connection type and template card carries a drawn
 * mark (no letters tile where a mark exists), and a control is as wide as what it holds: numbers short, names and
 * picks small, addresses, tokens and queries wide, the same kind the same width across the connection form, template
 * forms and the resource editor; nothing wider than a phone. And Sources → Found on this machine on a dop without a
 * host helper: the --send command with Copy, a dropped scan.json, the findings with Propose (FAKE home only).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes screenshots (1440 and 390, dusk).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { HOME, SECRET_VALUES, fakeHome } from '../../core/test/discover-fixture.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS ? join(process.env.DOP_SHOTS, 'dop-forms') : undefined;
type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-forms-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { dir, url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}
/** The rendered width of each field's control, by field. */
const widths = (page: Page, sel: string) => page.$$eval(sel, (els) => els.map((e) => {
  const c = e.querySelector('input[type=text],input[type=password],textarea,.dd') as HTMLElement | null;
  return { k: (e as HTMLElement).dataset.fieldbox || (c && c.dataset.field) || '', size: (e as HTMLElement).dataset.size || '', w: c ? Math.round(c.getBoundingClientRect().width) : 0 };
}));
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

describe.runIf(!!PW)('"new …" forms and discover by --send, in the browser', () => {
  it('icons on every type and template; widths by kind on the three forms; discover from a scan sent from the machine', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const shot = async (page: Page, name: string, width: number) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}-${width}.png`), fullPage: true }); };
    try {
      for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
        const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
        page.on('pageerror', (e) => errors.push(e.message));
        await signIn(page, w);
        if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });
        expect(await page.evaluate(() => document.documentElement.dataset.theme ?? 'dark')).not.toBe('light');

        // every system on one page (Connect a system): a drawn mark on each card, the whole text in the tip; the ones
        // stored as a connection open their form, a system with a token step its flow
        await page.goto(`${w.url}/#connections/add/other`);
        await page.waitForFunction(() => location.hash === '#connections/add');
        await page.waitForSelector('[data-provider=jenkins]');
        const tiles = await page.$$eval('[data-connect-card]', (els) => els.map((e) => ({ id: (e as HTMLElement).dataset.connectCard, mark: e.querySelector('.cn-mark')!.getAttribute('data-mark'), svg: !!e.querySelector('.cn-mark svg'), tip: e.querySelector('.cn-pmain')!.getAttribute('title'), href: e.querySelector('.cn-pmain')!.getAttribute('href') })));
        expect(tiles.length).toBeGreaterThan(20);
        expect(tiles.filter((t) => !t.svg).map((t) => t.id)).toEqual([]);
        expect(tiles.filter((t) => t.mark === 'other').map((t) => t.id)).toEqual([]);
        expect(tiles.find((t) => t.id === 'database')!.mark).toBe('database');
        expect(await page.getAttribute('[data-connect-card=jenkins]', 'data-provider')).toBe('jenkins');
        expect(await page.getAttribute('[data-connect-card=gitea]', 'data-connect-system')).toBe('gitea');
        expect(tiles.every((t) => !!t.tip)).toBe(true);
        expect(await fits(page)).toBe(true);
        await shot(page, 'connection-new', width);

        // the connection form: short things short, long things wide
        await page.goto(`${w.url}/#connections/add/other/prometheus`);
        await page.waitForSelector('#connsave');
        const pf = await page.$$eval('.card.form label[data-size]', (els) => els.map((e) => ({ size: (e as HTMLElement).dataset.size, field: (e.querySelector('[data-field]') as HTMLElement).dataset.field, w: Math.round((e.querySelector('[data-field]') as HTMLElement).getBoundingClientRect().width) })));
        const by = (f: string) => pf.find((x) => x.field === f)!;
        expect([by('maxRange').size, by('perMinute').size, by('name').size, by('user').size, by('url').size, by('token').size, by('password').size, by('ca').size]).toEqual(['xs', 'xs', 's', 's', 'l', 'l', 'm', 'full']);
        expect(await fits(page)).toBe(true);
        if (width === 1440) {
          expect(by('maxRange').w).toBeLessThan(150);
          expect(by('maxRange').w).toBe(by('perMinute').w);
          expect(by('name').w).toBe(by('user').w);
          expect(by('name').w).toBeLessThan(by('password').w);
          expect(by('password').w).toBeLessThan(by('url').w);
          expect(by('url').w).toBe(by('token').w);
          expect(by('url').w).toBe(by('ca').w);
        } else for (const x of pf) expect(x.w).toBeLessThanOrEqual(width);
        await shot(page, 'connection-new-prometheus', width);

        // a template: its mark in the header; name and refs one small width, lists one medium width
        await page.goto(`${w.url}/#config/new/t/intake-linear`);
        await page.waitForSelector('#tplform [data-fieldbox=coordinator]');
        expect(await page.getAttribute('[data-tpl-icon] .mono', 'data-glyph')).toBe('issue');
        const lf = await widths(page, '#tplform [data-fieldbox]');
        const l = (k: string) => lf.find((x) => x.k === k)!;
        expect([l('name').size, l('teams').size, l('labels').size, l('credential').size, l('coordinator').size]).toEqual(['s', 'm', 'm', 's', 's']);
        if (width === 1440) {
          expect(l('name').w).toBe(l('coordinator').w);
          expect(l('credential').w).toBe(l('coordinator').w);
          expect(l('teams').w).toBe(l('labels').w);
          expect(l('name').w).toBeLessThan(l('teams').w);
        }
        expect(await fits(page)).toBe(true);
        await shot(page, 'config-new-intake-linear', width);

        // another template: the JQL and the address wide, the same width as a wide connection field
        await page.goto(`${w.url}/#config/new/t/intake-jira`);
        await page.waitForSelector('#tplform [data-fieldbox=jql]');
        const jf = await widths(page, '#tplform [data-fieldbox]');
        const j = (k: string) => jf.find((x) => x.k === k)!;
        expect([j('site').size, j('jql').size, j('name').size]).toEqual(['l', 'l', 's']);
        if (width === 1440) { expect(j('jql').w).toBe(by('url').w); expect(j('name').w).toBe(l('name').w); }

        // the template gallery: a mark on every card
        for (const area of ['tickets', 'connect', 'skill']) {
          await page.goto(`${w.url}/#config/new/for/${area}`);
          await page.waitForSelector('[data-template]', { state: 'attached' });
          expect(await page.$$eval('[data-template], [data-blank]', (els) => els.filter((e) => !e.querySelector('.mono svg')).length)).toBe(0);
        }
        expect(await page.getAttribute('[data-blank] .mono', 'data-glyph')).toBe('agent');
        if (width === 1440) await shot(page, 'config-new-gallery', width);

        // the resource editor: numbers short, picks small, the same rule
        await page.goto(`${w.url}/#config/new/blank/Policy`);
        await page.waitForSelector('[data-fieldbox="metadata.name"]');
        await page.evaluate(() => { const d = document.querySelector('details.more') as HTMLDetailsElement | null; if (d) d.open = true; });
        const rf = await widths(page, '[data-fieldbox]');
        const r = (k: string) => rf.find((x) => x.k === k)!;
        expect([r('metadata.name').size, r('autonomy').size, r('budgets.usdPerTask').size, r('wip').size, r('approvers.W1').size]).toEqual(['s', 's', 'xs', 'xs', 'm']);
        if (width === 1440) { expect(r('metadata.name').w).toBe(l('name').w); expect(r('budgets.usdPerTask').w).toBe(by('maxRange').w); expect(r('approvers.W1').w).toBe(l('teams').w); }
        expect(await fits(page)).toBe(true);
        await page.close();
      }

      // discover on a dop without a host helper: nothing suggested (Add starts with the catalogue; the scan block is gone,
      // owner 2026-12-30); a scan sent through the API (as dop discover --send does): the findings, Propose
      const root = join(w.dir, 'host');
      fakeHome(root);
      const out: string[] = [];
      expect(await run(['discover', '--json', '--root', root, '--home', HOME], { out: (s) => out.push(s), err: () => undefined })).toBe(0);
      const file = join(w.dir, 'scan.json');
      writeFileSync(file, out.join('\n'));
      for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
        const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
        page.on('pageerror', (e) => errors.push(e.message));
        await signIn(page, w);
        if (SHOTS) await page.addStyleTag({ content: '#toast{display:none!important}' });
        await page.goto(`${w.url}/#sources/discover`);
        await page.waitForSelector('[data-cn-catalogue]');
        expect(await page.locator('[data-cn-suggested], [data-disc-upload], [data-disc-cmd]').count()).toBe(0);
        expect(await fits(page)).toBe(true);
        await shot(page, 'sources-discover', width);
        const up = await page.request.post(`${w.url}/api/discover/upload`, { data: { scan: JSON.parse(readFileSync(file, 'utf8')) }, headers: { 'X-DOP': '1' } });
        expect(up.status()).toBe(200);
        await page.reload();
        await page.waitForSelector('[data-cn-suggested] [data-disc-finding="aws:profile:prod-admin"]', { state: 'attached' });
        expect(await page.locator('[data-disc-again]').count()).toBe(0);
        expect(await page.locator('[data-disc-forget]').count()).toBe(1);
        expect(await page.locator('[data-disc-mem-off]').count()).toBe(1);
        expect(await page.locator('[data-disc-hostonly]').count()).toBeGreaterThan(0);
        expect(await page.locator('[data-disc-finding="aws:profile:prod-read"] [data-disc-row-hostonly]').count()).toBe(1);
        const t = await page.content();
        for (const v of SECRET_VALUES) expect(t.includes(v), `a secret on the page (${v.slice(0, 8)}…)`).toBe(false);
        expect(await fits(page)).toBe(true);
        await shot(page, 'sources-discover-sent', width);
        if (width === 1440) {
          // Propose: the default picks (no host-only credential among them) become proposals that wait
          await page.click('[data-disc-propose]');
          await page.waitForFunction(() => document.querySelector('[data-disc-summary]')?.textContent?.includes('compared with'));
          await page.click('[data-disc-forget]');
          await page.waitForSelector('[data-cn-suggested]', { state: 'detached' });
        }
        await page.close();
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 240_000);
});
