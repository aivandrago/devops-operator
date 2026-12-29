/**
 * Settings → Infrastructure follow-ups (owner 2026-12-26): Run check on a host's Status tab and on its row (only what
 * the rules run at once; off with the reason when there is no SSH, no rule, or the minute is not over), a cluster's
 * Read now off with its reason; the environment as a select in each row of Cloud accounts and of the worker pools
 * (POST /api/prod/env, as the Status tab); the rows of Servers & clusters and Cloud accounts as cards on a phone.
 * The places, the checks, the clouds, the pools and /api/prod are stubbed with page.route (the shape core sends); the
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
import { ddPick } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-infra2-'));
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
  { key: 'cloud:aws-prod', kind: 'cloud', name: 'aws-prod', env: 'production', from: 'its CloudAccount environment' },
  { key: 'pool:burst', kind: 'pool', name: 'burst', env: 'staging', from: 'you set it', set: { env: 'staging', by: 'anna', at: now - 3600e3 } },
];
const PROD = { status: 'grey', count: 0, staging: 0, pending: 0, since: now - 86400e3, checkedAt: now - 8e3, problems: [], muted: [], production: [] };
const srv = (name: string, status: string) => ({ name, aliases: [], status, why: status === 'ok' ? [] : ['an alert fires'], machine: null, alerts: [], sources: ['alert-prom-staging'], findings: [], nodes: [], alertSources: [{ source: 'alert-prom-staging' }] });
const SERVERS = [srv('web-1', 'ok'), srv('stage-db', 'ok'), srv('cache-3', 'ok')];
const CLUSTERS = [{ name: 'eu-1', title: 'Cluster eu-1', read: true, state: 'ok', operators: [], nodes: [], scopes: [], hosts: [],
  agent: { state: 'connected', lastSeen: now - 30e3, agent: 'v1.3.0', platform: 'linux/amd64', kubernetes: 'v1.31.2', namespaces: [], workloads: [], services: 4, pods: 31, ingresses: [], notReady: [], warnings: [], counts: { workloads: 12, notReady: 0, warnings: 0 } } }];
const CLOUD = { accounts: [{ name: 'aws-prod', title: 'AWS production', provider: 'aws', target: '123456789012', enabled: true, role: 'arn:aws:iam::123456789012:role/dop-read', readOnly: 'yes', checkedAt: now - 3600e3,
  inventory: { provider: 'aws', at: now - 1800e3, totals: { ec2: 17, eks: 2, rds: 3 } } }] };
const WORKERS = { pools: [{ name: 'burst', link: { ok: true, ms: 12 }, capacity: { accept: true, reason: 'room for 3 more' }, used: 1, max: 4, nodes: [{ name: 'burst-a', ready: true, cpu: { used: 1.2, cores: 8 }, memory: { used: 6e9, bytes: 32e9 } }], pods: [] }], workers: [], wip: 3, keepDays: 7 };
const CMDS = [['uptime'], ['free', '-m'], ['df', '-hT'], ['df', '-i'], ['docker', 'system', 'df']];
const RESULT = {
  at: now - 1000, by: 'anna', server: 'ops-ssh', host: 'web-1', commands: CMDS.map((argv, i) => ({ argv, code: i === 4 ? 127 : 0, ms: 40 })), notes: ['docker: not installed'],
  uptime: { text: '10:00:01 up 12 days, 3:04, 2 users, load average: 0.52, 0.40, 0.31', up: '12 days, 3:04', users: 2, load: [0.52, 0.4, 0.31] },
  memory: { totalMb: 15890, usedMb: 4321, availableMb: 11234, swapTotalMb: 2047, swapUsedMb: 12 },
  disks: [{ fs: '/dev/sda1', type: 'ext4', size: '98G', used: '45G', avail: '49G', pct: 48, mount: '/' }, { fs: '/dev/mapper/vg-data', type: 'xfs', size: '500G', used: '455G', avail: '45G', pct: 92, mount: '/srv/data' }],
  inodes: [{ fs: '/dev/sda1', inodes: 6553600, used: 312000, pct: 5, mount: '/' }, { fs: '/dev/mapper/vg-data', inodes: 2621440, used: 2500000, pct: 96, mount: '/srv/data' }], docker: null,
};
const plan = (host: string, run: boolean) => CMDS.map((argv) => ({ id: argv[0], argv, run, why: run ? 'permission rule runs it at once' : 'no rule runs it at once' }));

/** The stubs, and what the page posted (Run check, the environment). */
async function stub(page: Page) {
  const posted: { path: string; body: unknown }[] = [];
  const checked = new Set<string>();
  await page.route('**/api/prod**', (r) => {
    if (r.request().method() === 'POST') { posted.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() }); return r.fulfill({ json: { ok: true } }); }
    return r.fulfill({ json: { ...PROD, ...(new URL(r.request().url()).searchParams.get('subjects') === '1' ? { subjects: SUBJECTS } : {}) } });
  });
  await page.route('**/api/fleet/servers', (r) => r.fulfill({ json: { servers: SERVERS, addresses: [] } }));
  await page.route('**/api/fleet/servers/*', (r) => {
    const n = decodeURIComponent(new URL(r.request().url()).pathname.split('/').pop()!).toLowerCase();
    const s = SERVERS.find((x) => x.name === n);
    return s ? r.fulfill({ json: { server: s, history: null, clusters: [] } }) : r.fulfill({ status: 404, json: { error: `no server ${n}` } });
  });
  await page.route('**/api/fleet/servers/*/check', (r) => {
    const n = decodeURIComponent(new URL(r.request().url()).pathname.split('/').slice(-2)[0]!);
    if (r.request().method() === 'POST') { posted.push({ path: new URL(r.request().url()).pathname, body: null }); checked.add(n); return r.fulfill({ json: { check: { ...RESULT, at: Date.now() } } }); }
    if (n === 'web-1') return r.fulfill({ json: { can: true, server: 'ops-ssh', host: 'web-1', commands: plan(n, true), person: true, last: checked.has(n) ? { ...RESULT, at: Date.now() - 2000 } : null, wait: checked.has(n) ? 58_000 : 0 } });
    if (n === 'stage-db') return r.fulfill({ json: { can: false, reason: 'no-rules', why: "the rules don't let dop run read-only checks here: no rule runs uptime, free -m or df at once on this host (Settings → Access → Rules & approvals)", server: 'ops-ssh', host: 'stage-db', commands: plan(n, false), person: true, last: null, wait: 0 } });
    return r.fulfill({ json: { can: false, reason: 'no-ssh', why: 'no SSH access to this server: no ssh tool server lists it (Connections → SSH)', commands: [], person: true, last: null, wait: 0 } });
  });
  await page.route('**/api/fleet/clusters', (r) => r.fulfill({ json: { clusters: CLUSTERS } }));
  await page.route('**/api/cloud', (r) => r.fulfill({ json: CLOUD }));
  await page.route('**/api/workers', (r) => r.fulfill({ json: WORKERS }));
  // web-1 and stage-db are hosts of an ssh tool server (the rest of the configuration is the real one)
  await page.route('**/api/config/resources', async (r) => { const res = await r.fetch(); const list = await res.json() as unknown[]; return r.fulfill({ json: [...list, { kind: 'ToolServer', name: 'ops-ssh', type: 'ssh', workspace: 'acme' }] }); });
  await page.route('**/api/config/resources/ToolServer/ops-ssh**', (r) => r.fulfill({ json: { doc: { spec: { type: 'ssh', ssh: { hosts: [
    { name: 'web-1', address: '192.0.2.10', user: 'dop', hostKeys: ['ssh-ed25519 AAAA'] }, { name: 'stage-db', address: '192.0.2.20', user: 'dop', hostKeys: ['ssh-ed25519 AAAA'] }] } } } } }));
  return posted;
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
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}

