/**
 * Screenshots of the navigation (SPEC §11.0): the Inbox with its strip, Sources with feeds in every state, a feed's
 * page, Settings, at 1440 and 390 px. Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>.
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

describe.runIf(!!PW && !!SHOTS)('navigation screenshots', () => {
  it('inbox, sources, a feed, settings; 1440 and 390', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-nav-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] } }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const out: string[] = [];
    await run(['api', 'token', 'add', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
    const token = out[0]!.split('\n')[0]!;
    await run(['task', 'new', 'PLAT-7', 'Resize staging node group', ...common], { out: () => undefined, err: () => undefined });
    // 24 hours of volume: Slack flowing, Jira read until its connection went, SKT read until it was switched off
    const st = openProfileState(join(dir, 'data'), 'acme');
    const now = Date.now();
    for (let i = 23; i >= 0; i--) {
      const at = now - i * 3_600_000 - 60_000;
      st.addPollerRun({ component: 'slack:devops-slack', ok: true, read: 3 + ((i * 7) % 11), byCode: 3, byModel: 1, at });
      if (i > 4) st.addPollerRun({ component: 'intake:jira:platform-jira', ok: i !== 9, ...(i === 9 ? { error: 'HTTP 502 from the tracker' } : {}), read: (i * 5) % 6, byCode: 2, byModel: 0, at });
      if (i > 2) st.addPollerRun({ component: 'source:skt-staging', ok: true, read: 6, byCode: 6, at });
    }
    st.close();
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const b = await chromium.launch();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      const go = async (hash: string, sel: string) => { await page.goto(`http://127.0.0.1:${port}/${hash}`); await page.waitForSelector(sel); await page.waitForTimeout(400); };
      await page.goto(`http://127.0.0.1:${port}/#sources`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.goto(`http://127.0.0.1:${port}/#settings/infrastructure/operators`);
      await page.click('[data-op-open=skt-staging]');
      await page.waitForSelector('[data-op="Source/skt-staging"] button[data-sw]');
      // SKT off with a reason: "paused" (it ran before)
      await page.fill('[data-op="Source/skt-staging"] input', 'kernel upgrade on staging this week');
      await page.click('[data-op="Source/skt-staging"] button[data-sw]');
      await page.waitForSelector('[data-op="Source/skt-staging"][data-switch=off]');
      await page.waitForTimeout(2500); // the loop reads the subnet source once (no cluster here: it fails)
      for (const [w, tag] of [[1440, '1440'], [390, '390']] as const) {
        await page.setViewportSize({ width: w, height: w === 390 ? 844 : 900 });
        await go('#inbox', '[data-sources-strip]');
        await page.screenshot({ path: join(SHOTS!, `${tag}-1-inbox.png`), fullPage: w !== 390 });
        await go('#sources', '[data-blk=services] [data-feed]');
        await page.screenshot({ path: join(SHOTS!, `${tag}-2-sources.png`), fullPage: true });
        if (w === 1440) {
          await page.click('[data-add-source] > summary');
          await page.screenshot({ path: join(SHOTS!, `${tag}-3-sources-add-menu.png`) });
          await page.click('[data-add-source] > summary');
        }
        await go(`#settings/infrastructure/pollers/${encodeURIComponent('slack:devops-slack')}`, '[data-poller-page]');
        await page.screenshot({ path: join(SHOTS!, `${tag}-4-source-detail.png`), fullPage: true });
        await go('#settings/access/rules', '[data-q=rules]');
        await page.screenshot({ path: join(SHOTS!, `${tag}-5-settings.png`), fullPage: true });
      }
      await page.screenshot({ path: join(SHOTS!, '390-6-menu.png'), clip: { x: 0, y: 0, width: 390, height: 260 } });
    } finally { await b.close(); ac.abort(); }
  }, 180_000);
});
