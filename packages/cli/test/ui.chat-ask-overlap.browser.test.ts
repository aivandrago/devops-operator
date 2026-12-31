/**
 * The chat column is one flow that never overlaps (owner 2026-12-25: the questions card and the conversation ran into
 * each other on the right): a job in Clarifying with dop's questions AND earlier messages in its conversation. The
 * card sits in the scrolling log at its place in time, in full (no inner scroll); while it is out of view a sticky
 * "Answer the questions" bar brings it back; the answer box and its button are always reachable; answering works.
 * Inbox → Jobs at 1440×900 and the phone sheet at 390×844, the task page, day and dusk. A real serve with a scripted
 * model, sample data only. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes previews.
 */
import { randomUUID } from 'node:crypto';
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

// four long questions, as the owner's job had
const QUESTIONS = [
  'The comment about the sudo rights in /etc/sudoers.d/disk is cut off at the W1 list. Which commands need an approval every time (the full prune command with its filter, fstrim -v /var/lib/pool, anything else)?',
  'Where does the DiskSpaceHigh rule live (which repository or file), and what https address should runbook_url point to? Is there a runbook page already, or should one be written?',
  'Who approves the cleanup on the build host (prune inside the pool and fstrim), and is there a time window when it is safe to run while CI is active?',
  'Should log rotation and a regular prune be set up as part of this ticket, or only decided and written down?',
];
const CTX = 'task:PLAT-7';
const CHAT = randomUUID(); // a conversation id is a UUID (the API's routes)

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-askflow-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: QUESTIONS, tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  // the person talked about this job before dop asked, and once after
  const say = (texts: [string, string][]) => {
    const st = openProfileState(join(dir, 'data'), 'acme');
    st.setChatContext('acme', CHAT, 'lee', CTX);
    for (const [role, text] of texts) st.addChatMessage({ workspace: 'acme', chat: CHAT, by: 'lee', role: role as 'person' | 'agent', text });
    st.close();
  };
  say(Array.from({ length: 4 }, (_, i) => [[`person`, `Earlier question ${i + 1}: how full is the disk on the pool, and what fills it? ${'Some more words to make it wrap. '.repeat(3)}`], ['agent', `Earlier answer ${i + 1}: the pool is at 85 %; images and build caches take most of it. ${'A longer explanation that wraps over a few lines. '.repeat(4)}`]] as [string, string][]).flat());
  await new Promise((r) => setTimeout(r, 20));
  await run(['task', 'new', 'PLAT-7', 'Find what fills the disk and add runbook_url', ...common], quiet);
  await new Promise((r) => setTimeout(r, 20));
  say([['person', 'Later note: the CI window is 02:00–04:00, after that it is busy.'], ['agent', 'Noted: the cleanup waits for that window.']]);
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  return { url: `http://127.0.0.1:${port}`, token, audit: (kinds: string[]) => { const s = openProfileState(join(dir, 'data'), 'acme'); try { return s.auditOf(kinds, {}); } finally { s.close(); } }, stop: async () => { ac.abort(); await done; } };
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

/**
 * The layout of the chat column: the card against every message (no two boxes share a pixel), the order in the log,
 * and whether the answer box and its button are the topmost thing at their centre (visible, not under anything).
 */
