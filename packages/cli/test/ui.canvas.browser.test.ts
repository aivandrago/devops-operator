/**
 * The Canvas (SPEC §11.4) in a real browser: the start page where DOP_CANVAS turns it on, pan and zoom (mouse, wheel,
 * keys), Tab through the pins, the approve flow in a pin (Approve; Reject asks why), Freeze world (a reason, then hold),
 * the search, the inspector with what is known, the list for screen readers, the phone's bottom sheet, the per-person
 * switch in Settings → Appearance, and a frame-time check with 200 services. Everything but the sign-in and /api/me
 * is SAMPLE data (made up below, routed in the browser); one test runs on a real, empty profile.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps the previews (1440 and 390, light and dark).
 */
import { mkdtempSync } from 'node:fs';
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

const MIN = 60e3;
const now = Date.now();
const zero = { confirmed: 0, proposed: 0, chunks: 0 };
/** SAMPLE: a made-up company of `n` services in teams of up to six. */
function sample(n = 34) {
  const depts = [['eng', 'Engineering'], ['data', 'Data'], ['ops', 'Operations']];
  const teams = [['platform', 'Platform', 'eng'], ['payments', 'Payments', 'eng'], ['storefront', 'Storefront', 'eng'], ['search', 'Search', 'data'], ['analytics', 'Analytics', 'data'], ['sre', 'SRE', 'ops'], ['identity', 'Identity', 'eng'], ['growth', 'Growth', 'eng']];
  const names = ['api', 'auth', 'edge', 'redis', 'billing', 'queue', 'billing-db', 'ledger', 'shop', 'search', 'catalog', 'cart', 'indexer', 'ranker', 'events', 'warehouse', 'dashboards', 'etl', 'alerts', 'dns', 'certs', 'backup', 'sso', 'users', 'tokens', 'mailer', 'promo', 'ab-tests', 'notify', 'images', 'cdn', 'gateway', 'scheduler', 'metrics'];
  const nodes: object[] = [{ id: 'company:acme', kind: 'company', name: 'acme', title: 'Acme', parent: null, total: zero }];
  for (const [id, t] of depts) nodes.push({ id: `department:${id}`, kind: 'department', name: id, title: t, parent: 'company:acme', total: zero });
  for (const [id, t, d] of teams) nodes.push({ id: `team:${id}`, kind: 'team', name: id, title: t, parent: `department:${d}`, total: zero });
  for (let i = 0; i < n; i++) {
    const name = i < names.length ? names[i]! : `svc-${i}`;
    const team = teams[Math.min(teams.length - 1, Math.floor(i / (n / teams.length)))]![0]!;
    const owners = name === 'billing' ? ['anna'] : name === 'api' ? ['bob', 'carol'] : name === 'search' ? ['dana'] : undefined;
    nodes.push({ id: `service:${name}`, kind: 'service', name, title: name, parent: `team:${team}`, team, ...(owners ? { owners } : {}), total: { confirmed: (i * 7) % 11, proposed: i % 5 === 0 ? 1 : 0, chunks: 3 },
      dependsOn: name === 'billing' ? [{ name: 'billing-db', known: true }, { name: 'queue', known: true }] : name === 'shop' ? [{ name: 'search', known: true }] : [], used: { calls7: i % 3, tasks30: i % 4 }, top: [] });
  }
  const approvals = [
    { task: 'OPS-142', step: 'rollback', title: 'Roll back billing v4.13.0 to v4.12.3', tier: 'W1', env: 'prod-eu', since: now - 3 * MIN, does: 'kubectl rollout undo deploy/billing', change: { action: 'update', diff: ['- PAYMENT_TIMEOUT=30s', '+ PAYMENT_TIMEOUT=3s'] }, requester: 'agent', fourEyes: true },
    { task: 'OPS-139', step: 'scale', title: 'Scale api 6 to 9 replicas', tier: 'W1', env: 'prod-us', since: now - 11 * MIN, does: 'HPA min 6 → 9' },
    { task: 'OPS-120', step: 'renew', title: 'Renew TLS certificate shop.example', tier: 'W2', env: 'prod-eu', since: now - 60 * MIN },
  ];
  const blocked = [{ task: 'OPS-118', step: 'reindex', title: 'Reindex search', reason: 'the index is locked', since: now - 30 * MIN, retry: true, fix: 'Unlock the index, then retry.' }];
  const svcOf: Record<string, string> = { 'OPS-142': 'billing', 'OPS-139': 'api', 'OPS-120': 'shop', 'OPS-118': 'search', 'OPS-150': 'billing', 'OPS-151': 'search' };
  const inbox = {
    approvals, blocked, asks: [], answeredAutomatically: [],
    outbox: [{ id: 1, kind: 'reply', target: 'slack', task: 'OPS-151', title: 'Reindex search', text: 'The search index is back; nothing was lost.', where: { label: '#search' }, versions: [{ source: 'model', at: now }], lang: 'en', source: 'model', created: now - 2 * MIN, facts: {}, status: 'draft', blocked: null }], config: [], profiles: 0, sshCommands: [], issues: [], sql: [], killed: null as null | { reason: string },
    decisions: [{ id: 4, title: 'Which namespaces may change', question: 'Which namespaces may dop change by itself?', urgency: 'high', created: now - 20 * MIN, status: 'open', you: true, allowText: true,
      options: [{ id: 'staging', label: 'Only staging', recommended: true }, { id: 'all', label: 'All of them' }], mayAnswer: [], tags: ['payments'], product: 'billing', createdBy: 'mcp:coordinator', history: [] }], decisionsOthers: 0, decided: [{ id: 3, title: 'Keep kagent for now', status: 'answered', answer: { label: 'Keep' } }],
    work: { active: [{ id: 7, title: 'Canvas view', status: 'running', kind: 'feature', product: 'dop', repo: 'acme/shop', progress: 'layout done', links: [] }, { id: 8, title: 'Bump shop dependencies', status: 'waiting-ci', kind: 'fix', product: 'shop', links: [] }],
      ended: [{ id: 6, title: 'Backup billing-db', status: 'done', progress: 'restored in 4 min', links: [] }] },
  };
  const fleet = { workers: [{ task: 'OPS-150', title: 'Investigate billing 5xx', state: 'Executing', agent: 'triage', since: now - 5 * MIN }, { task: 'OPS-151', title: 'Reindex search', state: 'Executing', agent: 'reindex', since: now - 9 * MIN }, { task: 'OPS-152', title: 'Weekly cost report', state: 'Executing', agent: 'cost', since: now - MIN }],
    operators: [], watches: [], counts: {}, wip: 4, tokens: 1200, spend: { day: 1, budget: 10 }, autonomy: null };
  const clusters = { clusters: [
    { name: 'own', title: 'prod-eu', state: 'attention', read: true, nodes: Array.from({ length: 8 }, (_, i) => ({ name: `eu-node-${i + 1}`, state: i === 3 ? 'symptom' : 'ok' })) },
    { name: 'prod-us', title: 'prod-us', state: 'ok', read: true, nodes: Array.from({ length: 6 }, (_, i) => ({ name: `us-node-${i + 1}`, state: 'ok' })) },
    { name: 'staging', title: 'staging', state: 'unread', read: false, why: 'not read yet', nodes: [] }] };
  const workers = { workers: [], pools: [{ name: 'worker-pool', link: { ok: true, ms: 4 }, capacity: { accept: true, reason: 'idle' }, used: 1, max: 2, nodes: [{ name: 'worker-1', ready: true }, { name: 'worker-2', ready: true }], pods: [] }] };
  const ops = { operators: [['github', 'Intake', 'github', true], ['k8s-prod-eu', 'Source', 'skt', true], ['k8s-prod-us', 'Source', 'skt', true], ['prometheus', 'Source', 'alertmanager', true], ['pagerduty', 'Intake', 'pagerduty', true], ['slack', 'Intake', 'slack', true], ['jira', 'Intake', 'jira', true], ['aws', 'Source', 'subnet', false]]
    .map(([name, kind, type, enabled]) => ({ name, kind, type, enabled, shared: false, waiting: [] })) };
  const comp = (id: string, ok: boolean, ago = MIN) => ({ id, on: true, everyMs: 60e3, last: { at: now - ago, ok } });
  const pollers = { components: [comp('intake:github', true), comp('source:k8s-prod-eu', true), comp('source:k8s-prod-us', true), comp('source:prometheus', true, 50 * MIN), comp('intake:pagerduty', true), comp('slack:slack', true), comp('intake:jira', false)] };
  return { map: { nodes, edges: [], waiting: 2, at: now }, inbox, fleet, clusters, workers, ops, pollers, svcOf };
}

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-canvas-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', 'none'];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  process.env.DOP_CANVAS = 'acme';
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  delete process.env.DOP_CANVAS;
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

