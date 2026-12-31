/**
 * A work item that waits for you is actionable where it is shown (owner 2026-12-22): the decision it links with its
 * options, a pending proposal it names with Approve, Mark done, Not needed (with a comment, kept in its history),
 * Ask in chat; one with nothing left to decide says so, is not counted as waiting for you, and closes with one click.
 * A real serve with sample data; the proposal is stubbed into /api/inbox (page.route) in the shape core sends.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes previews (1440 and 390, dusk).
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

type Page = import('playwright-core').Page;

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

/** Open a work item as a job (Inbox → Jobs → Ours) and wait for its session. */
async function job(page: Page, id: number) {
  await page.click(`[data-job-row="work-${id}"] .nti`);
  await page.waitForSelector(`[data-job-detail="work-${id}"] [data-work="${id}"]`);
}

describe.skipIf(!PW)('work waiting for you: actionable where it is shown', () => {
  it('decision inline, proposal inline, stale not counted and closed, Mark done, Not needed, Ask in chat (1440 and 390)', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-work-act-'));
    const token = 'a'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const base = `http://127.0.0.1:${port}`;
    const mk = async (name: string, scopes: string[]) => (await (await fetch(`${base}/api/settings/mcp/${name}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make', scopes }) })).json() as { token: string }).token;
    const dev = await mk('dev-board', ['work:report']);
    const asker = await mk('coordinator', ['decisions:ask']);
    type Res = { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, { id: number }> };
    const tool = async (t: string, name: string, args: Record<string, unknown>) => ((await (await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()) as { result: Res }).result;
    // MCP refuses waiting-owner with nothing to act on
    const bad = await tool(dev, 'work_start', { title: 'Sudo lines', status: 'waiting-owner', progress: 'owner: host sudo lines for #22' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/waiting-owner needs something the person can act on/);
    const dec = (await tool(asker, 'ask_decision', { title: 'Publish the site mirror?', question: 'Publish it now or after the review?', options: [{ label: 'Publish now', recommended: true }, { label: 'After the review' }] })).structuredContent.decision.id;
    const site = (await tool(dev, 'work_start', { title: 'Site mirror', product: 'site', key: 'site', status: 'waiting-owner', decision: dec, progress: 'ready to publish' })).structuredContent.item.id;
    const rev = (await tool(dev, 'work_start', { title: 'Review the release notes', product: 'dop', repo: 'acme/dop', key: 'rev', status: 'waiting-owner', progress: 'please review issue #31', links: ['https://git.example.com/acme/dop/pulls/30'] })).structuredContent.item.id;
    const old = (await tool(dev, 'work_start', { title: 'Runner image', product: 'ci', key: 'old', status: 'waiting-owner', progress: 'owner: review issue #12' })).structuredContent.item.id;
    // a proposal that still waits, as core sends it (stubbed: making a real one needs a second person)
    const at = Date.now() - 3_600_000;
    const sudo = { id: 9001, title: 'Host sudo lines', status: 'waiting-owner', product: 'dop', kind: 'ops', links: [], createdBy: 'mcp:dev-board', created: at, updated: at + 1000, duration: 3_600_000,
      progress: 'owner: approve proposal #67 (sudo lines on the build host)', needsOwner: 'actionable', covered: true, refs: { proposals: [{ id: 67, status: 'proposed', pending: true }], tasks: [], issues: [] },
      act: { proposals: [{ id: 67, kind: 'ToolServer', name: 'build-host', workspace: null, version: 3, by: 'bob', at, why: 'sudo for the image build', because: ['a W1 server'], changes: ['sudo: + /usr/bin/docker'], diff: [], anyone: false, isNew: false, mayApprove: true }], approvals: [] } };
    // and one whose proposals were all decided: nothing left to decide
    const stale = { ...sudo, id: 9002, title: 'Old sudo request', progress: 'owner: approve proposals #60/#61', needsOwner: 'stale', covered: undefined, updated: at,
      refs: { proposals: [{ id: 60, status: 'running', pending: false }, { id: 61, status: 'rejected', pending: false }], tasks: [], issues: [] }, act: { proposals: [], approvals: [] } };
    let stub = true;
    const posted: string[] = [];
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      // the whole suite runs browsers side by side on a capped machine: live redraws may take longer than alone
      page.context().setDefaultTimeout(90_000);
      await page.context().route('**/api/inbox', safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        const real = await (await r.fetch()).json() as { work: { active: unknown[] } };
        await r.fulfill({ json: stub ? { ...real, work: { ...real.work, active: [sudo, stale, ...real.work.active] } } : real });
      }));
      await page.context().route('**/api/settings/proposals/67/approve', safeRoute(async (r) => { posted.push(r.request().url().replace(base, '')); await r.fulfill({ json: { status: 'running', version: 4, resumed: [] } }); }));
      await page.context().route('**/api/work/9002/close', safeRoute(async (r) => { posted.push(`${r.request().url().replace(base, '')} ${r.request().postData()}`); await r.fulfill({ json: { ...stale, status: 'done' } }); }));
      // our development is Inbox → Jobs → Ours: each item opens as a job, its actions in its session
      await page.goto(`${base}/#inbox/work`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-jobs-f=ours][aria-pressed=true]');
      await job(page, site);
      await page.waitForSelector(`[data-work="${site}"] [data-decision="${dec}"]`);
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      // only what you can act on counts as waiting for you: site, sudo, rev, old; the stale one is said apart
      expect(await page.textContent('[data-work-summary]')).toBe('4 waiting for you · 1 with nothing left to decide');
      expect(await page.textContent('[data-job-row="work-9002"] [data-job-chip]')).toBe('Nothing left to decide');
      await job(page, 9002);
      expect(await page.textContent('[data-work="9002"] [data-work-chip]')).toBe('Nothing left to decide');
      expect(await page.textContent('[data-work="9002"] [data-work-stale]')).toContain('Nothing left to decide — close?');
      expect(await page.textContent('[data-work="9002"] [data-work-ref="proposal:60"]')).toBe('proposal #60 approved');
      await job(page, rev);
      expect(await page.textContent(`[data-work="${rev}"] [data-work-ref=issue]`)).toBe('issue #31');
      expect(await page.getAttribute(`[data-work="${rev}"] [data-work-ref=issue]`, 'href')).toBe('https://git.example.com/acme/dop/issues/31');
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, 'work-actionable-1440-dusk.png'), fullPage: true });
      }
      // Needs you has a row for each issue-only item (rev, old), never the stale one; the decision is a row of its own
      // and its work item is not counted a second time
      await page.click('[data-itab=needs]');
      await page.waitForSelector('[data-needs-top] [data-sec=workyou]');
      expect(await page.$$eval('[data-needs-top] [data-sec=workyou]', (xs) => xs.map((x) => x.getAttribute('data-key')).sort())).toEqual([`work:${old}`, `work:${rev}`].sort());
      expect(await page.locator('[data-needs-top] [data-sec=decisions]').count()).toBe(1);
      expect(await page.locator('[data-needs-top] [data-key="work:9002"], [data-needs-top] [data-key="work:9001"]').count()).toBe(0);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'work-needs-you-1440-dusk.png'), fullPage: true });
      await page.click('[data-itab=tasks]');
      await job(page, 9001);
      await page.waitForSelector('[data-work="9001"] [data-proposal-approve="67"]');
      // the proposal: Approve right on the item
      await page.click('[data-work="9001"] [data-proposal-approve="67"]');
      await expect.poll(() => posted.slice()).toContain('/api/settings/proposals/67/approve');
      // the stale one: Close
      await job(page, 9002);
      await page.click('[data-work="9002"] [data-work-close="9002"]');
      await expect.poll(() => posted.at(-1)).toBe('/api/work/9002/close {"outcome":"done","comment":"nothing left to decide"}');
      stub = false;
      // Ask in chat opens the Inbox chat about it
      await job(page, old);
      await page.click(`[data-work="${old}"] [data-work-chat="${old}"]`);
      await page.waitForSelector(`[data-work="${old}"].sel`);
      // the decision: answered on the item, then nothing is left to decide there
      await job(page, site);
      await page.click(`[data-work="${site}"] [data-dec-option="1"]`);
      await page.waitForSelector(`[data-work="${site}"][data-needs-owner=stale]`);
      expect(await page.textContent(`[data-work="${site}"] [data-work-ref="decision:${dec}"]`)).toBe(`D-${dec} answered`);
      // Not needed, with a comment kept in the history
      await job(page, rev);
      // on the item's page the close buttons are in its header, beside the status (owner 2026-12-30)
      await page.click(`[data-job-detail="work-${rev}"] [data-work-closer-at=head] [data-work-mark-nn="${rev}"]`);
      await page.fill(`[data-work-mark-why="${rev}"]`, 'reviewed in the meeting');
      await page.click(`[data-work-mark-nn-confirm="${rev}"]`);
      await page.waitForSelector(`[data-work="${rev}"][data-work-status=done]`);
      expect(await page.textContent(`[data-work="${rev}"] [data-work-progress]`)).toBe('Not needed by ann: reviewed in the meeting');
      // Mark done
      await job(page, old);
      await page.click(`[data-job-detail="work-${old}"] [data-work-closer-at=head] [data-work-mark-done="${old}"]`);
      await page.waitForSelector(`[data-work="${old}"][data-work-status=done]`);
      await job(page, site);
      await page.click(`[data-work="${site}"] [data-work-close="${site}"]`);
      await page.waitForSelector(`[data-work="${site}"][data-work-status=done]`);
      for (const id of [site, rev, old]) { await job(page, id); expect(await page.locator(`[data-work="${id}"] [data-work-act]`).count()).toBe(0); }
      await job(page, rev);
      await page.click(`[data-work-history="${rev}"] > summary`);
      await page.waitForFunction((id) => (document.querySelector(`[data-work-history="${id}"]`)?.textContent || '').includes('Not needed by ann'), rev);
      const one = await (await fetch(`${base}/api/work/${rev}`, { headers: { Authorization: `Bearer ${token}` } })).json() as { history: { by: string; progress?: string }[] };
      expect(one.history.at(-1)).toMatchObject({ by: 'ann', progress: 'Not needed by ann: reviewed in the meeting' });
      // 390 wide (dusk): the actions wrap, nothing sticks out
      stub = true;
      // a fresh page (the chat sheet opened above stays out of the picture)
      const phone = await page.context().newPage();
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.setViewportSize({ width: 390, height: 844 });
      await phone.goto(`${base}/#inbox/tasks/work-9001`);
      await phone.waitForSelector('[data-work="9001"] [data-proposal-approve="67"]');
      await phone.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await phone.waitForTimeout(200);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (SHOTS) await phone.screenshot({ path: join(SHOTS, 'work-actionable-390-dusk.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 300_000);
});
