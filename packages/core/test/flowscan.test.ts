import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { findingTicketDraft, flowScan } from '../src/index.js';

const H = 3_600_000;
const DAY = 24 * H;

function world() {
  let now = Date.UTC(2026, 11, 1, 8, 0);
  const store = new SqliteStateStore(':memory:', { now: () => now });
  return { store, at: (t: number) => { now = t; }, get now() { return now; } };
}

describe('flow scan', () => {
  it('turns figures over thresholds into findings, one per key, and keeps a dismissed one quiet', () => {
    const w = world();
    const t0 = w.now;
    // 4 approvals that wait 3 h, 3 of them on anna; one blocker 3 times; 3 reopened; a rising theme
    for (let i = 1; i <= 4; i++) {
      const key = `PLAT-${i}`;
      w.at(t0 + i * DAY);
      w.store.upsertTask({ key, workspace: 'acme', title: `t${i}`, state: 'New' });
      w.store.tagTask(key, 'vpn issues', 'triage');
      w.store.audit({ task: key, actor: 'core', kind: 'approval.requested', data: { step: 'apply' } });
      w.at(t0 + i * DAY + 3 * H);
      w.store.audit({ task: key, actor: i === 4 ? 'ben' : 'anna', kind: 'approval.approved', data: { step: 'apply' } });
      if (i <= 3) {
        w.store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from: 'Executing', to: 'Blocked', reason: `quota ${i}/4 exceeded on project proj-a${i}` } });
        w.store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from: 'Done', to: 'Triaged', reason: 'reopened' } });
      }
    }
    // a task of another workspace does not count
    w.store.upsertTask({ key: 'OTHER-1', workspace: 'globex', title: 'x', state: 'New' });
    w.store.audit({ task: 'OTHER-1', actor: 'core', kind: 'approval.requested', data: { step: 'apply' } });
    w.at(t0 + 5 * DAY);
    w.store.audit({ task: 'OTHER-1', actor: 'zed', kind: 'approval.approved', data: { step: 'apply' } });

    let r = flowScan(w.store, { workspace: 'acme', now: w.now });
    expect(r.figures).toMatchObject({ approvals: 4, medianWaitHours: 3, topApprover: { name: 'anna', share: 0.75 }, blocked: 3, reopened: 3 });
    const keys = r.findings.map((x) => x.finding.key);
    expect(keys).toContain('approval-wait');
    expect(keys).toContain('approver-share');
    expect(keys.filter((k) => k.startsWith('blocker:'))).toHaveLength(1);
    expect(keys).toContain('rework');
    expect(keys).toContain('theme:vpn issues');
    expect(r.findings.every((x) => x.change === 'new')).toBe(true);
    const wait = r.findings.find((x) => x.finding.key === 'approval-wait')!.finding;
    expect(wait.hours).toBe(12);    // 4 × 3 h in 30 days
    expect(w.store.listFindings({ workspace: 'acme' })[0]!.key).toBe('approval-wait');   // most hours first

    // the same finding again: updated, seen twice, not a second row
    w.at(w.now + H);
    r = flowScan(w.store, { workspace: 'acme', now: w.now });
    expect(r.findings.find((x) => x.finding.key === 'approval-wait')).toMatchObject({ change: 'updated', finding: { seen: 2 } });
    expect(w.store.listFindings({ workspace: 'acme' })).toHaveLength(5);

    // dismissed: quiet while it is not twice as bad
    w.store.dismissFinding(wait.id, 'anna');
    w.at(w.now + H);
    r = flowScan(w.store, { workspace: 'acme', now: w.now });
    expect(r.findings.find((x) => x.finding.key === 'approval-wait')!.change).toBe('quiet');
    expect(w.store.listFindings({ workspace: 'acme', status: 'open' }).map((f) => f.key)).not.toContain('approval-wait');
    // twice as bad: it opens again
    for (let i = 5; i <= 8; i++) {
      w.store.upsertTask({ key: `PLAT-${i}`, workspace: 'acme', title: `t${i}`, state: 'New' });
      w.store.audit({ task: `PLAT-${i}`, actor: 'core', kind: 'approval.requested', data: { step: 'apply' } });
    }
    w.at(w.now + 9 * H);
    for (let i = 5; i <= 8; i++) w.store.audit({ task: `PLAT-${i}`, actor: 'ben', kind: 'approval.approved', data: { step: 'apply' } });
    r = flowScan(w.store, { workspace: 'acme', now: w.now });
    expect(r.findings.find((x) => x.finding.key === 'approval-wait')).toMatchObject({ change: 'reopened', finding: { status: 'open', figure: 6 } });

    // the draft a "Create ticket" files
    const d = findingTicketDraft(w.store.getFinding(wait.id)!);
    expect(d.summary).toMatch(/^\[devops-operator\] Approvals wait 6 h/);
    expect(d.description).toContain('Tickets: PLAT-1, PLAT-2');
    expect(d.description).toContain('Proposal: Add a second approver');
    expect(w.store.ticketFinding(wait.id, 'PLAT-99')).toMatchObject({ status: 'ticketed', ticket: 'PLAT-99' });
    expect(w.store.dismissFinding(wait.id, 'anna')).toBeUndefined();   // only an open one
  });

  it('nothing over a threshold: no findings, no model', () => {
    const w = world();
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'New' });
    w.store.audit({ task: 'PLAT-1', actor: 'core', kind: 'approval.requested', data: { step: 'apply' } });
    w.at(w.now + 10 * 60_000);
    w.store.audit({ task: 'PLAT-1', actor: 'anna', kind: 'approval.approved', data: { step: 'apply' } });
    const r = flowScan(w.store, { workspace: 'acme', now: w.now });
    expect(r.findings).toEqual([]);
    expect(r.figures.medianWaitHours).toBe(0.2);
  });
});