async function layout(page: Page, panel: string) {
  return page.evaluate((sel) => {
    const p = document.querySelector(sel)!;
    const card = p.querySelector('[data-asked]') as HTMLElement | null;
    const msgs = [...p.querySelectorAll('[data-msg]')] as HTMLElement[];
    const r = (e: Element) => e.getBoundingClientRect();
    const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    const overlaps: string[] = [];
    if (card) {
      const parts = [card, ...card.querySelectorAll('ol, li, textarea, button, .hd')] as HTMLElement[];
      for (const m of msgs) for (const x of parts) if (hit(r(x), r(m))) overlaps.push(`${x.tagName.toLowerCase()} × ${(m.textContent || '').slice(0, 40)}`);
    }
    // every message against every other message too
    for (let i = 0; i < msgs.length; i++) for (let j = i + 1; j < msgs.length; j++) if (hit(r(msgs[i]!), r(msgs[j]!))) overlaps.push(`msg ${i} × msg ${j}`);
    const top = (e: HTMLElement | null) => {
      if (!e) return 'missing';
      const b = r(e);
      if (!b.width || !b.height) return 'no size';
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return `off screen ${Math.round(x)},${Math.round(y)}`;
      const at = document.elementFromPoint(x, y);
      return at && (at === e || e.contains(at)) ? 'ok' : `covered by ${at ? `${at.tagName.toLowerCase()}.${at.className}` : 'nothing'}`;
    };
    const log = p.querySelector('[data-chatlog]') as HTMLElement | null;
    const kids = log ? [...log.children] : [];
    const slot = p.querySelector('[data-chat-notes]');
    return {
      msgs: msgs.length,
      overlaps,
      before: kids.filter((k, i) => k.matches('[data-msg]') && i < kids.indexOf(slot as Element)).length,
      after: kids.filter((k, i) => k.matches('[data-msg]') && i > kids.indexOf(slot as Element)).length,
      cardScrolls: card ? (() => { for (let e: HTMLElement | null = card; e && e !== log; e = e.parentElement) { const s = getComputedStyle(e); if (/(auto|scroll|hidden)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 1) return true; } return false; })() : false,
      // one field per question: the one nearest the button (the focused one, after the bar)
      textarea: top((p.querySelector('[data-asked-answer]:focus') as HTMLElement | null) ?? ([...p.querySelectorAll('[data-asked-answer]')].at(-1) as HTMLElement | undefined) ?? null),
      send: top(p.querySelector('[data-asked-send]')),
      composer: top(p.querySelector('#chatbox')),
      bar: (() => { const b = p.querySelector('[data-ask-bar]') as HTMLElement | null; return b && !b.hidden && b.offsetHeight ? top(b) : 'hidden'; })(),
    };
  }, panel);
}

