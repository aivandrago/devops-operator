/**
 * The Knowledge sphere in the Orbit look (owner 2026-12-27) in a real browser: it draws on a soft background in the
 * theme's colours, hover lights the path up to the company, a click selects, pulses run (at most 150, only while the
 * map is on screen and the tab in front), reduced motion keeps no drawing loop, a theme switch redraws with the new
 * colours, and the labels keep AA contrast on the background in every theme and skin. Sample data only, a real serve.
 * With DOP_SHOTS=<dir> (and DOP_SHOT_PREFIX) it also takes screenshots of the map in Haze, Day, Dusk and Night.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const unit = (name: string, level: string, title: string, parent?: string) => `${H('OrgUnit', name)}spec: { level: ${level}, title: ${title}${parent ? `, parent: ${parent}` : ''} }`;
const svc = (name: string, title: string, team: string, extra = '') => `${H('Service', name)}spec:\n  title: ${title}\n  team: ${team}\n${extra}`;

/** A served profile with the knowledge tree `docs` (YAML documents) and a few facts (some to review). */
async function demo(docs: string[], facts: [string, string, boolean?][] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-orbit-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'knowledge.yaml'), docs.join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out.join('').split('\n')[0]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  for (const [node, text, proposed] of facts) k.addFact({ node, text, status: proposed ? 'proposed' : 'confirmed', source: proposed ? { kind: 'agent', by: 'terraform-specialist' } : { kind: 'person', by: 'anna' } });
  st.close();
  const ac = new AbortController();
  let port = 0;
  await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { port, token, ac };
}

/** The demo tree of the other map tests: a company, 2 departments, 5 teams, 11 services. */
const SMALL = [
  unit('acme-co', 'company', 'Acme'),
  unit('platform', 'department', 'Platform', 'acme-co'), unit('product', 'department', 'Product', 'acme-co'),
  unit('payments', 'team', 'Payments', 'platform'), unit('infra', 'team', 'Infrastructure', 'platform'), unit('data', 'team', 'Data', 'platform'),
  unit('storefront', 'team', 'Storefront', 'product'), unit('mobile', 'team', 'Mobile', 'product'),
  svc('billing', 'Billing API', 'payments', '  dependsOn: [ledger, gateway]\n'), svc('ledger', 'Ledger', 'payments'), svc('fraud', 'Fraud checks', 'payments', '  dependsOn: [ledger]\n'),
  svc('gateway', 'API gateway', 'infra'), svc('k8s', 'Kubernetes platform', 'infra'), svc('postgres', 'Postgres', 'data', '  dependsOn: [k8s]\n'), svc('events', 'Event bus', 'data'),
  svc('shop', 'Shop', 'storefront', '  dependsOn: [billing, search]\n'), svc('search', 'Search', 'storefront'), svc('ios', 'iOS app', 'mobile'), svc('android', 'Android app', 'mobile'),
];
const SMALL_FACTS: [string, string, boolean?][] = [
  ['org:acme-co', 'Every prod change needs a ticket and an approval.'], ['service:billing', 'Billing deploys only through Argo CD.'], ['service:billing', 'Billing restarts one replica at a time.'],
  ['service:billing', 'The billing node group takes ten minutes to roll.', true], ['service:ledger', 'Ledger migrations run on Sundays.'], ['service:k8s', 'Clusters are upgraded one minor version at a time.'],
  ['service:postgres', 'Postgres backups run nightly at 02:00.'], ['service:shop', 'The shop caches prices for five minutes.'], ['service:events', 'Topics are created by a pull request.'],
];
/** An open question of a task on Search: a red pulse there. */
const GAPS = { open: 1, total: 1, nodes: [{ node: 'service:search', where: 'Search', open: 1, asked: 1 }] };

const CV = '[data-knowledge-map] canvas';
type Cv = HTMLCanvasElement & { kmapFrames?: number; kmapAt(id: string): { x: number; y: number; z: number } | null; kmapLook(): Look };
type Look = { mid: string; edge: string; shade: string; ink: string; ink2: string; dark: boolean; labelAlpha: number };
const frames = (p: Page) => p.evaluate((s) => (document.querySelector(s) as Cv).kmapFrames || 0, CV);
const at = (p: Page, id: string) => p.evaluate(([s, i]) => { const c = document.querySelector(s!) as Cv; const q = c.kmapAt(i!); const r = c.getBoundingClientRect(); return q ? { x: r.left + q.x, y: r.top + q.y, z: q.z } : null; }, [CV, id]);
const drawn = (p: Page, n: number) => p.waitForFunction(([s, m]) => Number(document.querySelector(s as string)?.getAttribute('data-drawn') ?? 0) >= (m as number), [CV, n]);

