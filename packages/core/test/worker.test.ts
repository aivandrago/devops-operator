import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  DockerApi, LABEL_TASK, LABEL_WS, Operator, ScriptedModel, WorkerPool, demux, makeRedactor,
  type ContainerSpec, type DockerPort, type ExecRequest, type Script,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** A fake Docker that records what core asks for. */
class FakeDocker implements DockerPort {
  containers = new Map<string, { spec: ContainerSpec; running: boolean }>();
  execs: { id: string; req: ExecRequest }[] = [];
  private n = 0;
  async create(spec: ContainerSpec) { const id = `c${++this.n}`; this.containers.set(id, { spec, running: false }); return id; }
  async start(id: string) { this.containers.get(id)!.running = true; }
  async exec(id: string, req: ExecRequest) {
    this.execs.push({ id, req });
    const cmd = req.argv.slice(req.argv[0] === 'timeout' ? 6 : 0);
    return { code: 0, stdout: Buffer.from(`ran ${cmd.join(' ')} in ${id}`), stderr: Buffer.alloc(0) };
  }
  async remove(id: string) { this.containers.delete(id); }
  async list(labels: Record<string, string>) {
    return [...this.containers.entries()].filter(([, c]) => Object.entries(labels).every(([k, v]) => c.spec.labels[k] === v)).map(([id, c]) => ({ id, labels: c.spec.labels }));
  }
  async inspect(id: string) { const c = this.containers.get(id); return c ? { running: c.running, user: c.spec.user, readonlyRootfs: true, capDrop: ['ALL'], network: c.spec.network } : undefined; }
}

describe('demux', () => {
  it('splits Docker stdout and stderr frames', () => {
    const frame = (k: number, s: string) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = k; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
    const r = demux(Buffer.concat([frame(1, 'out1 '), frame(2, 'err'), frame(1, 'out2')]));
    expect(r.stdout.toString()).toBe('out1 out2');
    expect(r.stderr.toString()).toBe('err');
  });
});

describe('worker pool (fake Docker)', () => {
  it('one hardened container per task, commands through timeout, files through stdin, removed at the end', async () => {
    const d = new FakeDocker();
    const pool = new WorkerPool({ docker: d, workspace: 'acme', image: 'toolbox@sha256:abc' });
    const redact = makeRedactor();
    const r = await pool.run('PLAT-1', ['aws', 'sts', 'get-caller-identity'], { redact, grant: { env: { AWS_REGION: 'eu-west-1', KUBECONFIG: '~/.dop/kube/config' }, files: { 'kube/config': 'apiVersion: v1' }, secrets: ['get-caller-identity'] } });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('ran aws sts [REDACTED] in c1'); // the grant's secret values are stripped
    await pool.run('PLAT-1', ['kubectl', 'get', 'pods'], { redact });
    await pool.run('PLAT-2', ['gh', 'pr', 'list'], { redact });

    expect(d.containers.size).toBe(2);
    const c1 = [...d.containers.values()][0]!.spec;
    expect(c1).toMatchObject({ image: 'toolbox@sha256:abc', user: '10001:10001', network: 'none', labels: { [LABEL_TASK]: 'PLAT-1', [LABEL_WS]: 'acme' } });
    expect(c1.env!.join(' ')).not.toContain('AWS_REGION'); // grant env is per command, not in the container config

    const put = d.execs.find((e) => e.req.stdin !== undefined)!;
    expect(put.req.argv.at(-1)).toBe('/work/.dop/kube/config');
    expect(put.req.stdin).toBe('apiVersion: v1');
    const aws = d.execs.find((e) => e.req.argv.includes('aws'))!;
    expect(aws.req.argv.slice(0, 6)).toEqual(['timeout', '-s', 'TERM', '-k', '10', '600']);
    expect(aws.req.env).toContain('KUBECONFIG=/work/.dop/kube/config');

    await pool.release('PLAT-1');
    expect([...d.containers.values()].map((c) => c.spec.labels[LABEL_TASK])).toEqual(['PLAT-2']);
    await expect(pool.put('PLAT-3', { '../etc/passwd': 'x' })).rejects.toThrow('bad file path');
  });

  it('removes containers left from a crash', async () => {
    const d = new FakeDocker();
    const old = new WorkerPool({ docker: d, workspace: 'acme', image: 'x' });
    await old.ensure('PLAT-1');
    await old.ensure('PLAT-2');
    const other = new WorkerPool({ docker: d, workspace: 'globex', image: 'x' });
    await other.ensure('G-1');
    const fresh = new WorkerPool({ docker: d, workspace: 'acme', image: 'x' });
    expect((await fresh.reap(() => true)).sort()).toEqual(['PLAT-1', 'PLAT-2']);
    expect([...d.containers.values()].map((c) => c.spec.labels[LABEL_TASK])).toEqual(['G-1']); // another workspace is not touched
  });

  it('the operator runs a task\'s commands in its worker and removes it when the task ends', async () => {
    const d = new FakeDocker();
    const store = new SqliteStateStore(':memory:');
    const script: Script = {
      structured: {
        triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
        plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
      agent: (req) => (req.prompt.includes('Plan step plan') ? { calls: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }], text: 'planned' } : { calls: [], text: 'ok' }),
      costUsd: 0.01,
    };
    let host = 0;
    const op = new Operator({ store, catalogue: loadCatalogue(EXAMPLES), model: new ScriptedModel(script), workspace: 'acme', owner: 't', workers: new WorkerPool({ docker: d, workspace: 'acme', image: 'x' }), runner: async () => { host++; throw new Error('must not run on the host'); } });
    op.intake({ key: 'PLAT-5', title: 'Resize', requester: 'dana' });
    await op.run('PLAT-5'); // stops at the W1 apply step
    expect(host).toBe(0);
    expect(d.execs.map((e) => e.req.argv.slice(6).join(' '))).toEqual(['terraform plan -out=tf.plan']);
    expect(d.containers.size).toBe(1);
    op.approve('PLAT-5', 'apply', 'platform-lead', 'approved');
    await op.run('PLAT-5');
    expect(store.getTask('PLAT-5')!.state).toBe('Done');
    expect(d.containers.size).toBe(0);
  });
});