describe.runIf(!!PW)('Infrastructure follow-ups: Run check, environment pickers, phone cards', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    w = await world();
    b = await chromium.launch();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  for (const dark of [false, true]) {
    it(`Run check on the Status tab: the button, the result read into disks, inodes, memory, load; then the minute (${dark ? 'dark' : 'light'})`, async () => {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const posted = await stub(page);
      await signIn(page, w, dark);
      await page.goto(`${w.url}/#knowledge/node/host/web-1?tab=status`);
      await page.waitForSelector('[data-server-page=web-1] [data-check-box=web-1]');
      expect(await page.getAttribute('[data-server-check=web-1]', 'data-check-state')).toBe('ready');
      expect(await page.textContent('[data-check-box=web-1] [data-check-why]')).toContain('uptime, free -m, df -hT, df -i, docker system df on web-1');
      expect(await page.locator('[data-check-none]').count()).toBe(1);
      await page.click('[data-server-check=web-1]');
      await page.waitForSelector('[data-check-box=web-1] [data-check-disks]');
      expect(posted.filter((x) => x.path.endsWith('/check'))).toEqual([{ path: '/api/fleet/servers/web-1/check', body: null }]);
      expect(await page.$$eval('[data-check-disk]', (xs) => xs.map((x) => [x.getAttribute('data-check-disk'), x.getAttribute('data-pct'), x.querySelector('[data-check-inodes]')!.getAttribute('data-check-inodes')]))).toEqual([['/', '48', '5'], ['/srv/data', '92', '96']]);
      expect(await page.textContent('[data-check-row=load]')).toBe('0.52 · 0.40 · 0.31 (1, 5, 15 min)');
      expect(await page.textContent('[data-check-row=memory]')).toBe('4.2 GiB of 15.5 GiB used · 11.0 GiB available · swap 12 MiB of 2.0 GiB');
      expect(await page.textContent('[data-check-row=uptime]')).toBe('up 12 days, 3:04 · 2 users');
      expect(await page.textContent('[data-check-row=at]')).toContain('by anna · 5 commands on web-1');
      expect(await page.textContent('[data-check-notes]')).toBe('docker: not installed');
      // the first lines say it too; the minute: the button off until it is over
      expect(await page.textContent('[data-status-check=disk]')).toContain('fullest /srv/data 92%');
      expect(await page.textContent('[data-status-check=load]')).toContain('load 0.52');
      expect(await page.getAttribute('[data-server-check=web-1]', 'data-check-state')).toBe('wait');
      expect(await page.getAttribute('[data-server-check=web-1]', 'title')).toMatch(/^one check a minute on web-1: again in \d+ s$/);
      await page.click('[data-check-commands] summary');
      await shot(page, `status-check-result-1440-${dark ? 'dark' : 'light'}`);
      expect(errors).toEqual([]);
      await page.close();
    }, 120_000);
  }

  it('off with the reason: no rule (a link to Rules), no SSH (a link to Tools), a cluster without a read on demand; on the rows too', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await stub(page);
    await signIn(page, w);
    await page.goto(`${w.url}/#knowledge/node/host/stage-db?tab=status`);
    await page.waitForSelector('[data-server-page=stage-db] [data-check-box=stage-db]');
    expect(await page.locator('[data-server-check=stage-db]:disabled').count()).toBe(1);
    expect(await page.textContent('[data-check-why=no-rules]')).toBe("the rules don't let dop run read-only checks here: no rule runs uptime, free -m or df at once on this host. Settings → Access → Rules & approvals");
    expect(await page.getAttribute('[data-check-rules]', 'href')).toBe('#settings/access/rules/permissions');
    await shot(page, 'status-check-no-rules-1440');
    await page.goto(`${w.url}/#knowledge/node/host/cache-3?tab=status`);
    await page.waitForSelector('[data-server-page=cache-3] [data-check-box=cache-3]');
    expect(await page.getAttribute('[data-server-check=cache-3]', 'data-check-state')).toBe('no-ssh');
    expect(await page.textContent('[data-check-why=no-ssh]')).toBe('no SSH access to this server: no ssh tool server lists it. Connections → Servers over SSH');
    await shot(page, 'status-check-no-ssh-1440');
    await page.goto(`${w.url}/#knowledge/node/cluster/eu-1?tab=status`);
    await page.waitForSelector('[data-cluster-page=eu-1] [data-cluster-read=eu-1]');
    expect(await page.locator('[data-cluster-read=eu-1]:disabled').count()).toBe(1);
    expect(await page.textContent('[data-cluster-page=eu-1] [data-check-why=cluster]')).toMatch(/^No read on demand: the DOP Cluster Agent sends what it reads every minute by itself/);
    await shot(page, 'status-cluster-read-1440');
    // the rows: web-1 can, stage-db and cache-3 cannot (their reason as the title), the cluster's Read now off
    await page.goto(`${w.url}/#settings/infrastructure/servers`);
    await page.waitForSelector('[data-place="server:web-1"] [data-server-check]');
    const st = (n: string) => page.getAttribute(`[data-place="server:${n}"] [data-server-check]`, 'data-check-state');
    expect([await st('web-1'), await st('stage-db'), await st('cache-3')]).toEqual(['ready', 'no-rules', 'no-ssh']);
    expect(await page.getAttribute('[data-place="server:cache-3"] [data-server-check]', 'title')).toBe('no SSH access to this server');
    expect(await page.locator('[data-place="cluster:eu-1"] [data-cluster-read]:disabled').count()).toBe(1);
    await shot(page, 'servers-rows-actions-1440');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  for (const dark of [false, true]) {
    it(`the environment of a cloud account and a worker pool: a select in its row, saved as on the Status tab (${dark ? 'dark' : 'light'})`, async () => {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const posted = await stub(page);
      await signIn(page, w, dark);
      await page.goto(`${w.url}/#settings/infrastructure/clouds`);
      await page.waitForSelector('tr[data-cloud="aws-prod"] [data-env-pick="cloud:aws-prod"]');
      expect(await page.$$eval('[data-infra-table=clouds] thead th', (xs) => xs.map((x) => x.textContent))).toEqual(['Account', 'Cloud', 'Access', 'Environment', 'What it read', 'Signs as', '']);
      const sel = '[data-env-pick="cloud:aws-prod"]';
      expect(await page.getAttribute(sel, 'class')).toBe('dd envsel production');
      expect(await page.$eval(sel, (x) => x.querySelector('.dd-v')!.textContent)).toBe('as read: production');
      await shot(page, `clouds-env-1440-${dark ? 'dark' : 'light'}`);
      await ddPick(page, sel, 'staging');
      await page.waitForFunction(() => document.querySelector('[data-toast], .toast')?.textContent?.includes('aws-prod: staging') ?? false, null, { timeout: 5000 }).catch(() => undefined);
      expect(posted.filter((x) => x.path === '/api/prod/env')).toEqual([{ path: '/api/prod/env', body: { subject: 'cloud:aws-prod', env: 'staging' } }]);
      await page.goto(`${w.url}/#settings/infrastructure/workers`);
      await page.waitForSelector('[data-pool=burst] [data-env-pick="pool:burst"]');
      expect(await page.getAttribute('[data-env-pick="pool:burst"]', 'class')).toBe('dd envsel staging');
      expect(await page.$eval('[data-env-pick="pool:burst"]', (x) => (x as HTMLElement & { value: string }).value)).toBe('staging');
      await shot(page, `workers-env-1440-${dark ? 'dark' : 'light'}`);
      await ddPick(page, '[data-env-pick="pool:burst"]', '');
      await page.waitForTimeout(300);
      expect(posted.filter((x) => x.path === '/api/prod/env').at(-1)).toEqual({ path: '/api/prod/env', body: { subject: 'pool:burst', env: null } });
      expect(errors).toEqual([]);
      await page.close();
    }, 120_000);
  }

  for (const dark of [false, true]) {
    it(`390: Servers & clusters and Cloud accounts as cards, no sideways scroll; the Status tab with a check (${dark ? 'dark' : 'light'})`, async () => {
      const page = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await stub(page);
      await signIn(page, w, dark);
      await page.goto(`${w.url}/#settings/infrastructure/servers`);
      await page.waitForSelector('[data-place="server:web-1"] [data-server-check]');
      await page.waitForTimeout(200);
      expect(await sideways(page)).toBeLessThanOrEqual(1);
      const card = await page.$eval('[data-place="server:web-1"]', (x) => ({ display: getComputedStyle(x).display, head: getComputedStyle(document.querySelector('[data-infra-table=places] thead')!).display,
        wide: x.getBoundingClientRect().right <= document.documentElement.clientWidth, env: !!x.querySelector('[data-env-chip]') && getComputedStyle(x.querySelector('td.ienv')!).display !== 'none',
        seen: getComputedStyle(x.querySelector('[data-seen]')!).display !== 'none', box: (x.closest('.od-tw') as HTMLElement).scrollWidth - (x.closest('.od-tw') as HTMLElement).clientWidth }));
      expect(card).toEqual({ display: 'flex', head: 'none', wide: true, env: true, seen: true, box: 0 });
      await shot(page, `phone-servers-cards-390-${dark ? 'dark' : 'light'}`);
      await page.goto(`${w.url}/#settings/infrastructure/clouds`);
      await page.waitForSelector('tr[data-cloud="aws-prod"] [data-env-pick]');
      await page.waitForTimeout(200);
      expect(await sideways(page)).toBeLessThanOrEqual(1);
      expect(await page.$eval('tr[data-cloud="aws-prod"]', (x) => [getComputedStyle(x).display, (x.closest('.od-tw') as HTMLElement).scrollWidth - (x.closest('.od-tw') as HTMLElement).clientWidth])).toEqual(['flex', 0]);
      await shot(page, `phone-clouds-cards-390-${dark ? 'dark' : 'light'}`);
      await page.goto(`${w.url}/#settings/infrastructure/workers`);
      await page.waitForSelector('[data-env-pick="pool:burst"]');
      await page.waitForTimeout(200);
      expect(await sideways(page)).toBeLessThanOrEqual(1);
      await shot(page, `phone-workers-390-${dark ? 'dark' : 'light'}`);
      await page.goto(`${w.url}/#knowledge/node/host/web-1?tab=status`);
      await page.waitForSelector('[data-server-check=web-1][data-check-state=ready]');
      await page.click('[data-server-check=web-1]');
      await page.waitForSelector('[data-check-disks]');
      await page.waitForTimeout(200);
      expect(await sideways(page)).toBeLessThanOrEqual(1);
      expect(await page.$eval('[data-check-disks]', (x) => (x.closest('.od-tw') as HTMLElement).scrollWidth - (x.closest('.od-tw') as HTMLElement).clientWidth)).toBeLessThanOrEqual(1);
      await shot(page, `phone-status-check-390-${dark ? 'dark' : 'light'}`);
      await page.close();
    }, 120_000);
  }
});
