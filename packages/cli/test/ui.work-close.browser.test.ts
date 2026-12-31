/**
 * A person closes a work item from the board at any open status (owner 2026-12-30): Mark done and Not needed beside
 * its status on its page (#inbox/tasks/work-<id>) and on hover in its row of Inbox → Tasks (the list on its own; the
 * narrow list beside an open item leaves them to its header); Not needed takes an
 * optional reason; the toast's Undo puts it back as it was. A token gets 403; the reporter still ends its own item.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes previews (1440 and 390, haze).
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.skipIf(!PW)('work items: Mark done and Not needed at every open status', () => {
  it('row hover and page header; Not needed with a reason; Undo; moves to ended; tokens refused (1440 and 390)', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-work-close-'));
    const token = 'c'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const base = `http://127.0.0.1:${port}`;
    const dev = (await (await fetch(`${base}/api/settings/mcp/dev-board`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make', scopes: ['work:report'] }) })).json() as { token: string }).token;
    type Res = { isError?: boolean; structuredContent: { item: { id: number; status: string }; id: number; status: string } };
    const tool = async (name: string, args: Record<string, unknown>) => ((await (await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${dev}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()) as { result: Res }).result;
    const run = (await tool('work_start', { title: 'Nav reorder', product: 'dop', repo: 'acme/dop', key: 'nav', progress: 'moving the menu' })).structuredContent.item.id;
    const ci = (await tool('work_start', { title: 'Docs pass', product: 'dop', key: 'docs', status: 'waiting-ci', progress: 'merged, waits for the train' })).structuredContent.item.id;
    const bl = (await tool('work_start', { title: 'Runner image', product: 'ci', key: 'img', status: 'blocked', progress: 'no arm64 runner' })).structuredContent.item.id;
    const agent = (await tool('work_start', { title: 'Agent closes its own', product: 'dop', key: 'own', status: 'running' })).structuredContent.item.id;
    const item = async (id: number) => (await (await fetch(`${base}/api/work/${id}`, { headers: { Authorization: `Bearer ${token}` } })).json()) as { status: string; progress?: string; history: { by: string; status?: string; progress?: string }[] };
    // an API token (as the coordinator's) is refused: only a person signed in closes from the board
    expect((await fetch(`${base}/api/work/${run}/close`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(403);
    expect((await fetch(`${base}/api/work/${run}/close`, { method: 'POST', headers: { Authorization: `Bearer ${dev}`, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.context().setDefaultTimeout(90_000);
      await page.goto(`${base}/#inbox/tasks?wide&f=ours`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'haze'; });
      const row = (id: number) => `[data-job-row="work-${id}"]`;
      await page.waitForSelector(`${row(bl)} [data-work-closer-at=row]`, { state: 'attached' });
      // every open status has them in its row; hidden until the row is hovered (a mouse screen)
      for (const id of [run, ci, bl]) expect(await page.locator(`${row(id)} [data-work-mark-done="${id}"]`).count()).toBe(1);
      expect(await page.isVisible(`${row(run)} [data-work-mark-done="${run}"]`)).toBe(false);
      await page.hover(`${row(run)} .nti`);
      await page.waitForSelector(`${row(run)} [data-work-mark-done="${run}"]`, { state: 'visible' });
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, 'work-close-row-1440-haze.png') }); }
      // Mark done from the row: the toast says so, the row moves to ended; Undo puts it back running
      await page.click(`${row(run)} [data-work-mark-done="${run}"]`);
      await page.waitForSelector(`${row(run)}[data-jg=done]`);
      expect(await page.textContent('#toast')).toContain(`work ${run}: marked done`);
      expect(await item(run)).toMatchObject({ status: 'done', progress: 'Marked done by ann' });
      await page.click('#toast button:has-text("Undo")');
      await page.waitForSelector(`${row(run)}[data-jg=running]`);
      expect((await item(run)).status).toBe('running');
      // Not needed from the row, with a reason (Enter sends)
      await page.hover(`${row(ci)} .nti`);
      await page.click(`${row(ci)} [data-work-mark-nn="${ci}"]`);
      await page.fill(`[data-work-mark-why="${ci}"]`, 'folded into the docs PR');
      await page.press(`[data-work-mark-why="${ci}"]`, 'Enter');
      await page.waitForSelector(`${row(ci)}[data-jg=done]`);
      expect((await item(ci)).progress).toBe('Not needed by ann: folded into the docs PR');
      // the item's page: the buttons beside its status in the header
      await page.goto(`${base}/#inbox/tasks/work-${bl}`);
      await page.waitForSelector(`[data-job-detail="work-${bl}"] .jdt [data-work-closer-at=head] [data-work-mark-nn="${bl}"]`);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'work-close-page-1440-haze.png') });
      await page.click(`[data-work-closer-at=head] [data-work-mark-nn="${bl}"]`);
      await page.fill(`[data-work-mark-why="${bl}"]`, 'image built by hand');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'work-close-reason-1440-haze.png') });
      await page.click(`[data-work-mark-nn-confirm="${bl}"]`);
      await page.waitForSelector(`[data-job-detail="work-${bl}"] [data-work="${bl}"][data-work-status=done]`);
      expect(await page.locator(`[data-job-detail="work-${bl}"] [data-work-closer]`).count()).toBe(0);
      const h = (await item(bl)).history.at(-1)!;
      expect(h).toMatchObject({ by: 'ann', status: 'done', progress: 'Not needed by ann: image built by hand' });
      await page.click('#toast button:has-text("Undo")');
      await page.waitForSelector(`[data-job-detail="work-${bl}"] [data-work="${bl}"][data-work-status=blocked]`);
      await page.waitForSelector(`[data-work-closer-at=head] [data-work-mark-done="${bl}"]`);
      // the agent's own path is unchanged: work_done over MCP
      expect((await tool('work_done', { id: agent, progress: 'merged' })).structuredContent).toMatchObject({ id: agent, status: 'done' });
      // 390 wide, haze: the header buttons wrap under the title, the row shows them without hover, nothing sticks out
      const phone = await (await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage();
      phone.on('pageerror', (e) => errors.push(e.message));
      phone.context().setDefaultTimeout(90_000);
      await phone.goto(`${base}/#inbox/tasks/work-${run}`);
      await phone.fill('input[aria-label="API token"]', token);
      await phone.click('button:has-text("Sign in")');
      await phone.evaluate(() => { document.documentElement.dataset.theme = 'haze'; });
      await phone.waitForSelector(`[data-work-closer-at=head] [data-work-mark-done="${run}"]`, { state: 'visible' });
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (SHOTS) await phone.screenshot({ path: join(SHOTS, 'work-close-page-390-haze.png') });
      await phone.goto(`${base}/#inbox/tasks`);
      await phone.waitForSelector(`${row(run)} [data-work-mark-done="${run}"]`, { state: 'attached' });
      // a touch screen has no hover: the buttons are on the row from the start
      if (await phone.evaluate(() => matchMedia('(hover: none)').matches)) expect(await phone.isVisible(`${row(run)} [data-work-mark-done="${run}"]`)).toBe(true);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (SHOTS) await phone.screenshot({ path: join(SHOTS, 'work-close-list-390-haze.png') });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 300_000);
});
