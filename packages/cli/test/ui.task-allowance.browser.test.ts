/**
 * "Allow all for this task" in a real browser (SPEC §5.10.17, Allow all for this task): on a task's page the person
 * signed in with a code presses the button on a production command card (it names the host), the next W1 command of
 * the task runs without a card and says so in the conversation, the task header shows "Allowance on: W1 on db-1 until
 * HH:MM · End", and End ends it. A scripted model, a fake OpenSSH, sample hosts only. DOP_SHOTS=<dir> writes the
 * previews (1440, haze). Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, ChatService, Operator, ScriptedModel, Settings, generateSshKey, stepAt, totp, type SshRunner } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { memConfig, memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const HOSTKEY = generateSshKey('db-1').publicKey.split(' ').slice(0, 2).join(' ');

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-allow-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'ssh.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: servers, workspace: acme }
spec:
  type: ssh
  credential: ssh-ops
  tools: [{ name: run, tier: W1 }]
  ssh:
    hosts:
      - { name: db-1, address: 192.0.2.20, user: dop, environment: sandbox, production: true, hostKeys: ["${HOSTKEY}"] }
`);
  writeFileSync(join(dir, 'agents/cluster-chat.yaml'), readFileSync(join(dir, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', 'spec:\n  autonomy: assisted\n  environments:\n    sandbox: { W0: approve, W1: approve }\n    dev:'));
  const store = memState();
  const settings = new Settings({ config: memConfig(), store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let n = 0;
  const call = (unit: string, why: string) => ({ tool: 'ssh_run', input: { host: 'db-1', argv: JSON.stringify(['systemctl', 'restart', unit]), why } });
  const model = new ScriptedModel({ structured: {}, agent: () => (n++ === 0
    ? { calls: [call('qa-pool-trim.service', 'the trim job hangs since the night')], text: 'I propose restarting the trim job; it waits for your approval.' }
    : n === 2 ? { calls: [call('qa-pool-trim.timer', 'and its timer, so the next run is on time')], text: 'Restarted the job and its timer.' } : { calls: [], text: 'Both are running again.' }) });
  const runs: string[] = [];
  const runner: SshRunner = {
    async run(r) { runs.push(r.argv.join(' ')); return { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false, ms: 3 }; },
    async keyscan() { return ''; },
  };
  const key = generateSshKey().privateKey;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, ssh: { runner, key: () => key }, twoPerson: false });
  const users = new ApiUsers(join(dir, 'users.json'));
  const seed = users.add('lee', ['platform-lead']).secret;
  const op = new Operator({ store, catalogue: settings.catalogue, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens: new ApiTokens(join(dir, 'tokens.json')), users, chat, twoPerson: false, ui: (p: string) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  store.upsertTask({ key: 'OPS-7', workspace: 'acme', title: 'The pool trim job on db-1 hangs', state: 'Executing', requester: 'lee', env: 'sandbox' });
  return { api, chat, store, runs, code: () => totp(seed, stepAt(Date.now())) };
}

async function shot(page: Page, name: string, focus: string): Promise<void> {
  if (!SHOTS) return;
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.waitForTimeout(300);
  await page.locator(focus).last().evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, `${name}-1440-haze.png`) });
}

describe.runIf(!!PW)('Allow all for this task', () => {
  it('the button names the production host; the next W1 command runs under the allowance with a line; the header shows it and End ends it', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      w.chat.ask('lee', 'the pool trim job hangs, restart it', undefined, 'task:OPS-7');
      await w.chat.idle();
      const page = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${url}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      await page.goto(`${url}/`);
      await page.waitForSelector('[data-login=code].pri');
      await page.fill('input[aria-label="Name"]', 'lee');
      await page.fill('input[aria-label="Code"]', w.code());
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached' });
      await page.goto(`${url}/#task/OPS-7`);
      const btn = '[data-sshcard] [data-ssh-allow-task]';
      await page.waitForSelector(btn, { timeout: 15_000 });
      expect(await page.textContent(btn)).toBe('Allow all for this task · db-1 (production)');
      expect(await page.getAttribute(btn, 'data-host-run')).toBe('db-1');
      expect(await page.getAttribute(btn, 'title')).toContain('for 4 h at most');
      expect(await page.textContent('[data-sshcard] [data-ssh-allow-note]')).toContain('W1 commands on db-1 in this task run without a card for 4 h');
      expect(await page.locator('.tmain [data-allowance]').count()).toBe(0);
      await shot(page, 'card-allow-all', '[data-sshcard]');

      await page.click(btn);
      await page.waitForSelector('[data-allowance-ran]', { timeout: 15_000 });
      expect(w.runs).toEqual(['systemctl restart qa-pool-trim.service', 'systemctl restart qa-pool-trim.timer']);
      expect(await page.textContent('[data-allowance-ran]')).toBe('Ran under your task allowance on db-1: systemctl restart qa-pool-trim.timer');
      // the card count: the approved one only, the second command had none
      expect(await page.locator('[data-sshcard]').count()).toBe(1);
      await page.goto(`${url}/#task/OPS-7`);
      await page.waitForSelector('.tmain [data-allowance]', { timeout: 10_000 });
      expect(await page.textContent('.tmain [data-allowance]')).toMatch(/^Allowance on: W1 on db-1 until \d\d:\d\dproduction · End$/);
      await shot(page, 'allowance-line', '[data-allowance-ran]');
      await shot(page, 'allowance-header', '.tmain [data-allowance]');
      expect(w.store.auditOf(['approval.granted_by_task'])).toHaveLength(1);

      await page.click('.tmain [data-allowance-end]');
      await page.waitForFunction(() => !document.querySelector('.tmain [data-allowance]'), undefined, { timeout: 10_000 });
      expect(w.store.auditOf(['approval.task_grant_ended'])[0]).toMatchObject({ actor: 'lee' });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
