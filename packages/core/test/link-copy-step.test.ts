/**
 * dop link, slice 3: a credential copied from the person's laptop for ONE step (linkCopy). The step's worker gets the
 * copy in its grant (env and files, redacted everywhere), the command runs in the worker, not on the laptop, and when
 * the step ends the copy is dropped: the files are removed from the worker, audited as link.dropped. Never stored.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { Operator, ScriptedModel, WorkerPool, type ContainerSpec, type DockerPort, type ExecRequest, type Script } from '../src/index.js';
import { LinkError, type LinkAsk, type LinkRunner } from '../src/link-hub.js';
import type { LinkCopy } from '../src/link-kit.js';

const TOKEN = 'k8s-aws-v1.aHR0cHM6Ly9zdHMuYW1hem9uYXdzLmNvbS8_QWN0aW9uPUdldENhbGxlcklkZW50aXR5';

class FakeDocker implements DockerPort {
  containers = new Map<string, ContainerSpec>();
  execs: ExecRequest[] = [];
  private n = 0;
  async create(spec: ContainerSpec) { const id = `c${++this.n}`; this.containers.set(id, spec); return id; }
  async start() {}
  // the command prints its environment and what it was given, as a careless tool might
  async exec(_id: string, req: ExecRequest) { this.execs.push(req); return { code: 0, stdout: Buffer.from(`${(req.env ?? []).join('\n')}\n${req.stdin ?? ''}`), stderr: Buffer.alloc(0) }; }
  async remove(id: string) { this.containers.delete(id); }
  async list(labels: Record<string, string>) { return [...this.containers.entries()].filter(([, c]) => Object.entries(labels).every(([k, v]) => c.labels[k] === v)).map(([id, c]) => ({ id, labels: c.labels })); }
  async inspect() { return undefined; }
}

function setup(online: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-linkcopy-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'link.yaml'), [
    'apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: Credential', 'metadata: { name: kube-copy, workspace: acme }',
    'spec: { type: host-config, heldBy: link, linkCopy: true, fromHostConfig: { tool: kubectl, context: staging } }', '---',
    'apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: ToolServer', 'metadata: { name: kube-step, workspace: acme }',
    'spec:', '  type: cli', '  image: dop-toolbox', '  credential: kube-copy', '  tools:', '    - { name: get, match: "kubectl get *", tier: R }', '',
  ].join('\n'));
  const agent = join(dir, 'agents', 'terraform-specialist.yaml');
  writeFileSync(agent, readFileSync(agent, 'utf8').replace('  tools:\n', '  tools:\n    - server: kube-step\n      allow: [get]\n'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const copies: { person: string; credential: string; ask: LinkAsk }[] = [];
  const links: LinkRunner = {
    offers: () => online,
    run: async () => { throw new Error('a copied credential never runs on the laptop'); },
    copy: async (person, credential, ask = {}): Promise<LinkCopy> => {
      copies.push({ person, credential, ask });
      if (!online) throw new LinkError(409, `${person} has no dop link: ${credential} stays on their laptop`, 'offline');
      const kc = JSON.stringify({ users: [{ name: 'dop', user: { token: TOKEN } }] });
      return { kind: 'kube-exec', env: { KUBECONFIG: '~/.dop/kube/config' }, files: { 'kube/config': kc }, secrets: [TOKEN, kc], expiresAt: Date.now() + 14 * 60_000 };
    },
  };
  const script: Script = {
    structured: {
      triage: () => ({ summary: 'look', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'none' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: (req) => (req.prompt.includes('Plan step plan') ? { calls: [{ tool: 'run', input: { server: 'kube-step', command: 'kubectl get pods' } }, { tool: 'run', input: { server: 'kube-step', command: 'kubectl get pods' } }], text: 'looked' } : { calls: [], text: 'ok' }),
    costUsd: 0.01,
  };
  const model = new ScriptedModel(script);
  const docker = new FakeDocker();
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't', links, workers: new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' }) });
  return { store, op, docker, copies, model };
}

describe('dop link: a short-lived copy for one step', () => {
  it('minted once for the step by the requester\'s laptop, used in the worker, redacted, dropped at the end of the step', async () => {
    const { store, op, docker, copies, model } = setup(true);
    op.intake({ key: 'PLAT-90', title: 'look at staging', requester: 'dana' });
    await op.run('PLAT-90');
    expect(copies).toEqual([expect.objectContaining({ person: 'dana', credential: 'kubectl:staging', ask: expect.objectContaining({ task: 'PLAT-90', step: 'plan' }) })]);
    const cmds = docker.execs.filter((e) => e.argv.includes('kubectl'));
    expect(cmds).toHaveLength(2);
    for (const c of cmds) expect(c.env).toEqual(expect.arrayContaining(['KUBECONFIG=/work/.dop/kube/config']));
    expect(docker.execs.some((e) => e.stdin !== undefined && e.argv.at(-1) === '/work/.dop/kube/config')).toBe(true);
    // the step ended: the copy's file is removed from the worker, audited without a value
    expect(docker.execs.some((e) => e.argv[0] === 'rm' && e.argv.includes('/work/.dop/kube/config'))).toBe(true);
    expect(store.auditOf(['link.dropped'])).toEqual([expect.objectContaining({ task: 'PLAT-90', data: expect.objectContaining({ step: 'plan', person: 'dana', credential: 'kubectl:staging', kind: 'kube-exec' }) })]);
    const seen = JSON.stringify(model.log) + JSON.stringify(store.exportAudit());
    expect(seen).not.toContain(TOKEN);
  });

  it('offline: the step\'s commands are refused with what to do; nothing runs in the worker', async () => {
    const { store, op, docker, model } = setup(false);
    op.intake({ key: 'PLAT-91', title: 'look at staging', requester: 'dana' });
    await op.run('PLAT-91');
    expect(docker.execs.filter((e) => e.argv.includes('kubectl'))).toEqual([]);
    expect(store.auditOf(['cred.failed'], { task: 'PLAT-91' })[0]!.data).toMatchObject({ credential: 'kube-copy', link: 'kubectl:staging', step: 'plan', error: expect.stringMatching(/start dop link on their laptop and offer kubectl:staging/) });
    void model;
    expect(store.auditOf(['link.dropped'])).toEqual([]);
  });
});
