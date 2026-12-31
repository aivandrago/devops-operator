/**
 * Suggested answers right in the question card (ask-suggest.ts suggestAsk): a task's agent asks three questions in
 * Inbox → Needs you; when the card shows, dop drafts an answer to each (a real serve with a scripted model) and puts
 * them into the fields, marked "suggested by dop · why: …" with their sources; the one it cannot tell stays empty with
 * why. Clear, Use all suggestions, an edit; a reload gets the same draft (no second model call); nothing is sent until
 * Send answers, which sends the edited text and records that the answers came from the draft. Sample data only. Runs
 * only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the screenshots (Haze, 1440 and 390).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { addAsk, makeRedactor } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;

const Q1 = 'Yes: 27 files are over the limit of 20 files per pull request, so the change goes in two.';
const Q2 = 'The 14 files under packages/core first, the 13 under packages/cli second.';
const ANSWERS = [
  { question: 1, found: true, answer: Q1, confidence: 'high', sources: ['T1'], why: 'the task says 27 files; the limit is 20 per pull request' },
  { question: 2, found: true, answer: Q2, confidence: 'medium', sources: ['T2'], why: 'the step lists the files by package' },
  { question: 3, found: false, answer: '', confidence: 'low', sources: [], why: 'no fact names who reviews the gateway' },
];

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-qsg-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'x', playbook: 'p6-terraform-change', environment: 'staging', inputs: [], questions: [], tags: [] }, askSuggest: ANSWERS, costUsd: 0.0123 }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  st.upsertTask({ key: 'MCP-22', workspace: 'acme', title: 'Add the tool list to the MCP gateway: 27 files changed, at most 20 files per pull request', state: 'Done' });
  st.addPlan('MCP-22', [{ id: 'build', do: 'Write the change: 14 files under packages/core and 13 under packages/cli', tier: 'W1' }]);
  const ask = addAsk(st, { task: 'MCP-22', kind: 'step', step: 'build', by: 'task-agent', questions: [
    { id: 'q1', text: 'The change has 27 files and the limit is 20 per pull request: split it into two pull requests?', node: 'task:MCP-22' },
    { id: 'q2', text: 'If split, which files go into the first pull request?', node: 'task:MCP-22' },
    { id: 'q3', text: 'Who reviews the second pull request?', node: 'task:MCP-22' },
  ] }, makeRedactor());
  st.close();
  const quiet = { out: () => undefined, err: () => undefined };
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return {
    url: `http://127.0.0.1:${port}`, token, ask: ask.id,
    audit: (kinds: string[]) => { const s = openProfileState(join(dir, 'data'), 'acme'); try { return s.auditOf(kinds, { task: 'MCP-22' }); } finally { s.close(); } },
    stop: async () => { ac.abort(); await done; },
  };
}

async function shots(page: Page, name: string, sel: string): Promise<void> {
  if (!SHOTS) return;
  const vp = page.viewportSize()!;
  await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) { t.classList.remove('on'); (t as HTMLElement).style.display = 'none'; } });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); document.documentElement.setAttribute('data-theme', 'haze'); });
    await page.waitForTimeout(200);
    const path = join(SHOTS, `${name}-${width}-haze.png`);
    let shot = false;
    for (let i = 0; !shot && i < 3; i++) { try { if (await page.locator(sel).count()) { await page.locator(sel).first().screenshot({ path, timeout: 5000 }); shot = true; } } catch { await page.waitForTimeout(300); } }
    if (!shot) await page.screenshot({ path, fullPage: true });
  }
  await page.setViewportSize(vp);
}

describe.runIf(!!PW)('suggested answers in the question card', () => {
  it('drafts when the card shows, marked with why and sources; Clear, Use all, edit; a reload costs nothing; only Send sends', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      const open = async () => {
        await page.goto(`${w.url}/#inbox/needs`);
        await page.waitForSelector('[data-needs-top] [data-sec=questions]');
        await page.locator('[data-needs-top] .nrow', { hasText: 'MCP gateway' }).locator('[data-row-open]').click();
        const card = page.locator(`[data-question="${w.ask}"]`);
        await card.waitFor();
        await card.locator('[data-q-suggested="proposed"]').first().waitFor();
        return card;
      };
      const card = await open();
      // each field holds its suggestion, marked with why and the sources; the one dop cannot tell is empty, with why
      expect(await card.locator('[data-q-answer="q1"]').inputValue()).toBe(Q1);
      expect(await card.locator('[data-q-answer="q2"]').inputValue()).toBe(Q2);
      expect(await card.locator('[data-q-answer="q3"]').inputValue()).toBe('');
      expect(await card.locator('[data-q-suggest="q1"]').innerText()).toContain('suggested by dop · why: the task says 27 files; the limit is 20 per pull request');
      expect(await card.locator('[data-q-suggest="q1"] [data-q-source="T1"]').textContent()).toBe('task MCP-22');
      expect(await card.locator('[data-q-suggest="q2"] [data-q-source="T2"]').textContent()).toBe('step build of MCP-22');
      expect(await card.locator('[data-q-suggest="q3"]').innerText()).toContain('dop could not tell · no fact names who reviews the gateway');
      expect(await card.locator('[data-q-suggest-cost]').textContent()).toContain('Nothing is sent by itself');
      expect(await card.locator('[data-q-use-all]').isHidden()).toBe(true);
      await shots(page, 'inbox-suggest', `[data-question="${w.ask}"]`);
      // drafted once; nothing was sent
      expect(w.audit(['ask.suggested']).map((r) => (r.data as { auto: boolean }).auto)).toEqual([true]);
      expect(w.audit(['ask.answered'])).toEqual([]);

      // a reload: the same draft comes with the card, no second model call
      const again = await open();
      expect(await again.locator('[data-q-answer="q1"]').inputValue()).toBe(Q1);
      expect(await again.locator('[data-q-suggest-cost]').textContent()).toContain('drafted earlier');
      expect(w.audit(['ask.suggested'])).toHaveLength(1);

      // Clear one, edit one: marked edited; Use all puts the suggestions back
      await again.locator('[data-q-clear="q1"]').click();
      expect(await again.locator('[data-q-answer="q1"]').inputValue()).toBe('');
      await again.locator('[data-q-answer="q2"]').fill('Only the packages/core files first.');
      expect(await again.locator('[data-q-suggest="q2"] [data-q-edited]').isVisible()).toBe(true);
      expect(await again.locator('[data-q-use-all]').isVisible()).toBe(true);
      await again.locator('[data-q-use-all]').click();
      expect(await again.locator('[data-q-answer="q1"]').inputValue()).toBe(Q1);
      expect(await again.locator('[data-q-answer="q2"]').inputValue()).toBe(Q2);
      // the person's edit, then Send answers sends what is in the fields
      await again.locator('[data-q-answer="q2"]').fill('The packages/core files first, then packages/cli.');
      await again.locator('[data-q-answer="q3"]').fill('maria');
      await shots(page, 'inbox-suggest-edited', `[data-question="${w.ask}"]`);
      expect(w.audit(['ask.answered'])).toEqual([]);
      await again.locator('[data-q-send]').click();
      // sent: the card shows the answers, or the Inbox redraws without it (it moves to Answered questions)
      await expect.poll(() => w.audit(['ask.answered']).length, { timeout: 15_000 }).toBe(1);
      await page.waitForFunction((id) => !!document.querySelector('[data-q-result]:not([hidden]) [data-q-done]') || !document.querySelector(`[data-needs-top] [data-question="${id}"] [data-q-answer]`), w.ask);
      const sent = (w.audit(['ask.answered'])[0]!.data as { answers: { q: string; text: string }[] }).answers.map((x) => [x.q, x.text]);
      expect(sent).toEqual([['q1', Q1], ['q2', 'The packages/core files first, then packages/cli.'], ['q3', 'maria']]);
      expect(w.audit(['ask.suggestion.used']).map((r) => r.data)).toEqual([expect.objectContaining({ ask: w.ask, as: 'edited', unchanged: 1, edited: 1, cleared: 0 })]);

      // Settings → Rules & approvals → Chat: the switch, on by default
      await page.goto(`${w.url}/#settings/access/rules/chat`);
      await page.waitForSelector('[data-qsuggest-switch]');
      expect(await page.isChecked('[data-qsuggest-switch]')).toBe(true);
      await shots(page, 'inbox-suggest-setting', '[data-qsuggest-block]');
      await page.uncheck('[data-qsuggest-switch]');
      await page.waitForFunction(() => document.querySelector('[data-qsuggest-setting]')?.getAttribute('data-qsuggest-setting') === 'off');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
