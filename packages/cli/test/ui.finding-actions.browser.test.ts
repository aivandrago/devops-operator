/**
 * Finding actions in a real browser (SPEC §5.11.5): Mute, Ticket and Fix on the Inbox's Security cards, on Knowledge →
 * Patterns and on the operator pages (FinOps' recommendations with KPI tiles on top, Ward's "What to do"); the Muted
 * fold; several at once; contrast in both themes; a 390 px phone where wide tables scroll inside their card and blocks
 * never touch. The answers of core are stubbed with page.route in the shape core sends; the rest is a real serve.
 * Sample data only. With DOP_SHOTS=<dir> it also writes the previews (1440 and 390, dusk and light).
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
import { ddPick, ddValue } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-fa-'));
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
const base = { workspace: 'acme', first: now - 5 * 86_400_000, last: now - 600_000, seen: 4, hours: null };
const W1 = { ...base, id: 11, key: 'source:sec:sec:wl-001-agent', kind: 'source', status: 'open', severity: 'high', ward: true, figure: 72,
  title: 'Critical: Privileged container · DaemonSet tuning/agent', proposal: 'Drop privileged; grant only the capabilities it needs.',
  data: { source: 'sec', ward: 'wl-001-agent', level: 'critical', severity: 'high', checkID: 'WL-001', subject: 'DaemonSet tuning/agent' } };
const W2 = { ...base, id: 12, key: 'source:sec:pool/sec:wl-008-monitoring', kind: 'source', status: 'open', severity: 'medium', ward: true, figure: 20,
  title: 'Medium: Namespace without Pod Security · Namespace monitoring in cluster pool', proposal: 'Label it restricted.',
  data: { source: 'sec', ward: 'wl-008-monitoring', level: 'medium', severity: 'medium', checkID: 'WL-008', subject: 'Namespace monitoring', cluster: 'pool' },
  link: { by: 'anna', at: now - 3_600_000, ticket: 'acme/infra#41', ticketUrl: 'https://git.example/acme/infra/issues/41', repo: 'acme/infra', state: 'pr', task: 'acme/infra#41', taskState: 'AwaitingApproval', pr: 'https://git.example/acme/infra/pulls/42' } };
const IDLE = { ...base, id: 21, key: 'source:cost:monthly:idle', kind: 'source', status: 'open', severity: 'high', figure: 89,
  title: '8.55 EUR of 9.64 EUR a month is idle capacity (89%)', proposal: 'More than half of what these nodes cost is not requested by any workload: run more work here (it is the cheapest place for it), or fewer or smaller nodes.',
  data: { source: 'cost', severity: 'high', derived: 'dop', idle: 8.55, total: 9.64, share: 89, topNamespace: 'hypersurgery' } };
const RS = { ...base, id: 22, key: 'source:cost:monthly:saving:right-size:Deployment shop/api', kind: 'source', status: 'open', severity: 'low', figure: 40,
  title: 'Right-size Deployment shop/api: 40.00 EUR a month', proposal: 'FinOps found its requests above its usage plus 30% headroom (requests 4x usage). Lower its CPU and memory requests toward that, in the manifest where it is kept; keep the limits above the new requests.',
  data: { source: 'cost', severity: 'low', by: 'finops', saving: 'right-size', target: 'Deployment shop/api', risk: 'low' } };
const PLACE = { ...base, id: 23, key: 'source:cost:placement', kind: 'source', status: 'open', severity: 'low', figure: 9.64,
  title: 'Cheapest place for new work: cluster dop (9.64 EUR a node a month, 8.55 EUR idle)', proposal: 'Of 2 priced clusters, dop costs least a node and has 89% of its cost idle: place the next pool or workload there before adding nodes. pool: 10.07 EUR a node, 31% idle.',
  data: { source: 'cost', severity: 'low', derived: 'dop', cluster: '(all)' } };
const THEME = { ...base, id: 31, key: 'theme:certs', kind: 'theme', status: 'open', severity: 'medium', figure: 6, hours: 4, title: 'Certificates keep expiring (6 tickets in 30 days)', proposal: 'Automate the renewal with a scheduled playbook.', data: { tag: 'certs' } };
const MUTED = [{ ...base, id: 13, key: 'source:sec:sec:wl-003-skt', kind: 'source', status: 'open', severity: 'high', ward: true, figure: 60, title: 'High: Host network · DaemonSet skt-system/skt-agent', proposal: 'Use the pod network.',
  data: { source: 'sec', ward: 'wl-003-skt', level: 'high', severity: 'high' }, muted: { workspace: 'acme', key: 'source:sec:sec:wl-003-skt', reason: 'the tuning agent needs the host network', by: 'anna', at: now - 7_200_000, until: null, mode: 'forever', forText: 'for good' } }];
const SECURITY = [
  { id: 11, key: W1.key, title: W1.title, level: 'critical', severity: 'high', rank: 1, priority: 72, check: 'WL-001', subject: 'DaemonSet tuning/agent', cluster: null, source: 'sec', proposal: W1.proposal, isNew: true, changedAt: now - 60_000, task: null, canTask: true, ward: true },
  { id: 12, key: W2.key, title: W2.title, level: 'medium', severity: 'medium', rank: 9, priority: 20, check: 'WL-008', subject: 'Namespace monitoring', cluster: 'pool', source: 'sec', proposal: W2.proposal, isNew: false, changedAt: now - 3_600_000, task: null, canTask: false, ward: true, link: W2.link },
];
const cost = (o: { total: number; idle: number }) => ({ report: 'monthly', currency: 'EUR', fxRate: '0.934230', fxSource: 'ecb/2026-12-18', usageSource: 'metrics.k8s.io', lastSample: now - 60_000, samples: 9,
  monthly: { total: o.total, compute: o.total, storage: 0, loadBalancer: 0, idle: o.idle }, period: { total: 0.31, idle: 0.27 },
  coverage: { nodes: 1, priced: 1, unpriced: 0 }, priced: true,
  namespaces: [{ name: 'hypersurgery', monthly: 0.62, period: 0.02 }, { name: 'kube-system', monthly: 0.21, period: 0.01 }, { name: 'monitoring', monthly: 0.18, period: 0.01 }, { name: 'finops-system', monthly: 0.08, period: 0 }, { name: '(idle)', monthly: o.idle, period: 0.27 }],
  groups: [{ dimension: 'team', name: 'platform', monthly: 1.09, period: 0.03 }],
  nodes: [{ name: 'dop-node-1', provider: 'k3s', instanceType: 'vm-4c-7g', source: 'pricebook/rent/dop', monthly: o.total, allocatedPercent: 11, bareMetal: false }],
  savings: [{ kind: 'right-size', target: 'Deployment shop/api', monthly: 40, risk: 'low', reason: 'requests 4x usage' }], movers: [], ready: { ok: true, message: 'nodes 1' } });
const wf = (name: string, level: string, rank: number) => ({ name, rank, priority: 80 - rank, level, checkID: 'WL-001', title: 'Privileged container', category: 'workload', subject: `DaemonSet tuning/${name}`, message: 'runs privileged', remediation: 'Drop privileged.', exposure: 'node', system: false, suppressed: false, evidence: [], controls: [], firstSeen: now });

/** Text colour against the first opaque background behind it: the WCAG ratio. */
const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim()).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100; });
})()`;

describe.runIf(!!PW)('finding actions in the browser', () => {
  it('Inbox security, Patterns, FinOps and Ward pages: Mute, Ticket, Fix, the Muted fold, bulk; contrast; 390 layout', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const posted: { action: string; ids: number[]; [k: string]: unknown }[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/inbox', safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        const real = await (await r.fetch()).json() as Record<string, unknown>;
        await r.fulfill({ json: { ...real, security: SECURITY, securityMore: 0, securityMuted: MUTED } });
      }));
      await page.route(/\/api\/findings(\?.*)?$/, safeRoute(async (r) => {
        const st = new URL(r.request().url()).searchParams.get('status') ?? 'open';
        if (st !== 'open') return r.continue();
        const real = await (await r.fetch()).json() as Record<string, unknown>;
        await r.fulfill({ json: { ...real, findings: [W1, W2, IDLE, RS, THEME], muted: MUTED, person: true } });
      }));
      await page.route(/\/api\/findings\/\d+\/ticket-options$/, (r) => r.fulfill({ json: { finding: 11, service: 'skt', why: 'the finding names skt', dryRun: false, mayFile: true, link: null, ward: true,
        repos: [{ repo: 'acme/skt-operator', labels: ['dop'], suggested: true, fileIn: 'Gitea acme/skt-operator' }, { repo: 'acme/infra', labels: ['dop'], suggested: false, fileIn: 'Gitea acme/infra' }],
        draft: { summary: '[devops-operator] Critical: Privileged container · DaemonSet tuning/agent', description: 'Reported by the operator connected as sec.\n\nSubject: DaemonSet tuning/agent\nCheck: WL-001' } } }));
      await page.route('**/api/findings/act', async (r) => {
        const body = JSON.parse(r.request().postData() ?? '{}');
        posted.push(body);
        await r.fulfill({ json: { results: body.ids.map((id: number) => ({ id, ok: true, ...(body.action === 'fix' ? { task: 'acme/skt-operator#7' } : body.action === 'ticket' ? { ticket: 'acme/skt-operator#7', link: { ticket: 'acme/skt-operator#7' } } : body.action === 'mute' ? { muted: { by: 'anna' }, ...(body.cluster ? { clusterTask: 'MUTE-1' } : {}) } : { unmuted: true }) })) } });
      });
      const cards = [W1, W2, RS, IDLE, PLACE].filter((f) => f.data.source === 'cost' || f.data.source === 'sec');
      await page.route('**/api/operators/cost/dashboard', (r) => r.fulfill({ json: { source: 'cost', type: 'finops', enabled: true, read: { ok: true, at: now, objects: 2, findings: 3 }, listedAt: now,
        cards: cards.filter((f) => f.data.source === 'cost'), cardsMuted: [],
        dashboard: { kind: 'finops', missing: [], clusters: [{ cluster: 'dop', own: true, at: now, cost: cost({ total: 9.64, idle: 8.55 }) }, { cluster: 'pool', own: false, at: now, cost: { ...cost({ total: 10.07, idle: 3.12 }), savings: [] } }] } } }));
      await page.route('**/api/operators/sec/dashboard', (r) => r.fulfill({ json: { source: 'sec', type: 'ward', enabled: true, read: { ok: true, at: now, objects: 6, findings: 2 }, listedAt: now,
        cards: cards.filter((f) => f.data.source === 'sec'), cardsMuted: MUTED,
        dashboard: { kind: 'ward', missing: [], clusters: [
          { cluster: 'dop', own: true, at: now, security: { score: 72, counts: { critical: 1, high: 1, medium: 0, low: 3, info: 0, suppressed: 0, total: 5 }, checks: 23, generatedAt: now - 120_000, error: null, byCategory: {}, findings: [wf('wl-001-agent', 'critical', 1), wf('skt-agent', 'high', 2), wf('c', 'low', 3)] }, trend: [{ at: now - 3_600_000, score: 68 }, { at: now, score: 72 }] },
          { cluster: 'pool', own: false, at: now, security: { score: 88, counts: { critical: 0, high: 0, medium: 1, low: 2, info: 0, suppressed: 0, total: 3 }, checks: 23, generatedAt: now - 120_000, error: null, byCategory: {}, findings: [wf('wl-008-monitoring', 'medium', 1)] }, trend: [{ at: now, score: 88 }] }] } } }));

      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      // ---- the Inbox: each security card has Mute, Ticket, Fix; a filed one shows its ticket, its state, its task
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-secitem="11"] [data-fact="11"]');
      await expect.poll(() => page.$$eval('[data-secitem="11"] [data-fact] .btn', (xs) => xs.map((x) => x.textContent)), { timeout: 10_000 }).toEqual(['Mute', 'Ticket', 'Fix']);
      await expect.poll(() => page.$$eval('[data-secitem="12"] [data-fact] .btn', (xs) => xs.map((x) => x.textContent)), { timeout: 10_000 }).toEqual(['Mute', 'Fix']);
      expect(await page.textContent('[data-secitem="12"] [data-flink]')).toMatch(/Ticket acme\/infra#41\s*pull request open.*task acme\/infra#41 · AwaitingApproval/);
      expect(await page.isDisabled('[data-secitem="12"] [data-fa-fix]')).toBe(true);
      expect(await page.textContent('[data-muted-fold=security] > summary')).toBe('Muted (1)');
      // Mute: the reason is required; Ward offers the mute in the cluster too
      await page.click('[data-fa-mute="11"]');
      await page.waitForSelector('[data-secitem="11"] [data-mute-form]');
      expect(await page.isVisible('[data-secitem="11"] [data-mute-cluster]')).toBe(true);
      if (SHOTS) await shots(page, 'inbox-security-mute');
      await page.fill('[data-secitem="11"] [data-mute-reason]', 'the tuning agent needs it');
      await page.click('[data-secitem="11"] [data-mute-for="changed"]');
      await page.check('[data-secitem="11"] [data-mute-cluster]');
      await page.click('[data-secitem="11"] [data-mute-go]');
      await expect.poll(() => posted.length).toBe(1);
      expect(posted[0]).toEqual({ action: 'mute', ids: [11], reason: 'the tuning agent needs it', for: 'changed', cluster: true });
      // Ticket: the repository of its service first, the draft folded, File
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-fa-ticket="11"]');
      await page.click('[data-fa-ticket="11"]');
      await page.waitForSelector('[data-secitem="11"] [data-ticket-form]');
      expect(await ddValue(page, '[data-ticket-repo]')).toBe('acme/skt-operator');
      expect(await page.textContent('[data-ticket-why]')).toContain('About skt (the finding names skt).');
      if (SHOTS) await shots(page, 'inbox-security-ticket');
      await ddPick(page, '[data-ticket-repo]', 'acme/infra');
      await page.click('[data-ticket-go]');
      await expect.poll(() => posted.length).toBe(2);
      expect(posted[1]).toEqual({ action: 'ticket', ids: [11], repo: 'acme/infra' });
      // Fix
      await page.waitForSelector('[data-fa-fix="11"]');
      await page.click('[data-fa-fix="11"]');
      await expect.poll(() => posted.length).toBe(3);
      expect(posted[2]).toEqual({ action: 'fix', ids: [11] });
      // several at once
      await page.check('[data-secitem="11"] [data-fsel]');
      await page.check('[data-secitem="12"] [data-fsel]');
      // a live redraw may land between the two ticks: both stay ticked and the bar counts them
      await page.waitForFunction(() => /2 selected/.test(document.querySelector('[data-fbulk]')?.textContent || ''), undefined, { timeout: 10_000 });
      await page.click('[data-bulk-ticket]');
      await expect.poll(() => posted.length).toBe(4);
      expect(posted[3]).toEqual({ action: 'ticket', ids: [11, 12] });

      // ---- Inbox → Findings: the same actions on every proposal; the Muted fold with who, why, until; Unmute
      await page.goto(`${w.url}/#inbox/findings`);
      // Proposals start folded (owner 2026-12-28)
      await page.click('[data-blk=proposals][data-open="0"] [data-fold-toggle=proposals]');
      await page.waitForSelector('[data-findings] [data-finding="theme:certs"] [data-fact]').catch(async (e) => { throw new Error(`${e.message}\nURL ${page.url()}\nPAGE ${(await page.textContent('main'))?.slice(0, 300)}`); });
      // read again until it holds: a live redraw may replace the card between the wait and the read
      await expect.poll(() => page.$$eval('[data-findings] [data-finding="theme:certs"] [data-fact] .btn', (xs) => xs.map((x) => x.textContent)), { timeout: 10_000 }).toEqual(['Mute', 'Ticket', 'Fix']);
      await page.click('[data-muted-fold=patterns] > summary');
      expect(await page.textContent('[data-muted-fold=patterns] [data-muted]')).toContain('muted by anna');
      expect(await page.textContent('[data-muted-fold=patterns] [data-muted]')).toContain('for good · “the tuning agent needs the host network”');
      if (SHOTS) await shots(page, 'patterns-muted');
      await page.click('[data-muted-fold=patterns] [data-unmute]');
      await expect.poll(() => posted.length).toBe(5);
      expect(posted[4]).toEqual({ action: 'unmute', ids: [13] });

      // ---- FinOps: a tile a cluster, then the cost grouped; the idle share is a row of the cluster, the right-size one a
      // row of its workload, each with Mute · Ticket · Fix and who suggested it; the placement across clusters above
      await page.goto(`${w.url}/#op/finops/cost?g=all`);
      await page.waitForSelector('[data-finops-cluster=dop] [data-fo-row]');
      expect(await page.$$eval('[data-fo-tile]', (xs) => xs.map((x) => x.getAttribute('data-fo-tile')))).toEqual(['dop', 'pool']);
      expect(await page.getAttribute('[data-fo-row="dop/c"]', 'data-fid')).toBe('21');
      expect(await page.getAttribute('[data-fo-row="dop/w:shop/Deployment/api"]', 'data-fid')).toBe('22');
      await page.click('[data-fo-row="dop/c"] [data-wr-toggle]');
      expect(await page.textContent('[data-fo-row="dop/c"] [data-wr-details]')).toContain('8.55 EUR of 9.64 EUR a month is idle capacity (89%)');
      expect(await page.textContent('[data-fid="21"] [data-from]')).toContain('suggested by dop from FinOps data');
      await page.click('[data-fo-row="dop/w:shop/Deployment/api"] [data-wr-toggle]');
      expect(await page.textContent('[data-fid="22"] [data-from]')).toContain('FinOps Operator');
      expect(await page.$$eval('[data-fid="22"] [data-fact] .btn', (xs) => xs.map((x) => x.textContent))).toEqual(['Mute', 'Ticket', 'Fix']);
      expect(await page.textContent('[data-panel="Across clusters"]')).toContain('Cheapest place for new work: cluster dop');
      if (SHOTS) await shots(page, 'finops');

      // ---- Ward: "What to do" with the same actions, the muted one in its fold
      // grouped by cluster → namespace → workload; every group open (?g=all); the actions open with a row
      await page.goto(`${w.url}/#op/ward/sec?g=all`);
      await page.waitForSelector('[data-ward-groups] [data-ward-cluster=pool] [data-fid]');
      expect(await page.$$eval('[data-ward-cluster=dop] [data-fid]', (xs) => xs.map((x) => x.getAttribute('data-fid')))).toEqual(['11']);
      expect(await page.$$eval('[data-ward-cluster=pool] [data-fid]', (xs) => xs.map((x) => x.getAttribute('data-fid')))).toEqual(['12']);
      expect(await page.textContent('[data-ward-muted="dop/o"] > summary')).toBe('Muted (1)');
      await page.click('[data-ward-cluster=dop] [data-fid="11"] [data-wr-toggle]');
      expect(await page.$$eval('[data-ward-cluster=dop] [data-fid="11"] [data-fact] .btn', (xs) => xs.map((x) => x.textContent))).toEqual(['Mute', 'Ticket', 'Fix']);
      if (SHOTS) await shots(page, 'ward');

      // ---- contrast of the new parts, both themes
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        for (const [hash, sel] of [['#inbox/needs', '[data-fact] .btn, [data-flink], [data-flink] a, .mutedf > summary'], ['#op/finops/cost', '.frow .ti, .frow p, .frow .fsrc, [data-fact] .btn']] as const) {
          await page.goto(`${w.url}/${hash}`);
          await page.reload();
          if (hash.includes('finops')) { await page.waitForSelector('[data-fo-row="dop/c"] [data-wr-toggle]'); await page.click('[data-fo-row="dop/c"] [data-wr-toggle]'); }
          await page.waitForSelector('[data-fact]');
          await page.evaluate(() => { for (const d of document.querySelectorAll('details.mutedf')) (d as HTMLDetailsElement).open = true; });
          const ratios = await page.evaluate(contrastOf(sel)) as number[];
          expect(ratios.length).toBeGreaterThan(0);
          expect(Math.min(...ratios), `${theme} ${hash}`).toBeGreaterThanOrEqual(4.5);
        }
      }

      // ---- a phone: nothing wider than the screen; wide tables scroll inside their card
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#op/finops/cost?g=all`);
      await page.waitForSelector('[data-finops-cluster=dop] [data-fo-row]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-secitem="11"] [data-fact]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

      // ---- the Inbox keeps its chat on the right: the tiles, then the tabs with Needs you first (its rows), and the chat
      const box = (sel: string) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, vis: cs.visibility !== 'hidden' && cs.display !== 'none' && r.width > 0 }; });
      for (const pos of ['side', 'drawer']) { // the Appearance setting does not take the column away on the Inbox
        await page.evaluate((v) => localStorage.setItem('dop-chat', v), pos);
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.goto(`${w.url}/#inbox/needs`);
        await page.reload();
        await page.waitForSelector('[data-needs-top] [data-inbox-security]');
        const [needs, tiles, items, chat] = [await box('[data-needs-top]'), await box('.desk > .ijhead'), await box('.desk > .items'), await box('[data-chatpanel=side]')];
        expect(chat.vis, pos).toBe(true);
        expect(tiles.y).toBeLessThan(items.y);
        expect(items.y).toBeLessThanOrEqual(needs.y);
        expect(chat.x).toBeGreaterThanOrEqual(items.right);
        expect(chat.w).toBeGreaterThanOrEqual(340);
        // one third of the page beside two thirds of items (owner 2026-12-24)
        expect(chat.w).toBeLessThanOrEqual(1440 / 3 + 20);
        expect(await page.isVisible('[data-chattoggle]')).toBe(false);
        expect(await page.isVisible('[data-chat-sheet]')).toBe(false);
        expect(await page.$eval('main', (m) => m.querySelector('.items .nrow, .items .card, .items .blk')?.closest('[data-needs-top]') !== null)).toBe(true);
      }
      await page.evaluate(() => localStorage.setItem('dop-chat', 'side'));
      await page.reload();
      await page.waitForSelector('[data-needs-top]');
      if (SHOTS) await shots(page, 'inbox-chat');
      // 900: a drawer behind the "Chat" button at the right edge
      await page.setViewportSize({ width: 900, height: 900 });
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-needs-top]');
      await expect.poll(async () => (await box('[data-chatpanel=side]')).vis).toBe(false); // it slides away (.18 s)
      expect(await page.isVisible('[data-chattoggle]')).toBe(true);
      await page.click('[data-chattoggle]');
      await expect.poll(async () => (await box('[data-chatpanel=side]')).vis).toBe(true);
      await expect.poll(async () => Math.round((await box('[data-chatpanel=side]')).right)).toBe(900);
      await page.click('[data-chatpanel=side] .x');
      // 390: the button in the header row opens a full-screen sheet; what needs you is still the first card
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#inbox/needs`);
      await page.waitForSelector('[data-needs-top]');
      expect(await page.isVisible('[data-chattoggle]')).toBe(false);
      await expect.poll(async () => (await box('[data-chatpanel=side]')).vis).toBe(false);
      expect((await box('[data-chat-sheet]')).y).toBeLessThan((await box('[data-needs-top]')).y);
      await page.click('[data-chat-sheet]');
      await expect.poll(async () => (await box('[data-chatpanel=side]')).vis).toBe(true);
      await expect.poll(async () => Math.round((await box('[data-chatpanel=side]')).y)).toBe(0);
      const sh = await box('[data-chatpanel=side]');
      expect([Math.round(sh.x), Math.round(sh.w), Math.round(sh.h)]).toEqual([0, 390, 844]);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'inbox-chat-sheet-390-dusk.png') });
      await page.click('[data-chatpanel=side] .x');
      await expect.poll(async () => (await box('[data-chatpanel=side]')).vis).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});

