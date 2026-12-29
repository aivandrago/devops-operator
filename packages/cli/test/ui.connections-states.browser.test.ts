/**
 * Connections: what a card's state says (owner 2026-12-29). A pushed
 * Alertmanager Source needs no sign-in: its card is connected, its page opens on Reads with the webhook to set and the
 * last alert; tools without a credential are connected too. The stored connection of the models (claude) is no system:
 * #connections/claude lands on Settings → AI → Models ("Model sign-in: claude — used by …"), All sign-ins lists it as
 * used by models, and a stored connection nothing uses is in Unused sign-ins with Remove. In a real browser against a
 * real serve (agent-tools-world.ts). Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes
 * the previews (Haze 1440) named conn-states-*.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

const EXTRA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: infra-alerts, workspace: acme }
spec:
  type: alertmanager
  alertmanager: { receive: true, staleAfter: 3h, exclude: [{ alertname: Watchdog }] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: opus-plan }
spec: { model: claude-opus-5-5, route: subscription }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: prometheus, workspace: acme }
spec:
  type: cli
  image: dop-toolbox
  egress: [prometheus]
  tools:
    - { name: query, match: "curl -s http://prometheus:9090/api/v1/query*", tier: R }
`;

describe.runIf(!!PW)('Connections: states', () => {
  it('a push receiver and credential-free tools are connected; the models\' sign-in is on Models; an unused one has Remove', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await toolsWorld(EXTRA);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const post = (path: string, data: unknown) => ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } });
      const get = async (path: string) => (await ctx.request.get(`${w.url}${path}`)).json();
      const shot = async (name: string) => {
        if (!SHOTS) return;
        await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
        await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
      };
      if (SHOTS) { await page.goto(`${w.url}/#settings`); await page.evaluate(() => localStorage.setItem('dop-theme', 'haze')); }

      // the live shape: the Claude subscription token as the stored connection claude, and a stored connection nothing uses
      expect((await post('/api/connections/save', { name: 'claude', provider: 'claude', fields: { key: 'sk-ant-oat01-test-not-real-0123456789' } })).status()).toBe(200);
      expect((await post('/api/connections/save', { name: 'linear-old', provider: 'linear', fields: { token: 'lin_api_test_not_real_0123456789' } })).status()).toBe(200);

      // before any push: connected (no sign-in needed), with what to check
      let v = await get('/api/connect/systems') as { systems: { id: string; state: string; noSignIn: boolean; warning?: string }[]; models: { name: string; usedBy: { name: string }[] }[]; unused: { name: string }[] };
      expect(v.systems.find((g) => g.id === 'alertmanager')).toMatchObject({ state: 'warning', noSignIn: true });
      expect(v.systems.find((g) => g.id === 'alertmanager')!.warning).toContain('nothing received yet');
      expect(v.systems.find((g) => g.id === 'prometheus')).toMatchObject({ state: 'ok', noSignIn: true });
      expect(v.systems.some((g) => g.id === 'claude' || g.id === 'linear')).toBe(false);
      expect(v.models).toEqual([expect.objectContaining({ name: 'claude', usedBy: [{ kind: 'ModelConfig', name: 'opus-plan' }, { kind: 'ModelConfig', name: 'sonnet-exec' }] })]);
      expect(v.unused.map((x) => x.name)).toEqual(['linear-old']);

      // the Alertmanager pushes with the source's token
      const tk = await (await post('/api/settings/source-tokens/infra-alerts', { action: 'rotate' })).json() as { token: string };
      const hook = readFileSync(join(import.meta.dirname, '../../core/test/fixtures/alertmanager-webhook-firing.json'), 'utf8');
      const r = await fetch(`${w.url}/api/sources/infra-alerts/alertmanager`, { method: 'POST', headers: { Authorization: `Bearer ${tk.token}`, 'Content-Type': 'application/json' }, body: hook });
      expect(r.status).toBe(200);
      v = await get('/api/connect/systems');
      expect(v.systems.find((g) => g.id === 'alertmanager')).toMatchObject({ state: 'ok', noSignIn: true });

      // the card: connected, no sign-in needed; a pointer to Models and the unused sign-in
      await page.goto(`${w.url}/#connections`);
      await page.waitForSelector('[data-cn-systems] [data-cn-card="alertmanager"]');
      expect(await page.textContent('[data-cn-card="alertmanager"] [data-cn-state]')).toBe('connected, no sign-in needed');
      expect(await page.textContent('[data-cn-card="alertmanager"] [data-cn-line]')).toContain('no sign-in needed');
      expect(await page.textContent('[data-cn-card="prometheus"] [data-cn-state]')).toBe('connected, no sign-in needed');
      expect(await page.locator('[data-cn-card="claude"], [data-cn-card="linear"]').count()).toBe(0);
      expect(await page.getAttribute('[data-cn-models-link]', 'href')).toBe('#settings/ai/models');
      expect(await page.getAttribute('[data-cn-unused-link]', 'href')).toBe('#connections/sign-ins/unused');
      await shot('conn-states-systems-1440-haze');

      // its page opens on Reads: the receiver, the webhook to set, the last alert
      await page.click('[data-cn-card="alertmanager"]');
      await page.waitForSelector('[data-cn-panel="reads"] [data-cn-read="Source/infra-alerts"]');
      expect(await page.getAttribute('[data-cn-tab="reads"]', 'aria-selected')).toBe('true');
      expect(await page.textContent('[data-cn-system="alertmanager"] [data-cn-state]')).toBe('connected, no sign-in needed');
      expect(await page.textContent('[data-cn-receiver="infra-alerts"] [data-cn-hook]')).toBe(`${w.url}/api/sources/infra-alerts/alertmanager`);
      expect(await page.getAttribute('[data-cn-read="Source/infra-alerts"] [data-cn-push]', 'data-cn-push')).toBe('ok');
      expect(await page.textContent('[data-cn-read="Source/infra-alerts"] [data-cn-push]')).toMatch(/^last alert received /);
      await shot('conn-states-alertmanager-reads-1440-haze');
      // Sign-in says why there is none
      await page.click('[data-cn-tab="sign-in"]');
      await page.waitForSelector('[data-cn-nosignin="needed"]');
      expect(await page.textContent('[data-cn-nosignin="needed"]')).toContain('No sign-in needed.');

      // the models' sign-in: #connections/claude lands on Models
      await page.goto(`${w.url}/#connections/claude`);
      await expect.poll(() => new URL(page.url()).hash).toBe('#settings/ai/models');
      await page.waitForSelector('[data-model-signins] [data-model-signin="claude"]');
      expect((await page.textContent('[data-model-signin="claude"]'))!.replace(/\s+/g, ' ')).toContain('Model sign-in: claude — used by opus-plan, sonnet-exec');
      await shot('conn-states-models-1440-haze');
      // the old credential link of it lands there too
      await page.goto(`${w.url}/#connections?credential=claude`);
      await expect.poll(() => new URL(page.url()).hash).toBe('#settings/ai/models');

      // All sign-ins: used by models, and Unused with Remove
      await page.goto(`${w.url}/#connections/sign-ins/models`);
      await page.waitForSelector('[data-sign-group="models"]:not([hidden]) [data-model-signin="claude"] [data-used-by-models]');
      expect(await page.textContent('[data-sign-group="models"] [data-model-signin="claude"]')).toContain('opus-plan');
      await page.goto(`${w.url}/#connections/sign-ins/unused`);
      await page.waitForSelector('[data-sign-group="unused"]:not([hidden]) [data-unused-signin="linear-old"]');
      expect(await page.getAttribute('[data-unused-use="linear-old"]', 'href')).toBe('#connect/linear');
      await shot('conn-states-unused-1440-haze');
      page.once('dialog', (d) => void d.accept());
      await page.click('[data-unused-remove="linear-old"]');
      await expect.poll(async () => ((await get('/api/connections')) as { connections: { name: string }[] }).connections.map((c) => c.name)).not.toContain('linear-old');
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 90_000);
});
