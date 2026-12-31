/**
 * The settings page of a Service or an OrgUnit (#config/<kind>/<name>) leads back to its node in the Knowledge Tree
 * (#knowledge/tree/<node id>), in a real browser: services and teams a template made, a shared Service, a new one.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kbback-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('back to the Knowledge Tree', () => {
  it('a Service and an OrgUnit page lead back to their node in the Tree; a shared one too; a new one to the Tree', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const post = async (path: string, data: unknown) => { const r = await ctx.request.post(`${w.url}${path}`, { data, headers: { 'X-DOP': '1' } }); expect(r.status(), await r.text()).toBe(200); };
      // the org templates: a service with its team and the company
      await post('/api/templates/apply', { template: 'org-company', inputs: { name: 'acme', title: 'ACME' }, why: 'test' });
      await post('/api/templates/apply', { template: 'org-team', inputs: { name: 'platform', title: 'Platform team', parent: 'acme' }, why: 'test' });
      await post('/api/templates/apply', { template: 'org-service', inputs: { name: 'billing', title: 'Billing', team: 'platform' }, why: 'test' });
      await post('/api/config/save', { yaml: 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Service\nmetadata: { name: auth }\nspec: { title: Sign-in service }\n', why: 'test', shared: true });
      for (const [hash, node] of [['#config/Service/billing', 'service:billing'], ['#config/OrgUnit/platform', 'org:platform'], ['#config/Service/auth/shared', 'service:auth']] as const) {
        await page.goto(`${w.url}/${hash}`);
        await page.waitForSelector('[data-kind-home]');
        expect(await page.textContent('[data-kind-home]')).toBe('Knowledge Tree');
        expect(await page.getAttribute('[data-kind-home]', 'href')).toBe(`#knowledge/tree/${encodeURIComponent(node)}`);
        expect(await page.getAttribute('[data-crumbs] a', 'href')).toBe('#knowledge');
        await page.click('[data-kind-home]');
        await page.waitForFunction((n) => decodeURIComponent(location.hash) === `#knowledge/tree/${n}`, node);
        await page.waitForSelector(`[data-tree-pane] [data-knode="${node}"]`);
      }
      // a new one is no node yet: back to the Tree itself
      await page.goto(`${w.url}/#config/new/blank/Service`);
      await page.waitForSelector('[data-kind-home]');
      expect(await page.getAttribute('[data-kind-home]', 'href')).toBe('#knowledge/tree');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
