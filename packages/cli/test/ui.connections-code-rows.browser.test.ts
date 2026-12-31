/**
 * Connections → Code & repositories: a system's "What dop takes from it" rows never overlap (owner 2026-12-31: on the
 * live page the name, its state, "1924 tickets today · last 48s ago" and Turn off ran over each other). Two Gitea
 * intakes, one with a long name and a busy day (the pollers' numbers are set in the page's answer), the other only
 * proposed, so only one row has Turn off. At 1440×900 and 390×844 every piece of text and the switch of a row has its
 * own box, nothing leaves the row, a long name ends in an ellipsis with its full name in a tooltip, and the switch and
 * the fold arrow sit at the same place on every row. An intake's row counts tickets as a person does (owner 2026-12-31:
 * the 1924 were 2 open tickets × 962 looks): "2 open · 0 new today", never the poller's sum of every look. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>;
 * DOP_SHOTS=<dir> writes previews (DOP_SHOT_PREFIX: before-, after-), Haze and Dusk at 1440, 1024 and 390.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toolsWorld } from './agent-tools-world.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const PREFIX = process.env.DOP_SHOT_PREFIX ?? '';
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

const LONG = 'acme-platform-infrastructure-operator-of-the-payments-team';
const SHORT = 'acme-hyperhands';
const GITEA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: ${LONG}, workspace: acme }
spec: { type: gitea, credential: gitea, repository: acme/platform-infrastructure-operator, labels: [dop], coordinator: boss }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: ${SHORT}, workspace: acme }
spec: { type: gitea, credential: gitea, repository: acme/hyperhands, labels: [dop], coordinator: boss }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: boss, workspace: acme }
spec:
  role: coordinator
  model: sonnet-exec
  instructions: |
    Route the work.
    Never change anything.
`;

/** The pollers' answer with a busy day for both intakes: 962 looks at 2 open tickets on the long one (1924 read), a look 48 s ago. */
function busy(pl: { components?: Record<string, unknown>[] } | null) {
  const now = Date.now();
  const one = (name: string, read: number, open: number, fresh: number) => ({
    id: `intake:gitea:${name}`, name: `Gitea intake ${name}`, service: 'Gitea', kind: 'intake', unit: 'ticket', on: true, why: null, warn: false,
    everyMs: 60000, every: null, link: { href: `#config/Intake/${name}`, label: `Intake ${name}` }, last: { at: now - 48000, ok: true, read: 2, error: null },
    today: { runs: 962, errors: 0, read, byCode: read - fresh, byModel: fresh, tokens: 0, saved: 0 }, tickets: { open, newToday: fresh }, estimate: { perRun: 1500, perItem: 800 },
    recent: { medianMs: 106, timed: 50, lastErrorAt: null }, next: now + 12000, run: { can: true, why: null, asked: null },
  });
  const ours = [one(LONG, 1924, 2, 0), one(SHORT, 0, 0, 0)];
  const rest = (pl?.components ?? []).filter((c) => !ours.some((o) => o.id === c.id));
  return { ...(pl ?? {}), components: [...rest, ...ours] };
}

