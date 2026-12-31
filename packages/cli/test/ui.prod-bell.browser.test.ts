/**
 * The production bell (SPEC §11.6) in a real browser: grey while production is fine (the panel says "All clear since"),
 * red with the count and a pulse (none under reduced motion) while anything is wrong, amber for staging only; the panel
 * lists what, where, since, severity, a link and Discuss / Fix / Mute; the Needs you tab pins a red Production row; the
 * tab title gets "● " and the favicon a dot; on a phone the bell is in the first row next to Stop. Text contrast in
 * both themes; the rows of Servers & clusters carry an environment chip, the Status tab of a server or a cluster the choice. /api/prod and the Fleet places are
 * stubbed with page.route (the shape core sends); the rest is a real serve. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes previews.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { ddPick } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-prod-'));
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
const problem = (o: Record<string, unknown>) => ({ env: 'production', severity: 'critical', source: 'prom', firstSeen: now - 540e3, raisedAt: now - 510e3, fp: 'x', ...o });
const RED = {
  status: 'red', count: 3, staging: 1, pending: 0, since: now - 510e3, checkedAt: now - 8e3,
  problems: [
    problem({ id: 'alert:a1', kind: 'alert', title: 'ApiErrorRate: 5xx above 4% for 5 min', where: 'server web-1', since: now - 600e3, link: '#knowledge/node/host/web-1?tab=status', finding: 41 }),
    problem({ id: 'silent:cluster:eu-1', kind: 'silent', severity: 'critical', title: 'Its cluster agent is silent: the cluster cannot be read', where: 'cluster eu-1', since: now - 1500e3, link: '#knowledge/node/cluster/eu-1?tab=status', source: undefined }),
    problem({ id: 'task:OPS-12', kind: 'task', severity: 'high', title: 'dop task failed: Roll back the payments release', where: 'task OPS-12', since: now - 3000e3, link: '#task/OPS-12', task: 'OPS-12', source: undefined }),
    problem({ id: 'alert:s1', kind: 'alert', env: 'staging', severity: 'warning', title: 'DiskFilling: /var at 87%', where: 'server stage-db', link: '#knowledge/node/host/stage-db?tab=status', finding: 42 }),
  ],
  muted: [],
  production: [{ key: 'server:web-1', kind: 'server', name: 'web-1', from: 'alert labels env=production' }, { key: 'cluster:eu-1', kind: 'cluster', name: 'eu-1', from: 'node labels env=prod' }],
};
const GREY = { status: 'grey', count: 0, staging: 0, pending: 0, since: now - 2 * 86400e3 - 3 * 3600e3, checkedAt: now - 8e3, problems: [], muted: [], production: RED.production };
const AMBER = { ...GREY, status: 'amber', staging: 1, since: now - 600e3, problems: [RED.problems[3]] };
const SUBJECTS = [
  { key: 'server:web-1', kind: 'server', name: 'web-1', env: 'production', from: 'alert labels env=production' },
  { key: 'server:stage-db', kind: 'server', name: 'stage-db', env: 'staging', from: 'ssh host stage-db: environment staging' },
  { key: 'cluster:eu-1', kind: 'cluster', name: 'eu-1', env: 'production', from: 'node labels env=prod' },
  { key: 'cluster:lab', kind: 'cluster', name: 'lab', env: 'dev', from: 'set by anna', set: { env: 'dev', by: 'anna', at: now - 86400e3, reason: 'test bench' } },
];

/** Stubs /api/prod (the bell) with `cur()`; ?subjects=1 also gets the places; records what the page posts. */
async function stubProd(page: Page, cur: () => Record<string, unknown>, posts: { path: string; body: unknown }[] = []) {
  await page.route('**/api/prod**', async (r) => {
    const u = new URL(r.request().url());
    if (r.request().method() === 'POST') { posts.push({ path: u.pathname, body: r.request().postDataJSON() }); return r.fulfill({ json: { ok: true } }); }
    return r.fulfill({ json: { ...cur(), ...(u.searchParams.get('subjects') === '1' ? { subjects: SUBJECTS } : {}) } });
  });
}
async function sampleFleet(page: Page) {
  const srv = (name: string, status: string, alerts: unknown[] = []) => ({ name, aliases: [], status, why: status === 'ok' ? [] : ['an alert fires'], machine: null, alerts, sources: ['prom'], findings: [], nodes: [], alertSources: [] });
  await page.route('**/api/fleet/servers', (route) => route.fulfill({ json: { servers: [
    srv('web-1', 'fault', [{ alert: 'ApiErrorRate', severity: 'critical', summary: '5xx above 4%', labels: { env: 'production' }, since: new Date(now - 600e3).toISOString(), source: 'prom', finding: 41 }]),
    srv('stage-db', 'attention', [{ alert: 'DiskFilling', severity: 'warning', summary: '/var at 87%', labels: { env: 'staging' }, since: new Date(now - 540e3).toISOString(), source: 'prom', finding: 42 }]),
  ], addresses: [] } }));
  const node = (name: string) => ({ name, state: 'ok', facts: [['CPU', '8'], ['Memory', '32 GiB'], ['Kubelet', 'v1.31.2']] });
  await page.route('**/api/fleet/clusters', (route) => route.fulfill({ json: { clusters: [
    { name: 'eu-1', title: 'Cluster eu-1', read: true, state: 'attention', operators: [], nodes: [node('eu-1-a'), node('eu-1-b'), node('eu-1-c')], scopes: [], hosts: [],
      agent: { state: 'silent', lastSeen: now - 1500e3, agent: 'v1.3.0', platform: 'linux/amd64', kubernetes: 'v1.31.2', namespaces: [], workloads: [], services: 4, pods: 31, ingresses: [], notReady: [], warnings: [], counts: { workloads: 12, notReady: 0, warnings: 0 }, created: now - 86400e3 * 9, by: 'anna' } },
    { name: 'lab', title: 'Cluster lab', read: true, state: 'ok', operators: [], nodes: [node('lab-1')], scopes: [], hosts: [] },
  ] } }));
}

