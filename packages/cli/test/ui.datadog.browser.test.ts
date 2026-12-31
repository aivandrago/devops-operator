/**
 * Datadog as an alerts source (docs/datadog.md), in the browser against a real serve and a MOCKED Datadog API (fetch to
 * *.datadoghq.* is answered here, nothing leaves): the Datadog card under Monitoring with its mark, its form (site, API
 * key, application key) with Save and test, then a firing monitor appears in Inbox → Findings with its link back to the
 * monitor, and the Connected list tags the system with "reads alerts". Runs only with DOP_PLAYWRIGHT=<path to
 * playwright-core>; DOP_SHOTS=<dir> writes the previews (Haze 1440 and 390) named datadog-*.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const API_KEY = '0123456789abcdef0123456789abcdef';
const APP_KEY = '0123456789abcdef0123456789abcdef01234567';

const YAML = `---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: dd, workspace: acme }
spec: { type: datadog-auth, source: { store: datadog } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: dd-prod, workspace: acme }
spec: { type: datadog, credential: dd }
`;

const MONITORS = [
  { id: 4242, name: 'Checkout error rate high', message: '{{#is_alert}}More than 5% of checkouts fail.{{/is_alert}} @webhook-dop', tags: ['service:checkout', 'env:prod', 'team:payments'], priority: 1, overall_state: 'Alert',
    state: { groups: { 'host:pay-1': { status: 'Alert', last_triggered_ts: 1798106400 } } } },
];

/** The mocked Datadog API: every call to a Datadog host is answered here; the keys must come along. */
function mockDatadog(): { calls: string[]; restore: () => void } {
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(url);
    if (!/(^|\.)datadoghq\.(com|eu)$/.test(u.hostname)) return real(input, init);
    calls.push(`${init?.method ?? 'GET'} ${u.hostname}${u.pathname}`);
    const h = new Headers(init?.headers);
    if (h.get('dd-api-key') !== API_KEY) return new Response('{"errors":["Forbidden"]}', { status: 403 });
    if (u.pathname === '/api/v1/validate') return Response.json({ valid: true });
    if (u.pathname === '/api/v1/monitor' && h.get('dd-application-key') === APP_KEY) return Response.json(MONITORS);
    return new Response('{"errors":["Forbidden"]}', { status: 403 });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-dd-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'datadog.yaml'), YAML);
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  process.env.DOP_CLOUD_POLLER = 'off';
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, cloudFetch: offline }); });
  delete process.env.DOP_CLOUD_POLLER;
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('Datadog as an alerts source, in the browser', () => {
  it('the card under Monitoring, the form with Save and test, a firing monitor in Findings with its link', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dd = mockDatadog();
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => errors.push(e.message));
      const shot = async (name: string) => {
        if (!SHOTS) return;
        for (const [vw, tag] of [[1440, '1440'], [390, '390']] as const) {
          await page.setViewportSize({ width: vw, height: vw === 390 ? 844 : 1000 });
          await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on'); });
          await page.screenshot({ path: join(SHOTS, `datadog-${name}-${tag}.png`), fullPage: true });
        }
        await page.setViewportSize({ width: 1440, height: 1000 });
      };
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      if (SHOTS) { await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); await page.reload(); await page.waitForSelector('[data-profile-switcher] .psw-btn'); }

      // the catalogue: Datadog under Monitoring, with its own mark
      await page.goto(`${w.url}/#connect`);
      await page.waitForSelector('[data-connect-card=datadog]');
      expect(await page.getAttribute('[data-connect-card=datadog]', 'data-connect-system')).toBe('datadog');
      expect(await page.$eval('[data-connect-card=datadog]', (x) => x.closest('[data-connect-group]')!.getAttribute('data-connect-group'))).toBe('monitoring');
      expect(await page.getAttribute('[data-connect-card=datadog] .cn-mark', 'data-mark')).toBe('datadog');
      expect(await page.textContent('[data-connect-card=datadog] .cn-pl')).toContain('Alert, Warn or No Data');
      await page.fill('[data-connect-search]', 'datadog');
      await shot('catalogue');
      await page.fill('[data-connect-search]', '');

      // the stored connection the credential names: a wrong key fails the test, the right ones work
      await page.goto(`${w.url}/#connect/other/datadog/datadog`);
      await page.waitForSelector('[data-field=apiKey]');
      expect(await page.inputValue('[data-field=name]')).toBe('datadog');
      await page.fill('[data-field=site]', 'datadoghq.eu');
      await page.fill('[data-field=apiKey]', API_KEY);
      await page.fill('[data-field=appKey]', APP_KEY);
      await shot('form');
      await page.click('#connsave');
      await page.waitForFunction(() => location.hash === '#connection/datadog');
      await page.waitForSelector('text=keys work on EU1');
      expect(dd.calls).toContain('GET api.datadoghq.eu/api/v1/validate');

      // the source reads now: one firing monitor becomes a finding with its link back
      const ctx = page.context();
      await ctx.request.post(`${w.url}/api/pollers/${encodeURIComponent('source:dd-prod')}/run`, { headers: { 'X-DOP': '1' } });
      await page.goto(`${w.url}/#inbox/findings`);
      const card = page.locator('[data-alert]', { hasText: 'pay-1' }).first();
      for (let i = 0; i < 30 && !(await card.count()); i++) { await page.waitForTimeout(1000); await page.reload(); }
      await page.waitForSelector('text=Checkout error rate high on pay-1 (prod)');
      expect(await page.locator('text=critical · Datadog dd-prod').count()).toBeGreaterThan(0);
      expect(await page.getAttribute('[data-alert-link]', 'href')).toBe('https://app.datadoghq.eu/monitors/4242');
      await shot('finding');
      expect(dd.calls.filter((c) => c.endsWith('/api/v1/monitor')).length).toBeGreaterThan(0);
      expect(dd.calls.every((c) => c.startsWith('GET '))).toBe(true);

      // Connected: the Datadog row is tagged Alerts, and open it says what it reads
      await page.goto(`${w.url}/#connections?open=datadog`);
      await page.waitForSelector('[data-cn-row=datadog] [data-cn-tag=Alerts]');
      await page.waitForSelector('[data-cn-body=datadog] [data-cn-part=reads]');
      expect(await page.textContent('[data-cn-body=datadog] [data-cn-part=reads]')).toContain('alerts');
      await shot('connected');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); dd.restore(); }
  }, 180_000);
});
