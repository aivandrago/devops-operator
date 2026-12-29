/**
 * The dashboard in a real browser (M6 acceptance: approving in the UI resumes the task).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core> and a Chromium it can launch; skipped otherwise.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { Script } from 'node:vm';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { ApiServer, ApiTokens, ChatIssues, ChatService, Daemon, GiteaIssues, Operator, Outbox, ScriptedModel, type GiteaHttp, SessionLog, generateSshKey, makeRedactor, parseMachineReport, stepAt, totp, type ClientResult, type ClientRun, type SshRunner, type Tracker } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { fakeOperatorCluster, operatorObjects } from '../../core/test/fixtures/operator-objects.js';
import { ConfigStore, SqliteStateStore, openProfileConfig, openProfileState } from '@devops-operator/state';
import { serve, uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;

type Page = import('playwright-core').Page;
/** #inbox opens Jobs (owner 2026-12-22): Needs you is the second tab; a no-op when it is open already. */
async function needsTab(p: Page) {
  await p.waitForSelector('[data-itab=needs]', { timeout: 30_000 });
  if (await p.getAttribute('[data-itab=needs]', 'aria-selected') !== 'true') { await p.click('[data-itab=needs]'); await p.waitForSelector('[data-itab=needs][aria-selected=true]'); }
}
/** Opens every row of Needs you: its card shows below it (and stays open across live redraws). */
async function openNeeds(page: Page) {
  // #inbox opens Jobs (owner 2026-12-22): Needs you is the second tab
  await page.waitForSelector('[data-itab=needs]');
  if (await page.getAttribute('[data-itab=needs]', 'aria-selected') !== 'true') { await page.click('[data-itab=needs]'); await page.waitForSelector('[data-itab=needs][aria-selected=true]'); }
  await needsTab(page);
  await page.waitForSelector('[data-needs-top] .nrow', { state: 'attached' });
  for (const t of await page.$$('[data-needs-top] .ntog[aria-expanded=false]')) await t.click();
}
/** Opens the fold `sel` (a <details>) and waits until it is open: a click that lands while the page is drawn again is
 * lost (the summary under the mouse is replaced), so it is clicked again while the fold is still closed. */
/** Day or dusk, the other one, from the person's menu (the theme switch lives there since 2026-12-22). */
async function flipTheme(page: Page) {
  const t = await page.getAttribute('html', 'data-theme');
  await page.click('[data-user-menu] .um-btn');
  await page.click(`[data-um-theme=${t === 'dark' ? 'light' : 'dark'}]`);
  await page.keyboard.press('Escape');
}
async function openFold(page: Page, sel: string) {
  await expect.poll(async () => {
    if ((await page.getAttribute(sel, 'open').catch(() => null)) !== null) return true;
    await page.click(`${sel} > summary`, { timeout: 5000 }).catch(() => undefined);
    return (await page.getAttribute(sel, 'open').catch(() => null)) !== null;
  }, { timeout: 30_000, intervals: [300, 500, 1000] }).toBe(true);
}
/** The page's dropdown (dd()) under `sel`: opens it and picks the option with this value, as page.selectOption did for a <select>. */
async function pick(page: Page, sel: string, value: string) {
  await page.click(`${sel} > .dd-btn`);
  const list = await page.getAttribute(`${sel} > .dd-btn`, 'aria-controls');
  await page.click(`#${list} [role=option][data-value="${value}"]`);
  await page.waitForSelector(`${sel} > .dd-btn[aria-expanded=false]`);
}
/** The id of the option the keyboard is on (aria-activedescendant of the search box, or of the button without one). */
const activeOption = (page: Page) => page.evaluate(() => {
  const o = document.activeElement?.getAttribute('aria-activedescendant');
  return o ? document.getElementById(o)?.getAttribute('data-value') ?? null : null;
});

async function cli(...argv: string[]) {
  const out: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: () => undefined });
  return { code, out: out.join('\n') };
}

describe('ui files', () => {
  it('serves the page and nothing outside the ui folder', () => {
    expect(uiFile('/index.html')!.type).toContain('text/html');
    expect(uiFile('/../package.json')).toBeUndefined();
    // real icon files: browsers that ignore data: icons ask for /favicon.ico
    expect(uiFile('/favicon.ico')!.type).toBe('image/x-icon');
    expect(uiFile('/favicon.svg')!.type).toBe('image/svg+xml');
    expect(uiFile('/apple-touch-icon.png')!.type).toBe('image/png');
    expect(uiFile('/index.html')!.body.toString()).toMatch(/<link rel="icon" href="favicon\.ico"/);
    expect(uiFile('/%2e%2e/package.json')).toBeUndefined();
    expect(uiFile('/nope.html')).toBeUndefined();
  });
  it('the page script parses (CI has no browser)', () => {
    const html = uiFile('/index.html')!.body.toString('utf8');
    const code = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(() => new Script(code)).not.toThrow();
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/); // data only as text
  });
});

