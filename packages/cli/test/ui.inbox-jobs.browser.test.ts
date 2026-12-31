/**
 * Inbox → Jobs (owner 2026-12-22) in a real browser: three tabs (Needs you first since 2026-12-24, Jobs, History) and the old hashes
 * land where their content is now; Jobs is a list of jobs (filters, search, j/k) and the selected job's session, with
 * its chat in the chat column: what dop asked the requester is answered there (it goes back as a ticket comment would);
 * access is asked for in words or with /access and answered with a card (level, how it connects, status, Test
 * connection, Propose → a proposal approved in the chat); a token pasted into a chat is refused and redacted; a job that
 * had no access shows the same card; every row of the Inbox opens its job; Needs you keeps the decided ones folded;
 * History by day; the phone layout; contrast in day and dusk. A real serve with a scripted model, sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440 and 390, dusk).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

const QUESTION = 'Which node group: blue or green?';
const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(4)}`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-jobs-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: [QUESTION], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], quiet);
  await run(['task', 'new', 'PLAT-8', 'Rotate the bastion key', ...common], quiet);
  // PLAT-8 could not use its Credential: the job shows the access card instead of failing
  const st = openProfileState(join(dir, 'data'), 'acme');
  st.audit({ task: 'PLAT-8', actor: 'broker', kind: 'cred.failed', data: { credential: 'ssh-bastion', error: 'no connection "ssh-bastion" in workspace acme' } });
  st.close();
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) as unknown };
  };
  return { url, token, call, audit: (kinds: string[]) => { const s = openProfileState(join(dir, 'data'), 'acme'); try { return s.auditOf(kinds, {}); } finally { s.close(); } }, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
const SAMPLE_TASKS = [
  { key: 'acme/api#41', title: 'Bump the base image of api', state: 'Executing', playbook: 'pb-dependency-bump', env: 'staging', created: now - 5_400_000, updated: now - 60_000, spent: 0.42 },
  { key: 'OPS-120', title: 'Restart the stuck payment worker', state: 'AwaitingApproval', playbook: 'p2-restart-pod', env: 'prod-eu', created: now - 7_200_000, updated: now - 300_000, spent: 0.11 },
  { key: 'OPS-121', title: 'Renew the TLS certificate of shop', state: 'Done', playbook: 'p4-cert', env: 'prod-eu', created: now - 9_000_000, updated: now - 1_800_000, spent: 0.2 },
  { key: 'OPS-99', title: 'Clean old CI caches', state: 'Done', playbook: 'p1-cleanup', env: 'ci', created: now - 3 * 86_400_000, updated: now - 2 * 86_400_000, spent: 0.05 },
];
const WORK = [
  { id: 31, title: 'Inbox restructure', status: 'running', progress: 'Jobs tab: list and session', repo: 'acme/dop', product: 'dop', kind: 'feature', links: [], created: now - 3_600_000, updated: now - 120_000, duration: 3_480_000 },
  { id: 32, title: 'Release notes for 1.2', status: 'done', progress: 'published', repo: 'acme/site', product: 'site', kind: 'docs', links: [], created: now - 86_400_000, updated: now - 4_000_000, duration: 80_000_000 },
];

/** Sample jobs over the real ones; our own development; an approval of a real job in Needs you; the connection test. */
async function sample(page: Page) {
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: [...(await res.json() as unknown[]), ...SAMPLE_TASKS.map((t) => ({ workspace: 'acme', ...t }))] });
  }));
  await page.route('**/api/work?status=all', safeRoute((r) => r.fulfill({ json: { items: WORK, products: ['dop', 'site'], counts: { active: 1, running: 1, waiting: 0, done: 1, all: 2 } } })));
  await page.route('**/api/work/31', safeRoute((r) => r.fulfill({ json: { ...WORK[0], history: [{ at: now - 3_600_000, status: 'running', progress: 'started' }] } })));
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json() as Record<string, unknown>;
    j.approvals = [{ task: 'OPS-120', step: 'restart', title: 'Restart the stuck payment worker', tier: 'W1', env: 'prod-eu', since: now - 300_000, does: 'kubectl rollout restart deploy/payment-worker' }];
    await r.fulfill({ json: j });
  }));
  // Test connection is read-only; here it never leaves the machine
  await page.route('**/api/connections/test', safeRoute((r) => r.fulfill({ json: { ok: true, note: 'signed in as dop-bot (sample)' } })));
}

