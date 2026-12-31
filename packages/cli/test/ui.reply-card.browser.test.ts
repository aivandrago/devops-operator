/**
 * The reply card (SPEC §7.2): every prepared message — dop's drafts for the task's Slack thread and its ticket comment,
 * a person's own reply — is one card: where it goes, exactly the text that goes (rendered as it will look there), and
 * three actions. dop's: Send, Regenerate (a new version with the task as it is now; progress while it writes; Undo),
 * Cancel (Undo). A person's: Send, Edit, Cancel. The same card in Needs you. Haze at 1440 and 390 px. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the screenshots.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Daemon, Operator, Outbox, ScriptedModel, type StructuredRequest, type StructuredResult, type Tracker } from '@devops-operator/core';
import { memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

/** The scripted model, held at a gate while the test looks at the card writing. */
class SlowModel extends ScriptedModel {
  gate: Promise<void> = Promise.resolve();
  override async structured<T>(req: StructuredRequest): Promise<StructuredResult<T>> { await this.gate; return super.structured<T>(req); }
}

describe.skipIf(!PW)('the reply card', () => {
  it('shows where it goes and what goes; Send, Regenerate with Undo, Cancel with Undo; a person\'s reply: Send, Edit, Cancel', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-rcard-'));
    const store = memState() as unknown as StateStore;
    store.upsertTask({ key: 'PLAT-21', workspace: 'acme', title: 'The build host disk fills up every night', state: 'Executing' });
    store.audit({ task: 'PLAT-21', actor: 'jira:platform-jira', kind: 'ticket', data: { key: 'PLAT-21', title: 'The build host disk fills up every night', body: 'CI fails at 03:00.' } });
    let n = 0;
    const model = new SlowModel({ structured: { report: (req) => {
      n++;
      if (req.prompt.includes('Slack thread')) return { text: n < 3 ? 'We found it: *the docker cache* grows by 40 GB a night. Details in the runbook: <https://example.com/runbooks/disk|disk runbook>.' : 'Pruning the cache *tonight at 22:00*, as Maria asked; nothing to do on your side.' };
      return { text: 'We are on it: the disk is cleaned tonight, and we will check it again in the morning.' };
    } } });
    const posted: { key: string; text: string }[] = [];
    const t: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async (key, _o, text) => { posted.push({ key, text }); return 'posted'; }, transition: async () => 'moved' };
    const thread: { key: string; text: string }[] = [];
    const threads = {
      covers: (task: string) => task === 'PLAT-21', blocked: () => undefined,
      reply: async (c: { key: string }, _o: string, text: string) => { thread.push({ key: c.key, text }); return 'posted' as const; },
      askApproval: async () => 'posted' as const,
    };
    const outbox = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test' });
    new Daemon({ operator: {} as never, store, trackers: [t], outbox, slack: () => ({ threads }) });
    // dop's two drafts (the thread, the ticket) and ann's own reply
    const slackDraft = (await outbox.queue({ workspace: 'acme', once: 'slack:PLAT-21:cause', target: 'slack', where: { via: 'slack-thread', label: 'the Slack thread of PLAT-21' }, kind: 'root-cause', task: 'PLAT-21', facts: { problem: 'the docker cache grows', fix: 'prune it' }, author: 'core' })).draft;
    const jiraDraft = (await outbox.queue({ workspace: 'acme', once: 'PLAT-21:status', target: 'jira', where: { via: 'comment', source: 'jira:platform-jira', label: 'PLAT-21' }, kind: 'status-note', task: 'PLAT-21', facts: { note: 'cleaning tonight' }, author: 'core' })).draft;
    const own = (await outbox.queue({ workspace: 'acme', once: 'PLAT-21:reply:1', target: 'jira', where: { via: 'comment', source: 'jira:platform-jira', label: 'PLAT-21' }, kind: 'reply', task: 'PLAT-21', facts: {}, author: 'ann', text: 'Thanks, Maria: we keep an eye on it.' })).draft;
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann');
    const op = new Operator({ store, catalogue: cat(), model, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat(), workspace: 'acme', tokens, trackers: () => [t], trackersWrite: () => true, outbox, slackThreads: () => threads, ui: (p) => uiFile(p) });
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
      const sc = `[data-outbox="${slackDraft.id}"]`, jc = `[data-outbox="${jiraDraft.id}"]`, oc = `[data-outbox="${own.id}"]`;
      await page.waitForSelector(sc);
      // one card each: where it goes, the text as it will look, three actions and nothing else
      const buttons = (c: string) => page.$$eval(`${c} .rc-act button`, (bs) => bs.map((x) => x.textContent));
      expect(await buttons(sc)).toEqual(['Send', 'Regenerate', 'Cancel']);
      expect(await buttons(jc)).toEqual(['Send', 'Regenerate', 'Cancel']);
      expect(await buttons(oc)).toEqual(['Send', 'Edit', 'Cancel']);
      expect(await page.textContent(`${sc} .hd`)).toContain('Slack');
      expect(await page.textContent(`${sc} .hd .key`)).toBe('thread of PLAT-21');
      expect(await page.textContent(`${jc} .hd .key`)).toBe('comment on PLAT-21');
      expect(await page.textContent(`${oc} .hd`)).toContain('your reply · ann');
      expect(await page.locator(`${sc} textarea, ${jc} textarea, ${oc} textarea, [data-outbox-versions]`).count()).toBe(0);
      // Slack mrkdwn as Slack shows it: bold, a named link
      expect(await page.textContent(`${sc} [data-outbox-preview] b`)).toBe('the docker cache');
      expect(await page.getAttribute(`${sc} [data-outbox-preview] a`, 'href')).toBe('https://example.com/runbooks/disk');
      expect(await page.textContent(`${sc} [data-outbox-preview] a`)).toBe('disk runbook');
      expect(await page.textContent(`${jc} [data-outbox-preview]`)).toBe('We are on it: the disk is cleaned tonight, and we will check it again in the morning.');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'reply-card-task-1440.png'), fullPage: true });

      // Regenerate: with what was said since and the person's hint; "Writing…" while the model writes
      store.audit({ task: 'PLAT-21', actor: 'jira:platform-jira', kind: 'ticket.comment', data: { id: 'c9', author: 'maria', text: 'Please do it tonight at 22:00, not at night.' } });
      let release!: () => void;
      model.gate = new Promise((r) => { release = r; });
      await page.fill(`${sc} [data-outbox-instruction]`, 'say when');
      await page.click(`${sc} [data-outbox-regen]`);
      await page.waitForSelector(`${sc} [data-outbox-regen]:has-text("Writing…")`);
      expect(await page.getAttribute(`${sc} .rc-body`, 'data-busy')).toBe('');
      expect(await page.isDisabled(`${sc} [data-outbox-send]`)).toBe(true);
      if (SHOTS) await page.locator(sc).screenshot({ path: join(SHOTS, 'reply-card-writing-1440.png') });
      release();
      await page.waitForFunction((s) => document.querySelector(`${s} [data-outbox-preview]`)?.textContent?.startsWith('Pruning the cache'), sc);
      const p = model.log.at(-1)!.prompt;
      expect(p).toContain('maria on the ticket: Please do it tonight at 22:00, not at night.');
      expect(p).toContain('The person asks for: say when');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'reply-card-regenerated-1440.png'), fullPage: true });
      // Undo: the text before is back
      await page.click('#toast button:has-text("Undo")');
      await page.waitForFunction((s) => document.querySelector(`${s} [data-outbox-preview]`)?.textContent?.startsWith('We found it'), sc);

      // Cancel the ticket comment, Undo brings it back
      await page.click(`${jc} [data-outbox-cancel]`);
      await page.waitForSelector(jc, { state: 'detached' });
      await page.click('#toast button:has-text("Undo")');
      await page.waitForSelector(`${jc} [data-outbox-preview]`);
      expect(posted).toEqual([]);

      // a person's own reply: Edit, Done keeps it, Send posts exactly that
      await page.click(`${oc} [data-outbox-edit]`);
      await page.fill(`${oc} textarea`, 'Thanks, Maria: done at 22:00, we keep an eye on it.');
      await page.click(`${oc} [data-outbox-edit]`);
      await page.waitForFunction((s) => document.querySelector(`${s} [data-outbox-preview]`)?.textContent === 'Thanks, Maria: done at 22:00, we keep an eye on it.', oc);
      await page.click(`${oc} [data-outbox-send]`);
      await page.waitForSelector(`[data-outbox-done="${own.id}"]`);
      expect(posted).toEqual([{ key: 'PLAT-21', text: 'Thanks, Maria: done at 22:00, we keep an eye on it.' }]);
      // Send of dop's Slack draft: exactly the text shown
      const shown = (await page.evaluate((s) => document.querySelector(`${s} [data-outbox-preview]`)?.textContent, sc))!;
      await page.click(`${sc} [data-outbox-send]`);
      await expect.poll(() => thread.map((x) => x.text)).toEqual([slackDraft.text]);
      expect(shown).toContain('the docker cache grows by 40 GB a night');

      // Needs you: the same card
      await page.evaluate(() => { location.hash = '#inbox'; });
      await page.waitForSelector('[data-itab=needs]');
      await page.click('[data-itab=needs]');
      await page.waitForSelector('[data-needs-top] [data-sec=outbox]');
      // open every row (the page may draw again under the clicks: click what is closed until none is)
      await expect.poll(async () => page.evaluate(() => { const c = [...document.querySelectorAll('[data-needs-top] .ntog[aria-expanded=false]')] as HTMLElement[]; c.forEach((x) => x.click()); return c.length; })).toBe(0);
      await page.waitForSelector(`${jc} [data-outbox-preview]`);
      expect(await page.$$eval(`${jc} .rc-act button`, (bs) => bs.map((x) => x.textContent))).toEqual(['Regenerate', 'Cancel']);   // Send sits in the row
      expect(await page.locator(`[data-needs-top] [data-outbox-send="${jiraDraft.id}"]`).count()).toBe(1);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'reply-card-inbox-1440.png'), fullPage: true });

      // a phone: nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => { location.hash = '#task/PLAT-21'; });
      await page.waitForSelector(`${jc} [data-outbox-preview]`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      if (SHOTS) { await page.locator(jc).scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'reply-card-task-390.png'), fullPage: true }); }
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await api.close(); }
  }, 120_000);
});

function cat() { return loadCatalogue(EXAMPLES); }
