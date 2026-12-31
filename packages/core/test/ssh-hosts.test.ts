import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadCatalogue, type ToolServer } from '@devops-operator/resources';
import { connectionStoreFor } from '@devops-operator/state';
import { memConfig, memState, rowsOf } from '../../state/test/stores.js';
import { decide, sshHostKey } from '@devops-operator/policy';
import {
  ApiServer, ApiTokens, ChatService, ConnectionService, ScriptedModel, authorizedKeysLine, fingerprintCommand, generateSshKey, knownHostsOf, makeRedactor, parseArgv, parseKeyscan,
  publicLineOf, sshConfigFor, sshTools, type AgentRequest, type SshRunRequest, type SshRunResult, type SshRunner,
} from '../src/index.js';

const which = (b: string) => { try { execFileSync('sh', ['-c', `command -v ${b}`]); return true; } catch { return false; } };

/** A host key for web-1 and another one (the server after a reinstall, or someone in between). */
const HOSTKEY = generateSshKey('web-1').publicKey.split(' ').slice(0, 2).join(' ');
const OTHER = generateSshKey('evil').publicKey.split(' ').slice(0, 2).join(' ');

/** A fake OpenSSH: no network. It answers by argv, and checks that core gave it the key and the pinned host key. */
function fakeRunner(o: { hostKey?: () => string } = {}) {
  const runs: SshRunRequest[] = [];
  const runner: SshRunner = {
    async run(r): Promise<SshRunResult> {
      runs.push(r);
      const presented = o.hostKey?.() ?? HOSTKEY;
      if (!(r.host.hostKeys ?? []).includes(presented)) return { code: 255, stdout: '', stderr: '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n', timedOut: false, truncated: false, ms: 3, hostKeyChanged: true };
      if (!r.key.includes('OPENSSH PRIVATE KEY')) return { code: 255, stdout: '', stderr: 'Permission denied (publickey).', timedOut: false, truncated: false, ms: 2 };
      const line = r.argv.join(' ');
      const out = line === 'uptime' ? ' 10:00:01 up 12 days,  load average: 0.10, 0.20, 0.30\n'
        : line.endsWith('systemctl restart nginx') ? '' : line.includes('systemctl is-active nginx') ? 'active\n' : `ran: ${line}\npassword=hunter2hunter2\n`;
      r.onOutput?.('stdout', out);
      return { code: 0, stdout: out, stderr: '', timedOut: false, truncated: false, ms: 5 };
    },
    async keyscan(address, port) {
      return `# ${address}:${port} SSH-2.0-OpenSSH_9.6\n${address} ${HOSTKEY}\n${address} ${HOSTKEY}\n${address} ssh-rsa notbase64!!\n`;
    },
  };
  return { runner, runs };
}

