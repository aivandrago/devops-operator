import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { destinationArgs, sshConfig, sshKey, type MintContext } from '../src/index.js';

const HOSTS = [
  { host: 'bastion.acme.internal', user: 'ops' },
  { host: 'db1.prod.acme.internal', user: 'ops', proxyJump: 'bastion.acme.internal' },
];

const haveSsh = spawnSync('ssh-agent', ['-h']).error === undefined && spawnSync('ssh-keygen', ['-?']).error === undefined;

function keys(dir: string) {
  const user = join(dir, 'user');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'task-key', '-f', user]);
  const host = join(dir, 'host');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', host]);
  const pub = readFileSync(`${host}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
  mkdirSync(join(dir, 'res/ssh'), { recursive: true });
  writeFileSync(join(dir, 'res/ssh/acme_known_hosts'), HOSTS.map((h) => `${h.host} ${pub}`).join('\n') + '\n');
  return { privateKey: readFileSync(user, 'utf8') };
}

describe('ssh-key helpers', () => {
  it('destination constraints include the hop through the jump host', () => {
    expect(destinationArgs(HOSTS)).toEqual(['-h', 'ops@bastion.acme.internal', '-h', 'bastion.acme.internal', '-h', 'bastion.acme.internal>ops@db1.prod.acme.internal']);
  });
  it('ssh_config pins the agent and the known hosts and never forwards the agent', () => {
    const c = sshConfig(HOSTS, '~/.dop/ssh/known_hosts');
    expect(c).toContain('Host db1.prod.acme.internal\n  User ops\n  ProxyJump bastion.acme.internal\n  IdentitiesOnly yes\n  IdentityAgent SSH_AUTH_SOCK\n  UserKnownHostsFile ~/.dop/ssh/known_hosts');
    expect(c.match(/StrictHostKeyChecking yes/g)!.length).toBe(2);
    expect(c).toContain('ForwardAgent no');
  });
});

describe.skipIf(!haveSsh)('per-task ssh-agent (real OpenSSH)', () => {
  it('loads only this key with constraints, never writes it, and is gone after revoke', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-sshtest-'));
    const { privateKey } = keys(dir);
    const run = join(dir, 'run');
    mkdirSync(run);
    const m = sshKey({ resourceDir: join(dir, 'res'), runtimeDir: run });
    const ctx: MintContext = {
      task: 'PLAT-9', workspace: 'acme', name: 'ssh-bastion', now: () => Date.now(),
      spec: { type: 'ssh-key', source: { keychain: 'ssh-bastion' }, hosts: HOSTS, knownHosts: 'ssh/acme_known_hosts', lifetime: 'task' },
      root: async () => privateKey,
    };
    const minted = await m.mint(ctx);
    const sock = minted.env!.SSH_AUTH_SOCK!;
    const list = spawnSync('ssh-add', ['-l'], { env: { ...process.env, SSH_AUTH_SOCK: sock }, encoding: 'utf8' });
    expect(list.status).toBe(0);
    expect(list.stdout).toMatch(/task-key \(ED25519\)/);
    expect(minted.files!['ssh/config']).toContain('IdentityAgent SSH_AUTH_SOCK');
    expect(minted.files!['ssh/known_hosts']).toContain('bastion.acme.internal ssh-ed25519');

    // the private key is nowhere on disk under the agent folder, and not in what the worker gets
    const agentDir = join(run, readdirSync(run)[0]!);
    for (const f of readdirSync(agentDir)) {
      const p = join(agentDir, f);
      if (!p.endsWith('.sock')) expect(readFileSync(p, 'utf8')).not.toContain('PRIVATE KEY');
    }
    expect(JSON.stringify(minted)).not.toContain('PRIVATE KEY');

    const note = await m.revoke!({ id: 1, task: 'PLAT-9', workspace: 'acme', credential: 'ssh-bastion', type: 'ssh-key', status: 'active', expires: 0, created: 0, revoke: minted.revoke }, undefined, async () => privateKey);
    expect(note).toContain('agent stopped');
    expect(existsSync(sock)).toBe(false);
    expect(existsSync(agentDir)).toBe(false);
    expect(spawnSync('ssh-add', ['-l'], { env: { ...process.env, SSH_AUTH_SOCK: sock } }).status).not.toBe(0);
  });

  it('a host that is not in the pinned known_hosts stops the mint and leaves nothing behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-sshtest-'));
    const { privateKey } = keys(dir);
    const run = join(dir, 'run');
    mkdirSync(run);
    const m = sshKey({ resourceDir: join(dir, 'res'), runtimeDir: run });
    await expect(m.mint({
      task: 'PLAT-10', workspace: 'acme', name: 'ssh-bastion', now: () => Date.now(),
      spec: { type: 'ssh-key', source: { keychain: 'ssh-bastion' }, hosts: [{ host: 'unknown.example.net', user: 'ops' }], knownHosts: 'ssh/acme_known_hosts' },
      root: async () => privateKey,
    })).rejects.toThrow(/ssh-add failed/);
    expect(readdirSync(run)).toEqual([]);
  });
});
