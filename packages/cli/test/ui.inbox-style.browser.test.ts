/**
 * The calm control panel (SPEC §11.0, 2026-12-20) in a real browser: the Inbox's big numbers with their small charts
 * (hover and keyboard show the exact numbers, a click filters or opens), the running jobs that scroll inside a fixed
 * height (30 jobs, failing first), the "Just approved" sequence, a chart on Sources, All tasks and Knowledge, the
 * theme choice, and text contrast by computed style on every page in day and dusk (WCAG AA everywhere, 7:1 for body
 * text). Sample data only: a scripted profile, poller runs written to its state, and answers widened in the browser.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440 and 390,
 * light and dusk) there.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

type Page = import('playwright-core').Page;
/** #inbox opens Jobs (owner 2026-12-22): Needs you is the second tab; a no-op when it is open already. */
async function needsTab(p: Page) {
  await p.waitForSelector('[data-itab=needs]', { timeout: 30_000 });
  if (await p.getAttribute('[data-itab=needs]', 'aria-selected') !== 'true') { await p.click('[data-itab=needs]'); await p.waitForSelector('[data-itab=needs][aria-selected=true]'); }
}
type Browser = import('playwright-core').Browser;

const TITLES = ['Roll back billing v4.13.0', 'Scale api 6 → 9 replicas', 'Renew TLS certificate shop', 'Reindex search', 'Rotate the Jira token', 'Clean old CI caches', 'Upgrade ingress controller',
  'Tune kernel on worker-3', 'Add disk alert for db-2', 'Restart stuck payment worker', 'Move logs bucket to cold tier', 'Investigate 5xx on edge'];
const STATES = ['Blocked', 'Executing', 'AwaitingApproval', 'Planned', 'Verifying', 'New', 'Triaged', 'Clarifying', 'Failed'];
/** `n` sample jobs in mixed states, updated over the last hours. */
function sampleJobs(n: number) {
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => ({ key: `OPS-${100 + i}`, workspace: 'acme', title: `${TITLES[i % TITLES.length]}${i >= TITLES.length ? ` (${Math.floor(i / TITLES.length) + 1})` : ''}`,
    state: STATES[i % STATES.length], playbook: 'p6-terraform-change', env: i % 3 ? 'staging' : 'prod-eu', created: now - (i + 2) * 3_000_000, updated: now - i * 600_000, spent: Math.round(((i * 37) % 90) / 3) / 100 }));
}

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-calm-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], { out: () => undefined, err: () => undefined });
  const st = openProfileState(join(dir, 'data'), 'acme');
  const now = Date.now();
  for (let i = 23; i >= 0; i--) {
    const at = now - i * 3_600_000 - 60_000;
    st.addPollerRun({ component: 'slack:devops-slack', ok: true, read: 3 + ((i * 7) % 11), byCode: 3, byModel: 1, at, ms: 120 + i * 5 });
    st.addPollerRun({ component: 'intake:jira:platform-jira', ok: i % 9 !== 4, read: 2 + ((i * 5) % 7), byCode: 2, at, ms: 900 + i * 40 });
    if (i > 2) st.addPollerRun({ component: 'source:skt-staging', ok: true, read: 6, byCode: 6, at, ms: 300 });
  }
  st.close();
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  return { url: `http://127.0.0.1:${port}`, token, stop: async () => { ac.abort(); await done; } };
}

/**
 * Widens the answers of a real server with sample numbers: every feed read a minute ago (the Jira one failed), a spend
 * history and budget, `jobs` running tasks, three knowledge questions and two weeks of learning, a worker pool.
 */
async function sample(page: Page, jobs = 9) {
  // the tiles fold under "Numbers" on the slim line since 2026-12-22: open here, where the tiles are looked at
  await page.addInitScript(() => localStorage.setItem('dop-istrip', '1'));
  await page.route('**/api/pollers?*', safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    (j.components || []).forEach((c: { id: string; on?: boolean; warn?: unknown; last?: { ok: boolean; at: number; error?: string } }) => {
      if (!/^(intake|slack|source):/.test(c.id)) return;
      const bad = c.id === 'intake:jira:platform-jira';
      c.on = true; delete c.warn;
      c.last = { ...(c.last || {}), ok: !bad, at: Date.now() - 60_000, ...(bad ? { error: 'HTTP 502 from the tracker' } : {}) };
    });
    await route.fulfill({ response: res, json: j });
  }));
  await page.route('**/api/fleet', safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    j.spend = { day: 6.4, budget: 10, days: [2.1, 3.4, 1.2, 4.8, 5.5, 2.2, 0.9, 3.3, 7.1, 4.4, 2.9, 5.1, 3.8, 6.4] };
    j.wip = 4;
    await route.fulfill({ response: res, json: j });
  }));
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    await route.fulfill({ response: res, json: [...j, ...sampleJobs(jobs)] });
  }));
  await page.route('**/api/inbox', safeRoute(async (route) => {
    // a live refresh may still be on its way when the test moves on and the page goes: that answer is dropped
    try {
      const res = await route.fetch();
      const j = await res.json();
      j.knowledgeQuick = 3;
      // the list (knowledge-desk): three without a task, the line under Needs you, never counted (owner 2026-12-30)
      j.knowledgeDesk = { total: 3, recommended: 0, tasks: [], other: { n: 3, rec: 0, parts: { proposed: 3 } } };
      await route.fulfill({ response: res, json: j });
    } catch (e) { if (!/disposed|closed/i.test(String(e))) throw e; }
  }));
  // what keeps coming back (Inbox → Findings): two playbooks, five themes, three open proposals and one filed
  await page.route('**/api/improve?*', safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    j.rows = [{ what: 'p6-terraform-change', kind: 'playbook', tasks: 14, perMonth: 14, hoursPerMonth: 11.5, done: 12, failed: 2 }, { what: 'disk-full', kind: 'tag', tasks: 9, perMonth: 9, hoursPerMonth: null, done: 0, failed: 0 },
      { what: 'p2-restart-pod', kind: 'playbook', tasks: 6, perMonth: 6, hoursPerMonth: 2, done: 6, failed: 0 }];
    j.cloud = [['theme:vpn issues', 'vpn issues', 18, 'network'], ['theme:dns', 'dns', 7, 'dns-tls'], ['theme:disk full', 'disk full', 11, 'other'], ['approval-wait', 'approvals wait', 5, 'other'], ['theme:certs', 'certs', 3, 'dns-tls']]
      .map(([key, label, count, topic]) => ({ key, label, count, topic, group: String(key).startsWith('theme:') ? 'theme' : 'bottleneck' }));
    await route.fulfill({ response: res, json: j });
  }));
  const finding = (id: number, key: string, title: string, o: Record<string, unknown> = {}) => ({ id, key, kind: 'theme', title, proposal: `A playbook for ${title} would save the hand work.`, figure: 3, hours: 6.5, seen: 4, severity: 'medium', status: 'open', data: {}, ...o });
  await page.route('**/api/findings*', safeRoute(async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const j = await res.json();
    const st = new URL(route.request().url()).searchParams.get('status');
    j.findings = st === 'ticketed' ? [finding(4, 'theme:certs', 'certs come back every week', { status: 'ticketed', ticket: 'OPS-41' })] : st ? j.findings
      : [finding(1, 'theme:vpn issues', 'vpn issues come back', { hours: 9 }), finding(2, 'approval-wait', 'Approvals wait 9 h (median of 12)', { kind: 'bottleneck', severity: 'high', hours: 31.5 }), finding(3, 'theme:disk full', 'disk full on build hosts', { hours: null })];
    await route.fulfill({ response: res, json: j });
  }));
  await page.route('**/api/knowledge/learned?days=14', (route) => route.fulfill({ json: { recent: [], review: [], perDay: [0, 2, 1, 4, 0, 3, 5, 2, 1, 6, 3, 2, 4, 3], state: {} } }));
  await page.route('**/api/workers', safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    const node = (name: string, cpu: number, mem: number) => ({ name, ready: true, cpu: { used: cpu, cores: 4 }, memory: { used: mem * 1024 ** 3, bytes: 8 * 1024 ** 3 } });
    j.pools = [{ name: 'pool-a', max: 2, used: 1, link: { ok: true, ms: 12 }, capacity: { accept: true, reason: 'host has room' }, nodes: [node('worker-1', 1.2, 3.1), node('worker-2', 3.3, 6.2), node('worker-3', 3.8, 7.6)], pods: [] }];
    await route.fulfill({ response: res, json: j });
  }));
}

