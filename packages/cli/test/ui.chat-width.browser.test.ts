/**
 * One chat width everywhere (owner 2026-12-27: the chat of a job's own page #task/<key> is the width to keep): the chat
 * beside a job's page and the chat beside Inbox → Jobs → that job (#inbox/tasks/<key>) are equally wide at 1280, 1440 and
 * 1920; the Knowledge chat drawer is as wide too; on a phone (390) both are the full width. Sample data only; the scripted
 * model never leaves the machine. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes
 * the previews (haze).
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

const width = (page: Page, sel: string) => page.evaluate((s) => document.querySelector(s)!.getBoundingClientRect().width, sel);

describe.skipIf(!PW)('one chat width', () => {
  it('a job page and Inbox → Jobs → the job: the same chat width at 1280, 1440, 1920 and a phone; the Knowledge drawer too', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-chatw-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
    writeFileSync(join(agents, 'knowledge.yaml'), [
      `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
      `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
      `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  match: { projects: [PAY] }`,
    ].join('\n---\n'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'billing node group' }], questions: ['Which size?'], tags: [] },
      report: { outcome: 'done', summary: 'ok', links: [] },
    }));
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    const st = openProfileState(join(dir, 'data'), 'acme');
    st.knowledge('acme').addFact({ node: 'service:billing', text: 'Billing runs in two regions.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    st.close();
    for (let i = 1; i <= 4; i++) await cli('task', 'new', `PAY-${i}`, `Resize the billing node group, step ${i}`, ...common);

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
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      await page.goto(`${base}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-chatpanel=side] #chatbox');

      const views = [
        { name: 'task', hash: '#task/PAY-3', panel: '.taskdesk [data-chatpanel=side]', ready: '.taskdesk' },
        { name: 'inbox-jobs', hash: '#inbox/tasks/PAY-3', panel: '.desk [data-chatpanel=side]', ready: '[data-job-detail="PAY-3"]' },
      ];
      for (const vp of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(vp);
        const w: Record<string, number> = {};
        for (const v of views) {
          await page.evaluate((x) => { location.hash = x; }, v.hash);
          await page.waitForSelector(v.ready);
          await page.waitForSelector(`${v.panel} #chatbox`, { state: 'attached' });
          await page.evaluate(() => scrollTo(0, 0));
          await page.waitForTimeout(200);
          w[v.name] = await width(page, v.panel);
          if (SHOTS && vp.width !== 1280) await page.screenshot({ path: join(SHOTS, `chat-width-${v.name}-${vp.width}-haze.png`) });
        }
        console.log(`chat width ${vp.width}: ${JSON.stringify(w)}`);
        // the job page's chat is the width: the Inbox's is the same, to the pixel
        expect.soft(Math.abs(w.task! - w['inbox-jobs']!), `${vp.width}: ${JSON.stringify(w)}`).toBeLessThanOrEqual(1);
        if (vp.width === 390) expect.soft(w.task, 'a phone: the full width').toBeGreaterThanOrEqual(389);
        else { expect.soft(w.task, `${vp.width}`).toBeGreaterThanOrEqual(340); expect.soft(w.task, `${vp.width}`).toBeLessThanOrEqual(420); }
        if (vp.width === 1440 || vp.width === 1920) {
          // the Knowledge chat (a drawer from the right) is as wide
          await page.evaluate(() => { location.hash = '#knowledge/node/service/billing'; });
          const ask = await page.waitForSelector('[data-knode-ask]', { timeout: 15_000 });
          await ask.click();
          await page.waitForSelector('[data-kchat].open #chatbox', { state: 'visible' });
          await page.waitForTimeout(250);
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `chat-width-knowledge-${vp.width}-haze.png`) });
          const k = await width(page, '[data-kchat]');
          expect.soft(Math.abs(k - w.task!), `knowledge drawer ${vp.width}: ${k} vs ${w.task}`).toBeLessThanOrEqual(1);
          console.log(`knowledge drawer ${vp.width}: ${k}`);
          await page.click('[data-kchat] .x');
        }
      }
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      ac.abort();
    }
  }, 240_000);
});