describe('ssh keys', () => {
  it('a key pair made in dop: OpenSSH format, the same public key and fingerprint as ssh-keygen sees', () => {
    const k = generateSshKey('devops-operator-acme-ssh-ops');
    expect(k.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE\x20KEY-----\n[A-Za-z0-9+/=\n]+\n-----END OPENSSH PRIVATE KEY-----\n$/);
    expect(k.publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+=* devops-operator-acme-ssh-ops$/);
    expect(k.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    const p = publicLineOf(k.privateKey);
    expect(p).toMatchObject({ type: 'ssh-ed25519', fingerprint: k.fingerprint });
    expect(p.publicKey).toBe(k.publicKey.split(' ').slice(0, 2).join(' '));
    if (which('ssh-keygen')) {
      const dir = mkdtempSync(join(tmpdir(), 'dop-kg-'));
      try {
        writeFileSync(join(dir, 'k'), k.privateKey, { mode: 0o600 });
        expect(execFileSync('ssh-keygen', ['-y', '-f', join(dir, 'k')]).toString().trim().split(' ').slice(0, 2).join(' ')).toBe(p.publicKey);
        expect(execFileSync('ssh-keygen', ['-lf', join(dir, 'k')]).toString()).toContain(k.fingerprint);
        // a PEM key a person pastes: the same line as ssh-keygen derives
        const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
        writeFileSync(join(dir, 'r'), rsa, { mode: 0o600 });
        expect(publicLineOf(rsa).publicKey).toBe(execFileSync('ssh-keygen', ['-y', '-f', join(dir, 'r')]).toString().trim().split(' ').slice(0, 2).join(' '));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    expect(() => publicLineOf('hello')).toThrow(/not a private key/);
  });

  it('the authorized_keys line: only from dop\'s address, no forwarding', () => {
    const k = generateSshKey('dop');
    const [, b64] = k.publicKey.split(' ');
    expect(authorizedKeysLine(k.publicKey, '192.0.2.10')).toBe(`from="192.0.2.10",no-agent-forwarding,no-X11-forwarding,no-port-forwarding ssh-ed25519 ${b64} dop`);
    expect(authorizedKeysLine(k.publicKey)).toBe(`no-agent-forwarding,no-X11-forwarding,no-port-forwarding ssh-ed25519 ${b64} dop`);
    expect(() => authorizedKeysLine(k.publicKey, '1.2.3.4" command="sh')).toThrow();
  });

  it('keyscan output: fingerprints, each key once, junk ignored, ed25519 first; the command that prints the real one', () => {
    const keys = parseKeyscan(`# c\nweb-1.example.com ssh-rsa ${Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.from('ssh-rsa'), Buffer.alloc(20)]).toString('base64')}\nweb-1.example.com ${HOSTKEY}\nweb-1.example.com ${HOSTKEY}\nbad line\n`);
    expect(keys.map((k) => k.type)).toEqual(['ssh-ed25519', 'ssh-rsa']);
    expect(keys[0]).toMatchObject({ key: HOSTKEY, fingerprint: expect.stringMatching(/^SHA256:[A-Za-z0-9+/]{43}$/) });
    expect(fingerprintCommand('ssh-ed25519')).toBe('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
  });

  it('the ssh config trusts only the pinned keys, by alias, and forwards nothing', () => {
    const web = { name: 'web-1', address: '192.0.2.10', user: 'dop', hostKeys: [HOSTKEY] };
    const bastion = { name: 'bastion', address: 'bastion.example.com', user: 'jump', port: 2222, hostKeys: [OTHER] };
    expect(knownHostsOf([web, bastion])).toBe(`dop-web-1 ${HOSTKEY}\ndop-bastion ${OTHER}\n`);
    const c = sshConfigFor({ ...web, proxyJump: 'bastion' }, bastion, { knownHosts: '/k', agent: '/a.sock' });
    for (const line of ['Host dop-bastion', 'Port 2222', 'ProxyJump dop-bastion', 'HostKeyAlias dop-web-1', 'StrictHostKeyChecking yes', 'UserKnownHostsFile /k', 'GlobalKnownHostsFile /dev/null', 'IdentityFile none', 'IdentityAgent /a.sock', 'ForwardAgent no', 'ClearAllForwardings yes', 'BatchMode yes', 'PermitLocalCommand no']) expect(c).toContain(line);
  });

  it('argv: a JSON list, or one command line split without a shell', () => {
    expect(parseArgv('["df","-h"]')).toEqual(['df', '-h']);
    expect(parseArgv(`journalctl -u nginx --since '1 hour ago'`)).toEqual(['journalctl', '-u', 'nginx', '--since', '1 hour ago']);
    expect(() => parseArgv('ls; reboot')).toThrow();
    expect(() => parseArgv('[1,2]')).toThrow();
  });
});

describe('ssh key storage', () => {
  it('Generate: the private key only in the encrypted store, never in an answer, the audit or a public field', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-sk-'));
    writeFileSync(join(dir, 'all.yaml'), [
      'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Workspace\nmetadata: { name: acme }\nspec: { title: Acme, keychainPrefix: devops-operator/acme/, model: m, policy: p }',
      'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Policy\nmetadata: { name: p, workspace: acme }\nspec: { environments: {}, approvers: { W1: [lead], connections: [lead] } }',
      'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ModelConfig\nmetadata: { name: m }\nspec: { model: claude-sonnet-5-5, route: subscription }',
      'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Credential\nmetadata: { name: ssh-ops, workspace: acme }\nspec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }',
    ].join('\n---\n'));
    const cat = loadCatalogue(dir);
    expect(cat.invalid).toEqual([]);
    const db = memConfig();
    const store = memState();
    const s = new ConnectionService({ connections: connectionStoreFor(db, 'acme', () => randomBytes(32).fill(7)), store, workspace: 'acme', catalogue: () => cat });
    expect(() => s.sshKeygen('ssh-ops', 'mallory', [])).toThrow(/may not change/);
    const r = s.sshKeygen('ssh-ops', 'lead', ['lead'], '192.0.2.10');
    expect(r.authorizedKeys).toMatch(/^from="192\.0\.2\.10",no-agent-forwarding,no-X11-forwarding,no-port-forwarding ssh-ed25519 /);
    expect(JSON.stringify(r)).not.toContain('PRIVATE KEY');
    expect(r.connection.public).toMatchObject({ publicKey: r.publicKey.replace(/ \S+$/, ' devops-operator'), fingerprint: r.fingerprint });
    expect(r.connection.secretFields).toEqual(['privateKey']);
    // at rest: only ciphertext; no part of the key in the database or the audit
    const key = s.forAgent('ssh-ops', 'test').value;
    expect(key).toContain('BEGIN OPENSSH PRIVATE KEY');
    const body = key.split('\n')[1]!;
    const raw = JSON.stringify(rowsOf(db, 'connections'));
    expect(raw).not.toContain(body.slice(0, 40));
    expect(JSON.stringify(store.auditRows(1, 100))).not.toContain(body.slice(0, 40));
    expect(s.sshPublic('ssh-ops', '192.0.2.10')).toMatchObject({ fingerprint: r.fingerprint, authorizedKeys: expect.stringContaining('from="192.0.2.10"') });
    expect(() => s.sshKeygen('ssh-ops', 'lead', ['lead'])).toThrow(/already/);
    // a pasted key with a passphrase is refused: the store encrypts, a passphrase would only lock dop out
    expect(() => s.save({ name: 'x', provider: 'ssh', fields: { privateKey: 'not a key' } }, 'lead', ['lead'])).toThrow(/not a private key/);
  });
});

// ------------------------------------------------------------------ the chat: cards, approvals, the stop
const SSH_YAML = (keys: string[]) => `apiVersion: dop.hypersurgery.dev/v1alpha1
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
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, hostKeys: ${JSON.stringify(keys)} }
      - { name: db-1, address: 192.0.2.20, user: dop, production: true, hostKeys: ${JSON.stringify(keys)} }
    maxCommands: 6
`;

function world(agent: (r: AgentRequest) => { calls: { tool: string; input: Record<string, string> }[]; text: string }, o: { keys?: string[]; hostKey?: () => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-sshchat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'ssh.yaml'), SSH_YAML(o.keys ?? [HOSTKEY]));
  // the chat agent of acme, granted the servers; the Policy lets W0 wait for a person (assisted)
  writeFileSync(join(dir, 'agents/cluster-chat.yaml'), readFileSync(join(dir, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }').replace('  limits:', '    - { server: servers, allow: [run] }\n  limits:'));
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', 'spec:\n  autonomy: assisted\n  environments:\n    dev:'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const model = new ScriptedModel({ structured: {}, agent });
  const fake = fakeRunner(o);
  const key = generateSshKey().privateKey;
  const used: string[] = [];
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, ssh: { runner: fake.runner, key: (c, f) => { used.push(`${c} for ${f}`); return key; } } });
  return { store, chat, cat, model, ...fake, used };
}
const runCall = (host: string, argv: string[], why = 'look') => ({ tool: 'ssh_run', input: { host, argv: JSON.stringify(argv), why } });

describe('ssh in the chat', () => {
  it('R runs at once (redacted, audited, the key only for the command); a change becomes a card that waits', async () => {
    let turn = 0;
    const w = world(() => (turn++ === 0
      ? { calls: [runCall('web-1', ['uptime']), runCall('web-1', ['cat', '/etc/app.conf']), runCall('web-1', ['systemctl', 'restart', 'nginx'], 'nginx answers 502 since the config change'), runCall('web-1', ['systemctl', 'restart', 'php-fpm'], 'too')], text: 'nginx is down; I propose a restart.' }
      : { calls: [runCall('web-1', ['systemctl', 'is-active', 'nginx'])], text: 'nginx is active again.' }));
    const { id } = w.chat.ask('anna', 'why does the site answer 502?');
    await w.chat.idle();
    const msgs = w.chat.get(id, 'anna').messages;
    const card = msgs.find((m) => m.data?.ssh)!;
    expect(card.data).toMatchObject({ ssh: { host: 'web-1', user: 'dop', argv: ['systemctl', 'restart', 'nginx'], why: 'nginx answers 502 since the config change', tier: 'W1', fourEyes: false, approvers: ['platform-lead'], requester: 'anna' }, sshState: 'waiting' });
    // the R command ran, its output went to the model redacted; the card's command did not run; one card at a time
    expect(w.runs.map((r) => r.argv.join(' '))).toEqual(['uptime', 'cat /etc/app.conf']);
    expect(w.runs[0]).toMatchObject({ host: { name: 'web-1', address: 'web-1.example.com' }, timeoutMs: 60_000, maxBytes: 65_536 });
    const answer = msgs.at(-1)!.text;
    expect(answer).toContain('load average');
    expect(answer).not.toContain('hunter2hunter2');
    expect(answer).toContain('Proposed, not run');
    expect(answer).toContain('still waits for a person');
    expect(w.used).toEqual(['ssh-ops for chat:' + id, 'ssh-ops for chat:' + id]);
    expect(w.store.auditOf(['ssh.ran']).map((r) => (r.data as { argv: string[] }).argv[0])).toEqual(['uptime', 'cat']);
    expect(w.chat.sshPending()).toEqual([expect.objectContaining({ chat: id, host: 'web-1', argv: ['systemctl', 'restart', 'nginx'] })]);
    // the list colours it: a card waits for a person, so the question is high
    expect(w.chat.list('anna').chats.find((c) => c.id === id)).toMatchObject({ level: 'high', waiting: 1 });

    // the approver approves in the chat: it runs as the approver, its output is in the conversation, the agent checks it
    const cid = (card.data as { ssh: { id: string } }).ssh.id;
    expect(() => w.chat.decideCard(id, cid, 'bob', ['bob'], 'approved')).toThrow(/may not approve/);
    expect(() => w.chat.decideCard(id, cid, 'platform-lead', ['platform-lead'], 'rejected')).toThrow(/needs a comment/);
    w.chat.decideCard(id, cid, 'platform-lead', ['platform-lead'], 'approved');
    expect(() => w.chat.decideCard(id, cid, 'platform-lead', ['platform-lead'], 'approved')).toThrow();
    await w.chat.idle();
    const after = w.chat.get(id, 'anna').messages;
    expect(after.find((m) => m.data?.ssh)!.data).toMatchObject({ sshState: 'approved', sshBy: 'platform-lead' });
    expect(w.chat.list('anna').chats.find((c) => c.id === id)).toMatchObject({ level: 'info', waiting: 0 });
    expect(w.runs.map((r) => r.argv.join(' '))).toEqual(['uptime', 'cat /etc/app.conf', 'systemctl restart nginx', 'systemctl is-active nginx']);
    expect(after.some((m) => m.text.startsWith('platform-lead approved. $ ssh dop@web-1 systemctl restart nginx\nexit 0'))).toBe(true);
    expect(after.at(-1)!.text).toContain('nginx is active again.');
    expect(w.store.auditOf(['ssh.decided', 'ssh.ran']).filter((r) => r.actor === 'platform-lead').map((r) => r.kind)).toEqual(['ssh.decided', 'ssh.ran']);
    expect(w.chat.sshPending()).toEqual([]);
  });

  it('approved while the agent still answers there: it counts at once (out of the Inbox, queued on the card) and runs when the answer is done', async () => {
    let turn = 0;
    const w = world(() => (turn++ === 0
      ? { calls: [runCall('web-1', ['systemctl', 'restart', 'nginx'], 'nginx answers 502'), runCall('web-1', ['uptime'])], text: 'I propose a restart.' }
      : { calls: [], text: 'nginx is active again.' }));
    // the agent goes on looking after it asked (the live chat of 2026-12-30): its read waits until the test lets it end
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const run0 = w.runner.run.bind(w.runner);
    w.runner.run = async (r) => { if (r.argv[0] === 'uptime') await gate; return run0(r); };
    const { id } = w.chat.ask('anna', 'why does the site answer 502?');
    await vi.waitFor(() => expect(w.chat.cards(id)).toHaveLength(1));
    const cid = w.chat.cards(id)[0]!.card.id;
    // before: 409 "the agent is still answering", shown only as a toast; the card stayed waiting as if nobody pressed it
    expect(w.chat.decideCard(id, cid, 'platform-lead', ['platform-lead'], 'approved')).toMatchObject({ decision: 'queued' });
    expect(w.chat.cards(id)[0]).toMatchObject({ state: 'queued', by: 'platform-lead' });
    expect(w.chat.get(id, 'anna').messages.find((m) => m.data?.ssh)!.data).toMatchObject({ sshState: 'queued', sshBy: 'platform-lead' });
    expect(w.chat.sshPending()).toEqual([]);
    expect(() => w.chat.decideCard(id, cid, 'platform-lead', ['platform-lead'], 'approved')).toThrow(/queued already/);
    expect(() => w.chat.ask('anna', 'and now?')).toThrow(/still being answered/);
    expect(w.runs).toEqual([]);
    release();
    await w.chat.idle();
    expect(w.runs.map((r) => r.argv.join(' '))).toEqual(['uptime', 'systemctl restart nginx']);
    const after = w.chat.get(id, 'anna').messages;
    expect(after.find((m) => m.data?.ssh)!.data).toMatchObject({ sshState: 'approved', sshBy: 'platform-lead' });
    expect(after.some((m) => m.text.startsWith('platform-lead approved. $ ssh dop@web-1 systemctl restart nginx\nexit 0'))).toBe(true);
    expect(after.at(-1)!.text).toContain('nginx is active again.');
    expect(w.store.auditOf(['chat.command.queued', 'ssh.decided', 'chat.command.ran']).map((r) => r.kind)).toEqual(['ssh.decided', 'chat.command.queued', 'chat.command.ran']);

    // a rejection while it answers is taken at once too
    turn = 0;
    const v = world(() => (turn++ === 0 ? { calls: [runCall('web-1', ['systemctl', 'restart', 'nginx'], 'restart'), runCall('web-1', ['uptime'])], text: 'proposed' } : { calls: [], text: 'ok' }));
    let open!: () => void;
    const g2 = new Promise<void>((r) => { open = r; });
    const r0 = v.runner.run.bind(v.runner);
    v.runner.run = async (r) => { if (r.argv[0] === 'uptime') await g2; return r0(r); };
    const c2 = v.chat.ask('anna', 'restart nginx?');
    await vi.waitFor(() => expect(v.chat.cards(c2.id)).toHaveLength(1));
    expect(v.chat.decideCard(c2.id, v.chat.cards(c2.id)[0]!.card.id, 'platform-lead', ['platform-lead'], 'rejected', 'not now')).toMatchObject({ decision: 'rejected' });
    open();
    await v.chat.idle();
    expect(v.chat.cards(c2.id)[0]!.state).toBe('rejected');
    expect(v.runs.map((r) => r.argv.join(' '))).toEqual(['uptime']);
  });

  it('production: four eyes — the requester cannot approve, the solo owner can by typing the host; a rejection tells the agent', async () => {
    let turn = 0;
    const w = world(() => (turn++ === 0 ? { calls: [runCall('db-1', ['systemctl', 'reload', 'postgresql'], 'apply the new pg_hba')], text: 'proposed' } : { calls: [], text: 'ok' }));
    const { id } = w.chat.ask('platform-lead', 'reload postgres on db-1');
    await w.chat.idle();
    const card = w.chat.cards(id)[0]!.card;
    expect(card).toMatchObject({ tier: 'W1', production: true, fourEyes: true, env: 'prod' });
    expect(() => w.chat.decideCard(id, card.id, 'platform-lead', ['platform-lead'], 'approved')).toThrow(/second person/);
    const state = { on: true, owner: 'platform-lead', why: 'only person' };
    expect(() => w.chat.decideCard(id, card.id, 'platform-lead', ['platform-lead'], 'approved', undefined, { state, via: 'code', confirm: 'db' })).toThrow(/type "db-1"/);
    w.chat.decideCard(id, card.id, 'platform-lead', ['platform-lead'], 'approved', undefined, { state, via: 'code', confirm: 'db-1' });
    await w.chat.idle();
    expect(w.runs.map((r) => r.argv.join(' '))).toEqual(['systemctl reload postgresql']);
    expect(w.store.auditOf(['ssh.decided'])[0]!.data).toMatchObject({ solo: true, self: true });

    const v = world(() => ({ calls: [runCall('web-1', ['apt-get', 'install', '-y', 'htop'], 'a tool')], text: 'proposed' }));
    const c2 = v.chat.ask('anna', 'install htop');
    await v.chat.idle();
    const k = v.chat.cards(c2.id)[0]!.card;
    v.chat.decideCard(c2.id, k.id, 'platform-lead', ['platform-lead'], 'rejected', 'not on web servers');
    expect(v.chat.get(c2.id, 'anna').messages.at(-1)!.text).toBe('platform-lead rejected `apt-get install -y htop` on web-1: not on web servers');
    expect(v.runs).toEqual([]);
  });

  it('never rules, shell syntax and unknown hosts are refused before anything runs; a card expires after an hour', async () => {
    const w = world(() => ({ calls: [runCall('web-1', ['rm', '-rf', '/']), { tool: 'ssh_run', input: { host: 'web-1', argv: 'ls; reboot', why: 'x' } }, runCall('web-1', ['sh', '-c', 'ls | head']), runCall('mail-1', ['uptime'])], text: 'tried' }));
    const { id } = w.chat.ask('anna', 'clean up');
    await w.chat.idle();
    expect(w.runs).toEqual([]);
    expect(w.chat.cards(id)).toEqual([]);
    const real = Date.now;
    const v = world(() => ({ calls: [runCall('web-1', ['systemctl', 'restart', 'nginx'], 'restart')], text: 'x' }));
    const c = v.chat.ask('anna', 'restart');
    await v.chat.idle();
    try {
      Date.now = () => real() + 61 * 60_000;
      expect(v.chat.cards(c.id)[0]!.state).toBe('expired');
      expect(() => v.chat.decideCard(c.id, v.chat.cards(c.id)[0]!.card.id, 'platform-lead', ['platform-lead'], 'approved')).toThrow(/expired/);
    } finally { Date.now = real; }
  });

  it('a changed host key: nothing runs, the host is stopped with an alert in the Inbox, never accepted by itself; a new pin lifts it', async () => {
    let presented = OTHER;
    const w = world(() => ({ calls: [runCall('web-1', ['uptime']), runCall('web-1', ['df', '-h'])], text: 'looked' }), { hostKey: () => presented });
    const { id } = w.chat.ask('anna', 'how is web-1?');
    await w.chat.idle();
    expect(w.runs.length).toBe(1); // the second call is refused by the stop, before ssh
    expect(w.chat.get(id, 'anna').messages.at(-1)!.text).toContain('STOPPED: the host key of web-1 is not the pinned one');
    const f = w.store.listFindings({ workspace: 'acme', status: 'open' }).find((x) => x.key === 'ssh-hostkey:servers/web-1')!;
    expect(f).toMatchObject({ kind: 'alert', data: { severity: 'critical', source: 'ssh', host: 'web-1' } });
    expect(f.proposal).toContain('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
    const spec = (w.cat.find('ToolServer', 'servers', 'acme')!.resource as ToolServer).spec;
    expect(w.store.isDenied([sshHostKey('servers', spec.ssh!.hosts[0]!)])).toBeTruthy();
    // the server answers right again: still stopped until a person pins (the stop is for these pins)
    presented = HOSTKEY;
    const agent = { role: 'chat' as const, model: 'm', instructions: 'x', tools: [{ server: 'servers', allow: ['run'] }] };
    const policy = { autonomy: 'assisted' as const, environments: { staging: { W0: 'auto' as const, W1: 'approve' as const } } };
    const isDenied = (k: string[]) => w.store.isDenied(k);
    expect(decide({ policy, agent, servers: { servers: spec }, call: { server: 'servers', kind: 'ssh', host: 'web-1', argv: ['uptime'] }, isDenied }).verdict).toBe('deny');
    const repinned = { ...spec, ssh: { ...spec.ssh!, hosts: [{ ...spec.ssh!.hosts[0]!, hostKeys: [OTHER] }, spec.ssh!.hosts[1]!] } };
    expect(decide({ policy, agent, servers: { servers: repinned }, call: { server: 'servers', kind: 'ssh', host: 'web-1', argv: ['uptime'] }, isDenied }).verdict).toBe('allow');
  });

  it('a budget of commands per conversation, and no tool without a runner or a grant', async () => {
    const w = world(() => ({ calls: Array.from({ length: 8 }, () => runCall('web-1', ['uptime'])), text: 'many' }));
    const { id } = w.chat.ask('anna', 'uptime a lot');
    await w.chat.idle();
    expect(w.runs.length).toBe(6);
    expect(w.chat.get(id, 'anna').messages.at(-1)!.text).toContain('6 commands is the limit');
    const store = memState();
    expect(sshTools({ agent: { role: 'chat', model: 'm', instructions: 'x', tools: [] }, servers: {}, gate: () => ({ verdict: 'deny', reason: '', server: '' }), runner: fakeRunner().runner, key: () => '', redact: makeRedactor(), store, workspace: 'acme', actor: 'x', usedFor: 'x' })).toEqual([]);
  });
});

describe('ssh_run with several ssh servers granted', () => {
  // two servers with one host each, as a person adds them one by one in Settings → Tools
  const one = (name: string): ToolServer['spec'] => ({ type: 'ssh', tools: [{ name: 'run', tier: 'W1' }], ssh: { hosts: [{ name, address: '192.0.2.10', user: 'dop', environment: 'staging', hostKeys: [HOSTKEY] }] } } as ToolServer['spec']);
  const servers = { alpha: one('alpha'), beta: one('beta'), both: { ...one('alpha'), ssh: { hosts: [...one('alpha').ssh!.hosts, ...one('beta').ssh!.hosts] } } as ToolServer['spec'] };
  const policy = { autonomy: 'assisted' as const, environments: { staging: { W0: 'auto' as const, W1: 'approve' as const } } };
  const agentOf = (...names: string[]) => ({ role: 'chat' as const, model: 'm', instructions: 'x', tools: names.map((server) => ({ server, allow: ['run'] })) });
  const toolOf = (agent: ReturnType<typeof agentOf>) => {
    const gate = (call: Parameters<typeof decide>[0]['call']) => decide({ policy, agent, servers, call, agentName: 'ops-chat' });
    const t = sshTools({ agent, servers, gate, runner: fakeRunner().runner, key: () => '', redact: makeRedactor(), store: memState(), workspace: 'acme', actor: 'x', usedFor: 'x' })[0]!;
    return { t, check: (i: Record<string, string>) => { const c = t.toCall!(i)!; return { call: c, d: gate(c) }; } };
  };
  const argv = '["uptime"]';

  it('a bare host goes to the one granted server that lists it (never to a server "")', () => {
    const { check } = toolOf(agentOf('alpha', 'beta'));
    for (const h of ['alpha', 'beta']) {
      const { call, d } = check({ host: h, argv, why: 'x' });
      expect(call).toMatchObject({ server: h, host: h });
      expect(d).toMatchObject({ verdict: 'allow', server: h, host: h });
    }
    expect(check({ host: 'beta/beta', argv, why: 'x' }).d.verdict).toBe('allow');
    expect(check({ host: 'beta', server: 'beta', argv, why: 'x' }).d.verdict).toBe('allow');
  });

  it('a host no granted server lists, or one that two list: a clear refusal that names the host and the agent', () => {
    const r = toolOf(agentOf('alpha', 'beta')).check({ host: 'gamma', argv, why: 'x' }).d;
    expect(r.verdict).toBe('deny');
    expect(r.reason).toBe('no ssh tool server granted to agent ops-chat covers host "gamma"; grant one in Settings → Agents (W1)');
    expect(r.reason).not.toContain('""');
    const amb = toolOf(agentOf('alpha', 'both')).check({ host: 'alpha', argv, why: 'x' }).d;
    expect(amb.verdict).toBe('deny');
    expect(amb.reason).toContain('host "alpha" is in more than one ssh tool server granted to agent ops-chat (alpha, both)');
    expect(toolOf(agentOf('alpha', 'both')).check({ host: 'both/alpha', argv, why: 'x' }).d.verdict).toBe('allow');
    // the policy alone, with no name: still never a server ""
    const bare = decide({ policy, agent: agentOf('alpha'), servers, call: { server: '', kind: 'ssh', host: 'beta', argv: ['uptime'] } });
    expect(bare.reason).toBe('no ssh tool server granted to this agent covers host "beta"; grant one in Settings → Agents (W1)');
    expect(decide({ policy, agent: agentOf('alpha'), servers, call: { server: '', kind: 'mcp', tool: 'x' } }).reason).toBe('the mcp call names no tool server');
  });
});

describe('ssh over the API', () => {
  it('keyscan by core with fingerprints and the command to compare; keygen; approve a card; the Inbox lists waiting cards', async () => {
    let turn = 0;
    const w = world(() => (turn++ === 0 ? { calls: [runCall('web-1', ['systemctl', 'restart', 'nginx'], 'down')], text: 'proposed' } : { calls: [], text: 'it runs' }));
    const dir = mkdtempSync(join(tmpdir(), 'dop-sshapi-'));
    const tokens = new ApiTokens(join(dir, 't.json'));
    const lead = tokens.add('platform-lead', ['platform-lead']);
    const anna = tokens.add('anna');
    const db = memConfig();
    const connections = new ConnectionService({ connections: connectionStoreFor(db, 'acme', () => Buffer.alloc(32, 3)), store: w.store, workspace: 'acme', catalogue: () => w.cat });
    const { Operator } = await import('../src/index.js');
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.model, workspace: 'acme' });
    const api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, chat: w.chat, connections, sshRunner: w.runner, sshEgress: '192.0.2.10' });
    const { port } = await api.listen(0, '127.0.0.1');
    const call = async (t: string, method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    };
    try {
      const scan = await call(lead, 'POST', '/api/ssh/keyscan', { address: 'web-1.example.com', port: 22 });
      expect(scan.status).toBe(200);
      expect(scan.body.keys).toEqual([{ type: 'ssh-ed25519', key: HOSTKEY, fingerprint: expect.stringMatching(/^SHA256:/), command: 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub' }]);
      expect((await call(lead, 'POST', '/api/ssh/keyscan', { address: 'web-1.example.com; reboot' })).status).toBe(400);
      // a keyscan makes core reach out to an address: a connections approver's (here the Policy's W1), a token with the role
      expect((await call(anna, 'POST', '/api/ssh/keyscan', { address: 'web-1.example.com' })).status).toBe(403);
      const kg = await call(lead, 'POST', '/api/ssh/keygen', { name: 'ssh-ops' });
      expect(kg.status).toBe(200);
      expect(String(kg.body.authorizedKeys)).toMatch(/^from="192\.0\.2\.10",no-agent-forwarding/);
      expect(JSON.stringify(kg.body)).not.toContain('PRIVATE');
      expect((await call(anna, 'GET', '/api/ssh/key?connection=ssh-ops')).body).toMatchObject({ fingerprint: kg.body.fingerprint, egress: '192.0.2.10' });

      const { id } = w.chat.ask('anna', 'nginx is down');
      await w.chat.idle();
      const ib = (await call(lead, 'GET', '/api/inbox')).body as { sshCommands: { id: string; chat: string; host: string }[] };
      expect(ib.sshCommands).toEqual([expect.objectContaining({ chat: id, host: 'web-1' })]);
      expect((await call(anna, 'POST', '/api/chat/ssh/approve', { chat: id, id: ib.sshCommands[0]!.id })).status).toBe(403);
      expect((await call(lead, 'POST', '/api/chat/ssh/approve', { chat: id, id: ib.sshCommands[0]!.id })).status).toBe(202);
      await w.chat.idle();
      expect(w.runs.map((r) => r.argv.join(' '))).toEqual(['systemctl restart nginx']);
      expect(((await call(lead, 'GET', '/api/inbox')).body as { sshCommands: unknown[] }).sshCommands).toEqual([]);
    } finally { await api.close(); }
  });
});
