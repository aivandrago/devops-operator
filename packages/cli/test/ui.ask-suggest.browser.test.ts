/**
 * Suggest answers on dop's questions (SPEC §5.6.13): a job in Clarifying shows "✦ Suggest answers" on its "dop asked"
 * card; the press fills the answer box with a numbered draft and lists each item's sources under it, with the cost;
 * nothing is sent until the person presses Send the answer; a draft with an open item is not sent; the edited draft
 * goes on the task and its use is recorded. Inbox → Jobs (day and dusk), the task page, the phone sheet. A real serve
 * with a scripted model, sample data only. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir>
 * writes the screenshots.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

const QUESTIONS = [
  'Which commands on the build host need an approval every time (prune with its filter, fstrim, anything else)?',
  'Where should the runbook_url of the disk rule point to?',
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
  writeFileSync(script, JSON.stringify({ triage: { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: QUESTIONS, tags: [] }, askSuggest: ANSWERS, costUsd: 0.0123 }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Find what fills the disk and add runbook_url', ...common], quiet);
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  return { url: `http://127.0.0.1:${port}`, token, audit: (kinds: string[]) => { const s = openProfileState(join(dir, 'data'), 'acme'); try { return s.auditOf(kinds, {}).filter((x) => x.task === 'PLAT-7'); } finally { s.close(); } }, stop: async () => { ac.abort(); await done; } };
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
  /** Presses Suggest answers in `panel` and checks the draft and its sources; nothing is sent by it. */
  const suggest = async (page: Page, panel: string, where: string) => {
    const card = `${panel} [data-asked="PLAT-7"]`;
    await page.waitForSelector(`${card} [data-asked-suggest="PLAT-7"]`);
    const before = w.audit(['ticket.comment']).length;
    await page.click(`${card} [data-asked-suggest="PLAT-7"]`);
    await page.waitForSelector(`${card} [data-asked-cost]`);
    const draft = await page.inputValue(`${card} [data-asked-answer="PLAT-7"]`);
    const lines = draft.split('\n');
    expect(lines[0], where).toBe('1. Every W1 command needs an approval by platform-lead.');
    expect(lines[1], where).toBe('2. The runbook_url of the disk rule: write the runbook first, the ticket asks for it.');
    expect(lines.slice(2).every((l, i) => l === `${i + 3}. [open: your answer]`), `${where}: ${draft}`).toBe(true);
    // the sources under each item: the Policy (a setting) and the task (a link to it); the open ones say why
    expect(await page.textContent(`${card} [data-asked-item="1"]`)).toContain('Policy default approvers');
    expect(await page.textContent(`${card} [data-asked-item="1"] [data-asked-confidence]`)).toBe('high confidence');
    expect(await page.getAttribute(`${card} [data-asked-item="2"] a[data-asked-source="T1"]`, 'href')).toBe('#task/PLAT-7');
    expect(await page.textContent(`${card} [data-asked-item="3"]`)).toContain('open: no fact or setting names a window');
    expect(await page.textContent(`${card} [data-asked-cost]`)).toMatch(/\$0\.0123 · claude-haiku-5-5 · \d+\.\d s/);
    // nothing was sent by the press
    expect(w.audit(['ticket.comment']).length, where).toBe(before);
  };

  it('Inbox → Jobs at 1440×900, day: the draft and its sources; a second press asks again', async () => {
    const page = await fresh(1440, 900, 'light');
    await page.goto(`${w.url}/#inbox/jobs/PLAT-7`);
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]');
    await suggest(page, '[data-chatpanel]', 'inbox day');
    await shot(page, 'ask-suggest-inbox-1440-day.png', '[data-chatpanel]');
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
    await phone.goto(`${w.url}/#inbox/jobs/PLAT-7`);
    await phone.waitForSelector('[data-job-detail="PLAT-7"]');
    await phone.click('[data-chat-sheet]');
    await suggest(phone, '[data-chatpanel].open', 'phone');
    await shot(phone, 'ask-suggest-phone-390-dusk.png', '[data-chatpanel].open');
    await phone.close();
    expect(errors).toEqual([]);
  }, 120_000);

  it('dusk at 1440×900: an open item is not sent; the edited draft is, and its use is recorded', async () => {
    const page = await fresh(1440, 900, 'dark');
    await page.goto(`${w.url}/#inbox/jobs/PLAT-7`);
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]');
    const panel = '[data-chatpanel]';
    await suggest(page, panel, 'inbox dusk');
    await shot(page, 'ask-suggest-inbox-1440-dusk.png', panel);
    await page.click(`${panel} [data-asked-send="PLAT-7"]`);
    await page.waitForSelector('.toast:has-text("still open")');
    expect(w.audit(['ticket.comment'])).toEqual([]);
    const ta = `${panel} [data-asked-answer="PLAT-7"]`;
    const edited = (await page.inputValue(ta)).replace(/\[open: your answer\]/g, 'Not known yet: decide it in the ticket.');
    await page.fill(ta, edited);
    await page.click(`${panel} [data-asked-send="PLAT-7"]`);
    await page.waitForSelector('.toast:has-text("answer sent")');
    expect(w.audit(['ticket.comment']).at(-1)!.data).toMatchObject({ via: 'dashboard', text: edited });
    expect(w.audit(['ask.suggestion.used']).at(-1)!.data).toMatchObject({ as: 'edited' });
    expect(w.audit(['ask.suggested']).every((r) => !JSON.stringify(r.data).includes('platform-lead.'))).toBe(true);
    await page.close();
    expect(errors).toEqual([]);
  }, 120_000);
});
