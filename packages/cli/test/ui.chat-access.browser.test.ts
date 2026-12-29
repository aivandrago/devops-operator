/**
 * Rights and commands from the chat with a person (chat-access.ts), in a real browser: the chat is blocked by sudo and
 * shows the access card (items, reasons, diff, Approve / Approve for this task only / Reject); Approve puts it in force
 * and the chat goes on by itself (du runs as root); Reject changes nothing; a command card shows its risk and estimate,
 * Run streams the output into the conversation. Settings → Rules & approvals has "The chat may ask me for rights".
 * A stubbed model and a fake SSH runner. DOP_SHOTS=<dir> writes the previews. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, ChatAccess, ChatService, Operator, ScriptedModel, Settings, accessSettings, generateSshKey, stepAt, totp, type AgentRequest, type SshRunRequest, type SshRunResult, type SshRunner } from '@devops-operator/core';
import { loadCatalogue, type ToolServer } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const HOSTKEY = generateSshKey('web-1').publicKey.split(' ').slice(0, 2).join(' ');
const DU = ['sudo', '-n', 'du', '-h', '--max-depth=1', '/var/lib'];
const SSH_YAML = `apiVersion: dop.hypersurgery.dev/v1alpha1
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
    sudo: ["certbot renew ...", "nginx -t"]
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, hostKeys: ["${HOSTKEY}"] }
`;
const run = (argv: string[], more: Record<string, string> = {}) => ({ tool: 'ssh_run', input: { host: 'web-1', argv: JSON.stringify(argv), why: 'what fills the disk', ...more } });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-access-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const a = join(dir, 'agents');
  writeFileSync(join(a, 'ssh.yaml'), SSH_YAML);
  writeFileSync(join(a, 'agents/cluster-chat.yaml'), readFileSync(join(a, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
  writeFileSync(join(a, 'policy.yaml'), readFileSync(join(a, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', 'spec:\n  autonomy: assisted\n  approvals: { twoPerson: false }\n  environments:\n    dev:'));
  const store = new SqliteStateStore(':memory:');
  const settings = new Settings({ config: new ConfigStore(':memory:'), store, workspace: 'acme', load: (overrides) => loadCatalogue(a, { overrides }), apply: () => undefined });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let release: () => void = () => undefined;
  let hold: Promise<void> | undefined;
  const runs: SshRunRequest[] = [];
  const runner: SshRunner = {
    async run(r): Promise<SshRunResult> {
      runs.push(r);
      r.onOutput?.('stdout', '4.0G\t/var/lib\n');
      if (hold) await hold;
      r.onOutput?.('stdout', '5.1G\t/var\n');
      return { code: 0, stdout: '4.0G\t/var/lib\n5.1G\t/var\n', stderr: '', timedOut: false, truncated: false, ms: 1 };
    },
    async keyscan() { return ''; },
  };
  const agent = (r: AgentRequest) => {
    const q = r.prompt;
    if (/approved your access request/.test(q)) return { calls: [run(DU)], text: '/var/lib takes 4.0G of 5.1G.' };
    if (/approved your command/.test(q)) return { calls: [], text: 'The journal is smaller now.' };
    if (/clean the journal/.test(q)) return { calls: [run(['journalctl', '--vacuum-size=500M'], { risk: 'low: old journal files only', estimate: '~5 s, frees ~2 GB' })], text: 'I propose a vacuum of the journal.' };
    if (/disk/.test(q)) return { calls: [run(DU), { tool: 'request_access', input: { server: 'servers', items: JSON.stringify([{ kind: 'sudo', value: 'du -h --max-depth=<n> <path>', reason: 'read the sizes of folders under /var as root' }, { kind: 'path', value: '/var/lib/docker', reason: 'look into the images and volumes' }]), why: 'the disk of web-1 fills; du needs root to read /var', blocked: DU.join(' ') } }], text: 'I need sudo for du on web-1: approve the card.' };
    return { calls: [], text: 'ok' };
  };
  const model = new ScriptedModel({ structured: {}, agent });
  const key = generateSshKey().privateKey;
  let access: ChatAccess | undefined;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => settings.catalogue, model, ssh: { runner, key: () => key }, access: () => access, twoPerson: false });
  access = new ChatAccess({ store, workspace: 'acme', catalogue: () => settings.catalogue, settings: () => accessSettings(settings, store), solo: () => true, resume: (id, text) => { chat.resume(id, text); } });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const users = new ApiUsers(join(dir, 'users.json'));
  const secret = users.add('anna', ['platform-lead']).secret;
  const op = new Operator({ store, catalogue: settings.catalogue, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, workspace: 'acme', settings, tokens, users, soloOwner: 'anna', twoPerson: false, chat, chatAccess: access, trackersWrite: () => true, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  const sudo = () => (settings.catalogue.find('ToolServer', 'servers', 'acme')?.resource as ToolServer).spec.ssh!.sudo;
  return { api, store, secret, runs, sudo, holdOn: () => { hold = new Promise((r) => { release = r; }); }, release: () => release() };
}

describe.runIf(!!PW)('rights and commands from the chat, with a person', () => {
  it('blocked by sudo → the access card → Approve → in force, the chat runs du; Reject; Run streams; the switch', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      expect((await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code: totp(w.secret, stepAt(Date.now())) } })).status()).toBe(200);
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      // a preview of one card: the chat may draw again meanwhile (its events), so it tries again on a new element
      const shot = async (sel: string, file: string, before?: () => Promise<void>) => {
        for (let i = 0; i < 8; i++) { try { if (before) await before(); await page.locator(sel).screenshot({ path: join(SHOTS!, file), timeout: 2000 }); return; } catch { await page.waitForTimeout(250); } }
      };
      await page.goto(`${url}/`);
      await page.waitForSelector('[data-chatpanel] #chatbox');
      await page.fill('[data-chatpanel] #chatbox', 'why is the disk of web-1 full?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      const card = '[data-chatpanel] [data-access-card][data-state=waiting]';
      await page.waitForSelector(card);
      expect(await page.locator(`${card} [data-access-item]`).count()).toBe(2);
      expect(await page.textContent(`${card} [data-access-item="0"]`)).toContain('du -h --max-depth=<n> <path>');
      expect(await page.textContent(`${card} [data-access-blocked]`)).toContain('sudo -n du -h --max-depth=1 /var/lib');
      expect(await page.isVisible(`${card} [data-access-approve-task]`)).toBe(true);
      expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, 'chat-access-card-1440.png') });
        await shot(card, 'chat-access-card.png');
        await shot(card, 'chat-access-card-diff.png', async () => { await page.evaluate((c) => { const d = document.querySelector(`${c} [data-access-diff]`) as HTMLDetailsElement | null; if (d) d.open = true; }, card); });
      }
      await page.click(`${card} [data-access-approve]`);
      await page.waitForSelector('[data-chatpanel] [data-access-card][data-state=applied] [data-access-state=applied]');
      expect(w.sudo()).toContain('du -h --max-depth=<n> <path>');
      // the chat went on by itself: du ran as root, its answer is in the conversation
      await page.waitForFunction(() => [...document.querySelectorAll('[data-chatpanel] .msg.agent')].some((m) => (m.textContent || '').includes('/var/lib takes 4.0G')));
      expect(w.runs.map((r) => r.argv)).toEqual([DU]);
      expect(w.store.auditOf(['chat.access.applied'])).toHaveLength(1);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-access-applied-1440.png') });

      // a command card: risk and estimate; Run streams the output
      w.holdOn();
      await page.fill('[data-chatpanel] #chatbox', 'clean the journal on web-1');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      const ssh = '[data-chatpanel] [data-sshcard][data-state=waiting]';
      await page.waitForSelector(ssh);
      expect(await page.textContent(`${ssh} [data-risk]`)).toContain('~5 s, frees ~2 GB');
      expect(await page.textContent(`${ssh} [data-sshapprove]`)).toBe('Run');
      if (SHOTS) await shot(ssh, 'chat-command-card.png');
      await page.click(`${ssh} [data-sshapprove]`);
      await page.waitForSelector('[data-chatpanel] [data-ssh-live]');
      await page.waitForFunction(() => (document.querySelector('[data-chatpanel] [data-ssh-live]')?.textContent || '').includes('4.0G'));
      // approved and running: the card says running, no buttons
      await page.waitForSelector('[data-chatpanel] [data-sshcard][data-state=running] [data-sshstate=running]');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-command-streaming-1440.png') });
      w.release();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-chatpanel] .msg.agent')].some((m) => (m.textContent || '').includes('The journal is smaller now.')));
      expect(w.store.auditOf(['chat.command.ran'])).toHaveLength(1);

      // Settings → Access → Rules & approvals → Chat: the person's own switch, on in a solo owner profile
      await page.goto(`${url}/#settings/access/rules/chat`);
      await page.waitForSelector('[data-access-block] [data-access-switch]');
      expect(await page.isChecked('[data-access-block] [data-access-switch]')).toBe(true);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-access-setting-1440.png') });
      await page.uncheck('[data-access-block] [data-access-switch]');
      await page.waitForSelector('[data-access-block] [data-access-setting=off]');
      expect(w.store.auditOf(['chat.access.setting']).map((r) => [r.actor, (r.data as { on: boolean }).on])).toEqual([['anna', false]]);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 180_000);

  it('Reject: the card says so and nothing changes', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    try {
      const ctx = await b.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
      expect((await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code: totp(w.secret, stepAt(Date.now())) } })).status()).toBe(200);
      const page = await ctx.newPage();
      await page.goto(`${url}/`);
      await page.waitForSelector('[data-chatpanel] #chatbox');
      await page.fill('[data-chatpanel] #chatbox', 'why is the disk of web-1 full?');
      await page.press('[data-chatpanel] #chatbox', 'Enter');
      const card = '[data-chatpanel] [data-access-card][data-state=waiting]';
      await page.waitForSelector(card);
      await page.fill(`${card} [data-access-comment]`, 'not on a Friday');
      await page.click(`${card} [data-access-reject]`);
      await page.waitForSelector('[data-chatpanel] [data-access-card][data-state=rejected] [data-access-state=rejected]');
      expect(w.sudo()).toEqual(['certbot renew ...', 'nginx -t']);
      expect(w.runs).toEqual([]);
      expect(w.store.auditOf(['chat.access.rejected']).map((r) => (r.data as { why?: string }).why)).toEqual(['not on a Friday']);
    } finally { await b.close(); await w.api.close(); }
  }, 120_000);
});
