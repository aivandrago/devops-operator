/**
 * Fleet folded into Settings (owner 2026-12-26): the top menu is Inbox · Sources · Knowledge · Settings; Settings →
 * Infrastructure holds Operators, Servers & clusters (one compact row a place: kind, environment, access, last seen,
 * open findings; chips, a search, + Add server and + Add cluster; cloud accounts on its Clouds chip), Workers; a host's and a
 * cluster's Knowledge node opens on its Status tab (a small page of its own when nothing is learned of it yet); every
 * old #fleet address lands on its new place with its query. 1440 and 390 without sideways scrolling; text contrast in
 * light and dark. The places, the clouds and /api/prod are stubbed with page.route (the shape core sends); the rest is
 * a real serve. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the screenshots.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-infra-'));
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
const SUBJECTS = [
  { key: 'server:web-1', kind: 'server', name: 'web-1', env: 'production', from: 'alert labels env=production' },
  { key: 'server:stage-db', kind: 'server', name: 'stage-db', env: 'staging', from: 'alert labels env=staging' },
  { key: 'cluster:eu-1', kind: 'cluster', name: 'eu-1', env: 'production', from: 'node labels env=prod' },
];
const PROD = { status: 'grey', count: 0, staging: 0, pending: 0, since: now - 86400e3, checkedAt: now - 8e3, problems: [], muted: [], production: [] };
const srv = (name: string, status: string, alerts: unknown[] = []) => ({ name, aliases: [], status, why: status === 'ok' ? [] : ['an alert fires'], machine: null, alerts, sources: ['alert-prom-staging'], findings: [], nodes: [], alertSources: [{ source: 'alert-prom-staging' }] });
const SERVERS = [
  srv('web-1', 'fault', [{ alert: 'ApiErrorRate', severity: 'critical', summary: '5xx above 4%', labels: { env: 'production', instance: 'web-1' }, since: new Date(now - 600e3).toISOString(), source: 'alert-prom-staging', finding: 41 }]),
  srv('stage-db', 'attention', [{ alert: 'DiskFilling', severity: 'warning', summary: '/var at 87%', labels: { env: 'staging' }, since: new Date(now - 540e3).toISOString(), source: 'alert-prom-staging', finding: 42 }]),
  srv('cache-3', 'ok'),
];
const node = (name: string) => ({ name, state: 'ok', facts: [['CPU', '8'], ['Memory', '32 GiB'], ['Kubelet', 'v1.31.2']] });
const CLUSTERS = [
  { name: 'eu-1', title: 'Cluster eu-1', read: true, state: 'ok', operators: [], nodes: [node('eu-1-a'), node('eu-1-b')], scopes: [], hosts: [],
    agent: { state: 'connected', lastSeen: now - 30e3, agent: 'v1.3.0', platform: 'linux/amd64', kubernetes: 'v1.31.2', namespaces: [], workloads: [], services: 4, pods: 31, ingresses: [], notReady: [], warnings: [], counts: { workloads: 12, notReady: 0, warnings: 0 } } },
];
const CLOUD = { accounts: [{ name: 'aws-prod', title: 'AWS production', provider: 'aws', target: '123456789012', enabled: true, role: 'arn:aws:iam::123456789012:role/dop-read', readOnly: 'yes', checkedAt: now - 3600e3,
  inventory: { provider: 'aws', at: now - 1800e3, totals: { ec2: 17, eks: 2, rds: 3 } } }] };

async function stub(page: Page) {
  await page.route('**/api/prod**', (r) => r.fulfill({ json: { ...PROD, ...(new URL(r.request().url()).searchParams.get('subjects') === '1' ? { subjects: SUBJECTS } : {}) } }));
  await page.route('**/api/fleet/servers', (r) => r.fulfill({ json: { servers: SERVERS, addresses: [] } }));
  await page.route('**/api/fleet/servers/*', (r) => {
    const n = decodeURIComponent(new URL(r.request().url()).pathname.split('/').pop()!).toLowerCase();
    const s = SERVERS.find((x) => x.name === n);
    return s ? r.fulfill({ json: { server: s, history: null, clusters: [] } }) : r.fulfill({ status: 404, json: { error: `no server ${n}` } });
  });
  await page.route('**/api/fleet/clusters', (r) => r.fulfill({ json: { clusters: CLUSTERS } }));
  await page.route('**/api/cloud', (r) => r.fulfill({ json: CLOUD }));
}