describe.runIf(!!PW)('Connections → Code: reader rows do not overlap', () => {
  let w: Awaited<ReturnType<typeof toolsWorld>>;
  let b: Browser;
  // one sign-in for every page (a one-time code is good once per step)
  let signedIn: Awaited<ReturnType<import('playwright-core').BrowserContext['storageState']>>;
  beforeAll(async () => {
    w = await toolsWorld(GITEA);
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    const ctx = await b.newContext();
    expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
    signedIn = await ctx.storageState();
    await ctx.close();
  }, 60_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  async function open(theme: string, width: number, height: number): Promise<Page> {
    const ctx = await b.newContext({ viewport: { width, height }, storageState: signedIn });
    // the theme is the person's (the server's copy is laid over the browser's on load)
    expect((await ctx.request.put(`${w.url}/api/me/prefs`, { data: { global: { theme } }, headers: { 'X-DOP': '1' } })).ok()).toBe(true);
    const page = await ctx.newPage();
    await page.route('**/api/pollers*', async (r) => { const res = await r.fetch(); r.fulfill({ response: res, json: busy(await res.json()) }); });
    // the short one is only proposed: no switch on its line
    await page.route('**/api/settings/operators', async (r) => {
      const res = await r.fetch();
      const v = await res.json() as { operators: Record<string, unknown>[] };
      for (const o of v.operators) if (o.kind === 'Intake' && o.name === SHORT) o.pending = { id: 7, by: 'bob', at: Date.now() - 60000, why: 'read the hyperhands tickets' };
      r.fulfill({ response: res, json: v });
    });
    await page.goto(`${w.url}/#settings`);
    await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
    await page.goto(`${w.url}/#connections?f=code`);
    await page.reload();
    await page.waitForSelector('[data-cn-row=gitea]');
    if (await page.locator('[data-cn-body=gitea]').isHidden()) await page.click('[data-cn-head-row=gitea]');
    await page.waitForSelector(`[data-cn-body=gitea] [data-feed="Intake/${LONG}"]`);
    await page.waitForSelector(`[data-cn-body=gitea] [data-feed="Intake/${SHORT}"]`);
    return page;
  }

  /** Per row: the boxes of its text (cut to what an ellipsis shows), its switch and its arrow; the row's own box. */
  const measure = (page: Page) => page.$$eval('[data-cn-body=gitea] [data-cn-read] .tixln', (lines) => lines.map((ln) => {
    const row = ln.getBoundingClientRect();
    const boxes: { what: string; l: number; t: number; r: number; b: number }[] = [];
    const cut = (el: Element, r: DOMRect) => {
      let l = r.left, t = r.top, rr = r.right, bb = r.bottom;
      for (let p: Element | null = el; p && p !== ln; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX !== 'visible') { const q = p.getBoundingClientRect(); l = Math.max(l, q.left); rr = Math.min(rr, q.right); }
        if (cs.overflowY !== 'visible') { const q = p.getBoundingClientRect(); t = Math.max(t, q.top); bb = Math.min(bb, q.bottom); }
      }
      return { l, t, r: rr, b: bb };
    };
    const walk = document.createTreeWalker(ln, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent!.trim() || el.closest('[data-sw-quick]') || el.closest('.sr, .vh')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const rg = document.createRange();
      rg.selectNodeContents(n);
      const r = rg.getBoundingClientRect();
      if (r.width && r.height) boxes.push({ what: n.textContent!.trim(), ...cut(el, r) });
    }
    const sw = ln.querySelector('[data-sw-quick]');
    if (sw) { const r = sw.getBoundingClientRect(); boxes.push({ what: 'switch', l: r.left, t: r.top, r: r.right, b: r.bottom }); }
    const chev = ln.querySelector('.fchev');
    const ch = chev ? chev.getBoundingClientRect() : null;
    if (ch) boxes.push({ what: 'arrow', l: ch.left, t: ch.top, r: ch.right, b: ch.bottom });
    const slot = ln.querySelector('[data-sw-quick], [data-sw-slot]');
    const key = ln.querySelector('.key') as HTMLElement | null;
    return {
      name: ln.closest('[data-feed]')!.getAttribute('data-feed'), row: { l: row.left, t: row.top, r: row.right, b: row.bottom }, boxes,
      slot: slot ? slot.getBoundingClientRect().left : null, arrow: ch ? ch.left : null,
      key: key ? { title: key.title, cut: key.scrollWidth > key.clientWidth + 1, ellipsis: getComputedStyle(key).textOverflow } : null,
    };
  }));

  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    it(`no piece of a row covers another, nothing leaves its row, at ${width}`, async () => {
      const page = await open('haze', width, height);
      try {
        const rows = await measure(page);
        expect(rows.map((r) => r.name).sort()).toEqual([`Intake/${SHORT}`, `Intake/${LONG}`].sort());
        for (const r of rows) {
          for (const x of r.boxes) {
            // inside its row (a cut name ends at its cell, not over the next)
            expect(x.l, `${r.name}: "${x.what}" starts left of its row`).toBeGreaterThanOrEqual(r.row.l - 0.5);
            expect(x.r, `${r.name}: "${x.what}" runs past its row`).toBeLessThanOrEqual(r.row.r + 0.5);
          }
          for (let i = 0; i < r.boxes.length; i++) for (let j = i + 1; j < r.boxes.length; j++) {
            const a = r.boxes[i]!, c = r.boxes[j]!;
            const ox = Math.min(a.r, c.r) - Math.max(a.l, c.l), oy = Math.min(a.b, c.b) - Math.max(a.t, c.t);
            expect(ox > 1 && oy > 1, `${r.name}: "${a.what}" and "${c.what}" overlap (${ox.toFixed(1)}×${oy.toFixed(1)} px)`).toBe(false);
          }
        }
        // the busy day is shown whole, as a person counts it; the switch is on one row only, its place is kept on the other
        const long = rows.find((r) => r.name === `Intake/${LONG}`)!;
        expect(long.boxes.some((x) => x.what === '2 open · 0 new today'), long.boxes.map((x) => x.what).join(' | ')).toBe(true);
        expect(long.boxes.some((x) => /1924|tickets today/.test(x.what))).toBe(false);
        // unfolded: the same words, the poller's own sums stay on its Pollers page
        await page.click(`[data-cn-body=gitea] [data-feed="Intake/${LONG}"] [data-feed-head]`);
        const today = page.locator(`[data-cn-body=gitea] [data-feed="Intake/${LONG}"] [data-today]`);
        expect(await today.textContent()).toBe('2 open · 0 new today');
        expect(await today.getAttribute('data-open')).toBe('2');
        expect(await today.getAttribute('data-new-today')).toBe('0');
        expect(long.boxes.some((x) => x.what === 'switch')).toBe(true);
        expect(rows.find((r) => r.name === `Intake/${SHORT}`)!.boxes.some((x) => x.what === 'switch')).toBe(false);
        // a long name ends in an ellipsis and says itself in full on hover
        expect(long.key!.title).toBe(LONG);
        if (long.key!.cut) expect(long.key!.ellipsis).toBe('ellipsis');
        // the switch's slot and the fold arrow line up on every row
        const slots = rows.map((r) => r.slot), arrows = rows.map((r) => r.arrow);
        expect(slots.every((x) => x !== null && Math.abs(x - slots[0]!) < 1), `switch slots at ${slots.join(', ')}`).toBe(true);
        expect(arrows.every((x) => x !== null && Math.abs(x - arrows[0]!) < 1), `arrows at ${arrows.join(', ')}`).toBe(true);
      } finally { await page.context().close(); }
    }, 60_000);
  }

  it.runIf(!!SHOTS)('previews: Haze and Dusk at 1440, 1024 and 390', async () => {
    for (const theme of ['haze', 'dark']) for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]] as const) {
      const page = await open(theme, width, height);
      try {
        const card = page.locator('[data-cn-row=gitea]');
        await card.scrollIntoViewIfNeeded();
        await page.waitForTimeout(150);
        const reads = page.locator('[data-cn-body=gitea] [data-cn-part=reads]');
        await (await reads.count() ? reads : card).screenshot({ path: join(SHOTS!, `${PREFIX}${theme === 'dark' ? 'dusk' : 'haze'}-${width}.png`) });
      } finally { await page.context().close(); }
    }
  }, 120_000);
});
