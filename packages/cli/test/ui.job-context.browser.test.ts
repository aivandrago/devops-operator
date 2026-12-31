/**
 * The Context of a job (owner 2026-12-22): what each model call of a task gets from the knowledge, inside the job's
 * session (#inbox/tasks/<task>/context), grouped by the node each item sits on under its path, every place, fact and
 * doc chunk a link into Knowledge, and Back returning to the Context as it was. The old #knowledge/preview/<task>
 * lands there. Sample data only; the scripted model never leaves the machine.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { openProfileState } from '@devops-operator/state';
import { serve } from '../src/serve.js';

type Page = import('playwright-core').Page;

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function cli(...argv: string[]) {
  const out: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: () => undefined });
  return { code, out: out.join('\n') };
}
const hash = (page: Page) => page.evaluate(() => location.hash);

/** WCAG 2 contrast by computed style, as ui.inbox-style: AA everywhere, 7:1 for text in the body ink. */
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

describe.skipIf(!PW)('the Context of a job', () => {
  it('redirect, groups by where it came from, links to the place, the fact and the doc, Back to the Context as it was, actions, a phone', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-ctx-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
    writeFileSync(join(agents, 'knowledge.yaml'), [
      `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
      `${H('OrgUnit', 'platform')}spec: { level: department, title: Platform, parent: acme-co }`,
      `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: platform }`,
      `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  environments: [staging, prod]\n  match: { projects: [PAY] }`,
      // a service nothing is known about, owned by a team with people: its gap card asks them
      `${H('OrgUnit', 'books')}spec: { level: team, title: Books, parent: platform, owners: [maria] }`,
      `${H('Service', 'ledger')}spec:\n  title: Ledger\n  team: books\n  match: { projects: [LED] }`,
    ].join('\n---\n'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'billing node group' }], questions: ['Which size?'], tags: [] },
      report: { outcome: 'done', summary: 'ok', links: [] },
    }));
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const st = openProfileState(join(dir, 'data'), 'acme');
    const k = st.knowledge('acme');
    const anna = { kind: 'person' as const, by: 'anna' };
    const top = k.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: anna, always: true });
    const own = k.addFact({ node: 'service:billing', text: 'Resize the billing node group in acme/infra under billing/; it takes ten minutes to roll.', status: 'confirmed', source: anna });
    // from above, matched on one general word: shown, but marked a weak match
    const weakF = k.addFact({ node: 'org:platform', text: 'The cluster agent lists every group it sees.', status: 'confirmed', source: anna });
    k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod node group: resize one node at a time.', status: 'confirmed', source: { kind: 'learned', by: 'learn', confidence: 0.82 } });
    // more than the budget holds: what does not fit goes into its own fold
    for (let i = 1; i <= 18; i++) k.addFact({ node: 'service:billing', text: `Billing note ${i}: ${'check the plan, watch the rollout and the alerts, then write down what changed; '.repeat(8)}`, status: 'confirmed', source: anna });
    k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: '4f1c2e9a7b', bytes: 900, chunks: [
      { heading: 'Runbook > Resize the node group', text: '## Resize the node group\n\nChange the billing node group size in billing/main.tf, run terraform plan, open the PR.' }] });
    st.close();
    await cli('task', 'new', 'PAY-12', 'Resize the billing node group', ...common);
    await cli('task', 'new', 'OPS-3', 'Wildcard in a bound role', ...common);
    await cli('task', 'new', 'LED-1', 'Close the ledger month', ...common);

    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '300ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const base = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      // the old address lands in the job's Context
      await page.goto(`${base}/#knowledge/preview/PAY-12`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForFunction(() => location.hash === '#inbox/tasks/PAY-12/context');
      await page.waitForSelector('[data-job-context="PAY-12"] [data-cx-item]');
      expect(await page.getAttribute('[data-job-view=context]', 'aria-current')).toBe('page');
      expect(await page.locator('[data-job-row="PAY-12"].on').count()).toBe(1);
      expect(await page.locator('[data-knowledge-tab=preview]').count()).toBe(0);

      // grouped by where it came from: each group under its path, company first, the place itself marked
      const cx = '[data-job-context="PAY-12"]';
      // what the screen is for, in one line; what was given (recorded) apart from what it would get now
      expect(await page.textContent(`${cx} [data-cx-purpose]`)).toContain('What dop knew when it worked on this task');
      await page.waitForSelector(`${cx} [data-cx-recorded-line="same"], ${cx} [data-cx-recorded-line="differs"]`, { timeout: 30_000 });
      expect(await page.locator(`${cx} [data-cx-gap]`).count()).toBe(0); // billing has facts of its own
      const inn = `${cx} [data-cx-in]`; // what goes in (the fold below holds what did not fit, grouped the same way)
      // every item once, saying which calls get it
      expect(await page.getAttribute(`${cx} [data-cx-call="all"]`, 'aria-pressed')).toBe('true');
      expect(await page.locator(`${inn} [data-cx-item="F${own.id}"]`).count()).toBe(1);
      // the same for every call here: said once above the list, not on each row
      expect(await page.textContent(`${cx} [data-cx-common]`)).toMatch(/^All \d+ calls get the same \d+ items\.$|go to every call/);
      expect(await page.locator(`${inn} [data-cx-item="F${weakF.id}"][data-cx-weak]`).count()).toBe(1);
      expect(await page.textContent(`${inn} [data-cx-item="F${weakF.id}"] .cxweak`)).toBe('weak match');
      expect(await page.locator(`${inn} [data-cx-item="F${own.id}"][data-cx-weak]`).count()).toBe(0);
      expect(await page.$$eval(`${inn} [data-cx-path="service:billing"] [data-cx-crumb]`, (xs) => xs.map((x) => x.getAttribute('data-cx-crumb')))).toEqual(['org:acme-co', 'org:platform', 'org:payments', 'service:billing']);
      expect(await page.getAttribute(`${inn} [data-cx-path="service:billing"] [data-cx-crumb="org:payments"]`, 'href')).toBe('#knowledge/node/team/payments');
      expect(await page.textContent(`${inn} [data-cx-node="org:acme-co"] [data-cx-item="F${top.id}"] [data-cx-reason]`)).toBe('always given');
      expect(await page.textContent(`${inn} [data-cx-node="service:billing"] [data-cx-item="F${own.id}"] [data-cx-reason]`)).toMatch(/^search #\d+ · own node$/);
      expect(await page.textContent(`${inn} [data-cx-item="F${own.id}"] [data-cx-conf]`)).toBe('by a person');
      expect(await page.textContent(`${inn} [data-cx-item="F${own.id}"] [data-cx-age]`)).toMatch(/ago$/);
      expect(Number(await page.getAttribute(`${inn} [data-cx-item="F${own.id}"] [data-cx-tokens]`, 'data-cx-tokens'))).toBeGreaterThan(5);
      const prod = await page.$(`${cx} [data-cx-node="service:billing/env:prod"]`);
      if (prod) expect(await page.textContent(`${cx} [data-cx-node="service:billing/env:prod"] [data-cx-conf]`)).toBe('82% sure');
      if (SHOTS) { await page.mouse.move(5, 5); await page.screenshot({ path: join(SHOTS, 'context-1440-dusk.png'), fullPage: true }); }
      expect(await page.locator(`${cx} [data-cx-item]`).evaluateAll((xs) => xs.filter((x) => /(^|\s)null(\s|$)/.test(x.textContent || '')).length)).toBe(0);
      // a search hit: its rank in the call and a bar against the best; the raw score only in the tip
      expect(await page.getAttribute(`${inn} [data-cx-item="F${own.id}"] [data-cx-rank]`, 'title')).toMatch(/^search score [\d.e-]+ \(rank \d+ of \d+ in this call\)$/);
      // one meta line; the actions only on hover, focus or the selected row
      const r2 = await page.$eval(`${inn} [data-cx-item="F${own.id}"] .jcx-r2`, (x) => { const r = x.getBoundingClientRect(); return r.height / parseFloat(getComputedStyle(x).lineHeight || '18'); });
      expect(r2).toBeLessThan(1.6);
      expect(await page.isVisible(`${inn} [data-cx-item="F${own.id}"] [data-cx-wrong]`)).toBe(false);
      await page.hover(`${inn} [data-cx-item="F${own.id}"] [data-cx-reason]`);
      expect(await page.isVisible(`${inn} [data-cx-item="F${own.id}"] [data-cx-wrong]`)).toBe(true);
      // a big group shows its first five, then "Show N more"
      const big = `${inn} [data-cx-node="service:billing"]`;
      const shown = await page.locator(`${big} [data-cx-item]`).count();
      expect(shown).toBe(5);
      await page.click(`${big} [data-cx-show-more]`);
      expect(await page.locator(`${big} [data-cx-item]`).count()).toBeGreaterThan(5);
      // a long text: two lines, a click shows all of it (and selects the row)
      const clamp = `${big} [data-cx-item]:has-text("Billing note") [data-cx-text]`;
      const h0 = await page.locator(clamp).first().evaluate((x) => x.getBoundingClientRect().height);
      await page.locator(clamp).first().click();
      expect(await page.locator(clamp).first().evaluate((x) => x.getBoundingClientRect().height)).toBeGreaterThan(h0 * 1.5);
      // the budget: tokens against it; what did not fit in a fold of its own
      const [used, budget] = (await page.getAttribute(`${cx} [data-cx-budget]`, 'data-cx-budget'))!.split('/').map(Number);
      expect(budget).toBe(2000);
      expect(used).toBeLessThanOrEqual(budget!);
      expect(Number(await page.getAttribute(`${cx} [data-cx-excluded]`, 'data-cx-excluded'))).toBeGreaterThan(0);
      expect(await page.locator(`${cx} [data-cx-excluded][open]`).count()).toBe(0);
      // contrast: AA, body text 7:1, dusk and day (the path chips included)
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
        await page.waitForTimeout(400); // the buttons' colour transitions end
        expect(await contrastIssues(page, cx), theme).toEqual([]);
      }
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      // a long list: the call chips and the budget stay in view while it scrolls
      expect(await page.locator(`${cx} [data-cx-head=sticky]`).count()).toBe(1);
      await page.evaluate(() => scrollTo(0, 900));
      expect(await page.$eval(`${cx} [data-cx-head]`, (x) => Math.round(x.getBoundingClientRect().top))).toBeLessThanOrEqual(70);
      await page.evaluate(() => scrollTo(0, 0));
      await page.click(`${cx} [data-cx-excluded] > summary`);
      await page.waitForFunction(() => location.hash.endsWith('?ex=1'));
      // a doc chunk links to the document at that part
      const dref = await page.$eval(`${cx} [data-cx-ref^="D"]`, (x) => x.getAttribute('data-cx-ref')).catch(() => null);

      // a place on the path: its Knowledge page; Back returns to the Context as it was (the fold open, the same place)
      await page.evaluate(() => scrollTo(0, 300));
      const y0 = await page.evaluate(() => scrollY);
      await page.click(`${inn} [data-cx-path="service:billing"] [data-cx-crumb="org:payments"]`);
      await page.waitForSelector('[data-knode="org:payments"]');
      expect(await hash(page)).toBe('#knowledge/node/team/payments');
      await page.goBack();
      await page.waitForSelector(`${cx} [data-cx-excluded][open]`);
      expect(await hash(page)).toBe('#inbox/tasks/PAY-12/context?ex=1');
      await page.waitForSelector(`${cx}[data-cx-restored]`);
      expect(Math.abs(await page.evaluate(() => scrollY) - y0)).toBeLessThanOrEqual(2);

      // a fact: on its node page, scrolled to and highlighted
      await page.click(`${inn} [data-cx-item="F${own.id}"] [data-cx-ref]`);
      await page.waitForSelector(`[data-knode-fact="${own.id}"].kfocus`);
      expect(await hash(page)).toBe(`#knowledge/node/service/billing?fact=${own.id}`);
      expect(await page.evaluate((id) => { const r = document.querySelector(`[data-knode-fact="${id}"]`)!.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }, own.id)).toBe(true);
      await page.goBack();
      await page.waitForSelector(`${inn} [data-cx-item="F${own.id}"]`);
      // the doc chunk
      if (dref) {
        await page.click(`${cx} [data-cx-ref="${dref}"]`);
        await page.waitForSelector(`[data-chunk="${dref.slice(1)}"].kfocus`);
        expect(await hash(page)).toMatch(/^#knowledge\/service\/billing\?doc=gitea%3Aacme%2Fbilling&path=docs%2Frunbook\.md&chunk=\d+$/);
        await page.goBack();
        await page.waitForSelector(`${cx} [data-cx-item]`);
      }
      // Edit: the fact in Knowledge with its editor open (the row selected first: its actions show)
      await page.click(`${inn} [data-cx-item="F${own.id}"] [data-cx-text]`);
      await page.click(`${inn} [data-cx-item="F${own.id}"] [data-cx-edit]`);
      await page.waitForSelector(`[data-knode-fact="${own.id}"].kfocus textarea[aria-label="Text of F${own.id}"]`);
      await page.goBack();
      await page.waitForSelector(`${inn} [data-cx-item="F${own.id}"]`);

      // another call: its own address; Back to the first
      await page.click(`${cx} [data-cx-call="plan"]`);
      await page.waitForSelector(`${cx} [data-cx-call="plan"][aria-pressed=true]`);
      expect(await hash(page)).toBe('#inbox/tasks/PAY-12/context?call=plan&ex=1');
      // a call shows only what differs from what every call gets
      expect(await page.getAttribute(`${cx} [data-cx-diff]`, 'data-cx-diff')).toMatch(/^\+\d+\/-\d+$/);
      await page.goBack();
      await page.waitForSelector(`${cx} [data-cx-call="all"][aria-pressed=true]`);

      // Mark wrong: a correction waits in Knowledge → To review; the fact stays
      const waiting = () => page.evaluate(() => Number(document.querySelector('nav a[href="#knowledge"] .n')?.textContent || 0));
      const before = await waiting();
      await page.click(`${inn} [data-cx-item="F${own.id}"] [data-cx-wrong]`);
      await page.fill(`[data-cx-wrong-text="${own.id}"]`, 'The billing node group lives in acme/billing-infra now.');
      await page.click(`[data-cx-wrong-send="${own.id}"]`);
      await page.waitForSelector(`[data-cx-wrong-done="${own.id}"]`);
      // (the badge counts the desk's items: the correction, and its pair with the fact it corrects when they look alike)
      await expect.poll(waiting, { timeout: 15_000 }).toBeGreaterThan(before);
      // Pin for this service: always given to its steps from now on
      await page.click(`${inn} [data-cx-item="F${own.id}"] [data-cx-pin]`);
      await page.waitForFunction((id) => document.querySelector(`[data-job-context] [data-cx-in] [data-cx-item="F${id}"]`)?.getAttribute('data-cx-why') === 'always', own.id, { timeout: 15_000 });

      // nothing specific known (no service here): a gap card; a fact added right there
      await page.goto(`${base}/#inbox/tasks/OPS-3/context`);
      await page.waitForSelector('[data-job-context="OPS-3"] [data-cx-gap]');
      await page.click('[data-job-context="OPS-3"] [data-cx-gap-add]');
      await page.fill('[data-job-context="OPS-3"] [data-cx-gap-text]', 'Bound roles with wildcards are reviewed by the platform team.');
      await page.click('[data-job-context="OPS-3"] [data-cx-gap-save]');
      await page.waitForSelector('[data-job-context="OPS-3"] [data-cx-gap-saved]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'context-gap-1440-dusk.png'), fullPage: true });

      // a service nothing is known about: Ask a person, the question prefilled and editable, to its owners; no model
      const led = '[data-job-context="LED-1"]';
      await page.goto(`${base}/#inbox/tasks/LED-1/context`);
      await page.waitForSelector(`${led} [data-cx-gap]`);
      await page.click(`${led} [data-cx-gap-ask]`);
      expect(await page.inputValue(`${led} [data-cx-ask-text]`)).toBe('What should dop know about Ledger for: Close the ledger month?');
      await page.fill(`${led} [data-cx-ask-text]`, 'What should dop know about Ledger before a month is closed?');
      await page.click(`${led} [data-cx-ask-send]`);
      await page.waitForSelector(`${led} [data-cx-asked]`);
      expect(await page.textContent(`${led} [data-cx-asked]`)).toContain('Asked maria');
      expect(await page.locator(`${led} [data-cx-gap-ask]`).count()).toBe(0); // sent once; the line stays through redraws
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'context-ask-1440-dusk.png'), fullPage: true });
      // the question waits in Needs you, says who asked whom, and its answer is a fact on Ledger
      await page.goto(`${base}/#inbox/needs`);
      const qa = await page.waitForSelector('[data-question]:has-text("before a month is closed")', { state: 'attached', timeout: 15_000 });
      const qid = await qa.getAttribute('data-question');
      expect(await page.textContent(`[data-question="${qid}"] .vb`)).toBe('platform-lead asks maria');
      // and in the job's chat
      await page.goto(`${base}/#inbox/tasks/LED-1`);
      await page.waitForSelector(`[data-job-detail="LED-1"] [data-question="${qid}"]`, { state: 'attached', timeout: 15_000 });
      await page.goto(`${base}/#inbox/needs`);
      const qrow = page.locator(`[data-needs-top] .nrow[data-key="q:${qid}"]`);
      await qrow.waitFor();
      expect(await qrow.textContent()).toContain('platform-lead asks maria');
      await qrow.locator('[data-row-open]').click();
      const qcard = page.locator(`[data-needs-top] [data-question="${qid}"]`);
      await qcard.locator('[data-q-answer=q1]').waitFor({ state: 'visible' });
      await qcard.locator('[data-q-answer=q1]').fill('Ledger months close on the 3rd working day; never re-open one.');
      await page.click(`[data-q-send="${qid}"]`);
      // the page redraws: the question moves to the answered ones, with the fact it became
      const done = `[data-q-result="${qid}"] [data-q-saved]:not([data-q-saved=""]), [data-question-answered="${qid}"] [data-q-saved]:not([data-q-saved=""])`;
      await page.waitForSelector(done, { state: 'attached', timeout: 15_000 });
      expect(await page.locator(done).first().textContent()).toContain('on Ledger');
      await page.goto(`${base}/#inbox/tasks/PAY-12/context`);
      await page.waitForSelector(`${cx} [data-cx-item]`);
      // the Session view is one click away, and back
      await page.click('[data-job-view=session]');
      await page.waitForSelector('[data-job-detail="PAY-12"] [data-job-timeline]');
      expect(await hash(page)).toBe('#inbox/tasks/PAY-12');
      await page.click('[data-job-view=context]');
      await page.waitForSelector(`${cx} [data-cx-item]`);

      // a phone: the Context full-screen with Back to the list; nothing sticks out
      const phone = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.goto(`${base}/`);
      await phone.evaluate(() => localStorage.setItem('dop-theme', 'dark'));
      await phone.goto(`${base}/#inbox/tasks/PAY-12/context`);
      await phone.fill('input[aria-label="API token"]', token);
      await phone.click('button:has-text("Sign in")');
      await phone.waitForSelector(`${cx} [data-cx-item]`);
      expect(await phone.isVisible('[data-job-back]')).toBe(true);
      // the views sit above the Context, not at the end of the page
      expect(await phone.$eval('[data-job-views]', (x) => x.getBoundingClientRect().top)).toBeLessThan(await phone.$eval(`${cx} [data-cx-purpose]`, (x) => x.getBoundingClientRect().top));
      expect(await phone.isVisible('[data-jobs-list]')).toBe(false);
      await phone.waitForTimeout(200);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (SHOTS) await phone.screenshot({ path: join(SHOTS, 'context-390-dusk.png'), fullPage: true });
      await phone.click(`${inn} [data-cx-item="F${own.id}"] [data-cx-ref]`);
      await phone.waitForSelector(`[data-knode-fact="${own.id}"].kfocus`);
      await phone.goBack();
      await phone.waitForSelector(`${cx} [data-cx-item]`);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); ac.abort(); }
  }, 180_000);
});