describe.runIf(!!PW)('Fix on an infra finding in the browser', () => {
  it('an alert no repository keeps: Fix starts an ops task shown on its card; a service no intake watches: said plainly, an ops task instead', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const posted: Record<string, unknown>[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      const DISK = { ...base, id: 51, key: 'alert:infra-alerts:0d9e01f7', kind: 'alert', status: 'open', severity: 'medium', figure: 5, fixKind: 'ops',
        title: 'DiskSpaceHigh on web-1: web-1: disk 91% full', proposal: 'web-1: disk 91% full.', data: { source: 'infra-alerts', alert: 'DiskSpaceHigh', host: 'web-1', severity: 'warning' } };
      const LEDGER = { ...W1, id: 52, key: 'source:sec:sec:wl-001-ledger', fixKind: 'pr', service: 'ledger', title: 'Critical: Privileged container · Deployment ledger/api', data: { ...W1.data, ward: 'wl-001-ledger', subject: 'Deployment ledger/api' } };
      let fixed = false;
      await page.route(/\/api\/findings(\?.*)?$/, safeRoute(async (r) => {
        const st = new URL(r.request().url()).searchParams.get('status') ?? 'open';
        if (st !== 'open') return r.continue();
        const real = await (await r.fetch()).json() as Record<string, unknown>;
        await r.fulfill({ json: { ...real, findings: [fixed ? { ...DISK, link: { by: 'anna', at: now, task: 'OPS-1', taskState: 'Triage' } } : DISK, LEDGER], muted: [], person: true } });
      }));
      await page.route('**/api/findings/act', async (r) => {
        const body = r.request().postDataJSON() as { ids: number[]; ops?: boolean };
        posted.push(body);
        if (body.ids[0] === 51) { fixed = true; return r.fulfill({ json: { results: [{ id: 51, ok: true, task: 'OPS-1', kind: 'ops', link: { task: 'OPS-1' } }] } }); }
        if (!body.ops) return r.fulfill({ status: 409, json: { error: 'no intake watches acme/ledger (the repository of ledger): connect a Gitea intake for it, file the ticket in another repository with Ticket, or start an ops task', noIntake: true, repos: ['acme/ledger'], options: ['acme/infra'] } });
        return r.fulfill({ json: { results: [{ id: 52, ok: true, task: 'OPS-2', kind: 'ops', link: { task: 'OPS-2' } }] } });
      });
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#inbox/findings`);
      await page.click('[data-fold-toggle=proposals]');
      await page.waitForSelector('[data-fa-fix="51"]');
      expect(await page.getAttribute('[data-fa-fix="51"]', 'data-fix-kind')).toBe('ops');
      expect(await page.getAttribute('[data-fa-fix="51"]', 'title')).toMatch(/^An ops task in dop now/);
      await page.click('[data-fa-fix="51"]');
      await page.waitForSelector('#toast:has-text("Task OPS-1 started: it checks with read-only commands")');
      // the card shows its task, Fix is off
      await page.waitForSelector('[data-flink="51"] [data-fix-task="OPS-1"]');
      expect(await page.textContent('[data-flink="51"] [data-fix-task="OPS-1"]')).toBe('task OPS-1 · Triage');
      expect(await page.isDisabled('[data-fa-fix="51"]')).toBe(true);
      // no intake for the service's repository: the panel says so in place of the buttons; Close brings them back
      await page.click('[data-fa-fix="52"]');
      await page.waitForSelector('[data-fix-no-intake="52"]');
      expect(await page.textContent('[data-fix-no-intake="52"]')).toContain('no intake watches acme/ledger');
      expect(await page.isVisible('[data-fact="52"]')).toBe(false);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'patterns-fix-no-intake-1440-dusk.png') });
      await page.click('[data-fix-close="52"]');
      await page.waitForSelector('[data-fact="52"]', { state: 'visible' });
      await page.click('[data-fa-fix="52"]');
      await page.click('[data-fix-ops="52"]');
      await page.waitForSelector('#toast:has-text("Task OPS-2 started")');
      expect(posted).toEqual([{ action: 'fix', ids: [51] }, { action: 'fix', ids: [52] }, { action: 'fix', ids: [52] }, { action: 'fix', ids: [52], ops: true }]);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});

/** The previews: this page at 1440 and 390, dusk (the default) and light. */
async function shots(page: import('playwright-core').Page, name: string): Promise<void> {
  const vp = page.viewportSize()!;
  // a toast is fixed at the bottom right of the window: in a full-page picture it would float over the content
  await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) { t.classList.remove('on'); (t as HTMLElement).style.display = 'none'; } });
  const url = page.url();
  const form = await page.$('[data-mute-form], [data-ticket-form]');
  for (const theme of ['dark', 'light']) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      if (theme !== 'dark' || width !== vp.width || !form) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      }
      await page.evaluate(() => { for (const d of document.querySelectorAll('details.mutedf')) (d as HTMLDetailsElement).open = true; });
      const target = (await page.$('[data-mute-form], [data-ticket-form]')) ?? (await page.$('[data-flist], [data-sec=security]'));
      if (target) await target.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(SHOTS!, `${name}-${width}-${theme === 'dark' ? 'dusk' : 'light'}.png`), fullPage: width === 390 ? false : !form });
    }
  }
  await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.setViewportSize(vp);
  if (page.url() !== url) await page.goto(url);
}