async function signIn(page: Page, w: Awaited<ReturnType<typeof world>>, dark = false) {
  await page.goto(`${w.url}/`);
  await page.evaluate((d) => localStorage.setItem('dop-theme', d ? 'dark' : 'light'), dark);
  // a new hash on the same page is no new load: the sign-in form drawn again by its redraw could take the token away
  // from under the fill; a reload draws it once
  await page.goto(`${w.url}/#inbox/history`);
  await page.reload();
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-prod-bell]').catch(async (e: Error) => {
    throw new Error(`${e.message}\nURL ${page.url()}\nPAGE ${(await page.textContent('body').catch(() => ''))?.slice(0, 400)}`);
  });
}

/** WCAG 2 text contrast by computed style inside `root`: 4.5:1, large text 3:1; hidden and faded text skipped. */
async function contrastIssues(page: Page, root: string): Promise<string[]> {
  return page.evaluate((sel) => {
    type C = [number, number, number, number];
    const cvs = document.createElement('canvas'); cvs.width = cvs.height = 1;
    const cx = cvs.getContext('2d', { willReadFrequently: true })!;
    const rgba = (c: string): C => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const over = (top: C, under: C): C => { const a = top[3] + under[3] * (1 - top[3]); if (!a) return [0, 0, 0, 0]; return [0, 1, 2].map((i) => (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a).concat(a) as C; };
    const lum = (c: C) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a: C, b: C) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    const out: string[] = [];
    for (const r0 of document.querySelectorAll(sel)) {
      const walker = document.createTreeWalker(r0, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const el = n.parentElement!;
        if (!n.textContent!.trim() || el.closest('.sr,[hidden],svg,:disabled')) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        let faded = false;
        for (let e: Element | null = el; e; e = e.parentElement) { const st = getComputedStyle(e); if (Number(st.opacity) < 0.99 || st.visibility !== 'visible' || st.display === 'none') { faded = true; break; } }
        if (faded) continue;
        let under: C = [255, 255, 255, 1];
        const layers: C[] = [];
        for (let e: Element | null = el; e; e = e.parentElement) { const bg = rgba(getComputedStyle(e).backgroundColor); if (bg[3] > 0) { layers.push(bg); if (bg[3] >= 0.99) break; } }
        for (const l of layers.reverse()) under = over(l, under);
        const st = getComputedStyle(el);
        const c = ratio(over(rgba(st.color), under), under);
        const size = parseFloat(st.fontSize), bold = Number(st.fontWeight) >= 700;
        const need = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
        if (c < need - 0.01) out.push(`${c.toFixed(2)} < ${need}: "${n.textContent!.trim().slice(0, 40)}" (${el.className || el.tagName.toLowerCase()})`);
      }
    }
    return out;
  }, root);
}