async function signIn(page: Page, w: Awaited<ReturnType<typeof world>>, dark = false) {
  await page.goto(`${w.url}/`);
  await page.evaluate((d) => localStorage.setItem('dop-theme', d ? 'dark' : 'light'), dark);
  await page.goto(`${w.url}/#inbox/history`);
  await page.reload();
  await page.fill('input[aria-label="API token"]', w.anna);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-prod-bell]');
}
const hash = (page: Page) => page.evaluate(() => location.hash);
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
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

describe.runIf(!!PW)('Fleet folded into Settings → Infrastructure and the Status tab', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('the menu has no Fleet; every old #fleet address lands on its new place with its query', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await stub(page);
    await signIn(page, w);
    expect(await page.$$eval('.top nav a', (xs) => xs.map((x) => x.getAttribute('href')))).toEqual(['#inbox', '#connections', '#knowledge', '#settings']);
    await shot(page, 'nav-1440');
    for (const [from, to, ready] of [
      ['#fleet', '#settings/infrastructure/servers', '[data-infra-table=places]'],
      ['#fleet/overview', '#settings/infrastructure/servers', '[data-infra-table=places]'],
      ['#fleet/map', '#settings/infrastructure/servers', '[data-infra-table=places]'],
      ['#fleet/all?q=web', '#settings/infrastructure/servers?q=web', '[data-infra-table=places]'],
      ['#fleet/servers', '#settings/infrastructure/servers', '[data-infra-kind=server][aria-pressed=true]'],
      ['#fleet/clusters', '#settings/infrastructure/servers', '[data-infra-kind=cluster][aria-pressed=true]'],
      ['#fleet/workers', '#settings/infrastructure/workers', '[data-infra-pools]'],
      ['#fleet/operators', '#settings/infrastructure/operators', '[data-op-tile]'],
      ['#fleet/operators/skt-staging', '#settings/infrastructure/operators/skt-staging', '[data-op-drawer].open'],
      ['#fleet/skt-staging', '#settings/infrastructure/operators/skt-staging', '[data-op-drawer].open'],
      ['#sources/operators/skt-staging', '#settings/infrastructure/operators/skt-staging', '[data-op-drawer].open'],
      ['#fleet/server/web-1', '#knowledge/node/host/web-1?tab=status', '[data-knode-panel=status] [data-server-page=web-1]'],
      ['#fleet/server/web-1?tab=facts', '#knowledge/node/host/web-1?tab=facts', '[data-knode-bare], [data-knode]'],
      ['#fleet/cluster/eu-1', '#knowledge/node/cluster/eu-1?tab=status', '[data-knode-panel=status] [data-cluster-page=eu-1]'],
      ['#fleet/findings?sort=rising', '#inbox/findings?sort=rising', '[data-findings], [data-fd-views]'],
      ['#settings/infrastructure/clouds', '#settings/infrastructure/servers?kind=cloud', '[data-infra-kind=cloud][aria-pressed=true]'],
    ] as const) {
      await page.goto(`${w.url}/${from}`);
      await page.waitForFunction((t) => location.hash === t, to, { timeout: 10_000 }).catch(async () => { throw new Error(`${from} → ${await hash(page)}, not ${to}`); });
      await page.waitForSelector(ready);
      if (from === '#fleet/operators/skt-staging' || from === '#fleet/skt-staging' || from === '#sources/operators/skt-staging') await page.keyboard.press('Escape');
    }
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Settings → Infrastructure: Operators, Servers & clusters, Workers and Cloud accounts, in the Settings style', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await stub(page);
    await signIn(page, w);
    await page.goto(`${w.url}/#settings/infrastructure`);
    await page.waitForSelector('[data-set-intro=infrastructure]');
    expect(await page.$$eval('[data-settings-side] [data-set-item^="infrastructure/"]', (xs) => xs.map((x) => x.getAttribute('data-set-item'))))
      .toEqual(['infrastructure/operators', 'infrastructure/servers', 'infrastructure/workers', 'infrastructure/pollers', 'infrastructure/repositories', 'infrastructure/health', 'infrastructure/hyperhands']);
    // Operators: the tiles as before, their details, + Connect an operator
    await page.click('[data-set-item="infrastructure/operators"]');
    await page.waitForSelector('[data-op-tile="skt-staging"]');
    expect(await hash(page)).toBe('#settings/infrastructure/operators');
    expect(await page.textContent('[data-set-title]')).toBe('Operators');
    expect(await page.getAttribute('[data-infra-add=operator]', 'href')).toBe('#config/new/for/connect');
    // one add, right of the page's title (owner 2026-12-27): no generic + Add next to it
    expect(await page.locator('.sg-trow [data-infra-add=operator]').count()).toBe(1);
    expect(await page.locator('[data-add], [data-infra-add]').count()).toBe(1);
    await shot(page, 'settings-operators-1440');
    await page.click('[data-op-open="skt-staging"]');
    await page.waitForSelector('[data-op-drawer].open');
    expect(await page.textContent('#opd-title')).toBe('skt-staging');
    await page.keyboard.press('Escape');
    // Servers & clusters: one row a place, the problems first; chips by kind, a search, the adds
    await page.click('[data-set-item="infrastructure/servers"]');
    await page.waitForSelector('[data-infra-table=places] tr[data-place]');
    expect(await page.textContent('[data-set-title]')).toBe('Servers & clusters');
    expect(await page.$$eval('[data-infra-table=places] thead th', (xs) => xs.map((x) => x.textContent))).toEqual(['Name', 'Kind', 'Environment', 'Access', 'Last seen by dop', 'Open findings', '']);
    const places = () => page.$$eval('[data-infra-table=places] tr[data-place]', (xs) => xs.map((x) => x.getAttribute('data-place')));
    expect((await places()).sort()).toEqual(['cloud:aws-prod', 'cluster:eu-1', 'server:cache-3', 'server:stage-db', 'server:web-1']);
    expect((await places()).slice(0, 2).sort()).toEqual(['server:stage-db', 'server:web-1']);    // what needs a look first
    expect(await page.textContent('[data-place="server:web-1"] [data-env-chip]')).toBe('prod');
    expect(await page.getAttribute('[data-place="server:web-1"] [data-access]', 'data-access')).toBe('reports:read-only');
    expect(await page.getAttribute('[data-place="cluster:eu-1"] [data-access]', 'data-access')).toBe('k8s:read-only');
    expect(await page.getAttribute('[data-place="server:web-1"] [data-place-findings]', 'href')).toBe('#inbox/findings?q=web-1');
    expect(await page.getAttribute('[data-place="server:web-1"] [data-place-link]', 'href')).toBe('#knowledge/node/host/web-1?tab=status');
    expect(await page.getAttribute('[data-place="cluster:eu-1"] [data-place-link]', 'href')).toBe('#knowledge/node/cluster/eu-1?tab=status');
    expect(await page.getAttribute('[data-infra-add=server]', 'href')).toBe('#connections/add/ssh');
    await shot(page, 'settings-servers-1440');
    await page.click('[data-infra-kind=cluster]');
    expect(await places()).toEqual(['cluster:eu-1']);
    await page.click('[data-infra-kind=attention]');
    expect((await places()).sort()).toEqual(['server:stage-db', 'server:web-1']);
    await page.click('[data-infra-kind=all]');
    await page.fill('[data-infra-search]', 'stage');
    expect(await places()).toEqual(['server:stage-db']);
    await page.fill('[data-infra-search]', '');
    await page.click('[data-infra-add=cluster]');
    await page.waitForSelector('[data-infra-panel]:not([hidden])');
    // Workers: the pools and the workers now and before
    await page.click('[data-set-item="infrastructure/workers"]');
    await page.waitForSelector('[data-infra-pools]');
    expect(await page.textContent('[data-set-title]')).toBe('Workers');
    // Worker pool settings: in the head, right of the title; it opens its panel under the line
    await page.click('.sg-trow [data-infra-add=pool]');
    await page.waitForSelector('[data-infra-panel]:not([hidden]) [data-pool-help]');
    expect(await page.getAttribute('[data-infra-add=pool]', 'aria-expanded')).toBe('true');
    await shot(page, 'settings-workers-1440');
    // Cloud accounts: the Clouds chip of Servers & clusters (owner 2026-12-26), one row each, Check and Read now
    await page.click('[data-set-item="infrastructure/servers"]');
    await page.waitForSelector('[data-infra-kind=cloud]');
    await page.click('[data-infra-kind=cloud]');
    await page.waitForSelector('[data-infra-table=clouds] tr[data-cloud="aws-prod"]');
    expect(await hash(page)).toBe('#settings/infrastructure/servers?kind=cloud');
    expect(await page.textContent('[data-set-title]')).toBe('Servers & clusters');
    expect(await page.textContent('tr[data-cloud="aws-prod"]')).toContain('17 EC2 instances');
    expect(await page.locator('tr[data-cloud="aws-prod"] [data-cloud-check]').count()).toBe(1);
    // no intro sentence (owner 2026-12-30): only a small link to the map in the head
    expect(await page.locator('[data-infra-sub]').count()).toBe(0);
    expect(await page.getAttribute('[data-set-meta] [data-infra-map]', 'href')).toBe('#knowledge/map');
    expect(await page.isVisible('.phd [data-infra-add=cloud]')).toBe(true);
    await shot(page, 'settings-clouds-1440');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('the Status tab: first and the default on a host and a cluster; a place with no node gets a small page', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await stub(page);
    await signIn(page, w);
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.click('[data-place="server:web-1"] [data-place-link]');
    await page.waitForSelector('[data-knode-panel=status] [data-server-page=web-1] [data-status-now]');
    expect(await hash(page)).toBe('#knowledge/node/host/web-1?tab=status');
    expect(await page.getAttribute('[data-knode-tab=status]', 'aria-selected')).toBe('true');
    expect(await page.$$eval('[data-knode-tab]', (xs) => xs[0]!.getAttribute('data-knode-tab'))).toBe('status');
    expect(await page.$$eval('[data-status-now] [data-status-row]', (xs) => xs.map((x) => x.getAttribute('data-status-row'))))
      .toEqual(['state', 'alerts', 'disk', 'load', 'seen', 'access', 'source']);
    expect(await page.textContent('[data-status-row=alerts]')).toBe('1 (1 critical)');
    expect(await page.textContent('[data-status-row=state]')).toContain('an alert fires');
    expect(await page.getAttribute('[data-status-src="alert-prom-staging"]', 'href')).toBe('#settings/infrastructure/operators/alert-prom-staging');
    expect(await page.locator('[data-server-page=web-1] tr[data-alert=ApiErrorRate]').count()).toBe(1);
    expect(await page.locator('[data-server-page=web-1] [data-env-box="server:web-1"]').count()).toBe(1);
    // Run check (owner 2026-12-26): web-1 is reached by no ssh tool server here, so the button is off and says why
    expect(await page.getAttribute('[data-knode-panel=status] [data-server-check=web-1]', 'data-check-state')).toBe('no-ssh');
    expect(await page.locator('[data-knode-panel=status] [data-server-check=web-1]:disabled').count()).toBe(1);
    // nothing learned of web-1 yet: its own small page, said so, the path back to Servers & clusters
    if (await page.locator('[data-knode-bare]').count()) {
      expect(await page.textContent('[data-knode-bare-why]')).toContain('has learned no fact about it yet');
      expect(await page.getAttribute('[data-knode-bare] [data-crumb=places]', 'href')).toBe('#settings/infrastructure/servers');
    }
    await shot(page, 'host-status-1440');
    // a stage server's disk alert is said in the first lines
    await page.goto(`${w.url}/#knowledge/node/host/stage-db`);
    await page.waitForSelector('[data-server-page=stage-db] [data-status-row=disk]');
    expect(await page.textContent('[data-status-row=disk]')).toContain('DiskFilling');
    // a cluster: its Status by default
    await page.goto(`${w.url}/#knowledge/node/cluster/eu-1`);
    await page.waitForSelector('[data-knode-panel=status] [data-cluster-page=eu-1] [data-status-now]');
    expect(await page.getAttribute('[data-knode-tab=status]', 'aria-selected')).toBe('true');
    await shot(page, 'cluster-status-1440');
    // a host dop knows nothing of: no page of its own
    await page.goto(`${w.url}/#knowledge/node/host/nowhere-9`);
    await page.waitForSelector('[data-knode-missing]');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('1440 and 390: no sideways scrolling on the four pages, the Status tab and the menu; the phone menu has no Fleet', async () => {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const page = await b.newPage({ viewport: { width, height }, ...(width < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
      await stub(page);
      await signIn(page, w, width < 500);
      if (width < 500) {
        expect(await page.$$eval('.top nav a', (xs) => xs.map((x) => x.getAttribute('href')))).toEqual(['#inbox', '#connections', '#knowledge', '#settings']);
        await shot(page, 'nav-390');
      }
      for (const [at, ready] of [['#settings/infrastructure/operators', '[data-op-tile]'], ['#settings/infrastructure/servers', '[data-infra-table=places] tr[data-place]'],
        ['#settings/infrastructure/workers', '[data-infra-pools]'], ['#settings/infrastructure/clouds', '[data-infra-table=clouds] tr[data-cloud]'],
        ['#knowledge/node/host/web-1?tab=status', '[data-server-page=web-1] [data-status-now]']] as const) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector(ready);
        await page.waitForTimeout(200);
        expect(await sideways(page), `${at} @${width}`).toBeLessThanOrEqual(1);
        if (width < 500) await shot(page, `phone-${at.replace(/^#/, '').replace(/[/?=]/g, '-')}-390`);
      }
      await page.close();
    }
  }, 120_000);

  it('contrast: the four pages and the Status tab meet WCAG AA in light and dark', async () => {
    const found: string[] = [];
    for (const dark of [false, true]) {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      await stub(page);
      await signIn(page, w, dark);
      for (const [at, ready] of [['#settings/infrastructure/operators', '[data-op-tile]'], ['#settings/infrastructure/servers', '[data-infra-table=places] tr[data-place]'],
        ['#settings/infrastructure/workers', '[data-infra-pools]'], ['#settings/infrastructure/clouds', '[data-infra-table=clouds] tr[data-cloud]'],
        ['#knowledge/node/host/web-1?tab=status', '[data-server-page=web-1] [data-status-now]']] as const) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector(ready);
        await page.waitForTimeout(200);
        found.push(...(await contrastIssues(page, at.startsWith('#knowledge') ? '[data-knode-panel=status]' : '.sg-main')).map((x) => `${dark ? 'dark' : 'light'} ${at}: ${x}`));
        if (dark) await shot(page, `dusk-${at.replace(/^#/, '').replace(/[/?=]/g, '-')}-1440`);
      }
      await page.close();
    }
    expect(found).toEqual([]);
  }, 120_000);
});
