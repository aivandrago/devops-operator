/**
 * A steady stream of events leaves the open task chat and the "Just approved" card still (owner 2026-12-31: with a task
 * chat open in the Inbox, the chat blinked about three times every few seconds). Events that change nothing on screen
 * keep the same nodes: the conversation's messages, the card and its lines (no fade-in again); a step that changed is
 * patched in place. The chat list and the full-width rail keep their rows the same way. A real serve with a scripted
 * model; the events come over the page's own stream. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-steady-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({
    triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
    agentText: 'The plan resizes the staging node group; nothing else changes.',
  }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], { out: () => undefined, err: () => undefined });
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { url: `http://127.0.0.1:${port}`, token, stop: async () => { ac.abort(); await done; } };
}

/** The page's event stream, kept where the test can send it events of its own (as core's would come). */
async function tapEvents(page: Page) {
  await page.addInitScript(() => {
    const Real = window.EventSource;
    class Tapped extends Real { constructor(u: string | URL, o?: EventSourceInit) { super(u, o); (window as unknown as { __es: EventSource }).__es = this; } }
    window.EventSource = Tapped as typeof EventSource;
  });
}
/** `n` events of the given kinds, one every `ms`, while the texts on screen are read every 100 ms. */
async function stream(page: Page, kinds: string[], n: number, ms: number) {
  return page.evaluate(async ([kinds, n, ms]) => {
    const seen = new Set<string>();
    const faint: string[] = [];
    const read = () => {
      const c = document.querySelector('[data-approved^="PLAT-7/"]');
      if (c) seen.add((c as HTMLElement).innerText);
      for (const li of document.querySelectorAll('.aseq li')) if (Number(getComputedStyle(li).opacity) < 0.99) faint.push(li.getAttribute('data-step-state') || '');
    };
    const t = setInterval(read, 100);
    const es = (window as unknown as { __es: EventSource }).__es;
    for (let i = 0; i < n; i++) {
      es.dispatchEvent(new MessageEvent('audit', { data: JSON.stringify({ kind: kinds[i % kinds.length], data: {} }) }));
      await new Promise((r) => setTimeout(r, ms));
    }
    await new Promise((r) => setTimeout(r, 1200));
    clearInterval(t);
    read();
    return { texts: [...seen], faint };
  }, [kinds, n, ms] as const);
}
/** Counts the message nodes taken out of the conversation and put in from now on. */
const watchLog = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __logMoves: number };
  w.__logMoves = 0;
  const isMsg = (n: Node) => n instanceof Element && n.hasAttribute('data-msg');
  new MutationObserver((rs) => { for (const r of rs) w.__logMoves += [...r.addedNodes, ...r.removedNodes].filter(isMsg).length; }).observe(document.querySelector('[data-chatlog]')!, { childList: true });
});

