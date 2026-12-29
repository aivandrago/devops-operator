/**
 * Knowledge review as one list, in a real browser (owner 2026-12-29, "D · E · F"):
 * D: Knowledge → To review: the number on the tab and the menu is the list's; the items grouped by where they came
 *    from (one group per task first), each one line with dop's answer preselected; Accept N of a group, Accept all
 *    recommended, Undo; the week's chart (role=img, in words); the auto mode and its threshold with the estimate;
 *    what dop accepted by itself with Undo; the keys.
 * E: Inbox → Needs you: a task's knowledge on that task's card (its approval first), a task with only knowledge one
 *    row, the rest one dashed row; Needs you's number counts each once.
 * F: the task page's Knowledge tab (its waiting count on the tab): what it taught dop with inline answers, Accept N
 *    recommended, where it lands; answering there removes it everywhere.
 * Sample data only. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-desk-'));
  // the sample Policy without its default dry-run (the auto mode accepts nothing in dry-run)
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const pol = join(agents, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: assisted\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { Authorization: `Bearer ${anna}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() as any };
  };
  return { url, anna, call, data: join(dir, 'data'), stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); } };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

const T25 = 'globex/billing#25';
const T26 = 'globex/billing#26';
/** Two finished tasks with what they taught dop (sure and unsure), an agent's proposal, a duplicate pair, a blank to fill. */
function seed(data: string) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const now = Date.now();
  st.upsertTask({ key: T25, workspace: 'acme', title: 'Move CI to the new runner', state: 'Done' });
  st.upsertTask({ key: T26, workspace: 'acme', title: 'Rotate the CI pull token', state: 'Done' });
  const o25 = { kind: 'task' as const, ref: T25, title: 'Move CI to the new runner', at: now - 3_600_000 };
  const o26 = { kind: 'task' as const, ref: T26, title: 'Rotate the CI pull token', at: now - 7_200_000 };
  const L = (o: typeof o25, text: string, confidence: number) => know.addFact({ node: 'service:billing', text, status: 'proposed', source: { kind: 'learned', by: 'learn', task: o.ref, confidence, evidence: [`task ${o.ref} · run (audit 12)`], origin: o, learnedKind: 'fact' } } as never).id;
  const sure = ['The CI cache lives in /var/cache/ci on the runner.', 'CI jobs time out after 30 minutes.', 'CI images come from the local registry mirror.', 'The runner ci-new has 8 cores and 16 GB.'].map((t) => L(o25, t, 0.92));
  const unsure = L(o25, 'billing may use redis for sessions', 0.5);
  const token = L(o26, 'The CI pull token is rotated every 90 days.', 0.9);
  know.addFact({ node: 'service:billing', text: 'Logs of billing go to Loki.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  know.addFact({ node: 'service:billing', text: 'logs of billing go to loki', status: 'proposed', source: { kind: 'agent', by: 'core', confidence: 0.9 } as never });
  const cert = know.addFact({ node: 'service:billing', text: 'Certificates for shop.example.com are renewed on host web-1 by certbot.', status: 'proposed', source: { kind: 'agent', by: 'core' } }).id;
  know.addFact({ node: 'org:globex', text: 'Incidents are announced in [to fill: the channel].', status: 'proposed', source: { kind: 'import', by: 'template' } });
  st.close();
  return { sure, unsure, token, cert };
}
const statusOf = (data: string, id: number) => { const st = openProfileState(data, 'acme'); try { return st.knowledge('acme').getFact(id)!.status; } finally { st.close(); } };

/** Adds to the real answer: an approval of task #25 (so its knowledge goes on that card) and one of another task. */
async function stubNeeds(page: Page) {
  await page.route('**/api/inbox', safeRoute(async (route) => {
    try {
      const res = await route.fetch();
      const j = await res.json();
      const now = Date.now();
      j.approvals = [
        { task: 'OPS-12', title: 'Roll back billing v4.13.0', step: 'rollback', tier: 'W1', env: 'prod-eu', requester: 'bob', since: now - 600_000 },
        { task: T25, title: 'Move CI to the new runner', step: 'cleanup', tier: 'W1', env: 'staging', requester: 'bob', since: now - 1_200_000 },
      ];
      j.questions = [{ id: 901, kind: 'preflight', task: 'OPS-13', title: 'Which database does the report read?', at: now - 9 * 3_600_000, questions: [{ id: 'q1', text: 'Which database?', where: 'Billing API', label: 'database' }], resolved: [], mode: 'read-only' }];
      await route.fulfill({ response: res, json: j });
    } catch (e) { if (!/disposed|closed/i.test(String(e))) throw e; }
  }));
}

const signIn = async (page: Page, w: Awaited<ReturnType<typeof world>>) => {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
};
const total = (page: Page) => page.getAttribute('[data-desk-total]', 'data-desk-total').then(Number);

describe.runIf(!!PW)('knowledge review as one list', () => {
  it('D: the number is the list; groups by task; preselected answers; Accept N, Accept all, Undo; the week; the auto mode and its threshold; accepted by dop with Undo; keys; a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const made = (await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', repo1: 'globex/billing' } })).body;
      for (const f of made.facts.filter((x: { status: string }) => x.status === 'proposed')) await w.call('POST', `/api/knowledge/facts/${f.id}`, { action: 'reject' });
      const id = seed(w.data);
      const v = (await w.call('GET', '/api/knowledge/desk')).body;
      // the list, once: the number is its length, the groups add up to it, a task first
      expect(v.total).toBe(v.items.length);
      expect(v.groups.reduce((a: number, g: { n: number }) => a + g.n, 0)).toBe(v.total);
      expect(v.groups.map((g: { key: string }) => g.key).slice(0, 2).sort()).toEqual([`task:${T25}`, `task:${T26}`]);
      expect(v.groups.map((g: { kind: string }) => g.kind)).toEqual(expect.arrayContaining(['proposed', 'cleanup']));
      // an API token never answers, never switches the auto mode on
      expect((await w.call('POST', '/api/knowledge/quick/answer', { id: `F${id.cert}`, answer: 'accept' })).status).toBe(403);
      expect((await w.call('POST', '/api/knowledge/quick/accept-all', { items: [] })).status).toBe(403);
      // the week: per day, as many days as asked; a bad day count is refused
      const st = (await w.call('GET', '/api/knowledge/review/stats?days=7&tz=0')).body;
      expect(st.days).toHaveLength(7);
      expect(st.totals.waiting).toBe(v.total);
      expect((await w.call('GET', '/api/knowledge/review/stats?days=99')).status).toBe(400);

      const page = await b.newPage({ viewport: { width: 1440, height: 1000 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w);
      await page.goto(`${w.url}/#knowledge/review`);
      await page.waitForSelector('[data-desk-total]');
      expect(await page.getAttribute('html', 'data-theme')).toBe('haze');
      // the one number: the header, the tab, the menu, the rows
      expect(await total(page)).toBe(v.total);
      expect(await page.textContent('[data-knowledge-tab=review] .pill')).toBe(String(v.total));
      expect(await page.$$eval('[data-desk-item]', (xs) => xs.length)).toBe(v.total);
      expect(await page.$$eval('[data-desk-group]', (xs) => xs.map((x) => x.getAttribute('data-desk-group')))).toEqual(v.groups.map((g: { key: string }) => g.key));
      // one line an item, dop's answer preselected; the unsure one (50 %) and the blank have none
      const sure = `[data-desk-item="F${id.sure[0]}"]`;
      expect(await page.getAttribute(`${sure} [data-desk-answer][aria-pressed=true]`, 'data-desk-answer')).toBe('accept');
      expect(await page.$(`[data-desk-item="F${id.unsure}"] [data-desk-you]`)).not.toBeNull();
      expect(await page.$(`[data-desk-item="F${id.unsure}"] [aria-pressed=true]`)).toBeNull();
      expect(await page.$('[data-desk-fill]')).not.toBeNull();
      // the group of task #25: Accept 4 (its sure ones), Open task to its Knowledge tab
      expect(await page.textContent(`[data-desk-group-accept="task:${T25}"]`)).toBe('Accept 4');
      expect(await page.getAttribute(`[data-desk-open-task="${T25}"]`, 'href')).toBe(`#task/${encodeURIComponent(T25)}?tab=knowledge`);
      // the week's chart: an image with its words; the legend
      const label = await page.getAttribute('[data-desk-chart]', 'aria-label');
      expect(label).toMatch(new RegExp(`^This week: \\d+ decided by dop automatically, \\d+ by a person, ${v.total} still waiting`));
      expect(await page.getAttribute('[data-desk-chart]', 'role')).toBe('img');
      expect(await page.$$eval('[data-desk-chart] [data-day]', (xs) => xs.length)).toBe(7);
      // the auto mode (off) and its threshold (0.80) with the estimate
      expect(await page.getAttribute('[data-desk-auto]', 'aria-checked')).toBe('false');
      expect(await page.getAttribute('[data-desk-min]', 'data-desk-min')).toBe('0.8');
      expect(await page.textContent('[data-desk-estimate]')).toMatch(/^≈ \d+ a week to you$/);
      expect(st.estimate.options.map((o: { min: number }) => o.min)).toEqual(expect.arrayContaining([0.6, 0.8, 0.95]));
      expect(await fits(page)).toBe(true);
      await shot(page, 'knowledge-review-1440-haze');

      // one click answers (the cert: Yes), gone from the list, the number one less; Undo brings it back
      const n0 = await total(page);
      await page.click(`[data-desk-item="F${id.cert}"] [data-desk-answer=accept]`);
      await expect.poll(() => statusOf(w.data, id.cert), { timeout: 5000 }).toBe('confirmed');
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      await expect.poll(() => total(page), { timeout: 5000 }).toBe(n0 - 1);
      await page.click('#toast.on button:has-text("Undo")');
      await expect.poll(() => statusOf(w.data, id.cert), { timeout: 5000 }).toBe('proposed');
      await expect.poll(() => total(page), { timeout: 5000 }).toBe(n0);

      // Accept 4 of task #25: its sure ones in one batch; the unsure one still waits; Undo takes the batch back
      await page.click(`[data-desk-group-accept="task:${T25}"]`);
      await expect.poll(() => id.sure.map((x) => statusOf(w.data, x)).join(), { timeout: 5000 }).toBe('confirmed,confirmed,confirmed,confirmed');
      expect(statusOf(w.data, id.unsure)).toBe('proposed');
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      await expect.poll(() => total(page), { timeout: 5000 }).toBe(n0 - 4);
      expect(await page.textContent(`[data-desk-group="task:${T25}"] .kd-gt span`)).toMatch(/^1 · you decide each/);
      await page.click('#toast.on button:has-text("Undo")');
      await expect.poll(() => id.sure.map((x) => statusOf(w.data, x)).join(), { timeout: 5000 }).toBe('proposed,proposed,proposed,proposed');

      // the keys: j moves to the next item, k back, a takes the preselected answer
      await expect.poll(() => total(page), { timeout: 5000 }).toBe(n0);
      await page.focus(sure);
      await page.keyboard.press('j');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-desk-item'))).not.toBe(`F${id.sure[0]}`);
      await page.keyboard.press('k');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-desk-item'))).toBe(`F${id.sure[0]}`);
      await page.keyboard.press('a');
      await expect.poll(() => statusOf(w.data, id.sure[0]!), { timeout: 5000 }).toBe('confirmed');
      // u undoes it
      await page.waitForSelector(`[data-desk-total="${n0 - 1}"]`);
      await page.keyboard.press('u');
      await expect.poll(() => statusOf(w.data, id.sure[0]!), { timeout: 5000 }).toBe('proposed');

      // the threshold: a choice shows its own estimate; the Policy keeps it (as a change, an approval may be due)
      await page.waitForSelector(`[data-desk-total="${n0}"]`);
      await page.click('[data-desk-min] .dd-btn');
      const list = await page.getAttribute('[data-desk-min] .dd-btn', 'aria-controls');
      const opt = await page.textContent(`#${list} [role=option][data-value="0.9"]`);
      await page.click(`#${list} [role=option][data-value="0.9"]`);
      await page.waitForFunction(() => /Auto-accept from 0\.90/.test(document.querySelector('#toast.on')?.textContent ?? ''), undefined, { timeout: 10_000 });
      expect(opt).toMatch(/^0\.90\s*≈ \d+ a week to you$/);

      // Accept all recommended (N): every preselected answer; the rest wait; Undo
      const recN = Number(await page.getAttribute('[data-desk-accept-all]', 'data-desk-accept-all'));
      expect(recN).toBe(v.recommended);
      await page.click('[data-desk-accept-all]');
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      await expect.poll(() => total(page), { timeout: 5000 }).toBe(n0 - recN);
      expect(statusOf(w.data, id.token)).toBe('confirmed');
      expect(await page.$('[data-desk-accept-all]')).toBeNull();
      await shot(page, 'knowledge-review-after-accept-1440-haze');
      await page.click('#toast.on button:has-text("Undo")');
      await expect.poll(() => total(page), { timeout: 5000 }).toBe(n0);

      // the auto mode on: what dop is surest of goes in at once; listed under Accepted by dop this week, each with Undo
      await page.click('[data-desk-auto]');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.policy.recommended, { timeout: 5000 }).toBe(true);
      await expect.poll(() => id.sure.map((x) => statusOf(w.data, x)).join(), { timeout: 10_000 }).toBe('confirmed,confirmed,confirmed,confirmed');
      await page.goto(`${w.url}/#knowledge/review`);
      await page.waitForSelector('[data-desk-accepted]');
      expect(Number(await page.getAttribute('[data-desk-accepted]', 'data-desk-accepted'))).toBeGreaterThanOrEqual(4);
      expect(await page.textContent('[data-desk-accepted] summary')).toMatch(/^Accepted by dop this week \(\d+\) · nothing to do · undo any$/);
      await page.click('[data-desk-accepted] summary');
      const one = await page.getAttribute('[data-desk-accepted] [data-desk-undo]', 'data-desk-undo');
      await page.click('[data-desk-accepted] [data-desk-undo]');
      await page.waitForFunction(() => /^Undone/.test(document.querySelector('#toast.on')?.textContent ?? ''), undefined, { timeout: 10_000 });
      // the auto mode off again (else it would take the undone one back in)
      await page.click('[data-desk-auto]');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.policy.recommended, { timeout: 5000 }).toBe(false);
      expect(one).toBeTruthy();
      await page.waitForSelector('[data-desk-auto=off]');
      await shot(page, 'knowledge-review-accepted-1440-haze');

      // a phone (Haze, then Dusk): nothing wider than the screen
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await signIn(phone, w);
      await phone.goto(`${w.url}/#knowledge/review`);
      await phone.waitForSelector('[data-desk-total]');
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'knowledge-review-390-haze');
      await phone.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'knowledge-review-390-dusk');
      await phone.close();
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 150_000);

  it('E and F: a task\'s knowledge on its card in Needs you, a task with only knowledge one row, the rest one dashed row, no double count; the task\'s Knowledge tab; answered once, gone everywhere', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const made = (await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', repo1: 'globex/billing' } })).body;
      for (const f of made.facts.filter((x: { status: string }) => x.status === 'proposed')) await w.call('POST', `/api/knowledge/facts/${f.id}`, { action: 'reject' });
      const id = seed(w.data);
      const ib = (await w.call('GET', '/api/inbox')).body;
      // core: per task, and the rest (its counts add up to the list's)
      expect(ib.knowledgeDesk.tasks.map((t: { task: string }) => t.task).sort()).toEqual([T25, T26]);
      const v = (await w.call('GET', '/api/knowledge/desk')).body;
      expect(ib.knowledgeDesk.tasks.reduce((a: number, t: { n: number }) => a + t.n, 0) + ib.knowledgeDesk.other.n).toBe(v.total);

      const page = await b.newPage({ viewport: { width: 1440, height: 1000 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await stubNeeds(page);
      await signIn(page, w);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector(`[data-desk-task="${T25}"]`);
      // the order: Approve (production, then task #25's card with its approval), Answer, then the knowledge: #26's row, the dashed row
      const top = await page.$$eval('[data-needs-top] > *', (xs) => xs.map((x) => x.getAttribute('data-desk-task') ? `card:${x.getAttribute('data-desk-task')}` : x.getAttribute('data-desk-task-row') ? `row:${x.getAttribute('data-desk-task-row')}` : x.hasAttribute('data-desk-loose') ? 'loose' : `${x.getAttribute('data-sec')}:${x.getAttribute('data-key')}`));
      expect(top).toEqual(['approvals:step:OPS-12/rollback', `card:${T25}`, 'questions:q:901', `row:${T26}`, 'loose']);
      // the card: the task's header, its approval, then "Knowledge from this task · 5 · 4 recommended" with Accept 4 recommended
      expect(await page.$$eval(`[data-desk-task="${T25}"] > .nrow`, (xs) => xs.map((x) => x.getAttribute('data-key')))).toEqual([`step:${T25}/cleanup`]);
      expect(await page.textContent(`[data-desk-task-kn="${T25}"] .kd-knh span`)).toBe('Knowledge from this task · 5 · 4 recommended');
      expect(await page.textContent(`[data-desk-task-kn="${T25}"] [data-desk-task-accept]`)).toBe('Accept 4 recommended');
      expect(await page.$$eval(`[data-desk-task-kn="${T25}"] [data-desk-item]`, (xs) => xs.length)).toBe(4);
      expect(await page.textContent(`[data-desk-task-more="${T25}"]`)).toBe('+ 1 more');
      // the dashed row: what has no task, to Knowledge → To review
      expect(await page.getAttribute('[data-inbox-knowledge]', 'href')).toBe('#knowledge/review');
      // the number: each once (the card's knowledge adds nothing, #26's row one, the dashed row one)
      const n = Number(await page.getAttribute('[data-needs-top]', 'data-n'));
      expect(n).toBe(1 + 1 + 1 + 1 + 1);
      await shot(page, 'inbox-needs-1440-haze');

      // answer one on the card: gone from the card, from To review and from the task's tab
      const it0 = `F${id.sure[0]}`;
      await page.click(`[data-desk-task-kn="${T25}"] [data-desk-item="${it0}"] [data-desk-answer=accept]`);
      await expect.poll(() => statusOf(w.data, id.sure[0]!), { timeout: 5000 }).toBe('confirmed');
      await page.waitForFunction((x) => !document.querySelector(`[data-desk-item="${x}"]`), it0);
      expect((await w.call('GET', '/api/knowledge/desk')).body.items.some((x: { id: string }) => x.id === it0)).toBe(false);
      expect((await w.call('GET', `/api/knowledge/desk?task=${encodeURIComponent(T25)}`)).body.items.some((x: { id: string }) => x.id === it0)).toBe(false);

      // F: the task's Knowledge tab, its count on the tab; the list with its answers; Accept 3 recommended; where it lands
      await page.goto(`${w.url}/#task/${encodeURIComponent(T25)}?tab=knowledge`);
      await page.waitForSelector(`[data-task-knowledge="${T25}"]`);
      expect(await page.getAttribute('[data-task-tab=knowledge]', 'aria-selected')).toBe('true');
      expect(await page.textContent('[data-task-tab=knowledge] [data-task-kn]')).toBe('4');
      expect(await page.$$eval('[data-task-taught] [data-desk-item]', (xs) => xs.length)).toBe(4);
      expect(await page.textContent(`[data-task-taught] [data-desk-task-accept="${T25}"]`)).toBe('Accept 3 recommended');
      expect(await page.textContent('[data-task-lands]')).toMatch(/Where it lands in the tree.*billing/i);
      expect(await page.$('[data-task-used]')).not.toBeNull();
      // the learn step's list as before, now on this tab (not on Steps)
      expect(await page.$('[data-sec=learned]')).not.toBeNull();
      expect(await fits(page)).toBe(true);
      await shot(page, 'task-knowledge-1440-haze');
      await page.click(`[data-task-taught] [data-desk-task-accept="${T25}"]`);
      await expect.poll(() => id.sure.map((x) => statusOf(w.data, x)).join(), { timeout: 5000 }).toBe('confirmed,confirmed,confirmed,confirmed');
      await page.waitForSelector('[data-task-taught="1"]');
      expect(await page.textContent('[data-task-tab=knowledge] [data-task-kn]')).toBe('1');
      // Steps: the task as it ran, no knowledge list there
      await page.click('[data-task-tab=steps]');
      await page.waitForSelector('[data-task-tab=steps][aria-selected=true]');
      expect(await page.$('[data-task-knowledge]')).toBeNull();
      expect(await page.$('[data-sec=learned]')).toBeNull();

      // the Inbox again: task #25 keeps its card (its approval) with one item, the number unchanged
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector(`[data-desk-task-kn="${T25}"][data-n="1"]`);
      expect(Number(await page.getAttribute('[data-needs-top]', 'data-n'))).toBe(n);

      // a phone: the cards, the rows and the task's tab fit
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await stubNeeds(phone);
      await signIn(phone, w);
      await phone.goto(`${w.url}/#inbox/needs`);
      await phone.waitForSelector(`[data-desk-task="${T25}"]`);
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'inbox-needs-390-haze');
      await phone.goto(`${w.url}/#task/${encodeURIComponent(T25)}?tab=knowledge`);
      await phone.waitForSelector(`[data-task-knowledge="${T25}"]`);
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'task-knowledge-390-haze');
      await phone.close();
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 150_000);
});
