import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRelay, DockerApi, Operator, RELAY_PL, WorkerPool, makeRedactor,
  type AttachedExec, type DockerPort,
} from '../src/index.js';

// the relay's core side runs in this process: commands that talk through it must not block the event loop
const run = (cmd: string, args: string[], env: Record<string, string>) =>
  promisify(execFile)(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20_000 }).then((r) => ({ status: 0, stdout: r.stdout }), (e: { code?: number; stdout?: string }) => ({ status: e.code ?? 1, stdout: e.stdout ?? '' }));
const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0 || spawnSync(cmd, args, { stdio: 'ignore' }).error === undefined;
const haveTools = has('perl', ['-e', '1']) && has('ssh-agent', ['-h']) && spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' }).error === undefined;

/** A real ssh-agent with one throwaway key. */
function agent() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-relay-'));
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'dop-relay-test', '-f', join(dir, 'id')]);
  const sock = join(dir, 'agent.sock');
  const p = spawn('ssh-agent', ['-D', '-a', sock], { stdio: 'ignore' });
  for (let i = 0; i < 100 && spawnSync('test', ['-S', sock]).status !== 0; i++) execFileSync('sleep', ['0.05']);
  execFileSync('ssh-add', ['-q', join(dir, 'id')], { env: { ...process.env, SSH_AUTH_SOCK: sock } });
  const pub = readFileSync(join(dir, 'id.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ');
  rmSync(join(dir, 'id')); // the private key now lives only in the agent
  return { dir, sock, pub, stop: () => { p.kill(); rmSync(dir, { recursive: true, force: true }); } };
}

/** The relay run on this host instead of in a container: the same script, its socket in a temp folder. */
function localAttach(relaySock: string): DockerPort['attach'] {
  return async (_id, req) => {
    expect(req.argv[0]).toBe('/bin/sh');
    const p = spawn('perl', ['-e', RELAY_PL, relaySock], { stdio: ['pipe', 'pipe', 'pipe'] });
    const errs: Buffer[] = [];
    p.stderr.on('data', (b: Buffer) => errs.push(b));
    const closed = new Promise<string>((r) => p.on('close', () => r(Buffer.concat(errs).toString('utf8'))));
    const ex: AttachedExec = { write: (b) => { p.stdin.write(b); }, end: () => p.stdin.end(), onStdout: (cb) => { p.stdout.on('data', cb); }, closed };
    return ex;
  };
}

describe.skipIf(!haveTools)('ssh agent relay (local perl, real ssh-agent)', () => {
  let a: ReturnType<typeof agent>;
  beforeAll(() => { a = agent(); });
  afterAll(() => a.stop());

  it('ssh-add through the relay sees exactly the task key; many connections; gone after close', { timeout: 60_000 }, async () => {
    const relaySock = join(a.dir, 'relay.sock');
    const docker = { attach: localAttach(relaySock) } as unknown as DockerPort;
    const relay = await AgentRelay.start(docker, 'c1', a.sock);
    const list = () => run('ssh-add', ['-L'], { SSH_AUTH_SOCK: relaySock });
    for (let i = 0; i < 3; i++) {
      const r = await list();
      expect(r.status).toBe(0);
      expect(r.stdout.trim().split(' ').slice(0, 2).join(' ')).toBe(a.pub);
    }
    // a signature through the relay: ssh-keygen -Y sign uses the agent when given the public key
    const pubFile = join(a.dir, 'id.pub');
    const msg = join(a.dir, 'msg');
    execFileSync('sh', ['-c', 'printf hello > "$1"', 'w', msg]);
    const s = await run('ssh-keygen', ['-Y', 'sign', '-n', 'test', '-f', pubFile, msg], { SSH_AUTH_SOCK: relaySock });
    expect(s.status).toBe(0);
    expect(readFileSync(`${msg}.sig`, 'utf8')).toContain('BEGIN SSH SIGNATURE');
    await relay.close();
    expect(spawnSync('test', ['-S', relaySock]).status).not.toBe(0);
  });

  it('fails clearly when the endpoint cannot attach', async () => {
    await expect(AgentRelay.start({} as DockerPort, 'c1', a.sock)).rejects.toThrow('cannot attach');
  });
});

