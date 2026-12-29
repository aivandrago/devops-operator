/**
 * Settings → Access → Tokens for dop, compact (owner 2026-12-27): one dense row per MCP token, connector and webhook
 * (name, scope chips, made, last used, actions), "+ New token" opens a small form in place, the long explanations sit
 * behind "?" and details. Sample data: three MCP tokens, two Claude connectors, two pushing Alertmanager sources (one
 * with a token). Haze 1440 and 390, Dusk 1440: no sideways scrolling, readable text, every function still works.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the screenshots.
 */
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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
const SHOT_TAG = process.env.DOP_SHOT_TAG ?? 'after';
const CB = 'https://claude.ai/api/mcp/auth_callback';

type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-tokens-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  for (const n of ['infra-alerts', 'edge-alerts']) writeFileSync(join(agents, `${n}.yaml`), `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: ${n}, workspace: acme }\nspec:\n  type: alertmanager\n  alertmanager: { receive: true }\n`);
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lead', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const lead = out.join('\n').split('\n')[0]!;
  const seeds = new Map<string, string>();
  for (const name of ['anna', 'bea', 'eve', 'fay', 'gil', 'hal']) {
    const u: string[] = [];
    await run(['api', 'user', 'add', name, '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => u.push(s), err: () => undefined });
    seeds.set(name, /secret=([A-Z2-7]+)/.exec(u.join('\n'))![1]!);
  }
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  const code = (name: string) => totp(seeds.get(name)!, stepAt(Date.now()));
  const api = (p: string, body: unknown) => fetch(`${url}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${lead}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  // three MCP tokens, one webhook token
  for (const [n, scopes] of [['claude-laptop', ['tasks:read', 'findings:read', 'approvals:read', 'health:read', 'knowledge:read']], ['ci-reporter', ['tasks:read', 'work:report']], ['desktop-anna', ['tasks:read', 'findings:read', 'tasks:message', 'tasks:open', 'decisions:ask', 'decisions:read']]] as const) {
    expect((await api(`/api/settings/mcp/${n}`, { action: 'make', scopes })).status).toBe(200);
  }
  expect((await api('/api/settings/source-tokens/infra-alerts', { action: 'rotate' })).status).toBe(200);
  // two Claude connectors, through the OAuth flow over plain HTTP
  for (const [who, level] of [['anna', 'control'], ['bea', 'read']] as const) {
    const reg = await (await fetch(`${url}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CB], client_name: 'Claude' }) })).json() as { client_id: string };
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CB, state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: `${url}/api/mcp`, scope: 'read write control' });
    const page = await (await fetch(`${url}/oauth/authorize?${q}`)).text();
    const flow = /name="flow" value="([^"]+)"/.exec(page)![1]!;
    const form = (o: Record<string, string>) => fetch(`${url}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
    expect((await form({ flow, step: 'signin', profile: 'acme', name: who, code: code(who) })).status).toBe(200);
    const back = await form({ flow, step: 'consent', decision: 'allow', level });
    const c = new URL(back.headers.get('location')!).searchParams.get('code')!;
    const t = await fetch(`${url}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: c, redirect_uri: CB, client_id: reg.client_id, code_verifier: verifier }).toString() });
    expect(t.status).toBe(200);
  }
  return { url, code, stop: async () => { ac.abort(); await done; } };
}

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function shot(page: Page, name: string, full = true) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, `${SHOT_TAG}-${name}.png`), fullPage: full });
}
/** Text contrast by computed style (WCAG 2: 4.5:1, large text 3:1), visible text only. */
async function lowContrast(page: Page, sel: string): Promise<string[]> {
  return page.evaluate((root) => {
    type C = [number, number, number];
    const parse = (c: string): [number, number, number, number] => { const m = /rgba?\(([^)]+)\)/.exec(c); const p = (m?.[1] ?? '0,0,0,0').split(',').map((x) => parseFloat(x)); return [p[0]!, p[1]!, p[2]!, p[3] ?? 1]; };
    const lum = (c: C) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const bgOf = (e: Element | null): C => {
      const stack: [number, number, number, number][] = [];
      for (; e; e = e.parentElement) { const b = parse(getComputedStyle(e).backgroundColor); if (b[3] > 0) stack.push(b); if (b[3] > 0.99) break; }
      let c: C = [255, 255, 255];
      for (const b of stack.reverse()) c = [c[0] * (1 - b[3]) + b[0] * b[3], c[1] * (1 - b[3]) + b[1] * b[3], c[2] * (1 - b[3]) + b[2] * b[3]];
      return c;
    };
    const out: string[] = [];
    const base = document.querySelector(root)!;
    const w = document.createTreeWalker(base, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent!.trim() || !el.checkVisibility()) continue;
      const st = getComputedStyle(el);
      if (parseFloat(st.opacity) < 1) continue;
      const fg = parse(st.color);
      const [a, b] = [lum([fg[0], fg[1], fg[2]]), lum(bgOf(el))].sort((x, y) => y - x);
      const r = (a! + 0.05) / (b! + 0.05);
      const need = parseFloat(st.fontSize) >= 24 ? 3 : 4.5;
      if (r < need - 0.01) out.push(`${r.toFixed(2)}: ${n.textContent!.trim().slice(0, 40)}`);
    }
    return out;
  }, sel);
}