/**
 * A sample Fleet: host-a runs the cluster "dop"; the cluster "edge" is read by a DOP Cluster Agent (silent, so it needs a
 * look) and the pool dop-workers is read through it; web-9 is a server with an alert; bastion-1 is reached only over ssh.
 */
async function sampleFleet(page: Page) {
  const now = Date.now();
  const srv = (name: string, status: string, nodes: { cluster: string }[], alerts: unknown[] = []) => ({ name, aliases: [], status, why: status === 'ok' ? [] : ['an alert fires'], machine: null, alerts, sources: ['prom'], findings: [], nodes });
  await page.route('**/api/fleet/servers', (route) => route.fulfill({ json: { servers: [srv('host-a', 'ok', [{ cluster: 'dop' }]), srv('web-9', 'attention', [], [{ alert: 'DiskFull', severity: 'warning', summary: '/var at 93%', labels: {}, since: new Date(now - 3600e3).toISOString(), source: 'prom' }])], addresses: [] } }));
  const node = (name: string) => ({ name, state: 'ok', facts: [['CPU', '4'], ['Memory', '16 GiB'], ['Kubelet', 'v1.31.2']] });
  await page.route('**/api/fleet/clusters', (route) => route.fulfill({ json: { clusters: [
    { name: 'dop', title: 'Cluster dop', read: true, state: 'ok', operators: [], nodes: [node('dop-1')], scopes: [], hosts: [] },
    { name: 'edge', title: 'Cluster edge', read: true, state: 'ok', operators: [], nodes: [node('edge-1'), node('edge-2')], scopes: [], hosts: [],
      agent: { state: 'silent', lastSeen: now - 900e3, agent: 'v1.2.0', platform: 'linux/amd64', kubernetes: 'v1.31.2', namespaces: [], workloads: [{ namespace: 'dop-workers', kind: 'Deployment', name: 'link', ready: 1, desired: 1, images: [] }], services: 2, pods: 5, ingresses: [], notReady: [],
        warnings: [{ reason: 'BackOff', kind: 'Pod', namespace: 'dop-workers', name: 'task-ops-7', message: 'Back-off restarting', at: new Date(now - 600e3).toISOString() }], counts: { workloads: 1, notReady: 0, warnings: 1 }, created: now - 86400e3, by: 'anna', firstHello: now - 86000e3 } },
  ] } }));
  await page.route('**/api/workers', safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    const n = (name: string, cpu: number, mem: number) => ({ name, ready: true, cpu: { used: cpu, cores: 4 }, memory: { used: mem * 1024 ** 3, bytes: 8 * 1024 ** 3 } });
    j.pools = [{ name: 'dop-workers', via: 'edge', max: 3, used: 1, link: { ok: true, ms: 9 }, capacity: { accept: true, reason: 'host has room' }, nodes: [n('edge-1', 1.1, 2.5), n('edge-2', 0.6, 1.9)], pods: [{ name: 'task-ops-7', task: 'OPS-107', phase: 'Running', node: 'edge-1', started: new Date(now - 300e3).toISOString() }] }];
    await route.fulfill({ response: res, json: j });
  }));
  await page.route('**/api/config/resources', safeRoute(async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    await route.fulfill({ response: res, json: [...j, { kind: 'ToolServer', name: 'ops-ssh', workspace: 'acme', type: 'ssh', origin: 'sample', status: 'ok', errors: [] }] });
  }));
  await page.route('**/api/config/resources/ToolServer/ops-ssh*', (route) => route.fulfill({ json: { kind: 'ToolServer', name: 'ops-ssh', doc: { kind: 'ToolServer', metadata: { name: 'ops-ssh' }, spec: { type: 'ssh', ssh: { user: 'ops', hosts: [{ name: 'bastion-1', address: '192.0.2.10', production: true, hostKeys: ['ssh-ed25519 AAAA'] }] } } } } }));
}

async function signIn(page: Page, url: string, token: string, hash = '#inbox') {
  // the 24 h numbers of Sources fold into one line (owner 2026-12-22); these tests read them, so they start open
  await page.addInitScript(() => localStorage.setItem('dop-src-fold', '1'));
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
}

/**
 * Text contrast by computed style (WCAG 2) inside `root`: every visible text against what is behind it (its own and its
 * ancestors' backgrounds composited). Large text needs 3:1, the rest 4.5:1; text in the page's body ink (`--ink`)
 * needs 7:1. Hidden, screen-reader-only, faded (opacity) and disabled text is skipped, as WCAG does.
 */