/** Routes the canvas's reads to SAMPLE data; POSTs are recorded and answered. */
async function fake(page: Page, d = sample()) {
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const gets: string[] = [];
  const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route(/\/api\/(?!me$|session$|events$|profiles$)/, async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (route.request().method() !== 'GET') {
      const body = JSON.parse(route.request().postData() || '{}');
      posts.push({ path: p, body });
      if (p === '/api/kill') { d.inbox.killed = body.on ? { reason: body.reason } : null; return route.fulfill(json({ killed: d.inbox.killed })); }
      return route.fulfill(json({ ok: true }));
    }
    gets.push(`${p}${u.search}`);
    if (p === '/api/usage/services') {
      const days = Number(u.searchParams.get('days'));
      const k = days === 30 ? 20 : 1;
      const services = [['billing', 12.5], ['search', 1.2], ['api', 0.3], ['shop', 0.04]].map(([service, usd]) => ({ service, usd: (usd as number) * k, tokens: Math.round((usd as number) * k * 1e5), tasks: 2 }));
      return route.fulfill(json({ days, from: now, source: 'tokens', total: { usd: 14.44 * k, tokens: 1e6 }, unassigned: { usd: 0.4 * k, tokens: 4e4 }, services }));
    }
    if (p === '/api/chat') return route.fulfill(json({ agent: { name: 'cluster-chat' }, chats: [{ id: 'c-1', context: 'task:OPS-142', group: 'tasks', label: 'OPS-142', title: 'Roll back billing', href: '#task/OPS-142', at: now - MIN, tags: [] }], topics: [], counts: {} }));
    if (p === '/api/chat/about') return route.fulfill(json({ id: null, label: u.searchParams.get('context')!.slice(5), href: `#task/${u.searchParams.get('context')!.slice(5)}`, tags: [] }));
    if (p === '/api/knowledge/map') return route.fulfill(json(d.map));
    if (p === '/api/knowledge/waiting') return route.fulfill(json({ proposed: 2 }));
    if (p === '/api/knowledge/task-service') { const t = u.searchParams.get('task')!; return route.fulfill(json({ service: d.svcOf[t] ?? null, candidates: [] })); }
    if (p.startsWith('/api/knowledge/services/')) {
      const name = decodeURIComponent(p.split('/').pop()!);
      return route.fulfill(json({ name, facts: [{ id: 1, text: `${name} is deployed by Argo CD from the main branch`, status: 'confirmed', source: { kind: 'person' } }, { id: 2, text: `${name} pages the on-call team after 5 minutes of 5xx`, status: 'confirmed', source: { kind: 'learned' } }, { id: 3, text: 'draft', status: 'proposed', source: { kind: 'learned' } }] }));
    }
    if (p === '/api/knowledge/learned') return route.fulfill(json({ recent: [{ kind: 'edge', node: 'service:billing', title: 'billing calls queue', status: 'accepted' }], review: [] }));
    if (p === '/api/inbox') return route.fulfill(json(d.inbox));
    if (p === '/api/fleet') return route.fulfill(json(d.fleet));
    if (p === '/api/fleet/clusters') return route.fulfill(json(d.clusters));
    if (p === '/api/workers') return route.fulfill(json(d.workers));
    if (p === '/api/settings/operators') return route.fulfill(json(d.ops));
    if (p === '/api/pollers') return route.fulfill(json(d.pollers));
    if (p === '/api/costs') return route.fulfill(json(infra.now ?? { kind: 'infra', present: false, currencies: [], clusters: [], services: [] }));
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not in the sample"}' });
  });
  return { posts, gets, d };
}

