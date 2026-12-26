/**
 * The Claude app as a custom connector (docs/mcp.md): dop's own sign-in and consent page ("Allow Claude to use dop")
 * in light and dark, at 1440 and 390 without sideways scrolling and with readable text; after Allow the app gets its
 * code, and Settings → Access → Tokens for dop → MCP access lists the connector with the person, the level and when
 * it was last used, with Revoke. A real serve; sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the screenshots.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const CB = 'https://claude.ai/api/mcp/auth_callback';

type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-connector-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lead', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const lead = out.join('\n').split('\n')[0]!;
  // a person per sign-in: a one-time code signs in once
  const seeds = new Map<string, string>();
  for (const name of ['anna', 'bea', 'cid', 'dee', 'eve']) {
    const u: string[] = [];
    await run(['api', 'user', 'add', name, '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => u.push(s), err: () => undefined });
    seeds.set(name, /secret=([A-Z2-7]+)/.exec(u.join('\n'))![1]!);
  }
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, lead, code: (name: string) => totp(seeds.get(name)!, stepAt(Date.now())), stop: async () => { ac.abort(); await done; } };
}

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}
/** Text contrast by computed style (WCAG 2: 4.5:1, large text 3:1). */
async function lowContrast(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    type C = [number, number, number];
    const parse = (c: string): [number, number, number, number] => { const m = /rgba?\(([^)]+)\)/.exec(c); const p = (m?.[1] ?? '0,0,0,0').split(',').map((x) => parseFloat(x)); return [p[0]!, p[1]!, p[2]!, p[3] ?? 1]; };
    const lum = (c: C) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const bgOf = (e: Element | null): C => { for (; e; e = e.parentElement) { const b = parse(getComputedStyle(e).backgroundColor); if (b[3] > 0.99) return [b[0], b[1], b[2]]; } return [255, 255, 255]; };
    const out: string[] = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent!.trim()) continue;
      const st = getComputedStyle(el);
      const fg = parse(st.color);
      const [a, b] = [lum([fg[0], fg[1], fg[2]]), lum(bgOf(el))].sort((x, y) => y - x);
      const r = (a! + 0.05) / (b! + 0.05);
      const need = parseFloat(st.fontSize) >= 24 ? 3 : 4.5;
      if (r < need - 0.01) out.push(`${r.toFixed(2)}: ${n.textContent!.trim().slice(0, 40)}`);
    }
    return out;
  });
}

describe.runIf(!!PW)('the Claude connector: sign-in, consent and MCP access', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  const start = async () => {
    const reg = await (await fetch(`${w.url}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CB], client_name: 'Claude' }) })).json() as { client_id: string };
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CB, state: 's1', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: `${w.url}/api/mcp`, scope: 'read write control' });
    return { url: `${w.url}/oauth/authorize?${q}`, verifier, client: reg.client_id };
  };

  for (const [scheme, width, who] of [['light', 1440, 'anna'], ['dark', 1440, 'bea'], ['light', 390, 'cid'], ['dark', 390, 'dee']] as const) {
    it(`sign in and allow: ${scheme}, ${width}`, async () => {
      const page = await b.newPage({ viewport: { width, height: 900 }, colorScheme: scheme });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const st = await start();
      await page.goto(st.url);
      expect(await page.textContent('h1')).toBe('Sign in to dop');
      expect(await page.inputValue('input[name="profile"]')).toBe('acme');
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      expect(await lowContrast(page)).toEqual([]);
      await shot(page, `signin-${scheme}-${width}`);
      await page.fill('input[name="name"]', who);
      await page.fill('input[name="code"]', '000000');
      await page.click('button:has-text("Sign in")');
      expect(await page.textContent('[role="alert"]')).toContain('Wrong profile, name or code');
      await page.fill('input[name="code"]', w.code(who));
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-oauth-consent]');
      expect(await page.textContent('h1')).toBe('Allow Claude to use dop');
      expect(await page.isChecked('input[data-level="control"]')).toBe(true);
      expect(await page.textContent('[data-oauth-consent]')).toContain('Never: reading a secret, turning the kill switch off, changing settings.');
      expect(await page.textContent('.kv')).toContain('claude.ai');
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      expect(await lowContrast(page)).toEqual([]);
      await shot(page, `consent-${scheme}-${width}`);
      // Allow goes back to the Claude app with a code
      const back = page.waitForRequest((r) => r.url().startsWith(CB));
      await page.route(`${CB}**`, (r) => r.fulfill({ status: 200, body: 'ok' }));
      await page.click('[data-oauth-allow]');
      const u = new URL((await back).url());
      expect(u.searchParams.get('code')).toBeTruthy();
      expect(u.searchParams.get('state')).toBe('s1');
      // the app exchanges it: a grant that Settings lists
      const t = await fetch(`${w.url}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: u.searchParams.get('code')!, redirect_uri: CB, client_id: st.client, code_verifier: st.verifier }).toString() });
      expect(t.status).toBe(200);
      expect(errors).toEqual([]);
      await page.close();
    }, 60_000);
  }

  it('MCP access lists the connector: Claude (connector) · anna · level · last used, with Revoke', async () => {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    await page.addInitScript(() => { if (!localStorage.getItem('dop-theme')) localStorage.setItem('dop-theme', 'light'); });
    expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'eve', code: w.code('eve') } })).status()).toBe(200);
    await page.goto(`${w.url}/#settings/access/tokens/mcp`);
    await page.waitForSelector('[data-mcp-connector-row]');
    const rows = await page.$$eval('[data-mcp-connector-row]', (l) => l.map((e) => e.textContent ?? ''));
    expect(rows.length).toBe(4);
    for (const who of ['anna', 'bea', 'cid', 'dee']) expect(rows.some((r) => r.startsWith(`Claude (connector) · ${who}`))).toBe(true);
    expect(rows[0]).toMatch(/control/);
    expect(rows[0]).toMatch(/not used yet|last used/);
    expect(await page.textContent('[data-mcp-connector-how]')).toContain(`${w.url}/api/mcp`);
    await shot(page, 'mcp-access-light-1440');
    await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
    await page.reload();
    await page.waitForSelector('[data-mcp-connector-row]');
    await shot(page, 'mcp-access-dark-1440');
    await page.setViewportSize({ width: 390, height: 900 });
    await page.reload();
    await page.waitForSelector('[data-mcp-connector-row]');
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await shot(page, 'mcp-access-dark-390');
    page.on('dialog', (d) => void d.accept());
    const n = rows.length;
    await page.click('[data-mcp-connector-revoke]');
    await page.waitForFunction((k) => document.querySelectorAll('[data-mcp-connector-row]').length === k - 1, n);
    await ctx.close();
  }, 90_000);
});
