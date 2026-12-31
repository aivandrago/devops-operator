/**
 * The task page (#task/<key>) on a real serve, no stubs: opened cold and after the Inbox's task list (the list reads
 * `/api/tasks?view=list`, the task page its own detail), it draws its head, its plan and its chat, never an error
 * banner. A detail without some of its lists (an older core, a part that failed to read) still draws the page.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

describe.skipIf(!PW)('the task page opens', () => {
  let b: Browser;
  let url = '';
  let token = '';
  const ac = new AbortController();
  let done!: Promise<number>;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-taskpage-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'node group resized (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const out: string[] = [];
    await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
    token = out[0]!.split('\n')[0]!;
    await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], { out: () => undefined, err: () => undefined });
    let port = 0;
    await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    url = `http://127.0.0.1:${port}`;
    // the loop triages and plans it: the detail has a plan (so the page draws its Plan table)
    const deadline = Date.now() + 30_000;
    for (;;) {
      const r = await fetch(`${url}/api/tasks/PLAT-7`, { headers: { Authorization: `Bearer ${token}` } });
      const v = await r.json() as { plan?: unknown };
      if (v.plan) break;
      if (Date.now() > deadline) throw new Error('PLAT-7 got no plan');
      await new Promise((r2) => setTimeout(r2, 200));
    }
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
  }, 90_000);
  afterAll(async () => { await b?.close(); ac.abort(); await done; });

  const signedIn = async (errors: string[]) => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${url}/#inbox/needs`);
    await page.fill('input[aria-label="API token"]', token);
    await page.click('button:has-text("Sign in")');
    await page.waitForSelector('[data-itab]', { timeout: 20_000 });
    return page;
  };
  const drawn = async (page: Page, how: string) => {
    await page.waitForSelector('[data-task-back]', { timeout: 15_000 });
    await page.waitForSelector('#app h2:has-text("Plan v")', { timeout: 15_000 });
    expect(await page.textContent('#app h1'), how).toContain('PLAT-7');
    expect(await page.$$eval('#app .err', (xs) => xs.map((x) => (x.textContent || '').trim()).filter(Boolean)), how).toEqual([]);
  };

  it('cold, after the Inbox task list, and back again: the head, the plan, no error banner', async () => {
    const errors: string[] = [];
    const page = await signedIn(errors);
    // cold: straight to the address
    await page.goto(`${url}/#task/PLAT-7`);
    await drawn(page, 'cold');
    // after the Inbox's task list (it reads the list form of /api/tasks), by a click on its row's task page link
    await page.goto(`${url}/#inbox/tasks`);
    await page.waitForSelector('[data-jobs-list] [data-job-row="PLAT-7"]', { timeout: 15_000 });
    await page.goto(`${url}/#inbox/tasks/PLAT-7`);
    await page.waitForSelector('[data-job-detail="PLAT-7"]');
    await page.goto(`${url}/#task/PLAT-7`);
    await drawn(page, 'after the list');
    // a reload on the page itself
    await page.reload();
    await drawn(page, 'reload');
    expect(errors).toEqual([]);
    await page.close();
  }, 90_000);

  it('a detail without its lists still draws the page: the head and the plan, no blank page', async () => {
    const errors: string[] = [];
    const page = await signedIn(errors);
    await page.route(/\/api\/tasks\/PLAT-7$/, safeRoute(async (r) => {
      if (r.request().method() !== 'GET') return r.continue();
      const j = await (await r.fetch()).json() as Record<string, unknown>;
      for (const k of ['approvals', 'steps', 'audit', 'questions', 'comments', 'assumptions']) delete j[k]; delete j.errors;
      await r.fulfill({ json: j });
    }));
    await page.goto(`${url}/#task/PLAT-7`);
    await drawn(page, 'lists missing');
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);
});
