/**
 * Accept all recommended, the auto-apply policy and the second opinion in a real browser (SPEC §5.6.9, §5.6.10): the
 * preview grouped, one confirm applies all, Undo of the batch and of one item, Settings → Knowledge saves the policy as
 * the person, the second opinion's strip and a card (Keep), the Inbox line with Undo; API tokens are refused. Sample data.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { ddPick } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-accept-'));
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
    return { status: r.status, body: await r.json() as any };
  };
  // a person signed in (a cookie): only a person archives, rejects or edits facts; an API token gets 403
  const cookie = (await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: anna }) })).headers.get('set-cookie')!.split(';')[0]!;
  const person = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { Cookie: cookie, 'X-DOP': '1', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return await r.json() as any;
  };
  return { url, anna, call, person, data: join(dir, 'data'), stop: async () => { ac.abort(); await done; } };
}

/** Details keeps its tools (Accept all recommended's preview, the batches) in the list's drawer: opened once, kept open. */
const openAll = async (p: Page) => { await p.waitForSelector('[data-rv-all]'); if (await p.isHidden('[data-rv-drawer]')) await p.click('[data-rv-all]'); };
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

/** Sample review items: a conflict, a duplicate, sure learned facts of one task, an unsure one, a proposal. */
function seed(data: string) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const now = Date.now();
  st.upsertTask({ key: 'globex/billing#25', workspace: 'acme', title: 'Move CI to the new runner', state: 'Done' });
  const t25 = { kind: 'task' as const, ref: 'globex/billing#25', title: 'Move CI to the new runner', at: now - 3_600_000 };
  const L = (text: string, confidence: number) => know.addFact({ node: 'service:billing', text, status: 'proposed', source: { kind: 'learned', by: 'learn', task: t25.ref, confidence, evidence: ['task globex/billing#25 · run (audit 12)'], origin: t25, learnedKind: 'howto' } });
  const ciA = know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-old.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const ciB = know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-new since the move.', status: 'proposed', replaces: ciA.id, source: { kind: 'learned', by: 'learn', confidence: 0.85, origin: t25, task: t25.ref, learnedKind: 'fact' } } as never);
  const a = know.addFact({ node: 'service:billing', text: 'Logs of billing go to Loki.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  const b = know.addFact({ node: 'service:billing', text: 'logs of billing go to loki', status: 'proposed', source: { kind: 'agent', by: 'core', confidence: 0.9 } as never });
  const batch = ['The CI cache lives in /var/cache/ci on the runner.', 'CI jobs time out after 30 minutes.', 'CI images come from the local registry mirror.'].map((t) => L(t, 0.92).id);
  const unsure = L('billing may use redis for sessions', 0.35);
  st.close();
  return { ciA: ciA.id, ciB: ciB.id, a: a.id, b: b.id, batch, unsure: unsure.id };
}

/** As the second opinion would leave it: a disagreement with a suggested answer on one decision of a batch. */
function opine(data: string, batch: string, n: number) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const d = know.getDraft<any>(`X:${batch}`)!.draft;
  const x = d.decisions.find((y: { n: number }) => y.n === n);
  x.opinion = { verdict: 'disagree', reason: 'Task globex/billing#25 says the cache moved to /srv/cache.', score: 0.9, suggest: x.alternatives[0].id, evidence: [{ label: 'task globex/billing#25 · run', link: '#task/globex%2Fbilling%2325' }], model: 'claude-haiku-5-5', costUsd: 0.0004, at: Date.now(), state: 'open' };
  const y = d.decisions.find((z: { n: number }) => z.n !== n);
  if (y) y.opinion = { verdict: 'agree', reason: 'The evidence supports it.', score: 0.9, evidence: [], model: 'claude-haiku-5-5', costUsd: 0.0004, at: Date.now(), state: 'kept' };
  know.setDraft(`X:${batch}`, d);
  // and a copy as the standing policy would have applied it (the Inbox line)
  know.setDraft('X:auto-zz1-abcdef', { ...d, id: 'auto-zz1-abcdef', mode: 'auto', decisions: d.decisions.map((z: { opinion?: unknown }) => ({ ...z, opinion: undefined })) });
  st.close();
}