describe('the grant moves the agent socket out of the env', () => {
  it('mintGrant passes SSH_AUTH_SOCK as agentSocket, refuses a second ssh credential', async () => {
    const { loadCatalogue } = await import('@devops-operator/resources');
    const { SqliteStateStore } = await import('@devops-operator/state');
    const { ScriptedModel } = await import('../src/index.js');
    const op = new Operator({ store: new SqliteStateStore(':memory:'), catalogue: loadCatalogue(join(import.meta.dirname, '../../../examples/agents')), model: new ScriptedModel({}), workspace: 'acme' }) as unknown as { o: { broker: unknown }; mintGrant(t: string, s: string, n: string[], tools: string[]): Promise<{ env: Record<string, string>; agentSocket?: string; files: Record<string, string> }> };
    op.o.broker = { mint: async (_t: string, name: string) => ({ env: { SSH_AUTH_SOCK: `/run/${name}.sock`, X: '1' }, files: { 'ssh/config': 'c' }, secrets: [], expiresAt: 0 }) };
    const g = await op.mintGrant('T', 'plan', ['ssh-bastion'], []);
    expect(g.agentSocket).toBe('/run/ssh-bastion.sock');
    expect(g.env).toEqual({ X: '1' });
    await expect(op.mintGrant('T', 'plan', ['ssh-bastion', 'ssh-deploy'], [])).rejects.toThrow('one ssh credential per agent');
  });
});

const IMAGE = 'debian:bookworm-slim';
function dockerWithImage(): boolean {
  try {
    accessSync('/var/run/docker.sock', constants.R_OK | constants.W_OK);
    try { execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }); } catch { execFileSync('docker', ['pull', '-q', IMAGE], { stdio: 'ignore', timeout: 180_000 }); }
    return haveTools;
  } catch { return false; }
}

describe.runIf(dockerWithImage())('ssh agent relay in a real worker container', () => {
  it('a command in the worker lists the task key through the relay; nothing is left after release', async () => {
    const a = agent();
    const docker = new DockerApi();
    const pool = new WorkerPool({ docker, workspace: `relay-${process.pid}`, image: IMAGE });
    try {
      // the agent protocol by hand (perl is all debian-slim has): REQUEST_IDENTITIES (11) -> IDENTITIES_ANSWER (12)
      const probe = 'use IO::Socket::UNIX; my $s = IO::Socket::UNIX->new(Peer => $ENV{SSH_AUTH_SOCK}) or die "connect: $!"; print $s pack("NC", 1, 11); read($s, my $l, 4); read($s, my $b, unpack("N", $l)); my ($t, $n) = unpack("CN", $b); printf("type=%d keys=%d\\n", $t, $n); my @st = stat($ENV{SSH_AUTH_SOCK}); printf("mode=%o\\n", $st[2] & 0777);';
      const r = await pool.run('T-1', ['perl', '-e', probe], { redact: makeRedactor(), grant: { agentSocket: a.sock, files: { 'ssh/config': 'Host x\n  IdentityAgent SSH_AUTH_SOCK\n' } } });
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('type=12 keys=1');
      expect(r.stdout).toContain('mode=600');
      const inc = await pool.run('T-1', ['cat', '/work/.ssh/config'], { redact: makeRedactor(), grant: { agentSocket: a.sock } });
      expect(inc.stdout).toBe('Include /work/.dop/ssh/config\n');
      // the private key is nowhere in the worker
      const grep = await pool.run('T-1', ['sh', '-c', 'grep -rl "PRIVATE KEY" /work /tmp 2>/dev/null; echo done'], { redact: makeRedactor(), grant: { agentSocket: a.sock } });
      expect(grep.stdout.trim()).toBe('done');
    } finally {
      await pool.release('T-1');
      a.stop();
    }
    expect(await docker.list({ 'devops-operator.workspace': `relay-${process.pid}` })).toEqual([]);
  }, 120_000);
});
