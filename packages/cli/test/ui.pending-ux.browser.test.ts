/**
 * A settings change that waits for approval, everywhere a person meets it (owner 2026-12-20): the Needs you block at
 * the very top of the Inbox (above the numbers, at 1440 and 390 px), #inbox/config, the dialog that opens when a
 * Connect or a save hits a proposal that waits already (409 with the proposal), Sources (the proposed Source with
 * Approve, no second Connect; the running jobs with the old failures folded), and the page of a resource that is only
 * proposed. The answers of core are stubbed with page.route in the shape core sends, and so are approve and reject:
 * nothing is approved for real. The rest is a real serve. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes screenshots.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-pend-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
/** A new Source proposed by bob, as GET /api/config/proposals carries it for anna (a second person: she may approve it). */
const PROPOSAL = { id: 102, kind: 'Source', name: 'finops-cluster', workspace: 'acme', version: 1, by: 'bob', at: now - 2 * 3_600_000, why: 'connect FinOps Operator',
  because: ['a new connection'], changes: ['new Source finops-cluster'], diff: [{ op: '+', text: 'kind: Source' }, { op: '+', text: 'spec: { type: finops, inCluster: true }' }], anyone: false, isNew: true, mayApprove: true };
/** Ward's findings as the Inbox carries them: a new high one (one row in Needs you) and a medium one seen before (below only). */
const SECURITY = [
  { id: 11, title: 'High: Privileged container · DaemonSet tuning/agent', level: 'high', rank: 1, priority: 60, check: 'WL-001', subject: 'DaemonSet tuning/agent', cluster: null, source: 'sec', proposal: 'Drop privileged.', isNew: true, changedAt: now - 60_000, task: null, canTask: true },
  { id: 12, title: 'Medium: Namespace without Pod Security · Namespace monitoring', level: 'medium', rank: 9, priority: 20, check: 'WL-008', subject: 'Namespace monitoring', cluster: null, source: 'sec', proposal: 'Label it restricted.', isNew: false, changedAt: now - 3_600_000, task: null, canTask: false },
];
const CATALOG = (proposed: boolean) => ({ operators: [{ type: 'finops', title: 'FinOps Operator', what: 'Cluster cost.', needs: 'read access', install: ['helm install finops'], installed: true, connected: [],
  proposed: proposed ? [{ ...PROPOSAL, type: 'finops' }] : [] }] });
const task = (key: string, state: string, ago: number) => ({ key, title: `Task ${key}`, state, created: now - ago - 60_000, updated: now - ago, spent: 0 });
const TASKS = [task('acme/app#1', 'Executing', 60_000), task('acme/app#2', 'Failed', 9 * 3_600_000), task('acme/app#3', 'Failed', 10 * 60_000)];

async function signIn(page: Page, w: { url: string; anna: string }) {
  await page.goto(`${w.url}/`);
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn');
}

