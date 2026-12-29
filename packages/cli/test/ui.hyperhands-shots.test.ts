/**
 * Screenshots of Settings → Infrastructure → Hyperhands service: the link form (not linked) and a linked profile with
 * sample messages and link history, Haze at 1440 and 390, Dusk at 1440. Sample data only (the linked state is set on
 * the answer of GET /api/hyperhands). Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

const H = 3_600_000;
function linked(now: number) {
  return {
    url: 'https://app.hyperhands.dev', linkId: 'lnk_4QX8M2', company: { id: 'co_1', name: 'Acme Logistics' },
    solutions: [{ id: 's1', title: 'Kubernetes upkeep' }, { id: 's2', title: 'Cloud cost watch' }],
    scopes: ['health', 'tasks', 'findings', 'messages'], accepts: ['message', 'propose_task', 'request_report'],
    linkedBy: 'ann', linkedAt: now - 9 * 24 * H, keys: ['hh-2026-12'], publicKey: 'x',
    seat: { expires: now + 6 * 24 * H, may: ['message', 'propose_task', 'request_report'], valid: true },
    state: 'active', lastOk: now - 40_000, lastError: null,
  };
}
function conversation(now: number) {
  return [
    { at: now - 26 * H, from: 'ann', text: 'Please look at the staging node group: it scales up every night at 02:00.', out: true },
    { at: now - 25 * H, from: 'Maria', text: 'Seen it: a CronJob in batch-reports asks for 6 CPUs. We proposed a task to cap it; it waits in your intake.', out: false },
    { at: now - 3 * H, from: 'ann', text: 'Approved, thanks. Can you also check the TLS certs that end in January?', out: true },
  ];
}
function history(now: number) {
  return [
    { at: now - 9 * 24 * H, actor: 'ann', kind: 'hyperhands.linked', what: 'linked to Acme Logistics' },
    { at: now - 8 * 24 * H, actor: 'ann', kind: 'hyperhands.scopes', what: 'sees health, tasks, findings, messages; may send message, propose_task, request_report' },
    { at: now - 25 * H, actor: 'hyperhands', kind: 'hyperhands.command', what: 'proposed task: Cap batch-reports CronJob CPU' },
    { at: now - 2 * H, actor: 'hyperhands', kind: 'hyperhands.command', what: 'asked for a fresh report' },
  ];
}

describe.runIf(!!PW && !!SHOTS)('hyperhands screenshots', () => {
  it('the link form and a linked profile; Haze 1440 and 390, Dusk 1440', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-hh-shots-'));
    const token = 'h'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    const errors: string[] = [];
    let mode: 'form' | 'linked' = 'form';
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/hyperhands', async (route) => {
        const res = await route.fetch();
        const j = await res.json();
        if (mode === 'linked') { const now = Date.now(); Object.assign(j, { linked: linked(now), ended: null, conversation: conversation(now), history: history(now) }); }
        else j.ended = { at: Date.now() - 30 * 24 * H, by: 'ann', reason: 'disconnected by ann' };
        await route.fulfill({ response: res, json: j });
      });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/hyperhands`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-link-form]');
      for (const [theme, w, hgt] of [['haze', 1440, 900], ['haze', 390, 844], ['dark', 1440, 900]] as const) {
        await page.setViewportSize({ width: w, height: hgt });
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        for (const m of ['form', 'linked'] as const) {
          mode = m;
          await page.reload();
          await page.waitForSelector(m === 'form' ? '[data-link-form]' : '[data-linked]');
          await page.waitForTimeout(700);
          await page.screenshot({ path: join(SHOTS!, `${pre}${m}-${w}-${theme === 'dark' ? 'dusk' : theme}.png`), fullPage: true });
        }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 120_000);
});
