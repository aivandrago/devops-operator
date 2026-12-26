/**
 * FinOps Operator and Ward Operator as sources in a real browser: the Inbox's Security section (rank, new/changed,
 * Seen, a fix task for critical and high only), the cluster's Status tab with the score, its trend and the cost, both dashboards
 * (one panel per cluster), the Spend page's infrastructure cost kept apart from model spend (the Canvas's Cost layer is
 * in ui.canvas.browser.test.ts), and "poller · N checks today · $0" on Sources. The answers of
 * core are stubbed with page.route in the shape core sends; the rest is a real serve. Sample data only.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fw-'));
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
const SECURITY = [
  { id: 11, title: 'Critical: Privileged container · DaemonSet tuning/agent', level: 'critical', rank: 1, priority: 72, check: 'WL-001', subject: 'DaemonSet tuning/agent', cluster: null, source: 'sec', proposal: 'Drop privileged; grant only the capabilities it needs.', isNew: true, changedAt: now - 60_000, task: null, canTask: true },
  { id: 12, title: 'Medium: Namespace without Pod Security · Namespace monitoring in cluster pool', level: 'medium', rank: 9, priority: 20, check: 'WL-008', subject: 'Namespace monitoring', cluster: 'pool', source: 'sec', proposal: 'Label it restricted.', isNew: false, changedAt: now - 3_600_000, task: null, canTask: false },
];
const trend = [{ at: now - 3 * 3_600_000, score: 61 }, { at: now - 2 * 3_600_000, score: 64 }, { at: now - 3_600_000, score: 68 }];
const cost = (priced: boolean) => ({ report: 'monthly', currency: 'EUR', fxRate: '0.934230', fxSource: 'ecb/2026-12-18', usageSource: 'metrics.k8s.io', lastSample: now - 60_000, samples: 9,
  monthly: { total: priced ? 412.3 : 0, compute: priced ? 400 : 0, storage: 12.3, loadBalancer: 0, idle: priced ? 130 : 0 }, period: { total: priced ? 12.5 : 0, idle: 0 },
  coverage: { nodes: 1, priced: priced ? 1 : 0, unpriced: priced ? 0 : 1 }, priced,
  namespaces: [{ name: 'shop', monthly: priced ? 250 : 0, period: 0 }, { name: '(idle)', monthly: priced ? 130 : 0, period: 0 }], groups: [{ dimension: 'team', name: 'payments', monthly: priced ? 250 : 0, period: 0 }],
  nodes: [{ name: 'node-a', provider: 'k3s', instanceType: 'k3s', source: priced ? 'pricebook/rent/a' : 'unpriced', monthly: priced ? 412.3 : 0, allocatedPercent: 60, bareMetal: false }],
  savings: priced ? [{ kind: 'right-size', target: 'Deployment shop/api', monthly: 40, risk: 'low', reason: 'requests 4x usage' }] : [], movers: [], ready: { ok: true, message: 'nodes 1' } });
const finding = (name: string, level: string, rank: number) => ({ name, rank, priority: 80 - rank, level, checkID: 'WL-001', title: 'Privileged container', category: 'workload', subject: `DaemonSet tuning/${name}`, message: 'runs privileged', remediation: 'Drop privileged.', exposure: 'node', system: false, suppressed: false, evidence: [], controls: [], firstSeen: now });
const security = (score: number, findings: ReturnType<typeof finding>[]) => ({ score, counts: { critical: 1, high: 1, medium: 0, low: 3, info: 0, suppressed: 0, total: 5 }, checks: 23, generatedAt: now - 120_000, error: null, byCategory: {}, findings });

describe.runIf(!!PW)('FinOps and Ward sources in the browser', () => {
  it('Inbox security, the score and cost of a cluster, both dashboards, Spend, Sources at $0', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const posted: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      let priced = false;
      await page.route('**/api/inbox', safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        const real = await (await r.fetch()).json() as Record<string, unknown>;
        await r.fulfill({ json: { ...real, security: SECURITY, securityMore: 0 } });
      }));
      await page.route('**/api/findings/act', async (r) => { posted.push(`${r.request().method()} ${new URL(r.request().url()).pathname} ${r.request().postData() ?? ''}`); await r.fulfill({ json: { results: [{ id: 11, ok: true, task: 'acme/infra#7' }] } }); });
      await page.route(/\/api\/findings\/\d+\/(task|seen)$/, async (r) => { posted.push(`${r.request().method()} ${new URL(r.request().url()).pathname} ${r.request().postData() ?? ''}`); await r.fulfill({ json: r.request().url().endsWith('/task') ? { task: 'SEC-1', state: 'New' } : { seen: 1 } }); });
      await page.route('**/api/costs', (r) => r.fulfill({ json: { kind: 'infra', present: priced, currencies: ['EUR'],
        clusters: [{ source: 'cost', cluster: 'dop', own: true, at: now, currency: 'EUR', priced, monthly: priced ? 412.3 : 0, idle: priced ? 130 : 0, period: 0, coverage: { nodes: 1, priced: priced ? 1 : 0, unpriced: priced ? 0 : 1 }, namespaces: [], fxSource: 'ecb/2026-12-18', usageSource: 'metrics.k8s.io', lastSample: now }],
        services: [{ service: 'shop', cluster: 'dop', currency: 'EUR', monthly: priced ? 250 : 0, namespaces: ['shop'] }] } }));
      await page.route('**/api/fleet/clusters', (r) => r.fulfill({ json: { clusters: [
        { name: 'own', title: 'This cluster (where devops-operator runs)', read: true, state: 'ok', operators: [{ source: 'sec', type: 'ward', read: true }, { source: 'cost', type: 'finops', read: true }], nodes: [], scopes: [], hosts: [],
          security: { source: 'sec', score: 68, counts: { critical: 1, high: 1, medium: 0, low: 3, info: 0 }, at: now, trend }, cost: { source: 'cost', currency: 'EUR', priced: false, monthly: 0, idle: 0, unpriced: 1 } }] } }));
      await page.route('**/api/operators/sec/dashboard', (r) => r.fulfill({ json: { source: 'sec', type: 'ward', enabled: true, read: { ok: true, at: now, objects: 6, findings: 2 }, listedAt: now,
        dashboard: { kind: 'ward', missing: [{ cluster: 'gone', error: 'no cluster gone is joined through the DOP Cluster Agent' }], clusters: [
          { cluster: 'dop', own: true, at: now, security: security(68, [finding('a', 'critical', 1), finding('b', 'high', 2), finding('c', 'low', 3)]), trend },
          { cluster: 'pool', own: false, at: now, security: security(86, [finding('d', 'high', 1)]), trend: [{ at: now, score: 86 }] }] } } }));
      await page.route('**/api/operators/cost/dashboard', (r) => r.fulfill({ json: { source: 'cost', type: 'finops', enabled: true, read: { ok: true, at: now, objects: 2, findings: 1 }, listedAt: now,
        dashboard: { kind: 'finops', missing: [], clusters: [{ cluster: 'dop', own: true, at: now, cost: cost(true) }, { cluster: 'pool', own: false, at: now, cost: cost(false) }] } } }));

      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#inbox/needs`);
      // the Inbox: the Security section (on Overview; Needs you has one row for the new critical and high ones), critical first with its rank; a fix task only for critical and high
      await page.waitForSelector('[data-sec=security][data-n="2"]');
      expect(await page.$$eval('[data-secitem]', (xs) => xs.map((x) => `${x.getAttribute('data-level')}:${x.querySelector('[data-rank]')?.textContent ?? ''}`))).toEqual(['critical:rank 1', 'medium:rank 9']);
      expect(await page.textContent('[data-secitem="11"]')).toContain('new · this cluster · WL-001');
      expect(await page.textContent('[data-secitem="12"]')).toContain('changed · cluster pool');
      // each with Mute, Ticket and Fix (SPEC §5.11.5); Fix starts a dop task at once
      expect(await page.$$eval('[data-secitem="12"] [data-fact] .btn', (xs) => xs.map((x) => x.textContent))).toEqual(['Mute', 'Ticket', 'Fix']);
      await page.click('[data-fa-fix="11"]');
      await page.waitForFunction(() => document.querySelector('.toast, [role=status]')?.textContent?.includes('pull request'), undefined, { timeout: 5000 }).catch(() => undefined);
      await page.click('[data-sec-seen="12"]');
      await expect.poll(() => posted.length).toBe(2);
      expect(posted[0]).toMatch(/^POST \/api\/findings\/act \{"action":"fix","ids":\[11\]\}/);
      expect(posted[1]).toMatch(/^POST \/api\/findings\/12\/seen/);

      // the cluster's Status tab in Knowledge (Fleet's card until 2026-12-26): the score with its trend, and the cost (unknown: no price yet)
      await page.goto(`${w.url}/#fleet/cluster/own`);   // the old address lands on the Status tab of its Knowledge node
      await page.waitForSelector('[data-knode-panel=status] [data-cluster-page=own] [data-cluster-score="68"] svg[data-score-trend="3"]');
      expect(new URL(page.url()).hash).toBe('#knowledge/node/cluster/own?tab=status');
      expect(await page.textContent('[data-cluster-cost="unpriced"]')).toContain('infra cost unknown: 1 node without a price');

      // the Ward dashboard: one panel per cluster, findings by rank, the trend, the cluster it could not read
      await page.goto(`${w.url}/#op/ward/sec`);
      await page.waitForSelector('[data-ward-cluster=pool]');
      expect(await page.textContent('[data-missing]')).toContain('cluster gone');
      // grouped (ui.ward-grouped.browser.test.ts has the rest): namespace tuning holds a critical one, so it is open
      expect(await page.$$eval('[data-ward-cluster=dop] [data-ward-finding]', (xs) => xs.map((x) => x.getAttribute('data-ward-finding')))).toEqual(['a', 'b', 'c']);
      expect(await page.textContent('[data-ward-tile=dop]')).toContain('68/100');
      expect(await page.textContent('[data-ward-tile=dop]')).toContain('up from 61');
      await page.fill('[data-ward-q]', 'tuning/b');
      await expect.poll(() => page.$$eval('[data-ward-cluster=dop] [data-ward-finding]', (xs) => xs.length)).toBe(1);

      // the FinOps dashboard: real amounts where a node is priced, a banner where none is
      await page.goto(`${w.url}/#op/finops/cost`);
      await page.waitForSelector('[data-finops-cluster=pool] [data-unpriced]');
      // grouped (ui.finops-grouped.browser.test.ts has the rest): a tile a cluster, the namespaces below it
      expect(await page.textContent('[data-fo-tile=dop] [data-fo-total]')).toContain('412.30');
      expect(await page.textContent('[data-fo-tile=dop] [data-fo-idle]')).toContain('idle 32%');
      expect(await page.$('[data-finops-cluster=dop] [data-fo-ns=shop]')).not.toBeNull();
      expect(await page.$('[data-finops-cluster=dop] [data-unpriced]')).toBeNull();
      expect(await page.textContent('[data-fo-tile=dop] [data-finops-facts]')).toContain('1 USD = 0.934230 EUR (ecb/2026-12-18)');

      // Spend (Settings → Tokens): infrastructure cost apart from model spend
      await page.goto(`${w.url}/#settings/tokens`);
      await page.waitForSelector('[data-blk=infra-cost] [data-infra=unpriced]');
      expect(await page.textContent('[data-infra-cluster=dop]')).toContain('0 of 1');
      await page.waitForSelector('[data-infra-unpriced]');
      priced = true;
      await page.reload();
      await page.waitForSelector('[data-blk=infra-cost] [data-infra=priced]');
      expect(await page.textContent('[data-infra-cluster=dop]')).toContain('412.30 EUR');
      expect(await page.textContent('[data-infra-service=shop]')).toContain('250.00 EUR');

      // Sources: every operator source is read by a poller at no model cost
      await page.goto(`${w.url}/#settings/infrastructure/operators/skt-staging`);
      await page.waitForSelector('[data-op-drawer] [data-feed="Source/skt-staging"] [data-poller-cost]');
      expect(await page.textContent('[data-feed="Source/skt-staging"] [data-poller-cost]')).toMatch(/poller · \d+ checks? today · \$0/);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
