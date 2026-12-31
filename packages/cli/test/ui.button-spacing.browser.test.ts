/**
 * Buttons have room around them (owner 2026-12-30): on the
 * main pages, in Haze and Dusk, at 1440 and 390 px, no visible button's bottom edge touches the block that follows it
 * (a gap under 6 px) and no two buttons on one line touch (under 6 px apart). A "button" is what looks like one: a
 * button, .btn, .chip, link or summary with a border or a fill (row headers and plain links are not). Sample data only.
 * DOP_SPACING_AUDIT=<file> walks every page the menu and the tabs link to and writes what it found (it does not fail);
 * DOP_SHOTS=<dir> with DOP_SHOT_PREFIX keeps a screenshot of each main page in Haze.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

type Page = import('playwright-core').Page;

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const AUDIT = process.env.DOP_SPACING_AUDIT;

/** The pages the test walks (and the audit starts from); `open` opens a row or a dialog on it first. */
const PAGES: { name: string; hash: string; open?: string }[] = [
  { name: 'inbox', hash: '#inbox' },
  { name: 'inbox-needs', hash: '#inbox/needs' },
  { name: 'inbox-tasks', hash: '#inbox/tasks' },
  { name: 'findings', hash: '#findings' },
  { name: 'failures', hash: '#failures' },
  { name: 'task', hash: '#task/PAY-3' },
  { name: 'knowledge', hash: '#knowledge' },
  { name: 'knowledge-node', hash: '#knowledge/node/service/billing' },
  { name: 'connections', hash: '#connections' },
  { name: 'connections-row', hash: '#connections', open: '[data-cn-head-row]' },
  { name: 'connections-add', hash: '#connections/add' },
  { name: 'settings', hash: '#settings' },
  { name: 'agents', hash: '#settings/ai/agents' },
  { name: 'form', hash: '#config/Intake/platform-jira/shared' },
  { name: 'new-resource', hash: '#config/new' },
  { name: 'kill-dialog', hash: '#inbox', open: '[data-kill-open]' },
];

export interface Touch { kind: 'below' | 'beside'; gap: number; btn: string; next: string; text: string }

