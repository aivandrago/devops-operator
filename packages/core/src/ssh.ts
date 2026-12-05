/**
 * ssh-key minter (SPEC §9.1.3): a per-task ssh-agent that holds only this credential's key, with a lifetime and
 * destination constraints (`ssh-add -h`, OpenSSH 8.9+), so a key for bastion.acme.internal cannot be used anywhere else.
 *
 * - The private key goes to `ssh-add -` on stdin. It never touches disk and never enters the worker.
 * - The worker gets `SSH_AUTH_SOCK`, a generated `ssh_config` (IdentitiesOnly, IdentityAgent, ProxyJump,
 *   StrictHostKeyChecking yes) and the workspace's pinned known_hosts.
 * - Revoke: remove every key from the agent through its socket, stop the agent, delete the folder.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Lease } from '@devops-operator/state';
import type { MintContext, Minted, Minter } from './broker.js';
import { parseDuration } from './watches.js';

export interface SshOptions {
  /** Folder the Credential's `knownHosts` path is relative to (the resource folder). */
  resourceDir: string;
  /** Where per-task agent folders are made (default: the OS temp folder). */
  runtimeDir?: string;
  sshAgent?: string;
  sshAdd?: string;
  /** Lifetime used for `lifetime: task` (the agent is stopped with the task anyway). */
  taskLifetime?: string;
}

function runTool(cmd: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    // a tool that exits without reading stdin (ssh-add -D) closes the pipe first: that is not an error
    p.stdin.on('error', () => {});
    p.stdin.end(opts.input ?? '');
  });
}

async function waitFor(path: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error('ssh-agent did not start');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** `-h` arguments: each host, and for a host behind a jump host, the jump host and the hop through it. */
export function destinationArgs(hosts: { host: string; user: string; proxyJump?: string }[]): string[] {
  const out = new Set<string>();
  for (const h of hosts) {
    if (h.proxyJump) {
      out.add(h.proxyJump);
      out.add(`${h.proxyJump}>${h.user}@${h.host}`);
    } else {
      out.add(`${h.user}@${h.host}`);
    }
  }
  return [...out].flatMap((d) => ['-h', d]);
}

/** `IdentityAgent SSH_AUTH_SOCK` takes the socket from the environment: core's path on the host, the relay's in a worker. */
export function sshConfig(hosts: { host: string; user: string; proxyJump?: string }[], knownHosts: string): string {
  return hosts.map((h) => [
    `Host ${h.host}`,
    `  User ${h.user}`,
    ...(h.proxyJump ? [`  ProxyJump ${h.proxyJump}`] : []),
    '  IdentitiesOnly yes',
    '  IdentityAgent SSH_AUTH_SOCK',
    `  UserKnownHostsFile ${knownHosts}`,
    '  StrictHostKeyChecking yes',
    '  ForwardAgent no',
  ].join('\n')).join('\n\n') + '\n';
}

export function sshKey(o: SshOptions): Minter {
  const agents = new Map<number, ChildProcess>();
  const sshAgent = o.sshAgent ?? 'ssh-agent';
  const sshAdd = o.sshAdd ?? 'ssh-add';
  return {
    type: 'ssh-key',
    async mint(ctx: MintContext): Promise<Minted> {
      const { spec } = ctx;
      if (!spec.hosts?.length) throw new Error(`${ctx.name}: ssh-key needs hosts`);
      if (!spec.knownHosts) throw new Error(`${ctx.name}: ssh-key needs knownHosts (an unknown host key must stop the step)`);
      const khPath = isAbsolute(spec.knownHosts) ? spec.knownHosts : join(o.resourceDir, spec.knownHosts);
      const known = readFileSync(khPath, 'utf8');
      const lifetime = Math.round(parseDuration(spec.lifetime && spec.lifetime !== 'task' ? spec.lifetime : o.taskLifetime ?? '12h', undefined, 7 * 24 * 3_600_000) / 1000);

      const dir = mkdtempSync(join(o.runtimeDir ?? tmpdir(), `dop-ssh-${ctx.task.replace(/[^\w.-]/g, '-')}-`));
      chmodSync(dir, 0o700);
      const sock = join(dir, 'agent.sock');
      const agent = spawn(sshAgent, ['-D', '-a', sock], { stdio: 'ignore', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
      try {
        await waitFor(sock);
        const r = await runTool(sshAdd, ['-q', '-t', String(lifetime), '-H', khPath, ...destinationArgs(spec.hosts), '-'], { env: { SSH_AUTH_SOCK: sock }, input: await ctx.root() });
        if (r.code !== 0) throw new Error(`ssh-add failed: ${r.stderr.trim().slice(0, 300)}`);
      } catch (e) {
        // let the agent exit before the folder goes, or it can race the removal
        const exited = agent.exitCode !== null || agent.signalCode !== null
          ? Promise.resolve()
          : new Promise<void>((r) => { agent.once('exit', () => r()); setTimeout(r, 2000).unref(); });
        agent.kill();
        await exited;
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        throw e;
      }
      if (agent.pid) agents.set(agent.pid, agent);
      const workerKnown = '~/.dop/ssh/known_hosts'; // the file below, under FILES_DIR
      return {
        env: { SSH_AUTH_SOCK: sock },
        files: { 'ssh/config': sshConfig(spec.hosts, workerKnown), 'ssh/known_hosts': known },
        secrets: [],
        expiresAt: ctx.now() + lifetime * 1000,
        revoke: { sock, dir, pid: agent.pid },
      };
    },
    async revoke(l: Lease): Promise<string> {
      const rv = l.revoke as { sock: string; dir: string; pid?: number };
      // through the socket first: this works after a restart too, and cannot hit an unrelated process
      if (existsSync(rv.sock)) await runTool(sshAdd, ['-D'], { env: { SSH_AUTH_SOCK: rv.sock } });
      const child = rv.pid ? agents.get(rv.pid) : undefined;
      if (child) { child.kill(); agents.delete(rv.pid!); }
      rmSync(rv.dir, { recursive: true, force: true });
      return 'keys removed, agent stopped, socket gone';
    },
  };
}