function dockerAvailable(): boolean {
  try {
    accessSync('/var/run/docker.sock', constants.R_OK | constants.W_OK);
    execFileSync('docker', ['image', 'inspect', 'alpine:3.20'], { stdio: 'ignore' });
    return true;
  } catch {
    try { execFileSync('docker', ['pull', '-q', 'alpine:3.20'], { stdio: 'ignore', timeout: 120_000 }); return true; } catch { return false; }
  }
}

describe.runIf(dockerAvailable())('worker pool (real Docker)', () => {
  it('runs in a hardened container and leaves nothing behind', async () => {
    const docker = new DockerApi();
    const ws = `t${process.pid}`;
    const pool = new WorkerPool({ docker, workspace: ws, image: 'alpine:3.20', timeoutSec: 30 });
    const redact = makeRedactor();
    try {
      const id = await pool.run('PLAT-1', ['id', '-u'], { redact });
      expect(id).toMatchObject({ code: 0, stdout: '10001\n' });
      const c = (await docker.list({ [LABEL_WS]: ws }))[0]!;
      expect(await docker.inspect(c.id)).toMatchObject({ running: true, user: '10001:10001', readonlyRootfs: true, capDrop: ['ALL'], network: 'none' });

      const ro = await pool.run('PLAT-1', ['touch', '/etc/x'], { redact });
      expect(ro.code).not.toBe(0);
      expect(ro.stderr).toMatch(/Read-only file system/);

      const net = await pool.run('PLAT-1', ['wget', '-q', '-T', '3', '-O', '-', 'http://1.1.1.1/'], { redact });
      expect(net.code).not.toBe(0); // no network unless an egress network is given

      const f = await pool.run('PLAT-1', ['sh', '-c', 'stat -c %a "$DOP_FILES/git/credentials"; cat "$DOP_FILES/git/credentials"; echo "$TOKEN_ENV"'], {
        redact, grant: { files: { 'git/credentials': 'https://x-access-token:ghs\x5fabcdefghijklmnopqrstuvwxyz0123456789@github.com\n' }, env: { TOKEN_ENV: 'per-command-value' }, secrets: ['per-command-value'] },
      });
      expect(f.code).toBe(0);
      expect(f.stdout).toContain('600');
      expect(f.stdout).not.toContain('ghs_abcdefghijklmnop');
      expect(f.stdout).not.toContain('per-command-value');

      const slow = await new WorkerPool({ docker, workspace: ws, image: 'alpine:3.20', timeoutSec: 1 }).run('PLAT-2', ['sleep', '5'], { redact });
      expect(slow.timedOut).toBe(true);
    } finally {
      await pool.release('PLAT-1');
      await pool.release('PLAT-2');
      await new WorkerPool({ docker, workspace: ws, image: 'x' }).reap(() => false);
    }
    expect(await docker.list({ [LABEL_WS]: ws })).toEqual([]);
  }, 120_000);
});
