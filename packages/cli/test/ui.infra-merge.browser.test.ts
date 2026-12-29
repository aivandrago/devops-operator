/**
 * One page for places (owner 2026-12-26): Servers & clusters with the chips All · Servers · Clusters · Clouds · Needs
 * attention (the cloud accounts are its Clouds chip; the old Cloud accounts address lands there, its query kept); every
 * row's Access cell says the credential check it rests on. The credential checks are on Connections (What dop reads, All sign-ins → Checks): each card
 * its check and Test, every check in one table (Checks); the old Health anchors land there. Health & build is about dop
 * itself, with one line for the credentials and no + Add. "+ Add" in the head is contextual. Settings → Access →
 * Sign-ins is Credentials. 1440 and 390 without sideways scrolling.
 * The places, the clouds, the checks, the systems and /api/prod are stubbed with page.route (the shape core sends); the
 * rest is a real serve. Sample data only.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-places-'));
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
const PROD = { status: 'grey', count: 0, staging: 0, pending: 0, since: now - 86400e3, checkedAt: now - 8e3, problems: [], muted: [], production: [] };
const SUBJECTS = [{ key: 'server:web-1', kind: 'server', name: 'web-1', env: 'production', from: 'alert labels env=production' },
  { key: 'cloud:aws-prod', kind: 'cloud', name: 'aws-prod', env: 'production', from: 'its CloudAccount environment' }];
const srv = (name: string, status: string) => ({ name, aliases: [], status, why: status === 'ok' ? [] : ['an alert fires'], machine: null, alerts: [], sources: ['alert-prom'], findings: [], nodes: [], alertSources: [{ source: 'alert-prom' }] });
const SERVERS = [srv('web-1', 'ok'), srv('cache-3', 'ok')];
const CLUSTERS = [{ name: 'eu-1', title: 'Cluster eu-1', read: true, state: 'ok', operators: [], nodes: [], scopes: [], hosts: [],
  agent: { state: 'connected', lastSeen: now - 30e3, agent: 'v1.3.0', platform: 'linux/amd64', kubernetes: 'v1.31.2', namespaces: [], workloads: [], services: 4, pods: 31, ingresses: [], notReady: [], warnings: [], counts: { workloads: 12, notReady: 0, warnings: 0 } } }];
const CLOUD = { accounts: [
  { name: 'aws-prod', title: 'AWS production', provider: 'aws', target: '123456789012', enabled: true, role: 'arn:aws:iam::123456789012:role/dop-read', check: { ok: true, readOnly: 'yes', at: now - 600e3 },
    inventory: { provider: 'aws', at: now - 1800e3, totals: { ec2: 17, eks: 2, rds: 3 } } },
  { name: 'gcp-data', title: 'Google data', provider: 'gcp', target: 'data-project', enabled: true, serviceAccount: 'dop-read@data-project.iam.gserviceaccount.com', inventory: null }] };
// the checks of three credentials: the ssh key of ops-ssh works, the Prometheus login fails, the Gitea bot works
const PROBES = [
  { credential: 'ops-ssh-key', ok: true, checked: 'root', at: now - 5 * 60_000, ms: 12 },
  { credential: 'prom-auth', ok: false, checked: 'mint', at: now - 3 * 60_000, ms: 40, cause: 'expired', error: '401 Unauthorized', fix: 'replace the token' },
  { credential: 'gitea-bot', ok: true, checked: 'mint', at: now - 9 * 60_000, ms: 30, note: 'a test credential was made and revoked' },
];
const svc = (id: string, title: string, provider: string, state: string, items: Record<string, unknown>[], c?: string) => ({ id, title, provider, state, reason: state === 'ok' ? 'all that uses it works' : 'failing: 401 Unauthorized', checkedAt: now - 9 * 60_000, items,
  ...(c ? { connection: { name: c, stored: true, testable: true, test: { ok: state !== 'failing', note: 'checked', at: now - 9 * 60_000 } } } : {}) });
const SERVICES = { summary: { ok: 2, attention: 1, unset: 0 }, services: [
  svc('conn:gitea-main', 'Gitea', 'gitea', 'ok', [{ kind: 'Credential', name: 'gitea-bot', state: 'ok', reason: 'a test credential was made and revoked', at: now - 9 * 60_000 }], 'gitea-main'),
  svc('conn:prom', 'Prometheus', 'prometheus', 'failing', [{ kind: 'Credential', name: 'prom-auth', state: 'failing', reason: 'failing: 401 Unauthorized' }, { kind: 'Source', name: 'alert-prom', state: 'ok', reason: 'read on its last round' }], 'prom'),
  svc('conn:ops', 'Ops SSH', 'ssh', 'ok', [{ kind: 'Credential', name: 'ops-ssh-key', state: 'ok', reason: 'the key was read' }, { kind: 'ToolServer', name: 'ops-ssh', state: 'ok', reason: 'signs in with ops-ssh-key' }], 'ops'),
] };
const conn = (name: string, provider: string) => ({ name, provider, title: name, public: {}, test: { ok: true, note: 'signed in', at: now - 9 * 60_000 }, usedBy: [] });
const CONNS = { connections: [conn('gitea-main', 'gitea'), conn('prom', 'prometheus'), conn('ops', 'ssh')], intakes: [] };

async function stub(page: Page) {
  const posted: { path: string; body: unknown }[] = [];
  await page.route('**/api/prod**', (r) => r.fulfill({ json: { ...PROD, ...(new URL(r.request().url()).searchParams.get('subjects') === '1' ? { subjects: SUBJECTS } : {}) } }));
  await page.route('**/api/fleet/servers', (r) => r.fulfill({ json: { servers: SERVERS, addresses: [] } }));
  await page.route('**/api/fleet/servers/*/check', (r) => r.fulfill({ json: { can: false, reason: 'no-rules', why: 'no rule runs it at once', commands: [], person: true, last: null, wait: 0 } }));
  await page.route('**/api/fleet/clusters', (r) => r.fulfill({ json: { clusters: CLUSTERS } }));
  await page.route('**/api/cloud', (r) => r.fulfill({ json: CLOUD }));
  await page.route('**/api/credentials', (r) => r.fulfill({ json: PROBES }));
  await page.route('**/api/services', (r) => r.fulfill({ json: SERVICES }));
  await page.route('**/api/connections', (r) => r.fulfill({ json: CONNS }));
  await page.route('**/api/connections/test', (r) => { posted.push({ path: '/api/connections/test', body: r.request().postDataJSON() }); return r.fulfill({ json: { ok: true, note: 'signed in as dop-bot' } }); });
  // web-1 is a host of the ssh tool server ops-ssh, which signs in with ops-ssh-key
  await page.route('**/api/config/resources', async (r) => { const res = await r.fetch(); const list = await res.json() as unknown[]; return r.fulfill({ json: [...list, { kind: 'ToolServer', name: 'ops-ssh', type: 'ssh', workspace: 'acme' }] }); });
  await page.route('**/api/config/resources/ToolServer/ops-ssh**', (r) => r.fulfill({ json: { doc: { spec: { type: 'ssh', credential: 'ops-ssh-key', ssh: { hosts: [{ name: 'web-1', address: '192.0.2.10', user: 'dop', hostKeys: ['ssh-ed25519 AAAA'] }] } } } } }));
  return posted;
}
async function signIn(page: Page, w: Awaited<ReturnType<typeof world>>, dark = false) {
  await page.goto(`${w.url}/`);
  await page.evaluate((d) => { localStorage.setItem('dop-theme', d ? 'dark' : 'light'); localStorage.setItem('dop-conns-open', '1'); }, dark);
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
async function landsOn(page: Page, url: string, from: string, to: string) {
  await page.goto(`${url}/${from}`);
  await page.waitForFunction((t) => location.hash === t, to, { timeout: 10_000 }).catch(async () => { throw new Error(`${from} → ${await hash(page)}, not ${to}`); });
}

describe.runIf(!!PW)('One page for places, checks in Systems, Health only dop', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('Servers & clusters: five chips, the Clouds chip lists the cloud accounts, the Access cell has its credential check', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await stub(page);
    await signIn(page, w);
    await page.goto(`${w.url}/#settings/infrastructure`);
    await page.waitForSelector('[data-set-intro=infrastructure]');
    expect(await page.locator('[data-set-item="infrastructure/clouds"]').count()).toBe(0);
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.waitForSelector('[data-infra-table=places] tr[data-place="server:web-1"]');
    expect(await page.$$eval('[data-infra-kind]', (xs) => xs.map((x) => [x.getAttribute('data-infra-kind'), x.firstChild!.textContent, x.querySelector('[data-n]')!.textContent])))
      .toEqual([['all', 'All', '5'], ['server', 'Servers', '2'], ['cluster', 'Clusters', '1'], ['cloud', 'Clouds', '2'], ['attention', 'Needs attention', '0']]);
    // All: the cloud accounts are places too
    expect((await page.$$eval('[data-infra-table=places] tr[data-place]', (xs) => xs.map((x) => x.getAttribute('data-place')))).sort())
      .toEqual(['cloud:aws-prod', 'cloud:gcp-data', 'cluster:eu-1', 'server:cache-3', 'server:web-1']);
    // Access: the ssh key of web-1's tool server; cache-3 is reported through Prometheus, whose login fails; eu-1's agent has no check
    const check = (p: string) => page.$eval(`[data-place="${p}"] [data-access-check]`, (x) => [x.getAttribute('data-access-check'), x.textContent]);
    expect(await check('server:web-1')).toEqual(['ok', 'ok · checked 5m ago']);
    expect(await check('server:cache-3')).toEqual(['failing', 'failing · checked 3m ago']);
    expect(await check('cluster:eu-1')).toEqual(['none', '—']);
    expect(await check('cloud:aws-prod')).toEqual(['ok', 'ok · checked 10m ago']);
    expect(await check('cloud:gcp-data')).toEqual(['unchecked', 'not checked']);
    // the adds are in the head, + Add cloud account only on the Clouds chip
    expect(await page.getAttribute('.phd [data-infra-add=server]', 'href')).toBe('#connect/ssh');
    expect(await page.locator('.phd [data-infra-add=cluster]').count()).toBe(1);
    expect(await page.isVisible('.phd [data-infra-add=cloud]')).toBe(false);
    expect(await page.locator('.phd [data-add]').count()).toBe(0);
    await shot(page, 'servers-all-1440');
    // Clouds: the rows of the Cloud accounts page, with the environment picker, Check and Read now; the chip in the address
    await page.click('[data-infra-kind=cloud]');
    await page.waitForSelector('[data-infra-table=clouds] tr[data-cloud="aws-prod"]');
    expect(await hash(page)).toBe('#settings/infrastructure/servers?kind=cloud');
    expect(await page.$$eval('[data-infra-table=clouds] tr[data-cloud]', (xs) => xs.map((x) => x.getAttribute('data-cloud')))).toEqual(['aws-prod', 'gcp-data']);
    expect(await page.$$eval('[data-infra-table=clouds] thead th', (xs) => xs.map((x) => x.textContent))).toEqual(['Account', 'Cloud', 'Access', 'Environment', 'What it read', 'Signs as', '']);
    expect(await page.textContent('tr[data-cloud="aws-prod"]')).toContain('17 EC2 instances');
    expect(await page.locator('tr[data-cloud="aws-prod"] [data-env-pick="cloud:aws-prod"]').count()).toBe(1);
    expect(await page.locator('tr[data-cloud="aws-prod"] [data-cloud-check]').count()).toBe(1);
    expect(await page.locator('tr[data-cloud="aws-prod"] [data-cloud-read]').count()).toBe(1);
    expect(await page.isVisible('.phd [data-infra-add=cloud]')).toBe(true);
    expect(await page.getAttribute('.phd [data-infra-add=cloud]', 'href')).toBe('#connections/sign-ins/cloud');
    await shot(page, 'servers-clouds-1440');
    // a reload keeps the chip; the search finds an account by its project
    await page.reload();
    await page.waitForSelector('[data-infra-kind=cloud][aria-pressed=true]');
    await page.fill('[data-infra-search]', 'data-project');
    expect(await page.$$eval('[data-infra-table=clouds] tr[data-cloud]', (xs) => xs.map((x) => x.getAttribute('data-cloud')))).toEqual(['gcp-data']);
    await page.fill('[data-infra-search]', '');
    await page.click('[data-infra-kind=all]');
    expect(await hash(page)).toBe('#settings/infrastructure/servers');
    // the old Cloud accounts address lands on the Clouds chip, its query kept; Fleet's too
    await landsOn(page, w.url, '#settings/infrastructure/clouds?q=aws', '#settings/infrastructure/servers?q=aws&kind=cloud');
    await page.waitForSelector('[data-infra-kind=cloud][aria-pressed=true]');
    await landsOn(page, w.url, '#fleet/clouds', '#settings/infrastructure/servers?kind=cloud');
    // without the chip in the address it is not Clouds
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.waitForSelector('[data-infra-kind=all][aria-pressed=true]');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Connections → What dop reads: each card its check and Test; All sign-ins → Checks has every credential check; old Health anchors land there', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const posted = await stub(page);
    await signIn(page, w);
    await page.goto(`${w.url}/#connections/reads`);
    await page.evaluate(() => localStorage.setItem('dop-conns-open', '1'));
    await page.reload();
    await page.waitForSelector('[data-service="conn:gitea-main"] [data-sys-check]');
    const sys = (id: string) => page.$eval(`[data-service="${id}"] [data-sys-check]`, (x) => [x.getAttribute('data-sys-check'), x.textContent]);
    expect(await sys('conn:gitea-main')).toEqual(['ok', 'Credential check: ok · checked 9m ago']);
    expect(await sys('conn:prom')).toEqual(['failing', 'Credential check: failing · checked 3m ago']);
    expect(await sys('conn:ops')).toEqual(['ok', 'Credential check: ok · checked 5m ago']);
    // its credential is a "Credential: <name>" link (Sign-in until 2026-12-26)
    expect(await page.textContent('[data-service="conn:gitea-main"] [data-sys-signin=gitea-bot]')).toBe('Credential: gitea-bot');
    // Test: the same call as the connection's page
    await page.click('[data-service="conn:gitea-main"] [data-test-conn=gitea-main]');
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0]).toEqual({ path: '/api/connections/test', body: { name: 'gitea-main' } });
    // the head's one add is + Connect a system (owner 2026-12-28: one add for all of Connections)
    expect(await page.getAttribute('.phd [data-add]', 'href')).toBe('#connect');
    expect(await page.textContent('.phd [data-add]')).toBe('+ Connect a system');
    await shot(page, 'systems-cards-1440');
    // Checks: every credential check in one table, the failing one with its fix; the line above the cards leads there (the
    // Cards · List · Checks switch is gone: List and Checks are filters of All sign-ins, menu audit 2026-12-29)
    expect(await page.locator('[data-sys-views]').count()).toBe(0);
    await page.click('[data-blk=services] .sub a[href="#connections/sign-ins/checks"]');
    await page.waitForSelector('[data-blk=credentials] [data-cred-checks="3"]');
    expect(await hash(page)).toBe('#connections/sign-ins/checks');
    expect(await page.$$eval('tr[data-cred-check]', (xs) => xs.map((x) => [x.getAttribute('data-cred-check'), x.getAttribute('data-state')]))).toEqual([['ops-ssh-key', 'ok'], ['prom-auth', 'failing'], ['gitea-bot', 'ok']]);
    expect(await page.textContent('tr[data-cred-check=prom-auth]')).toContain('replace the token');
    expect(await page.getAttribute('[data-cred-filter=checks]', 'aria-pressed')).toBe('true');
    await shot(page, 'systems-checks-1440');
    // the old addresses of the checks on Health land here
    for (const old of ['#settings/infrastructure/health/credentials', '#settings/health/credentials', '#settings/infrastructure/health/checks']) await landsOn(page, w.url, old, '#connections/sign-ins/checks');
    await page.waitForSelector('[data-cred-checks="3"]');
    // the foot of What dop reads and All sign-ins lead here
    await page.goto(`${w.url}/#connections/reads`);
    await page.waitForSelector('[data-foot-health]');
    expect(await page.getAttribute('[data-foot-health]', 'href')).toBe('#connections/sign-ins/checks');
    expect(await page.locator('[data-add-source]').count()).toBe(0);
    await page.goto(`${w.url}/#settings/access/credentials`);
    await page.waitForSelector('[data-checks-link]');
    expect(await page.getAttribute('[data-checks-link]', 'href')).toBe('#connections/sign-ins/checks');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Health & build: dop itself, one line for the credentials, no + Add; Sign-ins is Credentials; the + Add of each page', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await stub(page);
    await signIn(page, w);
    await page.goto(`${w.url}/#settings/infrastructure/health`);
    await page.waitForSelector('[data-health-creds]');
    expect(await page.textContent('[data-health-creds]')).toBe('Credentials: 2 work, 1 failing · open in Connections → Checks');
    expect(await page.getAttribute('[data-health-creds-link]', 'href')).toBe('#connections/sign-ins/checks');
    expect(await page.locator('[data-blk=credentials]').count()).toBe(0);
    expect(await page.locator('.phd [data-add]').count()).toBe(0);
    expect(await page.locator('[data-build]').count()).toBe(1);
    expect(await page.locator('[data-health-pollers-line]').count()).toBe(1);
    await shot(page, 'health-1440');
    // Sign-ins became Credentials, then Connections → All sign-ins (owner 2026-12-28); the old addresses land, what follows and the query kept
    // it is in the top bar, so Access lists it no more (owner 2026-12-29); the search still finds it, with its ↗
    await page.goto(`${w.url}/#settings/access`);
    await page.waitForSelector('[data-set-intro=access]');
    expect(await page.isVisible('[data-set-item="access/connections"]')).toBe(false);
    expect(await page.locator('[data-set-card="access/connections"]').count()).toBe(0);
    await page.fill('[data-settings-search]', 'connections');
    expect(await page.textContent('[data-set-item="access/connections"]')).toBe('Connections↗');
    expect(await page.getAttribute('[data-set-item="access/connections"]', 'href')).toBe('#connections');
    await page.fill('[data-settings-search]', '');
    expect(await page.locator('[data-set-item="access/sign-ins"], [data-set-item="access/credentials"]').count()).toBe(0);
    await landsOn(page, w.url, '#settings/access/sign-ins', '#connections/sign-ins');
    await landsOn(page, w.url, '#settings/access/sign-ins/cloud', '#connections/sign-ins/cloud');
    await landsOn(page, w.url, '#settings/access/sign-ins?x=1', '#connections/sign-ins?x=1');
    await landsOn(page, w.url, '#settings/cloud', '#connections/sign-ins/cloud');
    await page.waitForSelector('[data-sign-group=cloud]');
    // the search finds the new places by the old words
    await page.goto(`${w.url}/#settings`);
    await page.waitForSelector('[data-settings-search]');
    const found = async (q: string) => { await page.fill('[data-settings-search]', q); return page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item]', (xs) => xs.map((x) => x.getAttribute('data-set-item'))); };
    expect(await found('credential checks')).toEqual(['access/connections', 'infrastructure/servers']);
    expect(await found('cloud accounts')).toEqual(expect.arrayContaining(['access/connections', 'infrastructure/servers']));
    expect(await found('probe')).toEqual(['access/connections', 'infrastructure/servers']);
    expect(await found('sign-ins')).toEqual(['access/connections']);
    await page.fill('[data-settings-search]', '');
    // + Add per page: none where nothing is added or the page has its own add, the one thing a page adds, the generic chooser elsewhere
    for (const [at, want] of [['#settings/infrastructure/workers', null], ['#settings/finance/spend', null], ['#settings/infrastructure/health', null],
      ['#settings/infrastructure/operators', null], ['#settings/ai/models', null], ['#settings/access/tokens', null], ['#settings/access/rules', null],
      ['#settings/ai/agents', '#config/new/Agent'],
      // People adds a person in its own form, so the generic chooser is not in its head (menu audit, owner 2026-12-29)
      ['#settings/access/people', null], ['#settings/ai/knowledge', null], ['#settings/ai/findings-tickets', null], ['#settings', '#config/new']] as const) {
      await page.goto(`${w.url}/${at}`);
      await page.waitForSelector('[data-settings-side]');
      await page.waitForTimeout(150);
      expect([at, await page.locator('.phd [data-add]').count() ? await page.getAttribute('.phd [data-add]', 'href') : null]).toEqual([at, want]);
    }
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  for (const dark of [false, true]) {
    it(`390: Servers & clusters (All and Clouds), Systems and its Checks, Health: no sideways scroll (${dark ? 'dark' : 'light'})`, async () => {
      const page = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await stub(page);
      await signIn(page, w, dark);
      for (const [at, ready, name] of [['#settings/infrastructure/servers', '[data-place="cloud:aws-prod"] [data-access-check]', 'servers-all'],
        ['#settings/infrastructure/servers?kind=cloud', 'tr[data-cloud="aws-prod"] [data-env-pick]', 'servers-clouds'],
        ['#connections/reads', '[data-service="conn:prom"] [data-sys-check]', 'systems-cards'], ['#connections/sign-ins/checks', '[data-cred-checks="3"]', 'systems-checks'],
        ['#settings/infrastructure/health', '[data-health-creds]', 'health']] as const) {
        await page.goto(`${w.url}/${at}`);
        await page.waitForSelector(ready);
        await page.waitForTimeout(250);
        expect(await sideways(page), at).toBeLessThanOrEqual(1);
        await shot(page, `${name}-390-${dark ? 'dark' : 'light'}`);
      }
      // the rows are cards on a phone, the cloud rows too
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.waitForSelector('[data-place="cloud:aws-prod"]');
      expect(await page.$eval('[data-place="cloud:aws-prod"]', (x) => [getComputedStyle(x).display, (x.closest('.od-tw') as HTMLElement).scrollWidth - (x.closest('.od-tw') as HTMLElement).clientWidth])).toEqual(['flex', 0]);
      await page.close();
    }, 120_000);
  }
});
