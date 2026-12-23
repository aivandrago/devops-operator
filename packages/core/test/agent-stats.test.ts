import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { entryKey, loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { agentStats, toolMatches } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const DAY = 86_400_000;
const PIN = entryKey('Agent', 'ci-fixer');

/** Eight runs of the CI recipe: four on the first version of the agent (all done), four on the next (mostly failed). */
function world() {
  let now = 1_000 * DAY;
  const store = new SqliteStateStore(':memory:', { now: () => now });
  const cat = loadCatalogue(EXAMPLES);
  for (let i = 0; i < 8; i++) {
    now += 60_000;
    const key = `PLAT-${i}`;
    const v2 = i >= 4;
    store.upsertTask({ key, workspace: 'acme', title: `red CI ${i}`, state: 'New', playbook: 'p5-red-ci', pins: { [PIN]: v2 ? 'bbbbbbbbbbbbbbbb' : 'aaaaaaaaaaaaaaaa' } });
    store.addSpend(key, v2 ? 0.9 : 0.2);
    store.appendSession({ task: key, workspace: 'acme', kind: 'tool', text: 'mcp__github-mcp__get_issue', step: 'logs' });
    store.appendSession({ task: key, workspace: 'acme', kind: 'tool', text: 'github-cli.read', step: 'logs' });
    if (v2 && i < 7) {
      store.audit({ task: key, actor: 'core', kind: 'step.blocked', data: { step: 'fix', outcome: 'blocked', reason: 'tests fail' } });
      store.appendSession({ task: key, workspace: 'acme', kind: 'denied', text: 'mcp__github-mcp__merge_pull_request: not allowed', data: { tool: 'mcp__github-mcp__merge_pull_request' } });
    }
    if (i === 1) store.audit({ task: key, actor: 'anna', kind: 'step.retry', data: { step: 'cause', planVersion: 1 } });
    if (i === 2) store.audit({ task: key, actor: 'anna', kind: 'task.state', data: { from: 'Triaged', to: 'Clarifying', reason: 'asked' } });
    store.audit({ task: key, actor: 'task-agent', kind: 'verify', data: { pass: !v2 || i === 7 } });
    now += 10 * 60_000;
    if (i === 3) { store.audit({ task: key, actor: 'anna', kind: 'task.stopped', data: { from: 'Executing', reason: 'stopped by anna' } }); store.setTaskState(key, 'Failed'); }
    else store.setTaskState(key, v2 && i < 7 ? 'Failed' : 'Done');
  }
  return { store, cat, now: () => now };
}

describe('agent stats', () => {
  it('runs, outcomes, verify, rework, asks and spend per recipe and per version', () => {
    const w = world();
    const s = agentStats({ store: w.store, catalogue: w.cat, workspace: 'acme', agent: 'ci-fixer', now: w.now() });
    expect(s).toMatchObject({ agent: 'ci-fixer', days: 30, runs: 8, done: 4, failed: 3, cancelled: 1, open: 0, success: 57, rework: 1, asks: 1 });
    expect(s.verify).toEqual({ runs: 8, pass: 5 });
    expect(s.usd).toBeCloseTo(4.4);
    expect(s.perRun).toBeCloseTo(0.55);
    expect(s.medianMs).toBe(10 * 60_000);
    expect(s.recipes).toHaveLength(1);
    expect(s.recipes[0]).toMatchObject({ recipe: 'p5-red-ci', runs: 8 });
    expect(s.recipes[0]!.steps.find((x) => x.step === 'fix')).toEqual({ step: 'fix', failed: 3, rejected: 0, retried: 0 });
    expect(s.versions.map((v) => [v.version, v.runs, v.success])).toEqual([['aaaaaaaaaaaa', 4, 100], ['bbbbbbbbbbbb', 4, 25]]);
    expect(s.tools.denied).toEqual({ 'mcp__github-mcp__merge_pull_request': 3 });
  });

  it('flags weak spots by rules, each with a change for a person to open', () => {
    const w = world();
    const s = agentStats({ store: w.store, catalogue: w.cat, workspace: 'acme', agent: 'ci-fixer', now: w.now() });
    const ids = s.findings.map((f) => f.id);
    expect(ids).toContain('step-fails:p5-red-ci:fix');
    expect(ids).toContain('version-worse');
    expect(ids).toContain('spend-rising');
    expect(ids).toContain('denied:mcp__github-mcp__merge_pull_request');
    // allowed and used: not flagged; allowed and never called: suggested for trimming
    expect(ids).not.toContain('unused:github-mcp:get_*');
    expect(ids).not.toContain('unused:github-cli:read');
    expect(ids).toContain('unused:github-cli:push');
    for (const f of s.findings) expect(f.action.href).toMatch(/^#config\/(Agent|Playbook)\/[a-z0-9-]+\/shared\/edit$/);
    expect(s.findings.find((f) => f.id === 'version-worse')!.text).toContain('from 100% to 25%');
  });

  it('counts only the window; an unknown agent is an error', () => {
    const w = world();
    expect(agentStats({ store: w.store, catalogue: w.cat, workspace: 'acme', agent: 'ci-fixer', now: w.now() + 40 * DAY }).runs).toBe(0);
    expect(agentStats({ store: w.store, catalogue: w.cat, workspace: 'acme', agent: 'terraform-specialist', now: w.now() })).toMatchObject({ runs: 0, success: null, perRun: null, findings: [] });
    expect(() => agentStats({ store: w.store, catalogue: w.cat, workspace: 'acme', agent: 'nobody', now: w.now() })).toThrow('no agent "nobody"');
  });

  it('matches a called tool to an allow entry', () => {
    expect(toolMatches('mcp__github-mcp__get_issue', 'github-mcp', 'get_*')).toBe(true);
    expect(toolMatches('mcp__github-mcp__get_issue', 'github-cli', 'get_*')).toBe(false);
    expect(toolMatches('github-cli.read', 'github-cli', 'read')).toBe(true);
    expect(toolMatches('read', 'github-cli', 'read')).toBe(true);
    expect(toolMatches('github-cli.push', 'github-cli', 'read')).toBe(false);
  });
});