/** Changes a decision's opinion in place (what a Check again would leave). */
function setOpinion(data: string, batch: string, n: number, patch: Record<string, unknown>) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const d = know.getDraft<any>(`X:${batch}`)!.draft;
  const x = d.decisions.find((y: { n: number }) => y.n === n);
  x.opinion = { ...x.opinion, ...patch };
  know.setDraft(`X:${batch}`, d);
  st.close();
}

/** Points a decision at another item (one still on the review desk), as if it had been about that one. */
function pointAt(data: string, batch: string, n: number, ref: string) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const d = know.getDraft<any>(`X:${batch}`)!.draft;
  d.decisions.find((y: { n: number }) => y.n === n).refs = [ref];
  know.setDraft(`X:${batch}`, d);
  st.close();
}

const signIn = async (page: Page, w: Awaited<ReturnType<typeof world>>) => {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
};

describe.runIf(!!PW)('accept all recommended in the browser', () => {
  it('preview grouped; one confirm applies all; Undo all and one; the policy in Settings; the second opinion card; the Inbox line; tokens refused', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const made = (await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', repo1: 'globex/billing', service2: 'shop', repo2: 'acme/shop', facts: true } })).body;
      for (const f of made.facts.filter((x: { status: string }) => x.status === 'proposed')) await w.person('POST', `/api/knowledge/facts/${f.id}`, { action: 'reject' });
      const id = seed(w.data);
      const rv = (await w.call('GET', '/api/knowledge/quick/recommended')).body;
      expect(rv.counts).toEqual({ accept: 3, merge: 1, conflict: 1, reject: 1, archive: 0, correction: 0 });
      // an API token alone never accepts, undoes or sets the policy (the dashboard person does)
      for (const [p, body] of [['/api/knowledge/quick/accept-all', { items: rv.entries.map((e: { id: string; stamp: string }) => ({ id: e.id, stamp: e.stamp })) }], ['/api/knowledge/quick/policy', { on: true }], ['/api/knowledge/quick/undo', { batch: 'x' }]] as const) {
        expect((await w.call('POST', p, body)).status, p).toBe(403);
      }
      expect((await w.call('GET', '/api/knowledge/quick/recommended')).body.total).toBe(6);

      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page, w);
      // the preview list of Accept all recommended is on Details (the List has its own one-click Accept all, knowledge-desk)
      await page.goto(`${w.url}/#knowledge/review/details`);
      await openAll(page);
      await page.waitForSelector('[data-accept-all]');
      expect(await page.textContent('[data-accept-all]')).toBe('Accept all recommended (6)');
      expect(await page.textContent('[data-auto-pending]')).toMatch(/Auto-apply: off/);
      await shot(page, 'accept-bar-1440-light');
      // the preview: grouped, each question → its recommended answer; a person's fact is marked
      await page.click('[data-accept-all]');
      await page.waitForSelector('[data-accept-dialog]');
      expect(await page.$$eval('[data-accept-dialog] h3', (xs) => xs.map((x) => x.textContent))).toEqual(['To accept (3)', 'Merges (1)', 'Conflicts: the winner (1)', 'To drop (1)']);
      expect(await page.$$eval('[data-accept-item]', (xs) => xs.length)).toBe(6);
      expect(await page.textContent(`[data-accept-item="G:F${id.ciA},F${id.ciB}"]`)).toMatch(/→ .*a person’s fact/);
      await shot(page, 'accept-preview-1440-light');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await shot(page, 'accept-preview-1440-dark');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
      // Cancel changes nothing; Accept all applies them as this person
      await page.click('[data-accept-cancel]');
      expect((await w.call('GET', '/api/knowledge/quick/recommended')).body.total).toBe(6);
      await page.click('[data-accept-all]');
      await page.click('[data-accept-confirm]');
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toMatch(/Applied 6 recommendations/);
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.total, { timeout: 5000 }).toBe(0);
      const st = openProfileState(w.data, 'acme');
      expect(st.knowledge('acme').getFact(id.batch[0]!)).toMatchObject({ status: 'confirmed', decidedBy: 'anna' });
      expect(st.knowledge('acme').getFact(id.ciA)!.status).toBe('retired');
      st.close();
      // the batch history is one line, folded
      await page.waitForSelector('[data-batches-fold] > summary');
      expect(await page.textContent('[data-batches-fold] > summary')).toMatch(/^Last batches \(\d+\) ▸$/);
      await page.click('[data-batches-fold] > summary');
      await page.waitForSelector('[data-batch]');
      await page.click('[data-batch] summary');
      expect(await page.$$eval('[data-batch] [data-decision]', (xs) => xs.length)).toBe(6);
      await shot(page, 'accept-batch-1440-light');
      // Undo all: everything waits again
      await page.click('[data-batch-undo]');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.total, { timeout: 5000 }).toBe(6);
      // again, then one item alone
      await page.waitForSelector('[data-accept-all="6"]');
      await page.click('[data-accept-all]');
      await page.waitForSelector('[data-accept-dialog]');
      expect(await page.$$eval('[data-accept-item]', (xs) => xs.length)).toBe(6);
      await page.click('[data-accept-confirm]');
      await page.waitForSelector('#toast.on');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.total, { timeout: 5000 }).toBe(0);
      await page.goto(`${w.url}/#knowledge/review/details`);
      await openAll(page);
      await page.waitForSelector('[data-batches-fold] > summary');
      const batches = (await w.call('GET', '/api/knowledge/quick/recommended')).body.batches;
      const last = batches[0];
      const unsureKey = last.decisions.find((d: { id: string }) => d.id === `F${id.unsure}`).key;
      if (await page.isHidden(`[data-batch="${last.id}"]`)) await page.click('[data-batches-fold] > summary');
      await page.waitForSelector(`[data-batch="${last.id}"]`);
      await page.click(`[data-batch="${last.id}"] summary`);
      await page.click(`[data-decision-undo="${unsureKey}"]`);
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.total, { timeout: 5000 }).toBe(1);

      // Settings → Knowledge: the standing policy, saved as this person
      await page.goto(`${w.url}/#settings/knowledge`);
      await page.waitForSelector('[data-knowledge-policy]');
      expect(await page.$eval('[data-settings-tab=knowledge]', (e) => e.classList.contains('on'))).toBe(true);
      expect(await page.textContent('[data-pol-state]')).toBe('Off (never set)');
      expect(await page.$eval('[data-pol=correct]', (e) => (e as HTMLInputElement).disabled)).toBe(true);
      await shot(page, 'policy-1440-light');
      await page.check('[data-pol=on]');
      await page.check('[data-pol=scope-archive]');
      await ddPick(page, '[data-pol=delayMinutes]', '120');
      await page.check('[data-pol=second]');
      await page.check('[data-pol=correct]');
      await page.click('[data-pol-save]');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.policy.on, { timeout: 5000 }).toBe(true);
      const pol = (await w.call('GET', '/api/knowledge/quick/recommended')).body.policy;
      expect(pol).toMatchObject({ on: true, by: 'anna', delayMinutes: 120, second: true, correct: true, scopes: { facts: true, duplicates: true, conflicts: false, archive: true } });
      await page.waitForSelector('[data-pol-state=on]');
      await shot(page, 'policy-on-1440-light');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await shot(page, 'policy-on-1440-dark');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

      // the second opinion: the strip and a card with Keep / Apply correction / Discuss
      opine(w.data, last.id, last.decisions.find((d: { id: string }) => d.id === `F${id.batch[0]}`).key.split('/')[1] * 1);
      await page.goto(`${w.url}/#knowledge/review/details`);
      await openAll(page); // the tools are in the list's drawer
      await page.waitForSelector('[data-second-opinion]');
      // one line, folded: the question card comes first
      expect(await page.textContent('[data-so-summary]')).toBe('Second opinion: 1 disagrees — see ▸Ask the arbiter for all 1');
      expect(await page.getAttribute('[data-arb-all]', 'title')).toMatch(/^A third opinion on each disagreement that waits\. About \$0\.\d{3} \(at most \$0\.60 a run\)\. It never applies anything itself\.$/);
      expect(await page.textContent('[data-so-see]')).toBe('1 disagrees — see ▸'); // one link
      expect(await page.isHidden('[data-so-card]')).toBe(true);
      await page.click('[data-so-summary] > span');
      expect(await page.textContent('[data-so-counts]')).toBe('Checked 2 decisions · 1 agree · 0 doubts · 1 disagree');
      expect(await page.$$eval('[data-so-card]', (xs) => xs.length)).toBe(1);
      expect(await page.textContent('[data-so-correct]')).toMatch(/^Apply correction: /);
      expect(await page.textContent('[data-auto-pending]')).toMatch(/Auto-apply is on \(set by anna\)/);
      await shot(page, 'second-opinion-1440-light');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await shot(page, 'second-opinion-1440-dark');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
      // the decision's fact left the desk (accepted): the disagreement is a desk item of its own, counted in the one number
      const nOf = last.decisions.find((d: { id: string }) => d.id === `F${id.batch[0]}`).key.split('/')[1] * 1;
      const sRef = `S:${last.id}~${nOf}`;
      const dusk = await b.newPage({ viewport: { width: 1440, height: 900 } });
      dusk.on('pageerror', (e) => errors.push(e.message));
      await dusk.addInitScript(() => localStorage.setItem('dop-theme', 'dark'));
      await signIn(dusk, w);
      await dusk.goto(`${w.url}/#knowledge/review/details/${encodeURIComponent(sRef)}`);
      await dusk.waitForSelector(`[data-rv-item="${sRef}"] [data-rv-say]`);
      expect(await dusk.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
      expect(await dusk.textContent(`[data-rv-say="${sRef}"]`)).toMatch(/dop's second opinion disagrees with “.+: .+”$/);
      expect(await dusk.textContent('[data-rv-item] [data-rv-so-why]')).toBe('Task globex/billing#25 says the cache moved to /srv/cache.');
      expect(await dusk.$$eval('[data-rv-item] [data-rv-act]', (xs) => xs.map((x) => x.textContent))).toEqual(['Keep my decision', 'Apply correction', 'Discuss']);
      // the tab's number is the list's (To review), the same as core's
      expect(await dusk.getAttribute('[data-knowledge-tab=review] [data-review-n]', 'data-review-n')).toBe(String((await w.call('GET', '/api/knowledge/desk')).body.total));
      expect(await dusk.getAttribute('[data-rv-row="' + sRef + '"]', 'data-kind')).toBe('second');
      // Check again (C): Checking… while it looks; a minute's limit says so; still disagrees → the new reason, checked just now
      const key = `${last.id}/${nOf}`;
      let answer: { status: number; json: Record<string, unknown>; then?: () => void } = { status: 429, json: { error: 'checked a moment ago: try again in a minute' } };
      await dusk.route('**/api/knowledge/quick/second/recheck', async (r) => {
        expect(r.request().postDataJSON()).toEqual({ decision: key });
        await new Promise((ok) => setTimeout(ok, 300));
        answer.then?.();
        await r.fulfill({ status: answer.status, json: answer.json });
      });
      expect(await dusk.getAttribute(`[data-rv-item] [data-so-recheck="${key}"]`, 'title')).toMatch(/^Look again now, with the knowledge and the evidence as they are now \(C\)\. The last look cost \$0\.\d{4}\.$/);
      await dusk.click('h1');
      await dusk.keyboard.press('c');
      await dusk.waitForSelector('[data-rv-item] [data-so-recheck][aria-busy=true]');
      expect(await dusk.textContent('[data-rv-item] [data-so-recheck]')).toBe('Checking…');
      await dusk.waitForFunction(() => /Checked a moment ago/.test(document.querySelector('#toast.on')?.textContent ?? ''));
      expect(await dusk.textContent('[data-rv-item] [data-so-recheck]')).toBe('Check again');
      answer = { status: 200, json: { decision: key, verdict: 'disagree', reason: 'Task globex/billing#27 moved it back to /srv/cache.', score: 0.9, costUsd: 0.0021 }, then: () => setOpinion(w.data, last.id, nOf, { reason: 'Task globex/billing#27 moved it back to /srv/cache.', rechecked: Date.now(), recheckedBy: 'anna' }) };
      await dusk.click(`[data-rv-item] [data-so-recheck="${key}"]`);
      await dusk.waitForFunction(() => /Second opinion still disagrees: checked just now \(\$0\.0021\)/.test(document.querySelector('#toast.on')?.textContent ?? ''));
      await dusk.waitForFunction(() => document.querySelector('[data-rv-item] [data-rv-so-why]')?.textContent === 'Task globex/billing#27 moved it back to /srv/cache.');
      expect(await dusk.textContent('[data-rv-item] [data-so-checked]')).toBe(' · checked just now');
      await shot(dusk, 'second-opinion-item-1440-dusk');
      // agrees now: off the desk, with a toast
      answer = { status: 200, json: { decision: key, verdict: 'agree', reason: 'The move was reverted.', score: 0.9, costUsd: 0.002 }, then: () => setOpinion(w.data, last.id, nOf, { verdict: 'agree', state: 'kept', rechecked: Date.now() }) };
      await dusk.click(`[data-rv-item] [data-so-recheck="${key}"]`);
      await dusk.waitForFunction(() => /Second opinion now agrees — removed/.test(document.querySelector('#toast.on')?.textContent ?? ''));
      await dusk.waitForSelector(`[data-rv-row="${sRef}"]`, { state: 'detached' });
      expect(await dusk.locator(`[data-rv-item="${sRef}"]`).count()).toBe(0);
      await dusk.close();
      opine(w.data, last.id, nOf); // the disagreement again, for what follows
      // the desk's item it is about: one amber line above the buttons; another item has none
      const onDesk = (await w.call('GET', '/api/knowledge/proposals')).body.map((f: { id: number }) => `F${f.id}`);
      expect(onDesk.length).toBeGreaterThan(0);
      pointAt(w.data, last.id, nOf, onDesk[0]);
      await page.goto(`${w.url}/#knowledge/review/details/${onDesk[0]}`);
      await page.reload(); // the desk keeps what it loaded for 20 s; the opinion was changed behind its back
      await page.waitForSelector(`[data-rv-item="${onDesk[0]}"] [data-so-line]`);
      expect(await page.locator(`[data-rv-row="${sRef}"]`).count()).toBe(0);
      if (await page.isVisible('[data-rv-drawer]')) await page.click('[data-rv-close]');
      expect(await page.textContent('[data-rv-item] [data-so-line]')).toMatch(/^Second opinion disagrees: Task globex\/billing#25 says the cache moved to \/srv\/cache\. · Apply correction · Discuss · Check again · Ask the arbiter$/);
      // above the three buttons
      expect(await page.$eval('[data-rv-item] [data-so-line]', (e) => !!(e.compareDocumentPosition(document.querySelector('[data-rv-item] .rv-three')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
      await shot(page, 'second-opinion-line-1440');
      if (await page.isHidden('[data-rv-drawer]')) await page.click('[data-rv-all]');
      await page.waitForSelector('[data-so-summary]');
      if (await page.isHidden('[data-so-keep]')) await page.click('[data-so-summary] > span');
      await page.click('[data-so-keep]');
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/second')).body.cards.length, { timeout: 5000 }).toBe(0);
      // kept as decided: the item's line is gone
      await page.goto(`${w.url}/#knowledge/review/details/${onDesk[0]}`);
      await page.reload();
      await page.waitForSelector(`[data-rv-item="${onDesk[0]}"] [data-rv-say]`);
      expect(await page.locator('[data-rv-item] [data-so-line]').count()).toBe(0);
      // a new disagreement about the accepted fact: K on its desk item keeps the decision and takes it off the desk
      pointAt(w.data, last.id, nOf, `F${id.batch[0]}`);
      opine(w.data, last.id, nOf);
      await page.goto(`${w.url}/#knowledge/review/details/${encodeURIComponent(sRef)}`);
      await page.reload();
      await page.waitForSelector(`[data-rv-item="${sRef}"] [data-so-desk-keep]`);
      await page.click('h1');
      await page.keyboard.press('k');
      await page.waitForSelector(`[data-rv-row="${sRef}"]`, { state: 'detached' });
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/second')).body.cards.length, { timeout: 5000 }).toBe(0);

      // the correction in Accept all recommended: its own group, a box per row (all on); untick the rest; one batch; Undo opens it again
      opine(w.data, last.id, nOf);
      const fixId = `S:${key}`;
      const rec = (await w.call('GET', '/api/knowledge/quick/recommended')).body;
      expect(rec.entries.find((e: { id: string }) => e.id === fixId)).toMatchObject({ group: 'correction' });
      const dusk2 = await b.newPage({ viewport: { width: 1440, height: 900 } });
      dusk2.on('pageerror', (e) => errors.push(e.message));
      await dusk2.addInitScript(() => localStorage.setItem('dop-theme', 'dark'));
      await signIn(dusk2, w);
      await dusk2.goto(`${w.url}/#knowledge/review/details`);
      await openAll(dusk2);
      await dusk2.waitForSelector(`[data-accept-all="${rec.total}"]`);
      expect(await dusk2.getAttribute('[data-accept-all]', 'title')).toMatch(/1 second-opinion correction\. A list of them first; untick what to skip, then confirm once\.$/);
      await dusk2.click('[data-accept-all]');
      await dusk2.waitForSelector('[data-accept-dialog]');
      expect(await dusk2.$$eval('[data-accept-dialog] h3', (xs) => xs.map((x) => x.textContent))).toContain('Second opinion: corrections (1)');
      expect(await dusk2.$$eval('[data-accept-pick]', (xs) => xs.every((x) => (x as HTMLInputElement).checked))).toBe(true);
      expect(await dusk2.textContent(`[data-accept-item="${fixId}"]`)).toMatch(/^Second opinion · .+ · decided: Yes, keep it → .+Task globex\/billing#25 says the cache moved to \/srv\/cache\.$/);
      await shot(dusk2, 'accept-preview-corrections-1440-dusk');
      for (const x of await dusk2.$$(`[data-accept-pick]:not([data-accept-pick="${fixId}"])`)) await x.uncheck();
      expect(await dusk2.textContent('[data-accept-confirm]')).toBe(`Accept 1 of ${rec.total}`);
      await dusk2.click('[data-accept-confirm]');
      await dusk2.waitForFunction(() => /Applied 1 recommendation/.test(document.querySelector('#toast.on')?.textContent ?? ''));
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.entries.some((e: { id: string }) => e.id === fixId), { timeout: 5000 }).toBe(false);
      const fixed = (await w.call('GET', '/api/knowledge/quick/recommended')).body;
      expect(fixed.total).toBe(rec.total - 1);
      expect(fixed.batches[0].decisions).toEqual([expect.objectContaining({ corrects: key })]);
      // Undo the batch: the disagreement waits again
      await dusk2.click('[data-batches-fold] > summary');
      await dusk2.waitForSelector(`[data-batch="${fixed.batches[0].id}"] [data-batch-undo]`);
      await dusk2.click(`[data-batch="${fixed.batches[0].id}"] [data-batch-undo]`);
      await expect.poll(async () => (await w.call('GET', '/api/knowledge/quick/recommended')).body.entries.some((e: { id: string }) => e.id === fixId), { timeout: 5000 }).toBe(true);
      await dusk2.close();

      // the arbiter (a third opinion): Ask the arbiter on the desk item; sure for the second opinion → "2 of 3 agree: apply",
      // the correction recommended in Accept all; unsure → stays for a person, out of Accept all; it never applies itself
      const arbAt = Date.now() + 1000;
      const arb = { side: 'second', reason: 'Task globex/billing#27 confirms the cache moved.', confidence: 0.9, model: 'claude-sonnet-5-5', costUsd: 0.0031, at: arbAt, by: 'anna' };
      const dusk3 = await b.newPage({ viewport: { width: 1440, height: 900 } });
      dusk3.on('pageerror', (e) => errors.push(e.message));
      await dusk3.addInitScript(() => localStorage.setItem('dop-theme', 'dark'));
      // the install has no model: as if it had one, for the button
      await dusk3.route('**/api/knowledge/quick/arbiter', (r) => r.fulfill({ json: { agent: 'knowledge-arbiter', model: 'claude-sonnet-5-5', perItemUsd: 0.01, waiting: 1, estimateUsd: 0.01, runCapUsd: 0.2, after: false, blocked: null, run: null, stats: { judged: 0, unsure: 0, decided: 0, agreed: 0, rate: null, spentUsd: 0 } } }));
      let asked: unknown = null;
      await dusk3.route('**/api/knowledge/quick/arbiter/ask', async (r) => {
        asked = r.request().postDataJSON();
        setOpinion(w.data, last.id, nOf, { arbiter: arb });
        await r.fulfill({ json: { decision: key, ...arb, agree: 'apply' } });
      });
      await signIn(dusk3, w);
      await dusk3.goto(`${w.url}/#knowledge/review/details/${encodeURIComponent(sRef)}`);
      await dusk3.waitForSelector(`[data-rv-item="${sRef}"] [data-arb-ask="${key}"]:not([disabled])`);
      expect(await dusk3.getAttribute(`[data-rv-item] [data-arb-ask]`, 'title')).toMatch(/never applies anything itself\. About \$0\.010\.$/);
      await dusk3.click(`[data-rv-item] [data-arb-ask="${key}"]`);
      await dusk3.waitForFunction(() => /2 of 3 agree: apply the correction/.test(document.querySelector('#toast.on')?.textContent ?? ''));
      expect(asked).toEqual({ decision: key });
      await dusk3.waitForSelector('[data-rv-item] [data-arbiter=apply]');
      expect(await dusk3.textContent('[data-rv-item] .rv-arb')).toBe('2 of 3 agree: apply Task globex/billing#27 confirms the cache moved.');
      expect(await dusk3.locator('[data-rv-item] [data-arb-ask]').count()).toBe(0);
      expect(await dusk3.getAttribute('[data-rv-item] [data-rv-act=fix]', 'class')).toMatch(/\bpri\b/); // the recommended side is the main button
      const fix = await w.call('GET', '/api/knowledge/quick/recommended');
      expect(fix.body.entries.find((e: { id: string }) => e.id === fixId)).toMatchObject({ via: 'arbiter', answer: expect.any(String), why: arb.reason });
      expect(fix.body.entries.find((e: { id: string }) => e.id === fixId).question).toMatch(/ · 2 of 3 agree$/);
      await shot(dusk3, 'arbiter-item-1440-dusk');
      // the header: one button; its title says what N holds
      await dusk3.goto(`${w.url}/#knowledge/review/details`);
      await openAll(dusk3);
      await dusk3.waitForSelector('[data-accept-all]');
      await shot(dusk3, 'review-details-1440-dusk');
      // one number: the tab = the menu = the list's (the open disagreement counted)
      await dusk3.waitForSelector('[data-knowledge-tab=review] [data-review-n]');
      const quickN = await dusk3.getAttribute('[data-knowledge-tab=review] [data-review-n]', 'data-review-n');
      expect(await dusk3.textContent('nav a[href="#knowledge"] .n')).toBe(quickN);
      expect(quickN).toBe('2'); // the one question left + the disagreement (not the questions left)
      expect(await dusk3.getAttribute('[data-accept-all]', 'title')).toMatch(/1 the arbiter settled \(2 of 3 agree\)\./);
      await dusk3.click('[data-accept-all]');
      await dusk3.waitForSelector(`[data-accept-dialog] [data-accept-pick="${fixId}"]`);
      expect(await dusk3.isChecked(`[data-accept-pick="${fixId}"]`)).toBe(true);
      await shot(dusk3, 'arbiter-accept-1440-dusk');
      await dusk3.click('[data-accept-dialog] [data-accept-cancel]');
      expect((await w.call('GET', '/api/knowledge/quick/second')).body.cards.find((c: { decision: string }) => c.decision === key)).toMatchObject({ state: 'open' }); // nothing applied by itself
      // unsure: the badge says so; out of Accept all
      setOpinion(w.data, last.id, nOf, { arbiter: { ...arb, side: 'unsure', confidence: 0.4, reason: 'Mixed evidence.' } });
      await dusk3.goto(`${w.url}/#knowledge/review/details/${encodeURIComponent(sRef)}`);
      await dusk3.reload();
      await dusk3.waitForSelector('[data-rv-item] [data-arbiter=unsure]');
      expect(await dusk3.textContent('[data-rv-item] [data-arbiter]')).toBe('Arbiter unsure: you decide');
      expect((await w.call('GET', '/api/knowledge/quick/recommended')).body.entries.some((e: { id: string }) => e.id === fixId)).toBe(false);
      // its page on the Agents shelf: built in, read-only tools, how its verdicts fared
      await dusk3.unroute('**/api/knowledge/quick/arbiter');
      await dusk3.goto(`${w.url}/#settings/ai/agents`);
      await dusk3.waitForSelector('[data-agent-card="knowledge-arbiter"] [data-builtin]');
      expect(await dusk3.textContent('[data-agent-card="knowledge-arbiter"] b')).toBe('Knowledge arbiter');
      await dusk3.click('[data-agent-card="knowledge-arbiter"]');
      await dusk3.waitForSelector('[data-agent-page="knowledge-arbiter"] [data-agent-builtin]');
      expect(await dusk3.$$eval('[data-agent-tools] .tier', (xs) => xs.map((x) => x.textContent))).toEqual(['search_facts', 'node_facts', 'evidence', 'task_refs']);
      expect(await dusk3.getAttribute('[data-arbiter-stats]', 'data-arbiter-stats')).toBe('0/0');
      await shot(dusk3, 'arbiter-agent-1440-dusk');
      await dusk3.close();
      setOpinion(w.data, last.id, nOf, { arbiter: undefined });

      // the Inbox: one line for what the policy applied, with Undo, in the Answered automatically fold (owner 2026-12-29)
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-fold-toggle=answered-auto]');
      if (await page.isHidden('[data-inbox-auto]')) await page.click('[data-fold-toggle=answered-auto]');
      await page.waitForSelector('[data-inbox-auto]');
      expect(await page.textContent('[data-inbox-auto] a')).toMatch(/^Knowledge: auto-applied \S+ recommendations →$/);
      await shot(page, 'inbox-auto-1440-light');
      expect(errors).toEqual([]);

      // a phone: the preview fits
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await signIn(phone, w);
      await phone.goto(`${w.url}/#knowledge/review/details`);
      await phone.click('[data-rv-all]');
      await phone.waitForSelector('[data-auto-slot]');
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'review-390-light');
      await phone.goto(`${w.url}/#settings/knowledge`);
      await phone.waitForSelector('[data-knowledge-policy]');
      expect(await fits(phone)).toBe(true);
      await phone.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await shot(phone, 'policy-390-dark');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 150_000);
});
