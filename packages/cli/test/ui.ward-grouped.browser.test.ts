/**
 * The Ward page grouped (owner 2026-12-22 "group them by server, more compact") in a real browser: one flip tile per
 * cluster (score with its trend, the severities as a segmented bar, the last scan); the findings grouped cluster → node
 * or namespace → workload, a one-line header each with its counts and its worst severity on the left edge, open only
 * when it holds a critical or high finding; Expand all / Collapse all; one-line rows that open to why, how to fix, the
 * evidence and Mute · Ticket · Fix; bulk actions inside one group; filter chips and the open groups kept in the address;
 * a "Muted (n)" fold per group; Fleet's card back with the same bar and a link to the page on that cluster; contrast in
 * both themes (body 7:1); a 390 px phone. The answers of core are stubbed with page.route in the shape core sends; the
 * rest is a real serve. Sample data only. With DOP_SHOTS=<dir> it also writes the previews (1440 and 390, dusk and day).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-wg-'));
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
const SRC = 'ward-cluster';
// [cluster, name, level, check, category, kind, namespace, object, title, new?, suppressed?]
type S = [string, string, string, string, string, string, string, string, string, boolean?, boolean?];
const SAMPLE: S[] = [
  ['dop', 'rb-admin-all', 'critical', 'RBAC-001', 'rbac', 'ClusterRoleBinding', '', 'admin-all', 'Binds cluster-admin to a service account', true],
  ['dop', 'rb-wide', 'medium', 'RBAC-004', 'rbac', 'ClusterRole', '', 'wide-reader', 'Reads every Secret'],
  ['dop', 'wl-api-priv', 'critical', 'WL-001', 'workload', 'Deployment', 'shop', 'api', 'Privileged container', true],
  ['dop', 'wl-api-limits', 'medium', 'WL-005', 'workload', 'Deployment', 'shop', 'api', 'No CPU or memory limits'],
  ['dop', 'wl-api-rofs', 'low', 'WL-009', 'workload', 'Deployment', 'shop', 'api', 'Root filesystem is writable'],
  ['dop', 'wl-web-limits', 'medium', 'WL-005', 'workload', 'Deployment', 'shop', 'web', 'No CPU or memory limits'],
  ['dop', 'net-web-lb', 'medium', 'NET-003', 'network', 'Service', 'shop', 'web', 'LoadBalancer open to the internet'],
  ['dop', 'net-shop-np', 'medium', 'NET-001', 'network', 'Namespace', '', 'shop', 'No NetworkPolicy in the namespace'],
  ['dop', 'ns-mon-pss', 'medium', 'NS-001', 'namespace', 'Namespace', '', 'monitoring', 'Namespace without Pod Security'],
  ['dop', 'wl-nodeexp-hostnet', 'high', 'WL-003', 'workload', 'DaemonSet', 'monitoring', 'node-exporter', 'Host network'],
  ['dop', 'wl-nodeexp-hostpid', 'low', 'WL-004', 'workload', 'DaemonSet', 'monitoring', 'node-exporter', 'Host PID namespace'],
  ['dop', 'wl-prom-limits', 'low', 'WL-005', 'workload', 'StatefulSet', 'monitoring', 'prometheus', 'No memory limit'],
  ['dop', 'wl-core-limits', 'medium', 'WL-005', 'workload', 'Deployment', 'hypersurgery', 'dop-core', 'No CPU or memory limits'],
  ['dop', 'wl-core-rofs', 'low', 'WL-009', 'workload', 'Deployment', 'hypersurgery', 'dop-core', 'Root filesystem is writable'],
  ['dop', 'wl-db-sa', 'medium', 'WL-007', 'workload', 'StatefulSet', 'hypersurgery', 'db', 'Service account token mounted'],
  ['dop', 'wl-ks-proxy', 'info', 'WL-010', 'workload', 'DaemonSet', 'kube-system', 'kube-proxy', 'Runs as root (system)'],
  ['dop', 'wl-ks-dns', 'low', 'WL-009', 'workload', 'Deployment', 'kube-system', 'coredns', 'Root filesystem is writable'],
  ['dop', 'wl-ks-lpp', 'high', 'WL-001', 'workload', 'DaemonSet', 'kube-system', 'local-path', 'Privileged container', false, true],
  ['dop', 'wl-fo-limits', 'low', 'WL-005', 'workload', 'Deployment', 'finops-system', 'finops', 'No memory limit'],
  ['dop', 'wl-fo-rofs', 'info', 'WL-009', 'workload', 'Deployment', 'finops-system', 'finops', 'Root filesystem is writable'],
  ['dop', 'node-b-anon', 'high', 'NODE-002', 'node', 'Node', '', 'node-b', 'Kubelet allows anonymous requests', true],
  ['dop', 'node-b-ssh', 'low', 'NODE-004', 'node', 'Node', '', 'node-b', 'SSH open on every address'],
  ['dop', 'node-a-kernel', 'medium', 'NODE-006', 'node', 'Node', '', 'node-a', 'Kernel without the latest security fixes'],
  ['dop', 'wl-ward-limits', 'low', 'WL-005', 'workload', 'Deployment', 'ward-system', 'ward', 'No memory limit'],
  ['dop-workers', 'wl-w1-priv', 'high', 'WL-001', 'workload', 'Pod', 'hypersurgery-workers', 'worker-7f2c', 'Privileged container'],
  ['dop-workers', 'wl-w1-sa', 'medium', 'WL-007', 'workload', 'Pod', 'hypersurgery-workers', 'worker-7f2c', 'Service account token mounted'],
  ['dop-workers', 'wl-w2-sa', 'medium', 'WL-007', 'workload', 'Pod', 'hypersurgery-workers', 'worker-91ab', 'Service account token mounted'],
  ['dop-workers', 'net-w-np', 'low', 'NET-001', 'network', 'Namespace', '', 'hypersurgery-workers', 'Egress open to every address'],
  ['dop-workers', 'ns-def-pss', 'medium', 'NS-001', 'namespace', 'Namespace', '', 'default', 'Namespace without Pod Security'],
  ['dop-workers', 'ns-def-sa', 'low', 'NS-003', 'namespace', 'ServiceAccount', 'default', 'default', 'Default service account mounts its token'],
  ['dop-workers', 'rb-podexec', 'high', 'RBAC-005', 'rbac', 'ClusterRole', '', 'pod-exec', 'May create pods/exec', true],
  ['dop-workers', 'rb-view', 'low', 'RBAC-008', 'rbac', 'ClusterRoleBinding', '', 'view-all', 'View bound to every authenticated user'],
  ['dop-workers', 'node-w1-anon', 'medium', 'NODE-002', 'node', 'Node', '', 'dop-workers-1', 'Kubelet read-only port open'],
  ['dop-workers', 'node-w1-ssh', 'low', 'NODE-004', 'node', 'Node', '', 'dop-workers-1', 'SSH open on every address'],
  ['dop-workers', 'wl-ks-proxy2', 'info', 'WL-010', 'workload', 'DaemonSet', 'kube-system', 'kube-proxy', 'Runs as root (system)'],
  ['dop-workers', 'wl-ks-dns2', 'low', 'WL-009', 'workload', 'Deployment', 'kube-system', 'coredns', 'Root filesystem is writable'],
  ['dop-workers', 'wl-ks-flannel', 'medium', 'WL-003', 'workload', 'DaemonSet', 'kube-system', 'flannel', 'Host network'],
  ['dop-workers', 'wl-tun-limits', 'low', 'WL-005', 'workload', 'Deployment', 'tuning', 'skt-agent', 'No memory limit'],
  ['dop-workers', 'wl-tun-priv', 'medium', 'WL-002', 'workload', 'Deployment', 'tuning', 'skt-agent', 'Adds capability SYS_ADMIN'],
  ['dop-workers', 'wl-tun-hostpath', 'medium', 'WL-006', 'workload', 'Deployment', 'tuning', 'skt-agent', 'Mounts a host path'],
];
const MUTED_NAME = 'wl-nodeexp-hostnet';
const subjectOf = (x: S) => `${x[5]} ${x[6] ? `${x[6]}/` : ''}${x[7]}`;
const rows = SAMPLE.map((x, i) => ({ c: x[0], row: { name: x[1], rank: i + 1, priority: 90 - i, level: x[2], checkID: x[3], title: x[8], category: x[4], subject: subjectOf(x),
  message: `${x[8].toLowerCase()} (${subjectOf(x)})`, remediation: `Change the manifest of ${x[7]} where it is kept, through a pull request.`, exposure: x[5] === 'Node' ? 'node' : 'cluster', system: x[6] === 'kube-system', suppressed: !!x[10],
  evidence: [{ path: 'spec.template.spec.containers[0].securityContext.privileged', value: 'true' }], controls: ['CIS 5.2.1'], firstSeen: x[9] ? now - 30 * 60_000 : now - 5 * 86_400_000,
  where: { kind: x[5], namespace: x[6], name: x[7] } } }));
let id = 100;
const card = (c: string, r: (typeof rows)[number]['row']) => ({ workspace: 'acme', first: now - 5 * 86_400_000, last: now - 600_000, seen: 4, hours: null, id: ++id,
  key: `source:${SRC}:${c === 'dop' ? '' : `${c}/`}sec:${r.name}`, kind: 'source', status: 'open', severity: r.level === 'medium' ? 'medium' : 'high', ward: true, figure: r.priority, fixKind: 'pr',
  title: `${r.level === 'critical' ? 'Critical' : r.level === 'high' ? 'High' : 'Medium'}: ${r.title} · ${r.subject}${c === 'dop' ? '' : ` in cluster ${c}`}`, proposal: r.remediation,
  data: { source: SRC, ward: r.name, level: r.level, severity: r.level === 'medium' ? 'medium' : 'high', checkID: r.checkID, subject: r.subject, category: r.category, ...(c === 'dop' ? {} : { cluster: c }) } });
const acted = rows.filter((x) => ['critical', 'high', 'medium'].includes(x.row.level) && !x.row.suppressed).map((x) => ({ name: x.row.name, card: card(x.c, x.row) }));
const CARDS = acted.filter((x) => x.name !== MUTED_NAME).map((x) => x.card);
const MUTED = acted.filter((x) => x.name === MUTED_NAME).map((x) => ({ ...x.card, muted: { workspace: 'acme', key: x.card.key, reason: 'the exporter needs the host network', by: 'anna', at: now - 7_200_000, until: null, mode: 'forever', forText: 'for good' } }));
const idOf = (name: string) => acted.find((x) => x.name === name)!.card.id;
const counts = (c: string) => { const o: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0, suppressed: 0, total: 0 }; for (const x of rows.filter((y) => y.c === c)) { if (x.row.suppressed) o.suppressed!++; else o[x.row.level]!++; o.total!++; } return o; };
const DASH = { source: SRC, type: 'ward', enabled: true, read: { ok: true, at: now, objects: 42, findings: CARDS.length }, listedAt: now, cards: CARDS, cardsMuted: MUTED,
  dashboard: { kind: 'ward', missing: [], clusters: [
    { cluster: 'dop', own: true, at: now, security: { score: 68, counts: counts('dop'), checks: 31, generatedAt: now - 4 * 60_000, error: null, byCategory: { workload: 15, rbac: 2, network: 2, node: 3, namespace: 1 }, findings: rows.filter((x) => x.c === 'dop').map((x) => x.row) },
      trend: [{ at: now - 3 * 3_600_000, score: 61 }, { at: now - 2 * 3_600_000, score: 64 }, { at: now - 3_600_000, score: 66 }, { at: now - 4 * 60_000, score: 68 }] },
    { cluster: 'dop-workers', own: false, at: now, security: { score: 81, counts: counts('dop-workers'), checks: 31, generatedAt: now - 6 * 60_000, error: null, byCategory: { workload: 9, rbac: 2, network: 1, node: 2, namespace: 2 }, findings: rows.filter((x) => x.c === 'dop-workers').map((x) => x.row) },
      trend: [{ at: now - 5 * 3_600_000, score: 84 }, { at: now - 6 * 60_000, score: 81 }] }] } };

/** Text colour against the first opaque background behind it: the WCAG ratio. */
const contrastOf = (sel: string) => `(() => {
  const lum = (c) => { const m = c.match(/[\\d.]+/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
  const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const b = getComputedStyle(x).backgroundColor; const a = b.match(/[\\d.]+/g); if (a && (a.length < 4 || Number(a[3]) > 0.9)) return b; } return 'rgb(255,255,255)'; };
  return [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent && e.textContent.trim()).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(bgOf(e)); return { r: Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100, t: e.className + ' ' + e.textContent.slice(0, 30) }; });
})()`;