async function signIn(b: Browser, port: number, token: string, o: { reduce?: boolean; width?: number; height?: number } = {}) {
  const page = await b.newPage({ viewport: { width: o.width ?? 1360, height: o.height ?? 900 }, reducedMotion: o.reduce ? 'reduce' : 'no-preference' });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401|403|404)/.test(m.text())) errors.push(m.text()); });
  await page.route('**/api/knowledge/gaps', (r) => r.fulfill({ json: GAPS }));
  await page.goto(`http://127.0.0.1:${port}/#knowledge/map`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector(CV);
  return { page, errors };
}

/** WCAG 2 contrast of two colours (#rgb, #rrggbb, rgb(), rgba()). */
function rgb(c: string): [number, number, number] {
  const s = c.trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return [...m[1]!].map((x) => parseInt(x + x, 16)) as [number, number, number];
  m = /^#([0-9a-f]{6})/i.exec(s);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1]!.slice(i, i + 2), 16)) as [number, number, number];
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  throw new Error(`not a colour: ${c}`);
}
const lum = (c: [number, number, number]) => { const v = c.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!; };
const contrast = (a: [number, number, number], b: [number, number, number]) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const blend = (fg: [number, number, number], bg: [number, number, number], a: number) => fg.map((v, i) => v * a + bg[i]! * (1 - a)) as [number, number, number];

