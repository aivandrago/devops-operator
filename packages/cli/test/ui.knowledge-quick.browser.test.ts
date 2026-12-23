/**
 * Quick answers in a real browser (SPEC §5.6.8): one question a screen with prepared answers (the recommended one first),
 * one click or a key answers and moves on, Undo for 10 s, skip, One by one for a group, Edit… opens Details, the Inbox
 * line, a phone and the dark theme. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openWorkspaceState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-quick-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { Authorization: `Bearer ${anna}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return await r.json() as any;
  };
  return { url, anna, call, data: join(dir, 'data'), stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

/** Sample review items: a conflict, a duplicate, sure learned facts of one task, single items. */
function seed(data: string) {
  const st = openWorkspaceState(data, 'acme');
  const know = st.knowledge('acme');
  const now = Date.now();
  st.upsertTask({ key: 'globex/billing#25', workspace: 'acme', title: 'Move CI to the new runner', state: 'Done' });
  const t25 = { kind: 'task' as const, ref: 'globex/billing#25', title: 'Move CI to the new runner', at: now - 3_600_000 };
  const L = (text: string, confidence: number, node = 'service:billing') => know.addFact({ node, text, status: 'proposed', source: { kind: 'learned', by: 'learn', task: t25.ref, confidence, evidence: ['task globex/billing#25 · run (audit 12)'], origin: t25, learnedKind: 'howto' } });
  const ciA = know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-old.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const ciB = know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-new since the move.', status: 'proposed', replaces: ciA.id, source: { kind: 'learned', by: 'learn', confidence: 0.85, origin: t25, task: t25.ref, learnedKind: 'fact' } } as never);
  const a = know.addFact({ node: 'service:billing', text: 'Changing instance_size may replace the node pool.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const b = L('Changing the worker size or node_count can force the provider to replace instances; plan first.', 0.7);
  know.setDraft(`G:F${a.id},F${b.id}`, { kind: 'duplicate', ids: [`F${a.id}`, `F${b.id}`], keep: `F${a.id}`, merged: 'Changing instance_size or node_count may replace the node pool or its instances; plan first.', why: 'both say a size change replaces nodes', confidence: 0.9, at: now });
  const batch = ['The CI cache lives in /var/cache/ci on the runner.', 'CI jobs time out after 30 minutes.', 'CI images come from the local registry mirror.', 'The runner ci-new has 8 cores and 16 GB.'].map((t) => L(t, 0.92).id);
  const cert = know.addFact({ node: 'service:billing', text: 'Certificates for shop.example.com are renewed on host web-1 by certbot.', status: 'proposed', source: { kind: 'agent', by: 'core' } });
  const starter = know.addFact({ node: 'org:globex', text: 'Incidents are announced in [to fill: the channel].', status: 'proposed', source: { kind: 'import', by: 'template' } });
  const unsure = L('billing may use redis for sessions', 0.35);
  st.close();
  return { ciA: ciA.id, ciB: ciB.id, a: a.id, b: b.id, batch, cert: cert.id, starter: starter.id, unsure: unsure.id };
}

/** As dop words them (the small model), laid in its cache for the sample: plain questions, short labels. */
function word(data: string, qs: { id: string; stamp: string; answers: { id: string }[] }[], ids: ReturnType<typeof seed>) {
  const st = openWorkspaceState(data, 'acme');
  const know = st.knowledge('acme');
  const W: Record<string, { question: string; why: string; recommended: string; labels: Record<string, string> }> = {
    [`G:F${ids.ciA},F${ids.ciB}`]: { question: 'Which is current: CI runs on runner ci-old or on ci-new?', why: 'Task globex/billing#25 moved CI to ci-new an hour ago.', recommended: `keep-F${ids.ciB}`, labels: { [`keep-F${ids.ciB}`]: 'ci-new (after the move)', [`keep-F${ids.ciA}`]: 'ci-old (as before)', distinct: 'Both are in use' } },
    [`F${ids.cert}`]: { question: 'Certificates for shop.example.com are renewed on host web-1 — is that right?', why: 'An agent saw certbot renew them on web-1.', recommended: 'accept', labels: { accept: 'Yes, that is right', reject: 'No, drop it' } },
  };
  for (const q of qs) if (W[q.id]) know.setDraft(`Q:${q.id}`, { stamp: q.stamp, ...W[q.id], model: 'claude-haiku-5-5', costUsd: 0.0004, at: Date.now() });
  st.close();
}

const signIn = async (page: Page, w: Awaited<ReturnType<typeof world>>) => {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
};
const progress = (page: Page) => page.$eval('[data-quick-progress]', (e) => e.getAttribute('data-quick-progress'));
const cardId = (page: Page) => page.$eval('[data-quick-card]', (e) => e.getAttribute('data-quick-card'));

describe.runIf(!!PW)('quick answers in the browser', () => {
  it('one question a screen; one click or a key answers; Undo; skip; One by one; Edit… opens Details; the Inbox line; a phone; dark', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const made = await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', repo1: 'globex/billing' } });
      for (const f of made.facts.filter((x: { status: string }) => x.status === 'proposed')) await w.call('POST', `/api/knowledge/facts/${f.id}`, { action: 'reject' });
      const id = seed(w.data);
      const qv = await w.call('GET', '/api/knowledge/quick');
      word(w.data, qv.questions, id);
      // an API token alone never answers (the dashboard person does)
      const r = await fetch(`${w.url}/api/knowledge/quick/answer`, { method: 'POST', headers: { Authorization: `Bearer ${w.anna}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: `F${id.cert}`, answer: 'accept' }) });
      expect(r.status).toBe(403);

      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w);
      // the Inbox: one line for all of them
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-inbox-knowledge]');
      expect(await page.textContent('[data-inbox-knowledge]')).toMatch(/^\d+ quick questions$/);
      await shot(page, 'quick-inbox-1440-light');
      await page.click('[data-inbox-knowledge]');
      await page.waitForSelector('[data-quick-card]');
      expect(await page.$eval('[data-review-mode=quick]', (e) => e.className)).toBe('on');
      // the first: the conflict, as dop worded it, the recommended answer first with its why
      const total = qv.questions.length;
      expect(await progress(page)).toBe(`1/${total}`);
      expect(await page.textContent('[data-quick-question]')).toBe('Which is current: CI runs on runner ci-old or on ci-new?');
      expect(await page.$$eval('[data-quick-answer]', (xs) => xs.map((x) => x.getAttribute('data-quick-answer')))).toEqual([`keep-F${id.ciB}`, `keep-F${id.ciA}`, 'distinct', 'skip', 'edit']);
      expect(await page.textContent('[data-recommended]')).toMatch(/ci-new \(after the move\)Recommended.*moved CI to ci-new/);
      expect(await page.textContent('[data-quick-eta]')).toMatch(/min left|under a minute/);
      await shot(page, 'quick-1440-light');
      // key 1 answers it and moves on; Undo brings it back, nothing was sent
      await page.click('h1');
      await page.keyboard.press('1');
      await page.waitForSelector('[data-quick-undo]');
      expect(await progress(page)).toBe(`2/${total}`);
      await shot(page, 'quick-undo-1440-light');
      await page.click('[data-quick-undo-btn]');
      expect(await cardId(page)).toBe(`G:F${id.ciA},F${id.ciB}`);
      expect((await w.call('GET', '/api/knowledge/quick')).questions.length).toBe(total);
      // answer it for real: a click; the next answer sends the one before at once
      await page.click(`[data-quick-answer="keep-F${id.ciB}"]`);
      expect(await cardId(page)).toBe(`G:F${id.a},F${id.b}`);
      await page.click('[data-quick-answer="merge"]');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick')).questions.some((q: { id: string }) => q.id === `G:F${id.ciA},F${id.ciB}`), { timeout: 5000 }).toBe(false);
      // the batch: Accept all 4 learned facts from the task, or One by one
      await page.waitForSelector('[data-quick-card][data-kind=batch]');
      expect(await page.textContent('[data-quick-question]')).toBe('Accept all 4 learned facts from task globex/billing#25?');
      await shot(page, 'quick-batch-1440-light');
      const before = await progress(page);
      await page.click('[data-quick-answer="split"]');
      const after = await progress(page);
      expect(Number(after!.split('/')[1])).toBe(Number(before!.split('/')[1]) + 3);
      expect(await cardId(page)).toMatch(/^F\d+$/);
      // s skips (snoozed for 7 days), then 1 accepts the next
      await page.keyboard.press('s');
      await page.waitForSelector('[data-quick-undo]');
      expect(await page.textContent('[data-quick-undo]')).toMatch(/Skipped for 7 days/);
      await page.keyboard.press('1');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick')).snoozed, { timeout: 5000 }).toBe(1);
      // dark theme
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await shot(page, 'quick-1440-dark');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
      // Edit… opens the item in Details, marked
      const now = await cardId(page);
      await page.keyboard.press('e');
      await page.waitForSelector('[data-quick-focus]');
      expect(page.url()).toContain(`#knowledge/review/details/${now}`);
      expect(await page.$eval('[data-review-mode=details]', (e) => e.className)).toBe('on');
      // after 10 s the pending answer has gone out (leaving the page sends it at once)
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick')).questions.length, { timeout: 5000 }).toBeLessThan(total);
      expect(errors).toEqual([]);

      // a phone, light and dark: nothing wider than the screen
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await signIn(phone, w);
      await phone.goto(`${w.url}/#knowledge/review`);
      await phone.waitForSelector('[data-quick-card]');
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'quick-390-light');
      await phone.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await shot(phone, 'quick-390-dark');
      await phone.goto(`${w.url}/#inbox/needs`);
      await phone.waitForSelector('[data-inbox-knowledge]');
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'quick-inbox-390-dark');
      // the end: every question answered or skipped
      await phone.goto(`${w.url}/#knowledge/review`);
      await phone.waitForSelector('[data-quick-card]');
      for (let i = 0; i < 20 && await phone.$('[data-quick-card]'); i++) { await phone.click('[data-quick-answer="skip"]'); }
      await phone.waitForSelector('[data-quick-done]');
      await shot(phone, 'quick-done-390-dark');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 150_000);
});
