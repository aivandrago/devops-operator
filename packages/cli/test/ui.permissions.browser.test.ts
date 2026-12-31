/**
 * Approve where you are, and permission rules, in a real browser (SPEC §5.10.12, §5.10.17, §5.17): the one person of a
 * profile with the two-person rule off approves a production command card in the chat (typing the host name), "yes"
 * in the chat brings the card back instead of approving, "Allow always…" proposes a rule that the same person approves
 * on the spot, a dashboard session opened with a token steps up with the person's code from the Inbox row, Settings →
 * Permissions lists, tests and removes rules, and /permissions in the chat links there. A scripted model, a fake
 * OpenSSH, sample hosts only. DOP_SHOTS=<dir> writes the previews (1440 and 390, dusk).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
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
import { ddPick } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;

const HOSTKEY = generateSshKey('db-1').publicKey.split(' ').slice(0, 2).join(' ');
const OPS1 = ['du', '-xh', '--max-depth=1', '/var', '/home', '/opt'];
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

/**
 * `solo`: the two-person rule on and lee the solo owner (DOP_SOLO_OWNER); `again`: every question asks for the du card;
 * `slow`: after it asks, the agent goes on looking (uptime on web-1), and that read ends only on `release()`.
 */
function world(o: { permissions?: string; solo?: boolean; again?: boolean; slow?: boolean } = {}) {
  const twoPerson = !!o.solo;
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-perm-'));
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
      - { name: web-1, address: 192.0.2.10, user: dop, environment: staging, hostKeys: ["${HOSTKEY}"] }
      - { name: db-1, address: 192.0.2.20, user: dop, environment: sandbox, production: true, hostKeys: ["${HOSTKEY}"] }
`);
  writeFileSync(join(dir, 'agents/cluster-chat.yaml'), readFileSync(join(dir, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', `spec:\n  autonomy: assisted\n${o.permissions ?? ''}  environments:\n    sandbox: { W0: approve, W1: approve }\n    dev:`));
  const store = memState();
  const config = memConfig();
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let n = 0;
  const model = new ScriptedModel({ structured: {}, agent: () => ((o.again ? n++ % 2 : n++) === 0
    ? { calls: [{ tool: 'ssh_run', input: { host: 'db-1', argv: JSON.stringify(OPS1), why: 'find the biggest folders on the full disk' } }, ...(o.slow ? [{ tool: 'ssh_run', input: { host: 'web-1', argv: '["uptime"]', why: 'is web-1 loaded too' } }] : [])], text: 'The disk of db-1 is 96% full. I propose `du` to find the biggest folders; it waits for your approval.' }
    : { calls: [], text: '/var/lib/docker takes 41G: the images of old builds.' }) });
  const runs: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const runner: SshRunner = {
    async run(r) { if (r.argv[0] === 'uptime') await gate; runs.push(r.argv.join(' ')); const out = '41G\t/var/lib/docker\n3.1G\t/var/log\n'; r.onOutput?.('stdout', out); return { code: 0, stdout: out, stderr: '', timedOut: false, truncated: false, ms: 3 }; },
    async keyscan() { return ''; },
  };
  const key = generateSshKey().privateKey;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, ssh: { runner, key: () => key }, twoPerson });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const users = new ApiUsers(join(dir, 'users.json'));
  const seed = users.add('lee', ['platform-lead']).secret;
  // the owner's dashboard token has the same name: a token is never a person
  const token = tokens.add('lee', ['platform-lead']);
  const op = new Operator({ store, catalogue: settings.catalogue, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens, users, chat, twoPerson, ...(o.solo ? { soloOwner: 'lee' } : {}), ui: (p: string) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, chat, store, settings, runs, token, release, code: () => totp(seed, stepAt(Date.now())) };
}

async function shot(page: Page, name: string, widths = [1440, 390], focus?: string, theme = 'dusk'): Promise<void> {
  if (!SHOTS) return;
  const vp = page.viewportSize()!;
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.waitForTimeout(300);
    if (focus?.includes('[data-chatpanel]')) {
      const t = page.locator('[data-chat-sheet]');
      if (await page.locator('[data-chatpanel].open').count() === 0 && await t.isVisible().catch(() => false)) { await t.click(); await page.waitForTimeout(300); }
    }
    if (focus) await page.locator(focus).last().evaluate((e) => e.scrollIntoView({ block: 'center' }));
    else await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(100);
    await page.screenshot({ path: join(SHOTS, `${name}-${width}-${theme}.png`), fullPage: width === 390 && !focus });
  }
  await page.setViewportSize(vp);
  await page.waitForTimeout(150);
}

async function open(url: string, o: { code?: string; token?: string; theme?: string }, pw: typeof import('playwright-core'), b: import('playwright-core').Browser, errors: string[]): Promise<Page> {
  void pw;
  const page = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })).newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${url}/`);
  await page.evaluate((t) => localStorage.setItem('dop-theme', t), o.theme ?? 'dark');
  await page.goto(`${url}/`);
  if (o.code) {
    await page.waitForSelector('[data-login=code].pri');
    await page.fill('input[aria-label="Name"]', 'lee');
    await page.fill('input[aria-label="Code"]', o.code);
  } else {
    await page.click('[data-login=token]');
    await page.fill('input[aria-label="API token"]', o.token!);
  }
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached' });
  return page;
}

