/**
 * The built-in fallback playbooks (SPEC §7.3): they ship valid, read first, take an agent of the workspace that can run
 * them, are found by name but never listed, and a profile playbook of the same name replaces them.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_FILE, BUILTIN_PLAYBOOKS, builtinAgent, builtinPlaybookEntries, builtinPlaybooksOf, loadCatalogue, type Playbook } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const header = 'apiVersion: dop.hypersurgery.dev/v1alpha1';

function withFiles(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dop-builtin-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  for (const [p, t] of Object.entries(files)) writeFileSync(join(dir, p), t);
  return dir;
}

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const SSH = `${header}
kind: Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }
---
${header}
kind: ToolServer
metadata: { name: hosts, workspace: acme }
spec:
  type: ssh
  credential: ssh-ops
  ssh:
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, hostKeys: ["${KEY}"] }
---
${header}
kind: Agent
metadata: { name: server-agent, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: "You look after servers.\\nRead first."
  tools:
    - { server: hosts, allow: [run] }
`;

describe('the built-in fallback playbooks', () => {
  it('ship valid, with their tiers: investigate and answer only read, the runbooks read first and fix at W1', () => {
    const all = builtinPlaybookEntries();
    expect([...all.keys()].sort()).toEqual([...BUILTIN_PLAYBOOKS].sort());
    const tiers = (n: string) => (all.get(n)!.resource as Playbook).spec.steps.map((s) => `${s.id}:${s.tier}`);
    expect(tiers('investigate')).toEqual(['look:R', 'findings:R', 'propose:R']);
    expect(tiers('answer')).toEqual(['research:R', 'answer:R']);
    expect(tiers('ops-disk-space')).toEqual(['measure:R', 'cause:R', 'propose:R', 'cleanup:W1', 'verify:R']);
    expect(tiers('ops-unit-failed')).toEqual(['status:R', 'cause:R', 'propose:R', 'fix:W1', 'verify:R']);
    expect(tiers('ops-pod-crashloop')).toEqual(['describe:R', 'cause:R', 'propose:R', 'fix:W1', 'verify:R']);
    // nothing of them writes by itself: no outputs, no checkouts, no core-run changes
    for (const e of all.values()) for (const s of (e.resource as Playbook).spec.steps) expect([s.output, s.checkout, s.change, s.runBy]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('are found by name with an agent of the workspace, but never listed among the profile\'s resources', () => {
    const cat = loadCatalogue(EXAMPLES);
    const e = cat.find('Playbook', 'investigate', 'acme')!;
    expect(e).toMatchObject({ builtin: true, file: BUILTIN_FILE, status: 'Ready' });
    // the agent with the widest read tools (terraform-specialist: 3 servers; task-default has 2 since the kagent example left)
    expect((e.resource as Playbook).spec.agent).toBe('terraform-specialist');
    expect(cat.ofKind('Playbook').some((x) => x.name === 'investigate')).toBe(false);
    expect(cat.entries.some((x) => x.builtin)).toBe(false);
    expect(Object.keys(cat.pins()).some((k) => k.includes('investigate'))).toBe(false);
  });

  it('an ops runbook needs a task agent with ssh or Kubernetes tools; a server runbook prefers ssh', () => {
    // the examples' only cluster agent is a chat agent: no runbook, investigate and answer still are offered
    const plain = loadCatalogue(EXAMPLES);
    expect(builtinAgent(plain, 'acme', 'ops-pod-crashloop')).toBeUndefined();
    expect(builtinPlaybooksOf(plain, 'acme')).toEqual(['answer', 'investigate']);
    const cat = loadCatalogue(withFiles({ 'zz-ssh.yaml': SSH }));
    expect(cat.invalid.flatMap((x) => x.errors)).toEqual([]);
    expect(builtinAgent(cat, 'acme', 'ops-disk-space')).toBe('server-agent');
    expect(builtinAgent(cat, 'acme', 'ops-unit-failed')).toBe('server-agent');
    expect(builtinAgent(cat, 'acme', 'ops-pod-crashloop')).toBeUndefined();
    expect(builtinPlaybooksOf(cat, 'acme')).toEqual(['answer', 'investigate', 'ops-disk-space', 'ops-unit-failed']);
    // the coordinator and chat agents never run one
    expect(builtinAgent(cat, 'acme', 'investigate')).not.toMatch(/coordinator|cluster-chat/);
  });

  it('a profile playbook of the same name replaces the built-in one', () => {
    const own = `${header}
kind: Playbook
metadata: { name: investigate, workspace: acme }
spec:
  title: Our own investigation
  agent: ci-fixer
  steps:
    - { id: look, do: "look", tier: R }
`;
    const cat = loadCatalogue(withFiles({ 'zz-own.yaml': own }));
    const e = cat.find('Playbook', 'investigate', 'acme')!;
    expect(e.builtin).toBeUndefined();
    expect((e.resource as Playbook).spec.title).toBe('Our own investigation');
    expect(builtinPlaybooksOf(cat, 'acme')).not.toContain('investigate');
  });
});
