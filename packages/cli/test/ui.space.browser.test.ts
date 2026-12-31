/**
 * The night sky (space.css, space.js) in a real browser: the sign-in on the full sky, the faint sky behind the pages,
 * Settings → Appearance (space | plain, kept in this browser), no motion with prefers-reduced-motion, paused in a
 * hidden tab, an idle page asks for no animation frames, text stays readable (WCAG AA) over the sky; 390 px phone.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots and writes
 * measure.json there (CPU of the idle page, contrast of every text on screen).
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve, uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-space-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], { out: () => undefined, err: () => undefined });
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '500ms', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const signIn = async (page: Page, url: string, token: string) => {
  await page.goto(`${url}/`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('.top .brand');
};
const shown = (page: Page, sel: string) => page.$eval(sel, (e) => getComputedStyle(e).display !== 'none');

/** CPU seconds of every browser process (Linux /proc), for the idle measurement. */
function browserCpu(): number {
  let t = 0;
  for (const p of readdirSync('/proc')) {
    if (!/^\d+$/.test(p)) continue;
    try {
      const st = readFileSync(`/proc/${p}/stat`, 'utf8');
      if (!/\((chrome|headless_shell|chromium)[^)]*\)/.test(st)) continue;
      const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
      t += (Number(f[11]) + Number(f[12])) / 100;
    } catch { /* gone */ }
  }
  return t;
}

/** Idle cost of a page: requestAnimationFrame callbacks, main-thread task time (CDP) and browser CPU over `ms`. */
async function idle(page: Page, ms: number) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const task = async () => ((await cdp.send('Performance.getMetrics')).metrics.find((m: { name: string }) => m.name === 'TaskDuration')!.value);
  const raf0 = await page.evaluate(() => (window as unknown as { rafs: number }).rafs);
  const t0 = await task(); const c0 = browserCpu();
  await page.waitForTimeout(ms);
  const t1 = await task(); const c1 = browserCpu();
  const raf1 = await page.evaluate(() => (window as unknown as { rafs: number }).rafs);
  await cdp.detach();
  return { rafPerSec: +((raf1 - raf0) / (ms / 1000)).toFixed(2), mainThreadPct: +((t1 - t0) / (ms / 1000) * 100).toFixed(2), browserCpuPct: +((c1 - c0) / (ms / 1000) * 100).toFixed(1) };
}
const COUNT_RAF = '(() => { window.rafs = 0; const r = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (f) => { window.rafs++; return r(f); }; })()';

/**
 * Contrast of every visible text on screen against what is really behind it: a screenshot with all text made
 * transparent gives the background pixels; the 10th-worst pixel in each text box counts. Large text needs 3:1.
 */