const ask = async (page: Page, text: string) => {
  await page.waitForSelector('[data-chatpanel] #chatbox');
  await page.fill('[data-chatpanel] #chatbox', text);
  await page.press('[data-chatpanel] #chatbox', 'Enter');
};

describe.runIf(!!PW)('approve where you are, and permission rules', () => {
  it('the one person approves a production command in the chat; "yes" is not an approval; Allow always proposes a rule they approve there', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      const page = await open(url, { code: w.code() }, pw, b, errors);
      await page.goto(`${url}/#inbox`);
      await ask(page, 'the disk of db-1 is full, what takes the space?');
      const card = '[data-chatpanel] [data-sshcard]';
      await page.waitForSelector(`${card} [data-sshapprove]`, { timeout: 15_000 });
      expect(await page.getAttribute(card, 'data-may')).toBe('yes');
      expect(await page.textContent(`${card} [data-ssh-rule]`)).toBe('Two-person rule is off: one person approves. db-1 is production: the button names it.');
      // a person signed in with the code: one red button that names the host, nothing to type (owner 2026-12-25)
      expect(await page.textContent(`${card} [data-sshapprove]`)).toBe('Run on db-1 (production)');
      expect(await page.getAttribute(`${card} [data-sshapprove]`, 'class')).toContain('bad');
      expect(await page.getAttribute(`${card} [data-sshapprove]`, 'title')).toContain('on db-1 · sandbox (production) as dop');
      expect(await page.textContent(`${card} [data-sshargv]`)).toBe(OPS1.join(' '));
      expect(await page.locator(`${card} [data-sshreject]`).count()).toBe(1);
      expect(await page.locator(`${card} [data-allow-always]`).count()).toBe(1);
      await shot(page, 'chat-card', [1440, 390], '[data-chatpanel] [data-sshcard]');

      // words: core shows the card again and says why; nothing ran
      await ask(page, 'да');
      await page.waitForFunction(() => document.querySelectorAll('[data-chatpanel] [data-sshcard]').length === 2, undefined, { timeout: 10_000 });
      expect(await page.textContent('[data-chatpanel]')).toContain('Words in the chat do not approve a command');
      expect(w.runs).toEqual([]);

      // Allow always…: the prefix, this host, run at once (it only reads) → a Policy proposal approved right here
      const last = page.locator(card).last();
      await last.locator('[data-aa-open]').click();
      await last.locator('input[data-aa=match][value=prefix]').check();
      expect(await last.locator('input[data-aa=run][value=auto]').isChecked()).toBe(true);
      await shot(page, 'chat-allow-always', [1440, 390], '[data-chatpanel] [data-allow-always][open]');
      await last.locator('[data-aa-propose]').click();
      await page.waitForSelector('[data-chatpanel] [data-aa-done]');
      expect(await page.textContent('[data-chatpanel] [data-aa-done]')).toContain('du -xh *');
      await page.waitForSelector('[data-chatpanel] [data-aa-out] [data-proposal-approve]');
      await shot(page, 'chat-allow-proposed', [1440, 390], '[data-chatpanel] [data-aa-out]');
      await page.click('[data-chatpanel] [data-aa-out] [data-proposal-approve]');
      await page.waitForFunction(() => /is in force/.test(document.body.textContent ?? ''), undefined, { timeout: 10_000 });

      // the card itself: the button that names the host, and it runs; no name box ever comes up
      await shot(page, 'host-button-chat', [1440, 390], '[data-chatpanel] [data-sshcard]');
      await page.locator(card).first().locator('[data-sshapprove]').click();
      await page.waitForSelector('[data-chatpanel] [data-sshstate=approved]', { timeout: 10_000 });
      expect(await page.locator('[data-prod-confirm], [data-stepup-code]').count()).toBe(0);
      expect(w.runs).toEqual([OPS1.join(' ')]);
      expect(w.store.auditOf(['ssh.decided']).at(-1)!.data).toMatchObject({ confirmed: 'db-1', via: 'click', twoPerson: false });

      // /permissions in the chat: core lists the rule, with a link to Settings → Rules & approvals → Permissions
      await ask(page, '/permissions');
      await page.waitForSelector('[data-chatpanel] [data-open-permissions]', { timeout: 10_000 });
      expect(await page.textContent('[data-chatpanel]')).toContain('allow, runs at once: du -xh * on db-1 as dop (du-xh)');
      await page.click('[data-chatpanel] [data-open-permissions]');
      await page.waitForSelector('[data-perm-rule=du-xh]');
      expect(await page.evaluate(() => location.hash)).toBe('#settings/access/rules/permissions');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);

  it('Run on a production host pressed in the chat while the agent still answers: approved at once, out of Needs you, runs when the answer is done; a refusal stays on the card', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world({ slow: true });
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      const page = await open(url, { code: w.code() }, pw, b, errors);
      await page.goto(`${url}/#inbox`);
      await ask(page, 'the disk of db-1 is full, what takes the space?');
      const card = '[data-chatpanel] [data-sshcard]';
      await page.waitForSelector(`${card} [data-sshapprove]`, { timeout: 15_000 });
      expect(await page.textContent(`${card} [data-sshapprove]`)).toBe('Run on db-1 (production)');
      expect(w.chat.sshPending()).toHaveLength(1);

      // a refusal (here: core says no) is on the card, not only in a toast, and stays when the chat draws again
      await page.route('**/api/chat/ssh/approve', (r) => r.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'lee may not approve it (platform-lead may)' }) }));
      await page.click(`${card} [data-sshapprove]`);
      await page.waitForSelector(`${card} [data-ssh-refused]:not([hidden])`);
      expect(await page.textContent(`${card} [data-ssh-refused]`)).toBe('Not run: lee may not approve it (platform-lead may)');
      w.store.audit({ actor: 'chat', kind: 'chat.looked', data: { workspace: 'acme', chat: 'another' } });
      await page.waitForTimeout(600);
      expect(await page.textContent(`${card} [data-ssh-refused]`)).toBe('Not run: lee may not approve it (platform-lead may)');
      await shot(page, 'chat-card-refused', [1440, 390], '[data-chatpanel] [data-sshcard]');
      await page.unroute('**/api/chat/ssh/approve');

      // the agent is still answering (its uptime has not come back): the press counts, the command runs after the answer
      expect(await page.locator('[data-chatpanel] [data-running]').count()).toBe(1);
      await page.click(`${card} [data-sshapprove]`);
      await page.waitForSelector(`${card} [data-sshstate=queued]`, { timeout: 10_000 });
      expect(await page.textContent(`${card} [data-sshstate=queued]`)).toBe("approved by lee · runs when the agent's answer is done");
      expect(await page.locator(`${card} [data-ssh-refused]:not([hidden])`).count()).toBe(0);
      expect(w.chat.sshPending()).toEqual([]); // out of Needs you
      expect(w.runs).toEqual([]);
      await shot(page, 'chat-card-queued', [1440, 390], '[data-chatpanel] [data-sshcard]');
      w.release();
      await page.waitForSelector(`${card} [data-sshstate=approved]`, { timeout: 10_000 });
      await w.chat.idle();
      expect(w.runs).toEqual(['uptime', OPS1.join(' ')]);
      expect(w.store.auditOf(['ssh.decided']).at(-1)).toMatchObject({ actor: 'lee', data: { confirmed: 'db-1', via: 'click', twoPerson: false } });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);

  it('a dashboard session opened with a token: the Inbox row says why and steps up with the person\'s code, which runs it on the named host', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      w.chat.ask('lee', 'the disk of db-1 is full');
      await w.chat.idle();
      const page = await open(url, { token: w.token }, pw, b, errors);
      await page.goto(`${url}/#inbox/needs`);
      const row = '[data-key^="ssh:"]';
      await page.waitForSelector(`${row} .nact [data-sshapprove]`, { timeout: 15_000 });
      await page.click(`${row} .nact [data-sshapprove]`);
      await page.waitForSelector(`${row} [data-stepup] [data-stepup-code]`);
      expect(await page.textContent(`${row} [data-ssh-why]`)).toContain('tokens never approve as a person');
      await shot(page, 'inbox-step-up', [1440, 390], `${row} [data-stepup]`);
      expect(await page.textContent(`${row} [data-stepup-go]`)).toBe('Sign in and run on db-1 (production)');
      await page.fill(`${row} [data-stepup-code]`, w.code());
      await page.click(`${row} [data-stepup-go]`);
      await page.waitForFunction(() => !document.querySelector('[data-key^="ssh:"]'), undefined, { timeout: 10_000 });
      await w.chat.idle();
      expect(await page.locator('[data-prod-confirm]').count()).toBe(0);
      expect(w.runs).toEqual([OPS1.join(' ')]);
      expect(w.store.auditOf(['ssh.decided']).at(-1)).toMatchObject({ actor: 'lee', data: { confirmed: 'db-1', via: 'click', twoPerson: false } });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);

  it('the solo owner signed in with the code approves their own SSH command and their own settings change with one click each: no name, no code', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world({ solo: true });
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      const { id } = w.settings.set('Source', 'alert-prom-staging', true, 'lee', 'try it') as { id: number };
      w.chat.ask('lee', 'the disk of db-1 is full');
      await w.chat.idle();
      const page = await open(url, { code: w.code() }, pw, b, errors);
      // a name box, a code box or a host-name box must never come up from here on
      await page.evaluate(() => { new MutationObserver(() => { if (document.querySelector('[data-solo-confirm], [data-stepup-code], [data-prod-confirm]')) (window as unknown as { asked: boolean }).asked = true; }).observe(document.body, { subtree: true, childList: true }); });
      await page.goto(`${url}/#inbox/needs`);
      const row = '[data-key^="ssh:"]';
      await page.waitForSelector(`${row} .nact [data-sshapprove]`, { timeout: 15_000 });
      expect(await page.textContent(`${row} .nact [data-sshapprove]`)).toBe('Approve my own change and run');
      await page.click(`${row} .ntog`);
      await page.waitForSelector(`${row} [data-ssh-rule]`);
      expect(await page.textContent(`${row} [data-ssh-rule]`)).toContain('You are the solo owner: this is your own command, approve it yourself; the audit records a self-approval.');
      await shot(page, 'solo-ssh-card', [1440, 390], row);
      if (SHOTS) await page.locator(row).screenshot({ path: join(SHOTS, 'solo-ssh-row.png') });
      await page.click(`${row} .nact [data-sshapprove]`);
      await page.waitForFunction(() => !document.querySelector('[data-key^="ssh:"]'), undefined, { timeout: 10_000 });
      await w.chat.idle();
      expect(w.runs).toEqual([OPS1.join(' ')]);
      expect(w.store.auditOf(['ssh.decided']).at(-1)).toMatchObject({ actor: 'lee', data: { decision: 'approved', solo: true, self: true } });
      // the settings change: one button, the same
      const cfg = `[data-key="config:${id}"]`;
      await page.waitForSelector(`${cfg} [data-solo-btn="alert-prom-staging"]`);
      await page.click(`${cfg} .ntog`);
      expect(await page.textContent(`${cfg} [data-solo-note]`)).toContain('This is your own change');
      await shot(page, 'solo-settings-card', [1440, 390], cfg);
      if (SHOTS) await page.locator(cfg).screenshot({ path: join(SHOTS, 'solo-settings-row.png') });
      await page.click(`${cfg} [data-solo-btn="alert-prom-staging"]`);
      await page.waitForSelector('.toast.on >> text=self-approved, solo owner');
      expect(w.store.auditOf(['config.approved']).at(-1)).toMatchObject({ actor: 'lee', data: { id, proposedBy: 'lee', solo: true, self: true } });
      expect(await page.evaluate(() => (window as unknown as { asked?: boolean }).asked ?? false)).toBe(false);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);

  it('a token\'s browser is asked for the code once; later approvals in that browser never ask for it again', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world({ again: true });
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      w.chat.ask('lee', 'the disk of db-1 is full');
      await w.chat.idle();
      const page = await open(url, { token: w.token }, pw, b, errors);
      await page.goto(`${url}/#inbox/needs`);
      const row = '[data-key^="ssh:"]';
      await page.waitForSelector(`${row} .nact [data-sshapprove]`, { timeout: 15_000 });
      await page.click(`${row} .nact [data-sshapprove]`);
      await page.fill(`${row} [data-stepup-code]`, w.code());
      await page.click(`${row} [data-stepup-go]`);
      await page.waitForFunction(() => !document.querySelector('[data-key^="ssh:"]'), undefined, { timeout: 10_000 });
      await w.chat.idle();
      // a second command later, in the same browser: the person runs it with the button that names the host, no code, no name
      w.chat.ask('lee', 'and the disk of db-1 again');
      await w.chat.idle();
      await page.reload();
      await page.waitForSelector(`${row} .nact [data-sshapprove]`, { timeout: 15_000 });
      expect(await page.textContent(`${row} .nact [data-sshapprove]`)).toBe('Run on db-1 (production)');
      if (SHOTS) {
        await page.locator(row).screenshot({ path: join(SHOTS, 'host-button-row.png') });
        await page.click(`${row} .ntog`);
        await page.waitForSelector(`${row} [data-ssh-rule]`);
        await page.locator(row).screenshot({ path: join(SHOTS, 'host-button-card.png') });
      }
      await page.click(`${row} .nact [data-sshapprove]`);
      await page.waitForFunction(() => !document.querySelector('[data-key^="ssh:"]'), undefined, { timeout: 10_000 });
      expect(await page.locator('[data-stepup], [data-stepup-code], [data-prod-confirm]').count()).toBe(0);
      await w.chat.idle();
      expect(w.runs).toEqual([OPS1.join(' '), OPS1.join(' ')]);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);

  it('Settings → Rules → Permissions: rules by allow, ask and deny with their use; test a command; remove is a proposal', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world({ permissions: [
      '  permissions:',
      `    - { id: du-xh, effect: allow, run: auto, command: "du -xh *", hosts: [db-1], user: dop, by: lee, at: "${daysAgo(0.1)}", note: "folder sizes" }`,
      `    - { id: journal-disk, effect: allow, run: auto, command: "journalctl --disk-usage", by: lee, at: "${daysAgo(1)}", expires: "${daysAgo(-80)}" }`,
      `    - { id: restart, effect: allow, run: once, command: "systemctl restart *", env: staging, by: lee, at: "${daysAgo(2)}" }`,
      `    - { id: apt, effect: ask, command: "apt-get *", by: lee, at: "${daysAgo(2)}" }`,
      '    - { id: never-dd, effect: deny, command: "dd ...", note: "raw disk writes" }',
      '',
    ].join('\n') });
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      w.store.audit({ actor: 'chat', kind: 'ssh.ran', data: { workspace: 'acme', server: 'servers', host: 'db-1', argv: OPS1, permission: 'du-xh', code: 0 } });
      const page = await open(url, { code: w.code() }, pw, b, errors);
      // the old address lands on the Permissions tab of Rules & approvals
      await page.goto(`${url}/#settings/permissions`);
      await page.waitForSelector('[data-perm-group=auto] [data-perm-rule=du-xh]');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/permissions');
      expect(await page.locator('[data-perm-group=auto] [data-perm-rule]').count()).toBe(2);
      expect(await page.locator('[data-perm-group=once] [data-perm-rule]').count()).toBe(1);
      expect(await page.locator('[data-perm-group=ask] [data-perm-rule]').count()).toBe(1);
      expect(await page.locator('[data-perm-group=deny] [data-perm-rule]').count()).toBe(1);
      expect(await page.getAttribute('[data-perm-rule=du-xh] [data-perm-policy]', 'data-perm-policy')).toBe('default');
      expect(await page.locator('[data-perm-rule=journal-disk] [data-perm-expires]').count()).toBe(1);
      expect(await page.getAttribute('[data-perm-policy-link]', 'href')).toBe('#config/Policy/default/shared');
      // search and group by where
      await page.fill('[data-perm-search]', 'restart');
      await page.waitForFunction(() => document.querySelectorAll('[data-perm-rule]').length === 1);
      await page.fill('[data-perm-search]', '');
      await ddPick(page, '[data-perm-by]', 'where');
      await page.waitForSelector('[data-perm-group="hosts db-1"] [data-perm-rule=du-xh]');
      expect(await page.locator('[data-perm-group="all hosts"] [data-perm-rule]').count()).toBe(3);
      await ddPick(page, '[data-perm-by]', 'kind');
      await page.waitForSelector('[data-perm-group=auto]');
      expect(await page.getAttribute('[data-perm-rule=du-xh] [data-perm-hits]', 'data-perm-hits')).toBe('1');
      expect(await page.textContent('[data-perm-rule=restart]')).toContain('asks once per task');
      await shot(page, 'settings-permissions');
      // the tester is a tab of its own
      await page.click('[data-page-tab=test]');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/test');
      await ddPick(page, '[data-perm-test-host]', 'servers/db-1');
      await page.fill('[data-perm-test-cmd]', OPS1.join(' '));
      await page.click('[data-perm-test]');
      await page.waitForSelector('[data-perm-test-result=run]');
      expect(await page.textContent('[data-perm-test-result]')).toContain('by rule du-xh');
      await page.fill('[data-perm-test-cmd]', 'dd if=/dev/zero of=/tmp/x');
      await page.click('[data-perm-test]');
      await page.waitForSelector('[data-perm-test-result=denied]');
      await page.fill('[data-perm-test-cmd]', 'du -xh / ; reboot');
      await page.click('[data-perm-test]');
      await page.waitForSelector('[data-perm-test-result=denied]');
      await shot(page, 'settings-permissions-tester', [1440], '[data-perm-tester]');
      // remove: a Policy proposal, shown at the top to approve
      await page.click('[data-page-tab=permissions]');
      await page.click('[data-perm-remove=apt]');
      await page.waitForSelector('[data-perm-pending] [data-proposal-approve]', { timeout: 10_000 });
      await shot(page, 'settings-permissions-pending', [1440]);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);

  it('Settings → Rules & approvals in tabs: in the address, the old link lands, keyboard, a draft is kept, the search finds a tab', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world({ permissions: [
      '  permissions:',
      `    - { id: du-xh, effect: allow, run: auto, command: "du -xh *", hosts: [db-1], user: dop, by: lee, at: "${daysAgo(0.1)}" }`,
      '    - { id: never-dd, effect: deny, command: "dd ...", note: "raw disk writes" }',
      '',
    ].join('\n') });
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    const tabNow = (page: Page) => page.evaluate(() => [location.hash, document.querySelector('[data-page-tabbox=rules]')?.getAttribute('data-tab'),
      [...document.querySelectorAll('[data-page-tabbox=rules] > [data-page-panel]')].filter((p) => !(p as HTMLElement).hidden).map((p) => p.getAttribute('data-page-panel')).join(',')]);
    try {
      const page = await open(url, { code: w.code(), theme: 'haze' }, pw, b, errors);
      // Permissions is no item of its own any more: one page, Rules & approvals
      await page.goto(`${url}/#settings/access`);
      await page.waitForSelector('[data-set-intro=access]');
      expect(await page.$$eval('[data-settings-side] li:not([hidden]) [data-set-item^="access/"]', (xs) => xs.map((x) => x.getAttribute('data-set-item')))).toEqual(['access/people', 'access/rules', 'access/tokens']);
      // the bare address: the first tab; four tabs as a tab list
      await page.goto(`${url}/#settings/access/rules`);
      await page.waitForSelector('[data-page-tabs=rules] [data-page-tab=may-do].on');
      expect(await page.$$eval('[data-page-tabs=rules] [role=tab]', (xs) => xs.map((x) => [x.getAttribute('data-page-tab'), x.textContent, x.getAttribute('aria-selected'), x.getAttribute('tabindex')]))).toEqual([
        ['may-do', 'What dop may do', 'true', '0'], ['permissions', 'Permissions2', 'false', '-1'], ['test', 'Test a command', 'false', '-1'], ['chat', 'Chat', 'false', '-1']]);
      expect(await page.getAttribute('[data-page-tabs=rules]', 'role')).toBe('tablist');
      expect(await page.getAttribute('[data-page-panel=may-do]', 'role')).toBe('tabpanel');
      expect(await page.getAttribute('[data-page-panel=may-do]', 'aria-labelledby')).toBe('ptab-rules-may-do');
      expect(await page.isVisible('[data-q=rules] [data-modes]')).toBe(true);
      expect(await page.isVisible('[data-perm-list]')).toBe(false);
      await shot(page, 'rules-tabs-may-do-after', [1440, 390], undefined, 'haze');
      // a click: the tab and the address; the page is not drawn again
      await page.evaluate(() => { (document.querySelector('[data-page-tabbox=rules]') as HTMLElement & { _mark?: number })._mark = 1; });
      await page.click('[data-page-tab=permissions]');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/permissions');
      expect(await tabNow(page)).toEqual(['#settings/access/rules/permissions', 'permissions', 'permissions']);
      // a draft in the Add a rule form: kept over the tabs, the keyboard, Back and a live redraw
      await page.fill('[data-perm-add] [data-pf=command]', 'uptime');
      await shot(page, 'rules-tabs-permissions-after', [1440, 390], undefined, 'haze');
      await page.focus('[data-page-tab=permissions]');
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/test');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-page-tab'))).toBe('test');
      expect(await tabNow(page)).toEqual(['#settings/access/rules/test', 'test', 'test']);
      await shot(page, 'rules-tabs-test-after', [1440, 390], undefined, 'haze');
      await page.keyboard.press('End');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/chat');
      await page.waitForSelector('[data-page-panel=chat] [data-blk=chat-rights]');
      await shot(page, 'rules-tabs-chat-after', [1440, 390], undefined, 'haze');
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/may-do');
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/chat');
      await page.keyboard.press('Home');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/may-do');
      await page.goBack();
      await page.waitForFunction(() => location.hash === '#settings/access/rules/chat');
      expect(await tabNow(page)).toEqual(['#settings/access/rules/chat', 'chat', 'chat']);
      await page.click('[data-page-tab=permissions]');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/permissions');
      expect(await page.evaluate(() => (document.querySelector('[data-page-tabbox=rules]') as HTMLElement & { _mark?: number })._mark)).toBe(1);
      expect(await page.inputValue('[data-perm-add] [data-pf=command]')).toBe('uptime');
      // a redraw by itself (something changed on the server): the tab and the draft stay
      await page.evaluate(() => (window as unknown as { refresh?: (x: boolean) => unknown }).refresh?.(true));
      await page.waitForTimeout(800);
      expect(await tabNow(page)).toEqual(['#settings/access/rules/permissions', 'permissions', 'permissions']);
      expect(await page.inputValue('[data-perm-add] [data-pf=command]')).toBe('uptime');
      // a reload keeps the tab
      await page.reload();
      await page.waitForSelector('[data-page-tab=permissions].on');
      expect(await page.isVisible('[data-perm-rule=du-xh]')).toBe(true);
      // the old link lands on its tab
      await page.goto(`${url}/#settings/access/permissions`);
      await page.waitForFunction(() => location.hash === '#settings/access/rules/permissions');
      await page.waitForSelector('[data-page-tab=permissions].on');
      // links into a tab: from the rules to Permissions, from People to the rules of a role
      await page.click('[data-page-tab=may-do]');
      await page.click('[data-rules-to-perm]');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/permissions');
      await page.waitForSelector('[data-page-panel=permissions]:not([hidden]) [data-perm-rule=du-xh]');
      // the sidebar search: words of a tab lead to that tab (Enter too)
      await page.fill('[data-settings-search]', 'deny');
      await page.waitForSelector('[data-set-li="access/rules"]:not([hidden]) [data-set-tab-hit=permissions]');
      expect(await page.getAttribute('[data-set-item="access/rules"]', 'href')).toBe('#settings/access/rules/permissions');
      await page.fill('[data-settings-search]', 'sudo');
      await page.waitForSelector('[data-set-tab-hit=chat]');
      await page.press('[data-settings-search]', 'Enter');
      await page.waitForFunction(() => location.hash === '#settings/access/rules/chat');
      await page.waitForSelector('[data-page-tab=chat].on');
      // on a phone the tabs keep to one line and scroll sideways; nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      expect(await page.$eval('[data-page-tabs=rules]', (e) => [getComputedStyle(e).flexWrap, getComputedStyle(e).overflowX])).toEqual(['nowrap', 'auto']);
      // the tab picked stays in sight in the row
      expect(await page.$eval('[data-page-tab=chat]', (a) => { const b = a.parentElement!.getBoundingClientRect(); const r = a.getBoundingClientRect(); return r.left >= b.left - 1 && r.right <= b.right + 1; })).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);

  it('the Policy page has the rules as a table: unused badges, an expiry, and a clean-up proposed as one change', async () => {
    const pw = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world({ permissions: [
      '  permissions:',
      `    - { id: st-nginx, effect: allow, run: auto, match: exact, command: "systemctl status nginx", hosts: [db-1], by: lee, at: "${daysAgo(12)}" }`,
      `    - { id: st-php, effect: allow, run: auto, match: exact, command: "systemctl status php-fpm", hosts: [db-1], by: lee, at: "${daysAgo(11)}" }`,
      `    - { id: st-redis, effect: allow, run: auto, match: exact, command: "systemctl status redis", hosts: [db-1], by: lee, at: "${daysAgo(9)}" }`,
      `    - { id: df-h, effect: allow, run: auto, command: "df *", by: lee, at: "${daysAgo(90)}" }`,
      `    - { id: df-h-var, effect: allow, run: auto, match: exact, command: "df -h /var", hosts: [web-1], by: lee, at: "${daysAgo(3)}" }`,
      `    - { id: free, effect: allow, run: auto, command: "free *", by: lee, at: "${daysAgo(40)}", expires: "${daysAgo(-50)}" }`,
      `    - { id: restart, effect: allow, run: once, command: "systemctl restart *", env: staging, by: lee, at: "${daysAgo(2)}" }`,
      '    - { id: never-dd, effect: deny, command: "dd ...", note: "raw disk writes" }',
      '',
    ].join('\n') });
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await pw.chromium.launch();
    const errors: string[] = [];
    try {
      w.store.audit({ actor: 'chat', kind: 'ssh.ran', data: { workspace: 'acme', server: 'servers', host: 'db-1', argv: ['systemctl', 'status', 'nginx'], permission: 'st-nginx', code: 0 } });
      const page = await open(url, { code: w.code() }, pw, b, errors);
      await page.goto(`${url}/#config/Policy/default/shared`);
      await page.click('[data-tab=permissions]');
      await page.waitForSelector('[data-policy-permissions=default] [data-perm-rule=st-nginx]');
      expect(await page.locator('[data-perm-rule=df-h] [data-perm-unused]').count()).toBe(1);
      expect(await page.locator('[data-perm-rule=free] [data-perm-unused]').count()).toBe(1);
      expect(await page.locator('[data-perm-rule=st-nginx] [data-perm-unused]').count()).toBe(0);
      expect(await page.locator('[data-perm-rule=never-dd] [data-perm-unused]').count()).toBe(0);
      expect(await page.locator('[data-perm-rule=free] [data-perm-expires]').count()).toBe(1);
      expect(await page.locator('.savebar').count()).toBe(0);
      // the suggestions: merge the three status rules; df -h /var is covered by df *; df * unused for 90 days
      const kinds = await page.locator('[data-cleanup]').evaluateAll((els) => els.map((e) => `${e.getAttribute('data-cleanup-kind')}:${e.getAttribute('data-cleanup')}`));
      expect(kinds.sort()).toEqual(['covered:covered:df-h-var', 'merge:merge:st-nginx,st-php,st-redis', 'unused:unused:df-h']);
      expect(await page.textContent('[data-cleanup="merge:st-nginx,st-php,st-redis"]')).toContain('systemctl status *');
      await shot(page, 'policy-permissions-cleanup', [1440, 390], '[data-perm-cleanup]');
      // keep df *: untick its removal (df -h /var then stays covered by it); propose the rest as one change
      await page.uncheck('[data-cleanup-pick="unused:df-h"]');
      await page.click('[data-cleanup-go]');
      await page.waitForSelector('[data-perm-pending] [data-proposal-approve]', { timeout: 10_000 });
      expect(await page.getAttribute('[data-tab=permissions]', 'class')).toContain('on');
      await shot(page, 'policy-permissions-cleanup-proposed', [1440], '[data-perm-pending]');
      await page.click('[data-perm-pending] [data-proposal-approve]');
      await page.waitForFunction(() => !document.querySelector('[data-perm-rule=st-php]') && !!document.querySelector('[data-perm-rule=systemctl-status]'), undefined, { timeout: 10_000 });
      expect(await page.locator('[data-perm-rule=df-h-var]').count()).toBe(0);
      expect(await page.locator('[data-perm-rule=df-h]').count()).toBe(1);
      expect(await page.locator('[data-cleanup]').evaluateAll((els) => els.map((e) => e.getAttribute('data-cleanup')))).toEqual(['unused:df-h']);
      expect(w.store.auditOf(['config.proposed']).at(-1)!.data).toMatchObject({ why: expect.stringContaining('clean up permission rules') });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