describe.skipIf(!PW)('a steady stream of events keeps the chat still', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('the open task chat and the Just approved card keep their nodes; a changed step is patched in place; the list and the rail too', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await tapEvents(page);
    // the task's steps as the card reads them: one step's state set by the test
    const override: Record<string, string> = {};
    await page.route(/\/api\/tasks\/PLAT-7$/, safeRoute(async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const res = await route.fetch();
      const j = await res.json();
      for (const s of j.steps || []) if (override[s.step]) s.state = override[s.step];
      await route.fulfill({ response: res, json: j });
    }));
    let inboxReads = 0, chatReads = 0;
    page.on('request', (r) => { if (/\/api\/inbox$/.test(r.url())) inboxReads++; if (/\/api\/chat\/[0-9a-f-]{36}$/.test(r.url())) chatReads++; });
    await page.goto(`${w.url}/#inbox/needs`);
    await page.fill('input[aria-label="API token"]', w.token);
    await page.click('button:has-text("Sign in")');
    await page.waitForSelector('[data-itab=needs]', { timeout: 30_000 });
    if (await page.getAttribute('[data-itab=needs]', 'aria-selected') !== 'true') await page.click('[data-itab=needs]');
    await page.waitForSelector('[data-approve^="PLAT-7/"]', { timeout: 30_000 });
    // a conversation about the task, then the approval: the card shows what core did since
    const asked = await page.evaluate(async () => (await fetch('/api/chat', { method: 'POST', headers: { 'X-DOP': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'What does this change?', context: 'task:PLAT-7' }) })).status);
    expect(asked).toBe(202);
    await page.click('[data-approve^="PLAT-7/"]');
    await page.waitForSelector('[data-approved^="PLAT-7/"] [data-approved-steps] li[data-step-state^="task:"]', { timeout: 15_000 });
    await page.waitForSelector('[data-chatlist] a[data-context="task:PLAT-7"]', { timeout: 15_000 });
    await page.click('[data-chatlist] a[data-context="task:PLAT-7"]');
    await page.waitForSelector('[data-chatlog] .msg.agent[data-msg]', { timeout: 15_000 });
    await page.waitForTimeout(1500); // the lines have faded in once
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__card = document.querySelector('[data-approved^="PLAT-7/"]');
      w.__lines = [...document.querySelectorAll('[data-approved^="PLAT-7/"] .aseq li')];
      w.__msgs = [...document.querySelectorAll('[data-chatlog] [data-msg]')];
    });
    await watchLog(page);
    const [r0, c0] = [inboxReads, chatReads];

    // unrelated events: of a task, of the fleet, of another chat
    const s = await stream(page, ['task.updated', 'chat.answered', 'finding.seen', 'chat.from'], 16, 250);
    expect(inboxReads - r0, 'the Inbox was drawn again meanwhile').toBeGreaterThanOrEqual(2);
    expect(chatReads - c0, 'the conversation was read again meanwhile').toBeGreaterThanOrEqual(2);
    const same = await page.evaluate(() => {
      const w = window as unknown as { __card: Element; __lines: Element[]; __msgs: Element[]; __logMoves: number };
      const msgs = [...document.querySelectorAll('[data-chatlog] [data-msg]')];
      const lines = [...document.querySelectorAll('[data-approved^="PLAT-7/"] .aseq li')];
      return { card: document.querySelector('[data-approved^="PLAT-7/"]') === w.__card, lines: lines.length === w.__lines.length && lines.every((x, i) => x === w.__lines[i]),
        msgs: msgs.length === w.__msgs.length && msgs.every((x, i) => x === w.__msgs[i]), moves: w.__logMoves };
    });
    expect(same).toEqual({ card: true, lines: true, msgs: true, moves: 0 });
    expect(s.texts.length, s.texts.join('\n---\n')).toBe(1);
    expect(s.faint, 'no line faded in again').toEqual([]);

    // a step changed: its line follows in place, the card and the other lines stay
    const step = await page.$eval('[data-approved^="PLAT-7/"] .aseq li:nth-child(2) code', (e) => e.textContent!);
    const was = await page.getAttribute('[data-approved^="PLAT-7/"] .aseq li:nth-child(2)', 'data-step-state');
    override[step] = was === 'failed' ? 'done' : 'failed';
    await stream(page, ['task.step'], 2, 300);
    await expect.poll(() => page.getAttribute('[data-approved^="PLAT-7/"] .aseq li:nth-child(2)', 'data-step-state'), { timeout: 10_000 }).toBe(override[step]);
    const kept = await page.evaluate(() => {
      const w = window as unknown as { __card: Element; __lines: Element[] };
      const lines = [...document.querySelectorAll('[data-approved^="PLAT-7/"] .aseq li')];
      return { card: document.querySelector('[data-approved^="PLAT-7/"]') === w.__card, line: lines[1] === w.__lines[1], text: lines[1]!.textContent };
    });
    expect(kept.card).toBe(true);
    expect(kept.line).toBe(true);
    expect(kept.text).toContain(override[step] === 'failed' ? 'failed' : 'done');

    // the list of conversations: its rows stay through events of chats
    await page.click('[data-chatback]');
    await page.waitForSelector('[data-chatlist] a[data-context="task:PLAT-7"]', { timeout: 10_000 });
    await page.waitForTimeout(500);
    await page.evaluate(() => { (window as unknown as { __rows: Element[] }).__rows = [...document.querySelectorAll('[data-chatlist] a[data-chat], [data-chatlist] .lbl, [data-chatlist] [data-chat-older]')]; });
    await stream(page, ['task.updated', 'chat.answered', 'task.step', 'chat.from'], 12, 250);
    // every row, group label and "N older" line of the list is the same node it was
    expect(await page.evaluate(() => {
      const was = (window as unknown as { __rows: Element[] }).__rows;
      const xs = [...document.querySelectorAll('[data-chatlist] a[data-chat], [data-chatlist] .lbl, [data-chatlist] [data-chat-older]')];
      return was.length > 0 && xs.length === was.length && xs.every((x, i) => x === was[i]);
    })).toBe(true);

    // the full-width rail: the open conversation and the rail's rows stay
    await page.click('[data-chatlist] a[data-context="task:PLAT-7"]');
    await page.waitForSelector('[data-chatlog] .msg.agent[data-msg]', { timeout: 10_000 });
    await page.click('[data-chatwide]');
    await page.waitForSelector('[data-chist-list] a[data-chist-item]', { timeout: 10_000 });
    await page.waitForTimeout(800);
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__rail = [...document.querySelectorAll('[data-chist-list] a[data-chist-item]')];
      w.__msgs = [...document.querySelectorAll('[data-chatlog] [data-msg]')];
    });
    await watchLog(page);
    await stream(page, ['chat.answered', 'task.updated', 'chat.from'], 9, 250);
    const rail = await page.evaluate(() => {
      const w = window as unknown as { __rail: Element[]; __msgs: Element[]; __logMoves: number };
      const xs = [...document.querySelectorAll('[data-chist-list] a[data-chist-item]')];
      const msgs = [...document.querySelectorAll('[data-chatlog] [data-msg]')];
      return { rail: xs.length === w.__rail.length && xs.every((x, i) => x === w.__rail[i]), msgs: msgs.length === w.__msgs.length && msgs.every((x, i) => x === w.__msgs[i]), moves: w.__logMoves };
    });
    expect(rail).toEqual({ rail: true, msgs: true, moves: 0 });
    await page.keyboard.press('Escape');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
