/**
 * Settings → Workspace → Profiles (owner 2026-12-31): every profile card has the same width in one grid, the one you
 * are in too (it spanned the whole page once a second profile was there); its settings are a card of their own under
 * the grid. With 2 and 3 profiles at 1440, in Haze and Dusk; nothing wider than the screen at 390.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;

// the example folder has acme and globex; a third profile has a copy of ACME's model and Globex's rules
const THIRD = `---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: initech }
spec:
  title: Initech (weekend side job)
  colour: "#e8590c"
  keychainPrefix: devops-operator/initech/
  model: initech-sonnet
  policy: initech-strict
  state: { dir: data/initech }
`;

async function world(profiles: 2 | 3) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-pgrid-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  if (profiles === 3) {
    const add = (file: string, extra: string) => { const f = join(res, file); writeFileSync(f, `${readFileSync(f, 'utf8').trimEnd()}\n${extra}`); };
    add('workspaces.yaml', THIRD);
    // a document of a file under another name, in initech
    const copy = (file: string, from: RegExp, to: string) => {
      const doc = readFileSync(join(res, file), 'utf8').split(/^---$/m).find((d) => from.test(d))!;
      add(file, `---${doc.replace(from, `metadata: { name: ${to}, workspace: initech }`).trimEnd()}\n`);
    };
    copy('models.yaml', /metadata: \{ name: sonnet-exec \}/, 'initech-sonnet');
    copy('policy.yaml', /metadata: \{ name: globex-strict, workspace: globex \}/, 'initech-strict');
  }
  const common = ['--agents', res, '--data', join(dir, 'data')];
  // every profile on one address (--ws all), one person of all of them signed in with a token
  const token = 'g'.repeat(40);
  Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'anna', DOP_TOKEN_ROLES: 'platform-lead' });
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--ws', 'all', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  delete process.env.DOP_TOKEN_NAME; delete process.env.DOP_TOKEN_ROLES;
  return { url: `http://127.0.0.1:${port}`, token, stop: async () => { ac.abort(); await done; } };
}

const cardBoxes = (page: Page) => page.evaluate(() => [...document.querySelectorAll('[data-profiles] > [data-profile-card]')].map((e) => {
  const r = e.getBoundingClientRect();
  return { name: (e as HTMLElement).dataset.profileCard!, x: r.x, w: r.width, right: r.right };
}));

describe.runIf(!!PW)('Profiles grid', () => {
  for (const n of [2, 3] as const) {
    it(`${n} profiles: every card the same width at 1440 in Haze and Dusk, nothing wider than 390`, async () => {
      const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
      const w = await world(n);
      const b = await chromium.launch();
      const errors: string[] = [];
      try {
        const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
        const first = await ctx.newPage();
        await first.goto(`${w.url}/w/acme/`);
        await first.fill('input[aria-label="API token"]', w.token);
        await first.click('button:has-text("Sign in")');
        await first.waitForSelector('[data-profile-switcher] .psw-btn');
        await first.close();
        for (const [theme, label] of [['haze', 'haze'], ['dark', 'dusk']] as const) {
          const page = await ctx.newPage();
          page.setDefaultTimeout(20_000);
          page.on('pageerror', (e) => errors.push(e.message));
          await page.addInitScript((t) => localStorage.setItem('dop-theme', t), theme);
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.goto(`${w.url}/w/acme/#settings/workspace/profiles`);
          await page.waitForSelector('[data-profile-card=acme][data-current]');
          await page.waitForSelector('[data-profile-settings] [data-kind=Workspace]');
          expect(await page.getAttribute('html', 'data-theme')).toBe(theme);
          const at = `${n}-profiles ${label} 1440`;
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `profiles-grid-${n}-1440-${label}.png`), fullPage: true });
          const cards = await cardBoxes(page);
          expect(cards.map((c) => c.name), at).toHaveLength(n);
          expect(cards[0]!.name, at).toBe('acme');
          const grid = (await page.locator('[data-profiles]').boundingBox())!;
          for (const c of cards) {
            // same width as the first card, the one you are in; none spans the grid
            expect(Math.abs(c.w - cards[0]!.w), `${at}: ${c.name} ${c.w} vs ${cards[0]!.w}`).toBeLessThanOrEqual(1);
            expect(c.w, `${at}: ${c.name} spans the grid`).toBeLessThan(grid.width / 2);
          }
          // the cards sit side by side in one row at 1440
          expect(new Set(cards.map((c) => Math.round(c.x))).size, at).toBe(n);
          // the settings of the profile you are in are under the grid, not inside a card
          expect(await page.locator('[data-profile-card] [data-profile-settings]').count(), at).toBe(0);
          const set = (await page.locator('[data-profile-settings=acme]').boundingBox())!;
          expect(set.y, at).toBeGreaterThanOrEqual(grid.y + grid.height);
          // a phone: one column, nothing wider than the screen
          await page.setViewportSize({ width: 390, height: 800 });
          await page.waitForTimeout(200);
          const phone = `${n}-profiles ${label} 390`;
          expect(await page.evaluate(() => document.documentElement.scrollWidth), phone).toBeLessThanOrEqual(390);
          const small = await cardBoxes(page);
          for (const c of small) {
            expect(c.right, `${phone}: ${c.name}`).toBeLessThanOrEqual(390);
            expect(Math.abs(c.w - small[0]!.w), `${phone}: ${c.name}`).toBeLessThanOrEqual(1);
          }
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `profiles-grid-${n}-390-${label}.png`), fullPage: true });
          await page.close();
        }
        expect(errors).toEqual([]);
      } finally {
        await b.close();
        await w.stop();
      }
    }, 120_000);
  }
});
