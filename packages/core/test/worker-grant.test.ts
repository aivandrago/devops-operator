import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  Broker, Operator, ScriptedModel, WorkerPool, makeRedactor,
  type ContainerSpec, type DockerPort, type ExecRequest, type KeyringPort, type Minter, type Script,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const T0 = Date.parse('2026-12-05T09:00:00Z');
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEYAB';
const GH_TOKEN = 'ghs\x5fTASKTOKEN0123456789abcdefghijklmnopq';

class FakeDocker implements DockerPort {
  containers = new Map<string, ContainerSpec>();
  execs: ExecRequest[] = [];
  private n = 0;
  async create(spec: ContainerSpec) { const id = `c${++this.n}`; this.containers.set(id, spec); return id; }
  async start() {}
  async exec(_id: string, req: ExecRequest) {
    this.execs.push(req);
    // the command prints its environment, as a careless tool might
    return { code: 0, stdout: Buffer.from((req.env ?? []).join('\n')), stderr: Buffer.alloc(0) };
  }
  async remove(id: string) { this.containers.delete(id); }
  async list(labels: Record<string, string>) { return [...this.containers.entries()].filter(([, c]) => Object.entries(labels).every(([k, v]) => c.labels[k] === v)).map(([id, c]) => ({ id, labels: c.labels })); }
  async inspect() { return undefined; }
}

function setup() {
  const store = new SqliteStateStore(':memory:', { now: () => T0 });
  const keyring: KeyringPort = { async get() { return 'root-secret-never-in-a-worker'; } };
  const minted: string[] = [];
  const aws: Minter = { type: 'aws-sts', async mint(ctx) { minted.push(ctx.name); return { env: { AWS_ACCESS_KEY_ID: 'ASI\x41TASK000000000001', AWS_SECRET_ACCESS_KEY: AWS_SECRET }, secrets: [AWS_SECRET], expiresAt: ctx.now() + 3_600_000 }; } };
  const gh: Minter = { type: 'github-app', async mint(ctx) { minted.push(ctx.name); return { env: { GH_TOKEN, GIT_CONFIG_VALUE_0: 'store --file=~/.dop/git/credentials' }, files: { 'git/credentials': `https://x-access-token:${GH_TOKEN}@github.com\n` }, secrets: [GH_TOKEN], expiresAt: ctx.now() + 3_600_000 }; } };
  const redact = makeRedactor();
  const cat = loadCatalogue(EXAMPLES);
  const broker = new Broker({ store, catalogue: cat, workspace: 'acme', keyring, minters: [aws, gh], redact, now: () => T0 });
  const docker = new FakeDocker();
  const script: Script = {
    structured: {
      triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: (req) => (req.prompt.includes('Plan step plan')
      ? { calls: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }, { tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }], text: 'planned' }
      : { calls: [], text: 'ok' }),
    costUsd: 0.01,
  };
  const model = new ScriptedModel(script);
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't', broker, now: () => T0, workers: new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' }) });
  return { store, op, docker, minted, model };
}

describe('the worker gets the step\'s minted credentials, and only those', () => {
  it('mints once per step, passes env and files to the worker, strips the values, revokes and removes at the end', async () => {
    const { store, op, docker, minted, model } = setup();
    op.intake({ key: 'PLAT-8', title: 'Resize', requester: 'dana' });
    await op.run('PLAT-8'); // plan runs, apply waits for approval

    expect(minted).toEqual(['aws-nonprod', 'gh-app']); // the agent's credentials, minted once for two commands
    const cmds = docker.execs.filter((e) => e.stdin === undefined);
    expect(cmds).toHaveLength(2);
    for (const c of cmds) expect(c.env).toEqual(expect.arrayContaining([`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`, `GH_TOKEN=${GH_TOKEN}`, 'GIT_CONFIG_VALUE_0=store --file=/work/.dop/git/credentials']));
    const put = docker.execs.filter((e) => e.stdin !== undefined);
    expect(put.map((e) => e.argv.at(-1))).toEqual(['/work/.dop/git/credentials']);
    expect([...docker.containers.values()][0]!.env!.join(' ')).not.toContain(AWS_SECRET); // never in the container config

    // what the agent saw: the command printed its env, the values are gone
    const seen = JSON.stringify(model.log) + JSON.stringify(store.exportAudit());
    expect(seen).not.toContain(AWS_SECRET);
    expect(seen).not.toContain(GH_TOKEN);
    expect(seen).not.toContain('root-secret-never-in-a-worker');

    op.approve('PLAT-8', 'apply', 'platform-lead', 'approved');
    await op.run('PLAT-8');
    expect(store.getTask('PLAT-8')!.state).toBe('Done');
    // these fake minters cannot revoke, so the broker ends the leases as expired; none stays active
    expect(store.listLeases({ task: 'PLAT-8' }).map((l) => l.status)).toEqual(['expired', 'expired']);
    expect(docker.containers.size).toBe(0);
  });
});
