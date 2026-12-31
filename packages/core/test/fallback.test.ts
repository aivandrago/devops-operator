/**
 * No task dies on "no playbook fits" (SPEC §7.3): the coordinator takes a built-in fallback (answer for a question, the
 * runbook of an ops alert, else investigate); with no agent at all the task waits in NeedsPlaybook for a person, who
 * investigates, picks a playbook or drafts one. The live cases of the failure analysis are the fixtures.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ShellDocker } from './shell-docker.js';
import { Operator, ScriptedModel, WorkerPool, classifyFailure, fixOf, isQuestion, pickFallback, runbookFor, type Script, type TriageAnswer } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

const none = (over: Partial<TriageAnswer> = {}): TriageAnswer => ({ summary: 'no idea', playbook: 'none', environment: 'unknown', inputs: [], questions: [], tags: [], ...over });
const planned = (req: { schema: object }) => ({ steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: id })), risks: [], rollback: 'nothing' });

function world(o: { cat?: Catalogue; triage?: (req: { schema: object; prompt: string }) => TriageAnswer; workers?: boolean } = {}) {
  const store = memState();
  const offered: string[][] = [];
  const prompts: string[] = [];
  const script: Script = {
    structured: {
      triage: (req) => { offered.push((req.schema as { properties: { playbook: { enum: string[] } } }).properties.playbook.enum); prompts.push(req.prompt); return (o.triage ?? (() => none()))(req); },
      plan: planned,
      report: () => ({ outcome: 'done', summary: 'found it', links: [] }),
    },
    agent: () => ({ calls: [], text: 'Findings: the checkout is shallow (depth 1). Outcome: done' }),
  };
  const op = new Operator({ store, catalogue: o.cat ?? loadCatalogue(EXAMPLES), model: new ScriptedModel(script), workspace: 'acme', owner: 't', runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }), ...(o.workers ? { workers: new WorkerPool({ docker: new ShellDocker(), workspace: 'acme', image: 'x' }) } : {}) });
  return { store, op, offered, prompts };
}

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
/** A task agent with ssh on one server: the ops runbooks can run. */
const SSH = `${M} Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }
---
${M} ToolServer
metadata: { name: hosts, workspace: acme }
spec:
  type: ssh
  credential: ssh-ops
  ssh:
    hosts:
      - { name: example, address: example.example.com, user: dop, hostKeys: ["${KEY}"] }
---
${M} Agent
metadata: { name: server-agent, workspace: acme }
spec: { role: task, model: sonnet-exec, instructions: "You look after servers.\\nRead first.", tools: [{ server: hosts, allow: [run] }] }
`;
function examples(o: { ssh?: boolean; noTaskAgents?: boolean } = {}): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fallback-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  if (o.ssh) writeFileSync(join(dir, 'zz-ssh.yaml'), SSH);
  // without any task agent (the coordinator and the chat agent stay): not even a fallback can run
  if (o.noTaskAgents) for (const a of ['ci-fixer', 'task-default', 'terraform-specialist']) {
    const p = join(dir, 'agents', `${a}.yaml`);
    writeFileSync(p, readFileSync(p, 'utf8').replace('role: task', 'role: chat'));
  }
  return loadCatalogue(dir);
}

describe('which fallback fits (rules, no model)', () => {
  it('the live cases: a read-only question, a full disk, a disk that will fill, a failed unit', () => {
    const all = ['answer', 'investigate', 'ops-disk-space', 'ops-unit-failed', 'ops-pod-crashloop'];
    expect(isQuestion('Read only: why does the checkout of acme/dop at master hold the project\'s first commit?')).toBe(true);
    expect(isQuestion('Do issue acme/dop#334: raise the edit limit')).toBe(false);
    expect(isQuestion('Is the backup fine?')).toBe(true);
    expect(pickFallback({ title: 'Read only: why does the checkout of acme/dop at master hold the project\'s first commit?' }, all)).toMatchObject({ playbook: 'answer' });
    expect(runbookFor('Ops: DiskSpaceHigh on example: example: disk 91% full')).toBe('ops-disk-space');
    expect(runbookFor('Ops: DiskWillFillIn24h on example: /var')).toBe('ops-disk-space');
    expect(runbookFor('Ops: UnitFailed on example: example: store.service failed')).toBe('ops-unit-failed');
    expect(runbookFor('KubePodCrashLooping: shop/api-7d9 restarts')).toBe('ops-pod-crashloop');
    expect(pickFallback({ title: 'Ops: UnitFailed on example: example: store.service failed' }, all, { ops: true })).toMatchObject({ playbook: 'ops-unit-failed' });
    // an ops alert is never a question; a runbook that cannot run here gives way to investigate
    expect(pickFallback({ title: 'Why is the disk full?' }, all, { ops: true })).toMatchObject({ playbook: 'ops-disk-space' });
    expect(pickFallback({ title: 'Ops: DiskSpaceHigh on web-1' }, ['investigate'], { ops: true })).toMatchObject({ playbook: 'investigate' });
    expect(pickFallback({ title: 'something is weird with the VPN' }, all)).toMatchObject({ playbook: 'investigate' });
    expect(pickFallback({ title: 'x' }, [])).toBeUndefined();
  });
});

