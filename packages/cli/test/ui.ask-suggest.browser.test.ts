/**
 * Suggest answers on dop's questions (SPEC §5.6.13, §5.6.20): a job in Clarifying drafts its answers by itself when its
 * "dop asked" card shows (one field per question; "✦ Suggest answers" drafts again, and is the way when the person's
 * switch is off); each field it can answer is filled, marked "suggested by dop · why" with its sources, Use and Clear, and leaves the others empty and highlighted ("open"), with the count on Send ("Send 2 answers · 2 open")
 * and the cost; nothing is sent until the person presses Send. Sending with open ones is never refused: dop decides
 * them (the default) or asks them again later. A stored duplicate question ("What is the repo?") shows once. Inbox →
 * Jobs (day, dusk, Haze), the task page, the phone sheet. A real serve with a scripted model, sample data only. Runs
 * only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the screenshots.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { ddPick } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

const QUESTIONS = [
  'Which commands on the build host need an approval every time (prune with its filter, fstrim, anything else)?',
  // core's own "What is the repo?" (the triage left the repo out) asks the same: it is asked once, as this one
  'Which repository holds the disk rule, and where should its runbook_url point to?',
  'Who approves the cleanup, and in which window is it safe while CI runs?',
  'Should log rotation be set up as part of this ticket, or only decided?',
];
// what the scripted model answers: from the Policy's approvers (R1) and the task (T1); the rest it does not know
const ANSWERS = [
  { question: 1, found: true, answer: 'Every W1 command needs an approval by platform-lead.', confidence: 'high', sources: ['R1'], why: 'the approvers of the Policy' },
  { question: 2, found: true, answer: 'The runbook_url of the disk rule: write the runbook first, the ticket asks for it.', confidence: 'medium', sources: ['T1'], why: 'the ticket asks to add runbook_url' },
  { question: 3, found: false, answer: '', confidence: 'low', sources: [], why: 'no fact or setting names a window' },
  { question: 4, found: false, answer: '', confidence: 'low', sources: [], why: 'the requester decides the scope' },
];

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-asksg-ui-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'environment', value: 'staging' }, { name: 'change', value: 'add runbook_url' }], questions: QUESTIONS, tags: [] }, askSuggest: ANSWERS, costUsd: 0.0123 }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Find what fills the disk and add runbook_url', ...common], quiet);
  await run(['task', 'new', 'PLAT-8', 'Find what fills the disk on the second pool', ...common], quiet);
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  return { url: `http://127.0.0.1:${port}`, token, audit: (kinds: string[], task = 'PLAT-7') => { const s = openProfileState(join(dir, 'data'), 'acme'); try { return s.auditOf(kinds, {}).filter((x) => x.task === task); } finally { s.close(); } }, stop: async () => { ac.abort(); await done; } };
}

async function signIn(page: Page, url: string, token: string) {
  await page.goto(`${url}/#inbox`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  if (!await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 10_000 }).then(() => true, () => false)) {
    await page.reload();
    await page.waitForSelector('input[aria-label="API token"], [data-profile-switcher] .psw-btn', { state: 'attached' });
    if (await page.$('input[aria-label="API token"]')) { await page.fill('input[aria-label="API token"]', token); await page.click('button:has-text("Sign in")'); }
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 });
  }
}

describe.skipIf(!PW)('Suggest answers on dop\'s questions', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (width: number, height: number, theme = 'dark') => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${w.url}/`);
    await page.evaluate((t) => { localStorage.setItem('dop-theme', t); localStorage.removeItem('dop-jobs-f'); localStorage.setItem('dop-jobs-fold', '1'); }, theme);
    await signIn(page, w.url, w.token);
    // the server's preference wins after the first visit: the theme of this page is set again once signed in
    await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.dataset.theme = t; }, theme);
    return page;
  };
  const shot = async (page: Page, name: string, panel: string) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    // the card's bottom (the draft, its sources, the buttons) in view: the sticky bar is then hidden
    await page.locator(`${panel} [data-asked-send]`).evaluate((e) => e.scrollIntoView({ block: 'end' }));
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(SHOTS, name) });
  };
  const field = (panel: string, key: string, i: number) => `${panel} [data-asked="${key}"] [data-asked-answer="${key}"][data-asked-q="${i}"]`;
  /**
   * The draft in `panel`: made by itself when the card shows (or with `press`, the button: the fallback when the
   * person's switch is off); checks each field, its mark and sources; nothing is sent by it.
   */
  const suggest = async (page: Page, panel: string, where: string, key = 'PLAT-7', o: { press?: boolean } = {}) => {
    const card = `${panel} [data-asked="${key}"]`;
    await page.waitForSelector(`${card} [data-asked-suggest="${key}"]`);
    // one field per question; core's own "What is the repo?" is not there: the first question asks it already
    expect(await page.locator(`${card} [data-asked-answer="${key}"]`).count(), where).toBe(QUESTIONS.length);
    const before = w.audit(['ticket.comment'], key).length;
    if (o.press) {
      await page.click(`${card} [data-asked-suggest="${key}"]`);
      await page.waitForFunction((c) => { const x = document.querySelector(`${c} [data-asked-suggest]`) as HTMLButtonElement | null; return !!x && !x.disabled && x.textContent === '✦ Suggest answers' && !!document.querySelector(`${c} [data-asked-cost]`); }, card);
    }
    await page.waitForSelector(`${card} [data-asked-cost]`);
    expect(await page.inputValue(field(panel, key, 1)), where).toBe('Every W1 command needs an approval by platform-lead.');
    expect(await page.inputValue(field(panel, key, 2)), where).toBe('The runbook_url of the disk rule: write the runbook first, the ticket asks for it.');
    expect(await page.inputValue(field(panel, key, 3)), where).toBe('');
    expect(await page.inputValue(field(panel, key, 4)), where).toBe('');
    // no placeholder to hunt: the open ones are empty and highlighted, the suggested ones marked with why and sources
    expect(await page.locator(`${card} li.asq.open`).count(), where).toBe(2);
    expect(await page.getAttribute(`${card} li[data-asked-qi="3"]`, 'class')).toContain('open');
    expect(await page.locator(`${card} [data-asked-item="1"]`).innerText()).toContain('suggested by dop · why: the approvers of the Policy');
    expect(await page.textContent(`${card} [data-asked-item="1"]`)).toContain('Policy default approvers');
    expect(await page.textContent(`${card} [data-asked-item="1"] [data-asked-confidence]`)).toBe('high confidence');
    expect(await page.getAttribute(`${card} [data-asked-item="2"] a[data-asked-source="T1"]`, 'href')).toBe(`#task/${key}`);
    expect(await page.textContent(`${card} [data-asked-item="3"]`)).toContain('open · no fact or setting names a window');
    expect(await page.textContent(`${card} [data-asked-cost]`)).toMatch(/^✦ (\$0\.0123|drafted earlier) · claude-[a-z0-9.-]+ .*Nothing is sent by itself\.$/);
    expect(await page.textContent(`${card} [data-asked-send="${key}"]`)).toBe('Send 2 answers · 2 open');
    expect(await page.isVisible(`${card} [data-asked-open="${key}"]`), where).toBe(true);
    // nothing was sent by the draft
    expect(w.audit(['ticket.comment'], key).length, where).toBe(before);
  };
  /** The person's switch "Suggest answers in question cards", as the Settings checkbox sends it. */
  const autoSwitch = (page: Page, on: boolean) => page.evaluate(async (v) => { const r = await fetch('/api/questions/suggest/setting', { method: 'POST', credentials: 'same-origin', headers: { 'X-DOP': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ on: v }) }); if (!r.ok) throw new Error(String(r.status)); }, on);

  it('Inbox → Jobs at 1440×900, day: drafted when the card shows, with sources; Clear, Use all; a press asks again', async () => {
    const page = await fresh(1440, 900, 'light');
    await page.goto(`${w.url}/#inbox/tasks/PLAT-7`);
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]');
    await suggest(page, '[data-chatpanel]', 'inbox day');
    expect(w.audit(['ask.suggested']).map((r) => (r.data as { auto?: boolean }).auto)).toEqual([true]);
    await shot(page, 'ask-suggest-inbox-1440-day.png', '[data-chatpanel]');
    // Clear one, edit one: Use all puts the suggestions back
    const card = '[data-chatpanel] [data-asked="PLAT-7"]';
    expect(await page.isHidden(`${card} [data-asked-use-all]`)).toBe(true);
    await page.click(`${card} [data-asked-clear="1"]`);
    expect(await page.inputValue(field('[data-chatpanel]', 'PLAT-7', 1))).toBe('');
    await page.fill(field('[data-chatpanel]', 'PLAT-7', 2), 'Somewhere else.');
    expect(await page.isVisible(`${card} [data-asked-item="2"] [data-asked-edited]`)).toBe(true);
    await page.click(`${card} [data-asked-use-all]`);
    expect(await page.inputValue(field('[data-chatpanel]', 'PLAT-7', 1))).toBe('Every W1 command needs an approval by platform-lead.');
    expect(await page.inputValue(field('[data-chatpanel]', 'PLAT-7', 2))).toBe('The runbook_url of the disk rule: write the runbook first, the ticket asks for it.');
    const n = w.audit(['ask.suggested']).length;
    await page.click('[data-chatpanel] [data-asked-suggest="PLAT-7"]'); // the draft is unchanged: no question asked
    await page.waitForFunction(() => { const x = document.querySelector('[data-chatpanel] [data-asked-suggest="PLAT-7"]') as HTMLButtonElement | null; return !!x && !x.disabled && x.textContent === '✦ Suggest answers' && !!document.querySelector('[data-chatpanel] [data-asked-cost]'); });
    expect(w.audit(['ask.suggested']).length).toBe(n + 1);
    await page.close();
    expect(errors).toEqual([]);
  }, 120_000);

  it('the task page and the phone sheet, dusk: the same button and draft', async () => {
    const page = await fresh(1440, 900);
    await page.goto(`${w.url}/#task/PLAT-7`);
    await suggest(page, '[data-chatpanel]', 'task page');
    await page.close();
    const phone = await fresh(390, 844);
    await phone.goto(`${w.url}/#inbox/tasks/PLAT-7`);
    await phone.waitForSelector('[data-job-detail="PLAT-7"]');
    await phone.click('[data-chat-sheet]');
    await suggest(phone, '[data-chatpanel].open', 'phone');
    await shot(phone, 'ask-suggest-phone-390-dusk.png', '[data-chatpanel].open');
    await phone.close();
    expect(errors).toEqual([]);
  }, 120_000);

  it('dusk at 1440×900: sent with the open ones, dop decides them; no toast blocks it; the use is recorded', async () => {
    const page = await fresh(1440, 900, 'dark');
    await page.goto(`${w.url}/#inbox/tasks/PLAT-7`);
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]');
    const panel = '[data-chatpanel]';
    await suggest(page, panel, 'inbox dusk');
    await shot(page, 'ask-suggest-inbox-1440-dusk.png', panel);
    // the person writes one open answer and edits a suggested one; one stays open
    await page.fill(field(panel, 'PLAT-7', 4), 'Only decide it in this ticket.');
    expect(await page.textContent(`${panel} [data-asked-send="PLAT-7"]`)).toBe('Send 3 answers · 1 open');
    await page.click(`${panel} [data-asked-send="PLAT-7"]`);
    await page.waitForSelector('.toast:has-text("3 answers sent, 1 open: dop decides")');
    expect(await page.locator('.toast:has-text("still open")').count()).toBe(0);
    const c = w.audit(['ticket.comment']).at(-1)!.data as { via: string; text: string };
    expect(c.via).toBe('dashboard');
    expect(c.text.split('\n')).toEqual([
      '1. Every W1 command needs an approval by platform-lead.',
      '2. The runbook_url of the disk rule: write the runbook first, the ticket asks for it.',
      expect.stringMatching(/^3\. \(open: dop decides\./),
      '4. Only decide it in this ticket.',
    ]);
    expect(w.audit(['answer.open']).at(-1)!.data).toMatchObject({ open: 'decide', questions: [QUESTIONS[2]] });
    expect(w.audit(['ask.suggestion.used']).at(-1)!.data).toMatchObject({ as: 'edited' });
    expect(w.audit(['ask.suggested']).every((r) => !JSON.stringify(r.data).includes('platform-lead.'))).toBe(true);
    await page.close();
    expect(errors).toEqual([]);
  }, 120_000);

  it('Haze at 1440 and 390, the switch off: the button drafts; "Ask again later" keeps the open ones for the next round', async () => {
    const page = await fresh(1440, 900, 'haze');
    // the person's switch off: the card waits for the button, as before
    await autoSwitch(page, false);
    await page.goto(`${w.url}/#inbox/tasks/PLAT-8`);
    await page.waitForSelector('[data-job-detail="PLAT-8"] [data-job-asked]');
    const panel = '[data-chatpanel]';
    // nothing written yet: the fields are empty, not "open", and Send waits for an answer (it says so, no toast)
    expect(await page.locator(`${panel} [data-asked="PLAT-8"] li.asq.open`).count()).toBe(0);
    expect(await page.isDisabled(`${panel} [data-asked-send="PLAT-8"]`)).toBe(true);
    expect(w.audit(['ask.suggested'], 'PLAT-8')).toEqual([]);
    await suggest(page, panel, 'haze 1440', 'PLAT-8', { press: true });
    await ddPick(page, `${panel} [data-asked-open="PLAT-8"]`, 'later');
    expect(await page.textContent(`${panel} [data-asked="PLAT-8"] [data-open-hint]`)).toContain('asks the open ones again when it needs them');
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.locator(`${panel} [data-asked-send="PLAT-8"]`).evaluate((e) => e.scrollIntoView({ block: 'end' }));
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(SHOTS, 'open-answers-1440-haze.png') });
    }
    await page.click(`${panel} [data-asked-send="PLAT-8"]`);
    await page.waitForSelector('.toast:has-text("2 answers sent, 2 open: dop asks them again later")');
    const c = w.audit(['ticket.comment'], 'PLAT-8').at(-1)!.data as { text: string };
    expect(c.text).toMatch(/\n3\. \(open: ask again later\./);
    expect(w.audit(['answer.open'], 'PLAT-8').at(-1)!.data).toMatchObject({ open: 'later', questions: [QUESTIONS[2], QUESTIONS[3]] });
    await page.close();
    // the phone sheet, Haze: dop went on and asks again (the scripted triage still misses them), the open ones with it
    const phone = await fresh(390, 844, 'haze');
    await phone.goto(`${w.url}/#inbox/tasks/PLAT-8`);
    await phone.waitForSelector('[data-job-detail="PLAT-8"]');
    await phone.click('[data-chat-sheet]');
    await suggest(phone, '[data-chatpanel].open', 'phone haze', 'PLAT-8', { press: true });
    await autoSwitch(phone, true);
    await shot(phone, 'open-answers-phone-390-haze.png', '[data-chatpanel].open');
    await phone.close();
    expect(errors).toEqual([]);
  }, 120_000);
});
