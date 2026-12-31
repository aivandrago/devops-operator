/**
 * No task dies on "no playbook fits" and no question fails a task (SPEC §7.3, §7.4), in a real browser: the Needs a
 * playbook card (Investigate read-only, Pick a playbook, Draft a new playbook) on the task page and in Needs you, the
 * questions that wait with their age, reminders and pause, the Paused chip, and Investigate on an old failure in
 * Jobs → Why tasks fail (a read-first follow-up task; the old task is not touched). A real serve with a scripted model; the
 * Inbox rows of other tasks and the failure summary are sample data shaped like the live ones (MCP-4, OPS-1, OPS-3).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze, 1440 and 390).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;
const H = 3_600_000;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fallback-ui-'));
  const script = join(dir, 'script.json');
  // the old record: triage chose a playbook that was not offered, so the task blocked before its plan
  writeFileSync(script, JSON.stringify({ triage: { summary: 'q', playbook: 'nope', environment: 'staging', inputs: [], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return await r.json() as Record<string, unknown>;
  };
  const blocked = async (title: string) => {
    const t = await call('POST', '/api/tasks', { title });
    for (let i = 0; i < 50 && (await call('GET', `/api/tasks/${t.task as string}`) as { task: { state: string } }).task.state !== 'Blocked'; i++) await new Promise((r) => setTimeout(r, 100));
    return t.task as string;
  };
  // one blocked before its plan (it takes a playbook here), one that ended Failed (it gets a follow-up)
  const open = await blocked('Read only: why does the checkout of acme/dop at master hold the project\'s first commit?');
  const ended = await blocked('Something is odd with the nightly export');
  // only a person stops (SPEC §5.13): the token signs in as the dashboard does
  const cookie = (await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })).headers.get('set-cookie')!.split(';')[0]!;
  await fetch(`${url}/api/tasks/${ended}/stop`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-DOP': '1' }, body: JSON.stringify({ reason: 'stopped from the dashboard' }) });
  return { url, token, open, ended, call, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
/** The sample rows of Needs you: a task that needs a playbook, a question reminded twice, one that paused. */
const INBOX = (pick: { name: string; title: string; builtin: boolean; tiers: string[] }[]) => ({
  needsPlaybook: [{ task: 'OPS-7', title: 'Ops: CertificateExpiresSoon on example: tls', since: now - 40 * 60_000, reason: 'no playbook fits this ticket and no built-in fallback can run here. Offered: p0-unknown, p5-red-ci', playbooks: pick, investigate: true, draft: '#config/new/Playbook' }],
  waitingQuestions: [
    { task: 'OPS-1', title: 'Ops: DiskSpaceHigh on example: disk 91% full', kind: 'clarify', questions: ['Which runbook URL should the rule carry?'], at: now - 9 * H, reminders: 2, lastReminder: now - H, nextReminder: now + 15 * H, expires: now + 63 * H, env: 'production' },
    { task: 'OPS-5', title: 'Ops: MemoryHigh on example', kind: 'clarify', questions: ['May the cache be cleared?'], at: now - 80 * H, reminders: 3, paused: true },
  ],
});
const SUMMARY = (ended: string) => ({
  days: 30, failed: 3, blocked: 0, categories: { context: 2, human: 1 },
  playbooks: [{ name: '(no playbook)', agent: null, failed: 3, categories: { context: 2, human: 1 }, top: 'context', fixes: [] }],
  agents: [],
  fixes: [{ code: 'no-playbook', title: 'No playbook fits the ticket', text: 'dop now takes a built-in fallback when no playbook fits (answer, investigate, an ops runbook; read first). Investigate this one read-only now; add a playbook if this kind of ticket comes often.', where: 'Investigate', href: `#task/${ended}`, n: 2, action: 'investigate', tasks: [ended] }],
  recent: [{ task: ended, category: 'context', code: 'no-playbook', title: 'No playbook fits the ticket', why: 'No playbook fits the ticket: triage chose playbook "nope", which was not offered for this ticket.', playbook: null, agent: null, at: now - H, action: 'investigate' }],
  model: { on: true, why: null, spentToday: 0, usdPerDay: 0.05 },
});
// Why tasks fail (SPEC §5.10.22): the failure that ended before the fallbacks, with its suggestion and Investigate
const FAILS_INBOX = (ended: string) => {
  const failure = { task: ended, category: 'context', code: 'no-playbook', title: 'No playbook fits the ticket', why: 'No playbook fits the ticket: triage chose playbook "nope", which was not offered for this ticket.', by: 'rules', evidence: [], also: [], updated: now - H,
    fix: { text: SUMMARY(ended).fixes[0]!.text, where: 'Investigate', href: `#task/${ended}`, action: 'investigate' } };
  const fix = { task: ended, category: 'context', code: 'no-playbook', failureAt: now - H, action: 'suggest', safe: false, text: failure.fix.text, status: 'suggested', attempt: 0, by: 'rules', actor: 'dop-autofix', at: now - H };
  const item = { task: ended, title: 'Something is odd with the nightly export', state: 'Failed', failure, fix, open: true, resolved: false, old: false, rerunState: null };
  return { days: 30, open: 1, proposals: 0, items: [item], groups: [{ category: 'context', label: 'Missing context', n: 1, open: 1 }], auto: { on: true, why: null, spentToday: 0, usdPerDay: 3, usdPerFix: 0.05, dryRun: false, killed: false } };
};

