/**
 * Screenshots of where an agent's tickets come from (owner 2026-12-29 and "Sources
 * (4 routed)" looked like the same thing): the agent page's Connections and Jobs, with the sample resources plus
 * auto-filing whose label one job has, Haze at 1440 and 390. Only those blocks are kept for the picture (the old
 * page's Sources block too). Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-agent-sources-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  const pol = join(res, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('  wip: 3\n', '  wip: 3\n  improve:\n    autoFile: { tracker: platform-jira, kinds: [theme], labels: [ci-red] }\n'));
  const pb = join(res, 'playbooks', 'p5-red-ci.yaml');
  writeFileSync(pb, readFileSync(pb, 'utf8').replace('  match:\n', '  match:\n    labels: [ci-red]\n'));
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened`)));
  });
  return { url: `http://127.0.0.1:${port}`, code: () => totp(secret, stepAt(Date.now())), stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW && !!SHOTS)('agent sources screenshots', () => {
  it('Connections and Jobs of an agent page; Haze 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await page.goto(`${w.url}/#settings/ai/agents`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(`${w.url}/#settings/ai/agents/ci-fixer?recipe=p5-red-ci`);
        await page.reload();
        await page.waitForSelector('[data-agent-page="ci-fixer"] ~ [data-blk=problems] [data-recipe="p5-red-ci"][open]');
        await page.waitForTimeout(600);
        await page.evaluate(() => {
          for (const s of document.querySelectorAll<HTMLElement>('.sg-main section.blk')) if (!['access', 'problems', 'sources'].includes(s.dataset.blk!)) s.style.display = 'none';
          scrollTo(0, 0); document.getElementById('toast')?.classList.remove('on');
        });
        await page.screenshot({ path: join(SHOTS!, `${pre}agent-sources-${width}-haze.png`), fullPage: true });
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
