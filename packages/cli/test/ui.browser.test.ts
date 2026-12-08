/**
 * The dashboard in a real browser (M6 acceptance: approving in the UI resumes the task).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core> and a Chromium it can launch; skipped otherwise.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { Script } from 'node:vm';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { stepAt, totp } from '@devops-operator/core';
import { openWorkspaceState } from '@devops-operator/state';
import { serve, uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;

async function cli(...argv: string[]) {
  const out: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: () => undefined });
  return { code, out: out.join('\n') };
}

describe('ui files', () => {
  it('serves the page and nothing outside the ui folder', () => {
    expect(uiFile('/index.html')!.type).toContain('text/html');
    expect(uiFile('/../package.json')).toBeUndefined();
    expect(uiFile('/%2e%2e/package.json')).toBeUndefined();
    expect(uiFile('/nope.html')).toBeUndefined();
  });
  it('the page script parses (CI has no browser)', () => {
    const html = uiFile('/index.html')!.body.toString('utf8');
    const code = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(() => new Script(code)).not.toThrow();
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/); // data only as text
  });
});

describe.runIf(!!PW)('dashboard in a browser', () => {
  it('sign in, approve in the inbox, the task runs to Done', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: [] },
      report: { outcome: 'done', summary: 'node group resized (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const token = (await cli('api', 'token', 'add', 'platform-lead', ...common)).out.split('\n')[0]!;
    await cli('task', 'new', 'PLAT-7', 'Resize staging node group', ...common);
    // two findings the daily scan would have made
    const st = openWorkspaceState(join(dir, 'data'), 'acme');
    for (const [key, title, hours] of [['approval-wait', 'Approvals wait 4.2 h (median of 9)', 31.5], ['rework', '3 tickets reopened after Done or Failed', null]] as const) {
      st.upsertFinding({ workspace: 'acme', key, kind: 'bottleneck', title, figure: 4.2, data: { tasks: ['PLAT-1', 'PLAT-2'] }, proposal: 'Add a second approver for stage; keep four-eyes on prod.', hours });
    }
    st.close();

    const ac = new AbortController();
    let port = 0;
    const listening = new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '200ms', ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    await listening;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); }); // confirm() before Delete
      page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401)/.test(m.text())) errors.push(m.text()); }); // expected refusals
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('h2[data-sec=approvals][data-n="1"]');
      expect(await page.textContent('.card')).toContain('PLAT-7');
      await page.waitForSelector('#livedot.on');
      expect(await page.textContent('#livetxt')).toBe('live');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-inbox.png') });
      await page.click('.card button.pri');
      await page.waitForSelector('h2[data-sec=approvals][data-n="0"]', { timeout: 10_000 }); // the SSE refresh redraws the inbox
      await page.goto(`http://127.0.0.1:${port}/#task/PLAT-7`);
      await page.waitForSelector('.pill.ok >> text=Done', { timeout: 10_000 });
      expect(await page.textContent('table')).toContain('approved by platform-lead');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-task.png'), fullPage: true });

      // the overview pages: the day of the task, what comes back, the fleet
      await page.goto(`http://127.0.0.1:${port}/#day`);
      await page.waitForSelector('[data-lane="PLAT-7"] .sg[data-kind=you]');
      expect(await page.locator('[data-lane="PLAT-7"] .mk.ok').count()).toBe(1);
      await page.click('[data-range="15m"]');
      await page.waitForSelector('[data-range="15m"].pri');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-day.png'), fullPage: true });
      await page.goto(`http://127.0.0.1:${port}/#improve`);
      await page.waitForSelector('[data-what="p6-terraform-change"]');
      expect(await page.textContent('[data-what="p6-terraform-change"]')).toContain('h');
      expect(await page.textContent('[data-finding="approval-wait"]')).toContain('~31.5 h a month (estimate)');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-improve.png'), fullPage: true });
      // Create ticket: the draft first, nothing filed; no tracker here, so the key of one filed by hand
      await page.click('[data-finding="approval-wait"] [data-ticket]');
      await page.waitForSelector('[data-draft] pre.draft');
      expect(await page.textContent('pre.draft')).toContain('Tickets: PLAT-1, PLAT-2');
      expect(await page.locator('[data-confirm]').count()).toBe(0);
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-finding-draft.png'), fullPage: true });
      await page.fill('[data-ticket-key]', 'PLAT-99');
      await page.click('[data-record]');
      await page.waitForSelector('[data-finding="approval-wait"]', { state: 'detached' });
      await page.click('[data-finding="rework"] [data-dismiss]');
      await page.waitForSelector('[data-finding="rework"]', { state: 'detached' });
      await page.click('[data-scan]');
      await page.waitForSelector('.toast.on >> text=Scanned');
      await page.goto(`http://127.0.0.1:${port}/#fleet`);
      await page.waitForSelector('[data-agents]');
      expect(await page.textContent('[data-agents]')).toContain('terraform-specialist');
      await page.waitForSelector('[data-fleet-op="Source/skt-staging"]');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-fleet.png'), fullPage: true });
      // a reload keeps the session (cookie), and the kill switch needs a reason
      await page.goto(`http://127.0.0.1:${port}/#inbox`);
      await page.click('text=Stop everything in this workspace');
      await page.waitForSelector('.toast.on >> text=the kill switch needs a reason');

      // Settings → Operators: off with why, Undo, and a never-on connection that waits for a second person
      await page.goto(`http://127.0.0.1:${port}/#settings`);
      const skt = page.locator('[data-op="Source/skt-staging"]');
      await skt.locator('input').fill('not needed in staging');
      await skt.locator('button[data-sw]').click();
      await page.waitForSelector('[data-op="Source/skt-staging"] [data-state=off]');
      expect(await skt.textContent()).toContain('platform-lead');
      expect(await skt.textContent()).toContain('not needed in staging');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-settings.png'), fullPage: true });
      await page.click('.toast.on button:has-text("Undo")');
      await page.waitForSelector('[data-op="Source/skt-staging"] [data-state=on]');
      await page.locator('[data-op="Source/alert-prom-staging"] button[data-sw]').click();
      await page.waitForSelector('[data-op="Source/alert-prom-staging"] .pend');
      expect(await page.textContent('[data-op="Source/alert-prom-staging"] .pend')).toContain('you cannot approve your own change');

      // the second person signs in with a one-time code (the Code tab opens first once there are users)
      const boris = /secret=([A-Z2-7]+)/.exec((await cli('api', 'user', 'add', 'boris', '--roles', 'platform-lead', ...common)).out)![1]!;
      const other = await (await b.newContext()).newPage();
      other.on('pageerror', (e) => errors.push(e.message));
      await other.goto(`http://127.0.0.1:${port}/#settings`);
      await other.waitForSelector('[data-login=code].pri');
      await other.fill('input[aria-label="Name"]', 'boris');
      await other.fill('input[aria-label="Code"]', '000000');
      await other.click('button:has-text("Sign in")');
      await other.waitForSelector('.login .err >> text=wrong name or code');
      await other.fill('input[aria-label="Code"]', totp(boris, stepAt(Date.now())));
      await other.click('button:has-text("Sign in")');
      await other.locator('[data-op="Source/alert-prom-staging"] .pend button.pri').click();
      await other.waitForSelector('[data-op="Source/alert-prom-staging"] [data-state=on]');
      await page.waitForSelector('[data-op="Source/alert-prom-staging"] [data-state=on]', { timeout: 10_000 }); // live on the first page too

      // the resource editor: a playbook through the form, in force at once
      await page.click('[data-res="Playbook/p6-terraform-change"]');
      await page.waitForSelector('[data-check=unchanged]');
      await page.fill('input[data-field=title]', 'Terraform change, reviewed');
      await page.waitForSelector('[data-tier=now]');
      expect(await page.textContent('#edcheck')).toContain('spec.title changed');
      await page.fill('#edwhy', 'clearer title');
      await page.click('#edsave');
      await page.waitForSelector('text=clearer title');
      if (process.env.DOP_SHOTS) await page.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-editor.png'), fullPage: true });

      // an agent that gets apply, in YAML: W1, approved by the second person in their inbox
      await page.goto(`http://127.0.0.1:${port}/#settings`);
      await page.click('[data-res="Agent/terraform-specialist"]');
      await page.waitForSelector('[data-check=unchanged]');
      await page.click('[data-tab=yaml]');
      await page.evaluate(() => {
        const ta = document.getElementById('edyaml') as HTMLTextAreaElement;
        ta.value = ta.value.replace(/allow:\n(\s+)- fmt/, 'allow:\n$1- apply\n$1- fmt');
        ta.dispatchEvent(new Event('input'));
      });
      await page.waitForSelector('[data-tier=W1]');
      expect(await page.textContent('#edcheck')).toContain('terraform-specialist gets apply on terraform-cli');
      await page.click('#edsave');
      await page.waitForSelector('.toast.on >> text=waits for a second person');
      await other.goto(`http://127.0.0.1:${port}/#inbox`);
      await other.waitForSelector('h2[data-sec=config][data-n="1"]');
      if (process.env.DOP_SHOTS) await other.screenshot({ path: join(process.env.DOP_SHOTS, 'ui-proposal.png'), fullPage: true });
      await other.click('[data-proposal] button.pri');
      await other.waitForSelector('.toast.on >> text=is in force');

      // delete a source nobody uses, then restore it from Settings
      await page.goto(`http://127.0.0.1:${port}/#settings`);
      await page.click('[data-res="Source/subnet-aws-org"]');
      await page.waitForSelector('[data-check=unchanged]');
      await page.click('#eddelete');
      await page.waitForSelector('[data-deleted="Source/subnet-aws-org"]');
      expect(await page.locator('[data-res="Source/subnet-aws-org"]').count()).toBe(0);
      await page.click('[data-restore="Source/subnet-aws-org"]');
      await page.waitForSelector('[data-res="Source/subnet-aws-org"]');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      ac.abort();
    }
  }, 60_000);
});
