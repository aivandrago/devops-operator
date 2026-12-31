import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type TaskState } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { dayView, fleetView, improveView } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const M = 60_000;

function world() {
  let now = Date.UTC(2026, 11, 5, 8, 0);
  const store = memState({ now: () => now });
  const cat = loadCatalogue(EXAMPLES);
  const at = (t: number) => { now = t; };
  const move = (key: string, from: TaskState | undefined, to: TaskState, reason?: string) =>
    store.audit({ task: key, actor: 'core', kind: 'task.state', data: { from, to, ...(reason ? { reason } : {}) } });
  return { store, cat, at, move, get now() { return now; } };
}

describe('overview pages', () => {
  it('Day: lanes per task from the audit, a watch cut out of working time, your decisions', () => {
    const w = world();
    const t0 = w.now;
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'Resize', state: 'New', playbook: 'p6-terraform-change' });
    w.move('PLAT-1', undefined, 'New');
    w.at(t0 + 5 * M); w.move('PLAT-1', 'New', 'Executing');
    w.at(t0 + 10 * M); w.store.addWatch({ task: 'PLAT-1', kind: 'github-checks', spec: {}, deadline: t0 + 60 * M });
    w.at(t0 + 20 * M); w.store.updateWatch(1, { status: 'done' });
    w.at(t0 + 25 * M); w.move('PLAT-1', 'Executing', 'AwaitingApproval');
    w.at(t0 + 30 * M);
    w.store.audit({ task: 'PLAT-1', actor: 'anna', kind: 'approval.approved', data: { step: 'apply' } });
    w.move('PLAT-1', 'AwaitingApproval', 'Executing');
    w.at(t0 + 40 * M); w.move('PLAT-1', 'Executing', 'Done');
    w.store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'Old', state: 'Done' });
    w.at(t0 + 45 * M);

    const d = dayView(w.store, { workspace: 'acme', cat: w.cat, rangeMs: 8 * 60 * M, me: 'anna', now: w.now });
    const lane = d.groups[0]!.lanes;
    expect(lane.map((l) => l.key)).toEqual(['PLAT-1']);
    expect(lane[0]!.agent).toBe('terraform-specialist');
    expect(lane[0]!.done).toBe(t0 + 40 * M);
    const watch = w.store.getWatch(1)!;
    expect(lane[0]!.segments.map((s) => [s.kind, (s.from - t0) / M, s.to === null ? null : (s.to - t0) / M])).toEqual([
      ['queued', 0, 5], ['work', 5, (watch.created - t0) / M], ['watch', (watch.created - t0) / M, (watch.ended! - t0) / M],
      ['work', (watch.ended! - t0) / M, 25], ['you', 25, 30], ['work', 30, 40],
    ]);
    expect(lane[0]!.segments.find((s) => s.kind === 'watch')!.note).toBe('github-checks · 0 tokens');
    expect(d.yours).toEqual([{ at: t0 + 30 * M, task: 'PLAT-1', text: 'approved apply' }]);
    expect(d.log[0]!.text).toBe('Executing → Done');

    // 15 minutes: only the end of the task, clipped to the window
    const q = dayView(w.store, { workspace: 'acme', cat: w.cat, rangeMs: 15 * M, me: 'anna', now: w.now });
    expect(q.groups[0]!.lanes[0]!.segments.map((s) => [s.kind, (s.from - t0) / M])).toEqual([['work', 30]]);
  });

  it('Fleet: operators, waiting watches, who works on what', () => {
    const w = world();
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'Resize', state: 'Executing', playbook: 'p6-terraform-change' });
    w.store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'Ask', state: 'AwaitingApproval' });
    w.store.addWatch({ task: 'PLAT-1', kind: 'github-checks', spec: {}, deadline: w.now + 60 * M });
    const f = fleetView(w.store, { workspace: 'acme', cat: w.cat, operators: [{ kind: 'Source', name: 'skt-staging', type: 'skt', enabled: true, shared: false, waiting: [] }] });
    expect(f.operators[0]!.name).toBe('skt-staging');
    expect(f.watches.map((x) => [x.task, x.kind])).toEqual([['PLAT-1', 'github-checks']]);
    expect(f.workers).toEqual([{ task: 'PLAT-1', title: 'Resize', state: 'Executing', agent: 'terraform-specialist', since: w.now }]);
    expect(f.counts).toEqual({ Executing: 1, AwaitingApproval: 1 });
    expect(f.agents.find((a) => a.name === 'terraform-specialist')!.working).toBe(1);
  });

  it('Improve: what keeps coming back, biggest people\'s hours first', () => {
    const w = world();
    for (let i = 0; i < 6; i++) {
      w.store.upsertTask({ key: `PLAT-${i}`, workspace: 'acme', title: 'Resize', state: i === 5 ? 'Failed' : 'Done', playbook: 'p6-terraform-change' });
      w.store.tagTask(`PLAT-${i}`, 'node-pool');
    }
    w.store.upsertTask({ key: 'PLAT-9', workspace: 'acme', title: 'Once', state: 'Done' });
    w.store.tagTask('PLAT-9', 'one-off');
    const r = improveView(w.store, { workspace: 'acme', cat: w.cat, days: 30, now: w.now });
    expect(r.rows).toEqual([
      { what: 'p6-terraform-change', kind: 'playbook', tasks: 6, perMonth: 6, hoursPerMonth: 9, done: 5, failed: 1 },
      { what: 'node-pool', kind: 'tag', tasks: 6, perMonth: 6, hoursPerMonth: null, done: 0, failed: 0 },
    ]);
    expect(improveView(w.store, { workspace: 'acme', cat: w.cat, days: 90, now: w.now }).rows[0]!.perMonth).toBe(2);
  });

  it('Improve: the tag cloud has the themes of the window and the findings, with their group and state', () => {
    const w = world();
    for (let i = 0; i < 4; i++) { w.store.upsertTask({ key: `V-${i}`, workspace: 'acme', title: 'v', state: 'Done' }); w.store.tagTask(`V-${i}`, 'vpn issues'); }
    w.store.upsertTask({ key: 'O-1', workspace: 'acme', title: 'o', state: 'Done' });
    w.store.tagTask('O-1', 'other');
    // a free tag of the workspace that fits no topic: shown, under other
    w.store.upsertTask({ key: 'F-1', workspace: 'acme', title: 'f', state: 'Done' });
    w.store.tagTask('F-1', 'frobnicate widgets');
    const theme = w.store.upsertFinding({ workspace: 'acme', kind: 'theme', key: 'theme:vpn issues', title: 't', figure: 4, data: { tag: 'vpn issues' }, proposal: 'p', hours: null }).finding;
    w.store.ticketFinding(theme.id, 'PLAT-3');
    const gap = w.store.upsertFinding({ workspace: 'acme', kind: 'source', key: 'source:alert-prom-staging:gap', title: '3 alert rules may never warn anybody', figure: 3, data: { source: 'alert-prom-staging' }, proposal: 'p', hours: null }).finding;
    w.store.dismissFinding(gap.id, 'anna');
    w.store.upsertFinding({ workspace: 'acme', kind: 'bottleneck', key: 'approval-wait', title: 'Approvals wait 3 h', figure: 3, data: { tasks: ['V-1', 'V-2'] }, proposal: 'p', hours: 2 });
    const c = improveView(w.store, { workspace: 'acme', cat: w.cat, days: 30, now: w.now }).cloud;
    expect(c).toEqual(expect.arrayContaining([
      { key: 'theme:vpn issues', label: 'vpn issues', group: 'theme', count: 4, finding: { id: theme.id, status: 'ticketed', ticket: 'PLAT-3' }, topic: 'network' },
      { key: 'theme:frobnicate widgets', label: 'frobnicate widgets', group: 'theme', count: 1, topic: 'other', free: true },
      { key: 'approval-wait', label: 'approvals wait', group: 'bottleneck', count: 2, finding: { id: expect.any(Number), status: 'open' }, topic: 'management' },
      { key: 'source:alert-prom-staging:gap', label: '3 alert rules may never warn anybody', group: 'alert', count: 3, finding: { id: gap.id, status: 'dismissed' }, topic: 'incident' },
    ]));
    expect(c).toHaveLength(4);
    // the same vocabulary as the chat's tags
    expect(improveView(w.store, { workspace: 'acme', cat: w.cat, days: 30, now: w.now }).topics.map((t) => t.slug)).toContain('network');
  });
});