/** GET /api/costs (FinOps Operator): nothing priced unless a test sets it. */
const infra: { now: unknown } = { now: null };
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };
async function signIn(page: Page, url: string, token: string) {
  await page.goto(`${url}/`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
}
const cam = (page: Page) => page.evaluate(() => (window as unknown as { dopCanvas: { camera(): { x: number; y: number; z: number } } }).dopCanvas.camera());
const settle = (page: Page) => page.waitForTimeout(250);


/**
 * Text contrast by computed style (WCAG 2): every visible text of the Canvas against what is behind it, its own and its
 * ancestors' backgrounds composited (a gradient counts by its worst colour). Large text (24 px, or 18.66 px bold) needs
 * 3:1, the rest 4.5:1. Hidden, screen-reader-only, faded (opacity) and disabled text is skipped, as WCAG does.
 */
async function contrastIssues(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    type C = [number, number, number, number];
    const cvs = document.createElement('canvas'); cvs.width = cvs.height = 1;
    const cx = cvs.getContext('2d', { willReadFrequently: true })!;
    // any CSS colour (rgb(), color(srgb …), oklab …) through the canvas, which speaks them all
    const rgba = (c: string): C => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const colours = (img: string) => (img.match(/(rgba?|color|oklab|oklch|lab|lch|hsla?)\([^()]*(\([^()]*\)[^()]*)*\)|#[0-9a-f]{3,8}/gi) || []).map(rgba);
    const over = (top: C, under: C): C => { const a = top[3] + under[3] * (1 - top[3]); if (!a) return [0, 0, 0, 0]; return [0, 1, 2].map((i) => (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a).concat(a) as C; };
    const lum = (c: C) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a: C, b: C) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    const out: string[] = [];
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(document.querySelector('[data-canvas]')!, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent!.trim() || seen.has(el)) continue;
      seen.add(el);
      if (el.closest('.cv-list.sr,.vh,[hidden],.cv-wires,svg,:disabled,[aria-disabled=true]')) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      let faded = false;
      for (let e: Element | null = el; e; e = e.parentElement) { const st = getComputedStyle(e); if (Number(st.opacity) < 0.99 || st.visibility !== 'visible' || st.display === 'none') { faded = true; break; } }
      if (faded) continue;
      const st = getComputedStyle(el);
      // what is behind: the layers from the element up to the first opaque one (each gradient stop tried, the worst kept)
      const stack: C[][] = [];
      for (let e: Element | null = el; e; e = e.parentElement) {
        const s2 = getComputedStyle(e);
        const layer: C[] = [];
        // a repeated pattern (the map's dot grid: 1 px dots every 24 px) is texture, not what the text stands on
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
      const need = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
      if (worst < need - 0.01) out.push(`${worst.toFixed(2)} < ${need}: "${n.textContent!.trim().slice(0, 40)}" (${el.className || el.tagName.toLowerCase()} in ${el.parentElement?.className || ''})`);
    }
    return out;
  });
}

describe.skipIf(!PW)('canvas', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  });
  afterAll(async () => { await b?.close(); await w?.stop(); });

  async function open(o: { width?: number; height?: number; dark?: boolean; reduced?: boolean; d?: ReturnType<typeof sample> } = {}) {
    const ctx = await b.newContext({ viewport: { width: o.width ?? 1440, height: o.height ?? 900 }, colorScheme: o.dark ? 'dark' : 'light', reducedMotion: o.reduced ? 'reduce' : 'no-preference', hasTouch: (o.width ?? 1440) < 500 });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const f = await fake(page, o.d);
    await signIn(page, w.url, w.anna);
    try { await page.waitForSelector('[data-canvas] .cv-pin', { timeout: 15_000 }); } catch (e) { throw new Error(`no canvas: ${errors.join(' | ') || (e as Error).message}`); }
    await settle(page);
    return { page, errors, ...f, close: () => ctx.close() };
  }

  it('the start page where DOP_CANVAS says so: districts, buildings, areas, pipes, pins, cursors; pan and zoom by mouse, wheel and keys', async () => {
    for (const dark of [false, true]) {
      const { page, errors, close } = await open({ dark });
      expect(new URL(page.url()).hash).toBe('');
      expect(await page.locator('.cv-dist').count()).toBe(8);
      expect(await page.locator('.cv-bld').count()).toBe(34);
      expect(await page.locator('.cv-area').count()).toBe(4); // three clusters and the worker pool
      expect(await page.locator('.cv-src').count()).toBe(8);
      expect(await page.locator('.cv-src.crit').getAttribute('data-source')).toBe('jira');
      expect(await page.locator('.cv-pin').count()).toBe(6);
      // numbered as in the Inbox's Needs you: the decision, approvals oldest first, the blocked job, the message to send
      expect(await page.locator('.cv-pin').evaluateAll((ps) => ps.map((p) => `${p.getAttribute('data-n')}:${p.getAttribute('data-pin')}`))).toEqual(['1:d:4', '2:a:OPS-120/renew', '3:a:OPS-139/scale', '4:a:OPS-142/rollback', '5:b:OPS-118/reindex', '6:o:1']);
      // the pin sits on billing
      const pin = (await page.locator('[data-pin="a:OPS-142/rollback"]').boundingBox())!, bil = (await page.locator('[data-svc=billing]').boundingBox())!;
      expect(Math.abs(pin.x - (bil.x + bil.width)) < 60 && Math.abs(pin.y + pin.height - bil.y) < 30).toBe(true);
      expect(await page.locator('.cv-cur').count()).toBe(5); // three jobs, two pieces of work
      expect(await page.locator('[data-cv-elsewhere]').count()).toBe(0); // every kind is a pin now
      await shot(page, `canvas-1440-${dark ? 'dark' : 'light'}`);
      if (!dark) {
        const c0 = await cam(page);
        await page.mouse.move(700, 450); await page.mouse.down(); await page.mouse.move(800, 500, { steps: 5 }); await page.mouse.up();
        const c1 = await cam(page);
        expect(c1.x - c0.x).toBeCloseTo(100, 0); expect(c1.y - c0.y).toBeCloseTo(50, 0);
        await page.keyboard.down('Control'); await page.mouse.wheel(0, -200); await page.keyboard.up('Control');
        await settle(page);
        expect((await cam(page)).z).toBeGreaterThan(c1.z);
        await page.focus('.cv-stage');
        const c2 = await cam(page);
        await page.keyboard.press('ArrowLeft'); await settle(page);
        expect((await cam(page)).x).toBeCloseTo(c2.x + 60, 0);
        await page.keyboard.press('-'); await settle(page);
        expect((await cam(page)).z).toBeLessThan(c2.z);
        await page.keyboard.press('+'); await page.keyboard.press('+'); await settle(page);
        // the first view is readable (75 % around the first pin); 0 fits everything, smaller
        expect(c0.z).toBeCloseTo(0.75, 2);
        await page.keyboard.press('0'); await page.waitForTimeout(600);
        const fitZ = (await cam(page)).z;
        expect(fitZ).toBeLessThan(0.7);
        await page.keyboard.press('+'); await page.keyboard.press('0'); await page.waitForTimeout(600);
        expect((await cam(page)).z).toBeCloseTo(fitZ, 3);
        // semantic zoom: far shows the districts' heat
        for (let i = 0; i < 6; i++) await page.keyboard.press('-');
        await settle(page);
        expect(await page.getAttribute('[data-canvas]', 'data-level')).toBe('far');
        await shot(page, 'canvas-1440-far');
        await page.keyboard.press('0'); await page.waitForTimeout(600);
        // the minimap moves the view
        const m = (await page.locator('.cv-mini svg').boundingBox())!;
        const c3 = await cam(page);
        await page.mouse.click(m.x + m.width * 0.85, m.y + m.height * 0.85); await page.waitForTimeout(600);
        expect((await cam(page)).x).not.toBeCloseTo(c3.x, 0);
      }
      expect(errors).toEqual([]);
      await close();
    }
  }, 120_000);

  it('Tab reaches the pins; Enter and 1-9 open them; Approve posts the step; Reject asks why first', async () => {
    const { page, errors, posts, close } = await open();
    await page.focus('.cv-stage');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-pin'))).toBe('d:4');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-pin'))).toBe('a:OPS-120/renew');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-pin'))).toBe('a:OPS-139/scale');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.cv-bubble [data-cv-approve]');
    expect(await page.textContent('.cv-bubble h3')).toBe('Approve the step “scale”');
    await page.keyboard.press('Escape');
    expect(await page.locator('.cv-bubble').count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-pin'))).toBe('a:OPS-139/scale');
    await page.focus('.cv-stage');
    await page.keyboard.press('4');
    await page.waitForSelector('.cv-bubble .diff');
    expect(await page.textContent('.cv-bubble h3')).toBe('Approve the step “rollback”');
    expect(await page.textContent('.cv-bubble .diff')).toContain('PAYMENT_TIMEOUT=3s');
    await page.waitForTimeout(500);
    await shot(page, 'canvas-1440-pin');
    await page.click('.cv-bubble [data-cv-approve]');
    await expect.poll(() => posts.find((x) => x.path === '/api/tasks/OPS-142/approve')?.body).toEqual({ step: 'rollback' });
    // the second pin from the rail: Reject needs a reason
    await page.click('[data-att="a:OPS-139/scale"]');
    await page.click('.cv-bubble [data-reject]');
    expect(await page.isDisabled('.cv-bubble [data-reject-confirm]')).toBe(true);
    await page.fill('.cv-bubble [data-reject-why]', 'not during the sale');
    await page.click('.cv-bubble [data-reject-confirm]');
    await expect.poll(() => posts.find((x) => x.path === '/api/tasks/OPS-139/reject')?.body).toEqual({ step: 'scale', comment: 'not during the sale' });
    // the blocked job offers Retry
    await page.focus('.cv-stage');
    await page.keyboard.press('5');
    await page.click('.cv-bubble [data-cv-retry]');
    await expect.poll(() => posts.some((x) => x.path === '/api/tasks/OPS-118/retry')).toBe(true);
    expect(errors).toEqual([]);
    await close();
  }, 60_000);

  it('search (Ctrl/Cmd-K) jumps to a service; the inspector shows what is known, learned facts marked', async () => {
    const { page, errors, close } = await open({ dark: true });
    await page.focus('.cv-stage');
    await page.keyboard.press('Control+k');
    await page.waitForSelector('[data-cv-palette] input');
    await page.keyboard.type('billing-db');
    expect(await page.textContent('[data-cv-palette] li.sel')).toContain('billing-db');
    await page.keyboard.press('ArrowUp');
    await page.fill('[data-cv-palette] input', 'billing');
    await page.keyboard.press('Enter');
    try { await page.waitForSelector('[data-cv-inspector="svc:billing"] [data-cv-facts=billing]', { timeout: 8000 }); } catch { throw new Error(`no inspector: ${errors.join(' | ')} :: ${await page.evaluate(() => document.querySelector('.cv-rail')?.outerHTML.slice(0, 1500))}`); }
    expect(await page.textContent('[data-cv-inspector] h2')).toBe('billing');
    expect(await page.locator('.cv-rail [data-cv-facts=billing] li').count()).toBe(2);
    expect(await page.textContent('.cv-rail [data-cv-facts=billing]')).toContain('learned');
    expect(await page.textContent('.cv-rail [data-cv-learned=billing]')).toContain('billing calls queue');
    expect(await page.getAttribute('.cv-rail [data-cv-open=service]', 'href')).toBe('#knowledge/service/billing');
    expect(await page.getAttribute('[data-svc=billing]', 'class')).toContain('sel');
    await shot(page, 'canvas-1440-inspector-dark');
    await page.click('[data-cv-back]');
    expect(await page.locator('[data-cv-inspector]').count()).toBe(0);
    expect(errors).toEqual([]);
    await close();
  }, 60_000);

  it('Freeze world: a reason, then a 1.5 s hold (keyboard), turns the kill switch on; holding Thaw turns it off', async () => {
    const { page, errors, posts, close } = await open();
    await page.click('[data-cv-freeze]');
    expect(await page.isDisabled('[data-cv-freeze-hold]')).toBe(true);
    await page.fill('[data-cv-freeze-pop] textarea', 'billing incident');
    await page.focus('[data-cv-freeze-hold]');
    await page.keyboard.down('Space'); await page.waitForTimeout(400); await page.keyboard.up('Space');
    expect(posts.some((x) => x.path === '/api/kill')).toBe(false); // let go too early: nothing happens
    await page.keyboard.down('Space'); await page.waitForTimeout(1800); await page.keyboard.up('Space');
    await expect.poll(() => posts.find((x) => x.path === '/api/kill')?.body).toEqual({ on: true, reason: 'billing incident' });
    await page.waitForSelector('[data-canvas][data-frozen=true] [data-killed]');
    expect(await page.textContent('[data-killed]')).toContain('billing incident');
    await shot(page, 'canvas-1440-frozen');
    const thaw = (await page.locator('.cv-tools [data-cv-thaw]').boundingBox())!;
    await page.mouse.move(thaw.x + 10, thaw.y + 10); await page.mouse.down(); await page.waitForTimeout(1800); await page.mouse.up();
    await expect.poll(() => posts.filter((x) => x.path === '/api/kill').length).toBe(2);
    expect(posts.filter((x) => x.path === '/api/kill')[1]!.body).toEqual({ on: false });
    await page.waitForSelector('[data-canvas][data-frozen=false]');
    expect(errors).toEqual([]);
    await close();
  }, 60_000);

  it('the list: the same map for screen readers, and shown by the List button', async () => {
    const { page, errors, close } = await open();
    const list = page.locator('[data-cv-list]');
    expect(await list.getAttribute('class')).toContain('sr');
    const heads = await list.locator('h2').allTextContents();
    expect(heads.slice(0, 5)).toEqual(['Needs you (6)', 'Teams and services (34)', 'Clusters and worker pools (4)', 'Agents at work (5)', 'Sources (8)']);
    expect(heads[5]).toBe(`Inbox tray (${await page.textContent('.cv-tray .n2')})`);
    expect(await list.locator('[data-list-pin]').count()).toBe(6);
    await page.click('[data-cv-list-toggle]');
    expect(await page.getAttribute('[data-cv-list-toggle]', 'aria-pressed')).toBe('true');
    expect(await page.isVisible('[data-cv-list] [data-list-svc=shop]')).toBe(true);
    await shot(page, 'canvas-1440-list');
    await page.click('[data-cv-list] [data-list-svc=shop]');
    await page.waitForSelector('[data-cv-inspector="svc:shop"]');
    expect(await list.getAttribute('class')).toContain('sr');
    expect(errors).toEqual([]);
    await close();
  }, 60_000);

  it('a 390 px phone: the map with a bottom sheet; cards with 44 px Approve/Reject; the handle moves the sheet', async () => {
    for (const dark of [false, true]) {
      const { page, errors, posts, close } = await open({ width: 390, height: 844, dark });
      expect(await page.isVisible('.cv-rail')).toBe(false);
      expect(await page.isVisible('.cv-sheet')).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      expect(await page.locator('.cv-sheet [data-scard]').count()).toBe(6);
      expect(await page.locator('.cv-sheet').innerText()).not.toMatch(/undefined|null|NaN/);
      expect(await page.$$eval('.cv-sheet [data-scard] button.btn', (bs) => Math.min(...bs.filter((x) => x.getBoundingClientRect().height).map((x) => x.getBoundingClientRect().height)))).toBeGreaterThanOrEqual(44);
      await shot(page, `canvas-390-${dark ? 'dark' : 'light'}`);
      if (!dark) {
        await page.click('.cv-sheet [data-scard="a:OPS-142/rollback"] [data-cv-approve]');
        await expect.poll(() => posts.some((x) => x.path === '/api/tasks/OPS-142/approve')).toBe(true);
        // measured in one step: a live redraw may replace the sheet between two protocol calls
        const sheetH = () => page.evaluate(() => document.querySelector('.cv-sheet')!.getBoundingClientRect().height);
        await page.waitForTimeout(500);
        const h0 = await sheetH();
        await page.click('[data-cv-sheet-handle]');
        await page.waitForTimeout(400);
        expect(await sheetH()).toBeGreaterThan(h0);
        expect(await page.getAttribute('.cv-sheet', 'data-sheet')).toBe('full');
        await page.click('[data-cv-sheet-handle]');
        await page.waitForTimeout(400);
        expect(await page.getAttribute('.cv-sheet', 'data-sheet')).toBe('min');
        await shot(page, 'canvas-390-map');
        // a tap on a building opens it in the sheet
        await page.click('.cv-sheet [data-cv-sheet-handle]');
        await page.locator('[data-cv-jump]').click();
        await page.fill('[data-cv-palette] input', 'shop');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.cv-sheet [data-cv-facts=shop]');
      }
      expect(errors).toEqual([]);
      await close();
    }
  }, 120_000);


  it('layers: L cycles Health, Cost and Owners; Cost tints buildings by model spend (today or 30 days) with its legend; Owners shows avatars; kept per person', async () => {
    const { page, errors, gets, close } = await open();
    expect(await page.getAttribute('[data-canvas]', 'data-layer')).toBe('health');
    expect(await page.getAttribute('[data-cv-legend]', 'data-cv-legend')).toBe('health');
    await page.focus('.cv-stage');
    await page.keyboard.press('l');
    await page.waitForSelector('[data-canvas][data-layer=cost] [data-svc=billing][data-cost]');
    expect(gets).toContain('/api/usage/services?days=1');
    const lv = (svc: string) => page.getAttribute(`[data-svc="${svc}"]`, 'data-cost');
    expect([await lv('billing'), await lv('search'), await lv('api'), await lv('shop'), await lv('ledger')]).toEqual(['4', '3', '2', '1', '0']);
    expect(await page.textContent('[data-svc=billing] [data-spend]')).toBe('$12.50 today');
    expect(await page.getAttribute('[data-svc=billing]', 'aria-label')).toContain('model spend today $12.50');
    expect(await page.textContent('[data-cv-legend=cost]')).toContain('Model spend');
    expect(await page.textContent('[data-cv-legend=cost]')).toContain('No cloud bill is connected');
    expect(await page.getAttribute('[data-cv-layer=cost]', 'aria-pressed')).toBe('true');
    await shot(page, 'canvas2-1440-cost-light');
    await page.click('[data-cv-cost-days="30"]');
    await page.waitForSelector('[data-svc=billing][data-usd="250"]');
    expect(gets).toContain('/api/usage/services?days=30');
    expect(await page.textContent('[data-svc=billing] [data-spend]')).toBe('$250 · 30 days');
    // FinOps Operator priced the nodes: the layer shows infrastructure cost a month instead, and says so
    infra.now = { kind: 'infra', present: true, currencies: ['EUR'], clusters: [{ source: 'cost', cluster: 'prod', own: true, at: now, currency: 'EUR', priced: true, monthly: 1840, idle: 300, period: 0, coverage: { nodes: 4, priced: 4, unpriced: 0 }, namespaces: [] }],
      services: [{ service: 'billing', cluster: 'prod', currency: 'EUR', monthly: 1200, namespaces: ['billing'] }, { service: 'search', cluster: 'prod', currency: 'EUR', monthly: 42.5, namespaces: ['search'] }] };
    await page.reload();
    await page.waitForSelector('[data-canvas][data-layer=cost] [data-cv-cost-kind=infra]');
    expect([await lv('billing'), await lv('search'), await lv('api')]).toEqual(['4', '2', '0']);
    expect(await page.getAttribute('[data-svc=billing]', 'data-infra')).toBe('EUR');
    expect(await page.textContent('[data-svc=billing] [data-spend]')).toBe('1200 EUR / month · infra');
    expect(await page.textContent('[data-cv-legend=cost]')).toContain('Infrastructure cost');
    expect(await page.textContent('[data-cv-infra-total]')).toBe('prod 1840 EUR a month');
    expect(await page.textContent('[data-cv-legend=cost]')).not.toContain('Model spend');
    infra.now = null;
    // Owners: the first owner's hue and avatars; a service with no owner set shows its team
    await page.click('[data-cv-layer=owners]');
    await page.waitForSelector('[data-canvas][data-layer=owners]');
    expect(await page.getAttribute('[data-svc=billing]', 'data-owner')).toBe('person:anna');
    expect(await page.locator('[data-svc=api] .av .a').allTextContents()).toEqual(['BO', 'CA']);
    expect(await page.getAttribute('[data-svc=ledger]', 'data-owner')).toMatch(/^team:/);
    expect(await page.locator('[data-cv-legend=owners] [data-cv-owner="person:anna"]').count()).toBe(1);
    await shot(page, 'canvas2-1440-owners-light');
    // kept for this person: after a reload the map opens in the same layer
    await page.reload();
    await page.waitForSelector('[data-canvas][data-layer=owners] .cv-pin');
    await page.focus('.cv-stage');
    await page.keyboard.press('L');
    await page.waitForSelector('[data-canvas][data-layer=health]');
    expect(errors).toEqual([]);
    await close();
  }, 60_000);

  it('pins for every kind of the Inbox list, each with its glyph, on the service it is about; a decision and a message are decided in their own card', async () => {
    const { page, errors, posts, close } = await open();
    expect(await page.locator('.cv-pin').evaluateAll((ps) => ps.map((p) => p.getAttribute('data-kind')))).toEqual(['decision', 'approval', 'approval', 'approval', 'blocked', 'outbox']);
    expect(await page.locator('.cv-pin .g svg').count()).toBe(6);
    expect(await page.getAttribute('[data-cv-need]', 'data-cv-need')).toBe(await page.textContent('[data-cv-page=inbox] .n'));
    // the decision names the product billing, the message's task is about search
    const on = async (pin: string, svc: string) => { const p = (await page.locator(`[data-pin="${pin}"]`).boundingBox())!, b = (await page.locator(`[data-svc=${svc}]`).boundingBox())!; return p.x >= b.x - 10 && p.x <= b.x + b.width + 10 && Math.abs(p.y + p.height - b.y) < 40; };
    expect(await on('d:4', 'billing')).toBe(true);
    expect(await on('o:1', 'search')).toBe(true);
    await page.focus('.cv-stage');
    await page.keyboard.press('1');
    await page.waitForSelector('.cv-bubble [data-cv-card=decision]');
    await shot(page, 'canvas2-1440-decision-pin');
    await page.click('.cv-bubble [data-cv-card=decision] [data-dec-option=staging]');
    await expect.poll(() => posts.find((x) => x.path === '/api/decisions/4/answer')?.body).toEqual({ option: 'staging' });
    await page.focus('.cv-stage');
    await page.keyboard.press('6');
    await page.waitForSelector('.cv-bubble [data-outbox-send]');
    await page.click('.cv-bubble [data-outbox-send]');
    await expect.poll(() => posts.some((x) => x.path.startsWith('/api/outbox/1'))).toBe(true);
    expect(errors).toEqual([]);
    await close();
  }, 60_000);

  it('the chat floats over the map: C opens it, its title drags it (kept after a reload), an edge docks it, Esc minimises it; Discuss opens a task\'s chat; on a phone it is a sheet tab', async () => {
    for (const dark of [false, true]) {
      const { page, errors, gets, close } = await open({ dark });
      await page.focus('.cv-stage');
      await page.keyboard.press('c');
      await page.waitForSelector('[data-cv-chat]:not([hidden]) .sidechat [data-chatlist] [data-chat=c-1]');
      const r0 = (await page.locator('[data-cv-chat]').boundingBox())!;
      const g = (await page.locator('[data-cv-chat-grip] .ti').boundingBox())!;
      await page.mouse.move(g.x + 5, g.y + 5); await page.mouse.down(); await page.mouse.move(g.x + 305, g.y + 105, { steps: 6 }); await page.mouse.up();
      const r1 = (await page.locator('[data-cv-chat]').boundingBox())!;
      expect(Math.round(r1.x - r0.x)).toBe(300); expect(Math.round(r1.y - r0.y)).toBe(100);
      await shot(page, `canvas2-1440-chat-${dark ? 'dark' : 'light'}`);
      if (!dark) {
        await page.reload();
        await page.waitForSelector('[data-cv-chat]:not([hidden]) .sidechat');
        const r2 = (await page.locator('[data-cv-chat]').boundingBox())!;
        expect(Math.abs(r2.x - r1.x) < 2 && Math.abs(r2.y - r1.y) < 2).toBe(true);
        // to the left edge: docked there, full height; the tray moves aside
        const g2 = (await page.locator('[data-cv-chat-grip] .ti').boundingBox())!;
        await page.mouse.move(g2.x + 5, g2.y + 5); await page.mouse.down(); await page.mouse.move(0, g2.y + 5, { steps: 8 }); await page.mouse.up();
        await page.waitForSelector('[data-cv-chat][data-dock=left]');
        const tray = (await page.locator('.cv-tray').boundingBox())!, chat = (await page.locator('[data-cv-chat]').boundingBox())!;
        expect(tray.x).toBeGreaterThanOrEqual(chat.x + chat.width);
        await shot(page, 'canvas2-1440-chat-docked');
        // Esc in the question box minimises it; the Chat button gets the focus back
        await page.click('[data-cv-chat] textarea');
        await page.keyboard.press('Escape');
        await page.waitForSelector('[data-cv-chat][hidden]', { state: 'attached' });
        expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-cv-chat-toggle'))).toBe(true);
        // Discuss on a pin opens the conversation about its task
        await page.focus('.cv-stage');
        await page.keyboard.press('4');
        await page.click('.cv-bubble [data-cv-discuss="OPS-142"]');
        await page.waitForSelector('[data-cv-chat]:not([hidden]) [data-chattitle]:has-text("OPS-142")');
        expect(gets).toContain('/api/chat/about?context=task%3AOPS-142');
      }
      expect(errors).toEqual([]);
      await close();
      // a phone: Chat is a tab of the bottom sheet
      const ph = await open({ width: 390, height: 844, dark });
      await ph.page.click('[data-cv-sheet-tab=chat]');
      await ph.page.waitForSelector('.cv-sheet [data-cv-sheet-chat] .sidechat [data-chat=c-1]');
      expect(await ph.page.isVisible('[data-cv-chat]')).toBe(false);
      expect(await ph.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await ph.page.waitForTimeout(300);
      await shot(ph.page, `canvas2-390-chat-${dark ? 'dark' : 'light'}`);
      await ph.page.click('[data-cv-sheet-tab=needs]');
      await ph.page.waitForSelector('.cv-sheet [data-scard]');
      expect(ph.errors).toEqual([]);
      await ph.close();
    }
  }, 120_000);

  it('contrast: every text of the Canvas meets WCAG AA in light and dark, on a desktop and a phone, in every layer, with the chat open', async () => {
    const found: string[] = [];
    for (const width of [1440, 390]) for (const dark of [false, true]) {
      const { page, close } = await open({ width, height: width < 500 ? 844 : 900, dark, reduced: true });
      for (const ly of ['health', 'cost', 'owners']) {
        if (ly !== 'health') { await page.focus('.cv-stage'); await page.keyboard.press('l'); await page.waitForSelector(`[data-canvas][data-layer=${ly}]`); await settle(page); }
        found.push(...(await contrastIssues(page)).map((x) => `${width} ${dark ? 'dark' : 'light'} ${ly}: ${x}`));
        if (width > 500) await shot(page, `canvas2-1440-${ly}-${dark ? 'dark' : 'light'}`);
        else await shot(page, `canvas2-390-${ly}-${dark ? 'dark' : 'light'}`);
      }
      await page.focus('.cv-stage');
      await page.keyboard.press('l'); // back to Health for the next run
      await page.keyboard.press('c');
      await page.waitForSelector(width > 500 ? '[data-cv-chat]:not([hidden]) [data-chat=c-1]' : '.cv-sheet [data-chat=c-1]');
      found.push(...(await contrastIssues(page)).map((x) => `${width} ${dark ? 'dark' : 'light'} chat: ${x}`));
      await page.keyboard.press('Escape');
      await page.focus('.cv-stage');
      await page.keyboard.press('2');
      await page.waitForTimeout(400);
      found.push(...(await contrastIssues(page)).map((x) => `${width} ${dark ? 'dark' : 'light'} pin: ${x}`));
      await close();
    }
    expect(found).toEqual([]);
  }, 180_000);

  it('reduced motion: nothing moves; the cursors stand still', async () => {
    const { page, close } = await open({ reduced: true });
    expect(await page.$eval('.cv-cur-i', (e) => getComputedStyle(e).animationName)).toBe('none');
    expect(await page.$eval('.cv-pin .p', (e) => getComputedStyle(e, '::after').animationName)).toBe('none');
    await close();
  }, 30_000);

  it('200 services: panning keeps frames short', async () => {
    const { page, close } = await open({ d: sample(200) });
    expect(await page.locator('.cv-bld').count()).toBe(200);
    const r = await page.evaluate(async () => {
      const st = document.querySelector('.cv-stage')!;
      const gaps: number[] = [];
      let last = performance.now();
      await new Promise<void>((done) => {
        let n = 0;
        const f = (t: number) => {
          gaps.push(t - last); last = t;
          st.dispatchEvent(new WheelEvent('wheel', { deltaX: 6, deltaY: n % 40 < 20 ? 4 : -4, bubbles: true, cancelable: true, ...(n % 30 === 0 ? { ctrlKey: true, deltaY: n % 60 ? -40 : 40 } : {}) }));
          if (++n < 120) requestAnimationFrame(f); else done();
        };
        requestAnimationFrame(f);
      });
      gaps.sort((a, b) => a - b);
      return { p90: gaps[Math.floor(gaps.length * 0.9)]!, median: gaps[Math.floor(gaps.length / 2)]! };
    });
    // headless in a container with 3 CPUs, alone: median 16.7 ms (60 fps). Beside the whole suite on the same CPUs it is
    // about two frames, so the bounds leave room for that; a regression such as a blur behind the panels (216 ms) fails.
    console.log(`canvas frames with 200 services: median ${r.median.toFixed(1)} ms, p90 ${r.p90.toFixed(1)} ms`);
    expect(r.median).toBeLessThan(60);
    expect(r.p90).toBeLessThan(120);
    await close();
  }, 60_000);

  it('per person: Settings → Appearance turns it off (the pages again) and on; a real empty profile draws without errors', async () => {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await signIn(page, w.url, w.anna);
    // real data: no services yet, the hint to add them; the core and the pins tray are there
    await page.waitForSelector('[data-canvas] [data-cv-empty]');
    expect(await page.locator('.cv-core').count()).toBe(1);
    await page.click('[data-cv-pages] summary');
    await page.click('[data-cv-page=settings]');
    await page.waitForSelector('.top nav a[href="#canvas"]');
    await page.goto(`${w.url}/#settings/appearance`);
    await page.click('[data-canvas-choice=off]');
    await expect.poll(() => page.locator('.top nav a[href="#canvas"]').count()).toBe(0);
    await page.goto(`${w.url}/`);
    await page.waitForSelector('.top nav');
    expect(await page.locator('[data-canvas]').count()).toBe(0);
    await page.goto(`${w.url}/#settings/appearance`);
    await page.click('[data-canvas-choice=default]');
    await page.goto(`${w.url}/`);
    await page.waitForSelector('[data-canvas]');
    expect(errors).toEqual([]);
    await ctx.close();
  }, 60_000);
});