async function signIn(page: Page, url: string, token: string, hash = '#inbox') {
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  // once more if the first click landed while the form was drawn again
  if (!await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 10_000 }).then(() => true, () => false)) {
    await page.reload();
    // after the reload the page asks the server first: the form, or the signed-in page (the session cookie was set)
    await page.waitForSelector('input[aria-label="API token"], [data-profile-switcher] .psw-btn', { state: 'attached' });
    if (await page.$('input[aria-label="API token"]')) { await page.fill('input[aria-label="API token"]', token); await page.click('button:has-text("Sign in")'); }
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 }).catch(async (e) => {
      const seen = await page.evaluate(() => `${location.hash} | ${(document.body.innerText || '').slice(0, 300).replace(/\s+/g, ' ')}`);
      throw new Error(`not signed in: ${seen} (${(e as Error).message.split('\n')[0]})`);
    });
  }
}
const hash = (page: Page) => page.evaluate(() => decodeURIComponent(location.hash));
const say = async (page: Page, text: string) => {
  await page.waitForSelector('[data-chatpanel] #chatbox');
  await page.fill('[data-chatpanel] #chatbox', text);
  await page.press('[data-chatpanel] #chatbox', 'Enter');
};

/** WCAG 2 contrast by computed style, as ui.inbox-style: AA everywhere, 7:1 for text in the body ink. */
async function contrastIssues(page: Page, root = 'body'): Promise<string[]> {
  return page.evaluate((sel) => {
    type C = [number, number, number, number];
    const cvs = document.createElement('canvas'); cvs.width = cvs.height = 1;
    const cx = cvs.getContext('2d', { willReadFrequently: true })!;
    const rgba = (c: string): C => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const colours = (img: string) => (img.match(/(rgba?|color|oklab|oklch|lab|lch|hsla?)\([^()]*(\([^()]*\)[^()]*)*\)|#[0-9a-f]{3,8}/gi) || []).map(rgba);
    const over = (top: C, under: C): C => { const a = top[3] + under[3] * (1 - top[3]); if (!a) return [0, 0, 0, 0]; return [0, 1, 2].map((i) => (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a).concat(a) as C; };
    const lum = (c: C) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a: C, b: C) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    const ink = rgba(getComputedStyle(document.documentElement).getPropertyValue('--ink').trim());
    const out: string[] = [];
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(document.querySelector(sel)!, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent!.trim() || seen.has(el)) continue;
      seen.add(el);
      if (el.closest('.sr,.vh,[hidden],svg,:disabled,[aria-disabled=true],.scrw,script,style,.vtip:not(.on),.tip,.ctip:not(.on),.newver,option,.sky')) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      let faded = false;
      for (let e: Element | null = el; e; e = e.parentElement) { const st = getComputedStyle(e); if (Number(st.opacity) < 0.99 || st.visibility !== 'visible' || st.display === 'none') { faded = true; break; } }
      if (faded) continue;
      const st = getComputedStyle(el);
      const stack: C[][] = [];
      for (let e: Element | null = el; e; e = e.parentElement) {
        const s2 = getComputedStyle(e);
        const layer: C[] = [];
        const pattern = s2.backgroundSize && s2.backgroundSize !== 'auto' && s2.backgroundSize !== 'auto auto';
        if (s2.backgroundImage && s2.backgroundImage !== 'none' && !s2.backgroundImage.startsWith('url') && !pattern) layer.push(...colours(s2.backgroundImage).filter((c) => c[3] > 0));
        const bg = rgba(s2.backgroundColor);
        if (bg[3] > 0) layer.push(bg);
        if (layer.length) { stack.push(layer); if (layer.every((c) => c[3] >= 0.99)) break; }
      }
      const fg = rgba(st.color);
      let worst = Infinity;
      const tryAll = (i: number, under: C) => {
        if (i < 0) { const f = over(fg, under); worst = Math.min(worst, ratio(f, under)); return; }
        for (const c of stack[i]!) tryAll(i - 1, over(c, under));
      };
      tryAll(stack.length - 1, [255, 255, 255, 1]);
      const size = parseFloat(st.fontSize), bold = Number(st.fontWeight) >= 700;
      const body = fg[0] === ink[0] && fg[1] === ink[1] && fg[2] === ink[2];
      const need = body ? 7 : size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
      if (worst < need - 0.01) out.push(`${worst.toFixed(2)} < ${need}: "${n.textContent!.trim().slice(0, 40)}" (${el.className || el.tagName.toLowerCase()} in ${el.parentElement?.className || ''})`);
    }
    return out;
  }, root);
}

describe.skipIf(!PW)('Inbox → Jobs', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
    // the connection the access card proposes a Credential on (stored, never tested: Test connection says)
    expect((await w.call('POST', '/api/connections/save', { name: 'github', provider: 'github', fields: { token: `github_pat_${'x9'.repeat(41)}` } })).status).toBe(200);
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (width = 1440, height = 900) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page);
    await page.goto(`${w.url}/`);
    // the list beside the session (#inbox/tasks opens the expanded list until the person folds it: ui.jobs-wide)
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.removeItem('dop-jobs-f'); localStorage.setItem('dop-jobs-fold', '1'); });
    await signIn(page, w.url, w.token);
    return page;
  };

  it('three tabs, Needs you first and default while something waits; the old tabs land where their content is now', async () => {
    const page = await fresh();
    await page.waitForSelector('[data-itab=needs][aria-selected=true]');
    expect(await page.$$eval('[data-itab]', (xs) => xs.map((x) => x.getAttribute('data-itab')))).toEqual(['needs', 'findings', 'tasks']);
    // Needs you is amber with its count (the approval of OPS-120)
    expect(await page.getAttribute('[data-itab=needs]', 'class')).toContain('hot');
    expect(Number(await page.textContent('[data-itab=needs] [data-need-count]'))).toBeGreaterThanOrEqual(1);
    // not folded: an old address with a filter lands on the list beside the session with that filter, one without on the expanded list
    await page.evaluate(() => localStorage.removeItem('dop-jobs-fold'));
    for (const [old, to, f] of [['#inbox/overview', '#inbox/tasks?wide', null], ['#inbox/work', '#inbox/tasks', 'ours'], ['#inbox/today', '#inbox/tasks', 'all'], ['#inbox/jobs', '#inbox/tasks?wide', null], ['#inbox/decisions', '#inbox/needs', null], ['#tasks', '#inbox/tasks', 'all'], ['#day', '#inbox/tasks', 'all'], ['#sources/jobs', '#inbox/tasks?wide', null]] as const) {
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.goto(`${w.url}/${old}`);
      await page.waitForFunction((x) => location.hash === x, to, { timeout: 10_000 }).catch(async () => { throw new Error(`${old} landed on ${await page.evaluate(() => location.hash)}, not ${to}`); });
      await page.waitForSelector(`[data-itab=${to.slice(7).split('?')[0]}][aria-selected=true]`);
      if (f) await page.waitForSelector(`[data-jobs-f=${f}][aria-pressed=true]`);
      if (to.endsWith('?wide')) await page.waitForSelector('[data-jobs-wide=all]');
      else { await page.waitForTimeout(300); expect(await page.evaluate(() => location.hash), old).toBe(to); }
      if (old === '#inbox/decisions') await page.waitForSelector('[data-decided-fold][open]');
    }
    await page.close();
  }, 120_000);

  it('Jobs is Tasks: the tab and its crumbs say Tasks; every old #inbox/jobs address lands on #inbox/tasks, its parts and query kept', async () => {
    const page = await fresh();
    await page.waitForSelector('[data-itab=tasks]');
    expect((await page.textContent('[data-itab=tasks]'))!.trim()).toMatch(/^Tasks/);
    expect(await page.getAttribute('[data-itab=tasks]', 'href')).toMatch(/^#inbox\/tasks/);
    for (const [old, to, ready] of [
      ['#inbox/jobs/PLAT-7', '#inbox/tasks/PLAT-7', '[data-job-detail="PLAT-7"]'],
      ['#inbox/jobs/PLAT-7/context', '#inbox/tasks/PLAT-7/context', '[data-job-view=context][aria-current=page]'],
      ['#inbox/jobs?wide&f=running&q=api', '#inbox/tasks?wide&f=running&q=api', '[data-jobs-wide]'],
      ['#/inbox/jobs?view=timeline&period=7d', '#inbox/tasks?view=timeline&period=7d', '[data-jobs-view=timeline][aria-pressed=true]'],
    ] as const) {
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.goto(`${w.url}/${old}`);
      await page.waitForFunction((x) => location.hash === x, to, { timeout: 10_000 }).catch(async () => { throw new Error(`${old} landed on ${await page.evaluate(() => location.hash)}, not ${to}`); });
      await page.waitForSelector(ready);
      expect(await page.getAttribute('[data-itab=tasks]', 'aria-selected'), old).toBe('true');
    }
    // the session's way up and the task page's crumb say Tasks
    await page.goto(`${w.url}/#task/PLAT-7`);
    await page.waitForSelector('[data-task-back]');
    expect((await page.textContent('[data-task-back]'))!.trim()).toBe('Tasks');
    expect(await page.getAttribute('[data-task-back]', 'href')).toBe('#inbox/tasks/PLAT-7');
    await page.close();
  }, 120_000);

  it('Jobs: waits for you, then running, then done today; filters, the Done period, search, j/k; a pick opens its session and its chat', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-jobs-list] [data-job-row="acme/api#41"]');
    // Today (the default): no job that ended before today
    const order = await page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.map((x) => [x.getAttribute('data-job-row'), x.getAttribute('data-jg')]));
    expect(order.map((x) => x[0])).not.toContain('OPS-99');
    const groups = order.map((x) => x[1]);
    expect(groups).toEqual([...groups].sort((a, b) => ['you', 'running', 'done'].indexOf(a!) - ['you', 'running', 'done'].indexOf(b!)));
    expect(order.find((x) => x[0] === 'work-31')).toEqual(['work-31', 'running']);
    // a row of Needs you: the state chip, the title, where from and what it is at, the age
    const r = page.locator('[data-job-row="PLAT-7"]');
    expect(await r.locator('.nkind').textContent()).toBe('dop asked');
    expect(await r.locator('.nmeta').textContent()).toContain(`dop asked: ${QUESTION}`);
    // filters
    for (const [f, want] of [['running', ['running']], ['you', ['you']], ['ours', ['running', 'done']]] as const) {
      await page.click(`[data-jobs-f=${f}]`);
      await page.waitForSelector(`[data-jobs-f=${f}][aria-pressed=true]`);
      const got = await page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.map((x) => [x.getAttribute('data-jg'), x.getAttribute('data-jkind')]));
      expect(got.length, f).toBeGreaterThan(0);
      for (const [s, k] of got) { expect(want, f).toContain(s); if (f === 'ours') expect(k).toBe('work'); }
    }
    await page.click('[data-jobs-f=all]');
    await page.waitForSelector('[data-jobs-f=all][aria-pressed=true]');
    await page.click('[data-jobs-p="7d"]');
    await page.waitForSelector('[data-job-row="OPS-99"]');
    await page.fill('[data-jobs-search]', 'certificate');
    await page.waitForFunction(() => document.querySelectorAll('[data-jobs-list] [data-job-row]').length === 1);
    expect(await page.getAttribute('[data-jobs-list] [data-job-row]', 'data-job-row')).toBe('OPS-121');
    await page.fill('[data-jobs-search]', '');
    await page.click('[data-jobs-p=today]');
    await page.waitForSelector('[data-job-row="OPS-99"]', { state: 'detached' });
    // j / k move along the list, Enter opens
    await page.click('main h1, body', { position: { x: 5, y: 5 } }).catch(() => undefined);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('j');
    const first = await page.evaluate(() => document.activeElement?.getAttribute('data-job-row'));
    await page.keyboard.press('j');
    const second = await page.evaluate(() => document.activeElement?.getAttribute('data-job-row'));
    expect(second).not.toBe(first);
    await page.keyboard.press('k');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-job-row'))).toBe(first);
    await page.keyboard.press('Enter');
    await page.waitForFunction((x) => decodeURIComponent(location.hash) === `#inbox/tasks/${x}`, first);
    await page.waitForSelector(`[data-job-detail="${first}"]`);
    // PLAT-7: the session says what it waits for; the chat column is the job's chat with the question to answer
    await page.click('[data-job-row="PLAT-7"] .nti');
    await page.waitForFunction(() => location.hash === '#inbox/tasks/PLAT-7');
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-asked]');
    expect(await page.getAttribute('[data-job-row="PLAT-7"]', 'aria-current')).toBe('true');
    // one line in the session (the questions themselves only in the answer card of the chat); a timeline, no empty screen
    expect(await page.textContent('[data-job-detail="PLAT-7"] [data-job-asked]')).toMatch(/^dop asked \d+ questions? → /);
    expect(await page.textContent('[data-job-detail="PLAT-7"]')).not.toContain(QUESTION);
    expect(await page.getAttribute('[data-job-detail="PLAT-7"] [data-stage=Triaged]', 'data-stage-state')).toBe('wait');
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-timeline] [data-tl=question]');
    expect(await page.getAttribute('[data-job-detail="PLAT-7"] [data-job-screen]', 'data-job-screen')).toBe('folded');
    await page.waitForSelector('[data-chatpanel] [data-chat-notes] [data-asked="PLAT-7"]');
    expect(await page.textContent('[data-chatpanel] [data-asked="PLAT-7"]')).toContain(QUESTION);
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(SHOTS, 'jobs-session-1440-dusk.png') });
    }
    // the answer goes back as a ticket comment would, and dop goes on (answered())
    await page.fill('[data-asked-answer="PLAT-7"]', 'green, the blue one is being drained');
    await page.click('[data-asked-send="PLAT-7"]');
    await page.waitForSelector('.toast:has-text("answer sent")');
    const c = w.audit(['ticket.comment']).filter((x) => x.task === 'PLAT-7');
    // one field per question: the first answered, core's own (the environment, the change) sent open for dop to decide
    expect(c.at(-1)!.data).toMatchObject({ via: 'dashboard', text: expect.stringMatching(/^1\. green, the blue one is being drained\n2\. \(open: dop decides\./) });
    // General chat brings the list of conversations back
    await page.click('[data-general-chat]');
    await page.waitForSelector('[data-chatpanel] [data-chat-notes]:empty, [data-chatpanel]:not(:has([data-asked]))', { state: 'attached' });
    expect(errors).toEqual([]);
    await page.close();
  }, 150_000);

  it('chat: /access gives a card (level, how, status, Test connection) whose Propose makes a proposal approved right there; words never grant', async () => {
    const page = await fresh();
    // in a job's chat (PLAT-7, a real task here)
    await page.goto(`${w.url}/#inbox/tasks/PLAT-7`);
    await page.waitForSelector('[data-job-detail="PLAT-7"]');
    await page.waitForFunction(() => document.querySelector('[data-chattitle]')?.textContent?.startsWith('PLAT-7'));
    await say(page, '/access github.com/acme/api');
    const card = '[data-chatpanel] [data-access-card="repo:acme/api"]';
    await page.waitForSelector(`${card} [data-access-status]`);
    expect(await page.getAttribute(`${card} [data-access-status]`, 'data-access-status')).toBe('untested');
    expect(await page.$$eval(`${card} [data-access-option]`, (xs) => xs.map((x) => x.getAttribute('data-access-option')))).toEqual(['app', 'app', 'deploy-key', 'token']);
    expect(await page.textContent(`${card} [data-access-option=token]`)).toContain('never into the chat');
    // the level changes the card (and the proposal)
    await page.click(`${card} [data-access-level=pr]`);
    await page.waitForSelector(`${card} [data-access-level=pr][aria-pressed=true]`);
    expect(await page.textContent(`${card} [data-access-level-text]`)).toContain('PR only');
    // Test connection: read-only, the answer in the card
    await page.click(`${card} [data-access-test]`);
    await page.waitForSelector(`${card} [data-access-test-out][data-ok=true]`);
    expect(await page.textContent(`${card} [data-access-changes]`)).toContain('new Credential github-acme (github-token) on connection github');
    if (SHOTS) {
      await page.locator(card).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(SHOTS, 'chat-access-card-1440-dusk.png') });
    }
    // words alone: nothing was proposed yet
    expect((await w.call('GET', '/api/config/proposals')).json).toEqual([]);
    await page.click(`${card} [data-access-propose]`);
    const prop = '[data-chatpanel] [data-access-proposal] [data-proposal]';
    await page.waitForSelector(prop, { timeout: 15_000 });
    const ps = (await w.call('GET', '/api/config/proposals')).json as { id: number; kind: string; name: string }[];
    expect(ps.map((p) => `${p.kind}/${p.name}`)).toEqual(['Credential/github-acme']);
    // two-person off here: the same person approves it in the chat
    await page.click(`${prop} [data-proposal-approve]`);
    await page.waitForFunction(() => !document.querySelector('[data-chatpanel] [data-access-proposal] [data-proposal-approve]'), undefined, { timeout: 15_000 });
    expect((await w.call('GET', '/api/config/proposals')).json).toEqual([]);
    const r = (await w.call('GET', '/api/access?kind=repo&provider=github&host=github.com&target=acme%2Fapi&level=pr')).json as { granted?: boolean };
    expect(r.granted).toBe(true);
    // in words too, and a question about access stays a question for the agent
    await say(page, 'please give dop read access to github.com/acme/web');
    await page.waitForSelector('[data-chatpanel] [data-access-card="repo:acme/web"]');
    expect(errors).toEqual([]);
    await page.close();
  }, 150_000);

  it('a token pasted into a chat is not stored: redacted from the transcript, rotate it', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-needs-top]');
    await say(page, `here is the token for the repo: ${TOKEN}`);
    await page.waitForSelector('[data-chatpanel] [data-secret-refused="github-token"]');
    expect(await page.textContent('[data-chatpanel] [data-secret-refused]')).toContain('rotate');
    expect(await page.textContent('[data-chatpanel]')).toContain('[REDACTED:github-token]');
    expect(await page.content()).not.toContain(TOKEN);
    const chats = (await w.call('GET', '/api/chat')).json as { chats: { id: string }[] };
    for (const c of chats.chats) expect(JSON.stringify((await w.call('GET', `/api/chat/${c.id}`)).json)).not.toContain(TOKEN);
    expect(JSON.stringify(w.audit(['chat.secret-refused', 'chat.answered', 'chat.asked']))).not.toContain(TOKEN);
    expect(w.audit(['chat.secret-refused']).length).toBeGreaterThan(0);
    await page.close();
  }, 90_000);

  it('a job that had no access shows the access card in its chat instead of failing', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/tasks/PLAT-8`);
    await page.waitForSelector('[data-job-detail="PLAT-8"] [data-job-access]');
    expect(await page.textContent('[data-job-access]')).toContain('ssh-bastion');
    const card = '[data-chatpanel] [data-chat-notes] [data-access-card="server:bastion.acme.internal"]';
    await page.waitForSelector(`${card} [data-access-because=ssh-bastion]`);
    expect(await page.textContent(`${card} [data-access-because]`)).toContain('no connection');
    await page.close();
  }, 60_000);

  it('every list opens the job: Needs you rows, Done in Jobs, the summary line, Sources; Needs you keeps the decided ones folded', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-needs-top] [data-job-link="OPS-120"]');
    await page.click('[data-needs-top] [data-job-link="OPS-120"]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks/OPS-120');
    await page.waitForSelector('[data-job-detail="OPS-120"] [data-job-needs] [data-approve="OPS-120/restart"]');
    // the decided ones: a fold at the bottom of Needs you with the filters and search of the old Decisions tab
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-decided-fold]');
    expect(await page.$('[data-itab=decisions]')).toBeNull();
    if (!(await page.getAttribute('[data-decided-fold]', 'open') !== null)) await page.click('[data-decided-fold] > summary');
    await page.waitForSelector('[data-decided-body] [data-dec-filter], [data-decided-body] input[type=search], [data-decided-body] .chip', { timeout: 10_000 });
    if (SHOTS) for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height }); await page.waitForTimeout(250); await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(SHOTS, `needs-you-${width}-dusk.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // the old History lands on Done in Jobs: ended jobs and our ended work, each opens its job
    await page.goto(`${w.url}/#inbox/history`);
    await page.waitForSelector('[data-job-row="OPS-121"]');
    expect(await page.getAttribute('[data-job-row="work-32"] .nti', 'href')).toBe('#inbox/tasks/work-32');
    await page.click('[data-job-row="OPS-121"] .nti');
    await page.waitForFunction(() => location.hash === '#inbox/tasks/OPS-121');
    // the summary line: one slim line, the tiles fold under Numbers; the jobs tile opens Jobs
    await page.waitForSelector('[data-istrip=folded] [data-ist=jobs]');
    expect(await page.isVisible('.ctl [data-kpi=jobs]')).toBe(false);
    // one click: a draw already on its way when it lands is drawn open too
    await page.click('[data-istrip-toggle]');
    await page.waitForSelector('[data-istrip=open] .ctl .kpi');
    await page.click('[data-istrip-toggle]');
    // Sources has no jobs at all (owner 2026-12-22): they live in Inbox → Jobs
    await page.goto(`${w.url}/#sources`);
    await page.waitForSelector('#systems');
    expect(await page.$('main [data-jobs-list], main [data-jobs-link]')).toBeNull();
    // the task page goes back to its job
    await page.goto(`${w.url}/#task/PLAT-7`);
    await page.waitForSelector('[data-task-back]');
    expect(await page.getAttribute('[data-task-back]', 'href')).toBe('#inbox/tasks/PLAT-7');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('on a phone: the list, then the session full-screen with Back', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-job-row="PLAT-7"]');
    expect(await page.isVisible('[data-jobs-list]')).toBe(true);
    expect(await page.isVisible('[data-job-detail]')).toBe(false);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'jobs-list-390-dusk.png') });
    await page.click('[data-job-row="PLAT-7"] .nti');
    await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-back]');
    expect(await page.isVisible('[data-jobs-list]')).toBe(false);
    expect(await page.isVisible('[data-job-back]')).toBe(true);
    const box = await page.locator('[data-job-detail="PLAT-7"]').boundingBox();
    expect(box!.width).toBeGreaterThan(330);
    if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: join(SHOTS, 'jobs-session-390-dusk.png') }); }
    // the chat of the job opens as a sheet
    const sheet = page.locator('[data-chat-sheet]');
    if (await sheet.isVisible().catch(() => false)) {
      await sheet.click();
      await page.waitForSelector('[data-chatpanel].open [data-asked="PLAT-7"], [data-chatpanel].open [data-chat-notes]', { state: 'attached' });
      if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS, 'jobs-chat-390-dusk.png') }); }
      await page.click('[data-chatpanel] [aria-label="Close the chat"]');
      await page.waitForSelector('[data-chatpanel].open', { state: 'detached' });
    }
    await page.click('[data-job-back]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-jobs-list] [data-job-row]');
    expect(await page.isVisible('[data-job-detail]')).toBe(false);
    // an access card in the chat on a phone
    if (SHOTS) {
      await page.goto(`${w.url}/#inbox/tasks/PLAT-8`);
      await page.waitForSelector('[data-job-detail="PLAT-8"]');
      if (await sheet.isVisible().catch(() => false)) await sheet.click();
      await page.waitForSelector('[data-chatpanel] [data-access-card] [data-access-status]');
      await page.locator('[data-chatpanel] [data-access-card]').first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(SHOTS, 'chat-access-card-390-dusk.png') });
    }
    expect(await hash(page)).toMatch(/^#inbox\/tasks/);
    await page.close();
  }, 120_000);

  it('contrast: Jobs with a session, its chat with cards, Needs you, Done over 14 days — WCAG AA, body 7:1, day and dusk, desktop and phone', async () => {
    const found: string[] = [];
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const page = await fresh(width, height);
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.dataset.theme = t; }, theme);
        for (const [hsh, ready] of [['#inbox/tasks/PLAT-7', '[data-job-detail="PLAT-7"] [data-job-timeline], [data-job-detail="PLAT-7"] [data-job-asked]'], ['#inbox/tasks/PLAT-8', '[data-chat-notes] [data-access-card] [data-access-status]'], ['#inbox/tasks', '[data-jobs-list] [data-job-row]'],
          ['#inbox/needs', '[data-needs-top]'], ['#inbox/tasks?wide&f=done&p=14d', '[data-job-row="OPS-99"], [data-jgroup=done]']] as const) {
          await page.goto(`${w.url}/#settings/infrastructure/servers`);
          await page.goto(`${w.url}/${hsh}`);
          await page.waitForSelector(ready, { state: 'attached', timeout: 15_000 });
          await page.waitForTimeout(200);
          found.push(...(await contrastIssues(page)).map((x) => `${width} ${theme} ${hsh}: ${x}`));
        }
      }
      await page.close();
    }
    expect([...new Set(found)]).toEqual([]);
  }, 300_000);
});