async function signIn(page: Page, url: string, token: string, hash = '#inbox') {
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  if (!await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 10_000 }).then(() => true, () => false)) {
    await page.reload();
    if (await page.$('input[aria-label="API token"]')) { await page.fill('input[aria-label="API token"]', token); await page.click('button:has-text("Sign in")'); }
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 });
  }
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

describe.skipIf(!PW)('fallback playbooks and questions that wait', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (width = 1440, height = 900) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    const pick = ((await w.call('GET', `/api/tasks/${w.open}`)) as { playbookChoice?: { playbooks: never[] } }).playbookChoice?.playbooks ?? [];
    await page.route('**/api/inbox', safeRoute(async (r) => {
      const j = await (await r.fetch()).json() as Record<string, unknown>;
      const s = INBOX(pick);
      await r.fulfill({ json: { ...j, needsPlaybook: [...(j.needsPlaybook as unknown[] ?? []), ...s.needsPlaybook], waitingQuestions: [...(j.waitingQuestions as unknown[] ?? []), ...s.waitingQuestions] } });
    }));
    await page.route('**/api/failures?*', safeRoute((r) => r.fulfill({ json: SUMMARY(w.ended) })));
    await page.route('**/api/failures/inbox?*', safeRoute((r) => r.fulfill({ json: FAILS_INBOX(w.ended) })));
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
    await signIn(page, w.url, w.token);
    return page;
  };

  it('Needs you: a task that needs a playbook (its card with the three ways on), and the questions that wait with their age', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-key="playbook:OPS-7"]');
    expect(await page.textContent('[data-key="playbook:OPS-7"] .nkind')).toBe('Needs a playbook');
    // a task blocked before its plan (the old "no playbook fits") is listed once, with the choice, not under Blocked
    expect(await page.textContent(`[data-key="playbook:${w.open}"] .nkind`)).toBe('Needs a playbook');
    expect(await page.locator(`[data-key^="blocked:${w.open}"]`).count()).toBe(0);
    expect(await page.textContent('[data-key="clarify:OPS-1"] [data-question-wait]')).toMatch(/^asked 9 h 0 min ago · reminded 2× · next reminder in 1[45] h · pauses in 2 d without an answer$/);
    expect(await page.textContent('[data-key="clarify:OPS-1"] .nage')).toBe('9 h');
    expect(await page.textContent('[data-key="clarify:OPS-5"] .nkind')).toBe('Paused');
    expect(await page.textContent('[data-key="clarify:OPS-5"] [data-question-wait]')).toContain('paused: no answer for 3 days — answer and it goes on; nothing failed');
    expect(await page.getAttribute('[data-key="clarify:OPS-1"] [data-clarify-answer]', 'href')).toContain('OPS-1');
    await page.click('[data-key="playbook:OPS-7"] [data-row-open]');
    await page.waitForSelector('[data-playbook-choice="OPS-7"]:visible');
    const card = '[data-playbook-choice="OPS-7"]';
    expect(await page.textContent(`${card} .ti`)).toBe('Needs a playbook');
    expect(await page.textContent(`${card} [data-pb-investigate]`)).toBe('Investigate read-only');
    expect(await page.textContent(`${card} [data-pb-draft]`)).toBe('Draft a new playbook');
    expect(await page.getAttribute(`${card} [data-pb-draft]`, 'href')).toBe('#config/new/Playbook');
    expect(await page.isDisabled(`${card} [data-pb-pick]`)).toBe(true);
    // the list is the page's own (dd): the profile's playbooks and the built-in ones with their tiers
    await page.click(`${card} [data-pb-list] .dd-btn`);
    await page.waitForSelector('.dd-pop [role=option]');
    const options = await page.$$eval('.dd-pop [role=option]', (xs) => xs.map((x) => x.textContent));
    expect(options).toEqual(expect.arrayContaining(['Investigate (read-only) · investigate (built in) · R', 'Answer a question (read-only) · answer (built in) · R']));
    await page.click('.dd-pop [role=option]:has-text("investigate (built in)")');
    expect(await page.isDisabled(`${card} [data-pb-pick]`)).toBe(false);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'needs-you-1440.png'), fullPage: false });
    expect(errors).toEqual([]);
    await page.close();
  });

  it('the task page: Needs a playbook; Investigate read-only takes the built-in fallback and plans it', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#task/${w.open}`);
    await page.waitForSelector(`[data-playbook-choice="${w.open}"]`);
    expect(await page.textContent(`[data-playbook-choice="${w.open}"] [data-pb-reason]`)).toContain('which was not offered');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-needs-playbook-1440.png'), fullPage: false });
    await page.click(`[data-playbook-choice="${w.open}"] [data-pb-investigate]`);
    await page.waitForSelector('[data-fallback="investigate"]', { timeout: 15_000 });
    const t = await w.call('GET', `/api/tasks/${w.open}`) as { task: { playbook: string; state: string }; playbookChoice: unknown };
    expect(t.task.playbook).toBe('investigate');
    expect(t.playbookChoice).toBeNull();
    expect(await page.textContent('[data-fallback]')).toMatch(/^Picked: investigate|^Built-in fallback: investigate/);
    expect(errors).toEqual([]);
    await page.close();
  });

  it('Why tasks fail: Investigate on an old failure opens a read-first follow-up; the old task stays as it ended', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector(`[data-fail-item="${w.ended}"] [data-fail-investigate="${w.ended}"]`);
    expect(await page.textContent(`[data-fail-item="${w.ended}"] [data-fix-text]`)).toContain('dop now takes a built-in fallback');
    // Investigate stands in for Re-run with fix: a read-first follow-up, not the same run again
    expect(await page.$$(`[data-fail-item="${w.ended}"] [data-fix-rerun]`)).toHaveLength(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'failures-investigate-1440.png'), fullPage: false });
    await page.click(`[data-fail-item="${w.ended}"] [data-fail-investigate="${w.ended}"]`);
    await page.waitForFunction((k) => location.hash === `#task/${encodeURIComponent(`${k}-investigate`)}`, w.ended, { timeout: 15_000 });
    await page.waitForSelector('[data-fallback]');
    expect(await page.textContent('[data-fallback]')).toContain(`(of ${w.ended})`);
    const old = await w.call('GET', `/api/tasks/${w.ended}`) as { task: { state: string } };
    expect(old.task.state).toBe('Failed');
    expect(errors).toEqual([]);
    await page.close();
  });

  it('the phone at 390: the rows and the card fit, nothing scrolls sideways', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-key="playbook:OPS-7"]');
    await page.click('[data-key="playbook:OPS-7"] [data-row-open]');
    await page.waitForSelector('[data-playbook-choice="OPS-7"]:visible');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'needs-you-390.png'), fullPage: true });
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector(`[data-fail-item="${w.ended}"] [data-fail-investigate]`);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'failures-investigate-390.png'), fullPage: true });
    expect(errors).toEqual([]);
    await page.close();
  });
});