describe.skipIf(!PW)('the chat column with dop\'s questions and a conversation is one flow', () => {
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
    return page;
  };
  /** Waits for the ten messages of the seeded conversation; says what the column and the API show when they do not come. */
  const tenMessages = async (page: Page, panel: string) => {
    await page.waitForFunction((sel) => document.querySelectorAll(`${sel} [data-msg]`).length >= 10, panel, { timeout: 20_000 }).catch(async (e) => {
      const seen = await page.evaluate(async (sel) => {
        const about = await fetch(`/api/chat/about?context=${encodeURIComponent('task:PLAT-7')}`).then((r) => r.text()).catch((x) => String(x));
        return `${location.hash} | panel: ${(document.querySelector(sel) as HTMLElement | null)?.innerText.slice(0, 400).replace(/\s+/g, ' ')} | about: ${about.slice(0, 400)}`;
      }, panel);
      throw new Error(`no conversation: ${seen} (${(e as Error).message.split('\n')[0]})`);
    });
  };
  const shot = async (page: Page, name: string) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(SHOTS, name) });
  };
  /** The checks of one place: no overlap, the order by time, the card whole; at the bottom the answer is on screen. */
  const check = async (page: Page, panel: string, where: string) => {
    await page.waitForSelector(`${panel} [data-chat-notes] [data-asked="PLAT-7"]`);
    // dop drafts the answers by itself when the card shows: measured once its draft (or why not) is in
    await page.waitForSelector(`${panel} [data-asked="PLAT-7"] [data-asked-cost], ${panel} [data-asked="PLAT-7"] [data-asked-error]`);
    await page.waitForFunction((sel) => document.querySelectorAll(`${sel} [data-msg]`).length >= 10, panel);
    await page.waitForTimeout(300);
    const l = await layout(page, panel);
    expect(l.overlaps, where).toEqual([]);
    expect(l.msgs, where).toBe(10);
    // at its place in time: the eight earlier messages above it, the two later ones under it
    expect([l.before, l.after], where).toEqual([8, 2]);
    expect(l.cardScrolls, `${where}: the card has no scroll of its own`).toBe(false);
    expect(l.composer, `${where}: the composer`).toBe('ok');
    // the card in view: the answer box and its button are visible and on top
    // (with dop's draft in, each open question has its line under its box: the card is taller than one screen of the
    // column, so the last box and the button are each brought into view and found on top)
    await page.locator(`${panel} [data-asked-answer]`).last().scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    const t = await layout(page, panel);
    await page.locator(`${panel} [data-asked-send]`).scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    const v = await layout(page, panel);
    expect([t.textarea, v.send], where).toEqual(['ok', 'ok']);
    expect([...t.overlaps, ...v.overlaps], where).toEqual([]);
    for (const q of QUESTIONS) expect(await page.textContent(`${panel} [data-asked="PLAT-7"]`)).toContain(q);
    return l;
  };
  /** Scrolled away from the card, the sticky bar is shown, and it brings the answer box back with the focus in it. */
  const bar = async (page: Page, panel: string, where: string) => {
    await page.evaluate((sel) => { const l = document.querySelector(`${sel} [data-chatlog]`) as HTMLElement; l.scrollTop = 0; }, panel);
    await page.waitForSelector(`${panel} [data-ask-bar]:not([hidden])`);
    await page.waitForTimeout(150);
    expect((await layout(page, panel)).bar, where).toBe('ok');
    // as many as the card lists (core adds its own, the environment and the change, to the four of the triage)
    const n = await page.locator(`${panel} [data-asked="PLAT-7"] ol > li`).count();
    expect(n).toBeGreaterThanOrEqual(QUESTIONS.length);
    expect(await page.textContent(`${panel} [data-ask-bar]`)).toContain(`Answer the ${n} questions`);
    await page.click(`${panel} [data-ask-bar]`);
    await page.waitForFunction(() => document.activeElement?.hasAttribute('data-asked-answer'));
    await page.waitForTimeout(400);
    // the focused field is in view (one field per question: on a short screen the button may be further down)
    expect((await layout(page, panel)).textarea, where).toBe('ok');
    await page.locator(`${panel} [data-asked-send]`).scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    expect((await layout(page, panel)).send, where).toBe('ok');
    await page.waitForSelector(`${panel} [data-ask-bar][hidden]`, { state: 'attached' });
  };

  it('Inbox → Jobs at 1440×900, day and dusk: the card between the messages, nothing overlaps, the sticky bar', async () => {
    for (const theme of ['dark', 'light']) {
      const page = await fresh(1440, 900, theme);
      await page.goto(`${w.url}/#inbox/tasks/PLAT-7`);
      await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]');
      // as it opens: at the bottom, the latest messages (the shot comes first, so a failing run still shows it)
      await tenMessages(page, '[data-chatpanel]');
      await shot(page, `chat-ask-inbox-1440-${theme === 'dark' ? 'dusk' : 'day'}.png`);
      await check(page, '[data-chatpanel]', `inbox 1440 ${theme}`);
      await bar(page, '[data-chatpanel]', `inbox 1440 ${theme}`);
      await shot(page, `chat-ask-inbox-1440-${theme === 'dark' ? 'dusk' : 'day'}-answer.png`);
      await page.close();
    }
    expect(errors).toEqual([]);
  }, 120_000);

  it('the task page column at 1440×900 shows the same card in the flow', async () => {
    const page = await fresh(1440, 900);
    await page.goto(`${w.url}/#task/PLAT-7`);
    await tenMessages(page, '[data-chatpanel]');
    await shot(page, 'chat-ask-task-1440-dusk.png');
    await check(page, '[data-chatpanel]', 'task page 1440');
    await page.close();
    expect(errors).toEqual([]);
  }, 90_000);

  it('a phone at 390×844: the sheet, nothing overlaps, the answer is reachable, and answering works', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#inbox/tasks/PLAT-7`);
    await page.waitForSelector('[data-job-detail="PLAT-7"]');
    await page.click('[data-chat-sheet]');
    const panel = '[data-chatpanel].open';
    await tenMessages(page, panel);
    await shot(page, 'chat-ask-phone-390-dusk.png');
    await check(page, panel, 'phone');
    await bar(page, panel, 'phone');
    // answering works from here: it goes back as a ticket comment would
    await page.fill(`${panel} [data-asked-answer="PLAT-7"]`, 'Only the prune and fstrim need an approval; the rule lives in acme/infra.');
    await page.click(`${panel} [data-asked-send="PLAT-7"]`);
    await page.waitForSelector('.toast:has-text("answer sent")');
    const c = w.audit(['ticket.comment']).filter((x) => x.task === 'PLAT-7');
    expect(c.at(-1)!.data).toMatchObject({ via: 'dashboard', text: expect.stringMatching(/^1\. Only the prune and fstrim need an approval; the rule lives in acme\/infra\.\n2\. \(open: dop decides\./) });
    await page.close();
    expect(errors).toEqual([]);
  }, 120_000);
});