describe.runIf(!!PW)('settings changes that wait for approval, in the browser', () => {
  it('Needs you on top of the Inbox; #inbox/config; the conflict dialog; Sources; the page of a proposed resource', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const posted: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
        page.on('pageerror', (e) => errors.push(e.message));
        let pending = true;
        await page.route('**/api/inbox', safeRoute(async (r) => {
          if (r.request().method() !== 'GET') return r.continue();
          // a read the page gave up on (it navigated or closed) ends here, not as an unhandled rejection of the whole run
          try {
            const real = await (await r.fetch()).json() as Record<string, unknown>;
            await r.fulfill({ json: { ...real, config: pending ? [PROPOSAL] : [], approvals: [], blocked: [], decisions: [], outbox: [], asks: [], knowledgeQuick: 0, security: pending ? SECURITY : [], securityMore: 0 } });
          } catch { await r.abort().catch(() => undefined); }
        }));
        await page.route('**/api/config/proposals', (r) => r.fulfill({ json: pending ? [PROPOSAL] : [] }));
        await page.route('**/api/operators/catalog', (r) => r.fulfill({ json: CATALOG(pending) }));
        await page.route(/\/api\/tasks(\?view=list)?$/, (r) => (r.request().method() === 'GET' ? r.fulfill({ json: TASKS }) : r.continue()));
        await page.route(/\/api\/settings\/proposals\/\d+\/(approve|reject)$/, async (r) => {
          posted.push(`${new URL(r.request().url()).pathname} ${r.request().postData() ?? ''}`);
          pending = false;
          await r.fulfill({ json: r.request().url().endsWith('/approve') ? { status: 'running', version: 1, resumed: [] } : { id: 102, status: 'rejected' } });
        });
        await signIn(page, w);

        // Needs you (the second tab since 2026-12-22, Jobs is first): the proposal is its first row, above the fold,
        // Approve and Reject in the row; the tile and the tab count it
        await page.goto(`${w.url}/#inbox/needs`);
        await page.waitForSelector('[data-needs-top] [data-sec=config]');
        // and one row for the new high finding (the medium one is only in the security list below the rows): two in all
        await page.waitForSelector('[data-sources-strip][data-need="2"]', { state: 'attached' });
        await page.waitForSelector('[data-itab=needs][aria-selected=true]');
        // previews: the Inbox on Needs you, dusk and day
        if (SHOTS) {
          for (const theme of ['dark', 'light']) {
            await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
            await page.waitForTimeout(150);
            await page.screenshot({ path: join(SHOTS, `inbox-needs-${width}-${theme === 'dark' ? 'dusk' : 'day'}.png`), fullPage: false });
          }
        }
        expect(await page.textContent('[data-itab=needs]')).toBe('Needs you2');
        expect(await page.textContent('[data-itab=tasks]')).toBe('Tasks');
        expect(await page.getAttribute('[data-needs-top]', 'aria-label')).toBe('Needs you (2)');
        expect(await page.getAttribute('[data-needs-top] [data-inbox-security]', 'data-inbox-security')).toBe('1');
        // the security list follows below the rows (Overview is gone)
        expect(await page.locator('main .items [data-secitem]').count()).toBe(2);
        const order = await page.evaluate(() => {
          const rows = [...document.querySelectorAll<HTMLElement>('[data-needs-top] > .nrow')];
          const r = rows[0]!.getBoundingClientRect();
          return { rows: rows.map((x) => x.dataset.sec), fold: r.bottom <= innerHeight, h: Math.round(r.height), first: !document.querySelector('main [data-needs-top] .card:not([hidden] .card)') };
        });
        expect(order.rows, `${width}`).toEqual(['config', 'security']);
        expect(order.fold, `${width}`).toBe(true);
        // compact: one line on a desktop, at most two on a phone
        expect(order.h, `${width}`).toBeLessThanOrEqual(width > 600 ? 52 : 84);
        expect(order.first, `${width}: no big card is open`).toBe(true);
        // big numbers in digits
        expect(await page.textContent('[data-kpi=pollers] .kv')).toMatch(/^\d/);
        expect(await page.isVisible('[data-needs-top] [data-sec=config] > .nline [data-proposal-approve="102"]')).toBe(true);
        expect(await page.isVisible('[data-needs-top] [data-sec=config] > .nline [data-reject]')).toBe(true);
        expect(await page.isVisible('[data-proposal="102"]')).toBe(false);
        // a click on the row opens the full card (the diff) below it; again: closed
        await page.click('[data-needs-top] [data-sec=config] .nti');
        await page.waitForSelector('[data-proposal="102"] [data-proposal-by]');
        expect(await page.getAttribute('[data-needs-top] [data-sec=config] .ntog', 'aria-expanded')).toBe('true');
        await page.click('[data-needs-top] [data-sec=config] .ntog');
        await page.waitForSelector('[data-proposal="102"]', { state: 'hidden' });
        // the side column left the Inbox: the operators are on Sources, the jobs in Inbox → Jobs
        expect(await page.$('main .desk [data-jobs]')).toBeNull();
        expect(await page.$('main .desk .rail')).toBeNull();

        // a direct link to it
        await page.goto(`${w.url}/#settings/infrastructure/servers`);
        await page.goto(`${w.url}/#inbox/config`);
        await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.getAttribute('data-sec') === 'config', undefined, { timeout: 10_000 });
        await page.waitForSelector('[data-needs-top] [data-sec=config] [data-proposal="102"] [data-proposal-by]');

        // Settings → Operators: no second Connect, the proposal with Approve under the tiles; Sources says it waits
        await page.goto(`${w.url}/#settings/infrastructure/operators`);
        await page.waitForSelector('[data-proposed-feed="Source/finops-cluster"] [data-proposal-approve]');
        await page.waitForSelector('[data-connect-waiting=finops] [data-waiting-approval="102"]');
        expect(await page.$('[data-connect=finops]')).toBeNull();
        await page.goto(`${w.url}/#sources`);
        // the jobs live in Inbox → Jobs: no line and no list of them here (owner 2026-12-22)
        await page.waitForSelector('#systems');
        expect(await page.$('main [data-jobs], main [data-job-failures], main [data-jobs-link]')).toBeNull();
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `sources-${width}.png`), fullPage: false });

        // the page of the Source that is only proposed: the proposal, not "no Source"
        await page.route('**/api/config/resources/Source/finops-cluster*', (r) => r.fulfill({ json: { kind: 'Source', name: 'finops-cluster', workspace: 'acme', origin: 'proposal', status: 'Proposed', errors: [], proposedOnly: true,
          doc: { kind: 'Source', metadata: { name: 'finops-cluster' }, spec: { type: 'finops' } }, yaml: 'kind: Source\nmetadata:\n  name: finops-cluster\n', history: [], pending: { id: 102, by: 'bob', at: PROPOSAL.at, why: PROPOSAL.why }, proposal: PROPOSAL } }));
        await page.goto(`${w.url}/#config/Source/finops-cluster`);
        await page.waitForSelector('[data-proposed-only="Source/finops-cluster"]');
        expect(await page.textContent('[data-proposal="102"] [data-proposal-by]')).toContain('bob');
        expect(await page.textContent('[data-proposed-yaml]')).toContain('finops-cluster');
        expect(await page.getAttribute('[data-proposal="102"] [data-open-inbox]', 'href')).toBe('#inbox/config');
        // Reject asks for a comment first
        await page.click('[data-proposal="102"] [data-reject]');
        await page.fill('[data-reject-why]', 'not this one');
        await page.click('[data-reject-confirm]');
        await expect.poll(() => posted.at(-1)).toBe('/api/settings/proposals/102/reject {"comment":"not this one"}');
        await page.unroute('**/api/config/resources/Source/finops-cluster*');

        // Connect that hits the waiting proposal: the dialog with it, Approve right there (stubbed), then it closes
        pending = true;
        await page.route('**/api/operators/catalog', (r) => r.fulfill({ json: CATALOG(false) }));
        await page.route('**/api/config/save', (r) => r.fulfill({ status: 409, json: { error: 'Source finops-cluster: this change is already waiting for approval (#102, by bob)', pending: PROPOSAL } }));
        await page.goto(`${w.url}/#settings/infrastructure/servers`);
        await page.goto(`${w.url}/#settings/infrastructure/operators`);
        await page.click('[data-connect=finops]');
        await page.waitForSelector('dialog[data-pending-dialog="102"]');
        expect(await page.textContent('dialog[data-pending-dialog] h2')).toBe('This change is already waiting for approval');
        expect(await page.textContent('dialog[data-pending-dialog]')).toContain('#102, by bob');
        expect(await page.$('#toast.on:has-text("already has a proposal")')).toBeNull();
        await page.click('dialog[data-pending-dialog] [data-proposal-approve]');
        await page.waitForSelector('dialog[data-pending-dialog]', { state: 'detached' });
        await expect.poll(() => posted.at(-1)).toBe('/api/settings/proposals/102/approve {}');
        await page.unroute('**/api/config/save');

        // nothing waits: #inbox shows Jobs (its list unfolded, owner 2026-12-24); Needs you says so in one quiet line, no count
        pending = false;
        await page.goto(`${w.url}/#settings/infrastructure/servers`);
        await page.goto(`${w.url}/#inbox`);
        await page.waitForSelector('[data-itab=tasks][aria-selected=true]');
        expect(await page.$('[data-itab=needs] [data-need-count]')).toBeNull();
        await page.goto(`${w.url}/#inbox/needs`);
        await page.waitForSelector('[data-needs-top][data-n="0"]');
        expect(await page.textContent('[data-needs-top]')).toBe('Nothing needs you');
        await page.close();
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