async function contrast(page: Page, b: Browser) {
  const items = await page.evaluate(() => {
    const out: { sel: string; text: string; color: string; large: boolean; x: number; y: number; w: number; h: number }[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || seen.has(el) || !n.textContent!.trim() || el.closest('.sky,[aria-hidden=true],option,script,style,.toast')) continue;
      seen.add(el);
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || +cs.opacity === 0) continue;
      const range = document.createRange(); range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
      const px = parseFloat(cs.fontSize); const bold = +cs.fontWeight >= 700;
      out.push({ sel: `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.split(' ')[0]}` : ''}`, text: n.textContent!.trim().slice(0, 40), color: cs.color, large: px >= 24 || (bold && px >= 18.66), x: Math.max(0, r.left), y: Math.max(0, r.top), w: Math.min(r.width, innerWidth - Math.max(0, r.left)), h: Math.min(r.height, innerHeight - Math.max(0, r.top)) });
    }
    return out;
  });
  await page.addStyleTag({ content: '*,*::before,*::after{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:transparent!important;transition:none!important}' });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const png = (await page.screenshot({ animations: 'disabled' })).toString('base64');
  await page.evaluate(() => document.querySelectorAll('style').forEach((s) => { if (s.textContent!.startsWith('*,*::before')) s.remove(); }));
  const vp = page.viewportSize()!;
  const calc = await b.newPage({ viewport: vp });
  const res = await calc.evaluate(async ({ png, items }) => {
    const img = new Image(); img.src = `data:image/png;base64,${png}`; await img.decode();
    const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
    const cx = cv.getContext('2d')!; cx.drawImage(img, 0, 0);
    const lin = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const lum = (r: number, g: number, b2: number) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b2);
    const ratio = (a: number, c: number) => (Math.max(a, c) + 0.05) / (Math.min(a, c) + 0.05);
    return items.map((it) => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(it.color)!;
      const [r, g, bl, al] = [+m[1]!, +m[2]!, +m[3]!, m[4] === undefined ? 1 : +m[4]];
      const d = cx.getImageData(Math.floor(it.x), Math.floor(it.y), Math.max(1, Math.floor(it.w)), Math.max(1, Math.floor(it.h))).data;
      const rs: number[] = [];
      for (let i = 0; i < d.length; i += 4 * 3) {
        const [br, bg, bb] = [d[i]!, d[i + 1]!, d[i + 2]!];
        rs.push(ratio(lum(r * al + br * (1 - al), g * al + bg * (1 - al), bl * al + bb * (1 - al)), lum(br, bg, bb)));
      }
      rs.sort((a, c) => a - c);
      return { ...it, ratio: +(rs[Math.floor(rs.length * 0.1)] ?? 21).toFixed(2) };
    });
  }, { png, items });
  await calc.close();
  const need = (x: { large: boolean }) => (x.large ? 3 : 4.5);
  const fails = res.filter((x) => x.ratio < need(x)).map(({ sel, text, ratio, large }) => ({ sel, text, ratio, large }));
  return { texts: res.length, worst: Math.min(...res.map((x) => x.ratio)), fails };
}

describe('space files', () => {
  it('the sky files are served, small and fetch nothing from outside', () => {
    const css = uiFile('/space.css')!; const js = uiFile('/space.js')!; const font = uiFile('/fonts/manrope.woff2')!;
    expect(css.type).toBe('text/css'); expect(js.type).toBe('text/javascript'); expect(font.type).toBe('font/woff2');
    expect(css.body.length + js.body.length + font.body.length).toBeLessThan(30 * 1024);
    for (const f of [css, js]) expect(f.body.toString()).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
    expect(js.body.toString()).not.toMatch(/requestAnimationFrame|setInterval|innerHTML/);
    const html = uiFile('/index.html')!.body.toString();
    // served under their content-hashed names (ui-files.ts)
    expect(html).toMatch(/<link rel="stylesheet" href="space\.[0-9a-f]{10}\.css">/);
    expect(html).toMatch(/<script src="space\.[0-9a-f]{10}\.js"><\/script>/);
  });
});

describe.runIf(!!PW)('the night sky in the browser', () => {
  it('sign-in on the sky, the faint sky behind pages, Appearance toggle, reduced motion, hidden tab, idle CPU, contrast, a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const measure: Record<string, unknown> = {};
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      await ctx.addInitScript(COUNT_RAF);
      // the sky is a choice since the calm control panel (2026-12-20): this browser has chosen it
      await ctx.addInitScript(() => { if (!localStorage.getItem('dop-bg')) localStorage.setItem('dop-bg', 'space'); });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      // a 401 before signing in is how the page learns it must show the sign-in: not an error of the sky
      page.on('console', (m) => { if (m.type() === 'error' && !/status of 401/.test(m.text())) errors.push(m.text()); });

      // the sign-in: the whole sky with the planet's horizon, the card in paper, the heading in Manrope
      await page.goto(`${w.url}/`);
      await page.waitForSelector('.login input[aria-label="API token"]');
      expect(await page.getAttribute('html', 'data-bg')).toBe('space');
      expect(await page.$$eval('.sky', (x) => x.length)).toBe(1);
      expect(await shown(page, '.sky-planet')).toBe(true);
      expect(await page.textContent('.login h1')).toBe('Sign in');
      expect(await page.textContent('.login .lmark')).toContain('DOP Operator');
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.fonts.check('700 26px Manrope'))).toBe(true);
      expect(await page.$eval('.login', (e) => getComputedStyle(e).backgroundColor)).toBe('rgb(255, 253, 249)');
      expect(await page.$eval('.sky-aurora', (e) => getComputedStyle(e).animationName)).toBe('sky-drift');
      expect(await page.$eval('.sky-aurora', (e) => parseFloat(getComputedStyle(e).animationDuration))).toBeGreaterThanOrEqual(60);
      expect(await page.$eval('.sky-stars.s2', (e) => parseFloat(getComputedStyle(e).animationDuration))).toBeGreaterThanOrEqual(8);
      // the sky stays behind: a click in the middle of the card reaches the card
      expect(await page.evaluate(() => { const r = document.querySelector('.login')!.getBoundingClientRect(); return !!document.elementFromPoint(r.left + r.width / 2, r.top + 20)!.closest('.login'); })).toBe(true);
      await shot(page, 'login-1440');
      const loginIdle = await idle(page, SHOTS ? 10_000 : 3_000);
      measure.loginIdle = loginIdle;
      expect(loginIdle.rafPerSec).toBeLessThanOrEqual(1);
      expect(loginIdle.mainThreadPct).toBeLessThan(5);
      expect(await page.$eval('.sky-aurora', (e) => getComputedStyle(e).animationTimingFunction)).toMatch(/^steps/); // a frame every few seconds, not 60 a second
      measure.loginContrast = await contrast(page, b);

      // the pages: the same sky, faint, without the planet; solid panels over it
      await signIn(page, w.url, w.anna);
      await page.waitForSelector('main h1');
      await page.waitForTimeout(400);
      expect(await shown(page, '.sky')).toBe(true);
      expect(await shown(page, '.sky-planet')).toBe(false);
      expect(await page.$$eval('.sky', (x) => x.length)).toBe(1);
      expect(await page.$eval('.sky', (e) => getComputedStyle(e).zIndex)).toBe('-1');
      await shot(page, 'inbox-1440');
      const inboxIdle = await idle(page, SHOTS ? 10_000 : 3_000);
      measure.inboxIdle = inboxIdle;
      expect(inboxIdle.rafPerSec).toBeLessThanOrEqual(1);
      measure.inboxContrast = await contrast(page, b);
      await page.goto(`${w.url}/#settings/ai/models`);
      await page.waitForSelector('[data-models]');
      await page.waitForTimeout(300);
      await shot(page, 'dense-1440');
      measure.denseContrast = await contrast(page, b);

      // a hidden tab pauses the drift
      await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
      expect(await page.$eval('.sky-aurora', (e) => getComputedStyle(e).animationPlayState)).toBe('paused');
      await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); });
      expect(await page.$eval('.sky-aurora', (e) => getComputedStyle(e).animationPlayState)).toBe('running');

      // dark: the same night, deeper
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); document.documentElement.dataset.theme = 'dark'; });
      await page.goto(`${w.url}/#inbox`);
      await page.waitForSelector('main h1');
      await page.waitForTimeout(300);
      await shot(page, 'inbox-dark-1440');
      measure.inboxDarkContrast = await contrast(page, b);
      await page.goto(`${w.url}/#settings/ai/models`);
      await page.waitForSelector('[data-models]');
      await page.waitForTimeout(300);
      await shot(page, 'dense-dark-1440');
      measure.denseDarkContrast = await contrast(page, b);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'light'); document.documentElement.dataset.theme = 'light'; });

      // Settings → Appearance: Plain turns the sky off in this browser, and stays so after a reload
      await page.goto(`${w.url}/#settings/appearance`);
      await page.waitForSelector('[data-bg-choice=space]');
      expect(await page.$$eval('[data-settings-tab]', (xs) => xs.map((x) => x.getAttribute('data-settings-tab')))).toContain('appearance');
      expect(await page.isChecked('[data-bg-choice=space]')).toBe(true);
      await shot(page, 'appearance-1440');
      await page.check('[data-bg-choice=plain]');
      expect(await page.getAttribute('html', 'data-bg')).toBe('plain');
      expect(await shown(page, '.sky')).toBe(false);
      expect(await page.evaluate(() => localStorage.getItem('dop-bg'))).toBe('plain');
      await page.reload();
      await page.waitForSelector('[data-bg-choice=plain]');
      expect(await page.isChecked('[data-bg-choice=plain]')).toBe(true);
      expect(await shown(page, '.sky')).toBe(false);
      await page.goto(`${w.url}/#inbox`);
      await page.waitForSelector('main h1');
      await page.waitForTimeout(300);
      await shot(page, 'inbox-plain-1440');
      measure.inboxPlainContrast = await contrast(page, b);
      measure.inboxPlainIdle = await idle(page, SHOTS ? 10_000 : 1_000); // the baseline: the same page without the sky
      await page.goto(`${w.url}/#settings/appearance`);
      await page.check('[data-bg-choice=space]');
      expect(await page.getAttribute('html', 'data-bg')).toBe('space');
      expect(await shown(page, '.sky')).toBe(true);

      // prefers-reduced-motion: the sky stands still
      const still = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      still.on('pageerror', (e) => errors.push(e.message));
      await still.addInitScript(() => { if (!localStorage.getItem('dop-bg')) localStorage.setItem('dop-bg', 'space'); });
      await still.goto(`${w.url}/`);
      await still.waitForSelector('.login');
      expect(await still.$eval('.sky-aurora', (e) => getComputedStyle(e).animationName)).toBe('none');
      expect(await still.$eval('.sky-stars.s2', (e) => getComputedStyle(e).animationName)).toBe('none');
      expect(await shown(still, '.sky')).toBe(true);
      await still.close();

      // a phone: no sideways scroll on the sign-in, the Inbox and a dense page
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.goto(`${w.url}/`);
      await phone.waitForSelector('.login');
      await phone.evaluate(() => document.fonts.ready);
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'login-390');
      measure.login390Contrast = await contrast(phone, b);
      await signIn(phone, w.url, w.anna);
      await phone.waitForSelector('main h1');
      await phone.waitForTimeout(300);
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'inbox-390');
      await phone.goto(`${w.url}/#settings/ai/models`);
      await phone.waitForSelector('[data-models]');
      await phone.waitForTimeout(300);
      await shot(phone, 'dense-390');
      await phone.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); });
      await phone.goto(`${w.url}/#inbox`);
      await phone.reload();
      await phone.waitForSelector('main h1');
      await phone.waitForTimeout(300);
      await shot(phone, 'inbox-dark-390');
      // the sign-in in dark: the same paper card on the night sky
      await phone.context().clearCookies();
      await phone.goto(`${w.url}/`);
      await phone.waitForSelector('.login');
      await shot(phone, 'login-dark-390');
      await phone.close();

      expect(errors).toEqual([]);
      // the sky must not make text harder to read than the plain page does
      const c = measure as Record<string, { fails: unknown[] }>;
      expect(c.loginContrast!.fails).toEqual([]);
      expect(c.login390Contrast!.fails).toEqual([]);
      expect(c.inboxContrast!.fails).toEqual([]);
      expect(c.denseContrast!.fails).toEqual([]);
    } finally {
      if (SHOTS) writeFileSync(join(SHOTS, 'measure.json'), JSON.stringify(measure, null, 1));
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