describe.runIf(!!PW)('tokens for dop, compact: MCP tokens, connectors and webhooks', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  const open = async (who: string, theme: string, width: number) => {
    const ctx = await b.newContext({ viewport: { width, height: 900 } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((t) => { localStorage.setItem('dop-theme', t); }, theme);
    expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: who, code: w.code(who) } })).status()).toBe(200);
    return { ctx, page, errors };
  };

  for (const [theme, label, width, who] of [['haze', 'haze', 1440, 'eve'], ['haze', 'haze', 390, 'fay'], ['dark', 'dusk', 1440, 'gil']] as const) {
    it(`the pages: ${label}, ${width}`, async () => {
      const { ctx, page, errors } = await open(who, theme, width);
      await page.goto(`${w.url}/#settings/access/tokens`);
      await page.waitForSelector('[data-mcp-token-row=desktop-anna]');
      await page.waitForSelector('[data-source-token=edge-alerts]');
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      await shot(page, `tokens-${label}-${width}`);
      for (const sub of ['mcp', 'webhooks']) {
        await page.goto(`${w.url}/#settings/access/tokens/${sub}`);
        await page.waitForSelector(`[data-sign-group=${sub}]`);
        await page.waitForTimeout(150);
        await shot(page, `tokens-${sub}-${label}-${width}`, false);
      }
      if (SHOT_TAG === 'after') {
        // compact: one row per token, chips for the scopes, the form folded until "+ New token"
        const rowH = await page.$$eval('[data-mcp-token-row], [data-mcp-connector-row], [data-source-token]', (l) => l.map((e) => e.getBoundingClientRect().height));
        expect(rowH.length).toBe(3 + 2 + 2);
        if (width > 600) for (const x of rowH) expect(x).toBeLessThanOrEqual(48);
        expect(await page.locator('[data-mcp-token-row=ci-reporter] [data-scope-chip]').count()).toBe(2);
        expect(await page.isVisible('#mcpmake')).toBe(false);
        expect(await page.getAttribute('[data-mcp-new]', 'aria-expanded')).toBe('false');
        await page.click('[data-mcp-new]');
        await page.waitForSelector('#mcpmake', { state: 'visible' });
        expect(await page.getAttribute('[data-mcp-new]', 'aria-expanded')).toBe('true');
        expect(await page.evaluate(() => document.activeElement?.getAttribute('data-field'))).toBe('name');
        // every scope box has its label; read scopes ticked by default
        expect(await page.locator('[data-mcp-form] input[data-scope]').count()).toBe(10);
        expect(await page.isChecked('[data-mcp-form] input[data-scope="tasks:read"]')).toBe(true);
        expect(await page.isChecked('[data-mcp-form] input[data-scope="tasks:open"]')).toBe(false);
        expect(await sideways(page)).toBeLessThanOrEqual(0);
        expect(await lowContrast(page, '.sg-main')).toEqual([]);
        await shot(page, `tokens-new-${label}-${width}`, false);
        // the long explanations are behind "?" / details, not on the page
        expect(await page.isVisible('[data-tokens-more]')).toBe(true);
        expect(await page.isVisible('[data-tokens-more] [data-tokens-more-body]')).toBe(false);
      }
      expect(errors).toEqual([]);
      await ctx.close();
    }, 90_000);
  }

  it('make, copy and revoke an MCP token; rotate and revoke a webhook token; revoke a connector (compact rows)', async () => {
    const { ctx, page, errors } = await open('hal', 'haze', 1440);
    page.on('dialog', (d) => void d.accept());
    await page.goto(`${w.url}/#settings/access/tokens/mcp`);
    await page.waitForSelector('[data-mcp-new]');
    await page.click('[data-mcp-new]');
    await page.fill('[data-field=name]', 'laptop-two');
    await page.check('[data-mcp-form] input[data-scope="tasks:message"]');
    await page.click('#mcpmake');
    const made = (await (await page.waitForSelector('[data-mcp-token]')).textContent())!.trim();
    expect(made).toMatch(/^dopmcp_/);
    expect(await page.isVisible('[data-mcp-made] [data-copy]')).toBe(true);
    await shot(page, 'tokens-made-haze-1440', false);
    await page.reload();
    await page.waitForSelector('[data-mcp-token-row=laptop-two]');
    expect(await page.textContent('[data-mcp-token-row=laptop-two]')).toContain('tasks:message');
    expect(await page.content()).not.toContain(made);
    // revoke from the row
    await page.click('[data-mcp-revoke=laptop-two]');
    await page.waitForFunction(() => !document.querySelector('[data-mcp-token-row=laptop-two]'));
    // webhooks: rotate shows the token once; revoke takes it away
    await page.goto(`${w.url}/#settings/access/tokens/webhooks`);
    await page.waitForSelector('[data-source-token=edge-alerts] [data-has-token=false]');
    expect(await page.textContent('[data-source-token=edge-alerts]')).toContain('/api/sources/edge-alerts/alertmanager');
    await page.click('[data-token-rotate=edge-alerts]');
    const shown = (await (await page.waitForSelector('[data-token-shown]')).textContent())!.trim();
    expect(shown).toMatch(/^dopam_/);
    await shot(page, 'tokens-webhook-shown-haze-1440', false);
    await page.reload();
    await page.waitForSelector('[data-source-token=edge-alerts] [data-has-token=true]');
    await page.click('[data-token-revoke=edge-alerts]');
    await page.waitForSelector('[data-source-token=edge-alerts] [data-has-token=false]');
    // a connector
    await page.goto(`${w.url}/#settings/access/tokens/mcp`);
    await page.waitForSelector('[data-mcp-connector-row]');
    const n = await page.locator('[data-mcp-connector-row]').count();
    await page.click('[data-mcp-connector-revoke]');
    await page.waitForFunction((k) => document.querySelectorAll('[data-mcp-connector-row]').length === k - 1, n);
    expect(errors).toEqual([]);
    await ctx.close();
  }, 90_000);
});
