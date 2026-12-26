/**
 * Settings → Infrastructure → Workers, its history, in a real browser: while no worker runs, its first line says when one last ran and how many
 * tasks since then ended before a worker started; "why" lists them with the reason of their last move. The line
 * follows the store without a reload (the page's one event stream), times in the viewer's zone, 24 h.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps the previews.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionLog, makeRedactor } from '@devops-operator/core';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.runIf(!!PW)('Settings → Workers: worker history says what happened since the last worker', () => {
  it('last run, tasks that ended before a worker with why, live without a reload, 24 h', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-wkhist-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'];
    const out: string[] = [];
    await run(['api', 'token', 'add', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
    const token = out.join('\n').split('\n')[0]!;
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    // what core wrote before: one worker ran in the afternoon (15:00 UTC, 16:00 in Berlin), then a task failed without one
    const ran = Date.now() - 2 * 86_400_000;
    const at = new Date(ran); at.setUTCHours(15, 0, 0, 0);
    // the store's clock: the afternoon two days ago while the worker runs, now after it
    let then: number | null = at.getTime();
    const st = openProfileState(join(dir, 'data'), 'acme', { now: () => then ?? Date.now() });
    const log = new SessionLog({ store: st, workspace: 'acme', redact: makeRedactor(), now: () => at.getTime(), flushMs: 1 });
    st.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'resize', state: 'Done', created: at.getTime() - 60_000 });
    log.text('PLAT-2', 'plan', 'did it');
    log.end('PLAT-2', 'Done');
    then = null;
    const fail = (key: string, title: string, why: string) => {
      st.upsertTask({ key, workspace: 'acme', title, state: 'Failed', created: Date.now() });
      st.audit({ actor: 'anna', kind: 'task.state', task: key, data: { from: 'Clarifying', to: 'Failed', reason: why } });
    };
    fail('OPS-1', 'Disk full on a server', 'stopped by anna: stopped from the dashboard');
    st.upsertTask({ key: 'FIX-1', workspace: 'acme', title: 'asks a question', state: 'Clarifying', created: Date.now() });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 }, locale: 'en-US', timezoneId: 'Europe/Berlin' });
      page.setDefaultTimeout(60_000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-itab]');
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/workers`);
      const line = '[data-sessions-since] summary';
      await page.waitForSelector(line);
      const text = (await page.textContent(line))!;
      expect(text).toMatch(/Last worker run: [123]d ago/);
      expect(text).toContain('16:00');
      expect(text).not.toMatch(/\b(AM|PM)\b/);
      expect(text).toContain('1 task since then ended before a worker started');
      expect(text).toContain('1 waits for an answer, an approval or a slot');
      expect(await page.isVisible('[data-ended-task="OPS-1"]')).toBe(false);
      await page.click(`${line} >> text=why →`);
      await page.waitForSelector('[data-ended-task="OPS-1"]');
      expect(await page.textContent('[data-ended-task="OPS-1"]')).toContain('Stopped by anna: stopped from the dashboard');
      expect(await page.getAttribute('[data-ended-task="OPS-1"] a', 'href')).toBe('#task/OPS-1');
      expect(await page.isVisible('[data-sessions] [data-worker="PLAT-2"]')).toBe(true);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'worker-history-since.png'), fullPage: true });
      // another one fails now: the line follows without a reload
      fail('OPS-2', 'Disk full again', 'stopped by anna: not needed');
      await page.waitForSelector(`${line}:has-text("2 tasks since then ended before a worker started")`);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; st.close(); }
  }, 120_000);
});
