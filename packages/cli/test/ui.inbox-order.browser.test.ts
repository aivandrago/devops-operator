/**
 * Inbox → Needs you in a real browser (owner 2026-12-29): what waits for an Approve comes above what waits for an
 * answer (production first, then the oldest), the knowledge last: a task with only knowledge one row with Accept N
 * (Undo in the toast), what has no task one dashed row to Knowledge → To review (owner 2026-12-29, "E"); an API token
 * never switches the auto mode on. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots (Haze, 1440 and 390).
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-order-'));
  // the sample Policy without its default dry-run (the auto mode accepts nothing in dry-run: the core test checks that)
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
  // a person signed in (a cookie): only a person archives, rejects or edits facts; an API token gets 403
  const cookie = (await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: anna }) })).headers.get('set-cookie')!.split(';')[0]!;
  const person = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { Cookie: cookie, 'X-DOP': '1', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return await r.json() as any;
  };
  return { url, anna, call, person, data: join(dir, 'data'), stop: async () => { ac.abort(); await done; } };
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

/** A conflict with a person's fact, a duplicate, three sure learned facts of one task (recommended), an unsure one. */
function seed(data: string) {
  const st = openProfileState(data, 'acme');
  const know = st.knowledge('acme');
  const now = Date.now();
  st.upsertTask({ key: 'globex/billing#25', workspace: 'acme', title: 'Move CI to the new runner', state: 'Done' });
  const t25 = { kind: 'task' as const, ref: 'globex/billing#25', title: 'Move CI to the new runner', at: now - 3_600_000 };
  const L = (text: string, confidence: number) => know.addFact({ node: 'service:billing', text, status: 'proposed', source: { kind: 'learned', by: 'learn', task: t25.ref, confidence, evidence: ['task globex/billing#25 · run (audit 12)'], origin: t25, learnedKind: 'fact' } } as never);
  const ciA = know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-old.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  know.addFact({ node: 'service:billing', text: 'CI runs on runner ci-new since the move.', status: 'proposed', replaces: ciA.id, source: { kind: 'learned', by: 'learn', confidence: 0.85, origin: t25, task: t25.ref, learnedKind: 'fact' } } as never);
  know.addFact({ node: 'service:billing', text: 'Logs of billing go to Loki.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  know.addFact({ node: 'service:billing', text: 'logs of billing go to loki', status: 'proposed', source: { kind: 'agent', by: 'core', confidence: 0.9 } as never });
  const sure = ['The CI cache lives in /var/cache/ci on the runner.', 'CI jobs time out after 30 minutes.', 'CI images come from the local registry mirror.'].map((t) => L(t, 0.92).id);
  const unsure = L('billing may use redis for sessions', 0.5).id;
  st.close();
  return { sure, unsure };
}
const statusOf = (data: string, id: number) => { const st = openProfileState(data, 'acme'); try { return st.knowledge('acme').getFact(id)!.status; } finally { st.close(); } };

/** Adds to the real answer: an approval in staging (old), one in production (new), a task's question (older than both) and dop's clarifying question. */
async function stubNeeds(page: Page) {
  await page.route('**/api/inbox', safeRoute(async (route) => {
    try {
      const res = await route.fetch();
      const j = await res.json();
      const now = Date.now();
      j.approvals = [
        { task: 'OPS-11', title: 'Scale api 6 → 9 replicas', step: 'scale', tier: 'W1', env: 'staging', requester: 'bob', since: now - 2 * 3_600_000 },
        { task: 'OPS-12', title: 'Roll back billing v4.13.0', step: 'rollback', tier: 'W1', env: 'prod-eu', requester: 'bob', since: now - 600_000 },
      ];
      j.questions = [{ id: 901, kind: 'preflight', task: 'OPS-13', title: 'Which database does the report read?', at: now - 9 * 3_600_000, questions: [{ id: 'q1', text: 'Which database?', where: 'Billing API', label: 'database' }], resolved: [], mode: 'read-only' }];
      j.waitingQuestions = [{ task: 'OPS-14', title: 'Rotate the Jira token', at: now - 5 * 3_600_000, reminders: 1, paused: false }];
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

describe.runIf(!!PW)('Needs you: Approve above Answer, knowledge in one click', () => {
  it('the order; a task with only knowledge is one row, the rest one dashed row (each counted once); Accept on the row with Undo; a token never switches the auto mode on', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const made = (await w.call('POST', '/api/templates/knowledge/apply', { id: 'knowledge-small-company', inputs: { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', repo1: 'globex/billing', service2: 'shop', repo2: 'acme/shop', facts: true } })).body;
      for (const f of made.facts.filter((x: { status: string }) => x.status === 'proposed')) await w.person('POST', `/api/knowledge/facts/${f.id}`, { action: 'reject' });
      const id = seed(w.data);
      // the order and the knowledge, as core gives them
      const ib = (await w.call('GET', '/api/inbox')).body;
      expect(ib.needOrder.groups).toEqual(['approve', 'answer', 'other', 'knowledge']);
      expect(ib.knowledgeDesk.tasks.map((t: { task: string; n: number; rec: number }) => [t.task, t.n, t.rec])).toEqual([['globex/billing#25', 4, 3]]);
      expect(ib.knowledgeDesk.other.n).toBeGreaterThanOrEqual(1);
      // an API token never switches the auto mode on (a person in the dashboard does)
      expect((await w.call('POST', '/api/knowledge/quick/policy', { recommended: true })).status).toBe(403);

      const page = await b.newPage({ viewport: { width: 1440, height: 1000 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await stubNeeds(page);
      await signIn(page, w);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-desk-left]');
      expect(await page.getAttribute('html', 'data-theme')).toBe('haze');
      // Approve (production first, then the oldest), then Answer (the oldest first, though older than the approvals); the
      // finished task with only knowledge left and the rest are the line under the list, not rows (owner 2026-12-30)
      const rows = await page.$$eval('[data-needs-top] > *', (xs) => xs.map((x) => `${x.getAttribute('data-sec')}:${x.getAttribute('data-key')}`));
      expect(rows).toEqual(['approvals:step:OPS-12/rollback', 'approvals:step:OPS-11/scale', 'questions:q:901', 'clarify:clarify:OPS-14']);
      expect(await page.$$eval('[data-needs-top] > *', (xs) => [...new Set(xs.map((x) => x.getAttribute('data-need-group')))])).toEqual(['approve', 'answer']);
      // each counted once, knowledge not at all
      expect(await page.getAttribute('[data-needs-top]', 'data-n')).toBe('4');
      expect(await page.getAttribute('[data-desk-left-open]', 'href')).toBe(`#knowledge/review?tasks=${encodeURIComponent('globex/billing#25')}`);
      expect(await page.textContent('[data-desk-left] .sp')).toMatch(/^1 finished task left 4 items to check · \d+ more not from a task$/);
      await shot(page, 'needs-order-1440-haze');

      // the line → To review with that task: Accept 3 (recommended) takes the three sure ones at once, the unsure one waits; Undo takes the batch back
      await page.click('[data-desk-left-open]');
      await page.waitForSelector('[data-desk-filter]');
      expect(await page.textContent('[data-desk-group-accept="task:globex/billing#25"]')).toBe('Accept 3');
      await page.click('[data-desk-group-accept="task:globex/billing#25"]');
      await expect.poll(() => id.sure.map((x) => statusOf(w.data, x)).join(), { timeout: 5000 }).toBe('confirmed,confirmed,confirmed');
      expect(statusOf(w.data, id.unsure)).toBe('proposed');
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      await page.click('#toast.on button:has-text("Undo")');
      await expect.poll(() => id.sure.map((x) => statusOf(w.data, x)).join(), { timeout: 5000 }).toBe('proposed,proposed,proposed');
      // a phone: the order and the rows fit
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await stubNeeds(phone);
      await signIn(phone, w);
      await phone.goto(`${w.url}/#inbox/needs`);
      await phone.waitForSelector('[data-desk-left]');
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'needs-order-390-haze');
      await phone.close();
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);

  it('Security folds like the other groups (from 4 on), Review → opens it; Select all (N) ticks the group (half-ticked when some are); Mark seen and Mute act on all at once with one Undo', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const now = Date.now();
      const levels = ['critical', 'high', 'high', 'medium', 'low'];
      const SECURITY = levels.map((level, i) => ({ id: 61 + i, key: `source:sec:sec:wl-${i}`, title: `${level}: Privileged container · Deployment app-${i}`, level, severity: level, rank: i + 1, priority: 80 - i, check: 'WL-001',
        subject: `Deployment app-${i}`, cluster: null, source: 'sec', proposal: 'Drop privileged.', isNew: true, changedAt: now - (i + 1) * 60_000, task: null, canTask: level === 'critical' || level === 'high', ward: true }));
      const posted: Record<string, unknown>[] = [];
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/inbox', safeRoute(async (r) => {
        try { const real = await (await r.fetch()).json() as Record<string, unknown>; await r.fulfill({ json: { ...real, security: SECURITY, securityMore: 0, securityMuted: [] } }); } catch (e) { if (!/disposed|closed/i.test(String(e))) throw e; }
      }));
      await page.route('**/api/findings/act', safeRoute(async (r) => {
        const body = r.request().postDataJSON() as { action: string; ids: number[] };
        posted.push(body);
        await r.fulfill({ json: { results: body.ids.map((id) => ({ id, ok: true })) } });
      }));
      await signIn(page, w);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-fold-toggle=security]');
      // folded at first: 5 is more than 3; its preview is the first one
      expect(await page.getAttribute('[data-fold-toggle=security]', 'aria-expanded')).toBe('false');
      expect(await page.textContent('[data-fold-toggle=security] .fold-n')).toBe('Security (5)');
      expect(await page.isVisible('[data-secitem="61"]')).toBe(false);
      await shot(page, 'security-folded-1440-haze');
      // the row in Needs you: Review → opens the fold
      await page.click('[data-inbox-security]');
      await page.waitForSelector('[data-secitem="61"]', { state: 'visible' });
      expect(await page.getAttribute('[data-fold-toggle=security]', 'aria-expanded')).toBe('true');
      // Select all (5): every box ticked; one unticked: half-ticked; ticked again: all
      const allBox = '[data-blk=security] [data-fsel-all]';
      expect(await page.textContent('[data-blk=security] [data-fsel-all-label]')).toBe('Select all (5)');
      await page.check(allBox);
      expect(await page.$$eval('[data-blk=security] [data-fsel]', (xs) => xs.filter((x) => (x as HTMLInputElement).checked).length)).toBe(5);
      expect(await page.textContent('[data-blk=security] [data-fbulk] b')).toBe('5 selected');
      await page.uncheck('[data-secitem="63"] [data-fsel]');
      expect(await page.$eval(allBox, (x) => [(x as HTMLInputElement).checked, (x as HTMLInputElement).indeterminate])).toEqual([false, true]);
      expect(await page.textContent('[data-blk=security] [data-fbulk] b')).toBe('4 selected');
      await page.check(allBox);
      expect(await page.$eval(allBox, (x) => [(x as HTMLInputElement).checked, (x as HTMLInputElement).indeterminate])).toEqual([true, false]);
      await shot(page, 'security-select-all-1440-haze');
      // Mark seen: all five at once; Undo: unseen, the same five
      await page.click('[data-blk=security] [data-bulk-seen]');
      await expect.poll(() => posted.length).toBe(1);
      expect(posted[0]).toEqual({ action: 'seen', ids: [61, 62, 63, 64, 65] });
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      await page.click('#toast.on button:has-text("Undo")');
      await expect.poll(() => posted.length).toBe(2);
      expect(posted[1]).toEqual({ action: 'unseen', ids: [61, 62, 63, 64, 65] });
      // Mute: all of them, one reason, one Undo (unmute)
      await page.waitForSelector(allBox, { state: 'visible' });
      if (!(await page.isChecked(allBox))) await page.check(allBox);
      await page.click('[data-blk=security] [data-bulk-mute]');
      await page.fill('[data-blk=security] [data-mute-form] [data-mute-reason]', 'a lab cluster');
      expect(await page.textContent('[data-blk=security] [data-mute-go]')).toBe('Mute 5');
      await page.click('[data-blk=security] [data-mute-go]');
      await expect.poll(() => posted.length).toBe(3);
      expect(posted[2]).toMatchObject({ action: 'mute', ids: [61, 62, 63, 64, 65], reason: 'a lab cluster' });
      await page.waitForSelector('#toast.on button:has-text("Undo")');
      await page.click('#toast.on button:has-text("Undo")');
      await expect.poll(() => posted.length).toBe(4);
      expect(posted[3]).toEqual({ action: 'unmute', ids: [61, 62, 63, 64, 65] });
      // the fold remembers what the person chose: folded again, it stays folded through a reload
      await page.click('[data-fold-toggle=security]');
      await page.reload();
      await page.waitForSelector('[data-fold-toggle=security]');
      expect(await page.getAttribute('[data-fold-toggle=security]', 'aria-expanded')).toBe('false');
      // a phone: folded, it fits
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.route('**/api/inbox', safeRoute(async (r) => {
        try { const real = await (await r.fetch()).json() as Record<string, unknown>; await r.fulfill({ json: { ...real, security: SECURITY, securityMore: 0, securityMuted: [] } }); } catch (e) { if (!/disposed|closed/i.test(String(e))) throw e; }
      }));
      await signIn(phone, w);
      await phone.goto(`${w.url}/#inbox/needs`);
      await phone.waitForSelector('[data-fold-toggle=security]');
      await phone.click('[data-inbox-security]');
      await phone.waitForSelector('[data-blk=security] [data-fsel-all]', { state: 'visible' });
      await phone.check('[data-blk=security] [data-fsel-all]');
      expect(await fits(phone)).toBe(true);
      await shot(phone, 'security-select-all-390-haze');
      await phone.close();
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 120_000);
});
