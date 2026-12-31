/**
 * Inbox → Findings at scale (owner 2026-12-30: switching its sub-tabs was very slow): a real serve over a profile with
 * about 2,000 open findings, 300 filed and 200 resolved (made up). The first open draws within a second; a switch
 * between Proposals, Filed, Resolved alerts and Recipes and tags, and back, draws within a moment and reads nothing it
 * read a moment ago (the Inbox's own lists, the counts, the lists of the sub-tabs are kept); a sub-tab not opened yet
 * reads only its own list. The scroll stays across a switch: the tab bar stays where it was on the screen, and a
 * sub-tab come back to has its own scroll back. Prints the numbers (ms, requests, KB) for the PR.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const OPEN = 2000;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ftp-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  // a Ward Operator read through the agents of 20 clusters: its findings stay open while no agent answers
  writeFileSync(join(agents, 'ward-fleet.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: ward-fleet, workspace: acme }
spec:
  type: ward
  clusters: [${Array.from({ length: 20 }, (_, i) => `cl-${i}`).join(', ')}]
`);
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  // ~40 problems on 300 hosts in 20 clusters
  const st = openProfileState(join(dir, 'data'), 'acme');
  const ids: number[] = [];
  for (let i = 0; i < OPEN + 500; i++) {
    const host = `node-${String(i % 300).padStart(3, '0')}`, cluster = `cl-${i % 20}`, rule = i % 41;
    // the findings of a security operator read through the cluster agents (none has answered yet: they stay open),
    // checks and savings, grouped by core as on a real fleet
    const data = rule % 3 === 0 ? { source: 'ward-fleet', saving: `saving-${rule}`, target: host, node: host, cluster, monthly: 40, severity: 'low' }
      : { source: 'ward-fleet', checkID: `WD-${rule}`, level: 'medium', severity: rule % 2 ? 'high' : 'medium', subject: `Node ${host}`, node: host, cluster };
    ids.push(st.upsertFinding({ workspace: 'acme', key: `source:ward-fleet:${rule}:${host}:${i}`, kind: 'source', title: `Problem ${rule} on ${host} in ${cluster}`, figure: 1 + (i % 4), data, proposal: 'Change the manifest where it is kept.', hours: null }).finding.id);
  }
  for (let i = 0; i < 300; i++) st.ticketFinding(ids[OPEN + i]!, `ops/infra#${i + 1}`, `https://git.example/ops/infra/issues/${i + 1}`, 'anna');
  for (let i = 0; i < 200; i++) st.resolveFinding(ids[OPEN + 300 + i]!, { resolvedAt: new Date(Date.now() - i * 60_000).toISOString(), source: 'ward-fleet', checkID: 'WD-1', node: `node-${i}` });
  st.close();
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '59m', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

type Page = import('playwright-core').Page;
/** Clicks `click` and waits (in the page, frame by frame) until `ready` is on screen: the ms between. */
const timed = (page: Page, click: string, ready: string) => page.evaluate(async ([c, r]) => {
  const t0 = performance.now();
  (document.querySelector(c!) as HTMLElement).click();
  for (;;) {
    await new Promise((x) => requestAnimationFrame(x));
    if (document.querySelector(r!)) return Math.round(performance.now() - t0);
    if (performance.now() - t0 > 20_000) return -1;
  }
}, [click, ready]);

