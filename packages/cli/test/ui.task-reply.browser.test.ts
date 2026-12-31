/**
 * The task page's Reply box (Steps tab, under To send): a person picks where the message goes (the Jira comment on the
 * task's ticket, or the task's Slack thread), writes it, and it becomes a draft under To send with the person as its
 * author; Send posts it, and Messages sent shows who sent it. An API token is refused, to write and to send. A task with
 * nowhere to reply says so. Haze at 1440 and 390 px. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>;
 * DOP_SHOTS=<dir> writes the screenshots.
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
import { ddPick, ddValue } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.skipIf(!PW)('the Reply box of a task page', () => {
  it('writes a draft to the ticket or the Slack thread, the person sends it; a token is refused', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-reply-'));
    const store = memState() as unknown as StateStore;
    store.upsertTask({ key: 'PLAT-21', workspace: 'acme', title: 'The build host disk fills up every night', state: 'Executing' });
    store.audit({ task: 'PLAT-21', actor: 'jira:platform-jira', kind: 'ticket', data: { key: 'PLAT-21', title: 'The build host disk fills up every night', body: 'CI fails at 03:00.' } });
    store.upsertTask({ key: 'CHAT-3', workspace: 'acme', title: 'Look at the cache size', state: 'Done' });
    const cat = loadCatalogue(EXAMPLES);
    const model = new ScriptedModel({});
    const posted: { key: string; text: string }[] = [];
    const t: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async (key, _o, text) => { posted.push({ key, text }); return 'posted'; }, transition: async () => 'moved' };
    // the task's Slack thread, as the Slack service gives it: PLAT-21 has one
    const thread: { key: string; text: string }[] = [];
    const threads = {
      covers: (task: string) => task === 'PLAT-21', blocked: () => undefined,
      reply: async (c: { key: string }, _o: string, text: string) => { thread.push({ key: c.key, text }); return 'posted' as const; },
      askApproval: async () => 'posted' as const,
    };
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
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-itab]', { timeout: 30_000 });
      await page.evaluate(() => { location.hash = '#task/PLAT-21'; });
      const box = '[data-reply-box="PLAT-21"]';
      await page.waitForSelector(`${box} [data-reply-target]`);
      // the ticket first; both places listed
      expect(await ddValue(page, `${box} [data-reply-target]`)).toBe('ticket');
      await page.fill(`${box} textarea[data-reply-text]`, 'We prune the docker cache tonight at 22:00; no action on your side.');
      if (SHOTS) await page.locator(box).screenshot({ path: join(SHOTS, 'reply-box-1440.png') });
      await page.click(`${box} [data-reply-add]`);
      // a draft under To send, by ann, nothing posted yet
      const card = '[data-outbox][data-kind=reply]';
      await page.waitForSelector(card);
      expect(await page.textContent(`${card} [data-outbox-preview]`)).toBe('We prune the docker cache tonight at 22:00; no action on your side.');
      expect(await page.textContent(`${card} .hd`)).toContain('PLAT-21');
      expect(posted).toEqual([]);
      expect(await page.inputValue(`${box} textarea[data-reply-text]`)).toBe('');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-reply-draft-1440.png'), fullPage: true });
      // an API token may neither write a reply nor send one
      const id = await page.getAttribute(card, 'data-outbox');
      const viaToken = async (path: string, body: unknown) => (await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
      expect(await viaToken('/api/tasks/PLAT-21/reply', { target: 'ticket', text: 'From a script' })).toBe(403);
      expect(await viaToken(`/api/outbox/${id}/send`, {})).toBe(403);
      // the person sends it: the Jira comment, then under Messages sent with who sent it
      await page.click(`${card} [data-outbox-send]`);
      await page.waitForSelector(`[data-outbox-done="${id}"]`);
      expect(posted).toEqual([{ key: 'PLAT-21', text: 'We prune the docker cache tonight at 22:00; no action on your side.' }]);
      expect(await page.textContent(`[data-outbox-done="${id}"]`)).toContain('sent by ann');
      // to the Slack thread
      await ddPick(page, `${box} [data-reply-target]`, 'slack');
      await page.fill(`${box} textarea[data-reply-text]`, 'Thanks for the heads-up, we are on it.');
      await page.press(`${box} textarea[data-reply-text]`, 'Control+Enter');
      await page.waitForSelector(`${card} [data-target=slack]`);
      await page.click(`${card} [data-outbox-send]`);
      await expect.poll(() => thread).toEqual([{ key: 'PLAT-21', text: 'Thanks for the heads-up, we are on it.' }]);
      await page.waitForFunction(() => document.querySelectorAll('[data-outbox-done]').length === 2);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-reply-sent-1440.png'), fullPage: true });
      // a phone
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await page.waitForSelector(`${box} [data-reply-target]`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      if (SHOTS) { await page.locator(box).scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'task-reply-390.png'), fullPage: true }); }
      // nowhere to reply: no ticket of a tracker, no thread
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => { location.hash = '#task/CHAT-3'; });
      await page.waitForSelector('[data-reply-box="CHAT-3"] [data-reply-none]');
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await api.close(); }
  }, 120_000);
});
