/**
 * Why this playbook (owner 2026-12-29): the triage answer's one sentence `why`, redacted and cut, in its audit row; the
 * task view's `triage` (the playbook, its agent, why, the others offered and left out, the fallback, Change playbook);
 * MCP get_task's `chose` line and task_status's "dop chose … because …"; changing the playbook while no change step ran.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, triageSchema, type McpActor, type Script, type TriageAnswer } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

const GITEA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea-token
  source: { store: gitea-sandbox }
  repositories: ["owner/*"]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea
  credential: gitea-sandbox
  tools:
    - { name: ci, tier: R }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: ci-fixer-gitea, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: agents/prompts/ci-fixer.md
  tools:
    - { server: gitea-sandbox, allow: [ci] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: p5-red-ci-gitea, workspace: acme }
spec:
  title: Red CI on Gitea
  agent: ci-fixer-gitea
  inputs: [{ name: repo, required: true }]
  steps:
    - { id: logs, do: "read the failing job's log and find the first real error", tier: R }
    - { id: cause, do: "write the root cause in the ticket", tier: W0, output: { kind: comment } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: gitea-sandbox, workspace: acme }
spec:
  type: gitea
  credential: gitea-sandbox
  repository: owner/repo
  labels: [devops]
  coordinator: coordinator
`;

function catalogue(): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-why-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'zz-gitea.yaml'), GITEA);
  // prod: every W0 waits for approval, so a plan stops before its first change
  const p = join(dir, 'policy.yaml');
  expect(readFileSync(p, 'utf8')).toContain('prod:');
  return loadCatalogue(dir);
}

const SECRET = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789';
function world(answer: Partial<TriageAnswer> & { playbook: string }) {
  const store = new SqliteStateStore(':memory:');
  const cat = catalogue();
  const script: Script = {
    structured: {
      triage: () => ({ summary: 'CI is red', environment: 'prod', inputs: [{ name: 'repo', value: 'owner/repo' }], questions: [], tags: [], ...answer }),
      plan: (req) => ({ steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: id })), risks: [], rollback: 'nothing' }),
      report: () => ({ outcome: 'done', summary: 'done', links: [] }),
    },
  };
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', owner: 't', runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens: new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-why-t-')), 't.json')) });
  return { store, op, api, cat };
}
const actor = { name: 'ann', scopes: ['tasks:read'] } as unknown as McpActor;

describe('why this playbook', () => {
  it('the triage schema asks for why, next to the playbook', () => {
    const s = triageSchema(['p1'], ['dev']) as { required: string[]; properties: { why: { type: string; description: string } } };
    expect(s.required).toContain('why');
    expect(s.properties.why.type).toBe('string');
    expect(s.properties.why.description).toMatch(/at most 200 characters/);
  });

  it('the why is redacted, kept to one line of 200 characters, and audited with the triage', async () => {
    const long = `The red job is on Gitea, so the Gitea CI playbook fits; token ${SECRET} was in the log.\n\n${'x'.repeat(300)}`;
    const w = world({ playbook: 'p5-red-ci-gitea', why: long });
    w.op.intake({ key: 'owner/repo#3', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    await w.op.run('owner/repo#3');
    const row = w.store.auditOf(['triage'], { task: 'owner/repo#3' }).at(-1)!.data as TriageAnswer;
    expect(row.why!.length).toBeLessThanOrEqual(200);
    expect(row.why).not.toContain(SECRET);
    expect(row.why).not.toContain('\n');
    expect(row.why).toMatch(/^The red job is on Gitea, so the Gitea CI playbook fits; token /);
  });

  it('the task view: playbook, agent, why, the others offered with their agents, the ones left out by the intake', async () => {
    const w = world({ playbook: 'p5-red-ci-gitea', why: 'The ticket comes from Gitea and names a red CI job.' });
    w.op.intake({ key: 'owner/repo#4', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    await w.op.run('owner/repo#4');
    const v = w.api.taskView('owner/repo#4');
    expect(v.task.state).toBe('AwaitingApproval');
    const tr = v.triage!;
    expect(tr).toMatchObject({ playbook: 'p5-red-ci-gitea', agent: 'ci-fixer-gitea', title: 'Red CI on Gitea', why: 'The ticket comes from Gitea and names a red CI job.', by: 'coordinator' });
    expect(tr.offered).toContainEqual({ name: 'p0-unknown', agent: 'task-default', title: 'A ticket no playbook fits' });
    expect(tr.offered.find((o) => o.name === 'investigate')).toMatchObject({ builtin: true });
    expect(tr.leftOut).toContainEqual({ name: 'p5-red-ci', why: 'GitHub tools, ticket from Gitea' });
    expect(tr.fallback).toBeUndefined();
    // only R ran (the W0 comment waits in prod): the playbook may still be changed
    expect(tr.change!.playbooks.map((p) => p.name)).toContain('p0-unknown');
    expect(tr.change!.playbooks.map((p) => p.name)).not.toContain('p5-red-ci-gitea');
    // the old free-text line stays for older pages
    expect(v.offered).toMatch(/^Offered: /);
  });

  it('MCP: get_task says "chose X (agent Y) because …"; task_status adds it to what it says', async () => {
    const w = world({ playbook: 'p5-red-ci-gitea', why: 'The ticket comes from Gitea and names a red CI job.' });
    w.op.intake({ key: 'owner/repo#5', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    await w.op.run('owner/repo#5');
    const b = w.api.mcpBackend();
    const t = b.task('owner/repo#5') as { chose: string; triage: { playbook: string; agent: string; offered: string[]; leftOut: { name: string }[] } };
    expect(t.chose).toBe('chose p5-red-ci-gitea (agent ci-fixer-gitea) because the ticket comes from Gitea and names a red CI job');
    expect(t.triage).toMatchObject({ playbook: 'p5-red-ci-gitea', agent: 'ci-fixer-gitea' });
    expect(t.triage.leftOut.map((x) => x.name)).toContain('p5-red-ci');
    const s = b.voice!.status(actor, 'owner/repo#5') as { say: string; chose?: string };
    expect(s.say).toMatch(/ dop chose p5-red-ci-gitea \(agent ci-fixer-gitea\) because the ticket comes from Gitea and names a red CI job\.$/);
    expect(s.chose).toBe(t.chose);
  });

  it('an older triage without why: the view says so, task_status says nothing more', async () => {
    const w = world({ playbook: 'p5-red-ci-gitea' });
    w.op.intake({ key: 'owner/repo#6', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    await w.op.run('owner/repo#6');
    expect(w.api.taskView('owner/repo#6').triage!.why).toBeNull();
    expect((w.api.mcpBackend().task('owner/repo#6') as { chose: string }).chose).toBe('chose p5-red-ci-gitea (agent ci-fixer-gitea); no reason was recorded');
    expect((w.api.mcpBackend().voice!.status(actor, 'owner/repo#6') as { chose?: string }).chose).toBeUndefined();
  });

  it('"none" fits: core takes the fallback; the view keeps the coordinator\'s why and names the fallback', async () => {
    const w = world({ playbook: 'none', why: 'No playbook here reads a question about a commit.' });
    w.op.intake({ key: 'owner/repo#7', title: 'Why does the checkout hold the first commit?' }, 'gitea:gitea-sandbox');
    await w.op.triage('owner/repo#7');
    const tr = w.api.taskView('owner/repo#7').triage!;
    expect(tr.playbook).toBe(tr.fallback!.playbook);
    expect(['answer', 'investigate']).toContain(tr.playbook);
    expect(tr.why).toBe('No playbook here reads a question about a commit.');
  });

  it('Change playbook: allowed while only reads ran, refused once a change step started; audited with the old one', async () => {
    const w = world({ playbook: 'p5-red-ci-gitea', why: 'Gitea CI.' });
    w.op.intake({ key: 'owner/repo#8', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    await w.op.run('owner/repo#8');
    expect(w.op.playbookChange('owner/repo#8')).toEqual({ can: true });
    const v1 = w.store.getPlan('owner/repo#8')!.version;
    await w.op.usePlaybook('owner/repo#8', 'ann', 'p0-unknown');
    expect(w.store.getTask('owner/repo#8')!.playbook).toBe('p0-unknown');
    expect(w.store.getPlan('owner/repo#8')!.version).toBeGreaterThan(v1);
    expect(w.store.auditOf(['triage.picked'], { task: 'owner/repo#8' }).at(-1)!.data).toMatchObject({ playbook: 'p0-unknown', was: 'p5-red-ci-gitea', from: 'AwaitingApproval' });
    const tr = w.api.taskView('owner/repo#8').triage!;
    expect(tr).toMatchObject({ playbook: 'p0-unknown', agent: 'task-default', by: 'person', why: 'picked by ann' });
    expect((w.api.mcpBackend().task('owner/repo#8') as { chose: string }).chose).toBe('chose p0-unknown (agent task-default): picked by ann');
    // the same one again is refused
    await expect(w.op.usePlaybook('owner/repo#8', 'ann', 'p0-unknown')).rejects.toThrow(/has playbook p0-unknown already/);
    // a change step that ran: no more changing
    const plan = w.store.getPlan('owner/repo#8')!;
    const change = plan.steps.find((s) => s.tier !== 'R')!;
    w.store.setStep({ task: 'owner/repo#8', step: change.id, planVersion: plan.version, tier: change.tier, state: 'done' });
    expect(w.op.playbookChange('owner/repo#8')).toMatchObject({ can: false, why: expect.stringContaining(`step ${change.id}`) });
    expect(w.api.taskView('owner/repo#8').triage!.change).toBeNull();
    await expect(w.op.usePlaybook('owner/repo#8', 'ann', 'p5-red-ci-gitea')).rejects.toThrow(/started a change/);
  });

  it('a running task cannot change its playbook', async () => {
    const w = world({ playbook: 'p5-red-ci-gitea', why: 'Gitea CI.' });
    w.op.intake({ key: 'owner/repo#9', title: 'CI is red on main' }, 'gitea:gitea-sandbox');
    await w.op.triage('owner/repo#9');
    expect(w.store.getTask('owner/repo#9')!.state).toBe('Triaged');
    expect(w.op.playbookChange('owner/repo#9')).toMatchObject({ can: false });
    expect(w.api.taskView('owner/repo#9').triage!.change).toBeNull();
  });
});