describe('triage takes a built-in fallback instead of "no playbook fits"', () => {
  it('the fallbacks are offered after the profile\'s playbooks, and a model "none" becomes investigate', async () => {
    const w = world();
    w.op.intake({ key: 'OPS-1', title: 'something is weird with the VPN' });
    const out = await w.op.run('OPS-1');
    expect(out.state).not.toBe('Blocked');
    expect(w.offered[0]).toEqual(expect.arrayContaining(['p0-unknown', 'answer', 'investigate']));
    expect(w.offered[0]!.indexOf('investigate')).toBeGreaterThan(w.offered[0]!.indexOf('p6-terraform-change'));
    expect(w.prompts[0]).toMatch(/Built-in fallbacks, read first/);
    const t = w.store.getTask('OPS-1')!;
    expect(t.playbook).toBe('investigate');
    expect(w.store.auditOf(['triage.fallback'], { task: 'OPS-1' })[0]!.data).toMatchObject({ playbook: 'investigate', why: expect.stringContaining('read-only') });
    // read-only: every step of its plan is R
    expect(w.store.getPlan('OPS-1')!.steps.map((s) => s.tier)).toEqual(['R', 'R', 'R']);
    const moved = w.store.auditOf(['task.state'], { task: 'OPS-1' }).map((r) => (r.data as { reason: string }).reason);
    expect(moved[0]).toMatch(/^playbook investigate \(fallback: /);
  });

  it('investigate checks out the repository the task is about, read-only, through its agent\'s sign-in (no assumed branch)', async () => {
    // a ticket of a repository (owner/name#n) and a named repository: the first step gets the checkout at the default branch
    const w = world({ workers: true });
    w.op.intake({ key: 'acme/platform-api#7', title: 'the deploy job hangs after the cache step' });
    await w.op.run('acme/platform-api#7');
    expect(w.store.getTask('acme/platform-api#7')).toMatchObject({ playbook: 'investigate' });
    const [look, ...rest] = w.store.getPlan('acme/platform-api#7')!.steps;
    expect(look).toMatchObject({ id: 'look', checkout: { host: 'github', credential: 'gh-app', repo: 'acme/platform-api', dir: 'repo' } });
    expect(look!.checkout).not.toHaveProperty('ref');
    expect(look!.checkout).not.toHaveProperty('error');
    expect(rest.every((s) => !s.checkout)).toBe(true);
    const named = world({ workers: true, triage: () => none({ inputs: [{ name: 'repo', value: 'acme/infra-live' }] }) });
    named.op.intake({ key: 'OPS-9', title: 'something is weird with the plan output' });
    await named.op.run('OPS-9');
    expect(named.store.getPlan('OPS-9')!.steps[0]).toMatchObject({ checkout: { repo: 'acme/infra-live' } });
    // no repository named, a repository the sign-in may not read, or no workers: no checkout, the tools read
    for (const [key, ws, title] of [['OPS-10', true, 'the VPN is slow'], ['other/thing#3', true, 'a bug'], ['acme/platform-api#8', false, 'a bug']] as const) {
      const x = world({ workers: ws });
      x.op.intake({ key, title });
      await x.op.run(key);
      expect(x.store.getPlan(key)!.steps[0]!.checkout).toBeUndefined();
    }
  });

  it('MCP-4, a read-only question, gets answer', async () => {
    const w = world();
    w.op.intake({ key: 'MCP-4', title: 'Read only: why does the checkout of acme/dop at master hold the project\'s first commit?' });
    await w.op.run('MCP-4');
    expect(w.store.getTask('MCP-4')).toMatchObject({ playbook: 'answer' });
    expect(w.store.getPlan('MCP-4')!.steps.map((s) => `${s.id}:${s.tier}`)).toEqual(['research:R', 'answer:R']);
  });

  it('OPS-1: an ops alert\'s question does not hold its runbook (kept for the findings); a ticket\'s question still goes to its requester', async () => {
    const w = world({ cat: examples({ ssh: true }), triage: () => none({ questions: ['Which repository holds the infra-alerts rule for DiskSpaceHigh?'] }) });
    w.op.intake({ key: 'OPS-1', title: 'Ops: DiskSpaceHigh on example: example: disk 91% full' }, 'ops');
    await w.op.run('OPS-1');
    expect(w.store.getTask('OPS-1')).toMatchObject({ playbook: 'ops-disk-space' });
    expect(w.store.getTask('OPS-1')!.state).not.toBe('Clarifying');
    expect(w.store.auditOf(['triage.fallback'], { task: 'OPS-1' })[0]!.data).toMatchObject({ playbook: 'ops-disk-space', openQuestions: ['Which repository holds the infra-alerts rule for DiskSpaceHigh?'] });
    w.op.intake({ key: 'T-2', title: 'the VPN drops at night' });
    expect(await w.op.run('T-2')).toMatchObject({ state: 'Clarifying' });
    expect(w.store.getTask('T-2')).toMatchObject({ playbook: 'investigate' });
  });

  it('an ops alert gets its runbook: read first, the fix a W1 step a person approves', async () => {
    const w = world({ cat: examples({ ssh: true }) });
    w.op.intake({ key: 'OPS-4', title: 'Ops: DiskWillFillIn24h on example: /var' }, 'ops');
    const out = await w.op.run('OPS-4');
    expect(w.store.getTask('OPS-4')).toMatchObject({ playbook: 'ops-disk-space' });
    expect(w.offered[0]).not.toContain('answer');
    expect(w.store.getPlan('OPS-4')!.steps.map((s) => `${s.id}:${s.tier}`)).toEqual(['measure:R', 'cause:R', 'propose:R', 'cleanup:W1', 'verify:R']);
    // the W1 cleanup never runs without a person
    expect(out.state).toBe('AwaitingApproval');
  });

  it('with no agent at all the task needs a playbook (not Blocked, not Failed); a person picks or investigates', async () => {
    const w = world({ cat: examples({ noTaskAgents: true }) });
    w.op.intake({ key: 'OPS-9', title: 'something odd' });
    const out = await w.op.run('OPS-9');
    expect(out).toMatchObject({ state: 'NeedsPlaybook', reason: expect.stringContaining('no built-in fallback can run here') });
    expect(w.store.getTask('OPS-9')!.state).toBe('NeedsPlaybook');
    expect(w.store.auditOf(['task.needs-playbook'], { task: 'OPS-9' })[0]!.data).toMatchObject({ actions: ['investigate', 'pick', 'draft'] });
    expect(w.op.pickablePlaybooks().filter((p) => p.builtin)).toEqual([]);
    await expect(w.op.usePlaybook('OPS-9', 'anna')).rejects.toThrow(/no playbook can run/);
    expect(classifyFailure({ task: w.store.getTask('OPS-9')!, audit: w.store.auditOf(['task.state'], { task: 'OPS-9' }), steps: [] })).toBeUndefined();
  });

  it('an old task blocked on "no playbook fits" takes the fallback a person picks; one that ended gets a follow-up', async () => {
    const w = world({ cat: examples({ ssh: true }) });
    w.op.intake({ key: 'OPS-3', title: 'Ops: UnitFailed on example: example: store.service failed' }, 'ops');
    // as the live record: blocked by the old triage, before the fallbacks
    w.store.audit({ task: 'OPS-3', actor: 'coordinator', kind: 'task.state', data: { from: 'New', to: 'Blocked', reason: 'no playbook fits' } });
    w.store.setTaskState('OPS-3', 'Blocked');
    expect(w.op.pickablePlaybooks().map((p) => p.name)).toEqual(expect.arrayContaining(['p0-unknown', 'investigate', 'ops-unit-failed']));
    await w.op.usePlaybook('OPS-3', 'anna');
    expect(w.store.getTask('OPS-3')).toMatchObject({ playbook: 'ops-unit-failed' });
    expect(w.store.auditOf(['triage.picked'], { task: 'OPS-3' })[0]!.data).toMatchObject({ playbook: 'ops-unit-failed', from: 'Blocked', builtin: true });

    w.op.intake({ key: 'MCP-4', title: 'Read only: why does the checkout hold the first commit?' });
    await w.op.stop('MCP-4', 'owner', 'closed');
    const f = w.op.investigateAgain('MCP-4', 'anna');
    await f.started;
    expect(f).toMatchObject({ task: 'MCP-4-investigate', playbook: 'answer' });
    expect(w.store.getTask('MCP-4')!.state).toBe('Failed');               // the old task is not touched
    expect(w.store.getTask('MCP-4-investigate')).toMatchObject({ title: 'Investigate: Read only: why does the checkout hold the first commit?', playbook: 'answer' });
    expect(w.op.investigateAgain('MCP-4', 'anna').task).toBe('MCP-4-investigate-2');
  });

  it('an old failure of these kinds says Investigate, with the action that starts it', () => {
    expect(fixOf('context', 'no-playbook', { task: 'MCP-4', agent: null, playbook: null })).toMatchObject({ action: 'investigate', href: '#task/MCP-4', text: expect.stringContaining('built-in fallback') });
    expect(fixOf('human', 'question-unanswered', { task: 'OPS-1', agent: null, playbook: null })).toMatchObject({ action: 'investigate', text: expect.stringContaining('Waiting') });
  });
});