async function contrastIssues(page: Page, root = 'body'): Promise<string[]> {
  return page.evaluate((sel) => {
    type C = [number, number, number, number];
    const cvs = document.createElement('canvas'); cvs.width = cvs.height = 1;
    const cx = cvs.getContext('2d', { willReadFrequently: true })!;
    const rgba = (c: string): C => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const colours = (img: string) => (img.match(/(rgba?|color|oklab|oklch|lab|lch|hsla?)\([^()]*(\([^()]*\)[^()]*)*\)|#[0-9a-f]{3,8}/gi) || []).map(rgba);
    const over = (top: C, under: C): C => { const a = top[3] + under[3] * (1 - top[3]); if (!a) return [0, 0, 0, 0]; return [0, 1, 2].map((i) => (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a).concat(a) as C; };
    const lum = (c: C) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a: C, b: C) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    const ink = rgba(getComputedStyle(document.documentElement).getPropertyValue('--ink').trim());
    const out: string[] = [];
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(document.querySelector(sel)!, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent!.trim() || seen.has(el)) continue;
      seen.add(el);
      if (el.closest('.sr,.vh,[hidden],svg,:disabled,[aria-disabled=true],.scrw,script,style,.vtip:not(.on),.tip,.ctip:not(.on),.newver,option,.sky')) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      let faded = false;
      for (let e: Element | null = el; e; e = e.parentElement) { const st = getComputedStyle(e); if (Number(st.opacity) < 0.99 || st.visibility !== 'visible' || st.display === 'none') { faded = true; break; } }
      if (faded) continue;
      const st = getComputedStyle(el);
      const stack: C[][] = [];
      for (let e: Element | null = el; e; e = e.parentElement) {
        const s2 = getComputedStyle(e);
        const layer: C[] = [];
        const pattern = s2.backgroundSize && s2.backgroundSize !== 'auto' && s2.backgroundSize !== 'auto auto';
        if (s2.backgroundImage && s2.backgroundImage !== 'none' && !s2.backgroundImage.startsWith('url') && !pattern) layer.push(...colours(s2.backgroundImage).filter((c) => c[3] > 0));
        const bg = rgba(s2.backgroundColor);
        if (bg[3] > 0) layer.push(bg);
        if (layer.length) { stack.push(layer); if (layer.every((c) => c[3] >= 0.99)) break; }
      }
      const fg = rgba(st.color);
      let worst = Infinity;
      const tryAll = (i: number, under: C) => {
        if (i < 0) { const f = over(fg, under); worst = Math.min(worst, ratio(f, under)); return; }
        for (const c of stack[i]!) tryAll(i - 1, over(c, under));
      };
      tryAll(stack.length - 1, [255, 255, 255, 1]);
      const size = parseFloat(st.fontSize), bold = Number(st.fontWeight) >= 700;
      const body = fg[0] === ink[0] && fg[1] === ink[1] && fg[2] === ink[2];
      const need = body ? 7 : size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
      if (worst < need - 0.01) out.push(`${worst.toFixed(2)} < ${need}: "${n.textContent!.trim().slice(0, 40)}" (${el.className || el.tagName.toLowerCase()} in ${el.parentElement?.className || ''})`);
    }
    return out;
  }, root);
}

describe.skipIf(!PW)('calm control panel', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('the Inbox: at most five big numbers; tips on hover and keys; a source part opens Sources filtered; a job part filters the jobs', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page);
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=spend] [data-spk]', { timeout: 20_000 });
    const tiles = await page.$$eval('.ctl > .kpi', (xs) => xs.map((x) => x.getAttribute('data-kpi')));
    expect(tiles).toEqual(['needs', 'spend', 'pollers', 'sources', 'jobs']);
    // the pollers beside the spend: plain code's checks today at $0, by poller on hover
    expect(Number(await page.getAttribute('[data-kpi=pollers]', 'data-pollers-runs'))).toBeGreaterThan(0);
    expect(await page.textContent('[data-kpi=pollers] .kl')).toBe('Pollers today$0');
    await page.hover('[data-kpi=pollers] [data-poller-seg]');
    expect(await page.textContent('[data-kpi=pollers] .vtip.on')).toMatch(/^\d+ checks? by .+: \d+ read, no model call, \$0$/);
    // one row on a desktop
    const tops = await page.$$eval('.ctl > .kpi', (xs) => [...new Set(xs.map((x) => Math.round(x.getBoundingClientRect().top)))]);
    expect(tops.length).toBe(1);
    expect(await page.textContent('[data-kpi=spend] .kv')).toBe('$6.40of $10');
    // the spend line: the pointer over its first point shows that day's exact number, the arrow keys walk the days
    const spark = page.locator('[data-kpi=spend] .front svg[data-spk]');
    const box = (await spark.boundingBox())!;
    await page.mouse.move(box.x + 1, box.y + box.height / 2);
    await page.waitForSelector('[data-kpi=spend] .front [data-spk-tip].on');
    expect(await page.textContent('[data-kpi=spend] .front [data-spk-tip]')).toMatch(/ \$2\.10 of \$10$/);
    await page.mouse.move(0, 0);
    await page.waitForSelector('[data-kpi=spend] .front [data-spk-tip]:not(.on)', { state: 'attached' });
    await spark.focus();
    expect(await page.textContent('[data-kpi=spend] .front [data-spk-tip]')).toBe('Today $6.40 of $10');
    await page.keyboard.press('ArrowLeft');
    expect(await page.textContent('[data-kpi=spend] .front [data-spk-tip]')).toMatch(/ \$3\.80 of \$10$/);
    // sources: a part shows its count on hover; a click opens Sources (no filter there since 2026-12-22: every feed shows)
    const fail = page.locator('[data-sources-bar] [data-seg=failing]');
    expect(await fail.getAttribute('data-n')).toBe('1');
    await fail.hover();
    await page.waitForSelector('[data-kpi=sources] .vtip.on');
    expect(await page.textContent('[data-kpi=sources] .vtip.on')).toBe('1 failing');
    expect(await page.textContent('[data-kpi=sources] .kc')).toContain('1 failing · platform-jira');
    await fail.click();
    await page.waitForFunction(() => location.hash === '#connections?f=reads');
    await page.waitForSelector('#systems');
    expect(await page.locator('[data-feed-summary]').count()).toBe(0);
    expect(await page.$$eval('[data-feed]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-feed-state')))).toContain('failing');
    // every feed a poller reads says so: its checks today, at $0
    expect(await page.textContent('[data-feed$="/platform-jira"] [data-poller-zero]')).toMatch(/^poller · \d+ checks? · \$0$/);
    // the jobs: a part opens Inbox → Jobs filtered (failing and waiting ones wait on a person: Waits for you)
    await page.goto(`${w.url}/#inbox`);
    await page.waitForSelector('[data-jobs-bar] [data-job-seg=failing]');
    await page.click('[data-jobs-bar] [data-job-seg=failing]');
    await page.waitForFunction(() => location.hash === '#inbox/tasks');
    await page.waitForSelector('[data-jobs-f=you][aria-pressed=true]');
    expect(new Set(await page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.map((x) => x.getAttribute('data-jg'))))).toEqual(new Set(['you']));
    // "N need you →" is the whole first tile (the approval; knowledge is not counted)
    await page.goto(`${w.url}/#inbox`);
    await page.waitForSelector('[data-need-first]', { state: 'attached' });
    expect(await page.textContent('[data-need-first]')).toBe('1 needs you→');
    expect(errors).toEqual([]);
    await page.close();
  }, 90_000);

  it('Inbox → Jobs with 30 jobs: waits for you, then running, then done; the list scrolls inside its column on a desktop and keeps its place through a live redraw', async () => {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const page = await b.newPage({ viewport: { width, height } });
      await sample(page, 30);
      // the list beside the session (#inbox/tasks opens the expanded list until the person folds it)
      await page.addInitScript(() => { localStorage.setItem('dop-jobs-fold', '1'); localStorage.setItem('dop-jobs-p', '14d'); });
      await signIn(page, w.url, w.token, '#inbox/tasks');
      await page.waitForSelector('[data-jobs-list] [data-job-row]', { timeout: 20_000 });
      await page.click('[data-jobs-f=all]');
      await page.waitForSelector('[data-jobs-f=all][aria-pressed=true]');
      const list = page.locator('[data-jobs-list]');
      // all of them (the 30 samples and PLAT-7; Done over 14 days), grouped waits for you → running → done, newest first in each
      expect(await page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.length)).toBe(31);
      const order = await page.$$eval('[data-jobs-list] [data-job-row]', (xs) => xs.map((x) => x.getAttribute('data-jg')));
      const rank = { you: 0, running: 1, done: 2 } as Record<string, number>;
      expect(order.map((x) => rank[x!])).toEqual(order.map((x) => rank[x!]).slice().sort((a, c) => a - c));
      if (width > 760) {
        // read once the list is laid out (a live redraw may swap it right after the filter click)
        // (read in one go: the menu's counts come after the page now, so a live redraw may still swap the list here)
        await page.waitForFunction(() => { const e = document.querySelector('[data-jobs-list]'); return !!e && e.isConnected && e.clientHeight > 0 && e.scrollHeight > e.clientHeight * 1.5; }, null, { timeout: 10_000 });
        await list.evaluate((e) => { e.scrollTop = 400; });
        await page.waitForTimeout(100);
        const at = await list.evaluate((e) => e.scrollTop);
        await page.evaluate(() => (window as unknown as { refresh(live?: boolean): void }).refresh(true));
        await page.waitForTimeout(600);
        expect(Math.abs(await page.locator('[data-jobs-list]').evaluate((e) => e.scrollTop) - at)).toBeLessThan(4);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (SHOTS) await page.locator('[data-jobs]').screenshot({ path: join(SHOTS, `jobs-30-${width}.png`) });
      await page.close();
    }
  }, 120_000);

  it('a chart on Sources, All tasks and Knowledge; the pools of Workers; their tips; the theme choice; no sky by default; no Canvas (#canvas opens the Inbox)', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    await sample(page);
    await signIn(page, w.url, w.token, '#connections?f=reads');
    await page.waitForSelector('[data-sources-chart] [data-chart=sources-24h] .hit', { timeout: 20_000 });
    await page.focus('[data-chart=sources-24h] .hit[data-bucket="23"]');
    expect(await page.isVisible('[data-chart=sources-24h] .ctip.on')).toBe(true);
    // Settings → Infrastructure → Workers (Fleet is gone, owner 2026-12-26): the pool's card with CPU and memory per node
    await page.goto(`${w.url}/#settings/infrastructure/workers`);
    await page.waitForSelector('[data-pool=pool-a] [data-pool-node=worker-3]');
    expect(await page.textContent('[data-pool=pool-a] [data-pool-node=worker-3]')).toContain('CPU 3.80 of 4 cores');
    expect(await page.textContent('[data-pool=pool-a] [data-pool-node=worker-2]')).toContain('RAM 6.2 GiB of 8.0 GiB');
    await page.goto(`${w.url}/#knowledge`);
    // no tree in this profile: the Overview offers the templates; the learned chart is on the map once a tree exists
    await page.waitForSelector('[data-knowledge-tab]');
    await page.goto(`${w.url}/#settings/appearance`);
    await page.waitForSelector('[data-theme-choice=dark]');
    expect(await page.isChecked('[data-bg-choice=plain]')).toBe(true);
    expect(await page.evaluate(() => document.documentElement.dataset.bg)).toBe('plain');
    expect(await page.locator('[data-canvas-choice]').count()).toBe(0);
    // nothing chosen: haze (owner 2026-12-26), and Haze is the checked choice
    expect(await page.isChecked('[data-theme-choice=haze]')).toBe(true);
    expect(await page.evaluate(() => [document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor, getComputedStyle(document.body).fontFamily.split(',')[0]])).toEqual(['haze', 'rgb(183, 195, 197)', '"Golos Text"']);
    await page.check('[data-theme-choice=light]');
    await page.check('[data-theme-choice=dark]');
    expect(await page.evaluate(() => [document.documentElement.dataset.theme, localStorage.getItem('dop-theme'), getComputedStyle(document.body).backgroundColor])).toEqual(['dark', 'dark', 'rgb(71, 76, 82)']);
    await page.check('[data-theme-choice=light]');
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(228, 231, 234)');
    // the Canvas is gone (owner 2026-12-29): an old #canvas address lands on the Inbox; the menu has no Canvas
    await page.goto(`${w.url}/#canvas`);
    await page.waitForFunction(() => location.hash.startsWith('#inbox'));
    await page.waitForSelector('[data-istrip]');
    expect(await page.locator('[data-canvas], a[href="#canvas"]').count()).toBe(0);
    await page.close();
  }, 90_000);

  it('Sources: the 24-hour chart beside six flip tiles with sparklines; equal heights, the full width; numbers, tips, backs with the top five; two columns on a phone', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page);
    await signIn(page, w.url, w.token, '#connections?f=reads');
    await page.waitForSelector('[data-sources-chart] [data-kpi=src-read] [data-spk]', { timeout: 20_000 });
    const tiles = await page.$$eval('.srcctl > .kpi', (xs) => xs.map((x) => x.getAttribute('data-kpi')));
    expect(tiles).toEqual(['src-read', 'src-checks', 'src-settled', 'src-signal', 'src-health', 'src-errors']);
    // every tile but health has a sparkline of 24 hours; health has its states as a bar
    for (const k of ['read', 'checks', 'settled', 'signal', 'errors']) expect(await page.$$eval(`[data-kpi=src-${k}] .front svg[data-spk]`, (xs) => xs.length)).toBe(1);
    expect(await page.getAttribute('[data-kpi=src-health] [data-src-seg=failing]', 'data-n')).toBe('1');
    // the numbers: read, checks, settled = known/duplicate share, handed on, failed looks (the Jira poller failed three times)
    const n = async (k: string) => Number(await page.getAttribute(`[data-kpi=src-${k}]`, 'data-n'));
    const [read, checks, settled, signal, failed] = [await n('read'), await n('checks'), await n('settled'), await n('signal'), await n('errors')];
    expect(read).toBeGreaterThan(200);
    expect(checks).toBeGreaterThanOrEqual(60);
    expect(signal).toBeGreaterThanOrEqual(23);
    expect(failed).toBe(3);
    expect(await page.textContent('[data-kpi=src-settled] .kv')).toBe(`${Math.round((settled / read) * 100)}% of read`);
    expect(await page.textContent('[data-kpi=src-checks] .kl')).toBe('Poller checks$0');
    // the median of the feeds' median look times (300 ms for the operator), the next look and the last failure
    expect(await page.getAttribute('[data-kpi=src-errors]', 'data-median-ms')).toBe('300');
    expect(await page.textContent('[data-kpi=src-errors] .kc')).toMatch(/median look 300 ms · .*last \d+ h ago/);
    // a sparkline's tip: the hour and its number; the arrow keys walk the hours
    const spark = page.locator('[data-kpi=src-read] .front svg[data-spk]');
    await spark.focus();
    expect(await page.textContent('[data-kpi=src-read] .front [data-spk-tip]')).toMatch(/^\d\d:\d\d \d+ read$/);
    await page.keyboard.press('ArrowLeft');
    expect(await page.textContent('[data-kpi=src-read] .front [data-spk-tip]')).toMatch(/^\d\d:\d\d \d+ read$/);
    // the chart stacks tickets, operators and failed looks; its tip names each
    await page.focus('[data-chart=sources-24h] .hit[data-bucket="20"]');
    expect(await page.textContent('[data-chart=sources-24h] .ctip.on')).toMatch(/tickets and chats: \d+operators and alerts: \d+failed looks: \d+total: \d+/);
    // the layout: chart left, tiles 3 × 2 right, equal heights, the full width of the page's column
    const box = await page.evaluate(() => {
      const r = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      const tiles = [...document.querySelectorAll('.srcctl > .kpi')].map((x) => x.getBoundingClientRect());
      return { panel: r('.srcpanel'), chart: r('.srcpanel > .chart-card'), grid: r('.srcctl'), feeds: r('[data-blk=feeds], section.blk, [data-cn-systems]'), tops: [...new Set(tiles.map((t) => Math.round(t.top)))].length, hs: [...new Set(tiles.map((t) => Math.round(t.height)))] };
    });
    expect(box.tops).toBe(2);
    expect(box.hs.length).toBe(1);
    expect(Math.abs(box.chart.height - box.grid.height)).toBeLessThan(2);
    expect(Math.abs(box.panel.width - box.feeds.width)).toBeLessThan(2);
    expect(Math.abs(box.chart.left - box.panel.left)).toBeLessThan(1);
    expect(Math.abs(box.grid.right - box.panel.right)).toBeLessThan(1);
    // a back: the trend of 7 or 14 days and the top five feeds, each a link to how it is read
    await page.click('[data-kpi=src-read] [data-flip-btn=front]');
    await page.waitForSelector('[data-kpi=src-read][data-flipped=true] [data-fb-list=src-read]');
    const rows = await page.$$eval('[data-kpi=src-read] [data-fb-list=src-read] li a', (xs) => xs.map((a) => [a.textContent, a.getAttribute('href')]));
    expect(rows.length).toBe(3);
    expect(rows[0]![1]).toMatch(/^#connections\/pollers\//);
    expect(await page.$$eval('[data-kpi=src-read] [data-fb-days]', (xs) => xs.map((x) => x.textContent))).toEqual(['7 d', '14 d']);
    // the back fits the front's size (it scrolls inside, the row stays even)
    const hs = await page.$$eval('.srcctl > .kpi', (xs) => [...new Set(xs.map((x) => Math.round(x.getBoundingClientRect().height)))]);
    expect(hs.length).toBe(1);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-kpi=src-read][data-flipped=false]');
    // a phone: the chart on top, the tiles two by two, nothing wider than the screen
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const phone = await page.evaluate(() => {
      const tiles = [...document.querySelectorAll('.srcctl > .kpi')].map((x) => x.getBoundingClientRect());
      return { cols: [...new Set(tiles.map((t) => Math.round(t.left)))].length, rows: [...new Set(tiles.map((t) => Math.round(t.top)))].length, chartAbove: document.querySelector('.srcpanel > .chart-card')!.getBoundingClientRect().bottom <= tiles[0]!.top, wide: document.documentElement.scrollWidth };
    });
    expect(phone).toEqual({ cols: 2, rows: 3, chartAbove: true, wide: 390 });
    await page.evaluate(() => localStorage.removeItem('dop-flip'));
    expect(errors).toEqual([]);
    await page.close();
  }, 90_000);

  const PHONE_PAGES = [['inbox', '#inbox/needs', '[data-needs-top]'], ['sources', '#connections?f=reads', '#systems'], ['infra', '#settings/infrastructure/servers', '[data-infra-table=places]'],
    ['knowledge', '#knowledge', '[data-knowledge-tab]'], ['patterns', '#inbox/findings', '[data-fd-views]'], ['settings', '#settings', '[data-settings-tab]']] as const;

  it('the phone header: two rows that never lie over the title, the menu one line that scrolls, Stop one tap away, 320 to 430 px on every page', async () => {
    const page = await b.newPage({ viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page);
    await signIn(page, w.url, w.token);
    await needsTab(page);
    await page.waitForSelector('[data-needs-top]', { timeout: 20_000 });
    for (const width of [320, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      for (const [name, hash, ready] of PHONE_PAGES) {
        await page.goto(`${w.url}/${hash}`);
        await page.waitForSelector(ready, { timeout: 15_000 });
        // no tip open (a chart's tip may reach past the edge while it shows): the pointer away, nothing focused
        await page.mouse.move(0, 0);
        await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); scrollTo(0, 0); });
        const g = await page.evaluate(() => {
          const r = (e: Element | null) => (e ? e.getBoundingClientRect() : null);
          const top = r(document.querySelector('.top'))!, nav = document.querySelector('.top nav')!;
          const first = [...document.querySelectorAll('main > *')].find((e) => (e as HTMLElement).offsetHeight > 0) || null;
          const h1 = [...document.querySelectorAll('main h1')].find((e) => (e as HTMLElement).offsetHeight > 0) || null;
          const kill = r(document.querySelector('.top .killbtn'))!, um = r(document.querySelector('.top .um-btn'))!;
          const links = [...nav.querySelectorAll('a')].map((a) => a.getBoundingClientRect());
          const on = r(nav.querySelector('a.on'));
          return { top, h1: r(h1), first: r(first), kill, um, navTops: [...new Set(links.map((l) => Math.round(l.top)))].length, on, navBox: r(nav)!,
            hit: kill.width ? document.elementFromPoint(kill.left + kill.width / 2, kill.top + kill.height / 2)?.closest('.killbtn') !== null : false,
            sw: document.documentElement.scrollWidth, row1: [...new Set(['.top .brand', '.top .psw-btn', '.top .killbtn', '.top .um-btn'].map((s) => { const b = document.querySelector(s)!.getBoundingClientRect(); return Math.round(b.top + b.height / 2); }))],
            wide: [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5 && !e.closest('.top nav,[hidden]')).slice(0, 4).map((e) => `${e.tagName.toLowerCase()}.${e.className} ${Math.round(e.getBoundingClientRect().right)}`) };
        });
        const at = `${width} ${name}`;
        expect(g.h1 ?? g.first, at).not.toBeNull();
        expect((g.h1 ?? g.first)!.top, at).toBeGreaterThanOrEqual(g.top.bottom - 0.5);
        if (g.first) expect(g.first.top, at).toBeGreaterThanOrEqual(g.top.bottom - 0.5);
        // Stop and the user's menu (the theme is in it): on the first row, inside the screen, Stop on top of everything there
        for (const [k, x] of [['stop', g.kill], ['user', g.um]] as const) {
          expect(x.width, `${at} ${k}`).toBeGreaterThan(20);
          expect(x.right, `${at} ${k}`).toBeLessThanOrEqual(width);
          expect(x.bottom, `${at} ${k}`).toBeLessThanOrEqual(g.navBox.top + 0.5);
        }
        expect(g.hit, at).toBe(true);
        // the menu: one line, the current page inside the row; the page no wider than the screen
        expect(g.navTops, at).toBe(1);
        expect(g.on!.left, at).toBeGreaterThanOrEqual(g.navBox.left - 0.5);
        expect(g.on!.right, at).toBeLessThanOrEqual(g.navBox.right + 0.5);
        expect(g.sw, `${at}: ${g.wide.join(', ')}`).toBeLessThanOrEqual(width);
        // the first row is one row: the mark, the profile, Stop and the user share a middle line
        expect(Math.max(...g.row1) - Math.min(...g.row1), `${at}: ${g.row1.join(' ')}`).toBeLessThanOrEqual(2);
      }
    }
    // the row scrolls: at 320 px Settings is off to the right, so the right edge fades; on Settings the left one does
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto(`${w.url}/#inbox`);
    await needsTab(page);
    await page.waitForSelector('[data-needs-top]');
    expect(await page.evaluate(() => { const n = document.querySelector('.top nav')!; return [n.scrollWidth > n.clientWidth, n.classList.contains('fl'), n.classList.contains('fr')]; })).toEqual([true, false, true]);
    await page.click('.top nav a[href="#settings"]');
    await page.waitForSelector('[data-settings-tab]');
    expect(await page.evaluate(() => { const n = document.querySelector('.top nav')!; return [n.classList.contains('fl'), n.classList.contains('fr')]; })).toEqual([true, false]);
    // a desktop keeps its one row of 60 px
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${w.url}/#connections?f=reads`);
    await page.waitForSelector('#systems');
    expect(await page.evaluate(() => Math.round(document.querySelector('.top')!.getBoundingClientRect().height))).toBe(60);
    expect(errors).toEqual([]);
    await page.close();
  }, 180_000);

  it('the Items read chart: axis and legend text 12 px on the screen at 1024, 1440 and 1920', async () => {
    const page = await b.newPage({ viewport: { width: 1024, height: 900 } });
    await sample(page);
    await signIn(page, w.url, w.token, '#connections?f=reads');
    await page.waitForSelector('[data-chart=sources-24h] svg text', { timeout: 20_000 });
    const sizes: number[] = [];
    for (const width of [1024, 1440, 1920, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(250);
      const s = await page.evaluate(() => {
        const svg = document.querySelector('[data-chart=sources-24h] svg') as SVGSVGElement;
        const k = svg.getScreenCTM()!.a;
        const axis = [...svg.querySelectorAll('text')].map((t) => parseFloat(getComputedStyle(t).fontSize) * k);
        const legend = [...document.querySelectorAll('[data-chart=sources-24h] .legend span')].map((x) => parseFloat(getComputedStyle(x).fontSize));
        return { axis, legend, w: svg.getBoundingClientRect().width };
      });
      expect(s.axis.length).toBeGreaterThan(3);
      for (const x of s.axis) expect(Math.abs(x - 12), `${width}: ${x} on a ${Math.round(s.w)} px chart`).toBeLessThan(0.3);
      expect(s.legend.every((x) => x === 12)).toBe(true);
      sizes.push(s.w);
    }
    // the chart itself did change width
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeGreaterThan(100);
    await page.close();
  }, 90_000);

  it.runIf(!!SHOTS)('previews of the phone header: Inbox, Sources, Servers & clusters at 390 and 320 in dusk; Sources at 1920', async () => {
    const page = await b.newPage({ viewport: { width: 390, height: 844 } });
    await sample(page);
    await signIn(page, w.url, w.token);
    await needsTab(page);
    await page.waitForSelector('[data-needs-top]', { timeout: 20_000 });
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.removeItem('dop-flip'); });
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      for (const [name, hash, ready] of PHONE_PAGES.slice(0, 3)) {
        await page.goto(`${w.url}/${hash}`);
        await page.reload();
        await page.waitForSelector(ready, { timeout: 15_000 });
        await page.waitForTimeout(700);
        await page.screenshot({ path: join(SHOTS!, `phone-header-${name}-${width}-dusk.png`) });
      }
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(`${w.url}/#connections?f=reads`);
    await page.reload();
    await page.waitForSelector('[data-kpi=src-read] [data-spk]', { timeout: 15_000 });
    await page.waitForTimeout(900);
    await page.screenshot({ path: join(SHOTS!, 'phone-header-sources-1920-dusk.png') });
    await page.locator('.srcpanel').screenshot({ path: join(SHOTS!, 'phone-header-sources-panel-1920-dusk.png') });
    await page.close();
  }, 180_000);

  it.runIf(!!SHOTS)('previews of the Sources panel: 1440 and 390, dusk and day, a back turned (sample data)', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    await sample(page);
    await signIn(page, w.url, w.token, '#connections?f=reads');
    await page.waitForSelector('[data-kpi=src-read]', { timeout: 20_000 });
    for (const theme of ['dark', 'light']) {
      const t = theme === 'dark' ? 'dusk' : 'day';
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((x) => { localStorage.setItem('dop-theme', x); localStorage.removeItem('dop-flip'); localStorage.setItem('dop-feed-filter', 'all'); }, theme);
        await page.goto(`${w.url}/#connections?f=reads`);
        await page.reload();
        await page.waitForSelector('[data-kpi=src-read] [data-spk]', { timeout: 15_000 });
        await page.waitForTimeout(900);
        await page.screenshot({ path: join(SHOTS!, `sources-panel-${width}-${t}.png`), fullPage: width === 390 });
        await page.locator('.srcpanel').screenshot({ path: join(SHOTS!, `sources-panel-crop-${width}-${t}.png`) });
        await page.locator('[data-kpi=src-errors] .front svg[data-spk]').focus();
        await page.click('[data-kpi=src-read] [data-flip-btn=front]');
        await page.click('[data-kpi=src-health] [data-flip-btn=front]');
        await page.waitForTimeout(700);
        await page.locator('.srcpanel').screenshot({ path: join(SHOTS!, `sources-panel-back-${width}-${t}.png`) });
        await page.evaluate(() => localStorage.removeItem('dop-flip'));
      }
    }
    await page.close();
  }, 180_000);

  it('contrast: every text meets WCAG AA and body text 7:1 on every page, in haze, day and dusk, on a desktop and a phone', async () => {
    const found: string[] = [];
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
      await sample(page);
      await signIn(page, w.url, w.token);
      await page.waitForSelector('[data-kpi=spend]', { timeout: 20_000 });
      for (const theme of ['haze', 'light', 'dark', 'slate', 'night', 'neon', 'forest', 'plum', 'paper']) {
        await page.evaluate((t) => { localStorage.setItem('dop-theme', t); (window as any).applyTheme(t); }, theme);
        for (const [hash, ready] of [['#inbox/needs', '[data-needs-top]'], ['#connections?f=reads', '#systems'], ['#settings/infrastructure/servers', '[data-infra-table=places]'], ['#settings/infrastructure/workers', '[data-infra-pools]'], ['#inbox/tasks', '[data-jobs-list] [data-job-row]'], ['#inbox/tasks?view=timeline', '[data-jobs-timeline] [data-blk=today]'],
          ['#knowledge', '[data-knowledge-tab]'], ['#inbox/findings', '[data-fd-views]'], ['#settings', '[data-settings-tab]'], ['#settings/appearance', '[data-theme-choice]']] as const) {
          await page.goto(`${w.url}/${hash}`);
          await page.waitForSelector(ready, { timeout: 15_000 });
          await page.waitForTimeout(150);
          found.push(...(await contrastIssues(page)).map((x) => `${width} ${theme} ${hash}: ${x}`));
        }
      }
      await page.close();
    }
    expect([...new Set(found)]).toEqual([]);
  }, 600_000);

  it('skins: each of the six is chosen in Settings → Appearance, sets the base theme and data-skin, stays after a reload, and a base choice clears it', async () => {
    const skins: Record<string, string> = { slate: 'dark', night: 'dark', neon: 'dark', forest: 'dark', plum: 'dark', paper: 'haze' };
    const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    await sample(page);
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=spend]', { timeout: 20_000 });
    const look = () => page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.skin ?? null]);
    // Appearance… from the person's menu, as a person opens it
    const openSheet = async () => {
      await page.click('[data-user-menu] .um-btn');
      await page.click('[data-user-appearance]');
      await page.waitForSelector('dialog[data-appearance-sheet][open] [data-theme-choice]', { timeout: 15_000 });
    };
    for (const [id, base] of Object.entries(skins)) {
      await openSheet();
      await page.locator(`[data-theme-choice=${id}]`).check();
      expect(await look(), id).toEqual([base, id]);
      await page.reload();
      await page.waitForSelector('[data-user-menu] .um-btn', { timeout: 15_000 });
      expect(await look(), `${id} after reload`).toEqual([base, id]);
    }
    await openSheet();
    expect(await page.isChecked('[data-theme-choice=paper]')).toBe(true);
    await page.locator('[data-theme-choice=dark]').check();
    expect(await look()).toEqual(['dark', null]);
    // the four base choices as before the skins: data-theme haze|light|dark, never a skin
    for (const [id, theme] of [['haze', 'haze'], ['light', 'light'], ['dark', 'dark']] as const) {
      await page.locator(`[data-theme-choice=${id}]`).check();
      expect(await look(), id).toEqual([theme, null]);
    }
    for (const [scheme, theme] of [['dark', 'dark'], ['light', 'haze']] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.locator('[data-theme-choice=system]').check();
      // the computer's change while System is chosen follows at once (the radio is checked already the second time)
      await expect.poll(look, { message: `system ${scheme}`, timeout: 5_000 }).toEqual([theme, null]);
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => (window as any).applyTheme('pink'));
    expect(await look()).toEqual(['haze', null]);
    await page.evaluate(() => (window as any).applyTheme(null));
    expect(await look()).toEqual(['haze', null]);
    // the person's menu: Haze, Dusk, Day, System, and a skin only while it is the choice
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog[data-appearance-sheet]', { state: 'detached' });
    await page.click('[data-user-menu] .um-btn');
    expect(await page.$$eval('[data-user-panel] [data-um-theme]', (xs) => xs.map((x) => x.textContent))).toEqual(['Haze', 'Dusk', 'Day', 'System']);
    await page.keyboard.press('Escape');
    await openSheet();
    await page.locator('[data-theme-choice=forest]').check();
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog[data-appearance-sheet]', { state: 'detached' });
    await page.click('[data-user-menu] .um-btn');
    expect(await page.$$eval('[data-user-panel] [data-um-theme]', (xs) => xs.map((x) => [x.textContent, x.getAttribute('aria-checked')]))).toEqual([['Haze', 'false'], ['Dusk', 'false'], ['Day', 'false'], ['System', 'false'], ['Forest', 'true']]);
    // Dusk from the menu: the skin leaves it at once, the menu stays open
    await page.click('[data-user-panel] [data-um-theme=dark]');
    expect(await look()).toEqual(['dark', null]);
    expect(await page.$$eval('[data-user-panel] [data-um-theme]', (xs) => xs.map((x) => x.textContent))).toEqual(['Haze', 'Dusk', 'Day', 'System']);
    expect(await page.isVisible('[data-user-panel]')).toBe(true);
    await page.close();
  }, 120_000);

  it('skins on a phone: the Appearance theme row wraps inside the sheet at 390, nothing sideways', async () => {
    const page = await b.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    await sample(page);
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=spend]', { timeout: 20_000 });
    await page.goto(`${w.url}/#settings/appearance`);
    await page.waitForSelector('[data-ap-row=theme] [data-theme-choice]', { timeout: 15_000 });
    const fit = await page.evaluate(() => {
      const sheet = document.querySelector('[data-appearance-sheet]')!.getBoundingClientRect();
      const seg = document.querySelector('[data-ap-row=theme] .ap-seg')!;
      const labels = [...seg.querySelectorAll('label')].map((l) => l.getBoundingClientRect());
      return { rows: new Set(labels.map((r) => Math.round(r.top))).size, out: labels.filter((r) => r.right > sheet.right + 0.5 || r.left < sheet.left - 0.5).length, n: labels.length, wide: document.documentElement.scrollWidth > innerWidth + 1 };
    });
    expect(fit).toMatchObject({ n: 10, out: 0, wide: false });
    expect(fit.rows).toBeGreaterThan(1);
    await page.close();
  }, 60_000);

  it.runIf(!!SHOTS)('previews of the skins: the Inbox at 1440 and the Appearance theme row at 390 in each of the six', async () => {
    for (const id of ['haze', 'dark', 'light', 'slate', 'night', 'neon', 'forest', 'plum', 'paper']) {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      await page.addInitScript((t) => localStorage.setItem('dop-theme', t), id);
      await sample(page);
      await signIn(page, w.url, w.token);
      await page.waitForSelector('[data-kpi=spend] [data-spk]', { timeout: 20_000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(SHOTS!, `skin-${id}-inbox-1440.png`) });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${w.url}/#settings/appearance`);
      await page.waitForSelector('[data-ap-row=theme] [data-theme-choice]', { timeout: 15_000 });
      await page.waitForTimeout(300);
      await page.locator('[data-ap-row=theme]').screenshot({ path: join(SHOTS!, `skin-${id}-appearance-390.png`) });
      await page.close();
    }
  }, 300_000);

  it.runIf(!!SHOTS)('previews: Inbox, Sources, Servers & clusters, Knowledge, Settings at 1440 and 390, haze, day and dusk (sample data)', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    await sample(page, 12);
    // a small knowledge tree for the Knowledge preview
    await fetch(`${w.url}/api/templates/knowledge/apply`, { method: 'POST', headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'knowledge-small-company', inputs: { company: 'acme', companyTitle: 'ACME', team: 'platform', teamTitle: 'Platform team', service1: 'billing', repo1: 'acme/billing', service2: 'shop', repo2: 'acme/shop', facts: true } }) }).catch(() => null);
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=spend]', { timeout: 20_000 });
    const look = (theme: string) => (theme === 'dark' ? 'dusk' : theme === 'haze' ? 'haze' : 'light');
    for (const theme of ['haze', 'light', 'dark']) {
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
        for (const [name, hash, ready] of [['inbox', '#inbox/needs', '[data-needs-top]'], ['sources', '#connections?f=reads', '[data-sources-chart]'], ['servers', '#settings/infrastructure/servers', '[data-infra-table=places]'], ['knowledge', '#knowledge', '[data-knowledge-tab]'], ['knowledge-patterns', '#inbox/findings', '[data-fd-views]'], ['settings', '#settings', '[data-settings-tab]']] as const) {
          await page.goto(`${w.url}/${hash}`);
          await page.reload();
          await page.waitForSelector(ready, { timeout: 15_000 });
          await page.waitForTimeout(900);
          await page.screenshot({ path: join(SHOTS!, `${name}-${width}-${look(theme)}.png`), fullPage: width === 390 });
        }
      }
      // the Inbox with a tip open on the spend line and on the sources bar
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${w.url}/#inbox`);
      await page.reload();
      await page.waitForSelector('[data-kpi=spend] .front svg[data-spk]');
      const s = (await page.locator('[data-kpi=spend] .front svg[data-spk]').boundingBox())!;
      await page.mouse.move(s.x + s.width * 0.62, s.y + s.height / 2);
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(SHOTS!, `inbox-hover-1440-${look(theme)}.png`) });
    }
    await page.close();
  }, 300_000);
  it('haze is the default: a new browser opens in haze, also on a dark computer; "as the system says" follows the computer; a choice stays', async () => {
    for (const scheme of ['light', 'dark'] as const) {
      const c = await b.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
      const p = await c.newPage();
      await signIn(p, w.url, w.token);
      await p.waitForSelector('[data-kpi=needs]', { timeout: 20_000, state: 'attached' });
      expect(await p.evaluate(() => [document.documentElement.dataset.theme, localStorage.getItem('dop-theme'), getComputedStyle(document.body).backgroundColor]), scheme).toEqual(['haze', null, 'rgb(183, 195, 197)']);
      await c.close();
    }
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=needs]', { timeout: 20_000, state: 'attached' });
    // the main button is amber with the dark ink; links in the teal accent
    expect(await page.evaluate(() => {
      const btn = document.body.appendChild(Object.assign(document.createElement('button'), { className: 'btn pri', textContent: 'x' }));
      const a = document.body.appendChild(Object.assign(document.createElement('a'), { href: '#x', textContent: 'x' }));
      const r = [getComputedStyle(btn).backgroundColor, getComputedStyle(btn).color, getComputedStyle(a).color];
      btn.remove(); a.remove();
      return r;
    })).toEqual(['rgb(240, 199, 140)', 'rgb(19, 39, 46)', 'rgb(14, 74, 83)']);
    await page.goto(`${w.url}/#settings/appearance`);
    await page.check('[data-theme-choice=system]');
    expect(await page.evaluate(() => [document.documentElement.dataset.theme, localStorage.getItem('dop-theme')])).toEqual(['haze', 'system']);
    await page.reload();
    await page.waitForSelector('[data-theme-choice=system]:checked');
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('haze');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await page.waitForSelector('[data-theme-choice=system]:checked');
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await page.check('[data-theme-choice=dark]');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.reload();
    await page.waitForSelector('[data-theme-choice=dark]:checked');
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await page.check('[data-theme-choice=light]');
    await page.reload();
    await page.waitForSelector('[data-theme-choice=light]:checked');
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
    await ctx.close();
  }, 60_000);

  it('flip cards: a click, ↻, Enter, Space, f and Esc; each on its own; the hidden side inert; kept after a reload; a crossfade with reduced motion', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page);
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=spend] .front [data-spk]', { timeout: 20_000 });
    await page.evaluate(() => localStorage.removeItem('dop-flip'));
    await page.reload();
    await page.waitForSelector('[data-kpi=spend][data-flipped=false]', { timeout: 20_000 });
    const state = (k: string) => page.$eval(`[data-kpi=${k}]`, (e) => ({ flipped: e.getAttribute('data-flipped'), front: (e.querySelector('.face.front') as HTMLElement & { inert: boolean }).inert, back: (e.querySelector('.face.back') as HTMLElement & { inert: boolean }).inert,
      pressed: e.querySelector('[data-flip-btn=front]')!.getAttribute('aria-pressed'), expanded: e.querySelector('[data-flip-btn=front]')!.getAttribute('aria-expanded') }));
    expect(await state('spend')).toEqual({ flipped: 'false', front: false, back: true, pressed: 'false', expanded: 'false' });
    // a click on the tile (not on its chart) turns it; the back has the 7/14 day chart, the top tasks and "Open →"
    await page.click('[data-kpi=spend] .kl');
    await page.waitForSelector('[data-kpi=spend][data-flipped=true]');
    expect(await state('spend')).toEqual({ flipped: 'true', front: true, back: false, pressed: 'true', expanded: 'true' });
    await page.waitForTimeout(500);
    expect(await page.$eval('[data-kpi=spend] .flip-in', (e) => getComputedStyle(e).transform)).not.toBe('none');
    expect(await page.isVisible('[data-kpi=spend] .back [data-flip-open]')).toBe(true);
    expect(await page.getAttribute('[data-kpi=spend] .back [data-flip-open]', 'href')).toBe('#settings/finance/spend');
    expect(await page.getAttribute('[data-kpi=spend] [data-fb-chart]', 'data-days')).toBe('7');
    await page.click('[data-kpi=spend] [data-fb-days="14"]');
    expect(await page.getAttribute('[data-kpi=spend] [data-fb-chart]', 'data-days')).toBe('14');
    expect(await page.getAttribute('[data-kpi=spend][data-flipped=true]', 'data-kpi')).toBe('spend');   // a click inside the back does not turn it
    const bc = (await page.locator('[data-kpi=spend] .back svg[data-spk]').boundingBox())!;
    await page.mouse.move(bc.x + bc.width - 1, bc.y + bc.height / 2);
    expect(await page.textContent('[data-kpi=spend] .back .vtip.on')).toBe('Today $6.40');
    expect(await page.locator('[data-kpi=spend] [data-fb-list=spend] li').count()).toBeGreaterThan(0);
    // the others stay as they were
    expect((await state('jobs')).flipped).toBe('false');
    // Esc turns it back, the focus stays on the card
    await page.focus('[data-kpi=spend] [data-flip-btn=back]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-kpi=spend][data-flipped=false]');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-kpi'))).toBe('spend');
    // Enter and Space on a focused card, f anywhere inside it
    await page.focus('[data-kpi=jobs]');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-kpi=jobs][data-flipped=true]');
    await page.keyboard.press('f');
    await page.waitForSelector('[data-kpi=jobs][data-flipped=false]');
    await page.keyboard.press(' ');
    await page.waitForSelector('[data-kpi=jobs][data-flipped=true]');
    // the ↻ of the front turns it and moves the focus to the ↻ of the back
    await page.click('[data-kpi=sources] [data-flip-btn=front]');
    await page.waitForSelector('[data-kpi=sources][data-flipped=true]');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-flip-btn'))).toBe('back');
    expect(await page.textContent('[data-kpi=sources] [data-fb-list=sources]')).toContain('platform-jira');
    // kept for this person: after a reload the two are still turned, the rest is not
    await page.waitForFunction(() => /kpi:jobs/.test(localStorage.getItem('dop-flip') || ''));
    await page.reload();
    await page.waitForSelector('[data-kpi=jobs][data-flipped=true]', { timeout: 20_000 });
    expect((await state('sources')).flipped).toBe('true');
    expect((await state('spend')).flipped).toBe('false');
    expect((await state('jobs')).back).toBe(false);
    // the Needs you back: "N need you →" goes to the first item
    await page.click('[data-kpi=needs] [data-flip-btn=front]');
    await page.waitForSelector('[data-kpi=needs][data-flipped=true] [data-need-first]');
    expect(await page.textContent('[data-need-first]')).toBe('1 needs you→');
    expect(errors).toEqual([]);
    await page.evaluate(() => localStorage.removeItem('dop-flip'));
    await page.close();
    // reduced motion: no turn, a crossfade
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const rm = await ctx.newPage();
    await sample(rm);
    await signIn(rm, w.url, w.token);
    await rm.waitForSelector('[data-kpi=spend][data-flipped=false]', { timeout: 20_000 });
    await rm.click('[data-kpi=spend] .kl');
    await rm.waitForSelector('[data-kpi=spend][data-flipped=true]');
    await rm.waitForTimeout(400);
    expect(await rm.$eval('[data-kpi=spend]', (e) => [getComputedStyle(e.querySelector('.flip-in')!).transform, getComputedStyle(e.querySelector('.face.back')!).transform,
      getComputedStyle(e.querySelector('.face.back')!).opacity, getComputedStyle(e.querySelector('.face.front')!).opacity, getComputedStyle(e.querySelector('.face.front')!).visibility])).toEqual(['none', 'none', '1', '0', 'hidden']);
    await rm.evaluate(() => localStorage.removeItem('dop-flip'));
    await ctx.close();
  }, 120_000);

  it('contrast with the backs turned: Inbox, Servers & clusters, Sources and Knowledge tiles, day and dusk', async () => {
    const found: string[] = [];
    const page = await b.newPage({ viewport: { width: 1440, height: 1400 }, reducedMotion: 'reduce' });
    await sample(page);
    await sampleFleet(page);
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=spend]', { timeout: 20_000 });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => { localStorage.setItem('dop-theme', t); document.documentElement.dataset.theme = t; }, theme);
      for (const [hash, ready] of [['#inbox', '[data-kpi=spend]'], ['#settings/infrastructure/servers', '[data-infra-table=places] [data-place]'], ['#connections?f=reads', '[data-kpi=src-read]']] as const) {
        await page.goto(`${w.url}/${hash}`);
        await page.waitForSelector(ready, { timeout: 15_000 });
        await page.evaluate(() => document.querySelectorAll('.flip').forEach((e) => (e as HTMLElement & { flip(v: boolean): void }).flip(true)));
        await page.waitForTimeout(400);
        found.push(...(await contrastIssues(page)).map((x) => `${theme} ${hash} backs: ${x}`));
        await page.evaluate(() => document.querySelectorAll('.flip').forEach((e) => (e as HTMLElement & { flip(v: boolean): void }).flip(false)));
      }
    }
    await page.evaluate(() => localStorage.removeItem('dop-flip'));
    await page.close();
    expect([...new Set(found)]).toEqual([]);
  }, 120_000);

  it.runIf(!!SHOTS)('previews of the Dusk Overview: Inbox front, back and mid-turn, Servers & clusters, Workers, Sources; 1440 and 390; dusk and day', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    await sample(page, 12);
    await sampleFleet(page);
    await signIn(page, w.url, w.token);
    await page.waitForSelector('[data-kpi=spend]', { timeout: 20_000 });
    for (const theme of ['dark', 'light']) {
      const t = theme === 'dark' ? 'dusk' : 'day';
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((x) => { localStorage.setItem('dop-theme', x); localStorage.removeItem('dop-flip'); }, theme);
        await page.goto(`${w.url}/#inbox`);
        await page.reload();
        await needsTab(page);
        await page.waitForSelector('[data-needs-top]', { timeout: 15_000 });
        await page.waitForTimeout(900);
        await page.screenshot({ path: join(SHOTS!, `inbox-front-${width}-${t}.png`), fullPage: width === 390 });
        // mid-turn: the spend tile a fifth of a second into its turn
        await page.click('[data-kpi=spend] [data-flip-btn=front]');
        await page.waitForTimeout(190);
        await page.locator('.ctl').screenshot({ path: join(SHOTS!, `inbox-midflip-${width}-${t}.png`) });
        await page.evaluate(() => document.querySelectorAll('.ctl .flip').forEach((e) => (e as HTMLElement & { flip(v: boolean): void }).flip(true)));
        await page.waitForTimeout(700);
        await page.screenshot({ path: join(SHOTS!, `inbox-back-${width}-${t}.png`), fullPage: width === 390 });
        await page.evaluate(() => localStorage.removeItem('dop-flip'));
        for (const [name, hash, ready] of [['servers', '#settings/infrastructure/servers', '[data-infra-table=places] [data-place]'], ['sources', '#connections?f=reads', '[data-sources-chart]']] as const) {
          await page.goto(`${w.url}/${hash}`);
          await page.reload();
          await page.waitForSelector(ready, { timeout: 15_000 });
          await page.waitForTimeout(900);
          await page.screenshot({ path: join(SHOTS!, `${name}-${width}-${t}.png`), fullPage: true });
        }
        await page.goto(`${w.url}/#settings/infrastructure/workers`);
        await page.reload();
        await page.waitForSelector('[data-pool=dop-workers]');
        await page.waitForTimeout(500);
        await page.screenshot({ path: join(SHOTS!, `workers-${width}-${t}.png`), fullPage: true });
      }
    }
    await page.close();
  }, 300_000);

  it('Approve shows what core did since, step by step from the task; Reject asks why first', async () => {
    const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
    await signIn(page, w.url, w.token);
    await needsTab(page);
    await page.waitForSelector('[data-approve^="PLAT-7/"]', { timeout: 20_000 });
    await page.click('[data-reject]');
    expect(await page.isVisible('[data-reject-why]')).toBe(true);
    expect(await page.isDisabled('[data-reject-confirm]')).toBe(true);
    await page.click('[data-reject-cancel]');
    await page.click('[data-approve^="PLAT-7/"]');
    await page.waitForSelector('[data-approved^="PLAT-7/"] [data-approved-steps] li[data-step-state^="task:"]', { timeout: 15_000 });
    const states = await page.$$eval('[data-approved^="PLAT-7/"] [data-approved-steps] li', (xs) => xs.map((x) => x.getAttribute('data-step-state')));
    expect(states[0]).toBe('approved');
    expect(states.at(-1)).toMatch(/^task:/);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'after-approve-1440-light.png') });
    await page.close();
  }, 60_000);
});