/** A profile with a demo knowledge tree of 27 nodes (facts, docs imports, tasks that used it), served; for the map tests. */
async function knowledgeDemo() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kmap-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  const unit = (name: string, level: string, title: string, parent?: string) => `${H('OrgUnit', name)}spec: { level: ${level}, title: ${title}${parent ? `, parent: ${parent}` : ''} }`;
  const svc = (name: string, title: string, team: string, extra = '') => `${H('Service', name)}spec:\n  title: ${title}\n  team: ${team}\n${extra}`;
  // one look a year: the seeded imports below stay as they are
  const repo = (r: string) => `  repos: [{ host: gitea, credential: gitea-docs, repo: ${r} }]\n  docs: { every: 365d }\n`;
  // a demo tree of 27 nodes: a company, 2 departments, 5 teams, 11 services and their repositories and environments
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
    unit('acme-co', 'company', 'Acme'),
    unit('platform', 'department', 'Platform', 'acme-co'), unit('product', 'department', 'Product', 'acme-co'),
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform, owners: [dana] }`,
    unit('infra', 'team', 'Infrastructure', 'platform'), unit('data', 'team', 'Data', 'platform'),
    unit('storefront', 'team', 'Storefront', 'product'), unit('mobile', 'team', 'Mobile', 'product'),
    svc('billing', 'Billing API', 'payments', `  description: Invoices and payments.\n${repo('acme/billing')}  environments: [staging, prod]\n  dependsOn: [ledger, gateway]`),
    svc('ledger', 'Ledger', 'payments', `${repo('acme/ledger')}  dependsOn: [postgres]`),
    svc('fraud', 'Fraud checks', 'payments', '  dependsOn: [ledger, events]'),
    svc('gateway', 'API gateway', 'infra', `${repo('acme/gateway')}  environments: [prod]`),
    svc('k8s', 'Kubernetes platform', 'infra', repo('acme/platform')),
    svc('postgres', 'Postgres', 'data', '  dependsOn: [k8s]'),
    svc('events', 'Event bus', 'data', '  dependsOn: [k8s]'),
    svc('shop', 'Shop', 'storefront', `${repo('acme/shop')}  dependsOn: [billing, search]`),
    svc('search', 'Search', 'storefront', '  dependsOn: [events]'),
    svc('ios', 'iOS app', 'mobile', '  dependsOn: [gateway]'),
    svc('android', 'Android app', 'mobile', '  dependsOn: [gateway]'),
  ].join('\n---\n'));
  const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'];
  const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
  const st = openProfileState(join(dir, 'data'), 'acme');
  const k = st.knowledge('acme');
  const anna = { kind: 'person' as const, by: 'anna' };
  const fact = (node: string, text: string, o: { always?: boolean; proposed?: boolean } = {}) => k.addFact({ node, text, status: o.proposed ? 'proposed' : 'confirmed', source: o.proposed ? { kind: 'agent', by: 'terraform-specialist' } : anna, ...(o.always ? { always: true } : {}) });
  fact('org:acme-co', 'Every prod change needs a ticket and an approval.', { always: true });
  fact('org:platform', 'No platform changes on Fridays after 15:00.', { always: true });
  fact('org:payments', 'Payments on-call is in the payments channel.');
  for (const t of ['Billing deploys only through Argo CD.', 'Billing restarts one replica at a time.', 'Billing logs are in Loki under app=billing.', 'Invoices are written to the ledger, never to a cache.']) fact('service:billing', t);
  fact('service:billing/env:prod', 'Billing prod runs three replicas behind the gateway.');
  fact('service:billing', 'The billing node group takes ten minutes to roll.', { proposed: true });
  fact('service:billing', 'Billing restarts need a heads-up in the channel.', { proposed: true });
  fact('service:ledger', 'Ledger migrations run on Sundays.');
  fact('service:ledger', 'Ledger keeps seven years of entries.');
  fact('service:gateway', 'The gateway terminates TLS; certificates renew on their own.');
  fact('service:k8s', 'Clusters are upgraded one minor version at a time.');
  fact('service:k8s', 'Node pools autoscale between 3 and 30 nodes.');
  fact('service:postgres', 'Postgres backups run nightly at 02:00.');
  fact('service:shop', 'The shop caches prices for five minutes.');
  fact('service:search', 'Reindexing takes about an hour.', { proposed: true });
  const chunks = (n: number) => Array.from({ length: n }, (_, i) => ({ heading: `Runbook > Part ${i + 1}`, text: `Step ${i + 1} of the runbook.` }));
  const now = Date.now();
  // tasks whose steps used a service's knowledge (step.context, as the operator records it)
  const used = (task: string, title: string, service: string, steps: number) => {
    st.upsertTask({ key: task, workspace: 'acme', title, state: 'Done' });
    for (let i = 0; i < steps; i++) st.audit({ task, actor: 'core', kind: 'step.context', data: { step: 'triage', role: 'triage', service, tokens: { instructions: 1, ticket: 1, knowledge: 1, tools: 0, history: 0, total: 3 }, budget: 2000, over: false, dropped: 0, items: [], tools: [], narrowed: [] } });
  };
  used('PAY-1', 'Resize the billing node group', 'billing', 5); used('PAY-2', 'Billing 502s after deploy', 'billing', 3); used('LED-4', 'Ledger migration stuck', 'ledger', 2); used('OPS-9', 'Upgrade the staging cluster', 'k8s', 4); used('GW-2', 'Renew the gateway certificate', 'gateway', 1);
  st.close();

  const ac = new AbortController();
  let port = 0;
  await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  // the docs imports: the demo has no Gitea, so the first import of each repository fails; then the seeded ones replace it (the next try is an hour later)
  const st2 = openProfileState(join(dir, 'data'), 'acme');
  const k2 = st2.knowledge('acme');
  for (let i = 0; k2.repos().length < 5 && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
  const docs = (service: string, r: string, n: number, daysAgo: number, ok = true) => {
    k2.putFile({ service, repo: `gitea:${r}`, path: 'docs/runbook.md', sha: `s-${service}`, commit: 'c1', bytes: 900, chunks: chunks(n) });
    k2.setRepo({ service, repo: `gitea:${r}`, commit: 'c1', at: now - daysAgo * 86_400_000, ok, files: 1, chunks: n, skipped: [], errors: ok ? [] : ['denied'] });
  };
  docs('billing', 'acme/billing', 6, 0.2); docs('ledger', 'acme/ledger', 3, 3); docs('gateway', 'acme/gateway', 4, 12); docs('k8s', 'acme/platform', 9, 45); docs('shop', 'acme/shop', 2, 1, false);
  st2.close();
  return { port, token, ac };
}

describe.runIf(!!PW)('dashboard in a browser', () => {
  it('sign in, approve in the inbox, the task runs to Done', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'node group resized (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    await cli('task', 'new', 'PLAT-7', 'Resize staging node group', ...common);
    // two findings the daily scan would have made
    const st = openProfileState(join(dir, 'data'), 'acme');
    for (const [key, title, hours] of [['approval-wait', 'Approvals wait 4.2 h (median of 9)', 31.5], ['rework', '3 tickets reopened after Done or Failed', null]] as const) {
      st.upsertFinding({ workspace: 'acme', key, kind: 'bottleneck', title, figure: 4.2, data: { tasks: ['PLAT-1', 'PLAT-2'] }, proposal: 'Add a second approver for stage; keep four-eyes on prod.', hours });
    }
    // themes of finished tickets for the tag cloud: "vpn issues" 3 times, "dns" once
    // DNS-1 also has a free tag of the workspace that fits no topic of the vocabulary
    for (const [key, tag] of [['VPN-1', 'vpn issues'], ['VPN-2', 'vpn issues'], ['VPN-3', 'vpn issues'], ['DNS-1', 'dns'], ['DNS-1', 'frobnicate widgets']] as const) {
      st.upsertTask({ key, workspace: 'acme', title: key, state: 'Done' });
      st.tagTask(key, tag);
    }
    // ...so the loop does not scan again today (it would close them: nothing in this state supports them)
    st.audit({ actor: 'core', kind: 'flow.scan', data: { workspace: 'acme', findings: 2, new: 2 } });
    // one look of the Jira intake earlier today, for the Pollers page: four tickets, three known, one new to triage
    st.addPollerRun({ component: 'intake:jira:platform-jira', ok: true, read: 4, byCode: 3, byModel: 1, ms: 420 });
    // a CI watch that waits (its next look far away, so the loop leaves it alone) for the Pollers watch pages
    st.addWatch({ task: 'PLAT-7', step: 'outside-ci', kind: 'github-checks', spec: { repo: 'acme/infra', pr: '812' }, deadline: Date.now() + 3_600_000, nextAt: Date.now() + 3_000_000 });
    st.close();

    const ac = new AbortController();
    let port = 0;
    const listening = new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    await listening;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); }); // confirm() before Delete
      // expected refusals; a cluster with no Knowledge node yet is not found there (404), its Status shows on a small page
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401)/.test(m.text()) && !(/status of 404/.test(m.text()) && m.location().url.includes('/api/knowledge/node/'))) errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/#inbox/needs`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]');
      expect(await page.textContent('.card')).toContain('PLAT-7');
      await page.waitForSelector('#livedot.on');
      expect(await page.textContent('#livetxt')).toBe('live');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-inbox.png') });
      // "needs you" is counted the same in the menu, the tile and the tab Needs you
      expect(await page.textContent('nav a[href="#inbox"] .n')).toBe(await page.getAttribute('[data-sources-strip]', 'data-need'));
      expect(await page.textContent('[data-itab=needs] [data-need-count]')).toBe(await page.getAttribute('[data-sources-strip]', 'data-need'));
      expect(await page.getAttribute('[data-itab=needs]', 'aria-selected')).toBe('true');
      expect(await page.locator('[data-itab=needs] [data-need-dot]').count()).toBe(0);
      expect(await page.locator('[data-needs-top] [data-sec=approvals]').count()).toBe(1);
      // the approval: a row with Approve and Reject; its card (opened by a click) has tier and environment in one chip,
      // the wait small in the header; no comment box until Reject
      expect(await page.textContent('.card [data-tier-env]')).toMatch(/^W\d · staging$/);
      expect(await page.textContent('.card .hd [data-waiting]')).toMatch(/^waiting /);
      expect(await page.locator('[data-needs-top] [data-sec=approvals] :is(input, textarea)').count()).toBe(0);
      await page.click('[data-needs-top] [data-sec=approvals] [data-reject]');
      await page.waitForSelector('[data-reject-why]');
      expect(await page.evaluate(() => document.activeElement!.hasAttribute('data-reject-why'))).toBe(true);
      expect(await page.isDisabled('[data-reject-confirm]')).toBe(true);   // a reject needs a comment
      await page.fill('[data-reject-why]', '   ');
      expect(await page.isDisabled('[data-reject-confirm]')).toBe(true);
      // Escape (or Cancel) goes back to Approve and Reject, the focus on Reject
      await page.press('[data-reject-why]', 'Escape');
      await page.waitForSelector('[data-reject-why]', { state: 'detached' });
      expect(await page.evaluate(() => document.activeElement!.hasAttribute('data-reject'))).toBe(true);
      // with a comment it sends the comment (answered here, so the step keeps waiting for the approval below)
      let rejected: { comment?: string } | null = null;
      await page.route('**/api/tasks/*/reject', async (route) => { rejected = route.request().postDataJSON(); await route.fulfill({ json: { ok: true } }); });
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-reject-why]');
      await page.fill('[data-reject-why]', 'not before the freeze ends');
      await page.press('[data-reject-why]', 'Enter');
      await page.waitForSelector('.toast.on >> text=rejected');
      expect(rejected).toMatchObject({ comment: 'not before the freeze ends' });
      await page.unroute('**/api/tasks/*/reject');
      await page.waitForSelector('[data-reject-why]', { state: 'detached' });
      await page.click('[data-needs-top] [data-sec=approvals] [data-approve]');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]', { state: 'detached', timeout: 10_000 }); // the SSE refresh redraws the inbox
      await page.goto(`http://127.0.0.1:${port}/#task/PLAT-7`);
      await page.waitForSelector('.pill.ok >> text=Done', { timeout: 10_000 });
      expect(await page.textContent('table')).toContain('approved by platform-lead');
      // the activity is a history in its own colour: newest on top, a dot by state, the older ones folded
      await page.waitForSelector('[data-history=task] .hi');
      expect(await page.locator('[data-history=task] > ol > .hi').count()).toBeLessThanOrEqual(8);
      // the earlier entries are put in the page only when the fold opens: open it, then the dots of all are there
      if (await page.locator('[data-history=task] [data-history-more]').count()) {
        await page.click('[data-history=task] [data-history-more] > summary');
        await page.waitForSelector('[data-history=task] [data-history-more] > ol > .hi');
      }
      expect(await page.$$eval('[data-history=task] .hi', (xs) => xs.map((x) => x.getAttribute('data-state')))).toContain('done');
      if (process.env.DOP_SHOTS) {
        for (const [w, theme] of [[1440, 'dark'], [1440, 'light'], [390, 'dark'], [390, 'light']] as const) {
          await page.setViewportSize({ width: w, height: 900 });
          await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
          await page.locator('[data-history=task]').screenshot({ path: join(process.env.DOP_SHOTS, `history-task-${w}-${theme === 'dark' ? 'dusk' : 'day'}.png`) }).catch(() => undefined); // a live redraw may swap it
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      }
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-task.png'), fullPage: true });

      // the overview pages: the day of the task, what comes back, the fleet
      // Day and Tasks are filters of Inbox → Jobs (owner 2026-12-22): the old links land there, the menu has neither
      await page.goto(`http://127.0.0.1:${port}/#day`);
      await page.waitForFunction(() => location.hash === '#inbox/jobs');
      await page.waitForSelector('[data-jobs-f=all][aria-pressed=true]');
      expect(await page.locator('nav a:has-text("Day"), nav a:has-text("Tasks")').count()).toBe(0);
      // the day hour by hour is Jobs → Timeline (History folded into Jobs, then a view of its own, owner 2026-12-25)
      await page.goto(`http://127.0.0.1:${port}/#inbox/jobs?view=timeline`);
      await page.waitForSelector('[data-jobs-view=timeline] [data-jobs-timeline]');
      await page.waitForSelector('[data-lane="PLAT-7"] .sg[data-kind=you]');
      expect(await page.locator('[data-lane="PLAT-7"] .mk.ok').count()).toBe(1);
      // 24 h (hourly bars) by default, 7 days (6-hourly), 30 days (daily); no 15 min or 1 h any more
      await page.waitForSelector('[data-range="24h"][aria-pressed=true]');
      expect(await page.getAttribute('[data-day-bars]', 'data-day-bars')).toBe('24');
      expect(await page.locator('[data-range="15m"], [data-range="1h"], [data-range="8h"]').count()).toBe(0);
      await page.click('[data-range="7d"]');
      await page.waitForSelector('[data-range="7d"][aria-pressed=true]');
      expect(await page.getAttribute('[data-day-bars]', 'data-day-bars')).toBe('28');
      await page.click('[data-range="30d"]');
      await page.waitForSelector('[data-day-bars="30"][data-bucket=day]');
      await page.waitForSelector('[data-lane="PLAT-7"]');
      expect(await page.locator('[data-day-bars] .bar:not(.z)').count()).toBeGreaterThan(0);
      // a range of before still answers, as 24 h
      // (through the page's own api(): it sends the session's token)
      type Api = (m: string, u: string) => Promise<{ range: string }>;
      expect(await page.evaluate(() => (globalThis as unknown as { api: Api }).api('GET', '/api/day?range=15m').then((r) => r.range))).toBe('24h');
      expect(await page.evaluate(() => (globalThis as unknown as { api: Api }).api('GET', '/api/day?range=90d').then(() => 'ok', (e: Error) => e.message))).toContain('24h, 7d or 30d');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-day.png'), fullPage: true });
      await page.goto(`http://127.0.0.1:${port}/#tasks`);
      await page.waitForFunction(() => location.hash === '#inbox/jobs');
      await page.waitForSelector('[data-jobs-f=all][aria-pressed=true]');
      await page.waitForSelector('[data-job-row="PLAT-7"]');
      await page.fill('[data-jobs-search]', 'no such task');
      await page.waitForSelector('[data-job-row="PLAT-7"]', { state: 'detached' });
      await page.fill('[data-jobs-search]', 'node group');
      await page.waitForSelector('[data-job-row="PLAT-7"]');
      await page.fill('[data-jobs-search]', '');
      await page.click('[data-job-row="PLAT-7"] .nti');
      await page.waitForSelector('[data-job-detail="PLAT-7"] [data-job-task]');
      await page.click('[data-job-task]');
      await page.waitForSelector('.pill.ok >> text=Done');
      expect(await page.getAttribute('nav a.on', 'href')).toBe('#inbox');
      // Improve became Knowledge → Patterns, then Fleet → Findings, now Inbox → Findings (owner 2026-12-26): the old addresses land there
      const H = () => page.evaluate(() => location.hash);
      await page.goto(`http://127.0.0.1:${port}/#improve`);
      await page.waitForSelector('[data-pattern-tiles]');
      expect(await H()).toBe('#inbox/findings');
      expect(await page.getAttribute('[data-itab="findings"]', 'aria-selected')).toBe('true');
      expect(await page.getAttribute('[data-fd-view="proposals"]', 'aria-selected')).toBe('true');
      expect(await page.getAttribute('nav a.on', 'href')).toBe('#inbox');
      expect(await page.locator('[data-knowledge-tab]').count()).toBe(0);
      expect(await page.locator('[data-fleet-tab="findings"]').count()).toBe(0);
      // the chat column beside it, as on the other Inbox tabs
      expect(await page.locator('.desk.withchat [data-chatpanel]').count()).toBe(1);
      // the old Knowledge → Patterns addresses, with their filter and a finding, land on Inbox → Findings
      // (a tag core knows: one it does not know is dropped from the address once the page is read)
      await page.goto(`http://127.0.0.1:${port}/#knowledge/patterns?group=theme&tag=theme%3Avpn+issues`);
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      expect(await page.textContent('[data-cloud-filter]')).toContain('Showing "vpn issues" only');
      expect(await H()).toBe('#inbox/findings?group=theme&tag=theme%3Avpn+issues');
      await page.goto(`http://127.0.0.1:${port}/#knowledge/patterns/approval-wait`);
      await page.waitForFunction(() => location.hash === '#inbox/findings/approval-wait');
      // the old Fleet → Findings addresses: the filter and the finding kept
      await page.goto(`http://127.0.0.1:${port}/#fleet/findings?group=theme&tag=theme%3Avpn+issues`);
      await page.waitForFunction(() => location.hash === '#inbox/findings?group=theme&tag=theme%3Avpn+issues');
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      expect(await page.textContent('[data-cloud-filter]')).toContain('Showing "vpn issues" only');
      await page.goto(`http://127.0.0.1:${port}/#fleet/findings/approval-wait`);
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"][data-linked]');
      expect(await H()).toBe('#inbox/findings/approval-wait');
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings`);
      // Proposals start folded (owner 2026-12-28): one row with the newest; opened by hand, it stays open
      await page.waitForSelector('[data-blk=proposals][data-open="0"] [data-fold-toggle=proposals][aria-expanded=false]');
      await page.click('[data-fold-toggle=proposals]');
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"]');
      expect(await page.$$eval('nav a', (xs) => xs.map((x) => x.getAttribute('href')))).not.toContain('#improve');
      // the tab's count: the open findings, as By problem counts them (none here: no operator finding)
      expect(await page.locator('[data-itab="findings"] [data-fd-count]').count()).toBe(1);
      // its tiles: the open proposals, the filed ones, the themes that come back, people's hours a month
      expect(await page.textContent('[data-pattern-tiles] [data-kpi="p-open"] .kv')).toBe(String(await page.locator('[data-findings] [data-finding]').count()));
      expect(await page.textContent('[data-pattern-tiles] [data-kpi="p-themes"] .kv')).toBe('5');
      expect(await page.textContent('[data-pattern-tiles] [data-kpi="p-hours"]')).toContain('a month');
      expect(await page.textContent('[data-finding="approval-wait"]')).toContain('~31.5 h a month (estimate)');
      // the sub-tabs with their counts; Recipes and tags is a sub-tab of its own
      expect(await page.$$eval('[data-fd-views] [data-fd-view]', (xs) => xs.map((x) => x.getAttribute('data-fd-view')))).toEqual(['proposals', 'filed', 'resolved', 'recipes']);
      expect(await page.textContent('[data-fd-view="proposals"] [data-fd-view-n]')).toBe(String(await page.locator('[data-findings] [data-finding]').count()));
      expect(await page.locator('[data-what="p6-terraform-change"]').count()).toBe(0);
      await page.click('[data-fd-view="recipes"]');
      await page.waitForSelector('[data-what="p6-terraform-change"]');
      expect(await H()).toBe('#inbox/findings?view=recipes');
      expect(await page.textContent('[data-what="p6-terraform-change"]')).toContain('h');
      expect(await page.isVisible('[data-blk=recipes-and-tags] [data-what="p6-terraform-change"]')).toBe(true);
      expect(await page.locator('[data-findings]').count()).toBe(0);
      // back: Proposals again
      await page.goBack();
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"]');
      expect(await H()).toBe('#inbox/findings');
      // By problem replaced the tag cloud (owner 2026-12-25): the flow scan's findings are problems of their own
      await page.waitForSelector('[data-blk=by-problem] [data-fd-rule="f:approval-wait"]');
      expect(await page.locator('[data-cloud] [data-tag]').count()).toBe(0);
      // a tag (a link of Recipes and tags, an old address) shows only its proposal; the filter is in the address: a
      // reload, a live redraw and back/forward keep it
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings?tag=approval-wait`);
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      expect(await page.isVisible('[data-findings] [data-finding="approval-wait"]')).toBe(true);
      expect(await page.isVisible('[data-findings] [data-finding="rework"]')).toBe(false);
      await page.reload();
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      expect(await page.isVisible('[data-findings] [data-finding="rework"]')).toBe(false);
      const redrawn = async () => {
        await page.evaluate(() => document.querySelector('[data-blk=by-problem]')!.setAttribute('data-old', ''));
        await page.evaluate('refresh(true)');
        await page.waitForSelector('[data-blk=by-problem]:not([data-old])');
      };
      await redrawn();
      expect(await page.isVisible('[data-findings] [data-finding="rework"]')).toBe(false);
      expect(await H()).toBe('#inbox/findings?tag=approval-wait');
      // a theme without a proposal says when it becomes one; "Show all" shows all again
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings?tag=theme%3Adns`);
      // the hash changes on the same page: wait for the new filter's words, not for the old filter still shown
      await page.waitForFunction(() => /no proposal yet/.test(document.querySelector('[data-cloud-filter]:not([hidden])')?.textContent || ''));
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"]', { state: 'hidden' });
      await page.click('[data-cloud-clear]');
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"]', { state: 'visible' });
      expect(await page.isHidden('[data-cloud-filter]')).toBe(true);
      expect(await H()).toBe('#inbox/findings');
      // a group (an operator's "Findings (N) →") narrows the proposals with it
      // the hash changes on the same page: wait for the redraw of the new filter, not one read of the old one
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings?group=theme`);
      await page.waitForFunction(() => /Showing 0 of \d+ proposals/.test(document.querySelector('[data-cloud-filter]:not([hidden])')?.textContent || ''));
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"]', { state: 'hidden' });
      await page.waitForSelector('[data-findings] [data-finding="rework"]', { state: 'hidden' });
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings?group=bottleneck`);
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"]', { state: 'visible' });
      await page.waitForSelector('[data-findings] [data-finding="rework"]', { state: 'visible' });
      // back/forward: another page and back lands on the filter it had; the old #improve keeps its filter too
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings?group=theme`);
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      await page.click('[data-itab="jobs"]');
      await page.waitForSelector('[data-itab="jobs"][aria-selected="true"]');
      await page.goBack();
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      expect(await H()).toBe('#inbox/findings?group=theme');
      await page.waitForSelector('[data-findings] [data-finding="rework"]', { state: 'hidden' });
      await page.goto(`http://127.0.0.1:${port}/#improve?group=bottleneck`);
      await page.waitForFunction(() => location.hash === '#inbox/findings?group=bottleneck');
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      await page.click('[data-cloud-clear]');
      // a bar or a row of a tag in Recipes and tags shows the open findings of that tag under the table, on the same
      // sub-tab (owner 2026-12-29); a playbook's has nothing to select
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings?view=recipes`);
      await page.waitForSelector('[data-improve-bar="vpn issues"]');
      expect(await page.getAttribute('[data-improve-tag="theme:vpn issues"]', 'href')).toBe('#inbox/findings?view=recipes&tag=theme%3Avpn+issues');
      expect(await page.locator('[data-improve-tag="theme:p6-terraform-change"]').count()).toBe(0);
      await page.click('[data-improve-bar="vpn issues"]');
      await page.waitForFunction(() => /Showing "vpn issues" only/.test(document.querySelector('[data-fd-tag-findings] [data-cloud-filter]')?.textContent || ''));
      expect(await page.isVisible('[data-blk=recipes-and-tags] [data-improve]')).toBe(true);
      expect(await page.isVisible('[data-findings] [data-finding="approval-wait"]')).toBe(false);
      expect(await H()).toBe('#inbox/findings?view=recipes&tag=theme%3Avpn+issues');
      await page.click('[data-cloud-clear]');
      await page.waitForSelector('[data-fd-tag-findings]', { state: 'detached' });
      expect(await H()).toBe('#inbox/findings?view=recipes');
      // a topic narrows the proposals too
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings?topic=other`);
      await page.waitForSelector('[data-cloud-filter]:not([hidden])');
      expect(await H()).toBe('#inbox/findings?topic=other');
      await page.click('[data-cloud-clear]');
      expect(await page.isVisible('[data-findings] [data-finding="rework"]')).toBe(true);
      expect(await page.isHidden('[data-cloud-filter]')).toBe(true);
      // the auto-filing rule: the example Policy has none, so the line says off and how to turn it on
      expect(await page.textContent('[data-autofile="none"]')).toContain('Auto-filing: off.');
      // the page is in blocks, each with its title and its own tone (the dot before the title): by problem, the proposals
      const accents = await page.$$eval('section.blk[data-blk]', (xs) => Object.fromEntries(xs.map((x) => [x.getAttribute('data-blk'), getComputedStyle(x.querySelector(':scope > .blkh')!, '::before').backgroundColor])));
      expect(Object.keys(accents)).toEqual(expect.arrayContaining(['by-problem', 'proposals']));
      expect(accents['by-problem']).not.toBe(accents.proposals);
      expect(await page.textContent('[data-blk=by-problem] .blkh')).toContain('By problem');
      expect(await page.textContent('[data-blk=proposals] .blkh')).toContain('Every open finding');
      expect(await page.isVisible('[data-blk=proposals] [data-findings] [data-finding="approval-wait"]')).toBe(true);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-improve.png'), fullPage: true });
      // Create ticket: the draft first, nothing filed; no tracker here, so the key of one filed by hand
      await page.click('[data-finding="approval-wait"] [data-ticket]');
      await page.waitForSelector('[data-draft] pre.draft');
      expect(await page.textContent('pre.draft')).toContain('Tickets: PLAT-1, PLAT-2');
      expect(await page.locator('[data-confirm]').count()).toBe(0);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-finding-draft.png'), fullPage: true });
      await page.fill('[data-ticket-key]', 'PLAT-99');
      await page.click('[data-record]');
      // filed: the card leaves Proposals for Filed, and its button is now "Ticket PLAT-99"
      await page.waitForSelector('[data-findings] [data-finding="approval-wait"]', { state: 'detached' });
      await page.waitForSelector('[data-fd-view="filed"] [data-fd-view-n="1"]');
      await page.click('[data-fd-view="filed"]');
      await page.waitForSelector('[data-filed] [data-finding="approval-wait"] [data-ticketed="PLAT-99"]');
      expect(await H()).toBe('#inbox/findings?view=filed');
      expect(await page.textContent('[data-filed] [data-finding="approval-wait"]')).toContain('Ticket PLAT-99');
      expect(await page.locator('[data-filed] [data-finding="approval-wait"] [data-ticket]').count()).toBe(0);
      // a live redraw keeps the sub-tab
      await page.evaluate('refresh(true)');
      await page.waitForTimeout(300);
      await page.waitForSelector('[data-filed] [data-finding="approval-wait"]');
      expect(await page.getAttribute('[data-fd-view="filed"]', 'aria-selected')).toBe('true');
      await page.click('[data-fd-view="proposals"]');
      await page.waitForSelector('[data-findings] [data-finding="rework"]');
      // Mute (SPEC §5.11.5): a reason, how long; it leaves Proposals for the Muted fold, and Unmute brings it back
      await page.click('[data-finding="rework"] [data-fa-mute]');
      await page.click('[data-mute-go]');
      expect(await page.textContent('[data-mute-form] .ferr')).toContain('Say why');
      await page.fill('[data-mute-reason]', 'a known rework, planned for January');
      await page.click('[data-mute-form] [data-mute-for="30d"]');
      await page.click('[data-mute-go]');
      await page.waitForSelector('[data-findings] [data-finding="rework"]', { state: 'detached' });
      await openFold(page, '[data-muted-fold=patterns]');
      expect(await page.textContent('[data-muted-fold=patterns] [data-muted="rework"]')).toMatch(/muted by platform-lead .* · until \d{4}-\d\d-\d\d · “a known rework, planned for January”/);
      // a link to a muted finding says where it is and opens the fold
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings/rework`);
      await page.waitForSelector('[data-fd-muted-key="rework"]');
      expect(await page.getAttribute('[data-muted-fold=patterns]', 'open')).not.toBeNull();
      await page.click('[data-muted-fold=patterns] [data-muted="rework"] [data-unmute]');
      await page.waitForSelector('[data-findings] [data-finding="rework"]');
      await page.click('[data-scan]');
      await page.waitForSelector('.toast.on >> text=Scanned');
      // a deep link of a filed ticket, old and new: the page opens on the Filed sub-tab with that finding marked
      for (const old of ['#improve/approval-wait', '#fleet/findings/approval-wait', '#inbox/findings/approval-wait']) {
        await page.goto(`http://127.0.0.1:${port}/#inbox/jobs`);
        await page.waitForSelector('[data-itab="jobs"][aria-selected="true"]');
        await page.goto(`http://127.0.0.1:${port}/${old}`);
        await page.waitForSelector('[data-filed] [data-finding="approval-wait"][data-linked]');
        expect(await H(), old).toBe('#inbox/findings/approval-wait?view=filed');
        expect(await page.getAttribute('[data-fd-view="filed"]', 'aria-selected')).toBe('true');
      }
      // a finding that is gone, old and new address: the list with a plain note, never an error
      for (const gone of ['#fleet/findings/alert%3Anone', '#inbox/findings/alert%3Anone']) {
        await page.goto(`http://127.0.0.1:${port}/#inbox/jobs`);
        await page.waitForSelector('[data-itab="jobs"][aria-selected="true"]');
        await page.goto(`http://127.0.0.1:${port}/${gone}`);
        await page.waitForSelector('[data-fd-gone-key="alert:none"]');
        expect(await page.textContent('[data-fd-gone-key]')).toContain('This finding is no longer open');
        expect(await page.locator('[data-linked]').count()).toBe(0);
        expect(await page.locator('main .kill').count()).toBe(0);
        await page.waitForSelector('[data-findings] [data-finding]');
      }
      // a theme key (the themes that come back, an old filed-ticket link): a theme that is a finding opens with its card
      // marked; one that is no finding (no proposal yet) opens the proposals filtered by its tag
      for (const th of ['#fleet/findings/theme%3Avpn%20issues', '#inbox/findings/theme%3Avpn%20issues']) {
        await page.goto(`http://127.0.0.1:${port}/#inbox/jobs`);
        await page.waitForSelector('[data-itab="jobs"][aria-selected="true"]');
        await page.goto(`http://127.0.0.1:${port}/${th}`);
        await page.waitForSelector('[data-finding="theme:vpn issues"][data-linked]');
        expect(await page.locator('main .kill').count()).toBe(0);
      }
      for (const th of ['#fleet/findings/theme%3Adns', '#inbox/findings/theme%3Adns']) {
        await page.goto(`http://127.0.0.1:${port}/#inbox/jobs`);
        await page.waitForSelector('[data-itab="jobs"][aria-selected="true"]');
        await page.goto(`http://127.0.0.1:${port}/${th}`);
        await page.waitForFunction(() => location.hash === '#inbox/findings?tag=theme%3Adns');
        await page.waitForFunction(() => /no proposal yet/.test(document.querySelector('[data-cloud-filter]:not([hidden])')?.textContent || ''));
        expect(await page.locator('main .kill').count()).toBe(0);
      }
      // a theme core does not know (gone from the window): the plain note, no crash
      await page.goto(`http://127.0.0.1:${port}/#fleet/findings/theme%3Aterraform%20change`);
      await page.waitForSelector('[data-fd-gone-key="theme:terraform change"]');
      expect(await page.locator('main .kill').count()).toBe(0);
      // an answer of core that cannot be read (null) is an empty list with a note, never "Cannot read properties of null"
      await page.route('**/api/findings?status=resolved', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: 'null' }));
      await page.goto(`http://127.0.0.1:${port}/#inbox/jobs`);
      await page.waitForSelector('[data-itab="jobs"][aria-selected="true"]');
      await page.goto(`http://127.0.0.1:${port}/#fleet/findings/theme%3Aterraform%20change`);
      await page.waitForSelector('[data-fd-load-err]');
      expect(await page.locator('main .kill').count()).toBe(0);
      expect(await page.textContent('main')).not.toContain('Cannot read properties');
      await page.unroute('**/api/findings?status=resolved');
      // devops-operator's own agents are in Settings (the Agents shelf), not in Fleet
      await page.goto(`http://127.0.0.1:${port}/#settings/components`);
      await page.waitForSelector('[data-agent-shelf] [data-agent-card="terraform-specialist"]');
      expect(await page.getAttribute('[data-agent-card="terraform-specialist"] [data-agent-open]', 'href')).toBe('#settings/ai/agents/terraform-specialist');
      // Fleet is gone (owner 2026-12-26): #fleet lands on Settings → Infrastructure → Servers & clusters, one row a place
      await page.goto(`http://127.0.0.1:${port}/#fleet`);
      await page.waitForSelector('[data-infra-table=places]');
      expect(new URL(page.url()).hash).toBe('#settings/infrastructure/servers');
      expect(await page.locator('.top nav a[href="#fleet"]').count()).toBe(0);
      expect(await page.locator('[data-fleet-map], [data-fleet-summary]').count()).toBe(0);
      // the cluster it knows of but cannot read: its row, read-only access; its name opens its Status tab, which says why
      await page.waitForSelector('[data-place="cluster:eks-staging"]');
      expect(await page.getAttribute('[data-place="cluster:eks-staging"] [data-access]', 'data-access')).toBe('k8s:read-only');
      expect(await page.getAttribute('[data-place="cluster:eks-staging"] [data-place-link]', 'href')).toBe('#knowledge/node/cluster/eks-staging?tab=status');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-servers.png'), fullPage: true });
      await page.click('[data-place="cluster:eks-staging"] [data-place-link]');
      await page.waitForSelector('[data-knode-panel=status] [data-cluster-page=eks-staging] .od-banner');
      expect(await page.textContent('[data-cluster-page=eks-staging] .od-banner')).toContain('does not read other clusters yet');
      expect(await page.getAttribute('[data-knode-tab=status]', 'aria-selected')).toBe('true');
      // Settings → Infrastructure → Operators is the operators' one home (owner 2026-12-22, 2026-12-26): tiles and their details; the DevOps details have
      // one line on the watches that links to the Pollers pages
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile="skt-staging"]');
      await page.click('[data-op-open="devops"]');
      await page.waitForSelector('[data-op-drawer].open [data-watches-link]');
      expect(await page.textContent('[data-op-drawer] [data-watches-link]')).toContain('1 watch waiting');
      expect(await page.getAttribute('[data-op-drawer] [data-watches-link] a', 'href')).toBe('#connections/reads/pollers');
      expect(await page.locator('table[data-watches]').count()).toBe(0);
      await page.keyboard.press('Escape');
      // Sources shows no operator unless one fails (owner 2026-12-22)
      await page.goto(`http://127.0.0.1:${port}/#sources`);
      await page.waitForSelector('#systems');
      expect(await page.locator('[data-op-tile], [data-jobs-line], [data-feed-summary]').count()).toBe(0);
      for (const a of await page.$$eval('[data-ops-failing] [data-op-failing]', (xs) => xs.map((x) => [x.getAttribute('data-op-failing'), x.getAttribute('href')])))
        expect(a[1]).toBe(`#settings/infrastructure/operators/${a[0]}`);
      // the old addresses: #fleet/<source> and #fleet/devops open that operator's details on the Operators tab
      await page.goto(`http://127.0.0.1:${port}/#fleet/skt-staging`);
      await page.waitForSelector('[data-op-drawer].open');
      expect(await page.textContent('#opd-title')).toBe('skt-staging');
      expect(await page.locator('[data-set-item="infrastructure/operators"][aria-current=page]').count()).toBe(1);
      expect(await page.locator('[data-op-tile="skt-staging"].cur').count()).toBe(1);
      expect(await page.locator('[data-agents]').count()).toBe(0);
      await page.keyboard.press('Escape');
      await page.goto(`http://127.0.0.1:${port}/#fleet/devops`);
      await page.waitForSelector('[data-op-drawer].open [data-opd=now]');
      expect(await page.locator('[data-fleet-map]').count()).toBe(0);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => location.hash === '#settings/infrastructure/operators');
      expect(await page.locator('[data-op-tile].cur').count()).toBe(0);
      expect(await page.locator('[data-op-tile]').count()).toBeGreaterThan(1);
      // a slow page that finishes after a faster one never stays on screen: Operators answers late, Knowledge was asked for after it
      await page.route('**/api/fleet', async (r) => { await new Promise((ok) => setTimeout(ok, 1500)); await r.continue(); });
      await page.evaluate(() => { location.hash = '#settings/infrastructure/operators/devops'; });
      await page.evaluate(() => { location.hash = '#knowledge'; });
      await page.waitForSelector('[data-knowledge-tab]');
      await page.waitForTimeout(2500);
      expect(await page.locator('[data-knowledge-tab]').count()).toBeGreaterThan(0);
      await page.unroute('**/api/fleet');
      await page.goto(`http://127.0.0.1:${port}/#inbox/findings`);
      await page.waitForSelector('[data-pattern-tiles]');
      expect(await page.isVisible('[data-pattern-tiles]')).toBe(true);
      // where the AI tokens went: every stage of PLAT-7, and nothing from Slack
      // the AI tokens are a tab of Settings; the old address still leads there
      await page.goto(`http://127.0.0.1:${port}/#usage`);
      await page.waitForSelector('[data-settings-tab=tokens].on');
      expect(page.url()).toContain('#settings/finance/spend');
      // Settings (and its Infrastructure pages, Fleet until 2026-12-26): the page's title on top, its sidebar under it, one title only
      const order = () => page.evaluate(() => { const m = document.querySelector('[role=tablist], [data-settings-side]')!; const t = [...document.querySelectorAll('h1')]; return { titles: t.map((x) => x.textContent), before: !!t[0] && !!(t[0].compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING) }; });
      expect(await order()).toEqual({ titles: ['Settings'], before: true });
      await page.goto(`http://127.0.0.1:${port}/#fleet/servers`);
      await page.waitForSelector('[data-set-item="infrastructure/servers"][aria-current=page]');
      expect(await order()).toEqual({ titles: ['Settings'], before: true });
      await page.goto(`http://127.0.0.1:${port}/#settings/tokens`);
      await page.waitForSelector('[data-settings-tab=tokens].on');
      expect(await page.locator('nav a:has-text("Tokens")').count()).toBe(0);
      await page.waitForSelector('[data-stage="triage"]');
      expect(await page.textContent('[data-stage="work"]')).toContain('Doing the work');
      expect(await page.textContent('main')).toContain('No Slack message was read.');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-usage.png'), fullPage: true });
      // Pollers: every code-only component of this profile, with what it did today
      // Pollers is a tab of Connections → What dop reads (owner 2026-12-29); the old addresses lead there
      await page.goto(`http://127.0.0.1:${port}/#pollers`);
      await page.waitForSelector('[data-reads-tab=pollers].on');
      expect(page.url()).toContain('#connections/reads/pollers');
      expect(await page.locator('.top nav a:has-text("Pollers")').count()).toBe(0);
      await page.waitForSelector('[data-pollers] [data-poller="intake:jira:platform-jira"]');
      expect(page.url()).toContain('#connections/reads/pollers');
      const jira = page.locator('[data-poller="intake:jira:platform-jira"]');
      expect(await jira.locator('[data-read]').getAttribute('data-read')).toBe('4');
      expect(await jira.locator('[data-code]').getAttribute('data-code')).toBe('3');
      expect(await jira.locator('[data-model]').getAttribute('data-model')).toBe('1');
      expect(await jira.locator('[data-saved]').getAttribute('data-saved')).toBe('3900');   // 1 look × 1500 + 3 tickets × 800
      expect(await jira.locator('[data-state]').getAttribute('data-state')).toBe('off');    // no connection in this test
      expect(await jira.locator('td:first-child .muted a').getAttribute('href')).toBe('#config/Intake/platform-jira/shared');
      for (const id of ['comments:jira:platform-jira', 'slack:devops-slack', 'watch:github-checks', 'watch:jira-status', 'source:skt-staging', 'source:subnet-aws-org', 'source:alert-prom-staging', 'scan:flow']) {
        expect(await page.locator(`[data-poller="${id}"]`).count(), id).toBe(1);
      }
      // the scan clicked in Improve above read the five tickets of this profile: PLAT-7 and the four finished ones
      // made for the tag cloud (VPN-1..3, DNS-1); one scan, one report
      expect(await page.locator('[data-poller="scan:flow"] [data-code]').getAttribute('data-code')).toBe('5');
      expect(await page.getAttribute('[data-pollers-total]', 'data-code')).toBe('8');
      // 3900 + 1 look × 1500 + 5 tickets × 120
      expect(await page.textContent('[data-pollers-total]')).toContain('Today: 8 items handled by code, 1 handed to the model, ~6.0k tokens saved (estimate)');
      expect(await page.textContent('[data-estimates]')).toContain('ticket 800');
      // charts of all pollers, 14 days by default: four of them, the split of the Jira look among them
      expect(await page.locator('[data-charts] [data-chart]').count()).toBe(4);
      expect(Number(await page.getAttribute('[data-chart="split"]', 'data-total'))).toBeGreaterThanOrEqual(5);
      expect(await page.locator('[data-chart="split"] .hit').count()).toBe(14);
      expect(await page.locator('[data-chart="split"] svg title').textContent()).toBe('Settled by code or handed to the model');
      // numbers on keyboard focus of today's bar
      await page.locator('[data-chart="split"] .hit').last().focus();
      expect(await page.textContent('[data-chart="split"] .ctip.on')).toMatch(/by code: \d+/);
      expect(await jira.locator('[data-trend] svg').getAttribute('aria-label')).toContain('last 14 d');
      // the watch that waits is listed with a link to its kind
      expect(await page.textContent('table[data-watches]')).toContain('PLAT-7');
      expect(await page.textContent('table[data-watches]')).toContain('CI on acme/infra PR 812');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-pollers.png'), fullPage: true });
      // 24 hours: one bar per hour
      await page.click('[data-pollrange="24h"]');
      await page.waitForFunction(() => document.querySelectorAll('[data-chart="split"] .hit').length === 24);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-pollers-24h.png'), fullPage: true });
      // a component's page: what it does, the calls it makes, its charts and its last runs
      await jira.locator('[data-detail]').click();
      await page.waitForSelector('[data-poller-page="intake:jira:platform-jira"]');
      expect(page.url()).toContain(`#connections/reads/pollers/${encodeURIComponent('intake:jira:platform-jira')}`);
      expect(await page.textContent('[data-does]')).toContain('Why it saves tokens');
      expect(await page.textContent('table[data-calls]')).toContain('/rest/api/3/search/jql');
      expect(await page.getAttribute('[data-settings] a', 'href')).toBe('#config/Intake/platform-jira/shared');
      expect(await page.locator('[data-charts] [data-chart]').count()).toBe(4);
      expect(await page.locator('table[data-runs] [data-run="ok"]').count()).toBe(1);
      expect(await page.textContent('table[data-runs]')).toContain('420 ms');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-poller-jira.png'), fullPage: true });
      // a watch kind: its calls and the waits now
      await page.goto(`http://127.0.0.1:${port}/#pollers/${encodeURIComponent('watch:github-checks')}`);
      await page.waitForSelector('[data-poller-page="watch:github-checks"]');
      expect(await page.textContent('table[data-calls]')).toContain('/repos/{owner}/{repo}/commits/{sha}/check-runs');
      expect(await page.textContent('table[data-watches]')).toContain('PLAT-7');
      expect(await page.textContent('[data-ended]')).toContain('None has ended yet.');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-poller-watch.png'), fullPage: true });
      await page.click('[data-pollrange="14d"]');
      // the kill switch: a small "Stop everything" in the top bar of every page, not a block at the foot of the Inbox
      for (const hash of ['#inbox', '#inbox/history', '#sources', '#settings/infrastructure/servers', '#knowledge', '#inbox/findings', '#settings', '#settings/health', '#task/PLAT-7']) {
        await page.goto(`http://127.0.0.1:${port}/${hash}`);
        await page.waitForSelector('.top [data-kill-open]');
        expect(await page.isVisible('.top [data-kill-open]'), hash).toBe(true);
        expect(await page.textContent('.top [data-kill-open]'), hash).toBe('Stop everything');
      }
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.waitForSelector('[data-sources-strip]');
      expect(await page.locator('main h2:has-text("Kill switch"), main button:has-text("Stop everything in this workspace")').count()).toBe(0);
      // by keyboard: the stop before the person's menu; Enter opens the dialog, the reason is needed, Escape closes it
      await page.focus('[data-user-menu] .um-btn');
      await page.keyboard.press('Shift+Tab');
      expect(await page.evaluate(() => document.activeElement!.hasAttribute('data-kill-open'))).toBe(true);
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[data-kill-dialog][open]');
      expect(await page.evaluate(() => document.activeElement!.hasAttribute('data-kill-reason'))).toBe(true);
      expect(await page.isDisabled('[data-kill-confirm]')).toBe(true);
      await page.keyboard.press('Escape');
      await page.waitForSelector('dialog[data-kill-dialog]', { state: 'detached' });
      expect(await page.evaluate(() => document.activeElement!.hasAttribute('data-kill-open'))).toBe(true);
      // on with a reason: the banner on every page says why and has Turn off; the button is gone while it is on
      await page.click('[data-kill-open]');
      await page.fill('[data-kill-reason]', 'a deploy goes wrong');
      await page.click('[data-kill-confirm]');
      await page.waitForSelector('[data-killed]');
      expect(await page.textContent('[data-killed]')).toContain('a deploy goes wrong');
      expect(await page.locator('[data-kill-open]').count()).toBe(0);
      await page.goto(`http://127.0.0.1:${port}/#sources`);
      await page.waitForSelector('[data-killed] [data-kill-off]');
      await page.click('[data-kill-off]');
      await page.waitForSelector('[data-killed]', { state: 'detached' });
      await page.waitForSelector('.top [data-kill-open]');

      // Settings → Operators: every operator has a Source here, so none is offered; off with why, Undo, and a never-on connection that waits for a second person
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=skt-staging]');
      expect(await page.locator('[data-all-connected]').count()).toBe(0);
      expect(await page.locator('[data-offer]').count()).toBe(0);
      expect(await page.locator('[data-connect]').count()).toBe(0);   // this test runs in no cluster
      // a source's switch is in its details (the drawer of its tile)
      await page.click('[data-op-open=skt-staging]');
      const skt = page.locator('[data-op-drawer] [data-op="Source/skt-staging"]');
      await skt.locator('input').fill('not needed in staging');
      await skt.locator('button[data-sw]').click();
      await page.waitForSelector('[data-op-drawer] [data-op="Source/skt-staging"][data-switch=off]');
      expect(['paused', 'never']).toContain(await skt.getAttribute('data-feed-state'));
      expect(await skt.textContent()).toContain('switched by platform-lead');
      expect(await skt.textContent()).toContain('not needed in staging');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-sources.png'), fullPage: true });
      await page.click('.toast.on button:has-text("Undo")');
      await page.waitForSelector('[data-op-drawer] [data-op="Source/skt-staging"][data-switch=on]');
      await page.keyboard.press('Escape');
      await page.click('[data-op-open=alert-prom-staging]');
      await page.locator('[data-op-drawer] [data-op="Source/alert-prom-staging"] button[data-sw]').click();
      await page.waitForSelector('[data-op="Source/alert-prom-staging"] .pend');
      expect(await page.textContent('[data-op="Source/alert-prom-staging"] .pend')).toContain('you cannot approve your own change');
      expect(await page.getAttribute('[data-op="Source/alert-prom-staging"]', 'data-feed-state')).toBe('never');
      // what waits for approval is in the Inbox (Needs you); the rules page points there; auto-filing has its own item
      await page.goto(`http://127.0.0.1:${port}/#settings/access/rules`);
      await page.waitForSelector('[data-waits-link] a[href="#inbox/config"]');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-settings.png'), fullPage: true });
      await page.click('[data-waits-link] a');
      await page.waitForSelector('[data-needs-top] [data-sec=config]');
      expect(await page.textContent('[data-needs-top] [data-sec=config]')).toContain('alert-prom-staging');
      await page.goto(`http://127.0.0.1:${port}/#settings/ai/findings-tickets`);
      expect(await page.textContent('[data-ft-state]')).toContain('Off: findings only show in the Inbox');
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/alert-prom-staging`);
      await page.waitForSelector('[data-op="Source/alert-prom-staging"] .pend');

      // the second person signs in with a one-time code (the Code tab opens first once there are users)
      const boris = /secret=([A-Z2-7]+)/.exec((await cli('api', 'user', 'add', 'boris', '--roles', 'platform-lead', ...common)).out)![1]!;
      const other = await (await b.newContext()).newPage();
      other.on('pageerror', (e) => errors.push(e.message));
      await other.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/alert-prom-staging`);
      await other.waitForSelector('[data-login=code].pri');
      await other.fill('input[aria-label="Name"]', 'boris');
      await other.fill('input[aria-label="Code"]', '000000');
      await other.click('button:has-text("Sign in")');
      await other.waitForSelector('.login .err >> text=wrong name or code');
      await other.fill('input[aria-label="Code"]', totp(boris, stepAt(Date.now())));
      await other.click('button:has-text("Sign in")');
      await other.locator('[data-op="Source/alert-prom-staging"] .pend button.pri').click();
      await other.waitForSelector('[data-op="Source/alert-prom-staging"][data-switch=on]');
      await page.waitForSelector('[data-op="Source/alert-prom-staging"][data-switch=on]', { timeout: 10_000 }); // live on the first page too

      // the resource editor: a recipe (Playbook) through the form, opened from its agent's page, in force at once
      await page.goto(`http://127.0.0.1:${port}/#settings/ai/agents/terraform-specialist?recipe=p6-terraform-change`);
      await page.click('[data-recipe="p6-terraform-change"][open] [data-recipe-edit]');
      await page.waitForSelector('[data-check=unchanged]');
      await page.fill('input[data-field=title]', 'Terraform change, reviewed');
      await page.waitForSelector('[data-tier=now]');
      expect(await page.textContent('#edcheck')).toContain('spec.title changed');
      await page.fill('#edwhy', 'clearer title');
      await page.click('#edsave');
      await page.waitForSelector('text=clearer title');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-editor.png'), fullPage: true });

      // an agent that gets apply, in YAML: W1, approved by the second person in their inbox
      await page.goto(`http://127.0.0.1:${port}/#settings/components`);
      await page.click('[data-agent-card="terraform-specialist"]');
      await page.click('[data-agent-edit]');
      await page.waitForSelector('[data-check=unchanged]');
      await page.click('[data-tab=yaml]');
      await page.evaluate(() => {
        const ta = document.getElementById('edyaml') as HTMLTextAreaElement;
        ta.value = ta.value.replace(/allow:\n(\s+)- fmt/, 'allow:\n$1- apply\n$1- fmt');
        ta.dispatchEvent(new Event('input'));
      });
      await page.waitForSelector('[data-tier=W1]');
      expect(await page.textContent('#edcheck')).toContain('terraform-specialist gets apply on terraform-cli');
      await page.click('#edsave');
      await page.waitForSelector('.toast.on >> text=waits for a second person');
      await other.goto(`http://127.0.0.1:${port}/#inbox`);
      await needsTab(other);
      await other.waitForSelector('[data-needs-top] [data-sec=config]');
      if (process.env.DOP_SHOTS) await other.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-proposal.png'), fullPage: true });
      await other.click('[data-needs-top] [data-sec=config] [data-proposal-approve]');
      await other.waitForSelector('.toast.on >> text=is in force');

      // delete a source nobody uses from its settings (opened on Sources), then restore it from Settings
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/subnet-aws-org`);
      await page.click('[data-op-drawer] [data-res="Source/subnet-aws-org"]');
      await page.waitForSelector('[data-check=unchanged]');
      await page.click('#eddelete');
      await page.waitForSelector('[data-deleted-page="Source/subnet-aws-org"] ~ [data-deleted="Source/subnet-aws-org"]');   // its own page: deleted, with Restore
      await page.click('[data-restore="Source/subnet-aws-org"]');
      await page.waitForSelector('[data-deleted="Source/subnet-aws-org"]', { state: 'detached' });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/subnet-aws-org`);
      await page.waitForSelector('[data-op-drawer] [data-feed="Source/subnet-aws-org"] [data-res="Source/subnet-aws-org"]', { state: 'attached' });
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      ac.abort();
    }
  }, 60_000);

  it('sign in, workers: Settings → Workers lists the running one, its screen gets live lines (redacted), the task page has it, history after the end', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-wk-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'node group resized (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    await cli('task', 'new', 'PLAT-7', 'Resize staging node group', ...common);
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    // what a worker writes while the page is open: through the same session log core uses, on a second connection to the file
    const SECRET = 'ghp\x5f0123456789abcdefghijklmnopqrstuvwxyzAB';
    const st = openProfileState(join(dir, 'data'), 'acme');
    const screen = new SessionLog({ store: st, workspace: 'acme', redact: makeRedactor(), flushMs: 10 });
    const b = await chromium.launch();
    const errors: string[] = [];
    const shot = async (page: { screenshot(o: object): Promise<unknown> }, name: string) => { if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, `${name}.png`), fullPage: true }); };
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401)/.test(m.text())) errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]');   // the plan step ran, the apply waits: its session runs on
      // Settings → Infrastructure → Workers (Fleet → Workers until 2026-12-26; Sources has no Workers link since 2026-12-22)
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/workers`);
      await page.waitForSelector('[data-set-item="infrastructure/workers"][aria-current=page]');
      await page.waitForSelector('[data-workers] [data-worker="PLAT-7"]');
      expect(await page.textContent('[data-workers] [data-worker="PLAT-7"]')).toContain('step plan');
      expect(await page.textContent('[data-workers] [data-worker="PLAT-7"]')).toContain('terraform-specialist');
      await shot(page, 'workers');
      await page.click('[data-workers] [data-worker="PLAT-7"]');
      await page.waitForSelector('[data-screen="PLAT-7"][data-loaded] .ln.step.start');
      expect(await page.textContent('[data-screen-status]')).toContain('live');
      // a command runs in the worker now: its line, then its output as it comes, then its exit code
      const c = screen.command('PLAT-7', 'plan', { argv: ['terraform', 'plan', '-no-color'], by: 'agent', dir: 'repo' });
      await page.waitForSelector('[data-screen="PLAT-7"] .ln.cmd:has-text("terraform plan -no-color")');
      c.out('stdout', `Refreshing state...\nusing token ${SECRET}\n${Array.from({ length: 120 }, (_, i) => `  # aws_eks_node_group.main[${i}] will be updated in-place`).join('\n')}\n`);
      await page.waitForSelector('[data-screen="PLAT-7"] .ln.out:has-text("Refreshing state")');
      c.out('stderr', 'Warning: deprecated attribute\n');
      c.end({ code: 0, ms: 4200 });
      await page.waitForSelector('[data-screen="PLAT-7"] .ln.exit.ok:has-text("exit 0")');
      expect(await page.textContent('[data-screen="PLAT-7"]')).not.toContain(SECRET);
      expect(await page.textContent('[data-screen="PLAT-7"] .ln.out.err')).toContain('deprecated');
      screen.text('PLAT-7', 'plan', 'The plan changes one node group.');
      screen.toolCall('PLAT-7', 'plan', 'read_file', { path: 'repo/main.tf' });
      await page.waitForSelector('[data-screen="PLAT-7"] .ln.tool:has-text("read_file")');
      expect(await page.isVisible('[data-screen="PLAT-7"] .ln.text:has-text("one node group")')).toBe(true);
      // search narrows the lines, the step filter too; nothing can be typed into the worker
      await page.fill('[data-screen-search]', 'refreshing');
      expect(await page.textContent('[data-screen-count]')).toMatch(/^1 line shown of/);
      await page.fill('[data-screen-search]', '');
      expect(await page.locator('[data-screen="PLAT-7"] textarea').count()).toBe(0);
      await shot(page, 'worker-screen');
      // scrolling up pauses the follow; jump to the end follows again
      await page.evaluate(() => { const s = document.querySelector('[data-screen-log]')!; s.scrollTop = 0; s.dispatchEvent(new Event('scroll')); });
      await page.waitForSelector('[data-screen-follow][aria-pressed=false]');
      // the task's page has the same screen
      await page.goto(`http://127.0.0.1:${port}/#task/PLAT-7`);
      await page.waitForSelector('h2[data-sec=session]');
      await page.waitForSelector('[data-screen="PLAT-7"] .ln.cmd');
      await shot(page, 'task-session');
      // on a phone
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/workers/PLAT-7`);
      await page.waitForSelector('[data-screen="PLAT-7"][data-loaded] .ln.cmd');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(page, 'worker-screen-390');
      await page.setViewportSize({ width: 1280, height: 900 });
      // approved, the task ends: its session goes to the history
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]');
      await page.click('[data-needs-top] [data-sec=approvals] [data-approve]');
      await page.goto(`http://127.0.0.1:${port}/#task/PLAT-7`);
      await page.waitForSelector('.pill.ok >> text=Done', { timeout: 10_000 });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/workers`);
      await page.waitForSelector('[data-sessions] [data-worker="PLAT-7"]');
      expect(await page.locator('[data-workers] [data-worker="PLAT-7"]').count()).toBe(0);
      expect(await page.textContent('[data-sessions] [data-worker="PLAT-7"]')).toContain('Done');
      await shot(page, 'workers-history');
      await page.click('[data-sessions] [data-worker="PLAT-7"]');
      await page.waitForSelector('[data-screen="PLAT-7"][data-loaded] .ln.exit.ok');
      expect(await page.textContent('[data-screen-status]')).toContain('ended');
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); st.close(); }
  }, 90_000);

  it('sign in to Setup and Sources: plain questions in order, the feeds on Sources with their state, only operators not connected are offered, each group says why it is there', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-setup-'));
    // skt and alert are connected here, subnet is not
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const src = readFileSync(join(agents, 'sources.yaml'), 'utf8');
    writeFileSync(join(agents, 'sources.yaml'), src.replace(/---\napiVersion: (?:dop\.hypersurgery\.dev|devops-operator)\/v1alpha1\nkind: Source\nmetadata: \{ name: subnet-aws-org[\s\S]*?\n---\n/, '---\n'));
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#settings`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // Settings starts with its groups: the sidebar and every group with its items as cards
      await page.waitForSelector('[data-set-over]');
      expect(await page.$$eval('[data-set-group]', (xs) => xs.map((x) => x.getAttribute('data-set-group')))).toEqual(['access', 'infrastructure', 'finance', 'ai', 'workspace']);
      // Connections (the top bar) and Appearance (the person's menu) are found by the search only (owner 2026-12-29)
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual([
        'access/people', 'access/rules', 'access/tokens',
        'infrastructure/operators', 'infrastructure/servers', 'infrastructure/workers',
        'infrastructure/health', 'infrastructure/hyperhands',
        'finance/spend', 'ai/agents', 'ai/models', 'ai/knowledge', 'ai/findings-tickets',
        'workspace/profiles', 'workspace/deleted']);
      expect(await page.locator('[data-set-over] [data-set-card]').count()).toBe(15);
      // the stored connections are Connections → All sign-ins → Stored by dop (owner 2026-12-28): the old address lands there
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/connections`);
      await page.waitForFunction(() => location.hash === '#connections/sign-ins/stored');
      await page.waitForSelector('[data-sign-group=stored]');
      expect(await page.getAttribute('[data-cred-filter=stored]', 'aria-pressed')).toBe('true');
      expect(await page.getAttribute('nav a.on', 'href')).toBe('#connections');
      await page.goto(`http://127.0.0.1:${port}/#settings`);
      await page.waitForSelector('[data-set-over]');
      // a group's page: its intro and its items (Rules & approvals is in Access since Changes folded away; the old
      // Security address lands there); nothing waits for approval, so the rules page has no line for it
      await page.click('[data-set-group=infrastructure] .sg-gl');
      await page.waitForSelector('[data-set-intro=infrastructure]');
      expect(await page.$$eval('.sg-main [data-set-card]', (xs) => xs.map((x) => x.getAttribute('data-set-card')))).toEqual(['infrastructure/operators', 'infrastructure/servers', 'infrastructure/workers', 'infrastructure/health', 'infrastructure/hyperhands']);
      await page.goto(`http://127.0.0.1:${port}/#settings/security`);
      await page.waitForURL(/#settings\/access\/rules$/);
      await page.waitForSelector('[data-q=rules]');
      expect(await page.locator('[data-waits-link]').count()).toBe(0);
      expect(await page.locator('[data-q] > .blkh > h2').count()).toBe(1);
      // a group of one item opens it
      await page.goto(`http://127.0.0.1:${port}/#settings/finance`);
      await page.waitForURL(/#settings\/finance\/spend$/);
      // the address changes before its page is drawn; the first draw of a new address does not keep the focus, so the
      // keyboard check below starts once the spend page is on screen
      await page.waitForSelector('[data-settings-side] [data-set-item="finance/spend"][aria-current=page]');
      // the menu: what needs you, then where the data comes from; Settings holds configuration only
      expect(await page.$$eval('nav a', (xs) => xs.map((x) => x.textContent!.replace(/\d+$/, '').trim()))).toEqual(['Inbox', 'Connections', 'Knowledge', 'Settings']);

      // Connections: by keyboard from the menu (the second item after the brand's links); What dop reads is its view
      await page.focus('nav a[href="#inbox"]');
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement!.getAttribute('href'))).toBe('#connections');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-cn-systems]');
      await page.click('[data-cn-view=reads]');
      await page.waitForSelector('[data-blk=services] [data-feed]');
      expect(await page.getAttribute('nav a.on', 'href')).toBe('#connections');
      // every intake is one feed row with a state, the last look and today's events; the operators are on Settings → Operators
      // (owner 2026-12-22: one home), Sources names them in one line
      const feedRows = await page.$$eval('[data-feed]', (xs) => xs.map((x) => [x.getAttribute('data-feed'), x.getAttribute('data-feed-state')]));
      const feeds = feedRows;
      expect(feeds.map(([f]) => f).sort()).toEqual(['Intake/devops-slack', 'Intake/platform-jira']);
      expect(await page.locator('[data-op-tile]').count()).toBe(0);
      expect(await page.locator('[data-ops-line], [data-feed-summary]').count()).toBe(0);
      for (const [, st] of feeds) expect(['flowing', 'silent', 'failing', 'paused', 'never']).toContain(st);
      // on each system's card: failing first, then silent, flowing, paused, never on (owner 2026-12-22: tickets by system)
      const order = ['failing', 'silent', 'flowing', 'paused', 'never'];
      for (const sts of await page.$$eval('[data-service]', (cs) => cs.map((c) => [...c.querySelectorAll('[data-feed]')].map((x) => x.getAttribute('data-feed-state'))))) {
        const idx = sts.map((st) => order.indexOf(st!));
        expect(idx).toEqual([...idx].sort((a, b) => a - b));
      }
      // on a system's card an intake is one line without the sparkline (owner 2026-12-22); elsewhere a row keeps it
      expect(await page.locator('[data-feed] [data-spark]').count()).toBe(await page.locator('[data-feed]:not(.tixrow)').count());
      expect(await page.locator('[data-feed].tixrow [data-sw-quick]').count()).toBeGreaterThan(0);
      expect(await page.locator('[data-feed] [data-last-look]').count()).toBe(feedRows.length);
      // each feed is folded to one line: name, state, 24 h of volume and the last error or look; the rest opens on click or Enter
      expect(await page.locator('[data-feed] [data-feed-line]').count()).toBe(feedRows.length);
      expect(await page.locator('[data-feed] [data-feed-body]:visible').count()).toBe(0);
      expect(await page.locator('[data-feed] button[data-sw]:visible').count()).toBe(0);
      const jiraFeed = page.locator('[data-feed="Intake/platform-jira"]');
      const jiraHead = jiraFeed.locator('[data-feed-head]');
      expect(await jiraHead.evaluate((x) => x.tagName)).toBe('BUTTON');
      expect(await jiraHead.getAttribute('aria-expanded')).toBe('false');
      expect(await jiraHead.getAttribute('aria-controls')).toBe(await jiraFeed.locator('[data-feed-body]').getAttribute('id'));
      await jiraHead.focus();
      await page.keyboard.press('Enter');
      expect(await jiraHead.getAttribute('aria-expanded')).toBe('true');
      expect(await jiraFeed.locator('[data-feed-body]').isVisible()).toBe(true);
      expect(await jiraFeed.locator('button[data-sw]').isVisible()).toBe(true);
      expect(await jiraFeed.locator('[data-res]').isVisible()).toBe(true);
      // a live redraw keeps it open; Space folds it again
      await page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
      await page.waitForTimeout(600);
      expect(await page.locator('[data-feed="Intake/platform-jira"] [data-feed-head]').getAttribute('aria-expanded')).toBe('true');
      await page.locator('[data-feed="Intake/platform-jira"] [data-feed-head]').focus();
      await page.keyboard.press('Space');
      expect(await page.locator('[data-feed="Intake/platform-jira"] [data-feed-body]').isVisible()).toBe(false);
      // no Feeds bar and no filter on Sources (owner 2026-12-22): every feed row shows
      expect(await page.locator('[data-feed]:not([hidden])').count()).toBe(feeds.length);
      // intakes: a switch, a link to its settings; operators: a link to their dashboard, not a copy of Settings → Operators
      await page.waitForSelector('[data-kind=Intake] [data-op="Intake/platform-jira"] button[data-sw]', { state: 'attached' });
      expect(await page.getAttribute('[data-op="Intake/platform-jira"] [data-res]', 'href')).toBe('#config/Intake/platform-jira/shared');
      expect(await page.locator('[data-kind=Source]').count()).toBe(0);
      // one add for all of Connections (owner 2026-12-28): + Connect a system, no chooser of its own here
      expect(await page.locator('[data-add-source]').count()).toBe(0);
      expect(await page.textContent('.phd [data-add="#connect"]')).toBe('+ Connect a system');
      // Settings → Operators: a tile per Source with its feed state; a never-on connection says so; the details lead to its page
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile="alert-prom-staging"]');
      expect(await page.locator('[data-op-tile][data-op-feed]').count()).toBe(4);
      expect(await page.getAttribute('[data-op-tile="alert-prom-staging"]', 'data-op-feed')).toBe('never');
      expect(await page.textContent('[data-op-tile="alert-prom-staging"] [data-op-feedchip]')).toBe('feed off');
      await page.click('[data-op-open=skt-staging]');
      expect(await page.getAttribute('[data-op-drawer] [data-op-page]', 'href')).toBe('#op/skt/skt-staging');
      expect(await page.getAttribute('[data-op-drawer] [data-dash=skt-staging]', 'href')).toBe('#op/skt/skt-staging');
      await page.keyboard.press('Escape');
      // "Add an operator" offers only the one that is not connected, and never one that runs
      expect(await page.$$eval('[data-offer]', (xs) => xs.map((x) => x.getAttribute('data-offer')))).toEqual(['subnet']);
      expect(await page.locator('[data-all-connected]').count()).toBe(0);
      expect(await page.textContent('[data-fold=offers] > summary')).toContain('Subnet Operator');
      await openFold(page, '[data-fold=offers]');
      await page.click('[data-how=subnet]');
      expect(await page.textContent('[data-offer=subnet] pre')).toContain('kubectl apply -f -');
      await page.goto(`http://127.0.0.1:${port}/#sources`);
      await page.waitForSelector('[data-blk=services] [data-service]');
      // the connections and the tickets as one section, one card per system (owner 2026-12-22)
      expect(await page.$$eval('section.blk', (xs) => xs.map((x) => x.getAttribute('data-blk')))).toEqual(['services']);
      expect(await page.locator('[data-blk=services] [data-service]').count()).toBeGreaterThan(0);
      // the systems start folded: only the cards with tickets or trouble, their counts and a toggle; opened once, they stay open
      expect(await page.getAttribute('#connlist', 'data-conns')).toBe('folded');
      for (const c of await page.$$eval('[data-blk=services] [data-service]', (xs) => xs.filter((x) => !(x as HTMLElement).hidden).map((x) => [x.querySelectorAll('[data-use=tickets]').length, x.getAttribute('data-state'), x.getAttribute('data-tickets-failing')])))
        expect(c[0] || c[1] === 'failing' || c[2]).toBeTruthy();
      expect(await page.locator('[data-blk=services] [data-service][hidden]').count()).toBeGreaterThan(0);
      expect(await page.isVisible('[data-blk=services] [data-summary]')).toBe(true);
      expect(await page.textContent('[data-conns-toggle]')).toMatch(/^Show all \(\d+\)$/);
      // one bar instead of three tiles; the legend is in the "?" (hover and focus), not always on the page
      expect(await page.locator('[data-blk=services] .sum, [data-blk=services] .legend').count()).toBe(0);
      expect(await page.locator('[data-blk=services] [data-summary] .sseg').count()).toBeGreaterThan(0);
      expect(await page.getAttribute('[data-blk=services] [data-bar-help]', 'aria-label')).toContain('never set up');
      expect(await page.isVisible('[data-blk=services] [data-bar-help] .tip')).toBe(false);
      await page.focus('[data-blk=services] [data-bar-help]');
      expect(await page.textContent('[data-blk=services] [data-bar-help] .tip')).toContain('Never set up');
      expect(await page.isVisible('[data-blk=services] [data-bar-help] .tip')).toBe(true);
      // a part of the bar opens the list with only those
      const firstPart = await page.getAttribute('[data-blk=services] [data-summary] .sseg', 'data-filter');
      await page.click(`[data-blk=services] .sseg[data-filter=${firstPart}]`);
      await page.waitForSelector('[data-conns=open]');
      expect(await page.getAttribute(`[data-blk=services] .sseg[data-filter=${firstPart}]`, 'aria-pressed')).toBe('true');
      await page.click(`[data-blk=services] .fchip`);
      await page.waitForSelector(`[data-blk=services] .sseg[data-filter=${firstPart}][aria-pressed=false]`);
      await page.click('[data-conns-toggle]');
      await page.waitForSelector('[data-conns=folded]', { state: 'attached' });
      expect(await page.getAttribute('[data-conns-toggle]', 'aria-controls')).toBe('connlist');
      await page.focus('[data-conns-toggle]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-conns-toggle][aria-expanded=true]');
      expect(await page.locator('[data-blk=services] [data-service]:visible').count()).toBeGreaterThan(0);
      await page.reload();
      await page.waitForSelector('[data-conns=open]');
      await page.click('[data-conns-toggle]');
      await page.waitForSelector('[data-conns=folded]', { state: 'attached' });
      expect(await page.getAttribute('[data-conns-toggle]', 'aria-expanded')).toBe('false');
      // the old link to the connections lands on Connections → All systems; What dop reads stays folded
      await page.goto(`http://127.0.0.1:${port}/#sources/connections`);
      await page.waitForFunction(() => location.hash === '#connections');
      await page.waitForSelector('[data-cn-systems]');
      await page.goto(`http://127.0.0.1:${port}/#sources`);
      await page.waitForFunction(() => location.hash === '#connections/reads');
      await page.waitForSelector('[data-conns=folded]', { state: 'attached' });
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-sources-setup.png'), fullPage: true });
      // the control panel on top of the Inbox (SPEC §11.0): a few big numbers, their exact numbers in the aria text and the tips
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.waitForSelector('[data-sources-strip]');
      const need = Number(await page.getAttribute('[data-sources-strip]', 'data-need'));
      if (need) expect(await page.textContent('[data-istrip] [data-need-go]')).toBe(`${need} need${need === 1 ? 's' : ''} you →`);
      else expect(await page.textContent('[data-istrip] [data-all-clear]')).toBe('All clear');
      // the tiles fold under "Numbers" on the slim line (owner 2026-12-22)
      if (await page.getAttribute('[data-istrip]', 'data-istrip') === 'folded') await page.click('[data-istrip-toggle]');
      expect(await page.locator('[data-sources-strip] p').count()).toBe(0);
      expect(await page.locator('#zero h3').count()).toBe(0);
      expect(await page.locator('[data-sources-strip] > .kpi').count()).toBeLessThanOrEqual(5);
      const [flowing, silent, failing] = await Promise.all(['data-flowing', 'data-silent', 'data-failing'].map(async (a) => Number(await page.getAttribute('[data-sources-strip]', a))));
      const srcText = await page.getAttribute('[data-kpi=sources]', 'data-sources-text');
      expect(srcText).toMatch(new RegExp(`^${flowing} flowing, ${silent} silent, ${failing} failing`));
      expect(await page.getAttribute('[data-kpi=sources] [data-flip-open]', 'aria-label')).toBe(`Sources: ${srcText}. Open What dop reads`);
      // the parts are sized by count: flowing, silent, off, failing
      const segs = await page.$$eval('[data-sources-bar] [data-seg]', (xs) => xs.map((x) => [x.getAttribute('data-seg'), Number(x.getAttribute('data-n')), getComputedStyle(x).flexGrow]));
      expect(segs.map(([k]) => k)).toEqual(['flowing', 'silent', 'paused', 'never', 'failing'].filter((k) => segs.some(([x]) => x === k)));
      for (const [, n, g] of segs) expect(Number(g)).toBe(n);
      const off = Number((/, (\d+) off$/.exec(srcText!) || [0, 0])[1]);
      expect(segs.reduce((a, [, n]) => a + (n as number), 0)).toBe(flowing + silent + failing + off);
      // a part's tip shows on keyboard focus, not before
      expect(await page.isVisible('[data-kpi=sources] .vtip.on')).toBe(false);
      await page.focus('[data-sources-bar] [data-seg]');
      await page.waitForSelector('[data-kpi=sources] .vtip.on');
      expect(await page.$$eval('main *', (xs) => { const a = xs.findIndex((x) => x.hasAttribute('data-sources-strip')); const t = xs.findIndex((x) => x.classList.contains('itabs')); return a >= 0 && a < t; })).toBe(true);
      // the tile turns (a click on it), its back opens Sources
      await page.click('[data-kpi=sources] .kl');
      await page.click('[data-kpi=sources][data-flipped=true] [data-flip-open]');
      await page.evaluate(() => localStorage.removeItem('dop-flip'));
      await page.waitForSelector('[data-blk=services]');
      expect(page.url()).toMatch(/#connections\/reads$/);
      // spend against the budget: ochre above 70 %, brick at the budget; no budget, the tile says so
      let day: { day: number; budget: number | null; days?: number[] } = { day: 0.25, budget: 10, days: [1, 2, 0.25] };
      await page.route('**/api/fleet', async (route) => {
        const res = await route.fetch();
        const j = await res.json();
        j.spend = day; j.wip = 3;
        await route.fulfill({ response: res, json: j });
      });
      const inbox = async () => { await page.goto(`http://127.0.0.1:${port}/#inbox`); await page.reload(); await page.waitForSelector('[data-sources-strip]'); };
      await inbox();
      const spend = page.locator('[data-spend-bar]');
      expect(await spend.getAttribute('data-day')).toBe('0.2500');
      expect(await spend.getAttribute('data-budget')).toBe('10');
      expect(await page.textContent('[data-spend-bar] .kc')).toBe('3% of the daily budget');
      expect(await spend.getAttribute('data-tone')).toBeNull();
      expect(await page.getAttribute('[data-spend-bar] svg[data-spk]', 'aria-label')).toBe('AI spend per day, last 3 days: today $0.25 of a $10 budget');
      day = { day: 8.4, budget: 10, days: [8.4] };
      await inbox();
      expect(await spend.getAttribute('data-tone')).toBe('high');
      expect(await page.locator('[data-spend-bar] svg[data-spk]').count()).toBe(0);
      day = { day: 12.5, budget: 10 };
      await inbox();
      expect(await spend.getAttribute('data-tone')).toBe('over');
      expect(await page.textContent('[data-spend-bar] .kc')).toBe('125% of the daily budget: new work waits');
      day = { day: 3, budget: null };
      await inbox();
      expect(await page.textContent('[data-spend-bar] .kc')).toBe('no daily budget set');
      // a phone: the numbers in two columns, inside the screen
      day = { day: 0.25, budget: 10 };
      await page.setViewportSize({ width: 390, height: 844 });
      await inbox();
      const rows = await page.$$eval('.ctl > .kpi', (xs) => xs.map((x) => { const r = x.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; }));
      expect(rows.every(([, r]) => r <= 390)).toBe(true);
      expect(new Set(rows.map(([l]) => l)).size).toBeLessThanOrEqual(2);
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.unroute('**/api/fleet');
      // a phone: the feeds keep inside the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await page.$$eval('section.blk, [data-feed], [data-feed-summary]', (xs) => xs.filter((x) => x.getBoundingClientRect().right > window.innerWidth + 1).map((x) => x.getAttribute('data-feed') || x.getAttribute('data-blk') || 'summary'))).toEqual([]);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-sources-390.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
      // each kind has its own item in Settings and says in one sentence why it is there; items have a one-line summary
      const why = { Credential: ['#connections/sign-ins', 'agents never see them'], Policy: ['#settings/access/rules', 'what runs alone'] };
      for (const [k, [at, w]] of Object.entries(why)) {
        await page.goto(`http://127.0.0.1:${port}/${at}`);
        await page.waitForSelector(`[data-kind=${k}] [data-why]`);
        expect(await page.textContent(`[data-kind=${k}] [data-why]`)).toContain(w);
        // agents and models have one place (Agents & models)
        expect(await page.locator('[data-kind=Agent], [data-kind=ModelConfig]').count()).toBe(0);
      }
      await page.goto(`http://127.0.0.1:${port}/#connections/sign-ins`);
      await page.waitForSelector('[data-kind=Credential] [data-summary-line]');
      expect(await page.getAttribute('[data-kind=Credential]', 'open')).toBe('');
      // folded by hand, a live redraw keeps it folded
      await page.click('[data-kind=Credential] > summary');
      await page.waitForTimeout(1500);
      await page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
      await page.waitForTimeout(500);
      expect(await page.getAttribute('[data-kind=Credential]', 'open')).toBe(null);
      await page.click('[data-kind=Credential] > summary');
      await page.goto(`http://127.0.0.1:${port}/#settings/access/rules`);
      await page.waitForSelector('[data-q=rules] [data-modes]');
      // the rules: the modes explained, the one in force marked
      expect(await page.textContent('[data-q=rules] [data-modes]')).toContain('Dry run');
      expect(await page.locator('[data-q=rules] [data-mode].on').count()).toBe(1);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-setup.png'), fullPage: true });
      // on a phone the blocks keep inside the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await page.$$eval('section.blk', (xs) => xs.filter((x) => x.getBoundingClientRect().right > window.innerWidth + 1).map((x) => x.getAttribute('data-blk')))).toEqual([]);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 60_000);

  it('sign in to Knowledge: the tree with counts, a service with its docs and facts, the review queue with its badge, a task\'s service and what each call got', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-know-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
    writeFileSync(join(agents, 'knowledge.yaml'), [
      `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
      `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
      `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co }`,
      `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform, owners: [dana] }`,
      `${H('OrgUnit', 'storefront')}spec: { level: team, title: Storefront, parent: platform }`,
      `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  description: Invoices and payments.\n  repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing }]\n  environments: [staging, prod]\n  dependsOn: [ledger]\n  match: { projects: [PAY], alerts: { service: "billing.*" } }\n  toolServers: [terraform-cli, aws-cli]`,
      `${H('Service', 'ledger')}spec: { title: Ledger, team: payments, match: { projects: [LED] } }`,
      `${H('Service', 'shop')}spec: { title: Shop, team: storefront, match: { repos: ["acme/shop*"] } }`,
    ].join('\n---\n'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'billing node group to m7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'resized (dry run)', links: [] },
    }));
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    // what the team already knows, and one imported docs folder
    const st = openProfileState(join(dir, 'data'), 'acme');
    const k = st.knowledge('acme');
    const anna = { kind: 'person' as const, by: 'anna' };
    k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: anna, always: true });
    k.addFact({ node: 'org:platform', text: 'No platform changes on Fridays after 15:00.', status: 'confirmed', source: anna, always: true });
    k.addFact({ node: 'service:billing', text: 'Billing terraform lives in acme/infra under billing/; the node group is billing-workers.', status: 'confirmed', source: anna });
    k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod runs three replicas; restart one at a time.', status: 'confirmed', source: anna });
    k.addFact({ node: 'service:ledger', text: 'Ledger migrations run on Sundays; do not resize billing during one.', status: 'confirmed', source: anna });
    k.addFact({ node: 'service:billing', text: 'The billing node group takes about ten minutes to roll.', status: 'proposed', source: { kind: 'agent', by: 'terraform-specialist', task: 'PAY-3' } });
    k.addFact({ node: 'service:billing', text: 'Rolling the billing node group takes ten minutes.', status: 'confirmed', source: anna });
    k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: '4f1c2e9a7b', bytes: 900, chunks: [
      { heading: 'Runbook > Resize the node group', text: '## Resize the node group\n\nChange `instance_type` in billing/main.tf, run terraform plan, open the PR.' },
      { heading: 'Runbook > Restart', text: '## Restart\n\nkubectl rollout restart deployment/billing -n billing, one replica at a time.' }] });
    k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/architecture.md', sha: 's2', commit: '4f1c2e9a7b', bytes: 400, chunks: [{ heading: 'Architecture', text: '# Architecture\n\nThe API writes invoices to the ledger service.' }] });
    k.setRepo({ service: 'billing', repo: 'gitea:acme/billing', commit: '4f1c2e9a7b', at: Date.now(), ok: true, files: 2, chunks: 3, skipped: [{ path: 'docs/diagram.md', why: 'binary' }], errors: [] });
    // finished tickets, so the task picker of the preview has more than 8 to filter (a search box comes)
    for (let i = 1; i <= 9; i++) st.upsertTask({ key: `OPS-${i}`, workspace: 'acme', title: i === 7 ? 'Renew the shop certificate' : `Rotate the staging keys, batch ${i}`, state: i % 4 ? 'Done' : 'Failed' });
    st.audit({ actor: 'core', kind: 'flow.scan', data: { workspace: 'acme', findings: 0, new: 0 } }); // no daily scan over them today
    st.close();
    await cli('task', 'new', 'PAY-12', 'Resize the billing node group', ...common);

    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '300ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    const errors: string[] = [];
    const shot = async (page: { screenshot(o: object): Promise<unknown> }, name: string) => { if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, `${name}.png`), fullPage: true }); };
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#knowledge/tree`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-tree] [data-node="org:acme-co"]');
      // a top-level menu item next to Inbox (Improve, then Patterns, is Inbox → Findings now), active here, with the count of facts that wait
      expect(await page.$$eval('nav a', (xs) => xs.map((x) => x.getAttribute('href')))).toEqual(['#inbox', '#connections', '#knowledge', '#settings']);
      expect(await page.getAttribute('nav a[href="#knowledge"]', 'class')).toBe('on');
      expect(await page.getAttribute('nav a[href="#knowledge"]', 'aria-current')).toBe('page');
      expect(await page.textContent('nav a[href="#knowledge"] .n')).toBe('1');
      // the tree in order, with counts: billing has 3 confirmed facts (one on prod), 1 to review, 3 chunks
      expect(await page.$$eval('[data-tree] [data-node]', (xs) => xs.map((x) => x.getAttribute('data-node')))).toEqual(['org:acme-co', 'org:platform', 'org:payments', 'service:billing', 'service:ledger', 'org:storefront', 'service:shop']);
      expect(await page.getAttribute('[data-node="service:billing"] [data-counts]', 'data-counts')).toBe('3/1/3');
      expect(await page.textContent('[data-node="org:acme-co"]')).toContain('1 fact');
      await shot(page, 'knowledge-tree');

      // a service: its repositories with the import, its facts, its documents
      await page.click('[data-service-link=billing]');
      await page.waitForSelector('[data-repo="acme/billing"]');
      expect(page.url()).toMatch(/#knowledge\/service\/billing$/);
      expect(await page.getAttribute('nav a[href="#knowledge"]', 'class')).toBe('on');
      expect(await page.textContent('[data-repo="acme/billing"]')).toContain('docs/diagram.md: binary');
      expect(await page.textContent('[data-repo="acme/billing"] .pill')).toBe('ok');
      expect(await page.textContent('[data-toolservers]')).toContain('terraform-cli, aws-cli');
      expect(await page.locator('[data-fact]').count()).toBe(4);
      await page.click('[data-file="docs/runbook.md"] a');
      await page.waitForSelector('[data-chunk]');
      expect(await page.locator('[data-chunk]').count()).toBe(2);
      // a person adds a fact: confirmed at once; one with a secret is refused
      await page.fill('[data-fact-text]', 'Billing deploys only through Argo CD.');
      await page.click('[data-fact-add]');
      await page.waitForSelector('[data-fact] >> text=Billing deploys only through Argo CD.');
      await page.fill('[data-fact-text]', 'The deploy token is ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB');
      await page.click('[data-fact-add]');
      await page.waitForSelector('.toast.on >> text=secret');
      await shot(page, 'knowledge-service');

      // the review queue: the possible duplicate side by side; confirming empties it and the badge goes
      await page.click('[data-knowledge-tab=review]');
      // the tab opens the list; Details is one click away
      await page.waitForSelector('[data-desk-total]');
      await page.click('[data-review-mode=details]');
      await page.waitForSelector('[data-dup]', { state: 'attached' }); // in the item's Details, folded
      expect(await page.textContent('[data-dup]')).toContain('Rolling the billing node group takes ten minutes.');
      await shot(page, 'knowledge-review');
      // (the desk: one item at a time; Drop decides at once)
      await page.click('[data-rv-drop]');
      await page.waitForSelector('[data-rv-item] [data-review-empty]');
      expect(await page.locator('nav a[href="#knowledge"] .n').count()).toBe(0);

      // the task: its service from the Jira project, what each model call was given
      await page.goto(`http://127.0.0.1:${port}/#task/PAY-12`);
      await page.waitForSelector('[data-service-line=billing]');
      await page.waitForSelector('[data-context-row="plan"]', { timeout: 15_000 });
      expect(await page.textContent('[data-service-line]')).toContain('project PAY');
      const rows = await page.$$eval('[data-context-row]', (xs) => xs.map((x) => x.getAttribute('data-context-row')));
      expect(rows.slice(0, 2)).toEqual(['triage', 'plan']);
      await shot(page, 'knowledge-task');
      // what it would get: the Context of its job (knowledge per call, grouped by where it came from), the tools kept
      await page.click('[data-service-line] a[data-task-context]');
      await page.waitForFunction(() => location.hash === '#inbox/jobs/PAY-12/context');
      await page.waitForSelector('[data-job-context] [data-cx-item]');
      expect(await page.locator('[data-job-context] [data-cx-item]').count()).toBeGreaterThanOrEqual(3);
      await page.click('[data-cx-call="step plan"]');
      await page.waitForSelector('[data-cx-call="step plan"][aria-pressed=true]');
      expect(await page.textContent('[data-cx-tools]')).toContain('left out (not listed by the service): github-mcp');
      await shot(page, 'knowledge-preview');
      // the old address lands there
      await page.goto(`http://127.0.0.1:${port}/#knowledge/preview/PAY-12`);
      await page.waitForFunction(() => location.hash === '#inbox/jobs/PAY-12/context');
      await page.waitForSelector('[data-job-context] [data-cx-item]');
      expect(await page.locator('[data-knowledge-tab=preview]').count()).toBe(0);
      // a person moves it to another service
      await page.goto(`http://127.0.0.1:${port}/#task/PAY-12`);
      await page.waitForSelector('[data-task-service]');
      // typeahead without a search box (4 services): a letter opens it on the first match, Enter picks
      await page.focus('[data-task-service] > .dd-btn');
      await page.keyboard.press('l');
      await page.waitForSelector('[data-task-service] > .dd-btn[aria-expanded=true]');
      expect(await page.locator('[data-dd-search]').count()).toBe(0);
      expect(await activeOption(page)).toBe('ledger');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-service-line=ledger]');
      expect(await page.textContent('[data-service-line]')).toContain('set by platform-lead');

      // Settings → Tokens: the parts of what calls were given, the budget, a link here
      await page.goto(`http://127.0.0.1:${port}/#settings/finance/spend`);
      await page.waitForSelector('[data-breakdown-row=all]');
      expect(await page.getAttribute('[data-knowledge-budget]', 'data-knowledge-budget')).toBe('2000');
      expect(await page.locator('[data-knowledge-budget] a[href="#knowledge"]').count()).toBe(1);
      await shot(page, 'knowledge-tokens');

      // on a phone: the menu keeps the item, the blocks keep inside the screen
      await page.setViewportSize({ width: 390, height: 844 });
      for (const at of ['#knowledge/tree', '#knowledge/service/billing']) {
        await page.goto(`http://127.0.0.1:${port}/${at}`);
        await page.waitForSelector('section.blk');
        expect(await page.$$eval('section.blk', (xs) => xs.filter((x) => x.getBoundingClientRect().right > window.innerWidth + 1).map((x) => x.getAttribute('data-blk'))), at).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), at).toBe(true);
        if (at === '#knowledge/tree') await shot(page, 'knowledge-phone');
        if (at === '#knowledge/service/billing') await shot(page, 'knowledge-service-phone');
      }
      expect(await page.isVisible('nav a[href="#knowledge"]')).toBe(true);
      // the dropdown on a phone: a sheet at the bottom inside the screen, a tap on the dimmed page closes it
      await page.goto(`http://127.0.0.1:${port}/#task/PAY-12`);
      await page.click('[data-task-service] > .dd-btn');
      await page.waitForSelector('.dd-pop.sheet');
      await page.waitForTimeout(300); // the sheet slides in
      expect(await page.$eval('.dd-pop', (e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })).toBe(true);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'dropdown-preview-390.png') });
      await page.mouse.click(195, 20);
      expect(await page.locator('.dd-pop, .dd-scrim').count()).toBe(0);
      // a Settings form: the credential type (17 types, so a search box), light and dark
      await page.setViewportSize({ width: 1280, height: 900 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.goto(`http://127.0.0.1:${port}/#config/new/Credential`);
        await page.reload();
        await page.click('[data-blank=Credential]');
        await page.waitForSelector('[data-fieldbox=type] .dd-btn');
        await page.click('[data-fieldbox=type] .dd-btn');
        await page.waitForSelector('.dd-pop [data-dd-search]');
        await page.keyboard.type('git');
        expect(await page.locator('.dd-pop [role=option]').count()).toBe(4);
        if (process.env.DOP_SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: join(process.env.DOP_SHOTS, `dropdown-settings-${theme}.png`) }); }
        await page.keyboard.press('Escape');
        expect(await page.locator('.dd-pop').count()).toBe(0);
      }
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 120_000);

  it('sign in to the Knowledge map: nodes on rings, a click opens the card, search and the keyboard list select, heat, dark, 390 px', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const { port, token, ac } = await knowledgeDemo();
    const b = await chromium.launch();
    const errors: string[] = [];
    const shot = async (page: { screenshot(o: object): Promise<unknown> }, name: string, full = true) => { if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, `${name}.png`), fullPage: full }); };
    const at = (page: Page, id: string) => page.evaluate((x) => { const c = document.querySelector('[data-knowledge-map] canvas') as HTMLCanvasElement & { kmapAt(id: string): { x: number; y: number } | null }; const p = c.kmapAt(x); const r = c.getBoundingClientRect(); return p ? { x: r.left + p.x, y: r.top + p.y, cx: r.left + r.width / 2, cy: r.top + r.height / 2 } : null; }, id);
    const drawn = (page: Page, n: number) => page.waitForFunction((m) => Number(document.querySelector('[data-knowledge-map] canvas')?.getAttribute('data-drawn') ?? 0) >= m, n);
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#knowledge/map`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-knowledge-map] canvas');
      // a tall map on a desktop: most of the screen height (owner 2026-12-26), never under 560 px
      { const vh = page.viewportSize()!.height; const ch = (await page.locator('[data-knowledge-map] canvas').boundingBox())!.height;
        expect(ch).toBeGreaterThanOrEqual(Math.min(1100, Math.max(560, vh - 200)) - 2); }
      // the sphere first; this test is about the rings, a choice kept in the browser
      expect(await page.getAttribute('[data-kmap-shape=sphere]', 'aria-pressed')).toBe('true');
      await page.click('[data-kmap-shape=rings]');
      await page.waitForSelector('[data-kmap-shape=rings][aria-pressed=true]');
      // a tab of Knowledge, next to the tree
      expect(await page.$$eval('[data-knowledge-tab]', (xs) => xs.map((x) => x.getAttribute('data-knowledge-tab')))).toEqual(['map', 'tree', 'review', 'kb']);
      expect(await page.getAttribute('[data-knowledge-tab=map]', 'aria-selected')).toBe('true');
      // the 19 org units and services are drawn (repositories and environments live in the card, 2026-12-26); the list holds the same 19
      await drawn(page, 19);
      // the stats row is above the map now: bring the map into view for the pointer
      await page.$eval('[data-knowledge-map] canvas', (c) => c.scrollIntoView({ block: 'center' }));
      expect(await page.locator('[data-kmap-list] [data-kmap-node]').count()).toBe(19);
      expect(await page.textContent('[data-kmap-node="service:billing"] .kq')).toBe('2');
      await shot(page, 'knowledge-map-overview');
      // the company in the centre, a service on the outer ring
      const centre = (await at(page, 'org:acme-co'))!;
      expect(Math.abs(centre.x - centre.cx) + Math.abs(centre.y - centre.cy)).toBeLessThan(2);
      // a click on billing opens its card: counts, best facts, docs, use, dependencies, the tasks that used it
      const bill = (await at(page, 'service:billing'))!;
      await page.mouse.move(bill.x, bill.y);
      await page.waitForSelector('.fmap-tip:not([hidden])');
      expect(await page.textContent('.fmap-tip')).toContain('Billing API');
      await page.mouse.click(bill.x, bill.y);
      await page.waitForSelector('[data-kmap-card] h3:has-text("Billing API")');
      expect(await page.getAttribute('[data-kmap-facts]', 'data-kmap-facts')).toBe('5/2');
      expect(await page.locator('[data-kmap-top] li').count()).toBe(3);
      expect(await page.getAttribute('[data-kmap-docs]', 'data-kmap-docs')).toBe('fresh');
      expect(await page.getAttribute('[data-kmap-used]', 'data-kmap-used')).toBe('8/8');
      expect(await page.$$eval('[data-kmap-tasks] a', (xs) => xs.map((x) => x.textContent))).toEqual(['PAY-2', 'PAY-1']);
      expect(await page.textContent('[data-kmap-card]')).toContain('Platform');
      expect(await page.textContent('[data-kmap-card]')).toContain('dana');
      expect(await page.getAttribute('[data-kmap-open]', 'href')).toBe('#knowledge/node/service/billing');
      expect(await page.getAttribute('[data-kmap-docs-page]', 'href')).toBe('#knowledge/service/billing');
      expect(await page.getAttribute('[data-kmap-preview]', 'href')).toBe('#inbox/jobs/PAY-2/context');
      expect(await page.getAttribute('[data-kmap-review]', 'href')).toBe('#knowledge/review');
      expect(await page.getAttribute('[data-kmap-node="service:billing"]', 'aria-pressed')).toBe('true');
      await shot(page, 'knowledge-map');
      // a drag moves the map and keeps the card
      await page.mouse.move(centre.cx - 100, centre.cy + 120); await page.mouse.down(); await page.mouse.move(centre.cx - 20, centre.cy + 150, { steps: 4 }); await page.mouse.up();
      expect(await page.textContent('[data-kmap-card] h3')).toBe('Billing API');
      // a dependency in the card selects that node
      await page.click('[data-kmap-card] [data-kmap-go="service:gateway"]');
      await page.waitForSelector('[data-kmap-card] h3:has-text("API gateway")');
      expect(await page.getAttribute('[data-kmap-docs]', 'data-kmap-docs')).toBe('stale');
      // search: typing finds, Enter opens the card
      await page.fill('[data-kmap-search]', 'ledg');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Ledger")');
      expect(await page.getAttribute('[data-kmap-node="service:ledger"]', 'aria-pressed')).toBe('true');
      await page.fill('[data-kmap-search]', 'zzz');
      expect(await page.getAttribute('[data-kmap-search]', 'aria-invalid')).toBe('true');
      await page.fill('[data-kmap-search]', '');
      // the keyboard: the list's buttons in Tab order, Enter opens the card
      await page.focus('[data-kmap-node="org:storefront"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Storefront")');
      await page.keyboard.press('Tab');
      const next = await page.evaluate(() => document.activeElement?.getAttribute('data-kmap-node'));
      expect(next).toBe('service:search');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Search")');
      expect(await page.textContent('[data-kmap-card]')).toContain('by no task in 30 days');
      // heat: by use, then by the age of the docs; the legend says what the colours are
      await page.click('[data-kmap-heat=use30]');
      expect(await page.getAttribute('[data-kmap-heat=use30]', 'aria-pressed')).toBe('true');
      expect(await page.textContent('[data-kmap-legend]')).toContain('not used');
      await page.click('[data-kmap-heat=age]');
      expect(await page.textContent('[data-kmap-legend]')).toContain('over a month, failed or never');
      await page.click('[data-kmap-node="service:k8s"]');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Kubernetes platform")');
      expect(await page.getAttribute('[data-kmap-docs]', 'data-kmap-docs')).toBe('bad');
      await shot(page, 'knowledge-map-heat-docs-age');
      await page.click('[data-kmap-heat=use30]');
      await shot(page, 'knowledge-map-heat-use');
      await page.click('[data-kmap-heat=level]');
      // no satellites toggle any more (owner 2026-12-26)
      expect(await page.locator('[data-kmap-sat]').count()).toBe(0);
      // a node button pressed again lets go of it (owner 2026-12-26)
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-node="service:billing"][aria-pressed=true]');
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-node="service:billing"][aria-pressed=false]');
      // Open goes to the page of the service; Docs to its docs import
      await page.click('[data-kmap-node="service:billing"]');
      await page.click('[data-kmap-docs-page]');
      await page.waitForSelector('[data-repo="acme/billing"]');
      expect(page.url()).toMatch(/#knowledge\/service\/billing$/);
      await page.goBack();
      await page.waitForSelector('[data-kmap-open]'); // back: billing is still chosen, its card open (a second press would let go)
      await page.click('[data-kmap-open]');
      await page.waitForSelector('[data-knode="service:billing"]');
      // reduced motion: the search moves the map at once, no animation
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`http://127.0.0.1:${port}/#knowledge/map`);
      await page.reload();
      await drawn(page, 1);
      await page.fill('[data-kmap-search]', 'Android');
      const and = (await at(page, 'service:android'))!;
      expect(Math.abs(and.x - and.cx) + Math.abs(and.y - and.cy)).toBeLessThan(2);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      // dark
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.goto(`http://127.0.0.1:${port}/#knowledge/map`);
      await page.reload();
      await page.waitForSelector('[data-knowledge-map] canvas');
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Billing API")');
      await page.click('[data-kmap-heat=level]');
      await page.waitForTimeout(300);
      await shot(page, 'knowledge-map-dark');
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
      // a skin over dusk (same data-theme) redraws the map at once: its lines turn to the skin's --line (slate #43535B)
      await page.evaluate(() => {
        const w = window as unknown as { applyTheme(v: string): void; strokes: string[] };
        w.strokes = [];
        const st = CanvasRenderingContext2D.prototype.stroke;
        CanvasRenderingContext2D.prototype.stroke = function (...a: Parameters<typeof st>) { w.strokes.push(String(this.strokeStyle)); return st.apply(this, a); };
        w.applyTheme('slate');
      });
      await page.waitForFunction(() => (window as unknown as { strokes: string[] }).strokes.includes('#43535b'), undefined, { timeout: 5_000 });
      await page.evaluate(() => (window as unknown as { applyTheme(v: string): void }).applyTheme('dark'));
      // a phone: a smaller canvas, nothing wider than the screen, the card a sheet at the bottom that closes
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      await page.goto(`http://127.0.0.1:${port}/#knowledge`);
      await page.goto(`http://127.0.0.1:${port}/#knowledge/map`);
      await page.reload();
      await page.waitForSelector('[data-knowledge-map] canvas');
      await drawn(page, 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      expect(await page.$$eval('section.blk', (xs) => xs.filter((x) => x.getBoundingClientRect().right > window.innerWidth + 1).length)).toBe(0);
      const cvBox = (await page.locator('[data-knowledge-map] canvas').boundingBox())!;
      expect(cvBox.width).toBeLessThanOrEqual(390);
      expect(cvBox.height).toBeLessThanOrEqual(380);
      expect(await page.isVisible('[data-kmap-card]')).toBe(false);
      await shot(page, 'knowledge-map-390', false);
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-card].open');
      expect(await page.isVisible('[data-kmap-card]')).toBe(true);
      expect(await page.$eval('[data-kmap-card]', (e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && Math.abs(r.bottom - innerHeight) < 2; })).toBe(true);
      await shot(page, 'knowledge-map-390-card', false);
      await page.click('[data-kmap-close]');
      expect(await page.isVisible('[data-kmap-card]')).toBe(false);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 120_000);

  it('sign in to the Knowledge sphere: drag turns it, a click brings a node to the front, search and the list turn it, full screen, + Add, dark, 390 px', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const { port, token, ac } = await knowledgeDemo();
    const b = await chromium.launch();
    const errors: string[] = [];
    const shot = async (page: Page, name: string) => { if (process.env.DOP_SHOTS) { await page.waitForTimeout(200); await page.screenshot({ path: join(process.env.DOP_SHOTS, `${name}.png`) }); } };
    const at = (page: Page, id: string) => page.evaluate((x) => { const c = document.querySelector('[data-knowledge-map] canvas') as HTMLCanvasElement & { kmapAt(id: string): { x: number; y: number; z: number } | null }; const p = c.kmapAt(x); const r = c.getBoundingClientRect(); return p ? { x: r.left + p.x, y: r.top + p.y, z: p.z, cx: r.left + r.width / 2, cy: r.top + r.height / 2 } : null; }, id);
    const inFront = async (page: Page, id: string) => { const p = (await at(page, id))!; return Math.abs(p.x - p.cx) + Math.abs(p.y - p.cy) < 3 && p.z > 0.9; };
    const drawn = (page: Page, n: number) => page.waitForFunction((m) => Number(document.querySelector('[data-knowledge-map] canvas')?.getAttribute('data-drawn') ?? 0) >= m, n);
    try {
      // reduced motion: no turning by itself, no inertia; each move lands at once, so positions can be checked
      const page = await b.newPage({ viewport: { width: 1360, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#knowledge/map`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-knowledge-map] canvas');
      expect(await page.getAttribute('[data-kmap-shape=sphere]', 'aria-pressed')).toBe('true');
      await drawn(page, 19);
      await page.$eval('[data-knowledge-map] canvas', (c) => c.scrollIntoView({ block: 'center' })); // below the stats row
      // the company at the north pole, tilted towards the viewer: above the middle
      const top = (await at(page, 'org:acme-co'))!;
      expect(top.y).toBeLessThan(top.cy - 100);
      expect(Math.abs(top.x - top.cx)).toBeLessThan(3);
      await shot(page, 'knowledge-sphere');
      // a drag turns the sphere and opens nothing
      const before = (await at(page, 'service:billing'))!;
      await page.mouse.move(top.cx - 200, top.cy + 150); await page.mouse.down(); await page.mouse.move(top.cx - 60, top.cy + 170, { steps: 5 }); await page.mouse.up();
      await expect.poll(async () => { const after = (await at(page, 'service:billing'))!; return Math.hypot(after.x - before.x, after.y - before.y); }, { timeout: 4000 }).toBeGreaterThan(20);
      expect(await page.isVisible('[data-kmap-card].open')).toBe(false);
      // a click on a node in front: its card opens and the sphere brings it to the middle
      const ids = ['service:billing', 'service:ledger', 'service:fraud', 'service:gateway', 'service:k8s', 'service:postgres', 'service:events', 'service:shop', 'service:search', 'service:ios', 'service:android'];
      let hit = '';
      for (const id of ids) { const p = (await at(page, id))!; if (p.z > 0.4) { hit = id; break; } }
      expect(hit).not.toBe('');
      const p = (await at(page, hit))!;
      await page.mouse.click(p.x, p.y);
      await page.waitForSelector('[data-kmap-card].open h3');
      expect(await page.getAttribute('[data-kmap-list] [aria-pressed=true]', 'data-kmap-node')).toBe(hit);
      await page.waitForFunction(() => true);
      await expect.poll(() => inFront(page, hit), { timeout: 4000 }).toBe(true); // the turn lands on a later frame
      // search: typing turns the sphere to the node
      await page.fill('[data-kmap-search]', 'Android');
      await expect.poll(() => inFront(page, 'service:android'), { timeout: 4000 }).toBe(true); // the turn lands on a later frame
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Android app")');
      await page.fill('[data-kmap-search]', '');
      // the keyboard list: Enter opens the card and turns the sphere
      await page.focus('[data-kmap-node="service:ledger"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Ledger")');
      await expect.poll(() => inFront(page, 'service:ledger'), { timeout: 4000 }).toBe(true); // the turn lands on a later frame
      // the arrow keys turn it too
      const l0 = (await at(page, 'service:ledger'))!;
      await page.focus('[data-knowledge-map] canvas');
      await page.keyboard.press('ArrowLeft');
      await expect.poll(async () => Math.abs((await at(page, 'service:ledger'))!.x - l0.x), { timeout: 4000 }).toBeGreaterThan(5);
      // Colour by still works on the sphere
      await page.click('[data-kmap-heat=use30]');
      expect(await page.textContent('[data-kmap-legend]')).toContain('not used');
      await page.click('[data-kmap-node="service:billing"]');
      await shot(page, 'knowledge-sphere-card-heat');
      await page.click('[data-kmap-heat=level]');
      // full screen: the map fills the window; search, Colour by and the card stay; the same button leaves
      const small = (await page.locator('[data-knowledge-map] canvas').boundingBox())!;
      await page.click('[data-knowledge-map] [data-map-full]');
      await page.waitForSelector('.kmap.isfull');
      await page.waitForFunction(() => { const r = document.querySelector('[data-knowledge-map] canvas')!.getBoundingClientRect(); return r.width >= innerWidth - 2 && r.height >= innerHeight - 2; });
      expect(await page.isVisible('[data-kmap-search]')).toBe(true);
      expect(await page.isVisible('[data-kmap-heat=age]')).toBe(true);
      expect(await page.isVisible('[data-kmap-card].open')).toBe(true);
      await page.fill('[data-kmap-search]', 'gateway');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-kmap-card] h3:has-text("API gateway")');
      await expect.poll(() => inFront(page, 'service:gateway'), { timeout: 4000 }).toBe(true); // the turn lands on a later frame
      await shot(page, 'knowledge-sphere-full');
      await page.waitForSelector('.kmap.isfull');
      await page.click('[data-knowledge-map] [data-map-full]');
      await page.waitForSelector('.kmap:not(.isfull)');
      await page.waitForFunction((h) => Math.abs(document.querySelector('[data-knowledge-map] canvas')!.getBoundingClientRect().height - h) < 2, small.height);
      // + Add: in the headers of Knowledge and the Settings pages where something is added (owner 2026-12-26: contextual);
      // Servers & clusters has its + Add server and + Add cluster in the head; Health and Spend have none
      expect(await page.getAttribute('.phd [data-add]', 'href')).toBe('#config/new/for/knowledge');
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/servers`);
      await page.waitForSelector('.phd [data-infra-add=cluster]');
      expect(await page.getAttribute('.phd [data-infra-add=server]', 'href')).toBe('#connect/ssh');
      // Knowledge settings has no generic + Add since the menu audit (owner 2026-12-29): it is switches
      for (const tab of ['', '/access']) {
        await page.goto(`http://127.0.0.1:${port}/#settings${tab}`);
        await page.waitForSelector('.phd [data-add="#config/new"]');
      }
      // one add a page, right of the page's title (owner 2026-12-27): Profiles has + New profile there, no generic + Add
      await page.goto(`http://127.0.0.1:${port}/#settings/workspace/profiles`);
      await page.waitForSelector('.sg-trow [data-new-profile-open]');
      expect(await page.locator('.phd [data-add]').count()).toBe(0);
      for (const tab of ['/finance/spend', '/infrastructure/health']) {
        await page.goto(`http://127.0.0.1:${port}/#settings${tab}`);
        await page.waitForSelector('.phd[data-head-adds=none]');
        expect(await page.locator('.phd [data-add]').count()).toBe(0);
      }
      await page.goto(`http://127.0.0.1:${port}/#settings/access`);
      await page.waitForSelector('.phd [data-add="#config/new"]');
      await page.click('.phd [data-add]');
      await page.waitForSelector('[data-purpose]');
      expect(page.url()).toMatch(/#config\/new$/);
      // dark
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.goto(`http://127.0.0.1:${port}/#knowledge/map`);
      await page.reload();
      await drawn(page, 19);
      await page.click('[data-kmap-node="service:billing"]');
      await page.waitForSelector('[data-kmap-card] h3:has-text("Billing API")');
      await expect.poll(() => inFront(page, 'service:billing'), { timeout: 4000 }).toBe(true); // the turn lands on a later frame
      await shot(page, 'knowledge-sphere-dark');
      // a phone: the sphere fits, full screen works, the card is a sheet at the bottom
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await drawn(page, 19);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      expect((await page.locator('[data-knowledge-map] canvas').boundingBox())!.height).toBeLessThanOrEqual(380);
      await shot(page, 'knowledge-sphere-390');
      await page.click('[data-knowledge-map] [data-map-full]');
      await page.waitForSelector('.kmap.isfull');
      await page.waitForFunction(() => { const r = document.querySelector('[data-knowledge-map] canvas')!.getBoundingClientRect(); return r.width >= innerWidth - 2 && r.height >= innerHeight - 2; });
      await page.fill('[data-kmap-search]', 'Billing');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-kmap-card].open');
      expect(await page.$eval('[data-kmap-card]', (e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && Math.abs(r.bottom - innerHeight) < 2; })).toBe(true);
      await shot(page, 'knowledge-sphere-390-full');
      await page.click('[data-knowledge-map] [data-map-full]');
      await page.waitForSelector('.kmap:not(.isfull)');
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 120_000);

  it('sign in, then a Gitea intake from the form with only the needed fields; a credential is saved at once', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-form-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401)/.test(m.text())) errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/#settings/access/credentials`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // every kind has its group, with what it does and what needs approval; intakes are on Sources, added from its menu
      await page.waitForSelector('[data-kind=Credential]');
      expect(await page.textContent('[data-kind=Credential]')).toContain('Anyone signed in adds or changes a Credential at once');
      // What dop reads lists the intakes; its one add is Connect a system, the form of a kind is the Advanced way in
      await page.goto(`http://127.0.0.1:${port}/#connections/reads`);
      await page.waitForSelector('[data-kind=Intake] [data-res="Intake/platform-jira"]', { state: 'attached' });
      expect(await page.getAttribute('.phd [data-add]', 'href')).toBe('#connect');
      expect(await page.locator('[data-add-source]').count()).toBe(0);
      await page.goto(`http://127.0.0.1:${port}/#config/new/Intake`);
      // the gallery of the kind: templates, Blank last
      await page.waitForSelector('[data-gallery=Intake] [data-blank=Intake]');
      expect(page.url()).toMatch(/#config\/new\/Intake$/);
      await page.click('[data-template=intake-gitea]');
      // only the template's inputs are asked for, with defaults filled in; a wrong value is said under its field
      await page.waitForSelector('[data-plan-item="Intake/gitea-issues"]');
      expect(await page.inputValue('input[data-input=name]')).toBe('gitea-issues');
      await page.fill('input[data-input=repository]', 'not a repo');
      await page.waitForSelector('[data-fieldbox=repository].bad');
      expect(await page.textContent('[data-fieldbox=repository] .ferr')).toContain('owner/name');
      expect(await page.isDisabled('#tplsave')).toBe(true);
      await page.fill('input[data-input=repository]', 'platform/infra');
      // its credential does not exist yet: it would be made with it; without one it reads with the connection of its type
      await page.waitForSelector('[data-plan-item="Credential/gitea"][data-action=create]');
      await page.fill('input[data-input=credential]', '');
      await page.waitForSelector('[data-plan-item="Credential/gitea"]', { state: 'detached' });
      await page.waitForSelector('[data-plan-item="Intake/gitea-issues"][data-action=create]');
      expect(await page.textContent('#tplsave')).toBe('Save');
      await page.fill('#tplwhy', 'issues of the infra repo');
      await page.click('#tplsave');
      await page.waitForSelector('[data-plan-item="Intake/gitea-issues"][data-action=saved]');
      expect(await page.textContent('[data-next-steps]')).toContain('What dop reads');
      const shown = (await cli('config', 'show', 'Intake/gitea-issues', ...common)).out;
      expect(shown).toContain('repository: platform/infra');
      expect(shown).toContain('coordinator: coordinator');

      // a Credential is not W1: anyone signed in saves it at once, nothing waits in the Inbox
      await page.goto(`http://127.0.0.1:${port}/#config/new/Credential`);
      await page.click('[data-template=cred-gitea-token]');
      await page.waitForSelector('[data-plan-item="Credential/gitea"]');
      await page.fill('input[data-input=repositories]', 'platform/infra');
      await page.waitForSelector('[data-plan-item="Credential/gitea"][data-action=create]');
      expect(await page.textContent('#tplsave')).toBe('Save');
      await page.click('#tplsave');
      await page.waitForSelector('[data-plan-item="Credential/gitea"][data-action=saved]');
      expect((await cli('config', 'show', 'Credential/gitea', ...common)).out).toContain('platform/infra');
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.waitForSelector('[data-sources-strip]');
      expect(await page.locator('[data-needs-top] [data-sec=config]').count()).toBe(0);
      // a Credential proposed under the older rules (W1 then): its own author applies it from the Inbox
      const legacy = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name: 'gitea-old', workspace: 'acme' }, spec: { type: 'gitea-token', source: { store: 'gitea-old' }, repositories: ['platform/infra'] } };
      const cfgDb = openProfileConfig(join(dir, 'data'), 'acme');
      const old = cfgDb.propose({ kind: 'Credential', workspace: 'acme', name: 'gitea-old', doc: legacy, by: 'platform-lead', why: 'before the rule changed' });
      cfgDb.close();
      await page.reload();
      await openNeeds(page);
      await page.waitForSelector(`[data-proposal="${old.id}"][data-anyone]`, { state: 'attached' });
      expect(await page.textContent(`[data-proposal="${old.id}"]`)).not.toContain('you cannot approve your own change');
      await page.click(`[data-key="config:${old.id}"] [data-proposal-approve]`);
      await page.waitForSelector('.toast.on >> text=Credential/gitea-old is in force');
      expect((await cli('config', 'show', 'Credential/gitea-old', ...common)).out).toContain('platform/infra');

      // Sources → Connections (was Settings → Services): one card per channel; a connection never stored is "never set up" with Set up, not failing
      await page.click('nav a:has-text("Connections")');
      await page.waitForSelector('[data-cn-systems]');
      expect(page.url()).toMatch(/#connections$/);
      await page.click('[data-cn-view=reads]');
      await page.waitForFunction(() => location.hash === '#connections/reads');
      // the cards start folded under their counts (owner 2026-12-19); the toggle opens them
      await page.waitForSelector('[data-conns=folded]', { state: 'attached' });
      await page.click('[data-conns-toggle][aria-expanded=false]');
      await page.waitForSelector('[data-conns=open]');
      await page.waitForSelector('[data-service="intake:jira"]');
      expect(await page.getAttribute('[data-service="intake:jira"]', 'data-state')).toBe('unset');
      expect(await page.textContent('[data-service="intake:jira"]')).toContain('Never set up');
      expect(await page.textContent('[data-service="intake:jira"]')).not.toContain('Failing');
      expect(await page.getAttribute('[data-setup="intake:jira"]', 'href')).toBe('#connect/jira?token=jira');
      expect(await page.locator('[data-service="intake:jira"] [data-feed="Intake/platform-jira"]').count()).toBe(1);
      expect(await page.locator('[data-service=cluster] [data-item="ToolServer/cluster"] .tier').count()).toBe(4);
      expect(await page.locator('[data-service=clusters] [data-item="Source/skt-staging"]').count()).toBe(1);
      expect(await page.getAttribute('[data-service=operators] [data-item="Source/alert-prom-staging"]', 'data-state')).toBe('off');
      expect(await page.textContent('[data-summary]')).toContain('not set up');
      await page.click('[data-filter=unset]');
      await page.waitForSelector('[data-filter=unset][aria-pressed=true]');
      expect(await page.locator('.svc:not([hidden])[data-state=ok]').count()).toBe(0);
      expect(await page.locator('.svc:not([hidden])[data-state=unset]').count()).toBeGreaterThan(0);
      // devops-operator's own agents are not repeated here: one link to Agents & models
      expect(await page.locator('[data-agents]').count()).toBe(0);
      expect(await page.getAttribute('[data-own-link] a', 'href')).toBe('#settings/ai/agents');
      await page.click('[data-filter=unset]');
      await page.goto(`http://127.0.0.1:${port}/#health`);
      await page.waitForSelector('[data-settings-tab=health].on');
      expect(await page.getAttribute('nav a.on', 'href')).toBe('#settings');
      expect(await page.locator('nav a:has-text("Health"), nav a:has-text("Services")').count()).toBe(0);
      expect(await page.locator('[data-settings-tab=services]').count()).toBe(0);
      // the old addresses of the Services tab land on Connections, and the menu marks it
      for (const old of ['#services', '#settings/services']) {
        await page.goto(`http://127.0.0.1:${port}/${old}`);
        await page.waitForSelector('[data-cn-systems] [data-cn-card=jira]');
        expect(page.url()).toMatch(/#connections$/);
        expect(await page.getAttribute('nav a.on', 'href')).toBe('#connections');
      }
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 60_000);

  it('sign in, then add from templates: purpose, template, a short form with what will be created, a starter pack, keyboard, dark and a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-tpl-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    const errors: string[] = [];
    const shots = process.env.DOP_SHOTS;
    const shot = async (page: { screenshot(o: object): Promise<unknown> }, name: string) => { if (shots) await page.screenshot({ path: join(shots, `templates-${name}.png`), fullPage: true }); };
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401|422)/.test(m.text())) errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/#config/new`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // step 1: purposes, the starter pack banner, a search over every template
      await page.waitForSelector('[data-purpose=skill]');
      expect(await page.$$eval('[data-purpose]', (xs) => xs.map((x) => x.getAttribute('data-purpose')))).toEqual(['connect', 'task', 'skill', 'tickets', 'knowledge', 'model', 'rules']);
      expect(await page.textContent('[data-packs-banner]')).toContain('Kubernetes + Terraform on AWS');
      await shot(page, 'home');
      await page.fill('[data-template-search]', 'crashloop');
      await page.waitForSelector('[data-search-results] [data-template=pb-crashloop]');
      expect(await page.isHidden('.purposes')).toBe(true);
      await page.fill('[data-template-search]', '');
      // keyboard: a purpose card is a link
      await page.focus('[data-purpose=skill]');
      await page.keyboard.press('Enter');
      // step 2: the gallery of the purpose, Blank last, needs and tiers on the cards
      await page.waitForSelector('[data-gallery=Agent] [data-template=agent-k8s-debugger]');
      expect(page.url()).toMatch(/#config\/new\/for\/skill$/);
      expect(await page.$eval('[data-gallery=Agent] .conns', (x) => x.lastElementChild!.getAttribute('data-blank'))).toBe('Agent');
      expect(await page.textContent('[data-template=agent-k8s-debugger] [data-needs]')).toContain('ToolServer cluster');
      await shot(page, 'gallery');
      await page.goto(`http://127.0.0.1:${port}/#config/new/for/task`);
      await page.waitForSelector('[data-template=pb-rollback-deployment] [data-tiers]');
      expect(await page.getAttribute('[data-template=pb-rollback-deployment] [data-tiers]', 'data-tiers')).toBe('R,W1,R');
      await shot(page, 'gallery-playbooks');

      // step 3: the agent's inputs only; the name is filled in and checked; what will be created, live
      await page.goto(`http://127.0.0.1:${port}/#config/new/for/skill`);
      await page.click('[data-template=agent-k8s-debugger]');
      await page.waitForSelector('[data-plan-item="Agent/k8s-debugger"][data-action=propose]');
      expect(await page.inputValue('input[data-input=name]')).toBe('k8s-debugger');
      await page.fill('input[data-input=name]', 'Pod Doctor');
      await page.waitForSelector('[data-fieldbox=name].bad');
      expect(await page.isDisabled('#tplsave')).toBe(true);
      await page.fill('input[data-input=name]', 'pod-doctor');
      await page.waitForSelector('[data-plan-item="Agent/pod-doctor"][data-action=propose]');
      expect(await page.textContent('[data-plan-item="Agent/pod-doctor"]')).toContain('gets tool server cluster');
      expect(await page.textContent('#tplsave')).toBe('Propose');
      expect(await page.textContent('#tplnote')).toContain('second person');
      await page.click('[data-advanced] summary');
      expect(await page.inputValue('#tplyaml')).toContain('name: pod-doctor');
      expect(await page.inputValue('#tplyaml')).toContain('CrashLoopBackOff');
      await shot(page, 'form');
      await page.click('#tplsave');
      await page.waitForSelector('[data-plan-item="Agent/pod-doctor"][data-action=proposed]');
      expect(await page.textContent('[data-next-steps]')).toContain('Inbox');
      await shot(page, 'result');
      // never in force before a second person approves
      expect((await cli('config', 'show', 'Agent/pod-doctor', ...common)).out).not.toContain('CrashLoopBackOff');

      // a playbook brings its agent; it is made once that is approved
      await page.goto(`http://127.0.0.1:${port}/#config/new/t/pb-disk-filling`);
      await page.waitForSelector('[data-plan-item="Playbook/disk-filling"][data-action=after]');
      expect(await page.textContent('[data-plan-item="Agent/incident-commander"]')).toContain('needed by disk-filling');
      await shot(page, 'form-needs');

      // a starter pack: exactly what it makes, then saved
      await page.goto(`http://127.0.0.1:${port}/#config/new`);
      await page.click('[data-packs-banner]');
      await page.waitForSelector('[data-pack=pack-github]');
      await shot(page, 'packs');
      await page.click('[data-pack=pack-github]');
      await page.waitForSelector('[data-plan-item="Credential/github"][data-action=create]');
      expect(await page.getAttribute('[data-plan-item="ToolServer/github-cli"]', 'data-action')).toBe('skip');
      expect(await page.getAttribute('[data-plan-item="Agent/release-manager"]', 'data-action')).toBe('propose');
      expect(await page.getAttribute('[data-plan-item="Playbook/red-ci"]', 'data-action')).toBe('create');
      expect(await page.getAttribute('[data-plan-item="Playbook/new-repository"]', 'data-action')).toBe('after');
      await shot(page, 'pack-github');
      await page.goto(`http://127.0.0.1:${port}/#config/new/pack/pack-org-starter`);
      await page.waitForSelector('[data-plan-item="Service/shop"][data-action=create]');
      await page.fill('input[data-input=company]', 'acme-co');
      await page.waitForSelector('[data-plan-item="OrgUnit/acme-co"]');
      expect(await page.textContent('#packsave')).toBe('Save 4');
      await page.click('#packsave');
      await page.waitForSelector('[data-plan-item="Service/shop"][data-action=saved]');
      await shot(page, 'pack-result');
      expect((await cli('config', 'show', 'Service/shop', ...common)).out).toContain('team: platform');

      // dark
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      for (const [name, at, sel] of [['home-dark', '#config/new', '[data-purpose]'], ['form-dark', '#config/new/t/pb-crashloop', '[data-plan-item]'], ['pack-dark', '#config/new/pack/pack-aws-k8s-terraform', '[data-plan-item]']] as const) {
        await page.goto(`http://127.0.0.1:${port}/${at}`);
        await page.reload();
        await page.waitForSelector(sel);
        await shot(page, name);
      }
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      // on a phone: nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      for (const [name, at, sel] of [['home-390', '#config/new', '[data-purpose]'], ['gallery-390', '#config/new/for/connect', '[data-gallery]'], ['form-390', '#config/new/t/pb-crashloop', '[data-plan-item]'], ['pack-390', '#config/new/pack/pack-aws-k8s-terraform', '[data-plan-item]']] as const) {
        await page.goto(`http://127.0.0.1:${port}/${at}`);
        await page.reload();
        await page.waitForSelector(sel);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), at).toBe(true);
        await shot(page, name);
      }
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 120_000);

  it('sign in to the operator dashboards: each one from its objects, its settings, a change refused while changes are off', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-od-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    // the fixtures of examples/agents/sources.yaml, read in the cluster core runs in (a fake API server here)
    writeFileSync(join(agents, 'sources.yaml'), [['skt-staging', 'skt', ', machines: true'], ['subnet-aws-org', 'subnet', ''], ['alert-prom-staging', 'alert', '']]
      .map(([n, t, more]) => `---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: ${n}, workspace: acme }\nspec: { type: ${t}, inCluster: true${more} }\n`).join(''));
    const st = openProfileState(join(dir, 'data'), 'acme');
    const rep = parseMachineReport({ format: 1, node: 'web-1', agentVersion: 'v0.5', kernel: '6.8.0', mode: 'auto', improvement: 42,
      held: [{ key: 'net.core.somaxconn', value: '8192', original: '4096', phase: 'kept', gain: 42 }], results: [{ key: 'vm.dirty_bytes', outcome: 'rolled back', gain: -3 }],
      symptoms: [{ detector: 'block-queue', device: 'vda' }], events: [{ at: new Date(Date.now() - 60_000).toISOString(), reason: 'Kept', message: 'net.core.somaxconn = 8192' }] });
    st.putMachineReport({ workspace: 'acme', source: 'skt-staging', node: 'web-1', report: rep.machine as unknown as Record<string, unknown>, improvement: rep.machine.improvement, events: rep.events });
    // a report as an older version stored it, without some lists: the page still shows the machine
    st.putMachineReport({ workspace: 'acme', source: 'skt-staging', node: 'web-2', report: { node: 'web-2', mode: 'observe', improvement: 0, disabled: false, held: [] }, improvement: 0, events: [] });
    st.close();
    const fake = fakeOperatorCluster(operatorObjects());
    const token = 'o'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, kube: fake.kube }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    // the first read of the sources
    for (let i = 0; i < 100; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/api/operators/alert-prom-staging/dashboard`, { headers: { Authorization: `Bearer ${token}` } });
      if (r.ok && (await r.json() as { listedAt: number | null }).listedAt) break;
      await new Promise((x) => setTimeout(x, 100));
    }
    const b = await chromium.launch();
    const shot = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      // a cluster with no Knowledge node yet: its node is not found (404) and its Status shows on a small page of its own
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (401|409)/.test(m.text()) && !(/status of 404/.test(m.text()) && m.location().url.includes('/api/knowledge/node/'))) errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // the operators' details on Settings → Operators open the dashboard
      await page.waitForSelector('[data-sources-strip]');
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.click('[data-op-open="alert-prom-staging"]');
      expect(await page.getAttribute('[data-op-drawer] [data-op-page]', 'href')).toBe('#op/alert/alert-prom-staging');
      await page.keyboard.press('Escape');
      // Servers & clusters: the machine the skt-agent reports, a server row; the old Clusters address keeps its chip
      await page.goto(`http://127.0.0.1:${port}/#fleet/servers`);
      await page.waitForSelector('[data-infra-kind=server][aria-pressed=true]');
      expect(await page.getAttribute('[data-place="server:web-1"] [data-place-link]', 'href')).toBe('#knowledge/node/host/web-1?tab=status');
      expect(await page.getAttribute('[data-place="server:web-1"] [data-access]', 'data-access')).toBe('agent:read-only');
      // the one core runs in: its row; its Status tab has its nodes from their NodeTuningStates and the operators read there
      await page.goto(`http://127.0.0.1:${port}/#fleet/clusters`);
      await page.waitForSelector('[data-infra-kind=cluster][aria-pressed=true]');
      await page.waitForSelector('[data-place="cluster:own"]');
      if (shot) await page.screenshot({ path: join(shot, 'servers-clusters.png'), fullPage: true });
      await page.click('[data-place="cluster:own"] [data-place-link]');
      await page.waitForSelector('[data-cluster-page=own] tr[data-node=node-c]');
      expect(await page.locator('[data-cluster-page=own] [data-cluster-op]').count()).toBe(3);
      expect(await page.textContent('[data-cluster-page=own] tr[data-node=node-c]')).toContain('5.15.0');
      if (shot) await page.screenshot({ path: join(shot, 'cluster-status.png'), fullPage: true });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/subnet-aws-org`);
      await page.waitForSelector('[data-op-drawer].open [data-open-dash=subnet-aws-org]');
      expect(await page.locator('[data-op-block] [data-machine], [data-op-drawer] [data-machine]').count()).toBe(0);   // no machines inside an operator's details
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/skt-staging`);
      await page.click('[data-op-drawer].open [data-open-dash=skt-staging]');

      // SKT: measured gains, default and tuned values, symptoms; what the objects lack is said
      await page.waitForSelector('[data-op-dash=skt] [data-gains]');
      expect(page.url()).toContain('#op/skt/skt-staging');
      expect(await page.textContent('[data-status]')).toBe('live data');
      expect(await page.textContent('[data-area=net]')).toContain('42.0%');
      expect(await page.textContent('[data-area=fs]')).toContain('No symptom reported');
      expect(await page.textContent('[data-tile="Nodes watched"] b')).toBe('5');
      expect(await page.locator('[data-node=web-2]').count()).toBe(1);
      expect(await page.textContent('[data-tile="Waiting"] b')).toBe('1');
      expect(await page.textContent('[data-node=node-a]')).toContain('(was 4096)');
      expect(await page.locator('[data-exp]').count()).toBe(3);
      expect(await page.textContent('[data-panel="Events"]')).toContain('web-1: Kept');
      if (shot) await page.screenshot({ path: join(shot, 'op-skt.png'), fullPage: true });
      await page.click('[data-detector=listen-queue]');
      await page.waitForSelector('[data-detector=listen-queue][aria-pressed=true]');
      expect(await page.locator('[data-nodes] tbody tr[data-node]').count()).toBe(2);

      // Alert Operator
      await page.goto(`http://127.0.0.1:${port}/#op/alert/alert-prom-staging`);
      await page.waitForSelector('[data-op-dash=alert] [data-scope=main]');
      expect(await page.textContent('[data-tile="Alerting rules"] b')).toBe('4');
      expect(await page.textContent('[data-tile="Not loaded"] b')).toBe('1');
      expect(await page.locator('[data-rules] tr[data-rule]').count()).toBe(4);
      expect(await page.textContent('[data-team=payments]')).toContain('2 · 2');
      if (shot) await page.screenshot({ path: join(shot, 'op-alert.png'), fullPage: true });
      await page.click('[data-finding-type=Unowned]');
      await page.waitForSelector('[data-finding-type=Unowned][aria-pressed=true]');
      expect(await page.locator('[data-rules] tr[data-rule]').count()).toBe(2);

      // Subnet Operator: a kind it does not have is "not read", the bill is not in its objects
      await page.goto(`http://127.0.0.1:${port}/#op/subnet/subnet-aws-org`);
      await page.waitForSelector('[data-op-dash=subnet] [data-tiles]');
      expect(await page.textContent('[data-tile="Subnets tracked"] b')).toBe('3');
      expect(await page.textContent('[data-tile="Free IPv4 addresses"] b')).toBe('360');
      expect(await page.textContent('[data-panel="Recent imports"] [data-empty]')).toContain('Not read');
      expect(await page.locator('[data-panel="Network cost"] [data-empty]').count()).toBe(1);
      expect(await page.locator('[data-unmanaged]').count()).toBe(2);
      if (shot) await page.screenshot({ path: join(shot, 'op-subnet.png'), fullPage: true });

      // settings while changes are off: a calm banner says so and why, every control is shown read-only with that reason
      await page.goto(`http://127.0.0.1:${port}/#op/skt/skt-staging/settings`);
      await page.waitForSelector('[data-setting="TuningPolicy/api"]');
      expect(await page.getAttribute('[data-changes]', 'data-changes')).toBe('off');
      expect(await page.textContent('[data-changes]')).toContain('Changes are off for this cluster: dop only reads it. Turning them on needs a person: no kubernetes tool server has spec.changes');
      expect(await page.textContent('[data-machine-config=web-1]')).toContain('/etc/skt/config.yaml');
      const tp = '[data-setting="TuningPolicy/api"]';
      expect(await page.getAttribute(`${tp} fieldset`, 'title')).toContain('no kubernetes tool server has spec.changes');
      const off = (sel: string) => page.$eval(sel, (e) => e.matches(':disabled'));
      expect(await off(`${tp} [data-field=mode] > .dd-btn`)).toBe(true);
      expect(await off(`${tp} [data-allow="queue/scheduler"]`)).toBe(true);
      expect(await off(`${tp} [data-allow-all]`)).toBe(true);
      expect(await page.locator(`${tp} [data-plan-btn]`).count()).toBe(0);
      expect(await page.getAttribute(`${tp} [data-yaml]`, 'readonly')).toBe('');
      // the picker still shows what is allowed and what runs now
      expect(await page.isChecked(`${tp} [data-allow="net.core.somaxconn"]`)).toBe(true);
      expect(await page.textContent(`${tp} [data-param="net.core.somaxconn"]`)).toMatch(/now 8192.*proposed/);
      expect(await page.textContent(`${tp} [data-allow-count]`)).toBe('2 of 27 allowed');
      await page.click(`${tp} [data-field=mode] > .dd-btn`, { force: true }).catch(() => undefined);
      expect(await page.locator('.dd-pop').count()).toBe(0);
      if (shot) {
        await page.screenshot({ path: join(shot, 'op-skt-settings.png'), fullPage: true });
        await page.screenshot({ path: join(shot, 'skt-off-light.png'), fullPage: true });
        await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
        await page.reload();
        await page.waitForSelector(tp);
        await page.screenshot({ path: join(shot, 'skt-off-dark.png'), fullPage: true });
        await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload();
        await page.waitForSelector(tp);
        await page.screenshot({ path: join(shot, 'skt-off-390.png'), fullPage: true });
        await page.setViewportSize({ width: 1360, height: 900 });
      }
      const refused = await page.evaluate(async () => {
        const r = await fetch('/api/operators/skt-staging/settings/propose', { method: 'POST', credentials: 'same-origin', headers: { 'X-DOP': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'TuningPolicy', name: 'api', spec: { nodeSelector: {}, mode: 'rollout' } }) });
        return { status: r.status, body: await r.json() as { error: string } };
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toContain('changes are off for this cluster');
      await page.goto(`http://127.0.0.1:${port}/#op/alert/alert-prom-staging/settings`);
      await page.waitForSelector('[data-setting="AlertScope/main"] input[data-field="prometheus.url"]');
      expect(await page.locator('[data-readonly]').count()).toBe(4);
      expect(fake.writes).toEqual([]);
      expect(errors).toEqual([]);
    } catch (e) {
      // where it stopped, for the person reading the failure
      if (shot) for (const p of b.contexts().flatMap((c) => c.pages())) await p.screenshot({ path: join(shot, 'op-failed.png'), fullPage: true }).catch(() => undefined);
      throw e;
    } finally { await b.close(); ac.abort(); await done; }
  }, 90_000);

  it('sign in to SKT settings with changes on: a group, all and none, a filter; review shows the diff, saving makes a W1 proposal', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-skton-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    writeFileSync(join(agents, 'sources.yaml'), '---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: skt-staging, workspace: acme }\nspec: { type: skt, inCluster: true }\n');
    // changes on: the kubernetes tool server may change objects in the operators' namespace (as approved steps)
    writeFileSync(join(agents, 'tools/cluster.yaml'), `${readFileSync(join(agents, 'tools/cluster.yaml'), 'utf8')}  changes:\n    namespaces:\n      - { namespace: hypersurgery, environment: prod }\n`);
    const fake = fakeOperatorCluster(operatorObjects());
    const token = 's'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, kube: fake.kube }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    for (let i = 0; i < 100; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/api/operators/skt-staging/settings`, { headers: { Authorization: `Bearer ${token}` } });
      if (r.ok && (await r.json() as { listedAt: number | null }).listedAt) break;
      await new Promise((x) => setTimeout(x, 100));
    }
    const b = await chromium.launch();
    const shots = process.env.DOP_SHOTS;
    const shot = async (page: Page, name: string, full = true) => { if (shots) await page.screenshot({ path: join(shots, `skt-${name}.png`), fullPage: full }); };
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#op/skt/skt-staging/settings`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      const tp = '[data-setting="TuningPolicy/api"]';
      await page.waitForSelector(`${tp} [data-allow-all]`);
      expect(await page.getAttribute('[data-changes]', 'data-changes')).toBe('on');
      expect(await page.locator(`${tp} fieldset:disabled`).count()).toBe(0);
      const count = () => page.textContent(`${tp} [data-allow-count]`);
      const state = (sel: string) => page.$eval(sel, (e) => { const c = e as HTMLInputElement; return c.indeterminate ? 'some' : c.checked ? 'all' : 'none'; });
      expect(await count()).toBe('2 of 27 allowed');
      expect(await state(`${tp} [data-allow-group=network]`)).toBe('some');
      expect(await state(`${tp} [data-allow-all]`)).toBe('some');
      // a whole group at once
      await page.check(`${tp} [data-allow-group=disk]`);
      expect(await page.isChecked(`${tp} [data-allow="queue/read_ahead_kb"]`)).toBe(true);
      expect(await count()).toBe('5 of 27 allowed');
      expect(await page.textContent(`${tp} [data-allow-sec=disk] .pk-n`)).toBe('3 of 3');
      await shot(page, 'on-light');
      // a filter: "Select all" then means the ones shown
      await page.fill(`${tp} [data-allow-filter]`, 'inotify');
      expect(await page.locator(`${tp} [data-param]:visible`).count()).toBe(2);
      expect(await page.textContent(`${tp} .pk-all`)).toContain('Select all shown');
      await page.check(`${tp} [data-allow-all]`);
      await page.fill(`${tp} [data-allow-filter]`, '');
      expect(await count()).toBe('7 of 27 allowed');
      expect(await state(`${tp} [data-allow-group=files]`)).toBe('some');
      // all, then none, then the disk group again; a click on the card toggles it as well
      await page.check(`${tp} [data-allow-all]`);
      expect(await count()).toBe('27 of 27 allowed');
      expect(await state(`${tp} [data-allow-group=memory]`)).toBe('all');
      await page.uncheck(`${tp} [data-allow-all]`);
      expect(await count()).toBe('0 of 27 allowed');
      await page.check(`${tp} [data-allow-group=disk]`);
      await page.click(`${tp} [data-param="vm.max_map_count"] .pk-m`);
      expect(await page.isChecked(`${tp} [data-allow="vm.max_map_count"]`)).toBe(true);
      // keyboard: Space on a focused box
      await page.focus(`${tp} [data-allow="kernel.pid_max"]`);
      await page.keyboard.press('Space');
      expect(await count()).toBe('5 of 27 allowed');
      await pick(page, `${tp} [data-field=mode]`, 'rollout');
      // review: exactly what will be proposed, and that it is a proposal for a person
      await page.click(`${tp} [data-plan-btn]`);
      await page.waitForSelector('[data-plan=allowed]');
      expect(await page.textContent('[data-plan]')).toContain('a second person approves it (W1)');
      const diff = await page.textContent('[data-diff]');
      expect(diff).toContain('spec.mode: "canary" → "rollout"');
      expect(diff).toContain('spec.allow: + "queue/scheduler"');
      expect(diff).toContain('spec.allow: − "net.core.somaxconn"');
      await shot(page, 'on-review');
      await page.fill('[data-why]', 'disk detectors fire on the api pool');
      await page.click('[data-propose]');
      await page.waitForSelector('[data-proposed]');
      const key = (await page.getAttribute('[data-proposed]', 'data-proposed'))!;
      expect(await page.getAttribute('[data-proposed] a', 'href')).toBe(`#task/${key}`);
      await page.waitForSelector('[data-proposed-state=AwaitingApproval]', { timeout: 15_000 });
      expect(fake.writes).toEqual([]);
      await shot(page, 'on-proposed');
      // dark and a phone
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await page.reload();
      await page.waitForSelector(`${tp} [data-allow-all]`);
      await page.check(`${tp} [data-allow-group=memory]`);
      await shot(page, 'on-dark');
      await page.evaluate(() => localStorage.setItem('dop-theme', 'light'));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await page.waitForSelector(`${tp} [data-allow-all]`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await shot(page, 'on-390');
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 120_000);

  it('sign in, To send: the counter in the menu, a reply in the ticket\'s language, Regenerate with an instruction and back, edit and Ctrl+Enter, Discard', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ob-'));
    const shots = process.env.DOP_SHOTS;
    const store = new SqliteStateStore(':memory:');
    const cat = loadCatalogue(EXAMPLES);
    for (const [key, title, body] of [['PLAT-9', 'Rotate the staging TLS certificate', 'It expires next week.'], ['PLAT-10', 'Обновить сертификат на проде', 'Сертификат истекает в пятницу, нужен новый.']] as const) {
      store.upsertTask({ key, workspace: 'acme', title, state: 'Executing' });
      store.audit({ task: key, actor: 'jira:platform-jira', kind: 'ticket', data: { key, title, body } });
    }
    store.audit({ task: 'PLAT-9', actor: 'core', kind: 'ticket.note', data: { step: 'cause', text: 'Root cause: the renewal job (W0) lost its token.' } });
    store.audit({ task: 'PLAT-9', actor: 'reporter', kind: 'report', data: { outcome: 'done', summary: 'renewed the certificate', links: [] } });
    store.audit({ task: 'PLAT-10', actor: 'coordinator', kind: 'question', data: { questions: ['Which domain?'] } });
    const LONG = "Good news: we've renewed the staging TLS certificate, and it's valid for another 90 days. Let us know if anything looks off.";
    const model = new ScriptedModel({ structured: { report: (req) => ({ text: req.prompt.includes('The person asks for: shorter') ? 'Done: the certificate is renewed.'
      : req.prompt.includes('Language: Russian') ? 'Здравствуйте! Подскажите, пожалуйста, для какого домена нужен сертификат?'
        : req.prompt.includes('what went wrong') ? 'We found the cause: the renewal job had lost its access token.' : LONG }) } });
    const posted: { key: string; text: string }[] = [];
    const t: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async (key, _o, text) => { posted.push({ key, text }); return 'posted'; }, transition: async () => 'moved' };
    const outbox = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test' });
    await new Daemon({ operator: {} as never, store, trackers: [t], outbox }).flush();
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann');
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, trackers: () => [t], trackersWrite: () => true, outbox, ui: (p) => uiFile(p) });
    const { port } = await api.listen(0);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });   // confirm() before Discard
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top][data-n="3"]');
      // every message to send is a card of its own in Needs you, counted in the menu
      expect(await page.textContent('nav a[href="#inbox"] .n')).toBe('3');
      expect(await page.locator('[data-needs-top] [data-sec=outbox]').count()).toBe(3);
      // a row each, Send in the row; a click opens the message to edit
      expect(await page.locator('[data-needs-top] [data-sec=outbox] > .nline [data-outbox-send]').count()).toBe(3);
      expect(await page.getAttribute('[data-itab=needs]', 'class')).toContain('hot');
      await openNeeds(page);
      const sum = '[data-outbox][data-kind=summary]';
      expect(await page.inputValue(`${sum} textarea`)).toBe(LONG);
      expect(await page.textContent(`${sum} [data-target=jira]`)).toBe('Jira');
      expect(await page.getAttribute(`${sum} a.key`, 'href')).toBe('#task/PLAT-9');
      expect(await page.inputValue('[data-outbox][data-kind=question] textarea')).toMatch(/^Здравствуйте!/);
      expect(await page.textContent('[data-outbox][data-kind=question]')).toContain('in Russian');
      expect(await page.inputValue('[data-outbox][data-kind=root-cause] textarea')).not.toContain('W0');
      if (shots) await page.screenshot({ path: join(shots, 'outbox-inbox.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (shots) await page.screenshot({ path: join(shots, 'outbox-phone.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });

      // Regenerate with an instruction: a new version, the old one kept; back to it from the versions
      await page.fill(`${sum} [data-outbox-instruction]`, 'shorter');
      await page.click(`${sum} [data-outbox-regen]`);
      await page.waitForFunction((s) => (document.querySelector(`${s} textarea`) as HTMLTextAreaElement | null)?.value === 'Done: the certificate is renewed.', sum);
      await page.click(`${sum} [data-outbox-versions] > .dd-btn`);
      expect(await page.locator('.dd-pop [role=option]').count()).toBe(2);
      expect(await page.textContent('.dd-pop')).toContain('“shorter”');
      await page.keyboard.press('Escape');
      if (shots) await page.screenshot({ path: join(shots, 'outbox-regenerated.png'), fullPage: true });
      await pick(page, `${sum} [data-outbox-versions]`, '0');
      await page.waitForFunction(([s, l]) => (document.querySelector(`${s} textarea`) as HTMLTextAreaElement | null)?.value === l, [sum, LONG] as const);

      // the person's edit is what goes out: Ctrl+Enter sends
      await page.fill(`${sum} textarea`, 'Renewed: valid for 90 more days. Thanks for the heads-up!');
      await page.press(`${sum} textarea`, 'Control+Enter');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top][data-n="2"]');
      expect(posted).toEqual([{ key: 'PLAT-9', text: 'Renewed: valid for 90 more days. Thanks for the heads-up!' }]);
      expect(store.auditOf(['outbox.sent'])[0]).toMatchObject({ actor: 'ann', data: { modelText: LONG, edited: true } });

      // Discard: never sent
      await page.click('[data-outbox][data-kind=root-cause] [data-outbox-discard]');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top][data-n="1"]');
      await page.click('[data-needs-top] [data-sec=outbox] [data-outbox-send]');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=outbox]', { state: 'detached' });
      expect(posted.map((p) => p.key)).toEqual(['PLAT-9', 'PLAT-10']);
      expect(posted[1]!.text).toMatch(/^Здравствуйте!/);

      // the task's page: what went out, and what was discarded
      await page.goto(`http://127.0.0.1:${port}/#task/PLAT-9`);
      await page.waitForSelector('[data-outbox-done]');
      expect(await page.locator('[data-outbox-done]').count()).toBe(2);
      expect(await page.textContent('main')).toContain('sent by ann');
      if (shots) await page.screenshot({ path: join(shots, 'outbox-task.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally { await b.close(); await api.close(); }
  }, 60_000);

  it('connect a service: stored, tested, used, its value never shown; the next resource is drafted', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-cn-'));
    const token = 'u'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const shot = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/connections`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // the one add is + Connect a system (owner 2026-12-28); every system is a card on it (owner 2026-12-29), the ones
      // stored as a connection too
      await page.click('.phd [data-add="#connect"]');
      await page.waitForSelector('[data-provider=jenkins]');
      if (shot) await page.screenshot({ path: join(shot, 'connect.png'), fullPage: true });
      // GitLab takes a new Git token in its own step 1; Plain Git is a card of its own whose form stores it under a name
      expect(await page.getAttribute('[data-provider=git] .cn-pmain', 'href')).toBe('#connect/other/git');
      await page.goto(`http://127.0.0.1:${port}/#connection/new/git/git`);
      await page.waitForFunction(() => location.hash === '#connect/other/git/git');
      await page.waitForSelector('#connsave');
      await page.fill('[data-field=host]', '127.0.0.1:1');       // nothing listens: the test fails, the value stays stored
      await page.fill('[data-field=username]', 'bot');
      await page.click('#connsave');
      await page.waitForFunction(() => document.querySelector('.err')!.textContent !== '');
      await page.waitForTimeout(1500);                            // live updates do not wipe a half-filled form
      expect(await page.inputValue('[data-field=username]')).toBe('bot');
      await page.fill('[data-field=token]', 'git-secret-value');
      await page.click('#connsave');
      await page.waitForSelector('#conntest');
      await page.waitForSelector('[data-test=failed]');
      expect(await page.content()).not.toContain('git-secret-value');
      expect(await page.inputValue('[data-field=token]')).toBe('');
      if (shot) await page.screenshot({ path: join(shot, 'connection.png'), fullPage: true });
      await page.click('#connnext');
      await page.waitForSelector('#edyaml');
      expect(await page.inputValue('#edyaml')).toContain('type: git-https');
      await page.waitForFunction(() => !(document.getElementById('edsave') as HTMLButtonElement).disabled);
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/connections`);
      await page.waitForSelector('[data-conn=git]');
      if (shot) await page.screenshot({ path: join(shot, 'settings.png') });
      await page.setViewportSize({ width: 390, height: 800 });
      if (shot) await page.screenshot({ path: join(shot, 'phone.png') });
      // All sign-ins → Stored by dop: Edit opens its page, Test and Delete act in place
      await page.setViewportSize({ width: 1280, height: 900 });
      expect(page.url()).toMatch(/#connections\/sign-ins\/stored$/);
      expect(await page.textContent('[data-conn=git]')).toContain('token');
      await page.click('[data-conn=git] [data-conn-edit]');
      await page.waitForSelector('#conndel');
      expect(await page.getAttribute('[data-conn-back]', 'href')).toBe('#connections/sign-ins/stored');
      await page.click('[data-conn-back]');
      await page.waitForSelector('[data-conn=git] [data-conn-test]');
      await page.click('[data-conn=git] [data-conn-test]');
      await page.waitForSelector('#toast.on:has-text("git")');
      await page.click('[data-conn-del=git]');
      await page.waitForSelector('[data-conn=git]', { state: 'detached' });
      await page.waitForSelector('[data-cred-filter=stored]', { state: 'attached' });
      expect(await page.locator('[data-conn]').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('connect a service: a Prometheus for monitoring, a query tried, the ToolServer drafted; a task shows its evidence, a finding checks its rule', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-mon-'));
    // a small Prometheus API: up is 1, a range has 30 points
    const prom = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      const json = (o: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const q = u.searchParams.get('query') ?? '';
      if (u.pathname === '/api/v1/query') return json({ status: 'success', data: q === '1' ? { resultType: 'scalar', result: [1, '1'] } : { resultType: 'vector', result: [{ metric: { __name__: 'up', job: 'api' }, value: [1, '1'] }] } });
      if (u.pathname === '/api/v1/query_range') { const st = Number(u.searchParams.get('start')), step = Number(u.searchParams.get('step')); return json({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { job: 'api' }, values: Array.from({ length: 30 }, (_, i) => [st + i * step, String(0.1 + (i % 4) / 10)]) }] } }); }
      if (u.pathname === '/api/v1/status/buildinfo') return json({ status: 'success', data: { version: '3.0.0' } });
      res.writeHead(404); res.end('{}');
    });
    await new Promise<void>((r) => prom.listen(0, '127.0.0.1', r));
    const promUrl = `http://127.0.0.1:${(prom.address() as AddressInfo).port}`;
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    writeFileSync(join(agents, 'am.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: am, workspace: acme }\nspec:\n  type: alertmanager\n  alertmanager: { receive: true }\n');
    const token = 'w'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const st = openProfileState(join(dir, 'data'), 'acme');
    st.upsertTask({ key: 'OPS-7', workspace: 'acme', title: 'errors after the deploy', state: 'Done' });
    const ev = (phase: string, value: number, more: Record<string, unknown> = {}) => st.audit({ task: 'OPS-7', actor: phase === 'after' ? 'core' : 'agent', kind: `evidence.${phase}`, data: { phase, label: 'error rate', connection: 'prom', kind: 'range', query: 'sum(rate(http_requests_total{code=~"5.."}[5m]))', windowS: 3600, stepS: 60, value, series: [{ labels: '{}', value }], points: Array.from({ length: 20 }, (_, i) => [1000 + i * 60, value + (i % 3) / 100]), at: Date.now() - 60_000, by: phase === 'after' ? 'core' : 'agent', ...more } });
    ev('before', 0.25); ev('after', 0.05, { before: { at: Date.now() - 120_000, value: 0.25 }, change: -0.2, changePct: -80 });
    st.upsertFinding({ workspace: 'acme', kind: 'alert', key: 'alert:am:f1', title: 'HighErrors on api', figure: 4, proposal: 'Look at the errors.', hours: null, data: { source: 'am', alert: 'HighErrors', severity: 'critical', expr: 'sum(rate(errors[5m])) > 0.1', labels: { instance: 'api-1:9100' }, annotations: {}, state: 'firing' } });
    st.close();
    const b = await chromium.launch();
    const shot = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/connections`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // the one add is + Connect a system (owner 2026-12-28); a system without a card there is stored as a connection from it
      await page.click('.phd [data-add="#connect"]');
      await page.waitForSelector('[data-connect-group=monitoring] h2:has-text("Monitoring")');
      for (const p of ['loki', 'grafana']) await page.waitForSelector(`[data-connect-group=monitoring] [data-provider=${p}]`);
      // Prometheus is one card: its tools for agents, and from its step 1 the login dop itself queries with
      await page.click('[data-connect-group=monitoring] [data-connect-system=prometheus]');
      await page.click('[data-connect-add-token]');
      await page.waitForFunction(() => location.hash === '#connect/other/prometheus');
      await page.fill('[data-field=name]', 'prom');
      await page.fill('[data-field=url]', promUrl);
      await page.fill('[data-field=allow]', '^up$\n^sum');
      await page.click('#connsave');
      await page.waitForSelector('[data-test=ok]');
      // try a query: the value now, then the last hour with its chart; a query outside the allow-list is refused
      await page.waitForSelector('[data-montry=prom]');
      await page.click('[data-monrun]');
      await page.waitForFunction(() => document.querySelector('[data-monresult=instant] [data-value]')?.textContent === '1');
      expect(await page.textContent('[data-monresult] [data-promql]')).toBe('up');
      await pick(page, '[data-monkind]', 'range');
      await page.click('[data-monrun]');
      await page.waitForSelector('[data-monresult=range] [data-mspark]');
      if (shot) await page.screenshot({ path: join(shot, 'monitoring-try.png'), fullPage: true });
      await page.fill('[data-monquery]', 'node_memory_MemFree_bytes');
      await page.click('[data-monrun]');
      await page.waitForFunction(() => /allows only queries that match/.test(document.querySelector('[data-monerr]')?.textContent ?? ''));
      // the next step: a ToolServer of type monitoring for agents
      await page.click('#connnext');
      await page.waitForSelector('#edyaml');
      expect(await page.inputValue('#edyaml')).toContain('type: monitoring');
      await page.waitForFunction(() => !(document.getElementById('edsave') as HTMLButtonElement).disabled);
      // the task: before and after with the change, the chart and the PromQL used
      await page.goto(`http://127.0.0.1:${port}/#task/OPS-7`);
      await page.waitForSelector('[data-evidence=before] [data-mspark]');
      expect(await page.textContent('[data-evidence=after] [data-ev-change]')).toBe('-80%');
      expect(await page.textContent('[data-evidence=after] [data-ev-value]')).toBe('0.05');
      expect(await page.textContent('[data-evidence=before] [data-promql]')).toContain('http_requests_total');
      if (shot) await page.screenshot({ path: join(shot, 'monitoring-evidence.png'), fullPage: true });
      // a finding: links into the monitoring with its rule, and Check now
      await page.goto(`http://127.0.0.1:${port}/#improve`);
      await page.click('[data-blk=proposals] [data-fold-toggle=proposals]');   // folded at first (owner 2026-12-28)
      await page.waitForSelector('[data-finding-metrics] a');
      expect(await page.getAttribute('[data-finding-metrics] a', 'href')).toContain(`${promUrl}/graph?g0.expr=`);
      await page.click('[data-check-now]');
      await page.waitForSelector('[data-check-out] [data-monresult=range] [data-mspark]');
      if (shot) await page.screenshot({ path: join(shot, 'monitoring-finding.png'), fullPage: true });
      expect(await page.content()).not.toContain(token);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; prom.close(); }
  }, 60_000);

  it('connect a service: the Hyperhands page asks for consent before linking; the MCP page makes a scoped token once', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-hh-'));
    const token = 'h'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const shot = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#connections/reads`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.click('[data-conn-hyperhands]');
      await page.waitForURL(/#settings\/infrastructure\/hyperhands$/);
      await page.waitForSelector('[data-link-form]');
      expect(await page.isDisabled('#hhlink')).toBe(true);
      expect(await page.isDisabled('[data-link-form] input[data-scope=health]')).toBe(true);
      expect(await page.textContent('[data-never]')).toContain('secrets, credential values');
      // compact (owner 2026-12-27): the code field as wide as a code, the two tick lists side by side, the boxes box-sized
      const lay = await page.evaluate(() => {
        const r = (s: string) => document.querySelector(s)!.getBoundingClientRect();
        return { code: r('[data-field=code]').width, sees: r('[data-hh-sees]'), sends: r('[data-hh-sends]'), box: r('[data-link-form] input[data-scope=tasks]').width };
      });
      expect(lay.code).toBeLessThan(320);
      expect(lay.sends.left).toBeGreaterThan(lay.sees.right);
      expect(Math.abs(lay.sends.top - lay.sees.top)).toBeLessThan(4);
      expect(lay.box).toBeLessThan(24);
      await page.fill('[data-field=code]', 'HHL-0000-0000-0000');
      await page.fill('[data-field=url]', 'http://127.0.0.1:1');
      await page.check('[data-consent]');
      expect(await page.isDisabled('#hhlink')).toBe(false);
      if (shot) await page.screenshot({ path: join(shot, 'hyperhands.png'), fullPage: true });
      await page.click('#hhlink');
      await page.waitForFunction(() => /did not answer/.test(document.querySelector('[data-link-form] .err')!.textContent ?? ''));
      // the old address of MCP lands on its Settings item
      await page.goto(`http://127.0.0.1:${port}/#mcp`);
      await page.waitForURL(/#settings\/access\/tokens\/mcp$/);
      await page.click('[data-mcp-new]');
      await page.waitForSelector('#mcpmake');
      await page.fill('[data-field=name]', 'claude-laptop');
      await page.click('#mcpmake');
      await page.waitForSelector('[data-mcp-token]');
      const made = (await page.textContent('[data-mcp-token]'))!.trim();
      expect(made).toMatch(/^dopmcp_/);
      if (shot) await page.screenshot({ path: join(shot, 'mcp.png'), fullPage: true });
      // the token works on /api/mcp and lists the read tools only
      const r = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${made}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      const names = ((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
      expect(names).toContain('list_tasks');
      expect(names).not.toContain('open_task');
      await page.reload();
      await page.waitForSelector('[data-mcp-token-row=claude-laptop]');
      expect(await page.content()).not.toContain(made);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('decisions: sign in, a question asked through MCP is at the top of the Inbox; the person answers with the recommended option; history and filters (1280 and 390)', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-dec-'));
    const token = 'd'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const base = `http://127.0.0.1:${port}`;
    // an MCP token for a helper, made through the normal token API, then a question asked with it
    const made = await (await fetch(`${base}/api/settings/mcp/coordinator`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make', scopes: ['decisions:ask', 'decisions:read'] }) })).json() as { token: string };
    const ask = async (args: Record<string, unknown>) => ((await (await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${made.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_decision', arguments: args } }) })).json()) as { result: { structuredContent: { decision: { id: number } } } }).result.structuredContent.decision.id;
    const id = await ask({ title: 'Stripe fee', question: 'Кто платит комиссию Stripe за подписку клиента на решение?', context: 'Комиссия около 1,5% + €0,25. Подробно: https://example.com/fees', urgency: 'high', allow_text: true, tags: ['hyperhands'],
      options: [{ label: 'Включить в цену', description: 'мы платим, цена решения её покрывает', recommended: true }, { label: 'Клиент сверху', description: 'отдельной строкой в счёте' }] });
    const id2 = await ask({ title: 'Pilot terms', question: 'Условия пилота?', allow_text: true, urgency: 'low' });
    const b = await chromium.launch();
    const shot = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await openNeeds(page);
      await page.waitForSelector(`[data-decision="${id}"]`, { state: 'attached' });
      // the most urgent first, with the badge, the colour, the recommended option outlined, the link in the context
      expect(await page.locator('[data-needs-top] [data-sec=decisions]').count()).toBe(2);
      expect(await page.locator('[data-decision]').first().getAttribute('data-decision')).toBe(String(id));
      expect(await page.getAttribute(`[data-decision="${id}"]`, 'data-level')).toBe('high');
      expect(await page.textContent(`[data-decision="${id}"] [data-needs-decision]`)).toBe('Needs your decision');
      expect(await page.locator(`[data-decision="${id}"] [data-recommended]`).count()).toBe(1);
      expect(await page.textContent(`[data-decision="${id}"] [data-recommended]`)).toContain('Включить в цену');
      expect(await page.getAttribute(`[data-decision="${id}"] [data-dec-context] a`, 'href')).toBe('https://example.com/fees');
      expect(await page.getAttribute(`[data-decision="${id}"] [data-dec-context] a`, 'rel')).toBe('noopener noreferrer');
      expect(await page.textContent('nav a[href="#inbox"] .n')).toBe('2');
      if (shot) await page.screenshot({ path: join(shot, 'decisions-1280.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (shot) await page.screenshot({ path: join(shot, 'decisions-390.png'), fullPage: true });
      // answer: the recommended option with a few words
      await page.fill(`[data-dec-text="${id}"]`, 'включаем в цену решения');
      await page.click(`[data-decision="${id}"] [data-recommended]`);
      await page.waitForFunction(() => document.querySelectorAll('[data-needs-top] [data-sec=decisions]').length === 1);
      // what was decided is folded at the bottom of Needs you (#inbox/decisions opens the fold)
      await page.goto(`${base}/#inbox/decisions`);
      await page.waitForSelector(`[data-decision="${id}"][data-status=answered] [data-dec-answer]`);
      const answered = await page.textContent(`[data-decision="${id}"][data-status=answered] [data-dec-answer]`);
      expect(answered).toContain('Включить в цену');
      expect(answered).toContain('ann');
      expect(answered).toContain('включаем в цену решения');
      // the owner changes his mind: Change answer on the decided card, the other option; "changed" and the history show it
      await page.click(`[data-dec-change="${id}"]`);
      await page.waitForSelector(`[data-decision="${id}"][data-editing] [data-dec-option="2"]`);
      expect(await page.inputValue(`[data-dec-text="${id}"]`)).toBe('включаем в цену решения');
      await page.fill(`[data-dec-text="${id}"]`, 'передумал: отдельной строкой');
      await page.click(`[data-decision="${id}"] [data-dec-option="2"]`);
      await page.waitForSelector(`[data-decision="${id}"][data-status=answered][data-revision="2"] [data-dec-changed]`);
      expect(await page.textContent(`[data-decision="${id}"] [data-dec-answer]`)).toContain('Клиент сверху');
      await page.click(`[data-dec-history="${id}"] summary`);
      expect(await page.textContent(`[data-dec-history="${id}"] [data-dec-rev="1"]`)).toContain('Включить в цену');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (shot) await page.screenshot({ path: join(shot, 'decisions-changed-390.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
      if (shot) await page.screenshot({ path: join(shot, 'decisions-changed-1280.png'), fullPage: true });
      // Reopen with a reason: it is back under Needs your decision
      page.once('dialog', (dlg) => dlg.accept('не то выбрал'));
      await page.click(`[data-dec-reopen="${id}"]`);
      await page.waitForSelector(`[data-dec-reopen="${id}"]`, { state: 'detached' });
      await page.goto(`${base}/#inbox/needs`);
      await page.waitForSelector(`[data-decision="${id}"][data-status=open][data-revision="3"]`, { state: 'attached' });
      expect(await page.locator('[data-needs-top] [data-sec=decisions]').count()).toBe(2);
      await openNeeds(page);
      await page.click(`[data-decision="${id}"] [data-recommended]`);
      await page.waitForFunction(() => document.querySelectorAll('[data-needs-top] [data-sec=decisions]').length === 1);
      await openNeeds(page);
      // the free-text bug: the question's own words are never sent as the answer
      await page.fill(`[data-dec-text="${id2}"]`, 'Условия пилота?');
      await page.click(`[data-dec-reply="${id2}"]`);
      await page.waitForTimeout(300);
      expect(await page.locator(`[data-decision="${id2}"][data-status=open]`).count()).toBe(1);
      await page.fill(`[data-dec-text="${id2}"]`, '');
      // a free-text one: the text is the answer
      await page.click(`[data-dec-reply="${id2}"]`);
      await page.waitForTimeout(100);
      expect(await page.locator(`[data-decision="${id2}"][data-status=open]`).count()).toBe(1); // nothing written yet: refused in the page
      await page.fill(`[data-dec-text="${id2}"]`, 'месяц бесплатно');
      await page.click(`[data-dec-reply="${id2}"]`);
      await page.waitForFunction(() => document.querySelectorAll('[data-needs-top] [data-sec=decisions]').length === 0);
      expect(await page.locator('[data-sec=decisions]').count()).toBe(0);
      // the history: both, filtered by status and words
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${base}/#inbox/decisions`);
      await page.waitForSelector('[data-dec-status=all]');
      expect(await page.locator('[data-decision]').count()).toBe(2);
      await page.fill('[data-dec-search]', 'пилот');
      await page.press('[data-dec-search]', 'Enter');
      await expect.poll(() => page.evaluate(() => [document.querySelectorAll('[data-decision]').length, (document.querySelector('[data-dec-search]') as HTMLInputElement | null)?.value, location.hash, document.querySelectorAll('[data-decided-fold]').length].join(' ')), { timeout: 15_000 }).toMatch(/^1 /);
      await page.fill('[data-dec-search]', '');
      await page.press('[data-dec-search]', 'Enter');
      await page.click('[data-dec-status=open]');
      await page.waitForSelector('[data-dec-none]');
      await page.click('[data-dec-status=answered]');
      await page.waitForFunction(() => document.querySelectorAll('[data-decision][data-status=answered]').length === 2);
      if (shot) await page.screenshot({ path: join(shot, 'decisions-history.png'), fullPage: true });
      // the asker reads the answer
      const got = await (await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${made.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_decision', arguments: { id } } }) })).json() as { result: { structuredContent: Record<string, unknown> } };
      expect(got.result.structuredContent).toMatchObject({ status: 'answered', chosen: 'Включить в цену', answeredBy: 'ann', revision: 4, changedAt: expect.any(Number) });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('work board: sign in, "Our development" is the Ours filter of Jobs, live updates, the session with its history, History (1280 and 390)', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-work-'));
    const token = 'w'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', join(EXAMPLES, '../sandbox'), '--data', join(dir, 'data'), '--ws', 'sandbox', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const base = `http://127.0.0.1:${port}`;
    const mk = async (name: string, scopes: string[]) => (await (await fetch(`${base}/api/settings/mcp/${name}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make', scopes }) })).json() as { token: string }).token;
    const dev = await mk('dev-board', ['work:report']);
    const asker = await mk('coordinator', ['decisions:ask']);
    const tool = async (t: string, name: string, args: Record<string, unknown>) => ((await (await fetch(`${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()) as { result: { structuredContent: Record<string, { id: number }> } }).result.structuredContent;
    const dec = (await tool(asker, 'ask_decision', { title: 'Publish the site mirror?', question: 'Publish now?', allow_text: true })).decision.id;
    const nav = (await tool(dev, 'work_start', { title: 'Navigation: Inbox, then Sources', kind: 'feature', product: 'dop', repo: 'acme/dop', key: 'nav', links: ['https://git.example.com/acme/dop/pulls/145'], progress: 'PR open, tests running' })).item.id;
    const site = (await tool(dev, 'work_start', { title: 'Site mirror', product: 'site', key: 'site', status: 'waiting-owner', decision: dec, progress: 'ready to publish' })).item.id;
    const b = await chromium.launch();
    const shot = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // the decision is a row of Needs you, the first tab, which #inbox opens (owner 2026-12-24)
      await page.waitForSelector('[data-itab=needs][aria-selected=true]');
      await page.waitForSelector('[data-itab=needs].hot [data-need-count]');
      await page.click('[data-itab=needs]');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=decisions]');
      expect(await page.locator('[data-needs-top] [data-sec=decisions]').count()).toBe(1);
      await page.goto(`${base}/#inbox/work`);
      await page.waitForFunction(() => location.hash === '#inbox/jobs');
      await page.waitForSelector(`[data-jobs-f=ours][aria-pressed=true]`);
      await page.waitForSelector(`[data-job-row="work-${nav}"]`);
      // the one waiting for you first, linked to its decision, then the running one
      expect(await page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.map((x) => x.getAttribute('data-job-row')))).toEqual([`work-${site}`, `work-${nav}`]);
      expect(await page.textContent(`[data-job-row="work-${site}"] [data-job-chip]`)).toBe('Waiting for you');
      expect(await page.textContent(`[data-job-row="work-${site}"] [data-job-last]`)).toContain(`D-${dec}`);
      // its open decision is right there in its session with its answer box (owner 2026-12-22), and its reference chip
      await page.click(`[data-job-row="work-${site}"] .nti`);
      await page.waitForSelector(`[data-job-detail="work-${site}"] [data-work="${site}"] [data-decision="${dec}"]`);
      expect(await page.textContent(`[data-job-detail="work-${site}"] [data-work-ref="decision:${dec}"]`)).toBe(`D-${dec} open`);
      await page.click(`[data-job-row="work-${nav}"] .nti`);
      await page.waitForSelector(`[data-job-detail="work-${nav}"] [data-work="${nav}"]`);
      expect(await page.getAttribute(`[data-work="${nav}"] [data-work-link=pr]`, 'href')).toBe('https://git.example.com/acme/dop/pulls/145');
      expect(await page.textContent(`[data-work="${nav}"] [data-work-progress]`)).toBe('PR open, tests running');
      if (shot) await page.screenshot({ path: join(shot, 'work-inbox-1280.png'), fullPage: true });
      // live: a report changes the row and the session without a reload
      await tool(dev, 'work_update', { key: 'nav', status: 'waiting-ci', progress: 'CI 3 of 5 green' });
      await page.waitForFunction((id) => document.querySelector(`[data-work="${id}"] [data-work-progress]`)?.textContent === 'CI 3 of 5 green', nav, { timeout: 15_000 });
      expect(await page.textContent(`[data-work="${nav}"] [data-work-chip]`)).toBe('Waiting for CI');
      await page.waitForFunction((id) => document.querySelector(`[data-job-row="work-${id}"] [data-job-last]`)?.textContent === 'CI 3 of 5 green', nav);
      // 390 wide: nothing sticks out
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (shot) await page.screenshot({ path: join(shot, 'work-inbox-390.png'), fullPage: true });
      // done: it stays in Ours today and in Done (the old History lands there); its history is open in the session
      await tool(dev, 'work_done', { key: 'nav', progress: 'merged and live', links: [{ url: 'https://dop.example.com', kind: 'live' }] });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${base}/#inbox/history`);
      await page.waitForSelector(`[data-job-row="work-${nav}"][data-jg=done]`);
      await page.click(`[data-job-row="work-${nav}"] .nti`);
      await page.waitForSelector(`[data-job-detail="work-${nav}"] [data-work="${nav}"][data-work-status=done]`);
      await page.waitForSelector(`[data-work-history="${nav}"][open]`);
      await page.waitForFunction((id) => document.querySelectorAll(`[data-work-history="${id}"] li`).length === 3, nav);
      expect(await page.textContent(`[data-work-history="${nav}"]`)).toContain('merged and live');
      // the history in a colour of its own (owner 2026-12-21): a tinted panel with an accent, newest on top, a dot by
      // state, the time in mono; its text meets AA (body text 7:1) in dusk and in day
      await expect.poll(() => page.$$eval(`[data-work-history="${nav}"] .hi`, (xs) => xs.map((x) => x.getAttribute('data-state'))), { timeout: 10_000 }).toEqual(['done', 'waiting', 'running']);
      // (a live redraw may swap the panel while it is read: read it again)
      const look1 = () => page.$eval(`[data-work-history="${nav}"] .hpanel`, (p) => {
        const rgb = (c: string) => (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
        const lum = (c: number[]) => { const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
        const ratio = (a: string, b: string) => { const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };
        const cs = getComputedStyle(p), bg = cs.backgroundColor;
        const panel = getComputedStyle(p.closest('.witem, .card, main')!).backgroundColor;
        const dot = getComputedStyle(p.querySelector('.hi[data-state=done] .hdot')!).backgroundColor;
        const run = getComputedStyle(p.querySelector('.hi[data-state=running] .hdot')!).backgroundColor;
        return { body: ratio(getComputedStyle(p.querySelector('.hbody')!).color, bg), time: ratio(getComputedStyle(p.querySelector('.hat')!).color, bg),
          mono: /mono|Menlo|Consolas/i.test(getComputedStyle(p.querySelector('.hat')!).fontFamily), accent: parseFloat(cs.borderLeftWidth), tinted: bg !== panel && bg !== 'rgba(0, 0, 0, 0)', dots: dot !== run };
      });
      const look = async () => { for (let i = 0; ; i++) { try { return await look1(); } catch (e) { if (i >= 10) throw e; await page.waitForTimeout(200); } } };
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
        const l = await look();
        expect(l.body, theme).toBeGreaterThanOrEqual(7);
        expect(l.time, theme).toBeGreaterThanOrEqual(4.5);
        expect([l.mono, l.accent >= 2, l.tinted, l.dots], theme).toEqual([true, true, true, true]);
        if (shot) await page.locator(`[data-work="${nav}"]`).screenshot({ path: join(shot, `history-work-1280-${theme === 'dark' ? 'dusk' : 'day'}.png`) });
      }
      if (shot) await page.screenshot({ path: join(shot, 'work-tab-1280.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (shot) {
        for (const theme of ['dark', 'light']) {
          await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
          await page.locator(`[data-work="${nav}"]`).screenshot({ path: join(shot, `history-work-390-${theme === 'dark' ? 'dusk' : 'day'}.png`) }).catch(() => undefined); // a live redraw may swap it
        }
      }
      if (shot) await page.screenshot({ path: join(shot, 'work-tab-390.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('sign in and see an Alertmanager: a rail row, points on the map per host with labels and the runbook, findings in Improve; Servers & clusters joins it with the machines', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-am-'));
    const alerts = readFileSync(join(import.meta.dirname, '../../core/test/fixtures/alertmanager-alerts.json'), 'utf8');
    const am = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(req.url!.startsWith('/api/v2/alerts') ? alerts : '{}'); });
    await new Promise<void>((r) => am.listen(0, '127.0.0.1', r));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    writeFileSync(join(agents, 'alertmanager.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: prom, workspace: acme }\nspec:\n  type: alertmanager\n  alertmanager:\n    url: http://127.0.0.1:${(am.address() as AddressInfo).port}\n    exclude: [{ alertname: Watchdog }]\n`);
    // two machines with skt-agent: node-a.example.com is the host node-a the alerts name (a short name and its FQDN)
    writeFileSync(join(agents, 'skt-hosts.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: skt-hosts, workspace: acme }\nspec: { type: skt, machines: true }\n');
    const st = openProfileState(join(dir, 'data'), 'acme');
    for (const r of [{ node: 'node-a.example.com', improvement: 37, held: [{ key: 'net.core.somaxconn', value: '8192', original: '4096', phase: 'kept', gain: 37 }], events: [{ at: new Date(Date.now() - 120_000).toISOString(), reason: 'Kept', message: 'net.core.somaxconn = 8192' }] },
      { node: 'web-1', mode: 'observe', improvement: 0, symptoms: [{ detector: 'listen-queue' }], suggested: [{ key: 'net.core.somaxconn', from: '4096', to: '8192', reason: 'accept queue overflows' }] }]) {
      const rep = parseMachineReport({ format: 1, agentVersion: 'v0.5', kernel: '6.8.0', mode: 'auto', ...r });
      st.putMachineReport({ workspace: 'acme', source: 'skt-hosts', node: rep.machine.node, report: rep.machine as unknown as Record<string, unknown>, improvement: rep.machine.improvement, events: rep.events });
    }
    st.close();
    const token = 'a'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // Settings → Operators: a tile for the Alertmanager, with what fires
      await page.waitForSelector('[data-sources-strip]');
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=prom] [data-op-firing="2"]', { timeout: 10_000 });
      const shots = process.env.DOP_SHOTS;
      // its details: the firing alerts, its settings and its own dashboard
      await page.click('[data-op-open=prom]');
      await page.waitForSelector('[data-op-drawer] [data-op-alerts=alertmanager] [data-op-alert]');
      expect(await page.getAttribute('[data-op-drawer] [data-op-settings=prom]', 'href')).toBe('#op/alertmanager/prom/settings');
      const dash = page.locator('[data-op-drawer] [data-op-page]');
      expect(await dash.getAttribute('href')).toBe('#op/alertmanager/prom');
      await dash.focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-op-dash=alertmanager] [data-am-firing] tr[data-am-alert]');
      expect(page.url()).toContain('#op/alertmanager/prom');
      const amRows = page.locator('[data-am-firing] tr[data-am-alert]');
      expect(await amRows.count()).toBe(2);
      expect(await amRows.first().getAttribute('data-am-alert')).toBe('alert:prom:a2b3c4d5e6f70812');     // critical first
      expect(await page.textContent('[data-tile=Firing] b')).toBe('2');
      expect(await page.textContent('[data-tile=Critical] b')).toBe('1');
      expect(await page.getAttribute('[data-am-ui]', 'href')).toBe(`http://127.0.0.1:${(am.address() as AddressInfo).port}/`);
      expect(await page.getAttribute('tr[data-am-alert="alert:prom:a2b3c4d5e6f70812"] [data-am-finding]', 'href')).toBe('#inbox/findings/alert%3Aprom%3Aa2b3c4d5e6f70812');
      expect(await page.textContent('tr[data-am-alert="alert:prom:a2b3c4d5e6f70812"]')).toContain('node-b does not answer');
      await page.click('tr[data-am-alert="alert:prom:6f1c2a9d0e4b7a31"] summary');
      expect(await page.textContent('tr[data-am-alert="alert:prom:6f1c2a9d0e4b7a31"] [data-am-labels]')).toContain('/var');
      if (shots) {
        await page.screenshot({ path: join(shots, 'am-dashboard-desktop-light.png'), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(200);
        await page.screenshot({ path: join(shots, 'am-dashboard-390.png'), fullPage: true });
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
        await page.waitForSelector('[data-op-tile=prom]');
        await page.screenshot({ path: join(shots, 'am-inbox-rail.png') });
        await page.goto(`http://127.0.0.1:${port}/#op/alertmanager/prom`);
        await page.waitForSelector('[data-am-firing] tr[data-am-alert]');
      }
      // filter by severity, then by host
      await page.click('[data-am-sev=warning]');
      await page.waitForSelector('[data-am-sev=warning][aria-pressed=true]');
      expect(await amRows.count()).toBe(1);
      await page.click('[data-am-sev=""]');
      await page.waitForSelector('[data-am-sev=""][aria-pressed=true]');
      await pick(page, '[data-am-host]', 'node-b');
      await page.waitForSelector('[data-am-host-pick=node-b][aria-pressed=true]');
      expect(await amRows.count()).toBe(1);
      expect(await amRows.first().getAttribute('data-am-alert')).toBe('alert:prom:a2b3c4d5e6f70812');
      // its settings: how the source is read
      await page.click('[data-settings-tab]');
      await page.waitForSelector('[data-am-settings=pull]');
      expect(await page.textContent('[data-am-settings]')).toContain('Watchdog');
      // Settings → Operators: the same button in its details
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/prom`);
      await page.waitForSelector('[data-op-drawer].open a.btn[data-open-dash=prom]');
      expect(await page.getAttribute('[data-op-drawer] [data-open-dash=prom]', 'href')).toBe('#op/alertmanager/prom');
      // Operators: one tile per source, no machine inside; what it read is in its details
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=prom]');
      expect(await page.locator('[data-op-block] [data-machine]').count()).toBe(0);
      if (shots) await page.screenshot({ path: join(shots, 'infra-operators.png'), fullPage: true });
      await page.click('[data-op-open=prom]');
      await page.waitForSelector('[data-op-drawer].open [data-op-lastread]');
      expect(await page.textContent('[data-op-drawer] [data-op-lastread]')).toContain('3 alerts active');
      await page.keyboard.press('Escape');
      await page.click('[data-op-open=skt-hosts]');
      await page.waitForSelector('[data-op-drawer].open [data-op-reads]');
      expect(await page.textContent('[data-op-drawer] [data-op-reads]')).toContain('skt-agent reports of 2 machines');
      await page.keyboard.press('Escape');
      // Servers & clusters (Fleet's server cards until 2026-12-26): one row per host, the agent's report and the alerts
      // about it joined by name; the fault first
      await page.goto(`http://127.0.0.1:${port}/#fleet/all`);
      await page.waitForSelector('[data-place="server:node-a.example.com"]');
      expect(new URL(page.url()).hash).toBe('#settings/infrastructure/servers');
      await page.click('[data-infra-kind=server]');
      expect(await page.$$eval('[data-infra-table=places] tr[data-place]', (xs) => xs.map((x) => x.getAttribute('data-place')).sort())).toEqual(['server:node-a.example.com', 'server:node-b', 'server:web-1']);
      expect(await page.getAttribute('[data-place="server:node-b"]', 'data-attn')).toBe('1');
      expect(await page.getAttribute('[data-place="server:node-a.example.com"] [data-access]', 'data-access')).toBe('agent:read-only');
      expect(await page.textContent('[data-place="server:node-a.example.com"] [data-place-findings]')).toMatch(/^[1-9]/);
      expect(await page.getAttribute('[data-place="server:node-a.example.com"] [data-place-findings]', 'href')).toBe('#inbox/findings?q=node-a.example.com');
      await page.fill('[data-infra-search]', 'node-a');       // the short name finds it too
      expect(await page.$$eval('[data-infra-table=places] tr[data-place]', (xs) => xs.map((x) => x.getAttribute('data-place')))).toEqual(['server:node-a.example.com']);
      if (shots) await page.screenshot({ path: join(shots, 'infra-servers.png'), fullPage: true });
      // its Status tab: now (state, alerts, disk), the parameters default → tuned, the curve, the alerts with their labels
      await page.click('[data-place="server:node-a.example.com"] [data-place-link]');
      await page.waitForSelector('[data-server-page="node-a.example.com"] tr[data-param="net.core.somaxconn"]');
      expect(page.url()).toContain('#knowledge/node/host/node-a.example.com?tab=status');
      expect(await page.textContent('[data-status-row=alerts]')).toMatch(/^1/);
      expect(await page.textContent('[data-status-row=disk]')).toContain('DiskWillFillIn24h');
      const row = await page.textContent('tr[data-param="net.core.somaxconn"]');
      expect(row).toContain('4096');
      expect(row).toContain('+37%');
      expect(await page.textContent('[data-server-page] tr[data-alert=DiskWillFillIn24h]')).toContain('mountpoint=/var');
      if (shots) await page.screenshot({ path: join(shots, 'host-status.png'), fullPage: true });
      await page.goto(`http://127.0.0.1:${port}/#fleet/server/NODE-A`);                   // the old address, the short name: its Status
      await page.waitForSelector('[data-server-page="node-a.example.com"]');
      expect(new URL(page.url()).hash).toBe('#knowledge/node/host/NODE-A?tab=status');
      await page.goto(`http://127.0.0.1:${port}/#knowledge/node/host/db-9?tab=status`);
      await page.waitForSelector('[data-knode-missing]');      // nothing known of it: no page of its own
      // Improve: each alert a finding with its labels, ready for "Create ticket"
      await page.goto(`http://127.0.0.1:${port}/#improve`);
      await page.click('[data-blk=proposals] [data-fold-toggle=proposals]');   // folded at first (owner 2026-12-28)
      await page.waitForSelector('[data-finding="alert:prom:6f1c2a9d0e4b7a31"] [data-ticket]');
      expect(await page.textContent('[data-finding="alert:prom:6f1c2a9d0e4b7a31"]')).toContain('device=/dev/sda1');
      expect(await page.textContent('[data-finding="alert:prom:a2b3c4d5e6f70812"] .pill')).toContain('critical');
      expect(await page.locator('[data-finding="alert:prom:00000000000000aa"]').count()).toBe(0);   // excluded
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-alertmanager-improve.png'), fullPage: true });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; am.close(); }
  }, 60_000);

  it('sign in and see a pushed Alertmanager: stale before its first webhook, its token made once in Settings, then the push in Servers & clusters', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-amw-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    writeFileSync(join(agents, 'infra-alerts.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: infra-alerts, workspace: acme }\nspec:\n  type: alertmanager\n  alertmanager: { receive: true }\n');
    const hook = readFileSync(join(import.meta.dirname, '../../core/test/fixtures/alertmanager-webhook-firing.json'), 'utf8');
    const token = 'b'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-sources-strip]');
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=infra-alerts] .opt-why:has-text("no push yet")', { timeout: 10_000 });
      // Pollers: on, but amber, with why
      await page.goto(`http://127.0.0.1:${port}/#pollers`);
      await page.waitForSelector('[data-poller="source:infra-alerts"] [data-state=stale]');
      expect(await page.textContent('[data-poller="source:infra-alerts"]')).toContain('Alertmanager webhook');
      expect(await page.textContent('[data-poller="source:infra-alerts"] [data-stale]')).toContain('no push yet');
      // Settings: make the token; it is shown once, with the address to send to
      await page.goto(`http://127.0.0.1:${port}/#settings/access/tokens/webhooks`);
      await page.waitForSelector('[data-source-token="infra-alerts"] [data-has-token=false]');
      expect(await page.textContent('[data-source-token="infra-alerts"]')).toContain(`http://127.0.0.1:${port}/api/sources/infra-alerts/alertmanager`);
      await page.click('[data-token-rotate="infra-alerts"]');
      const shown = (await (await page.waitForSelector('[data-token-shown]')).textContent())!.trim();
      expect(shown).toMatch(/^dopam_/);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-alertmanager-webhook-token.png'), fullPage: true });
      // the Alertmanager pushes with it
      const r = await fetch(`http://127.0.0.1:${port}/api/sources/infra-alerts/alertmanager`, { method: 'POST', headers: { Authorization: `Bearer ${shown}`, 'Content-Type': 'application/json' }, body: hook });
      expect(r.status).toBe(200);
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators/infra-alerts`);
      await page.waitForSelector('[data-op-drawer].open [data-op-push]');
      expect(await page.textContent('[data-op-drawer] [data-op-push]')).toContain('2 alerts firing');
      expect(await page.locator('[data-op-drawer] [data-stale]').count()).toBe(0);
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/servers`);
      await page.waitForSelector('[data-place="server:node-a"] [data-place-findings]');
      await page.goto(`http://127.0.0.1:${port}/#knowledge/node/host/node-a`);
      await page.waitForSelector('[data-knode-panel=status] [data-server-page=node-a] tr[data-alert]');
      await page.goto(`http://127.0.0.1:${port}/#pollers`);
      await page.waitForSelector('[data-poller="source:infra-alerts"] [data-state=on]');
      expect(await page.getAttribute('[data-poller="source:infra-alerts"] [data-read]', 'data-read')).toBe('2');
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('chat: #chat leads to the Inbox; a free question goes under Questions, the answer as text; a question being typed stays', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-chat-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: {}, agentCalls: { chat: [{ tool: 'k8s_logs', input: { namespace: 'shop', pod: 'web-1' } }] },
      agentText: '**web-1** runs out of memory.\n\n- limit `256Mi`\n- killed 7 times\n\n| pod | restarts |\n|---|---|\n| web-1 | 7 |\n\n```\nOOMKilled\n```\n\n<img src=x onerror="window.bad=1"> [x](javascript:alert(1))' }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const ac = new AbortController();
    let port = 0;
    let done!: Promise<number>;
    const listening = new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    await listening;
    const b = await chromium.launch();
    const errors: string[] = [];
    const shots = process.env.DOP_SHOTS;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#chat`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // there is no Chat page any more: the old address leads to the Inbox, its chat column shows the conversations
      await page.waitForSelector('[data-chatpanel] [data-chatgroup=questions]');
      expect(page.url()).toMatch(/#inbox$/);
      expect(await page.locator('nav a:has-text("Chat")').count()).toBe(0);
      expect(await page.locator('[data-chatgroup]').evaluateAll((x) => x.map((e) => e.getAttribute('data-chatgroup')))).toEqual(['tasks', 'incidents', 'questions']);
      expect(await page.textContent('[data-chattitle]')).toBe('Conversations');
      // a question typed in the list is a new free question
      await page.fill('[data-chatpanel] #chatbox', 'why does web-1 restart?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 10_000 });
      expect(await page.textContent('[data-msg=person]')).toContain('why does web-1 restart?');
      expect(await page.textContent('[data-chattitle]')).toBe('why does web-1 restart?');
      expect(await page.textContent('[data-msg=agent] li code')).toBe('256Mi');
      expect(await page.locator('[data-msg=agent] td').allTextContents()).toEqual(['web-1', '7']);
      expect(await page.textContent('[data-msg=agent] pre')).toBe('OOMKilled');
      expect(await page.textContent('[data-msg=agent] details')).toContain('read the log of web-1');
      expect(await page.locator('[data-msg=agent] img, [data-msg=agent] a').count()).toBe(0);
      expect(await page.evaluate('window.bad')).toBeUndefined();
      if (shots) await page.screenshot({ path: join(shots, 'question.png') });
      // half a question stays while another event redraws the page
      await page.fill('[data-chatpanel] #chatbox', 'since wh');
      const st = openProfileState(join(dir, 'data'), 'acme');
      st.audit({ actor: 'test', kind: 'something.else', data: {} });
      st.close();
      await page.waitForTimeout(1200);
      expect(await page.inputValue('[data-chatpanel] #chatbox')).toBe('since wh');
      await page.click('#chatsend');
      await page.locator('[data-msg=agent]').nth(1).waitFor({ timeout: 10_000 });
      // back to the list: the conversation is under Questions; "Ask a question" starts another one
      await page.click('[data-chatback]');
      await page.waitForSelector('[data-chatgroup=questions] [data-chat]');
      expect(await page.textContent('[data-chatgroup=questions] [data-chat]')).toContain('why does web-1 restart?');
      const id = await page.getAttribute('[data-chatgroup=questions] [data-chat]', 'data-chat');
      if (shots) await page.screenshot({ path: join(shots, 'list.png') });
      await page.click('[data-chatnew]');
      expect(await page.textContent('[data-chattitle]')).toBe('New question');
      expect(await page.locator('[data-chatpanel] [data-msg]').count()).toBe(0);
      // an old link to a conversation opens it beside the Inbox
      await page.goto(`http://127.0.0.1:${port}/#chat/${id}`);
      await page.waitForSelector('[data-chatpanel] [data-msg=agent] >> nth=1');
      expect(page.url()).toMatch(/#inbox$/);
      expect(await page.locator('[data-chatpanel] [data-msg]').count()).toBe(4);
      await page.setViewportSize({ width: 390, height: 800 });
      await page.waitForTimeout(200);
      expect(await page.evaluate('document.documentElement.scrollWidth - innerWidth')).toBeLessThanOrEqual(0);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('chat: an issue from the Inbox chat: /issue drafts it, edit, labels and "Create — dop takes it" → its card with the link; 390 px', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-issue-'));
    const shots = process.env.DOP_SHOTS;
    cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
    writeFileSync(join(dir, 'agents', 'gitea.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Credential\nmetadata: { name: gitea-write, workspace: acme }\nspec: { type: gitea-token, source: { store: gitea-write }, repositories: ["acme/infra", "acme/web"] }\n');
    const cat = loadCatalogue(join(dir, 'agents'));
    expect(cat.invalid).toEqual([]);
    const store = new SqliteStateStore(':memory:');
    const model = new ScriptedModel({
      agent: () => ({ calls: [], text: 'web-1 runs out of memory: the limit is `256Mi`, OOMKilled 7 times today.' }),
      structured: { chat: (r) => (r.prompt.includes('The person asks for: shorter')
        ? { title: 'Raise the web memory limit', body: '## What\n\nRaise the memory limit of web to 512Mi.\n\n## Why\n\nweb-1 was OOMKilled 7 times today (limit 256Mi).\n\n## Acceptance\n\n- [ ] no OOMKilled for a day' }
        : { title: 'Raise the memory limit of the web deployment in shop', body: '## What\n\nRaise the memory limit of web in shop from 256Mi to 512Mi.\n\n## Why\n\nweb-1 restarts: it was OOMKilled 7 times today.\n\n## Acceptance\n\n- [ ] web runs a day without OOMKilled' }) },
    });
    const posts: Record<string, unknown>[] = [];
    const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(json) });
    const gitea: GiteaHttp = async (url, init) => {
      const path = new URL(url).pathname.replace('/api/v1', '');
      if (init.method === 'GET' && path === '/repos/acme/infra/labels') return ok([{ id: 1, name: 'bug' }, { id: 2, name: 'dop' }, { id: 3, name: 'memory' }]);
      if (init.method === 'GET' && path === '/orgs/acme/labels') return ok([]);
      if (init.method === 'GET' && /^\/repos\/acme\/(infra|web)\/assignees$/.test(path)) return ok([{ id: 7, login: 'anna', full_name: 'Anna Berg' }]);
      if (init.method === 'POST' && path === '/repos/acme/infra/issues') { posts.push(JSON.parse(init.body!)); return ok({ number: 41, html_url: 'https://git.example.com/acme/infra/issues/41' }, 201); }
      return ok({ message: 'not found' }, 404);
    };
    let issues: ChatIssues | undefined;
    const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, issues: () => !!issues });
    const outbox = new Outbox({ store, workspace: 'acme' });
    issues = new ChatIssues({ store, workspace: 'acme', catalogue: () => cat, chat, outbox, model, writes: () => true, trackers: () => [],
      gitea: { repos: () => [{ repo: 'acme/infra', intake: 'gitea-issues', labels: ['dop'] }, { repo: 'acme/web', credential: 'gitea-write' }], issues: (repo) => new GiteaIssues({ repository: repo, auth: async () => JSON.stringify({ url: 'https://git.example.com', token: 'd'.repeat(40) }), fetch: gitea }) } });
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('platform-lead');
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, chat, chatIssues: issues, outbox, trackersWrite: () => true, ui: (p) => uiFile(p) });
    const { port } = await api.listen(0);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-chatpanel] [data-chatgroup=questions]');
      expect(await page.isHidden('[data-issue-new]')).toBe(true);
      // /issue before anything was said: nothing to draft from
      await page.fill('[data-chatpanel] #chatbox', '/issue');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      expect(await page.textContent('[data-chatpanel] > .err')).toContain('Ask something first');
      await page.fill('[data-chatpanel] #chatbox', 'why does web-1 restart?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 10_000 });
      expect(await page.isVisible('[data-issue-new]')).toBe(true);
      // /issue: the draft card, written by the model from the conversation; the repository of the intake by default
      await page.fill('[data-chatpanel] #chatbox', '/issue');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForFunction(() => (document.querySelector('[data-issue-title]') as HTMLInputElement | null)?.value === 'Raise the memory limit of the web deployment in shop');
      expect(await page.inputValue('[data-chatpanel] #chatbox')).toBe('');
      expect(await page.inputValue('[data-issue-body]')).toContain('## Acceptance');
      expect(await page.textContent('[data-issue-target] .dd-btn')).toBe('Gitea acme/infra');
      expect(await page.textContent('[data-issue-tier]')).toBe('W0');
      await page.waitForSelector('[data-issue-label=bug]');
      expect(await page.locator('[data-issue-label]').evaluateAll((x) => x.map((e) => e.getAttribute('data-issue-label')))).toEqual(['bug', 'memory']);
      expect(await page.textContent('[data-issue-dophint]')).toContain('intake gitea-issues picks it up');
      // Regenerate with an instruction: a real button
      expect(await page.evaluate(() => document.querySelector('[data-issue-regen]')!.tagName)).toBe('BUTTON');
      await page.fill('[data-issue-instruction]', 'shorter');
      await page.click('[data-issue-regen]');
      await page.waitForFunction(() => (document.querySelector('[data-issue-title]') as HTMLInputElement | null)?.value === 'Raise the web memory limit');
      // the person edits it, picks labels, lets dop take it, names an assignee
      await page.fill('[data-issue-title]', 'Raise the memory limit of web to 512Mi');
      await page.click('[data-issue-label=memory]');
      await page.click('[data-issue-assignee] .dd-btn');
      await page.click('.dd-pop [role=option][data-value="anna"]');
      if (shots) await page.screenshot({ path: join(shots, 'chat-issue-draft.png') });
      expect(await page.locator('[data-issueform] input[type=checkbox]').count()).toBe(0); // no checkbox: two buttons say it
      await page.click('[data-issue-create-dop]');
      await page.waitForSelector('[data-chatpanel] [data-issue="acme/infra#41"]', { timeout: 10_000 });
      expect(await page.getAttribute('[data-issue="acme/infra#41"] [data-issue-link]', 'href')).toBe('https://git.example.com/acme/infra/issues/41');
      expect(await page.getAttribute('[data-issue="acme/infra#41"] [data-issue-dop]', 'data-issue-dop')).toBe('watched');
      expect(await page.locator('[data-issueform]').count()).toBe(0);
      expect(await page.textContent('[data-chatissues]')).toBe('Issueacme/infra#41');
      expect(posts).toEqual([expect.objectContaining({ title: 'Raise the memory limit of web to 512Mi', labels: [3, 2], assignees: ['anna'] })]);
      expect(store.auditOf(['chat.issue.created'])[0]).toMatchObject({ actor: 'platform-lead', data: { key: 'acme/infra#41', dop: true } });
      if (shots) await page.screenshot({ path: join(shots, 'chat-issue-created.png') });
      // a phone: the chat is a drawer, the draft card fits
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      if (await page.isVisible('[data-chattoggle]')) await page.click('[data-chattoggle]');
      if (await page.isVisible('[data-chat-sheet]')) await page.click('[data-chat-sheet]'); // a phone: the chat is a full-screen sheet
      await page.click('[data-issue-new]');
      await page.waitForFunction(() => !!(document.querySelector('[data-issue-title]') as HTMLInputElement | null)?.value);
      await page.waitForSelector('[data-issue-label=bug]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const box = await page.locator('[data-issueform]').boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(391);
      if (shots) await page.screenshot({ path: join(shots, 'chat-issue-390.png') });
      await page.click('[data-issue-cancel]');
      expect(await page.locator('[data-issueform]').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await b.close(); await api.close(); }
  }, 60_000);

  it('chat: beside the Inbox it follows the selected item, beside a task its chat, on Improve "Discuss"; live, one event stream, unread marks; a drawer on a narrow screen', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ibchat-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      agentCalls: { chat: [{ tool: 'k8s_logs', input: { namespace: 'shop', pod: 'web-1' } }] },
      agentText: '**web-1** runs out of memory.\n\n- limit `256Mi`',
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    // a finding of severity high (approvals wait 9 h): an incident to discuss on Improve
    const st0 = openProfileState(join(dir, 'data'), 'acme');
    const alert = st0.upsertFinding({ workspace: 'acme', key: 'approval-wait', kind: 'bottleneck', title: 'Approvals wait 9 h (median of 12)', figure: 9, data: { tasks: ['PLAT-1', 'PLAT-2'] }, proposal: 'Add a second approver for stage.', hours: 31.5 }).finding;
    // ...so the loop does not scan again today (it would close it: nothing in this state supports it)
    st0.audit({ actor: 'core', kind: 'flow.scan', data: { workspace: 'acme', findings: 1, new: 1 } });
    st0.close();
    const ac = new AbortController();
    let port = 0;
    let done!: Promise<number>;
    const listening = new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    await listening;
    const b = await chromium.launch();
    const shots = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401)/.test(m.text())) errors.push(m.text()); });
      // how many event streams the page opens: one for the whole page, whatever is on screen
      await page.addInitScript('(() => { const E = window.EventSource; window.streams = 0; window.EventSource = class extends E { constructor(...a) { super(...a); window.streams++; } }; })()');
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('#zero');
      await page.waitForSelector('#livedot.on');
      // the chat is the right-hand column of the Inbox, beside the items (the sources and jobs live on Sources); nothing selected: the list
      const panel = page.locator('[data-chatpanel]');
      expect(await panel.isVisible()).toBe(true);
      expect(await page.isVisible('[data-chattoggle]')).toBe(false);
      const box = (sel: string) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x, w: r.width, h: r.height }; })()`) as Promise<{ x: number; w: number; h: number }>;
      const [items, col] = [await box('.desk .items'), await box('[data-chatpanel]')];
      // the items first, then the chat; no side column between them
      expect(await page.locator('main .rail').count()).toBe(0);
      expect(col.x).toBeGreaterThanOrEqual(items.x + items.w);
      // the full height under the top bar, its bottom (and so its input) on screen (#232)
      const fit = await page.evaluate(() => { const r = document.querySelector('[data-chatpanel]')!.getBoundingClientRect(); return { bottom: r.bottom, vh: innerHeight }; });
      expect(fit.bottom).toBeLessThanOrEqual(fit.vh + 1);
      expect(col.h).toBeGreaterThan(fit.vh * 0.7);
      await page.waitForSelector('[data-chatpanel] [data-chatlist] [data-chatgroup=tasks]');
      expect(await page.textContent('[data-chattitle]')).toBe('Conversations');
      // a ticket comes in and waits for approval: a click on it opens ITS chat, with a link to the task
      await cli('task', 'new', 'PLAT-7', 'Resize staging node group', ...common);
      await page.waitForSelector('[data-itab=needs].hot', { timeout: 10_000 });
      await openNeeds(page);
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]', { timeout: 10_000 });
      await page.click('[data-ctx="task:PLAT-7"] .ti');
      await page.waitForSelector('[data-ctx="task:PLAT-7"].sel');
      await page.waitForFunction(() => document.querySelector('[data-chattitle]')!.textContent === 'PLAT-7 Resize staging node group');
      expect(await page.getAttribute('[data-chatctx]', 'href')).toBe('#task/PLAT-7');
      expect(await page.locator('[data-chatpanel] [data-msg]').count()).toBe(0);
      await page.fill('[data-chatpanel] #chatbox', 'why does it wait?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      // the answer comes in by the event stream, into the column
      await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 10_000 });
      expect(await page.textContent('[data-chatpanel] [data-msg=person]')).toContain('why does it wait?');
      expect(await page.textContent('[data-chatpanel] [data-msg=agent] li code')).toBe('256Mi');
      expect(await page.textContent('[data-chatpanel] [data-msg=agent] details')).toContain('read the log of web-1');
      if (shots) await page.screenshot({ path: join(shots, 'inbox-task-chat.png') });
      // something else happens while a question is half typed: the Inbox redraws, the draft and focus stay
      await page.fill('[data-chatpanel] #chatbox', 'since wh');
      const st = openProfileState(join(dir, 'data'), 'acme');
      st.audit({ actor: 'test', kind: 'something.else', data: {} });
      st.close();
      await page.waitForTimeout(1200);
      expect(await page.inputValue('[data-chatpanel] #chatbox')).toBe('since wh');
      expect(await page.evaluate('document.activeElement && document.activeElement.id')).toBe('chatbox');
      expect(await page.locator('[data-chatpanel] [data-msg]').count()).toBe(2);
      await page.fill('[data-chatpanel] #chatbox', '');
      // Jobs: the job's row opens the same conversation in the chat column
      await page.click('[data-itab=jobs]');
      await page.waitForSelector('[data-job-row="PLAT-7"]');
      await page.click('[data-job-row="PLAT-7"] .nti');
      await page.waitForSelector('[data-job-row="PLAT-7"][aria-current=true]');
      await page.waitForFunction(() => document.querySelector('[data-chattitle]')!.textContent === 'PLAT-7 Resize staging node group');
      expect(await page.locator('[data-chatpanel] [data-msg]').count()).toBe(2);
      // General chat: back to the list, the conversation is under Tasks
      await page.click('[data-general-chat]');
      await page.waitForSelector('[data-chatgroup=tasks] [data-context="task:PLAT-7"]');
      // Jobs → Timeline (owner 2026-12-25): a task's lane opens the job, its chat follows in the same column; its small link opens the task page
      await page.goto(`http://127.0.0.1:${port}/#inbox/jobs?view=timeline`);
      await page.waitForSelector('[data-lane="PLAT-7"]');
      expect(await page.getAttribute('[data-lane="PLAT-7"] [data-lane-task]', 'href')).toBe('#task/PLAT-7');
      expect(await page.getAttribute('[data-lane="PLAT-7"] [data-lane-job]', 'href')).toBe('#inbox/jobs/PLAT-7');
      await page.click('[data-lane="PLAT-7"] [data-lane-job]');
      await page.waitForFunction(() => location.hash === '#inbox/jobs/PLAT-7');
      await page.waitForFunction(() => document.querySelector('[data-chattitle]')!.textContent === 'PLAT-7 Resize staging node group');
      await page.click('[data-general-chat]');
      await page.waitForSelector('[data-chatgroup=tasks] [data-context="task:PLAT-7"]');
      // a free question goes under Questions
      await page.click('[data-chatnew]');
      await page.fill('[data-chatpanel] #chatbox', 'which pods restart?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 10_000 });
      await page.click('[data-chatback]');
      await page.waitForSelector('[data-chatgroup=questions] [data-context=question]');
      expect(await page.textContent('[data-chatgroup=questions]')).toContain('which pods restart?');
      // the agent answers in the task's conversation while the person is elsewhere: marked unread, in the list and on the item
      const taskChat = (await page.getAttribute('[data-context="task:PLAT-7"]', 'data-chat'))!;
      const st2 = openProfileState(join(dir, 'data'), 'acme');
      st2.addChatMessage({ workspace: 'acme', chat: taskChat, by: 'platform-lead', role: 'agent', text: 'It still waits for a second person.' });
      st2.audit({ actor: 'chat', kind: 'chat.answered', data: { workspace: 'acme', chat: taskChat } });
      st2.close();
      await page.waitForSelector('[data-context="task:PLAT-7"] [data-unread]', { timeout: 10_000 });
      await page.click('[data-itab=needs]');
      await page.waitForSelector('[data-ctx="task:PLAT-7"] [data-chatunread]');
      if (shots) await page.screenshot({ path: join(shots, 'inbox-list-unread.png') });
      await page.click('[data-context="task:PLAT-7"]');
      await page.waitForSelector('[data-chatpanel] [data-msg=agent] >> nth=1');
      expect(await page.locator('[data-ctx="task:PLAT-7"].sel').count()).toBe(1);
      await page.click('[data-chatback]');
      await page.waitForSelector('[data-context="task:PLAT-7"]');
      expect(await page.locator('[data-context="task:PLAT-7"] [data-unread]').count()).toBe(0);
      // the task page shows its chat beside it: the same conversation
      await page.click('[data-ctx="task:PLAT-7"] a.key');
      await page.waitForSelector('.taskdesk [data-chatpanel] [data-msg=agent] >> nth=1');
      expect(await page.textContent('[data-chattitle]')).toBe('PLAT-7 Resize staging node group');
      expect(await page.locator('.taskdesk [data-chatpanel] [data-msg]').count()).toBe(3);
      expect(await page.locator('[data-chatback], [data-chatnew]').count()).toBe(0);
      if (shots) await page.screenshot({ path: join(shots, 'task-chat.png') });
      // Inbox → Findings: "Discuss" on the finding opens its chat in the Inbox's column, in place (no drawer, no other page)
      await page.click('nav a:has-text("Inbox")');
      await page.click('[data-itab="findings"]');
      // Proposals start folded (owner 2026-12-28): open them first
      await page.click('[data-blk=proposals] [data-fold-toggle=proposals]');
      await page.click(`[data-discuss="${alert.id}"]`);
      await page.waitForFunction(() => document.querySelector('.desk.withchat [data-chatpanel] [data-chattitle]')?.textContent === 'Approvals wait 9 h (median of 12)');
      expect(await page.locator('[data-chatpanel=drawer]').count()).toBe(0);
      expect(await page.evaluate(() => location.hash)).toBe('#inbox/findings');
      await page.fill('.desk.withchat [data-chatpanel] #chatbox', 'who do they wait on?');
      await page.press('.desk.withchat [data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('.desk.withchat [data-chatpanel] [data-msg=agent]', { timeout: 10_000 });
      if (shots) await page.screenshot({ path: join(shots, 'improve-discuss.png') });
      // back to Needs you, the list of conversations: the finding's conversation is under Incidents
      await page.click('[data-itab="needs"]');
      await page.waitForSelector('[data-itab="needs"][aria-selected="true"]');
      await page.click('[data-chatback]');
      await page.waitForSelector(`[data-chatgroup=incidents] [data-context="finding:${alert.id}"]`);
      expect(await page.evaluate('window.streams')).toBe(1);
      if (shots) await page.screenshot({ path: join(shots, 'inbox-list.png') });
      // narrow: the column is a drawer behind a button; selecting an item opens it
      await page.setViewportSize({ width: 1000, height: 800 });
      // (Discuss opened the column above: narrow, it is an open drawer; close it first)
      if (await page.isVisible('[data-chatpanel] .x')) await page.click('[data-chatpanel] .x');
      await page.waitForSelector('[data-chattoggle]', { state: 'visible' });
      await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'hidden' });
      await openNeeds(page);
      await page.click('[data-ctx="task:PLAT-7"] .ti');
      await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'visible' });
      await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { state: 'visible' });
      if (shots) await page.screenshot({ path: join(shots, 'inbox-chat-narrow-open.png') });
      await page.click('[data-chatpanel] .x');
      await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'hidden' });
      await page.setViewportSize({ width: 390, height: 800 });
      await page.waitForFunction(() => innerWidth === 390 && document.documentElement.scrollWidth - innerWidth <= 0);
      if (shots) await page.screenshot({ path: join(shots, 'inbox-chat-phone.png') });
      // 390 px: the chat is a full-screen sheet behind the "Chat" button of the header row (owner 2026-12-20); the top bar and its menu fit
      const rect = (sel: string) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; })()`) as Promise<{ x: number; y: number; w: number; h: number; r: number; b: number }>;
      const outside = (sel: string) => page.$$eval(sel, (xs) => xs.filter((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1); }).map((x) => x.outerHTML.slice(0, 80)));
      await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'hidden' });
      expect(await page.isVisible('[data-chattoggle]')).toBe(false);
      expect(await page.isVisible('[data-chat-sheet]')).toBe(true);
      await page.click('[data-chat-sheet]');
      await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'visible' });
      // the sheet slides in: its place once it is still
      await expect.poll(async () => { const r = await rect('[data-chatpanel]'); return [Math.round(r.x), Math.round(r.w)]; }, { timeout: 10_000 }).toEqual([0, 390]);
      await page.click('[data-chatpanel] .x');
      await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'hidden' });
      expect(await outside('.top > *')).toEqual([]);
      expect((await rect('nav')).r).toBeLessThanOrEqual(390);
      // the menu is one line that scrolls sideways (faded where items are hidden), the current page in view
      expect(await page.$$eval('nav a', (xs) => new Set(xs.map((x) => Math.round(x.getBoundingClientRect().top))).size)).toBe(1);
      expect(await page.$eval('nav', (n) => { const r = n.getBoundingClientRect(), o = n.querySelector('a.on')!.getBoundingClientRect(); return o.left >= r.left - 0.5 && o.right <= r.right + 0.5; })).toBe(true);
      // the Inbox tabs are one row that scrolls sideways (Needs you first), the row itself inside the page
      expect((await rect('.itabs')).r).toBeLessThanOrEqual(390);
      expect(await page.$$eval('.itabs a', (xs) => new Set(xs.map((x) => Math.round(x.getBoundingClientRect().top))).size)).toBe(1);
      expect(await page.$eval('.itabs', (n) => { const r = n.getBoundingClientRect(), o = n.querySelector('a.on')!.getBoundingClientRect(); return o.left >= r.left - 0.5 && o.right <= r.right + 0.5; })).toBe(true);
      // a task picked on the phone opens its chat right there, below (picked before: a first click shows the list)
      if (await page.locator('.card[data-ctx="task:PLAT-7"].sel').count()) {
        await page.click('[data-ctx="task:PLAT-7"] .ti');
        await page.waitForSelector('.card[data-ctx="task:PLAT-7"]:not(.sel)');
      }
      await page.click('[data-ctx="task:PLAT-7"] .ti');
      await page.waitForFunction(() => document.querySelector('[data-chattitle]')!.textContent === 'PLAT-7 Resize staging node group');
      // the sheet slides in (a live redraw may land meanwhile): wait for it, not one read
      await page.waitForSelector('[data-chatpanel] #chatbox', { state: 'visible', timeout: 10_000 });
      // the other Inbox tabs and Settings: nothing wider than the screen
      for (const [hash, wait] of [['#inbox/jobs?view=timeline', '[data-lane]'], ['#inbox/jobs', '[data-jobs-list]'], ['#settings', '[data-settings-side] [data-set-item]'], ['#settings/health', '[data-set-title]'], ['#settings/access', '[data-set-card]']] as const) {
        await page.goto(`http://127.0.0.1:${port}/${hash}`);
        await page.waitForSelector(wait);
        await page.waitForTimeout(150);
        expect(await page.evaluate('document.documentElement.scrollWidth - innerWidth'), hash).toBeLessThanOrEqual(0);
        // the Inbox tabs scroll sideways inside their row; the row itself stays on the screen
        expect(await outside('.top > *, [data-set-item], [data-set-card], .itabs'), hash).toEqual([]);
      }
      if (shots) await page.screenshot({ path: join(shots, 'settings-phone.png') });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 90_000);

  it('chat: topic tags — chips in the list and the header, a filter row with counts, a person adds and removes a tag', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-tags-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: {}, agentText: 'Looked: three pods restart.' }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const ac = new AbortController();
    let port = 0;
    let done!: Promise<number>;
    const listening = new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    await listening;
    const b = await chromium.launch();
    const errors: string[] = [];
    const shots = process.env.DOP_SHOTS;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-chatpanel] [data-chatgroup=questions]');
      // nothing tagged yet: no filter row
      expect(await page.isVisible('[data-tagfilter]')).toBe(false);
      const ask = async (q: string) => {
        await page.click('[data-chatnew]');
        await page.fill('[data-chatpanel] #chatbox', q);
        await page.press('[data-chatpanel] #chatbox', 'Enter');
        await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 10_000 });
      };
      await ask('почему поды в кластере перезапускаются?');
      // the header shows the conversation's chips
      await page.waitForSelector('[data-chattags] > [data-tag=k8s]');
      await page.click('[data-chatback]');
      await ask('what are our priorities for the roadmap this quarter?');
      await page.waitForSelector('[data-chattags] > [data-tag=management]');
      await page.click('[data-chatback]');
      // the list: chips per conversation, a filter row of the topics in use with their counts
      await page.waitForSelector('[data-chatgroup=questions] [data-chat] >> nth=1');
      expect(await page.locator('[data-chatlist] [data-chattagsof] [data-tag]').evaluateAll((x) => x.map((e) => e.getAttribute('data-tag')))).toEqual(['management', 'k8s']);
      expect(await page.locator('[data-tagfilter] [data-tagfilter-tag]').evaluateAll((x) => x.map((e) => [e.getAttribute('data-tagfilter-tag'), e.textContent]))).toEqual([['k8s', 'Kubernetes1'], ['management', 'Management1']]);
      // plain questions are not coloured by level (info)
      expect(await page.locator('[data-chatgroup=questions] [data-chat][data-level]').count()).toBe(0);
      // a fixed colour per topic
      const bg = (sel: string) => page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).backgroundColor`);
      expect(await bg('[data-tagfilter-tag=k8s]')).not.toBe(await bg('[data-tagfilter-tag=management]'));
      if (shots) await page.screenshot({ path: join(shots, 'tags-list.png') });
      // a click filters; the groups stay; a click again shows all
      await page.click('[data-tagfilter-tag=k8s]');
      await page.waitForSelector('[data-tagfilter-tag=k8s][aria-pressed=true]');
      expect(await page.locator('[data-chatlist] [data-chat]').count()).toBe(1);
      expect(await page.textContent('[data-chatlist] [data-chat]')).toContain('почему поды');
      expect(await page.locator('[data-chatgroup]').evaluateAll((x) => x.map((e) => e.getAttribute('data-chatgroup')))).toEqual(['questions']);
      if (shots) await page.screenshot({ path: join(shots, 'tags-filter.png') });
      await page.click('[data-tagfilter-tag=k8s]');
      await page.waitForSelector('[data-tagfilter-tag=k8s][aria-pressed=false]');
      expect(await page.locator('[data-chatlist] [data-chat]').count()).toBe(2);
      // a person changes the topics: a click on a chip opens the menu; add management, remove k8s
      await page.click('[data-chatlist] [data-chat]:has-text("почему поды")');
      await page.waitForSelector('[data-chattags] > button[data-tag=k8s]');
      await page.click('[data-chattags] > button[data-tag=k8s]');
      await page.waitForSelector('[data-tagmenu]');
      expect(await page.getAttribute('[data-tagopt=k8s]', 'aria-checked')).toBe('true');
      if (shots) await page.screenshot({ path: join(shots, 'tags-menu.png') });
      await page.click('[data-tagopt=management]');
      await page.waitForSelector('[data-chattags] > [data-tag=management]');
      expect(await page.locator('[data-tagmenu]').count()).toBe(0);
      expect(await page.locator('[data-chattags] > [data-tag]').evaluateAll((x) => x.map((e) => e.getAttribute('data-tag')))).toEqual(['management', 'k8s']);
      await page.click('[data-chattags] > [data-tagadd]');
      await page.click('[data-tagopt=k8s]');
      await page.waitForFunction(() => !document.querySelector('[data-chattags] > [data-tag=k8s]'));
      // Escape closes the menu
      await page.click('[data-chattags] > [data-tagadd]');
      await page.waitForSelector('[data-tagmenu]');
      await page.keyboard.press('Escape');
      expect(await page.locator('[data-tagmenu]').count()).toBe(0);
      const st = openProfileState(join(dir, 'data'), 'acme');
      expect(st.auditOf(['chat.tagged']).map((r) => [r.actor, r.data.add ?? null, r.data.remove ?? null])).toEqual([['platform-lead', 'management', null], ['platform-lead', null, 'k8s']]);
      st.close();
      await page.click('[data-chatback]');
      // the list is drawn again from the server: the counts follow
      await page.waitForFunction(() => document.querySelector('[data-tagfilter-tag=management]')?.textContent === 'Management2');
      expect(await page.locator('[data-tagfilter-tag=k8s]').count()).toBe(0);
      // dark: still a chip of its own colour, readable
      await flipTheme(page);
      await page.waitForSelector('[data-tagfilter-tag=management]');
      if (shots) await page.screenshot({ path: join(shots, 'tags-dark.png') });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('chat: SSH hosts — a key pair made in dop, a host added after its fingerprint is confirmed, a W1 command approved from the chat card', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ssh-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const hostKey = generateSshKey('web').publicKey.split(' ').slice(0, 2).join(' ');
    writeFileSync(join(agents, 'ssh.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: servers, workspace: acme }
spec:
  type: ssh
  credential: ssh-ops
  ssh:
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, hostKeys: ["${hostKey}"] }
`);
    writeFileSync(join(agents, 'agents/cluster-chat.yaml'), readFileSync(join(agents, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
    writeFileSync(join(agents, 'policy.yaml'), readFileSync(join(agents, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', 'spec:\n  autonomy: assisted\n  environments:\n    dev:'));
    const script = join(dir, 'script.json');
    const run = (argv: string[], why: string) => ({ tool: 'ssh_run', input: { host: 'web-1', argv: JSON.stringify(argv), why } });
    writeFileSync(script, JSON.stringify({ triage: {},
      agentCalls: { chat: [run(['systemctl', 'status', 'nginx', '--no-pager'], 'is nginx running'), run(['systemctl', 'restart', 'nginx'], 'nginx failed after the config reload; a restart brings it back')], chatAfter: [run(['systemctl', 'is-active', 'nginx'], 'did the restart work')] },
      agentText: 'nginx on web-1 is **failed** since 09:12. I propose a restart; approve it below.', agentTextAfter: 'nginx is **active** again; the site answers.' }));
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    // a fake OpenSSH: no network; it answers by argv and only with the key dop stored and the pinned host key
    const runs: string[] = [];
    const sshRunner: SshRunner = {
      async run(r) {
        if (!r.key.includes('OPENSSH PRIVATE KEY') || !(r.host.hostKeys ?? []).includes(hostKey)) return { code: 255, stdout: '', stderr: 'refused', timedOut: false, truncated: false, ms: 1 };
        const line = r.argv.join(' ');
        runs.push(`${r.host.name}: ${line}`);
        const out = line.includes('status') ? '● nginx.service - A high performance web server\n   Active: failed (Result: exit-code) since 09:12\n' : line.includes('is-active') ? 'active\n' : '';
        r.onOutput?.('stdout', out);
        return { code: 0, stdout: out, stderr: '', timedOut: false, truncated: false, ms: 4 };
      },
      async keyscan(address) { return `${address} ${hostKey}\n`; },
    };
    const ac = new AbortController();
    let port = 0;
    let done!: Promise<number>;
    process.env.DOP_EGRESS_IP = '192.0.2.10';
    const listening = new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, sshRunner, onListen: (p) => { port = p; r(); } }); });
    await listening;
    delete process.env.DOP_EGRESS_IP;
    const b = await chromium.launch();
    const errors: string[] = [];
    const shots = process.env.DOP_SHOTS;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`http://127.0.0.1:${port}/#config/Credential/ssh-ops`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // the Credential: no key yet; make the pair in dop, see the public key and the authorized_keys line, never the private key
      await page.waitForSelector('[data-sshgen]');
      await page.click('[data-sshgen]');
      await page.waitForSelector('[data-sshline]');
      const line = await page.textContent('[data-sshline]');
      expect(line).toMatch(/^from="192\.0\.2\.10",no-agent-forwarding,no-X11-forwarding,no-port-forwarding ssh-ed25519 AAAA\S+ devops-operator\S*$/);
      expect(await page.textContent('[data-sshpub]')).toMatch(/^ssh-ed25519 /);
      expect(await page.content()).not.toContain('PRIVATE KEY-----\n');
      if (shots) await page.screenshot({ path: join(shots, 'ssh-key-generated.png'), fullPage: true });

      // the ToolServer: add a host; core scans its key, the person compares the fingerprint, then it is pinned
      await page.goto(`http://127.0.0.1:${port}/#config/ToolServer/servers`);
      await page.waitForSelector('[data-sshhost=web-1]');
      expect(await page.textContent('[data-sshhost=web-1]')).toContain('SHA256:');
      await page.click('[data-sshaddhost] > summary');
      await page.fill('[data-sshnew=name]', 'web-2');
      await page.fill('[data-sshnew=address]', '192.0.2.21');
      await page.click('[data-sshaddhost] [data-sshscanbtn]');
      await page.waitForSelector('[data-sshaddhost] [data-sshfp]');
      expect(await page.textContent('[data-sshaddhost] [data-sshcmd]')).toBe('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
      expect(await page.isDisabled('[data-sshaddhost] [data-sshpin]')).toBe(true);
      if (shots) await page.screenshot({ path: join(shots, 'ssh-add-host-fingerprint.png'), fullPage: true });
      await page.check('[data-sshaddhost] [data-sshconfirm]');
      await page.click('[data-sshaddhost] [data-sshpin]');
      await page.waitForSelector('[data-sshhost=web-2]');
      await page.waitForFunction(() => /SHA256:/.test(document.querySelector('[data-sshhost=web-2]')?.textContent ?? ''));
      await page.click('[data-sshrules] > summary');
      await page.waitForSelector('[data-sshrules] h4');
      expect(await page.textContent('[data-sshrules]')).toContain('journalctl');
      if (shots) await page.screenshot({ path: join(shots, 'ssh-host-pinned.png'), fullPage: true });

      // the chat: the agent reads at once, the restart is a card; approved here it runs, and the agent checks it
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.waitForSelector('[data-chatpanel] #chatbox');
      await page.fill('[data-chatpanel] #chatbox', 'the site on web-1 answers 502, can you look?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('[data-chatpanel] [data-sshcard] [data-sshapprove]', { timeout: 10_000 });
      expect(await page.textContent('[data-chatpanel] [data-sshcard] [data-sshargv]')).toBe('systemctl restart nginx');
      expect(await page.textContent('[data-chatpanel] [data-sshcard]')).toContain('dop@web-1');
      expect(runs).toEqual(['web-1: systemctl status nginx --no-pager']);
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=ssh]');
      if (shots) await page.screenshot({ path: join(shots, 'ssh-chat-card.png') });
      await page.click('[data-chatpanel] [data-sshcard] [data-sshapprove]');
      await page.waitForSelector('[data-chatpanel] [data-sshstate=approved]', { timeout: 10_000 });
      await page.waitForFunction(() => /active\*{0,2} again/.test(document.querySelector('[data-chatpanel]')?.textContent ?? ''), undefined, { timeout: 10_000 });
      expect(runs).toEqual(['web-1: systemctl status nginx --no-pager', 'web-1: systemctl restart nginx', 'web-1: systemctl is-active nginx']);
      // the Needs you row of the approved command goes with the next Inbox redraw
      await page.waitForFunction(() => document.querySelectorAll('[data-needs-top] [data-sec=ssh]').length === 0, undefined, { timeout: 10_000 });
      if (shots) await page.screenshot({ path: join(shots, 'ssh-chat-approved.png') });
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('sign in as the solo owner: a header badge, the solo button only for the owner, one click to approve their own; a second person turns it off', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-solo-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'prod', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'prod' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const anna = /secret=([A-Z2-7]+)/.exec((await cli('api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common)).out)![1]!;
    await cli('task', 'new', 'PLAT-9', 'Resize prod node group', '--requester', 'anna', ...common);
    await cli('task', 'new', 'PLAT-10', 'Resize prod node group again', '--requester', 'anna', ...common);
    expect((await cli('operators', 'on', 'alert-prom-staging', '--by', 'anna', ...common)).out).toContain('waits for a second person');
    // a service token with an approver role: it sees the badge, never the solo button
    const token = 's'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ci-bot', DOP_TOKEN_ROLES: 'platform-lead', DOP_SOLO_OWNER: 'anna' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES; delete process.env.DOP_SOLO_OWNER;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const bot = await (await b.newContext()).newPage();
      bot.on('pageerror', (e) => errors.push(e.message));
      await bot.goto(`http://127.0.0.1:${port}/`);
      await bot.click('[data-login=token]');
      await bot.fill('input[aria-label="API token"]', token);
      await bot.click('button:has-text("Sign in")');
      await needsTab(bot);
      await bot.waitForSelector('[data-needs-top] [data-sec=approvals]');
      await bot.waitForSelector('[data-solo-badge]', { state: 'attached' });
      expect(await bot.locator('[data-solo-btn]').count()).toBe(0);

      const page = await (await b.newContext()).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401|403)/.test(m.text())) errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForSelector('[data-login=code].pri');
      await page.fill('input[aria-label="Name"]', 'anna');
      await page.fill('input[aria-label="Code"]', totp(anna, stepAt(Date.now())));
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-solo-badge]', { state: 'attached' });
      expect(await page.textContent('[data-solo-badge]')).toBe('Solo owner');
      // the settings change: one explicit button "Approve my own change", nothing to type, no code asked again
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-solo-btn="alert-prom-staging"]');
      expect(await page.locator('[data-needs-top] [data-sec=config] button:has-text("Approve")').count()).toBe(1);   // only the solo one
      expect(await page.textContent('[data-needs-top] [data-solo-btn="alert-prom-staging"]')).toBe('Approve my own change');
      expect(await page.getAttribute('[data-needs-top] [data-solo-btn="alert-prom-staging"]', 'title')).toContain('the audit records a self-approval');
      // the card itself says so (the row opened)
      const cfg = '[data-needs-top] .nrow[data-sec=config]';
      await page.click(`${cfg} .ntog`);
      if (process.env.DOP_SHOTS) await page.locator(cfg).screenshot({ path: join(process.env.DOP_SHOTS, 'ui-solo.png') });
      await page.click('[data-needs-top] [data-solo-btn="alert-prom-staging"]');
      await page.waitForSelector('.toast.on >> text=self-approved, solo owner');
      expect(await page.locator('[data-solo-confirm], [data-stepup], [data-prod-confirm]').count()).toBe(0);
      await page.waitForSelector('[data-proposal]', { state: 'detached', timeout: 10_000 });
      // the task step the owner asked for (four eyes in prod): the solo button is in its row, one click again
      const card = '[data-needs-top] .nrow[data-sec=approvals]:has-text("PLAT-9")';
      const step = (await page.getAttribute(`${card} [data-solo-btn]`, 'data-solo-btn'))!;
      await page.click(`${card} [data-solo-btn="${step}"]`);
      await page.waitForSelector(`.toast.on >> text=PLAT-9/${step} self-approved (solo owner)`);
      expect(await page.locator('[data-solo-confirm], [data-stepup], [data-stepup-code]').count()).toBe(0);
      await page.goto(`http://127.0.0.1:${port}/#task/PLAT-9`);
      await page.waitForSelector('[data-solo-audit]');
      await page.goto(`http://127.0.0.1:${port}/#config/Source/alert-prom-staging`);
      await page.waitForSelector('text=self-approved (solo owner)');

      // a second person who can sign in turns it off: no badge, and the owner's other task has no solo button
      await cli('api', 'user', 'add', 'boris', '--roles', 'platform-lead', ...common);
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.reload();
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] .nrow:has-text("PLAT-10")');
      expect(await page.locator('[data-solo-badge]').count()).toBe(0);
      expect(await page.locator('[data-solo-btn]').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 90_000);

  it('two profiles on one address: the switcher shows what needs you there, each page shows only its own', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-pf-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--model', `scripted:${script}`];
    await cli('task', 'new', 'PLAT-7', 'Resize staging node group', '--ws', 'acme', ...common);
    const token = 'p'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--ws', 'all', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const b = await chromium.launch();
    const shot = async (page: { screenshot(o: object): Promise<unknown> }, name: string) => { if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, `${name}.png`) }); };
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 860 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/w/globex/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('#zero');
      expect(await page.textContent('main h1')).toBe('Inbox');
      expect(await page.textContent('main')).not.toContain('PLAT-7');
      expect(await page.textContent('[data-profile=acme] .n')).toBe('1');
      await shot(page, 'desk-globex');
      await page.click('[data-profile-switcher] .psw-btn');
      await page.click('[data-profile=acme]');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]');
      expect(page.url()).toContain('/w/acme/');
      expect(await page.textContent('[data-needs-top] .nrow')).toContain('PLAT-7');
      await shot(page, 'desk-acme');
      await page.click('nav a:has-text("Settings")');
      await page.waitForSelector('[data-settings-side]');
      await shot(page, 'desk-settings');
      await flipTheme(page);
      await page.click('nav a:has-text("Inbox")');
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] .nrow');
      await shot(page, 'desk-dark');
      await page.setViewportSize({ width: 390, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(page, 'desk-phone');
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 60_000);

  it('two profiles from one: the Profiles tab makes one by copy, the switcher shows both, archive hides it', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-pm-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--model', 'none'];
    // a second person who may approve W1 in acme
    const bob = (await cli('api', 'token', 'add', 'bob', '--roles', 'platform-lead', '--ws', 'acme', ...common)).out.split('\n')[0]!;
    const token = 'q'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
    const approve = async (id: string) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/profiles/requests/${id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${bob}`, 'Content-Type': 'application/json' }, body: '{}' });
      expect(r.status, await r.clone().text()).toBe(200);
    };
    const b = await chromium.launch();
    const shots = process.env.DOP_SHOTS;
    const shot = async (page: { screenshot(o: object): Promise<unknown> }, name: string) => { if (shots) await page.screenshot({ path: join(shots, `profiles-${name}.png`), fullPage: true }); };
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1360, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      expect(await page.locator('[data-profile-switcher] [data-profile]').count()).toBe(1);
      await page.goto(`http://127.0.0.1:${port}/#settings/workspace/profiles`);
      await page.waitForSelector('[data-profile-line=acme]');
      expect(await page.textContent('[data-profile-line=acme]')).toMatch(/Profile: .*own credentials, models, agents, rules and data/);
      await shot(page, 'setup-line');
      await page.click('[data-profile-switcher] .psw-btn');
      await page.click('[data-profile-switcher] [data-manage-profiles]');
      await page.waitForSelector('[data-profile-card=acme]');
      expect(await page.textContent('[data-profiles-explain]')).toContain('its own credentials and connections, models, agents');
      expect(await page.getAttribute('[data-settings-tab=profiles]', 'aria-current')).toBe('page');
      await shot(page, 'tab');
      // + New profile has room below it: at least 14 px to the Profiles block, as between the blocks of other Settings tabs
      const gap = async () => { const a = (await page.locator('[data-new-profile-open]').boundingBox())!; const n = (await page.locator('section.blk[data-blk=profiles]').boundingBox())!; return n.y - (a.y + a.height); };
      expect(await gap()).toBeGreaterThanOrEqual(14);
      if (shots) await page.screenshot({ path: join(shots, 'profiles-tab-spacing.png'), fullPage: true });
      await page.click('[data-new-profile-open]');
      await page.waitForSelector('[data-new-profile]');
      const formBox = (await page.locator('[data-new-profile]').boundingBox())!;
      const blkBox = (await page.locator('section.blk[data-blk=profiles]').boundingBox())!;
      expect(blkBox.y - (formBox.y + formBox.height)).toBeGreaterThanOrEqual(14);
      await page.click('[data-new-profile-open]');
      await page.waitForSelector('[data-new-profile]', { state: 'detached' });
      await page.click('[data-new-profile-open]');
      await page.fill('[data-f=name]', 'lab');
      await page.fill('[data-f=title]', 'Lab');
      await page.fill('[data-f=description]', 'experiments, copied from ACME');
      await page.check('[data-start=copy]');
      await page.waitForSelector('[data-copy=Agent]:visible');
      expect(await page.isChecked('[data-copy=Agent]')).toBe(true);
      await page.check('[data-copy=Connection]');
      await shot(page, 'new-form');
      await page.click('[data-create-profile]');
      await page.waitForSelector('[data-profile-request][data-op=create]');
      expect(await page.textContent('[data-profile-request]')).toContain('you cannot approve your own change');
      await shot(page, 'waiting');
      await approve((await page.getAttribute('[data-profile-request]', 'data-profile-request'))!);
      await page.reload();
      await page.waitForSelector('[data-profile-card=lab]');
      expect(await page.locator('[data-profile-switcher] [data-profile]').count()).toBe(2);
      expect(await page.textContent('[data-profile-card=lab] [data-autonomy]')).toContain('dry-run');
      expect(Number(await page.textContent('[data-profile-card=lab] [data-count=Agent] b'))).toBeGreaterThan(0);
      await shot(page, 'two');
      // the new profile opens from the switcher, with its own Setup
      await page.click('[data-profile-switcher] .psw-btn');
      await page.click('[data-profile-switcher] [data-profile=lab]');
      await page.waitForURL(/\/w\/lab\//);
      await page.goto(`http://127.0.0.1:${port}/w/lab/#settings/workspace/profiles`);
      await page.waitForSelector('[data-profile-line=lab]');
      expect(await page.textContent('[data-profile-line=lab]')).toContain('Lab');
      await shot(page, 'lab-setup');
      // archive it from acme: once approved it leaves the switcher
      await page.goto(`http://127.0.0.1:${port}/#settings/profiles`);
      await page.waitForSelector('[data-archive-profile=lab]');
      await page.click('[data-archive-profile=lab]');
      await page.waitForSelector('[data-profile-request][data-op=archive]');
      await approve((await page.getAttribute('[data-profile-request][data-op=archive]', 'data-profile-request'))!);
      await page.reload();
      await page.waitForSelector('[data-archived] [data-profile-card=lab]');
      expect(await page.locator('[data-profile-switcher] [data-profile]').count()).toBe(1);
      expect(await page.isVisible('[data-restore-profile=lab]')).toBe(true);
      await shot(page, 'archived');
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 90_000);
});

describe.runIf(!!PW)('databases in a browser', () => {
  it('chat: a database server and its login, a read from a task\'s chat, a W1 UPDATE approved from the card in the chat', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-db-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    // the server and the Credential naming the connection; the login itself is added in the browser
    writeFileSync(join(agents, 'orders-db.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: orders-db, workspace: acme }
spec:
  type: postgres
  credential: orders-login
  egress: [db.example.com]
  db: { host: db.example.com, database: shop, environment: staging, production: false }
  tools: [{ name: read, tier: R }, { name: write, tier: W1 }]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: orders-login, workspace: acme }
spec: { type: db-login, source: { store: orders-login } }
`);
    const edit = (f: string, from: string, to: string) => { const p = join(agents, f); const s = readFileSync(p, 'utf8'); expect(s).toContain(from); writeFileSync(p, s.replace(from, to)); };
    edit('workspaces.yaml', '"*.acme.internal"]', '"*.acme.internal", "db.example.com"]');
    edit('policy.yaml', '  wip: 3\n', '  wip: 3\n  autonomy: assisted\n');
    edit('agents/cluster-chat.yaml', '  limits:', '    - server: orders-db\n      allow: ["(read|write)"]\n  limits:');
    const script = join(dir, 'script.json');
    const upd = "UPDATE orders SET status = 'paid' WHERE status = 'stuck' AND paid_at IS NOT NULL";
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'stuck orders', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'orders' }], questions: [], tags: [] },
      agentCalls: {
        'chat:which orders': [{ tool: 'sql_query', input: { server: 'orders-db', sql: "SELECT id, email, status, paid_at FROM orders WHERE status = 'stuck' ORDER BY id", why: 'find the stuck orders' } }],
        'chat:mark them paid': [{ tool: 'sql_query', input: { server: 'orders-db', sql: upd, why: 'they were paid; the webhook was lost', expectRows: '2' } }],
      },
      agentTexts: { 'chat:which orders': 'Two orders are **stuck** although they were paid: 7 and 8.', 'chat:mark them paid': 'I proposed the UPDATE; it runs when you approve it.' },
    }));
    // psql, faked: the read gives rows; the plan, the dry run and the run count 2
    const runs: string[] = [];
    let stuck = 2;
    const exec = async (r: ClientRun): Promise<ClientResult> => {
      const sql = r.argv.filter((_, i) => r.argv[i - 1] === '-c').join('\n');
      runs.push(`${r.env.PGUSER} ${sql}`);
      const ok = (stdout: string, stderr = ''): ClientResult => ({ code: 0, stdout, stderr, truncated: false, timedOut: false });
      if (sql.includes('EXPLAIN (FORMAT JSON)')) return ok('"QUERY PLAN"\n"[{""Plan"": {""Plan Rows"": 2}}]"\n');
      if (sql.includes('dop-dry-run')) return { code: 3, stdout: '', stderr: `ERROR:  dop-dry-run: ${stuck}`, truncated: false, timedOut: false };
      if (/(^|\n)DO /.test(sql)) { const n = stuck; stuck = 0; return ok('', `NOTICE:  dop-rows: ${n}`); }
      return ok(stuck ? 'id,email,status,paid_at\n7,ann@example.com,stuck,2026-12-17 10:02\n8,bob@example.com,stuck,2026-12-17 10:05\n' : 'id,email,status,paid_at\n');
    };
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`, '--store-key', join(dir, 'k')];
    const token = (await cli('api', 'token', 'add', 'anna', '--roles', 'platform-lead', ...common)).out.split('\n')[0]!;
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r, db: { exec, resolve: async () => ['192.0.2.10'] } }); });
    const b = await chromium.launch();
    const dshots = process.env.DOP_DB_SHOTS ?? process.env.DOP_SHOTS;
    const shot = async (page: Page, name: string, full = true) => { if (dshots) await page.screenshot({ path: join(dshots, `db-${name}.png`), fullPage: full }); };
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/connections`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      // the login: Sources → Systems → List → Database login; the password is never shown again
      await page.click('.phd [data-add="#connect"]', { timeout: 30_000 });
      await page.waitForSelector('[data-connect-group=data] [data-provider=database]');
      await page.click('[data-provider=database]');
      await page.fill('[data-field=name]', 'orders-login');
      await page.fill('[data-field=user]', 'dop_rw');
      await page.fill('[data-field=password]', 'rw-Secret-pw-1');
      await page.fill('[data-field=readUser]', 'dop_ro');
      await page.fill('[data-field=readPassword]', 'ro-Secret-pw-2');
      await shot(page, 'connection-form');
      await page.click('#connsave');
      await page.waitForSelector('#conntest');
      expect(await page.content()).not.toContain('Secret-pw');
      await shot(page, 'connection');
      // a ticket, and its chat beside the task
      await cli('task', 'new', 'PLAT-7', 'Orders stuck after payment', ...common);
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await needsTab(page);
      await page.waitForSelector('[data-ctx="task:PLAT-7"] .ti', { timeout: 30_000, state: 'attached' });
      await openNeeds(page);
      await page.click('[data-ctx="task:PLAT-7"] .ti');
      await page.waitForFunction(() => document.querySelector('[data-chattitle]')?.textContent === 'PLAT-7 Orders stuck after payment');
      // R: runs at once, the e-mails masked
      await page.fill('[data-chatpanel] #chatbox', 'which orders are stuck?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 30_000 });
      expect(await page.textContent('[data-chatpanel] [data-msg=agent]')).toContain('stuck');
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatch(/^dop_ro BEGIN TRANSACTION READ ONLY\nSELECT id, email/);
      await shot(page, 'read');
      // W1: a proposal, a card in the chat with the SQL, the server, the database, the user and the dry run's count
      await page.fill('[data-chatpanel] #chatbox', 'mark them paid');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      const card = page.locator('[data-chatpanel] [data-sqlchange]');
      await card.waitFor({ timeout: 30_000 });
      expect(await card.getAttribute('data-state')).toBe('pending');
      expect(await card.locator('[data-sql]').textContent()).toBe(upd);
      expect(await card.locator('[data-sql] .kw').first().textContent()).toBe('UPDATE');
      expect(await card.locator('[data-sql] .str').first().textContent()).toBe("'paid'");
      expect(await card.textContent()).toContain('orders-db (postgres, db.example.com)');
      expect(await card.textContent()).toContain('dop_rw');
      expect(await card.locator('[data-sql-estimate]').textContent()).toBe('dry run: 2 rows changed, rolled back · plan: about 2 rows · the agent expects 2 rows');
      expect(await card.locator('[data-sql-bound]').textContent()).toBe('stopped and rolled back above 2 rows');
      expect(runs.filter((x) => /(^|\n)DO /.test(x) && !x.includes('dop-dry-run'))).toHaveLength(0); // nothing written yet
      expect(stuck).toBe(2);
      await shot(page, 'proposal');
      // the Inbox beside the chat lists it too
      await needsTab(page);
      await page.waitForSelector('[data-needs-top] [data-sec=sql]');
      expect(await page.locator('[data-sqlchange]').count()).toBe(2); // the Inbox's card and the chat's
      await card.locator('[data-sql-approve]').click();
      // done (or failed: then say why)
      await page.waitForSelector('[data-chatpanel] [data-sqlchange]:is([data-state=done], [data-state=failed])', { timeout: 30_000 }).catch(() => undefined);
      expect(await card.getAttribute('data-state'), JSON.stringify({ toast: await page.locator('.toast').allTextContents(), runs: runs.map((x) => x.slice(0, 40)), audit: (() => { const st = openProfileState(join(dir, 'data'), 'acme'); try { return st.auditOf(['db.proposed', 'db.decided', 'db.run', 'db.done']).map((x) => [x.kind, JSON.stringify(x.data).slice(0, 300)]); } finally { st.close(); } })(), api: await page.evaluate(async (t) => (await fetch('/api/db/changes?task=PLAT-7', { headers: { Authorization: `Bearer ${t}` } })).text(), token) })).toBe('done');
      expect(await card.locator('[data-sql-result]').textContent()).toBe('2 rows changed, committed');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-chatpanel] [data-msg=agent]')].some((m) => m.textContent!.includes('ran: 2 rows changed')), undefined, { timeout: 30_000 });
      expect(runs.filter((x) => x.startsWith('dop_rw DO ') && !x.includes('dop-dry-run'))).toHaveLength(1);
      expect(stuck).toBe(0);
      await shot(page, 'approved');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      await shot(page, 'approved-phone', false);
      expect(errors).toEqual([]);
    } finally { await b.close(); ac.abort(); await done; }
  }, 180_000);
});