describe.runIf(!!PW)('the Knowledge sphere, Orbit look', () => {
  it('draws on its background, hover lights the path, a click selects, reduced motion keeps no loop, theme switch, contrast in every theme', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const { port, token, ac } = await demo(SMALL, SMALL_FACTS);
    const b = await chromium.launch();
    try {
      // ---- reduced motion: no turning, no pulses, no drawing loop; a drag still redraws
      const { page, errors } = await signIn(b, port, token, { reduce: true });
      expect(await page.getAttribute('[data-kmap-shape=sphere]', 'aria-pressed')).toBe('true');
      await drawn(page, 19);
      await page.$eval(CV, (c) => c.scrollIntoView({ block: 'center' }));
      // the background is painted (not the bare panel): its outer colour is the page colour of the theme
      const look = await page.evaluate((s) => (document.querySelector(s) as Cv).kmapLook(), CV);
      expect(look.edge.toLowerCase()).toBe((await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim())).toLowerCase());
      const px = await page.evaluate((s) => { const c = document.querySelector(s) as HTMLCanvasElement; const d = c.getContext('2d')!.getImageData(2, 2, 1, 1).data; return d[3]; }, CV);
      expect(px).toBe(255);
      expect(await page.getAttribute(CV, 'data-pulses')).toBe('0');
      // the legend names the news rings: facts to review, an open question
      await page.waitForSelector('[data-kmap-legend-review]');
      await page.waitForSelector('[data-kmap-legend-gap]');
      await page.waitForTimeout(600);
      const f0 = await frames(page);
      await page.waitForTimeout(1200);
      expect((await frames(page)) - f0).toBeLessThanOrEqual(1);
      const top = (await at(page, 'org:acme-co'))!;
      const before = (await at(page, 'service:billing'))!;
      const cvBox = (await page.locator(CV).boundingBox())!;
      await page.mouse.move(cvBox.x + 60, cvBox.y + cvBox.height - 60); await page.mouse.down();
      await page.mouse.move(cvBox.x + 200, cvBox.y + cvBox.height - 40, { steps: 6 }); await page.mouse.up();
      await expect.poll(async () => { const a = (await at(page, 'service:billing'))!; return Math.hypot(a.x - before.x, a.y - before.y); }, { timeout: 4000 }).toBeGreaterThan(20);
      expect((await frames(page)) - f0).toBeGreaterThan(1);
      await page.waitForTimeout(400);
      const f1 = await frames(page);
      await page.waitForTimeout(800);
      expect((await frames(page)) - f1).toBeLessThanOrEqual(1); // no inertia, no loop after the drag
      expect(top).not.toBeNull();
      // ---- selecting Billing from the list brings it to the front and lights its path up to the company
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Billing API")');
      const PATH = 'org:acme-co>org:platform>org:payments>service:billing';
      await page.waitForFunction(([s, p]) => document.querySelector(s!)?.getAttribute('data-lit') === p, [CV, PATH]);
      // let go (Escape on the map): nothing lit; then hovering Billing lights the same path and shows it as text
      await page.focus(CV);
      await page.keyboard.press('Escape');
      await page.waitForFunction((s) => document.querySelector(s)?.getAttribute('data-lit') === '', CV);
      const bill = (await at(page, 'service:billing'))!;
      expect(bill.z).toBeGreaterThan(0.5);
      await page.mouse.move(bill.x, bill.y);
      await page.waitForFunction(([s, p]) => document.querySelector(s!)?.getAttribute('data-lit') === p, [CV, PATH]);
      expect(await page.textContent('.fmap-tip')).toContain('Acme › Platform › Payments › Billing API');
      await page.mouse.move(cvBox.x + 5, cvBox.y + 5);
      await page.waitForFunction((s) => document.querySelector(s)?.getAttribute('data-lit') === '', CV);
      // a click on the node selects it, as before: the list button pressed, its card open
      await page.mouse.click(bill.x, bill.y);
      await page.waitForSelector('[data-kmap-node="service:billing"][aria-pressed=true]');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Billing API")');
      // ---- a theme switch redraws at once in the new theme's colours (its accent on the tree's arcs)
      await page.evaluate(() => {
        const w = window as unknown as { strokes: string[] };
        w.strokes = [];
        const st = CanvasRenderingContext2D.prototype.stroke;
        CanvasRenderingContext2D.prototype.stroke = function (...a: Parameters<typeof st>) { w.strokes.push(String(this.strokeStyle)); return st.apply(this, a); };
      });
      for (const [theme, pri] of [['slate', '#8fd0d6'], ['paper', '#6d3a10'], ['haze', '#0e4a53']]) {
        await page.evaluate((t) => { (window as unknown as { strokes: string[] }).strokes = []; (window as unknown as { applyTheme(v: string): void }).applyTheme(t); }, theme);
        await page.waitForFunction((c) => (window as unknown as { strokes: string[] }).strokes.includes(c), pri, { timeout: 5_000 });
      }
      // ---- the labels' contrast on the background (its middle and its edge, and at the faintest label alpha), every theme
      const low: string[] = [];
      for (const theme of ['haze', 'light', 'dark', 'slate', 'night', 'neon', 'forest', 'plum', 'paper']) {
        await page.evaluate((t) => (window as unknown as { applyTheme(v: string): void }).applyTheme(t), theme);
        await page.waitForFunction((s) => { const c = document.querySelector(s) as Cv; return c.kmapLook().edge.toLowerCase() === getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().toLowerCase(); }, CV);
        const l = await page.evaluate((s) => (document.querySelector(s) as Cv).kmapLook(), CV);
        for (const bg of [l.mid, l.edge, l.shade]) for (const ink of [l.ink, l.ink2]) {
          const back = rgb(bg);
          for (const a of [1, l.labelAlpha]) { const c = contrast(blend(rgb(ink), back, a), back); if (c < 4.5) low.push(`${theme}: ${ink} on ${bg} at ${a} = ${c.toFixed(2)}`); }
        }
      }
      expect(low, low.join(' | ')).toEqual([]);
      await page.evaluate(() => (window as unknown as { applyTheme(v: string): void }).applyTheme('haze'));
      expect(errors, errors.join(' | ')).toEqual([]);
      await page.close();

      // ---- motion allowed: pulses run and the loop draws; off screen or a hidden tab, it stops; back, it runs again
      const m = await signIn(b, port, token);
      await drawn(m.page, 19);
      await m.page.$eval(CV, (c) => c.scrollIntoView({ block: 'center' }));
      await expect.poll(async () => Number(await m.page.getAttribute(CV, 'data-pulses')), { timeout: 4000 }).toBeGreaterThan(0);
      const g0 = await frames(m.page);
      await m.page.waitForTimeout(1000);
      expect((await frames(m.page)) - g0).toBeGreaterThan(10);
      await m.page.$eval(CV, (c) => { (c as HTMLElement).style.transform = 'translateY(-100000px)'; });
      await m.page.waitForTimeout(500);
      const g1 = await frames(m.page);
      await m.page.waitForTimeout(1000);
      expect((await frames(m.page)) - g1).toBeLessThanOrEqual(1);
      await m.page.$eval(CV, (c) => { (c as HTMLElement).style.transform = ''; });
      await expect.poll(async () => (await frames(m.page)) - g1, { timeout: 4000 }).toBeGreaterThan(5);
      await m.page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
      await m.page.waitForTimeout(500);
      const g2 = await frames(m.page);
      await m.page.waitForTimeout(1000);
      expect((await frames(m.page)) - g2).toBeLessThanOrEqual(1);
      await m.page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); });
      await expect.poll(async () => (await frames(m.page)) - g2, { timeout: 4000 }).toBeGreaterThan(5);
      // Rings: a flat picture, no loop at all
      await m.page.click('[data-kmap-shape=rings]');
      await m.page.waitForSelector('[data-kmap-shape=rings][aria-pressed=true]');
      await drawn(m.page, 19);
      await m.page.waitForTimeout(600);
      const r0 = await frames(m.page);
      await m.page.waitForTimeout(1000);
      expect((await frames(m.page)) - r0).toBeLessThanOrEqual(1);
      await m.page.click('[data-kmap-shape=sphere]');
      await m.page.waitForSelector('[data-kmap-shape=sphere][aria-pressed=true]');
      expect(m.errors, m.errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 180_000);

  it('a tree of hundreds of nodes: at most 150 pulses at a time, every node drawn', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const docs = [unit('big-co', 'company', 'Big Co')];
    for (let d = 0; d < 4; d++) {
      docs.push(unit(`dep-${d}`, 'department', `Department ${d}`, 'big-co'));
      for (let t = 0; t < 5; t++) {
        docs.push(unit(`team-${d}-${t}`, 'team', `Team ${d}.${t}`, `dep-${d}`));
        for (let s = 0; s < 20; s++) docs.push(svc(`svc-${d}-${t}-${s}`, `Service ${d}.${t}.${s}`, `team-${d}-${t}`));
      }
    }
    const { port, token, ac } = await demo(docs);
    const b = await chromium.launch();
    try {
      const { page, errors } = await signIn(b, port, token);
      await drawn(page, 425);
      await page.$eval(CV, (c) => c.scrollIntoView({ block: 'center' }));
      await expect.poll(async () => Number(await page.getAttribute(CV, 'data-pulses')), { timeout: 5000 }).toBeGreaterThan(0);
      const seen: number[] = [];
      for (let i = 0; i < 8; i++) { seen.push(Number(await page.getAttribute(CV, 'data-pulses'))); await page.waitForTimeout(150); }
      expect(Math.max(...seen)).toBeLessThanOrEqual(150);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 180_000);
});

describe.runIf(!!PW && !!SHOTS)('the Knowledge sphere: screenshots', () => {
  it('screenshots of the Knowledge map: Haze, Day, Dusk, Night at 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const { port, token, ac } = await demo(SMALL, SMALL_FACTS);
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    try {
      for (const [w, hgt] of [[1440, 900], [390, 844]] as const) {
        const { page } = await signIn(b, port, token, { width: w, height: hgt });
        for (const [theme, name] of [['haze', 'haze'], ['light', 'day'], ['dark', 'dusk'], ['night', 'night']]) {
          await page.evaluate((t) => { localStorage.setItem('dop-theme', t); (window as unknown as { applyTheme(v: string): void }).applyTheme(t); }, theme);
          await drawn(page, 19);
          await page.$eval(CV, (c) => c.scrollIntoView({ block: 'center' }));
          await page.waitForTimeout(900);
          await page.screenshot({ path: join(SHOTS!, `${pre}knowledge-sphere-${name}-${w}.png`) });
        }
        await page.close();
      }
    } finally { await b.close(); ac.abort(); }
  }, 180_000);
});