/** Every visible button that touches what follows it: the block under it, or a button beside it. */
async function touches(page: Page, below: number, beside: number): Promise<Touch[]> {
  return page.evaluate(([below, beside]) => {
    const shown = (e: Element) => {
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const cs = getComputedStyle(e);
      return cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
    };
    const inFlow = (e: Element) => !/^(absolute|fixed)$/.test(getComputedStyle(e).position);
    const clear = (c: string) => c === 'transparent' || /rgba\(.*,\s*0\)$/.test(c);
    const looks = (e: Element) => {
      const cs = getComputedStyle(e);
      return (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none' && !clear(cs.borderTopColor)) || !clear(cs.backgroundColor);
    };
    const name = (e: Element) => {
      const parts: string[] = [];
      for (let x: Element | null = e; x && x !== document.body && parts.length < 4; x = x.parentElement) {
        const data = [...x.attributes].map((a) => a.name).find((n) => n.startsWith('data-'));
        const cls = typeof x.className === 'string' && x.className.trim() ? `.${x.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
        parts.unshift(`${x.tagName.toLowerCase()}${cls}${data ? `[${data}]` : ''}`);
      }
      return parts.join(' > ');
    };
    // what looks like a button: a button, a .btn or .chip, a link or summary with a border or a fill; not a whole row
    // that opens (a row header), not the top bar and not a menu's links (the help contents, the settings list)
    const isBtn = (e: Element) => {
      if (!e.matches('button, .btn, .chip, a[class], summary, [role=button]') || e.closest('.top, [hidden]') || e.matches('aside a, nav a, .sg-list a') || !shown(e) || !looks(e)) return false;
      const r = e.getBoundingClientRect();
      const pw = e.parentElement ? e.parentElement.getBoundingClientRect().width : innerWidth;
      if (r.width > 480 || r.height > 56 || (e.matches('[aria-expanded]') && r.width > 0.8 * pw)) return false;
      return true;
    };
    const out: { kind: 'below' | 'beside'; gap: number; btn: string; next: string; text: string }[] = [];
    const btns = [...document.querySelectorAll('button, .btn, .chip, a[class], summary, [role=button]')].filter((b) => isBtn(b) && inFlow(b));
    for (const b of btns) {
      const br = b.getBoundingClientRect();
      // beside: the next thing on its line, when it is a button too
      for (let s = b.nextElementSibling; s; s = s.nextElementSibling) {
        if (!shown(s) || !inFlow(s)) continue;
        const r = s.getBoundingClientRect();
        if (r.top < br.bottom - 2 && r.bottom > br.top + 2 && r.left >= br.right - 2) {
          const gap = Math.round(r.left - br.right);
          if (isBtn(s) && gap < beside) out.push({ kind: 'beside', gap, btn: name(b), next: name(s), text: (b.textContent || '').trim().slice(0, 40) });
        }
        break;
      }
      // below: the first block under it, among its next siblings, then its parents' next siblings
      let found = false;
      for (let el: Element | null = b, depth = 0; el && el !== document.body && !found && depth < 10; el = el.parentElement, depth++) {
        if (el !== b && /^(fixed|sticky)$/.test(getComputedStyle(el).position)) break;
        if (el.tagName === 'DIALOG') break;
        for (let s = el.nextElementSibling; s; s = s.nextElementSibling) {
          if (!shown(s) || !inFlow(s)) continue;
          const r = s.getBoundingClientRect();
          if (r.top < br.bottom - 2) continue; // beside it, or above
          if (r.right <= br.left || r.left >= br.right) continue; // not under it
          const gap = Math.round(r.top - br.bottom);
          if (gap < below) out.push({ kind: 'below', gap, btn: name(b), next: name(s), text: (b.textContent || '').trim().slice(0, 40) });
          found = true;
          break;
        }
      }
    }
    return out;
  }, [below, beside] as const);
}

async function cli(...argv: string[]) {
  const out: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: () => undefined });
  return { code, out: out.join('\n') };
}

describe.skipIf(!PW)('buttons have room around them', () => {
  it('no button touches the block under it or the button beside it: main pages, Haze and Dusk, 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-btnspace-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const H = (kind: string, n: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${n}, workspace: acme }\n`;
    writeFileSync(join(agents, 'knowledge.yaml'), [
      `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
      `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
      `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  match: { projects: [PAY] }`,
    ].join('\n---\n'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'billing node group' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'ok', links: [] },
    }));
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const st = openProfileState(join(dir, 'data'), 'acme');
    st.knowledge('acme').addFact({ node: 'service:billing', text: 'Billing runs in two regions.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    st.knowledge('acme').addFact({ node: 'service:billing', text: 'The billing database is backed up nightly.', status: 'proposed', source: { kind: 'person', by: 'anna' } });
    st.close();
    for (let i = 1; i <= 4; i++) await cli('task', 'new', `PAY-${i}`, `Resize the billing node group, step ${i}`, ...common);

    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const base = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    const found: Record<string, Touch[]> = {};
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(`${base}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-itab]', { timeout: 20_000 });

      // the audit walks on: every page the menu, the tabs and the pages link to (two steps out), once each
      let pages = PAGES;
      if (AUDIT) {
        const seen = new Set(PAGES.map((p) => p.hash));
        const more: typeof PAGES = [];
        const perView: Record<string, number> = {};
        let wave = PAGES.map((p) => p.hash);
        for (let step = 0; step < 2; step++) {
          const next: string[] = [];
          for (const hash of wave) {
            await page.evaluate((x) => { location.hash = x; }, hash);
            await page.waitForTimeout(900);
            const links = await page.evaluate(() => [...document.querySelectorAll('a[href^="#"]')].map((a) => a.getAttribute('href')!));
            for (const l of links) {
              const key = l.split('?')[0]!.split('/').slice(0, 3).join('/');
              const v = key.split('/')[0]!;
              if (seen.has(key) || (perView[v] ?? 0) >= 10 || /^#(logout|top)?$/.test(key)) continue;
              seen.add(key); perView[v] = (perView[v] ?? 0) + 1;
              more.push({ name: key.slice(1).replace(/[^a-z0-9]+/gi, '-'), hash: l }); next.push(l);
            }
          }
          wave = next;
        }
        pages = [...PAGES, ...more.slice(0, 120)];
      }

      for (const theme of ['haze', 'dark']) {
        for (const [w, ht] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width: w, height: ht });
          await page.evaluate((t) => localStorage.setItem('dop-theme', t), theme);
          await page.goto(`${base}/#inbox`);
          await page.waitForSelector('[data-itab]', { timeout: 20_000 });
          for (const pg of pages) {
            await page.evaluate((x) => { location.hash = x; }, pg.hash);
            await page.waitForTimeout(AUDIT ? 1000 : 700);
            if (pg.open) {
              const el = await page.$(pg.open);
              if (el && await el.isVisible()) { await el.click(); await page.waitForTimeout(400); }
            }
            const t = await touches(page, AUDIT ? 8 : 6, 6);
            if (t.length) found[`${theme} ${w} ${pg.name} (${pg.hash})`] = t;
            if (SHOTS && theme === 'haze' && PAGES.includes(pg)) await page.screenshot({ path: join(SHOTS, `${pre}${pg.name}-${w}.png`), fullPage: true });
            if (pg.open) await page.keyboard.press('Escape');
          }
        }
      }
    } finally {
      await b.close();
      ac.abort();
    }
    if (AUDIT) { writeFileSync(AUDIT, JSON.stringify(found, null, 1)); return; }
    expect(found).toEqual({});
  }, 900_000);
});
