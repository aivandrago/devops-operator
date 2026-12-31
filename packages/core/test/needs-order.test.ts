/**
 * The order of Inbox → Needs you (owner 2026-12-29): Approve above Answer, then the rest, the knowledge questions last;
 * within a group production first, then urgency, then the oldest first; a stable sort.
 */
import { describe, expect, it } from 'vitest';
import { NEED_GROUPS, compareNeeds, isProdEnv, needGroup, needOrderView, needSortKey, sortNeeds } from '../src/index.js';

describe('the order of Needs you', () => {
  it('groups: approve, answer, other, knowledge', () => {
    expect(NEED_GROUPS).toEqual(['approve', 'answer', 'other', 'knowledge']);
    for (const s of ['approvals', 'config', 'ssh', 'sql', 'issues', 'profiles', 'clicreds', 'claude']) expect(needGroup(s), s).toBe('approve');
    for (const s of ['decisions', 'questions', 'clarify', 'playbook']) expect(needGroup(s), s).toBe('answer');
    for (const s of ['blocked', 'outbox', 'security', 'credsfile', 'workyou', 'something-new']) expect(needGroup(s), s).toBe('other');
    expect(needGroup('knowledge')).toBe('knowledge');
    // a failure by what it waits for: a fix to approve, a playbook to pick, one to investigate
    expect(needGroup('failures', 'fix-ready')).toBe('approve');
    expect(needGroup('failures', 'same-cause')).toBe('approve');
    expect(needGroup('failures', 'draft-fix')).toBe('approve');
    expect(needGroup('failures', 'needs-playbook')).toBe('answer');
    expect(needGroup('failures', 'investigate')).toBe('other');
    expect(needOrderView().groups).toEqual(NEED_GROUPS);
    expect(needOrderView().of.config).toBe('approve');
  });

  it('Approve above Answer above the rest above Knowledge, whatever the age or the urgency', () => {
    const rows = [
      { id: 'k', sec: 'knowledge', rank: 3, at: 1 },
      { id: 'q-old-critical', sec: 'questions', rank: 0, at: 1 },
      { id: 'blocked', sec: 'blocked', rank: 1, at: 2 },
      { id: 'appr-new', sec: 'approvals', rank: 1, at: 900 },
      { id: 'decision', sec: 'decisions', rank: 1, at: 5 },
      { id: 'config', sec: 'config', rank: 1, at: 800 },
      { id: 'fix', sec: 'failures', kind: 'fix-ready', rank: 1, at: 700 },
      { id: 'investigate', sec: 'failures', kind: 'investigate', rank: 2, at: 3 },
    ];
    expect(sortNeeds(rows).map((r) => r.id)).toEqual(['fix', 'config', 'appr-new', 'q-old-critical', 'decision', 'blocked', 'investigate', 'k']);
  });

  it('within a group: production first, then urgency, then the oldest first; unknown age last; stable', () => {
    const rows = [
      { id: 'staging-old', sec: 'approvals', rank: 1, at: 1 },
      { id: 'prod-new', sec: 'approvals', rank: 1, at: 500, prod: true },
      { id: 'prod-old', sec: 'approvals', rank: 1, at: 100, prod: true },
      { id: 'critical', sec: 'ssh', rank: 0, at: 900 },
      { id: 'no-age', sec: 'sql', rank: 1 },
      { id: 'no-age-2', sec: 'sql', rank: 1 },
    ];
    expect(sortNeeds(rows).map((r) => r.id)).toEqual(['prod-old', 'prod-new', 'critical', 'staging-old', 'no-age', 'no-age-2']);
    expect(needSortKey({ sec: 'approvals' })).toEqual([0, 1, 2, Number.MAX_SAFE_INTEGER]);
    expect(compareNeeds({ sec: 'questions', at: 1 }, { sec: 'approvals', at: 2 })).toBeGreaterThan(0);
    // a negative rank (the pinned row's) is treated as unknown: the pinned row is placed by the page, not by the order
    expect(needSortKey({ sec: 'approvals', rank: -1 })[2]).toBe(2);
  });

  it('production environments', () => {
    expect(isProdEnv('prod')).toBe(true);
    expect(isProdEnv('production')).toBe(true);
    expect(isProdEnv('Prod-EU')).toBe(true);
    expect(isProdEnv('staging')).toBe(false);
    expect(isProdEnv(undefined)).toBe(false);
  });
});