describe.runIf(!!PW)('the production bell in the browser', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('grey and all clear; red with the count, the panel, the title and favicon; amber for staging only; Esc closes', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    let cur: Record<string, unknown> = GREY;
    await stubProd(page, () => cur);
    await signIn(page, w);
    expect(await page.getAttribute('[data-prod-bell]', 'data-prod-bell')).toBe('grey');
    expect(await page.getAttribute('[data-prod-bell]', 'aria-label')).toBe('Production: all clear');
    expect(await page.title()).toBe('dop');
    await page.click('[data-prod-bell]');
    await page.waitForSelector('[data-prod-panel=grey] [data-prod-clear]');
    expect(await page.textContent('[data-prod-clear]')).toMatch(/^All clear since .+ \(2d\)$/);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-prod-panel]', { state: 'detached' });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('prodbell');

    cur = RED;
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.waitForSelector('[data-prod-bell=red][data-n="3"]');
    expect(await page.getAttribute('[data-prod-bell]', 'aria-label')).toBe('Production: 3 problems, staging: 1');
    expect(await page.title()).toBe('● dop');
    expect(await page.getAttribute('link[rel=icon][type="image/svg+xml"]', 'href')).toMatch(/^data:image\/svg\+xml,/);
    // a gentle pulse while red
    await page.waitForFunction(() => { const e = document.querySelector('[data-prod-bell]'); return !!e && getComputedStyle(e, '::after').animationName === 'bellpulse'; }, undefined, { timeout: 5000 });
    await page.click('[data-prod-bell]');
    await page.waitForSelector('[data-prod-panel=red]');
    const items = await page.$$eval('[data-prod-panel] [data-prod-list] [data-prod-item]', (xs) => xs.map((x) => `${(x as HTMLElement).dataset.env}|${x.querySelector('.psev')!.textContent}|${x.querySelector('.pm')!.textContent}`));
    expect(items).toEqual([
      expect.stringMatching(/^production\|critical\|server web-1 · alert from prom · since 1[01]m ago$/),
      expect.stringMatching(/^production\|critical\|cluster eu-1 · silent · since 2[5-7]m ago$/),
      expect.stringMatching(/^production\|high\|task OPS-12 · dop task · since 5\dm ago$/),
      expect.stringMatching(/^staging\|warning\|server stage-db/),
    ]);
    // production first, then staging apart; the heading counts production only
    expect(await page.$$eval('[data-prod-panel] [data-prod-group] h3', (xs) => xs.map((x) => x.textContent))).toEqual(['Production (3)', 'Staging (1)']);
    expect(await page.textContent('[data-prod-panel] h2 .pst')).toBe('3 problems');
    // Discuss and Fix where there is a finding, Discuss (its task) for a task, Mute everywhere, a link each
    expect(await page.$$eval('[data-prod-panel] [data-prod-item="alert:a1"] .pa > *', (xs) => xs.map((x) => x.textContent))).toEqual(['Open ↗', 'Discuss', 'Fix', 'Mute']);
    expect(await page.$$eval('[data-prod-panel] [data-prod-item="silent:cluster:eu-1"] .pa > *', (xs) => xs.map((x) => x.textContent))).toEqual(['Open ↗', 'Mute']);
    expect(await page.getAttribute('[data-prod-panel] [data-prod-item="task:OPS-12"] [data-prod-discuss]', 'href')).toBe('#task/OPS-12');
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, 'prod-bell-red-panel-1440-day.png') }); }
    // Discuss stays on the page (owner 2026-12-25): no side chat here, so the chat drawer opens over Servers & clusters
    await page.click('[data-prod-panel] [data-prod-item="alert:a1"] [data-prod-discuss]');
    await page.waitForSelector('[data-chatpanel=drawer]');
    await page.waitForSelector('[data-prod-panel]', { state: 'detached' });
    expect(await page.evaluate(() => location.hash)).toBe('#settings/infrastructure/servers');
    // on the Inbox it opens in the chat column on the right, the page stays
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-chatpanel=side]');
    await page.click('[data-prod-bell]');
    await page.waitForSelector('[data-prod-panel=red]');
    await page.click('[data-prod-panel] [data-prod-item="alert:a1"] [data-prod-discuss]');
    await page.waitForFunction(() => document.querySelector('[data-chatpanel=side] [data-chatctx]:not([hidden])') !== null || (document.querySelector('[data-chatpanel=side]')?.textContent || '').includes('finding'), undefined, { timeout: 5000 });
    expect(await page.evaluate(() => location.hash)).toBe('#inbox/needs');
    expect(await page.$('[data-chatpanel=drawer]')).toBeNull();
    await page.click('[data-prod-bell]');
    await page.waitForSelector('[data-prod-panel=red]');
    // a press outside closes it
    await page.mouse.click(700, 600);
    await page.waitForSelector('[data-prod-panel]', { state: 'detached' });

    cur = AMBER;
    await page.goto(`${w.url}/#inbox/history`);
    await page.waitForSelector('[data-prod-bell=amber][data-n="1"]');
    expect(await page.title()).toBe('dop');
    expect(await page.getAttribute('link[rel=icon][type="image/svg+xml"]', 'href')).toBe('favicon.svg');
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);

  it('Mute: a reason and how long, posted for that problem; the page does not redraw under the form', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const posts: { path: string; body: unknown }[] = [];
    await stubProd(page, () => RED, posts);
    await signIn(page, w);
    await page.click('[data-prod-bell]');
    await page.click('[data-prod-panel] [data-prod-mute="silent:cluster:eu-1"]');
    await page.click('[data-prod-panel] [data-mute-go]');
    await page.waitForSelector('[data-prod-panel] .ferr:has-text("Say why")');
    expect(await page.$$eval('[data-prod-panel] [data-mute-for]', (xs) => xs.map((x) => (x as HTMLElement).dataset.muteFor))).toEqual(['1h', '4h', '1d', '7d', 'changed']);
    await page.fill('[data-prod-panel] [data-mute-reason]', 'the agent is being upgraded');
    await page.click('[data-prod-panel] [data-mute-for="4h"]');
    await page.click('[data-prod-panel] [data-mute-go]');
    await page.waitForFunction(() => !document.querySelector('[data-prod-panel] [data-mute-form]'));
    expect(posts).toEqual([{ path: '/api/prod/mute', body: { id: 'silent:cluster:eu-1', reason: 'the agent is being upgraded', for: '4h' } }]);
    await page.close();
  }, 60_000);

  it('Fix on an alert no repository keeps starts an ops task (no ticket) and the bell shows it; no intake: said plainly, with an ops task instead', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const disk = problem({ id: 'alert:d1', kind: 'alert', severity: 'warning', title: 'DiskSpaceHigh: web-1: disk 91% full', where: 'server web-1', since: now - 600e3, link: '#knowledge/node/host/web-1?tab=status', finding: 51, fixKind: 'ops' });
    const svc = problem({ id: 'alert:l1', kind: 'alert', title: 'LedgerErrors: 5xx above 4%', where: 'cluster eu-1', since: now - 600e3, link: '#knowledge/node/cluster/eu-1?tab=status', finding: 52, fixKind: 'pr' });
    let fixed = false;
    const cur = () => ({ ...RED, count: 2, problems: [fixed ? { ...disk, fixTask: 'OPS-1', fixTaskState: 'Triage' } : disk, svc] });
    await stubProd(page, cur);
    const acts: Record<string, unknown>[] = [];
    await page.route('**/api/findings/act', async (r) => {
      const body = r.request().postDataJSON() as { ids: number[]; ops?: boolean };
      acts.push(body);
      if (body.ids[0] === 51) { fixed = true; return r.fulfill({ json: { results: [{ id: 51, ok: true, task: 'OPS-1', kind: 'ops', link: { task: 'OPS-1' } }] } }); }
      if (!body.ops) return r.fulfill({ status: 409, json: { error: 'no intake watches acme/ledger (the repository of ledger): connect a Gitea intake for it, file the ticket in another repository with Ticket, or start an ops task', noIntake: true, repos: ['acme/ledger'], options: ['acme/infra'] } });
      return r.fulfill({ json: { results: [{ id: 52, ok: true, task: 'OPS-2', kind: 'ops', link: { task: 'OPS-2' } }] } });
    });
    await signIn(page, w);
    await page.click('[data-prod-bell]');
    await page.waitForSelector('[data-prod-panel] [data-prod-fix="alert:d1"]');
    expect(await page.getAttribute('[data-prod-fix="alert:d1"]', 'title')).toMatch(/^An ops task in dop now: it diagnoses the server/);
    expect(await page.getAttribute('[data-prod-fix="alert:l1"]', 'title')).toMatch(/proposes the fix as a pull request/);
    await page.click('[data-prod-fix="alert:d1"]');
    await page.waitForSelector('#toast:has-text("Task OPS-1 started: it checks with read-only commands and asks you before any change")');
    // the item now shows its task instead of Fix
    await page.waitForSelector('[data-prod-panel] [data-prod-item="alert:d1"] [data-prod-fix-task="OPS-1"]');
    expect(await page.textContent('[data-prod-fix-task="OPS-1"]')).toBe('Task OPS-1 · Triage');
    expect(await page.getAttribute('[data-prod-fix-task="OPS-1"]', 'href')).toBe('#task/OPS-1');
    expect(await page.$('[data-prod-fix="alert:d1"]')).toBeNull();
    // a service whose repository no intake reads: the reason in words, where the button is, and an ops task instead
    await page.click('[data-prod-fix="alert:l1"]');
    await page.waitForSelector('[data-prod-item="alert:l1"] [data-fix-no-intake="52"]');
    expect(await page.textContent('[data-fix-no-intake="52"]')).toContain('no intake watches acme/ledger (the repository of ledger)');
    expect(await page.textContent('[data-fix-no-intake="52"]')).toContain('Repositories an intake reads: acme/infra');
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, 'prod-bell-fix-no-intake-1440-day.png') }); }
    await page.click('[data-fix-ops="52"]');
    await page.waitForSelector('#toast:has-text("Task OPS-2 started")');
    expect(acts).toEqual([{ action: 'fix', ids: [51] }, { action: 'fix', ids: [52] }, { action: 'fix', ids: [52], ops: true }]);
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);

  it('Needs you pins a red Production row on top while the bell is red, and opens on it; none when grey', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    let cur: Record<string, unknown> = RED;
    await stubProd(page, () => cur);
    await signIn(page, w);
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-itab=needs][aria-selected=true].hot.prod');
    const first = await page.$eval('[data-needs-top]', (e) => (e.firstElementChild as HTMLElement).dataset.key);
    expect(first).toBe('prod');
    expect(await page.textContent('[data-prod-row] .nti')).toBe('3 problems in production');
    // the pinned row counts as one: the tab, the menu and the tile take it in; the tile never says All clear
    const tabN = Number(await page.textContent('[data-itab=needs] [data-need-count]'));
    expect(tabN).toBeGreaterThanOrEqual(1);
    expect(await page.textContent('nav a[href="#inbox"] .n')).toBe(String(tabN));
    expect(await page.getAttribute('[data-needs-top]', 'data-n')).toBe(String(tabN));
    await page.goto(`${w.url}/#inbox/tasks`);
    await page.waitForSelector('[data-istrip] [data-need-go].bad');
    await page.waitForSelector('[data-kpi=needs] [data-prod-tile]', { state: 'attached' });
    expect(await page.textContent('[data-kpi=needs] [data-prod-tile]')).toMatch(/^Production: 3 problems/);
    expect(await page.$('[data-kpi=needs] [data-all-clear]')).toBeNull();
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-prod-row]');
    await page.click('[data-prod-row] [data-row-open]');
    await page.waitForSelector('[data-prod-row] .ndet:not([hidden]) [data-prod-item="task:OPS-12"]');
    // only production problems in the row
    expect(await page.$$eval('[data-prod-row] [data-prod-item]', (xs) => xs.map((x) => (x as HTMLElement).dataset.env))).toEqual(['production', 'production', 'production']);
    cur = GREY;
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-prod-bell=grey]');
    await page.waitForSelector('[data-needs-top]');
    expect(await page.$('[data-prod-row]')).toBeNull();
    await page.close();
  }, 60_000);

  it('no pulse under reduced motion', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    await stubProd(page, () => RED);
    await signIn(page, w);
    await page.waitForSelector('[data-prod-bell=red]');
    expect(await page.$eval('[data-prod-bell]', (e) => getComputedStyle(e, '::after').animationName)).toBe('none');
    await page.close();
  }, 60_000);

  it('a phone (390): the bell is in the first row next to Stop; the panel fits the screen', async () => {
    const page = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await stubProd(page, () => RED);
    await signIn(page, w, true);
    const box = (s: string) => page.$eval(s, (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right }; });
    const bell = await box('[data-prod-bell]');
    const stop = await box('[data-kill-open]');
    const nav = await box('.top nav');
    expect(Math.abs(bell.y + bell.h / 2 - (stop.y + stop.h / 2))).toBeLessThan(6);
    expect(bell.y + bell.h).toBeLessThanOrEqual(nav.y + 1);
    await page.click('[data-prod-bell]');
    const p = await box('[data-prod-panel]');
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.r).toBeLessThanOrEqual(390);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'prod-bell-red-panel-390-dusk.png') });
    await page.close();
  }, 60_000);

  it('contrast: the bell, the panel, the Needs you row and the environment chips of Servers & clusters meet WCAG AA in light and dark', async () => {
    const found: string[] = [];
    for (const dark of [false, true]) {
      for (const cur of [RED, GREY, AMBER]) {
        const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
        await stubProd(page, () => cur);
        await sampleFleet(page);
        await signIn(page, w, dark);
        await page.goto(`${w.url}/#inbox/needs`);
        await page.waitForSelector(`[data-prod-bell=${cur.status}]`);
        if (cur === RED) await page.click('[data-prod-row] [data-row-open]');
        await page.click('[data-prod-bell]');
        await page.waitForSelector('[data-prod-panel]');
        found.push(...(await contrastIssues(page, '.top .bellw, .nrow.prodrow')).map((x) => `${dark ? 'dark' : 'light'} ${cur.status}: ${x}`));
        await page.goto(`${w.url}/#settings/infrastructure/servers`);
        await page.waitForSelector('[data-env-chip]');
        found.push(...(await contrastIssues(page, '[data-infra-table=places]')).map((x) => `${dark ? 'dark' : 'light'} servers: ${x}`));
        await page.close();
      }
    }
    expect(found).toEqual([]);
  }, 180_000);

  it('Servers & clusters: an environment chip on each row; on the Status tab where it was read and a person\'s choice, posted with why', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const posts: { path: string; body: unknown }[] = [];
    await stubProd(page, () => RED, posts);
    await sampleFleet(page);
    await signIn(page, w, true);
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.waitForSelector('[data-env-chip]');
    expect(await page.$$eval('[data-infra-table=places] tr[data-place]', (xs) => xs.map((x) => `${(x as HTMLElement).dataset.kind}:${x.querySelector('[data-place-link]')!.textContent}=${x.querySelector('[data-env-chip]')?.textContent ?? '-'}`).sort()))
      .toEqual(['cluster:Cluster eu-1=prod', 'cluster:Cluster lab=dev', 'server:stage-db=staging', 'server:web-1=prod']);
    if (SHOTS) {
      await page.screenshot({ path: join(SHOTS, 'servers-env-chips-1440-dusk.png') });
      const p2 = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await stubProd(p2, () => RED);
      await sampleFleet(p2);
      await signIn(p2, w, true);
      await p2.goto(`${w.url}/#settings/infrastructure/servers`);
      await p2.waitForSelector('[data-env-chip]');
      await p2.screenshot({ path: join(SHOTS, 'servers-env-chips-390-dusk.png') });
      await p2.close();
    }
    // the environment is chosen on the cluster's Status tab (its Knowledge node), the row's name leads there
    expect(await page.getAttribute('[data-place="cluster:lab"] [data-place-link]', 'href')).toBe('#knowledge/node/cluster/lab?tab=status');
    await page.click('[data-place="cluster:lab"] [data-place-link]');
    const card = '[data-knode-panel=status]';
    await page.waitForSelector(`${card} [data-env-box="cluster:lab"]`);
    expect(await page.textContent(`${card} [data-env-box] dd`)).toBe('dev · set by anna (“test bench”)');
    await ddPick(page, `${card} [data-env-select]`, 'staging');
    await page.fill(`${card} [data-env-why]`, 'it runs the stage now');
    await page.click(`${card} [data-env-save]`);
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('lab: staging'));
    expect(posts).toEqual([{ path: '/api/prod/env', body: { subject: 'cluster:lab', env: 'staging', reason: 'it runs the stage now' } }]);
    await page.close();
  }, 90_000);

  it('previews: the bell grey and all clear, 1440 and 390, dusk', async () => {
    if (!SHOTS) return;
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const page = await b.newPage({ viewport: { width, height }, ...(width < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
      await stubProd(page, () => GREY);
      await signIn(page, w, true);
      await page.click('[data-prod-bell]');
      await page.waitForSelector('[data-prod-clear]');
      await page.screenshot({ path: join(SHOTS, `prod-bell-grey-all-clear-${width}-dusk.png`) });
      await page.close();
      const red = await b.newPage({ viewport: { width, height }, ...(width < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
      await stubProd(red, () => RED);
      await signIn(red, w, true);
      await red.goto(`${w.url}/#inbox/needs`);
      await red.waitForSelector('[data-prod-row]');
      if (width > 500) { await red.click('[data-prod-bell]'); await red.waitForSelector('[data-prod-panel]'); }
      await red.screenshot({ path: join(SHOTS, `prod-bell-red-${width > 500 ? 'panel' : 'needs'}-${width}-dusk.png`) });
      await red.close();
    }
  }, 120_000);
});