describe.runIf(!!PW)('the Ward page grouped by cluster, node or namespace, and workload', () => {
  it('tiles, groups and their defaults, rows, filters in the address, bulk in a group, muted fold, Fleet, contrast, 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const posted: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route(`**/api/operators/${SRC}/dashboard`, (r) => r.fulfill({ json: DASH }));
      await page.route('**/api/prod?subjects=1', (r) => r.fulfill({ json: { problems: [], muted: [], subjects: [
        { key: 'cluster:own', kind: 'cluster', name: 'own', env: 'production', from: 'its labels env=prod' }, { key: 'cluster:dop-workers', kind: 'cluster', name: 'dop-workers', env: 'staging', from: 'its labels env=staging' },
        { key: 'server:node-b', kind: 'server', name: 'node-b', env: 'production', from: 'node of cluster own' }] } }));
      await page.route('**/api/findings/act', async (r) => { posted.push(r.request().postData() ?? ''); const ids = (JSON.parse(r.request().postData() ?? '{}') as { ids: number[] }).ids; await r.fulfill({ json: { results: ids.map((i) => ({ id: i, ok: true, dryRun: true, text: 'would file' })) } }); });
      await page.route('**/api/fleet/clusters', (r) => r.fulfill({ json: { clusters: [
        { name: 'own', title: 'This cluster (where devops-operator runs)', read: true, state: 'ok', operators: [{ source: SRC, type: 'ward', read: true }], nodes: [], scopes: [], hosts: [],
          security: { source: SRC, score: 68, counts: { critical: 2, high: 1, medium: 8, low: 8, info: 2 }, at: now, trend: DASH.dashboard.clusters[0]!.trend } }] } }));

      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#op/ward/${SRC}`);
      await page.waitForSelector('[data-ward-groups] [data-ward-cluster=dop-workers]');
      const hash = () => page.evaluate(() => decodeURIComponent(location.hash));
      // the rows shown, not those in a "Muted (n)" fold
      const shownRows = () => page.$$eval('[data-ward-groups] .wr', (xs) => xs.filter((x) => !x.closest('[data-ward-muted]')).map((x) => x.getAttribute('data-ward-finding')!));

      // ---- the tiles: one a cluster, side by side; the score, its move, the bar of severities, the environment
      const tiles = await page.$$eval('[data-ward-tile]', (xs) => xs.map((x) => { const r = x.getBoundingClientRect(); return { c: x.getAttribute('data-ward-tile'), y: Math.round(r.y), x: Math.round(r.x) }; }));
      expect(tiles.map((t) => t.c)).toEqual(['dop', 'dop-workers']);
      expect(tiles[0]!.y).toBe(tiles[1]!.y);
      // compact: at most 140 px, the trend wide (40% of the tile) and 40 px tall beside the score
      const tb = await page.$eval('[data-ward-tile=dop]', (x) => ({ h: x.getBoundingClientRect().height, w: x.getBoundingClientRect().width, sw: x.querySelector('.wd-tsp svg')!.getBoundingClientRect().width, sh: x.querySelector('.wd-tsp svg')!.getBoundingClientRect().height }));
      expect(tb.h).toBeLessThanOrEqual(140);
      expect(tb.sw / tb.w).toBeGreaterThanOrEqual(0.35);
      expect(tb.sh).toBeGreaterThanOrEqual(38);
      expect(await page.textContent('[data-ward-tile=dop]')).toMatch(/68\s*\/100/);
      expect(await page.textContent('[data-ward-tile=dop]')).toContain('up from 61');
      expect(await page.getAttribute('[data-ward-tile=dop] [data-ward-seg]', 'data-ward-seg')).toBe('2,2,9,10');
      expect(await page.textContent('[data-ward-tile=dop] [data-env-chip]')).toBe('prod');
      expect(await page.textContent('[data-ward-tile=dop-workers] [data-env-chip]')).toBe('staging');
      expect(await page.$('[data-ward-tile=dop] svg[data-score-trend="4"]')).not.toBeNull();

      // ---- the groups of a cluster: node, namespace or cluster-scoped; the worst first; open only with critical or high
      const groups = () => page.$$eval('[data-ward-cluster=dop] .wg.d1', (xs) => xs.map((x) => `${x.getAttribute('data-wg')}:${x.getAttribute('data-worst')}:${x.getAttribute('data-open')}`));
      expect(await groups()).toEqual(['dop/ns:shop:critical:true', 'dop/cs:critical:true', 'dop/node:node-b:high:true', 'dop/ns:monitoring:medium:false', 'dop/ns:hypersurgery:medium:false',
        'dop/node:node-a:medium:false', 'dop/ns:kube-system:low:false', 'dop/ns:finops-system:low:false', 'dop/ns:ward-system:low:false']);
      expect(await page.getAttribute('[data-wg="dop"]', 'data-open')).toBe('true');
      // a header is one line: its counts as pills, its worst severity as the left edge
      const head = await page.$eval('[data-wg-toggle="dop/ns:shop"]', (x) => ({ h: x.getBoundingClientRect().height, pills: [...x.querySelectorAll('[data-sev-count]')].map((p) => p.textContent), edge: getComputedStyle(x.parentElement!).borderLeftColor }));
      expect(head.h).toBeLessThanOrEqual(40);
      expect(head.pills).toEqual(['1 crit', '4 med', '1 low']);
      expect(head.edge).not.toBe(await page.$eval('[data-wg="dop/ns:hypersurgery"]', (x) => getComputedStyle(x).borderLeftColor));
      expect(await page.textContent('[data-wg-toggle="dop/node:node-b"] [data-env-chip]')).toBe('prod');
      // a workload with more than one finding is its own group; one finding alone is a row
      expect(await page.$('[data-wg="dop/ns:shop/Deployment/api"]')).not.toBeNull();
      expect(await page.$$eval('[data-wg="dop/ns:shop"] > .wg-b > .wg-rows > .wr', (xs) => xs.map((x) => x.getAttribute('data-ward-finding')))).toEqual(['wl-web-limits', 'net-web-lb', 'net-shop-np']);
      expect(await page.$$eval('[data-wg="dop/ns:shop/Deployment/api"] .wr', (xs) => xs.map((x) => `${x.getAttribute('data-ward-finding')}:${x.getAttribute('data-level')}`))).toEqual(['wl-api-priv:critical', 'wl-api-limits:medium', 'wl-api-rofs:low']);
      const rowH = await page.$eval('[data-ward-finding=net-web-lb] .wr-l', (x) => x.getBoundingClientRect().height);
      expect(rowH).toBeLessThanOrEqual(34);
      // opening a group by hand is kept in the address, and after a reload
      await page.click('[data-wg-toggle="dop/ns:hypersurgery"]');
      expect(await page.getAttribute('[data-wg="dop/ns:hypersurgery"]', 'data-open')).toBe('true');
      expect(await hash()).toContain('t=dop/ns:hypersurgery');
      await page.reload();
      await page.waitForSelector('[data-wg="dop/ns:hypersurgery"][data-open=true]');
      await page.click('[data-wg-toggle="dop/ns:hypersurgery"]');
      expect(await hash()).not.toContain('t=');
      // Expand all, Collapse all
      await page.click('[data-wg-expand]');
      expect(await page.$$eval('.wg', (xs) => xs.every((x) => x.getAttribute('data-open') === 'true'))).toBe(true);
      expect(await hash()).toContain('g=all');
      await page.click('[data-wg-collapse]');
      expect(await page.$$eval('.wg', (xs) => xs.map((x) => x.getAttribute('data-open')))).toEqual(['false', 'false']);
      expect(await hash()).toContain('g=none');
      await page.goto(`${w.url}/#op/ward/${SRC}`);
      await page.waitForSelector('[data-wg="dop/ns:shop"][data-open=true]');

      // ---- the muted ones: in a fold at the end of their group (muted in dop, or suppressed in the cluster)
      await page.click('[data-wg-toggle="dop/ns:monitoring"]');
      expect(await page.textContent('[data-ward-muted="dop/ns:monitoring"] > summary')).toBe('Muted (1)');
      expect(await page.$('[data-wg="dop/ns:monitoring"] > .wg-b > .wg-rows [data-ward-finding=wl-nodeexp-hostnet]')).toBeNull();
      // its header counts only what is not muted: the high one is muted, so the group is medium
      expect(await page.getAttribute('[data-wg="dop/ns:monitoring"]', 'data-worst')).toBe('medium');
      await page.click('[data-ward-muted="dop/ns:monitoring"] > summary');
      await page.click('[data-ward-muted="dop/ns:monitoring"] [data-wr-toggle]');
      expect(await page.textContent('[data-ward-muted="dop/ns:monitoring"] [data-muted]')).toContain('the exporter needs the host network');
      expect(await page.$(`[data-ward-muted="dop/ns:monitoring"] [data-unmute="${idOf(MUTED_NAME)}"]`)).not.toBeNull();
      await page.click('[data-wg-toggle="dop/ns:kube-system"]');
      expect(await page.textContent('[data-ward-muted="dop/ns:kube-system"] > summary')).toBe('Muted (1)');

      // ---- a row opens to why, how to fix, the evidence and Mute · Ticket · Fix
      await page.click('[data-wr-toggle="dop/wl-api-priv"]');
      const det = await page.textContent('[data-wr-details="dop/wl-api-priv"]');
      expect(det).toContain('Why');
      expect(det).toContain('How to fix');
      expect(det).toContain('securityContext.privileged = true');
      expect(det).toContain('rank 3');
      expect(await page.$$eval('[data-wr-details="dop/wl-api-priv"] [data-fact] .btn', (xs) => xs.map((x) => x.textContent))).toEqual(['Mute', 'Ticket', 'Fix']);
      await page.click('[data-wr-toggle="dop/wl-api-rofs"]');
      expect(await page.textContent('[data-wr-details="dop/wl-api-rofs"] [data-no-actions]')).toContain('counted by Ward only');
      await page.click('[data-wr-toggle="dop/wl-api-rofs"]');

      // ---- bulk inside one group: two ticked, Ticket each on those two only; select all; Mute… for the group
      const shop = '[data-wg="dop/ns:shop"]';
      await page.check(`${shop} [data-wsel="${idOf('net-web-lb')}"]`);
      await page.check(`${shop} [data-wsel="${idOf('wl-web-limits')}"]`);
      expect(await page.textContent(`${shop} [data-wg-bulk]`)).toContain('2 of 5 selected');
      expect(await page.textContent('[data-wg="dop/cs"] [data-wg-bulk]')).toContain('Select all 2');
      await page.click(`${shop} [data-bulk-ticket]`);
      await expect.poll(() => posted.length).toBe(1);
      expect(JSON.parse(posted[0]!)).toEqual({ action: 'ticket', ids: [idOf('wl-web-limits'), idOf('net-web-lb')] });
      await page.waitForSelector(`${shop} [data-wg-bulk]:has-text("Select all 5")`);
      await page.click(`${shop} [data-wg-all]`);
      expect(await page.$$eval(`${shop} [data-wsel]`, (xs) => xs.every((x) => (x as HTMLInputElement).checked))).toBe(true);
      await page.click(`${shop} [data-bulk-mute]`);
      expect(await page.textContent(`${shop} [data-mute-go]`)).toBe('Mute 5');
      expect(await page.$(`${shop} [data-mute-cluster]`)).not.toBeNull();
      await page.click(`${shop} [data-mute-form] .btn:has-text("Cancel")`);
      expect(await page.textContent(`${shop} [data-wg-bulk]`)).toContain('5 of 5 selected'); // a cancel keeps the ticks
      await page.click(`${shop} [data-bulk-clear]`);
      expect(await page.$$eval('[data-wsel]', (xs) => xs.some((x) => (x as HTMLInputElement).checked))).toBe(false);

      // ---- filters: chips with counts, kept in the address and after a reload
      expect(await page.textContent('[data-wf-sev=critical]')).toBe('critical2');
      await page.click('[data-wf-sev=critical]');
      expect(await hash()).toContain('sev=critical');
      expect(await shownRows()).toEqual(['rb-admin-all', 'wl-api-priv']);
      expect(await page.textContent('[data-ward-shown]')).toBe('2 of 40 findings');
      await page.click('[data-wf-sev=high]');
      expect(await hash()).toContain('sev=critical,high');
      await page.reload();
      await page.waitForSelector('[data-wf-sev=high][aria-pressed=true]');
      expect(await shownRows().then((x) => x.sort())).toEqual(['node-b-anon', 'rb-admin-all', 'rb-podexec', 'wl-api-priv', 'wl-w1-priv']);
      await page.click('[data-wf-cluster=dop-workers]');
      expect(await hash()).toContain('cluster=dop-workers');
      expect(await page.$$eval('[data-ward-groups] [data-ward-cluster]', (xs) => xs.map((x) => x.getAttribute('data-ward-cluster')))).toEqual(['dop-workers']);
      await page.click('[data-wf-clear]');
      expect(await hash()).not.toMatch(/sev=|cluster=|cat=|new=|muted=|q=/);
      // new since the last scan; a category; muted hidden; search
      await page.click('[data-wf-new]');
      expect(await shownRows().then((x) => x.sort())).toEqual(['node-b-anon', 'rb-admin-all', 'rb-podexec', 'wl-api-priv']);
      expect(await hash()).toContain('new=1');
      await page.click('[data-wf-new]');
      await page.click('[data-wf-cat=rbac]');
      expect(await hash()).toContain('cat=rbac');
      expect(await page.$$eval('[data-ward-groups] .wg.d1', (xs) => xs.map((x) => x.getAttribute('data-wg')))).toEqual(['dop/cs', 'dop-workers/cs']);
      await page.click('[data-wf-cat=rbac]');
      await page.click('[data-wf-muted]');
      expect(await hash()).toContain('muted=hidden');
      await page.click('[data-wg-expand]');
      expect(await page.$('[data-ward-muted]')).toBeNull();
      await page.click('[data-wf-muted]');
      await page.fill('[data-ward-q]', 'skt-agent');
      await page.waitForFunction(() => decodeURIComponent(location.hash).includes('q=skt-agent'));
      expect(await shownRows().then((x) => x.sort())).toEqual(['wl-tun-hostpath', 'wl-tun-limits', 'wl-tun-priv']);
      // an address with filters opens the page filtered (a shared link)
      await page.goto(`${w.url}/#op/ward/${SRC}?cluster=dop-workers&sev=medium`);
      await page.waitForSelector('[data-wf-sev=medium][aria-pressed=true]');
      expect((await shownRows()).length).toBe(0); // medium-only groups start folded
      expect(await page.$$eval('[data-ward-groups] [data-ward-cluster=dop-workers] .wg.d1', (xs) => xs.length)).toBe(5);

      // ---- Fleet: the card's back has the same bar and pills, and opens this page on its cluster
      await page.goto(`${w.url}/#fleet/clusters`);
      await page.click('[data-cluster=own] [data-flip-btn=front]');
      await page.waitForSelector('[data-cluster=own] [data-cluster-ward] [data-ward-seg="2,1,8,10"]');
      expect(await page.getAttribute('[data-cluster=own] [data-cluster-ward-link]', 'href')).toBe(`#op/ward/${SRC}?cluster=own`);
      await page.click('[data-cluster=own] [data-cluster-ward-link]');
      await page.waitForSelector('[data-ward-groups]');
      expect(await page.$$eval('[data-ward-groups] [data-ward-cluster]', (xs) => xs.map((x) => x.getAttribute('data-ward-cluster')))).toEqual(['dop']);

      // ---- contrast, both themes: body text 7:1, the small labels (pills, chips, ids) AA
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        await page.goto(`${w.url}/#op/ward/${SRC}?g=all`);
        await page.reload();
        await page.waitForSelector('[data-ward-groups] .wr');
        await page.click('[data-wr-toggle="dop/wl-api-priv"]');
        const body = await page.evaluate(contrastOf('.wr-t, .wg-n, .wr-kv dd, .wr-kv dt, .wd-ts, .wd-tn')) as { r: number; t: string }[];
        expect(body.length).toBeGreaterThan(20);
        const lowBody = body.filter((x) => x.r < 7);
        expect(lowBody, `${theme} body`).toEqual([]);
        const small = await page.evaluate(contrastOf('.wd-pill, .wr-id, .wr-o, .wg-k, .wg-sub, .wf .chip, .wf-l, .wd-shown, .wr-new, .wg-bulk, .wr-note, .wd-tt span')) as { r: number; t: string }[];
        expect(small.length).toBeGreaterThan(20);
        expect(small.filter((x) => x.r < 4.5), `${theme} small`).toEqual([]);
      }
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));

      // ---- a phone: the tiles and groups stack, nothing wider than the screen, a row wraps to two lines
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#op/ward/${SRC}`);
      await page.reload(); // a new page, not the one drawn for ?g=all a moment ago
      await page.waitForSelector('[data-wg="dop/ns:hypersurgery"][data-open=false]');
      await page.waitForSelector('[data-ward-finding=net-web-lb] .wr-l');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const t2 = await page.$$eval('[data-ward-tile]', (xs) => xs.map((x) => x.getBoundingClientRect().y));
      expect(t2[1]).toBeGreaterThan(t2[0]!);
      expect(await page.$eval('[data-ward-tile=dop]', (x) => x.getBoundingClientRect().height)).toBeLessThanOrEqual(170);
      const row = await page.$eval('[data-ward-finding=net-web-lb] .wr-l', (x) => ({ h: x.getBoundingClientRect().height, sev: x.querySelector('.wr-sev')!.getBoundingClientRect().y, title: x.querySelector('.wr-t')!.getBoundingClientRect().y, r: x.getBoundingClientRect().right }));
      expect(row.title).toBeGreaterThan(row.sev);
      expect(row.h).toBeLessThanOrEqual(56);
      expect(row.r).toBeLessThanOrEqual(390);
      expect(errors).toEqual([]);

      if (SHOTS) {
        for (const theme of ['dark', 'light']) {
          await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
          for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
            await page.goto(`${w.url}/#op/ward/${SRC}`);
            await page.reload();
            await page.waitForSelector('[data-ward-groups] .wr');
            await page.click('[data-wr-toggle="dop/wl-api-priv"]');
            await page.evaluate(() => { for (const t of document.querySelectorAll('.toast')) (t as HTMLElement).style.display = 'none'; });
            await page.screenshot({ path: join(SHOTS, `ward-grouped-${width}-${theme === 'dark' ? 'dusk' : 'day'}.png`), fullPage: true });
          }
        }
        await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.goto(`${w.url}/#op/ward/${SRC}?sev=critical,high&g=all`);
        await page.reload();
        await page.waitForSelector('[data-ward-groups] .wr');
        await page.screenshot({ path: join(SHOTS, 'ward-grouped-1440-dusk-filtered.png'), fullPage: true });
      }
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
