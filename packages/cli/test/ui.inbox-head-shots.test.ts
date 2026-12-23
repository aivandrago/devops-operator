/**
 * Screenshots of the top of the Inbox (SPEC §11.0): the header row with what needs you and the bars for spend, sources
 * and jobs, light and dark, at 1440 and 390 px. Sample data only (a scripted profile; spend and jobs set on the fleet
 * answer). Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files (e.g. before-, after-).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { openWorkspaceState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.runIf(!!PW && !!SHOTS)('inbox header screenshots', () => {
  it('calm and busy, light and dark, 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ihead-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const out: string[] = [];
    await run(['api', 'token', 'add', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
    const token = out[0]!.split('\n')[0]!;
    await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], { out: () => undefined, err: () => undefined });
    const st = openWorkspaceState(join(dir, 'data'), 'acme');
    const now = Date.now();
    for (let i = 23; i >= 0; i--) {
      const at = now - i * 3_600_000 - 60_000;
      st.addPollerRun({ component: 'slack:devops-slack', ok: true, read: 3 + ((i * 7) % 11), byCode: 3, byModel: 1, at });
      if (i > 2) st.addPollerRun({ component: 'source:skt-staging', ok: true, read: 6, byCode: 6, at });
    }
    st.close();
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    // the sample day (the sources summary is kept 30 s, so each state reloads the page): $0.25 of $10 and nothing running (calm); $8.40 of $10 and two jobs of three (busy)
    let busy = false;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 760 } });
      await page.route('**/api/fleet', async (route) => {
        const res = await route.fetch();
        const j = await res.json();
        j.spend = busy ? { day: 8.4, budget: 10 } : { day: 0.25, budget: 10 };
        j.wip = 3;
        j.workers = busy ? [{ task: 'PLAT-7', title: 'Resize staging node group', state: 'running', since: Date.now() - 300_000 }, { task: 'PLAT-9', title: 'Rotate the staging TLS certificate', state: 'running', since: Date.now() - 60_000 }] : [];
        await route.fulfill({ response: res, json: j });
      });
      // the feeds: every poller read fine just now (calm); the first one failed its last look (busy)
      await page.route('**/api/pollers?*', async (route) => {
        const res = await route.fetch();
        const j = await res.json();
        (j.components || []).forEach((c: { on?: boolean; warn?: unknown; last?: { ok: boolean; at: number; error?: string } }, i: number) => {
          c.on = true; delete c.warn;
          c.last = { ...(c.last || {}), ok: !(busy && i === 0), at: Date.now() - 60_000, ...(busy && i === 0 ? { error: 'HTTP 502 from the tracker' } : {}) };
        });
        await route.fulfill({ response: res, json: j });
      });
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-sources-strip]');
      await page.waitForTimeout(2500); // the loop reads the subnet source once (no cluster here: it fails)
      for (const theme of ['light', 'dark']) {
        for (const [w, hgt] of [[1440, 760], [390, 844]] as const) {
          for (const state of ['calm', 'busy']) {
            busy = state === 'busy';
            await page.setViewportSize({ width: w, height: hgt });
            await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
            await page.goto(`http://127.0.0.1:${port}/#inbox`);
            await page.reload();
            await page.waitForSelector('[data-sources-strip]');
            await page.waitForTimeout(1600);
            await page.screenshot({ path: join(SHOTS!, `${pre}${w}-${theme}-${state}.png`) });
            // keyboard focus on the spend bar shows its numbers
            if (state === 'calm' && await page.locator('[data-spend-bar]').count()) {
              await page.focus('[data-spend-bar]');
              await page.waitForTimeout(200);
              await page.screenshot({ path: join(SHOTS!, `${pre}${w}-${theme}-focus-spend.png`), clip: { x: 0, y: 0, width: w, height: 260 } });
            }
          }
        }
      }
    } finally { await b.close(); ac.abort(); }
  }, 240_000);
});
