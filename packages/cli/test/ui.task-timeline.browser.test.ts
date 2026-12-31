/**
 * The task page's one timeline (SPEC §5.6.23): the ticket's description on top, then the Jira comments (an edit and a
 * deletion too), the Slack thread, files of both places, dop's plan and steps, an approval, a question and its answer,
 * the messages sent, in order with a source badge; paged (Show earlier); filtered by source and kind in one line of
 * chips; oldest or newest first, remembered; a new message comes in live; a reply Jira gives back is shown once; the
 * Reply box is where the next message goes. Haze at 1440 and 390 px.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the screenshots (DOP_TL_BEFORE=1:
 * only the screenshots, for a build without the timeline).
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Daemon, Operator, Outbox, ScriptedModel, type Tracker } from '@devops-operator/core';
import { memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const BEFORE = process.env.DOP_TL_BEFORE === '1';
const J = 'jira:platform-jira';

function world(store: StateStore) {
  const now = Date.now();
  // the tracker's times a little after the ticket's row (written now), and before everything written later
  let at = now;
  const step = () => (at += 10);
  store.upsertTask({ key: 'PLAT-30', workspace: 'acme', title: 'Checkout is slow since the morning deploy', state: 'Executing', requester: 'Bob' });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket', data: { key: 'PLAT-30', title: 'Checkout is slow since the morning deploy', requester: 'Bob', body: 'p99 of checkout is 4 s.' } });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.full', data: { summary: 'Checkout is slow since the morning deploy', description: '## What we see\n\np99 of `checkout` went from **300 ms** to **4 s** after deploy 912.\n\n- started 09:10\n- only in eu-west', url: 'https://acme.atlassian.net/browse/PLAT-30', status: 'In Progress' } });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.comment', data: { id: '1', version: '1', author: 'Bob', at: step(), text: 'It started at 09:10, right after the deploy.' } });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.comment.full', data: { id: '1', version: '1', author: 'Bob', at: at, markdown: 'It started at **09:10**, right after the deploy.' } });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.attachment', data: { id: '10001', name: 'grafana-p99.log', mime: 'text/plain', size: 41_000, stored: false, why: 'larger than 10 MB (12 MB): open it in the ticket', author: 'Bob', created: step() } });
  store.audit({ task: 'PLAT-30', actor: 'slack:Eve', kind: 'slack.thread', data: { channel: 'C1', ts: '7.1', how: 'named' } });
  store.audit({ task: 'PLAT-30', actor: 'slack:Eve', kind: 'slack.context', data: { channel: 'C1', ts: '7.2', thread: '7.1', text: 'Same on the mobile app, I can confirm.' } });
  store.audit({ task: 'PLAT-30', actor: 'slack:Eve', kind: 'slack.file', data: { id: 'F7', name: 'trace.txt', mime: 'text/plain', size: 900, stored: false, why: 'not read yet', author: 'Eve' } });
  store.audit({ task: 'PLAT-30', actor: 'core', kind: 'task.state', data: { from: 'Triaged', to: 'Planned', reason: 'the plan is ready' } });
  const plan = store.addPlan('PLAT-30', [{ id: 's1', tier: 'R', do: 'Read the checkout latency per region' }, { id: 's2', tier: 'W1', do: 'Roll checkout back to build 911' }] as never);
  store.audit({ task: 'PLAT-30', actor: 'coordinator', kind: 'plan', data: { version: plan.version } });
  store.setStep({ task: 'PLAT-30', step: 's1', planVersion: plan.version, tier: 'R' as never, state: 'done' });
  store.audit({ task: 'PLAT-30', actor: 'core', kind: 'approval.requested', data: { step: 's2', tier: 'W1', approvers: ['ann'] } });
  const ask = store.audit({ task: 'PLAT-30', actor: 'task-agent', kind: 'ask.asked', data: { task: 'PLAT-30', kind: 'step', step: 's2', questions: [{ id: 'q1', text: 'May checkout roll back during the sale?', node: 'task:PLAT-30' }] } });
  store.audit({ task: 'PLAT-30', actor: 'ann', kind: 'ask.answered', data: { id: ask.seq, answers: [{ q: 'q1', text: 'Yes, the sale starts at 18:00.' }] } });
  store.audit({ task: 'PLAT-30', actor: 'ann', kind: 'approval.approved', data: { step: 's2', planVersion: plan.version, comment: 'go' } });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.comment', data: { id: '1', version: '1@2', author: 'Bob', at: now + 10, edited: step(), text: 'It started at 09:10 UTC, right after deploy 912.' } });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.comment', data: { id: '2', version: '2', author: 'Eve', at: step(), text: 'wrong ticket, sorry' } });
  store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.comment.deleted', data: { id: '2' } });
  // a long thread: more than a page
  for (let i = 0; i < 56; i++) store.audit({ task: 'PLAT-30', actor: `slack:${i % 2 ? 'Eve' : 'Mo'}`, kind: 'slack.context', data: { channel: 'C1', ts: `8.${i}`, thread: '7.1', text: `checkout trace ${i}: ${400 + i * 10} ms` } });
  store.upsertTask({ key: 'PLAT-31', workspace: 'acme', title: 'Nothing yet', state: 'New' });
}

describe.skipIf(!PW)('the timeline of a task page', () => {
  it('in order with its sources, paged, filtered, both orders remembered, live, no duplicates; the Reply box at its end', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-timeline-'));
    const store = memState() as unknown as StateStore;
    world(store);
    const cat = loadCatalogue(EXAMPLES);
    const model = new ScriptedModel({});
    const posted: string[] = [];
    const t: Tracker = { source: J, name: 'Jira', poll: async () => [], comment: async (_k, _o, text) => { posted.push(text); return 'posted'; }, transition: async () => 'moved' };
    const threads = { covers: (task: string) => task === 'PLAT-30', blocked: () => undefined, reply: async () => 'posted' as const, askApproval: async () => 'posted' as const };
    const outbox = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test' });
    new Daemon({ operator: {} as never, store, trackers: [t], outbox, slack: () => ({ threads }) });
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann');
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, trackers: () => [t], trackersWrite: () => true, outbox, slackThreads: () => threads, ui: (p) => uiFile(p) });
    const { port } = await api.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const shot = async (page: import('playwright-core').Page, name: string, sel?: string) => {
      if (!SHOTS) return;
      await page.evaluate(() => document.getElementById('toast')?.classList.remove('on'));
      if (sel) await page.locator(sel).first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    };
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('response', async (r) => { if (r.status() >= 500) errors.push(`${r.status()} ${r.url()} ${await r.text().catch(() => '')}`); });
      await page.goto(`${base}/`);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); localStorage.removeItem('dop-timeline-order'); });
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-itab]', { timeout: 30_000 }).catch((e: Error) => { throw new Error(`${e.message}\n${errors.join('\n')}`); });
      await page.evaluate(() => { location.hash = '#task/PLAT-30'; });
      if (BEFORE) {
        await page.waitForSelector('[data-reply-box="PLAT-30"]');
        for (const [width, height] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width, height });
          await shot(page, `timeline-before-${width}-haze`, '[data-ticket-desc], [data-sec=ticket]');
          await shot(page, `timeline-before-${width}-haze-reply`, '[data-reply-box]');
        }
        return;
      }
      const tl = '[data-timeline="PLAT-30"]';
      await page.waitForSelector(`${tl} [data-tl-list] [data-tl-item]`);
      // the description on top; the newest page of 50, oldest first, with what is before it behind Show earlier
      expect(await page.locator('[data-ticket-desc] li').allTextContents()).toEqual(['started 09:10', 'only in eu-west']);
      const all = Number(await page.getAttribute(`${tl} [data-tl-chip=all]`, 'data-n'));
      expect(all).toBeGreaterThan(70);
      expect(await page.locator(`${tl} [data-tl-item]`).count()).toBe(50);
      expect(await page.getAttribute(`${tl} [data-tl-earlier]`, 'data-tl-earlier')).toBe(String(all - 50));
      await shot(page, 'timeline-1440-haze', '[data-sec=timeline]');
      await page.click(`${tl} [data-tl-earlier]`);
      await page.waitForFunction(([s, n]) => document.querySelectorAll(`${s} [data-tl-item]`).length === n, [tl, all] as const);
      expect(await page.locator(`${tl} [data-tl-earlier]`).count()).toBe(0);
      // in order: the ticket first, its sources on the badges
      const first = page.locator(`${tl} [data-tl-item]`).first();
      expect(await first.getAttribute('data-tl-kind')).toBe('ticket');
      expect(await first.locator('.tl-src').textContent()).toBe('Jira');
      const times = await page.locator(`${tl} [data-tl-item] time`).evaluateAll((ts) => ts.map((x) => Date.parse(x.getAttribute('datetime')!)));
      expect(times).toEqual([...times].sort((a, c) => a - c));
      // the comments: the first version marked edited (rich), the new version, the deleted one struck and said
      expect(await page.locator(`${tl} [data-comment="1"][data-comment-rich] b`).first().textContent()).toBe('09:10');
      expect(await page.locator(`${tl} [data-tl-edited]`).count()).toBe(1);
      expect(await page.locator(`${tl} [data-tl-deleted]`).count()).toBe(1);
      expect(await page.locator(`${tl} [data-tl-item]`, { hasText: 'deleted a comment' }).count()).toBe(1);
      // files of both places, each with why it is not kept
      expect(await page.locator(`${tl} [data-tl-file=jira] [data-ticket-skipped]`).textContent()).toContain('larger than 10 MB');
      expect(await page.locator(`${tl} [data-tl-file=slack]`).count()).toBe(1);
      expect(await page.textContent(tl)).toContain('May checkout roll back during the sale?\n→ Yes, the sale starts at 18:00.');
      // filters: one source, then a kind of it, then All; the counts are the task's
      await page.click(`${tl} [data-tl-chip="src:jira"]`);
      await page.waitForSelector(`${tl} [data-tl-chip="src:jira"][aria-pressed=true]`);
      expect(new Set(await page.locator(`${tl} [data-tl-item]`).evaluateAll((xs) => xs.map((x) => x.getAttribute('data-tl-source'))))).toEqual(new Set(['jira']));
      await page.click(`${tl} [data-tl-chip="kind:file"]`);
      await page.waitForFunction((s) => document.querySelectorAll(`${s} [data-tl-item]`).length === 1, tl);
      expect(await page.getAttribute(`${tl} [data-tl-item]`, 'data-tl-kind')).toBe('file');
      // one line of chips and the order at 1440
      const bar = await page.locator(`${tl} [data-tl-bar]`).boundingBox();
      expect(bar!.height).toBeLessThan(44);
      await page.click(`${tl} [data-tl-chip=all]`);
      await page.waitForFunction((s) => document.querySelectorAll(`${s} [data-tl-item]`).length === 50, tl);
      // a reply to Jira: sent by ann; the comment Jira gives back is not a second item
      await page.fill('[data-reply-box="PLAT-30"] textarea[data-reply-text]', 'Rolled back to 911; p99 is 310 ms again.');
      await page.click('[data-reply-box="PLAT-30"] [data-reply-add]');
      await page.waitForSelector(`${tl} [data-tl-end] [data-outbox][data-kind=reply]`);
      await page.click(`${tl} [data-tl-end] [data-outbox][data-kind=reply] [data-outbox-send]`);
      await page.waitForSelector(`${tl} [data-outbox-done]`);
      expect(posted).toEqual(['Rolled back to 911; p99 is 310 ms again.']);
      expect(await page.textContent(`${tl} [data-outbox-done]`)).toContain('sent by ann');
      store.audit({ task: 'PLAT-30', actor: J, kind: 'ticket.comment', data: { id: '9', version: '9', author: 'dop', at: Date.now(), text: 'Rolled back to 911; p99 is 310 ms again.' } });
      // live: a new message in the thread comes in by itself, at the end
      store.audit({ task: 'PLAT-30', actor: 'slack:Mo', kind: 'slack.context', data: { channel: 'C1', ts: '9.1', thread: '7.1', text: 'Confirmed, checkout is fast again.' } });
      await page.waitForFunction((s) => document.querySelector(`${s} [data-tl-list]`)?.lastElementChild?.textContent?.includes('checkout is fast again'), tl, { timeout: 15_000 });
      expect(await page.locator(`${tl} [data-tl-item]`, { hasText: 'Rolled back to 911' }).count()).toBe(1);
      // the Reply box is after the newest item
      expect(await page.evaluate((s) => { const l = document.querySelector(`${s} [data-tl-list]`)!; const e = document.querySelector(`${s} [data-tl-end]`)!; return !!(l.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING); }, tl)).toBe(true);
      await shot(page, 'timeline-1440-haze-end', `${tl} [data-tl-end]`);
      // newest first: the newest on top, the Reply box above it; remembered after a reload
      await page.click(`${tl} [data-tl-order=desc]`);
      await page.waitForSelector(`${tl}[data-tl-order=desc]`);
      expect(await page.locator(`${tl} [data-tl-item]`).first().textContent()).toContain('checkout is fast again');
      expect(await page.evaluate((s) => { const l = document.querySelector(`${s} [data-tl-list]`)!; const e = document.querySelector(`${s} [data-tl-end]`)!; return !!(l.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_PRECEDING); }, tl)).toBe(true);
      await page.reload();
      await page.waitForSelector(`${tl}[data-tl-order=desc] [data-tl-item]`);
      expect(await page.getAttribute(`${tl} [data-tl-order=desc]`, 'aria-pressed')).toBe('true');
      await shot(page, 'timeline-1440-haze-newest-first', '[data-sec=timeline]');
      // a phone: nothing wider than the screen, the chips scroll in their one line
      await page.evaluate(() => localStorage.setItem('dop-timeline-order', 'asc'));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await page.waitForSelector(`${tl}[data-tl-order=asc] [data-tl-item]`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      const pbar = await page.locator(`${tl} [data-tl-bar]`).boundingBox();
      expect(pbar!.height).toBeLessThan(44);
      await shot(page, 'timeline-390-haze', '[data-sec=timeline]');
      await shot(page, 'timeline-390-haze-end', `${tl} [data-tl-end]`);
      // a task with nothing yet
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => { location.hash = '#task/PLAT-31'; });
      expect(await page.textContent('[data-timeline="PLAT-31"] [data-tl-empty]')).toBe('Nothing on this task yet.');
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await api.close(); }
  }, 180_000);
});