describe.runIf(!!PW)('Inbox → Findings with 2,000 findings: quick sub-tabs, the scroll kept', () => {
  it('first open < 1 s; a switch < 200 ms (a tab seen before reads nothing); the tab bar stays put, each tab its own scroll', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      const asked: { path: string; kb: number }[] = [];
      page.on('response', async (r) => {
        const u = new URL(r.url());
        if (!u.pathname.startsWith('/api/') || u.pathname === '/api/events') return;
        const body = await r.body().catch(() => Buffer.alloc(0));
        asked.push({ path: `${u.pathname}${u.search}`, kb: body.length / 1024 });
      });
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.waitForTimeout(500);
      const sum = (from: number) => { const a = asked.slice(from); return { n: a.length, kb: Math.round(a.reduce((s, x) => s + x.kb, 0)), paths: a.map((x) => x.path) }; };
      const lines: string[] = [];
      const say = (l: string) => { lines.push(l); process.stderr.write(`ftp: ${l}\n`); };

      // the first open of the Findings tab, from the Inbox
      await page.waitForSelector('[data-itab=findings]');
      let at = asked.length;
      const first = await timed(page, '[data-itab=findings]', '[data-fd-views] [data-fd-view=proposals][aria-selected=true]');
      await page.waitForSelector('[data-blk=by-problem] .fd-row');
      await page.waitForTimeout(300);
      say(`first open ${first} ms, ${JSON.stringify(sum(at))}`);
      const open = await page.getAttribute('[data-fd-view=proposals] [data-fd-view-n]', 'data-fd-view-n');
      expect(open).toBe(String(OPEN));
      expect(await page.getAttribute('[data-fd-view=filed] [data-fd-view-n]', 'data-fd-view-n')).toBe('300');
      expect(await page.getAttribute('[data-fd-view=resolved] [data-fd-view-n]', 'data-fd-view-n')).toBe('200');

      // each sub-tab the first time, then all of them again
      const ready: Record<string, string> = { filed: '[data-filed] [data-finding]', resolved: '[data-resolved] [data-finding]', recipes: '[data-blk=recipes-and-tags]', proposals: '[data-blk=by-problem] .fd-row' };
      const tab = (v: string) => `[data-fd-views] [data-fd-view=${v}]`;
      const sel = (v: string) => `${tab(v)}[aria-selected=true]`;
      const go = async (v: string, label: string) => {
        await page.waitForTimeout(400); // the background refresh of the tab before is done
        const from = asked.length;
        const ms = await timed(page, tab(v), `main:has(${sel(v)}) ${ready[v]}`);
        await page.waitForSelector(`main:has(${sel(v)}) ${ready[v]}`);
        await page.waitForTimeout(300);
        const s = sum(from);
        say(`${label} ${v}: ${ms} ms, ${JSON.stringify(s)}`);
        return { ms, ...s };
      };
      const firsts = [await go('filed', 'first'), await go('resolved', 'first'), await go('recipes', 'first')];
      const again = [await go('proposals', 'again'), await go('filed', 'again'), await go('resolved', 'again'), await go('recipes', 'again'), await go('proposals', 'again')];
      // a sub-tab opened the first time reads its own list, never the other sub-tabs' or the whole Inbox again
      for (const x of firsts) {
        expect(x.paths.filter((p) => /^\/api\/(inbox|tasks|work|fleet|chat)(\?|$)/.test(p))).toEqual([]);
        expect(x.paths.filter((p) => p === '/api/findings' || p === '/api/findings/groups?hosts=all')).toEqual([]);
      }
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(1000);
      for (const x of again) {
        expect(x.ms).toBeGreaterThan(0);
        expect(x.ms).toBeLessThan(200);
        // a tab seen a moment ago: nothing read again (its copy is fresh), at most a few small reads
        expect(x.kb).toBeLessThan(20);
      }

      // ---- the scroll. Another page forgets the tabs' scrolls, and a new address starts at the top
      await page.evaluate(() => { location.hash = '#knowledge'; });
      await page.waitForSelector('[role=tablist][aria-label=Knowledge]');
      await page.evaluate(() => { location.hash = '#inbox/findings'; });
      await page.waitForSelector(`main:has(${sel('proposals')}) ${ready.proposals}`);
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => Math.round(scrollY))).toBe(0);
      // the tab bar on screen, the page scrolled: a switch keeps the bar where it was (and so the scroll)
      const barTop = () => page.$eval('[data-fd-views]', (e) => Math.round(e.getBoundingClientRect().top));
      const y = () => page.evaluate(() => Math.round(scrollY));
      // a click as the person makes it, where the element is (no scrolling it into view first)
      const press = (s: string) => page.$eval(s, (e) => (e as HTMLElement).click());
      const barDoc = (await barTop()) + (await y());
      await page.evaluate((t) => scrollTo(0, t), Math.max(0, barDoc - 100));
      await page.waitForTimeout(300);
      const seen0 = await barTop();
      await press(tab('resolved'));
      await page.waitForSelector(`main:has(${sel('resolved')}) ${ready.resolved}`);
      await page.waitForTimeout(400);
      expect(Math.abs((await barTop()) - seen0)).toBeLessThanOrEqual(2);
      await press(tab('proposals'));
      await page.waitForSelector(`main:has(${sel('proposals')}) ${ready.proposals}`);
      await page.waitForTimeout(400);
      // far down Proposals (the bar off the top), then Filed: the bar comes to the top of the window, under the
      // sticky bar, never the page's top
      await page.evaluate(() => { const e = document.querySelector('[data-blk=by-problem]')!; e.scrollIntoView({ block: 'start' }); scrollBy(0, 200); });
      await page.waitForTimeout(300);
      const y0 = await y();
      expect(y0).toBeGreaterThan(300);
      expect(await barTop()).toBeLessThan(0);
      await press(tab('filed'));
      await page.waitForSelector(`main:has(${sel('filed')}) ${ready.filed}`);
      await page.waitForTimeout(400);
      const bar1 = await barTop();
      expect(bar1).toBeGreaterThanOrEqual(0);
      expect(bar1).toBeLessThan(120);
      if (barDoc > 120) expect(await y()).toBeGreaterThan(0);
      // scrolled within Filed, then back to Proposals: Proposals' own scroll comes back; Filed again: Filed's
      await page.evaluate(() => scrollBy(0, 400));
      await page.waitForTimeout(300);
      const yFiled = await y();
      await press(tab('proposals'));
      await page.waitForSelector(`main:has(${sel('proposals')}) ${ready.proposals}`);
      await page.waitForTimeout(400);
      expect(Math.abs((await y()) - y0)).toBeLessThanOrEqual(2);
      await press(tab('filed'));
      await page.waitForSelector(`main:has(${sel('filed')}) ${ready.filed}`);
      await page.waitForTimeout(400);
      expect(Math.abs((await y()) - yFiled)).toBeLessThanOrEqual(2);
      // the Inbox's own tabs too: Needs you from far down keeps the bar on screen; another page starts at the top
      await page.evaluate(() => scrollTo(0, 600));
      await page.waitForTimeout(300);
      await press('[data-itab=needs]');
      await page.waitForSelector('[data-itab=needs][aria-selected=true]');
      await page.waitForTimeout(400);
      const ib = await page.$eval('[role=tablist][aria-label=Inbox]', (e) => Math.round(e.getBoundingClientRect().top));
      expect(ib).toBeGreaterThanOrEqual(0);
      expect(ib).toBeLessThan(900);
      await page.evaluate(() => { location.hash = '#knowledge'; });
      await page.waitForSelector('[role=tablist][aria-label=Knowledge]');
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => Math.round(scrollY))).toBe(0);

      process.stderr.write(`findings tabs, ${OPEN} open:\n${lines.join('\n')}\n`);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 240_000);
});
