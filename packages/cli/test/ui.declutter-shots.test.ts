/**
 * Screenshots of the calmer pages (SPEC §11.0): Sources with its feeds and connections, an approval card in the Inbox,
 * the kill switch, light and dark, at 1440 and 390 px. Sample data only (a scripted profile; poller runs and service
 * states set on the answers). Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.runIf(!!PW && !!SHOTS)('declutter screenshots', () => {
  it('sources, connections, an approval, the kill switch; light and dark, 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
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
      st.addPollerRun({ component: 'slack:devops-slack', ok: true, read: 3 + ((i * 7) % 11), byCode: 3, byModel: 1, at });
      st.addPollerRun({ component: 'intake:jira:platform-jira', ok: i % 9 !== 4, read: 2 + ((i * 5) % 7), byCode: 2, at });
      if (i > 2) st.addPollerRun({ component: 'source:skt-staging', ok: true, read: 6, byCode: 6, at });
    }
    st.close();
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      // the feeds: every poller read fine a minute ago, but the Jira one failed its last look
      await page.route('**/api/pollers?*', async (route) => {
        const res = await route.fetch();
        const j = await res.json();
        (j.components || []).forEach((c: { id: string; on?: boolean; warn?: unknown; last?: { ok: boolean; at: number; error?: string } }) => {
          if (!/^(intake|slack|source):/.test(c.id)) return;
          const bad = c.id === 'intake:jira:platform-jira';
          c.on = true; delete c.warn;
          c.last = { ...(c.last || {}), ok: !bad, at: Date.now() - 60_000, ...(bad ? { error: 'HTTP 502 from the tracker' } : {}) };
        });
        await route.fulfill({ response: res, json: j });
      });
      // the connections: a mix of states, as a real profile has them
      await page.route('**/api/services', async (route) => {
        const res = await route.fetch();
        const j = await res.json();
        const states = ['ok', 'ok', 'failing', 'ok', 'unknown', 'unset', 'ok', 'unset'];
        (j.services || []).forEach((x: { state: string; reason: string }, i: number) => { x.state = states[i % states.length]!; if (x.state === 'failing') x.reason = 'The last check got HTTP 401: the token was revoked.'; });
        const S: Record<string, string> = { ok: 'ok', off: 'ok', failing: 'attention', unknown: 'attention', unset: 'unset' };
        j.summary = { ok: 0, attention: 0, unset: 0 };
        for (const x of j.services) j.summary[S[x.state]!]++;
        await route.fulfill({ response: res, json: j });
      });
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-needs-top] [data-sec=approvals]', { timeout: 20_000 });
      await page.waitForTimeout(2000);
      const shot = (name: string, full = true) => page.screenshot({ path: join(SHOTS!, `${pre}${name}.png`), fullPage: full });
      for (const theme of ['light', 'dark']) {
        for (const [w, hgt] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width: w, height: hgt });
          await page.evaluate((t) => { localStorage.setItem('dop-theme', t); localStorage.removeItem('dop-conns-open'); }, theme);
          // Sources as it opens, then with the connections open
          await page.goto(`http://127.0.0.1:${port}/#sources`);
          await page.reload();
          await page.waitForSelector('[data-blk=services] [data-feed]');
          await page.waitForTimeout(900);
          await shot(`${w}-${theme}-sources`);
          const head = page.locator('[data-feed="Intake/platform-jira"] [data-feed-head]');
          if (await head.count()) {
            await head.click();
            await page.waitForTimeout(300);
            await page.locator('[data-feed="Intake/platform-jira"]').screenshot({ path: join(SHOTS!, `${pre}${w}-${theme}-feed-open.png`) });
          }
          await page.goto(`http://127.0.0.1:${port}/#sources/connections`);
          await page.waitForSelector('[data-conns=open]');
          await page.waitForTimeout(600);
          await page.locator('[data-blk=services]').screenshot({ path: join(SHOTS!, `${pre}${w}-${theme}-connections.png`) });
          // the Inbox with the approval (and, before, the kill switch at its foot)
          await page.goto(`http://127.0.0.1:${port}/#inbox`);
          await page.waitForSelector('[data-needs-top] [data-sec=approvals]');
          await page.waitForTimeout(900);
          await shot(`${w}-${theme}-inbox`);
          const reject = page.locator('[data-reject]').first();
          if (await reject.count()) {
            await reject.click();
            await page.waitForSelector('[data-reject-why]');
            await page.locator('[data-needs-top]').screenshot({ path: join(SHOTS!, `${pre}${w}-${theme}-reject.png`) });
          }
          const stop = page.locator('[data-kill-open]');
          if (await stop.count()) {
            await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/servers`);
            await page.waitForSelector('[data-kill-open]');
            await page.waitForTimeout(900);
            await page.click('[data-kill-open]');
            await page.waitForSelector('dialog[data-kill-dialog][open]');
            await page.waitForTimeout(200);
            await shot(`${w}-${theme}-stop`, false);
            await page.keyboard.press('Escape');
          }
        }
      }
    } finally { await b.close(); ac.abort(); }
  }, 300_000);
});
