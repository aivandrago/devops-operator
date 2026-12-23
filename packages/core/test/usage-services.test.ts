/** The Canvas's Cost layer (SPEC §11.4): model spend by the service each task is about; the rest is unassigned. */
import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { recordUsage, usageByService } from '../src/index.js';

describe('usage by service', () => {
  it('adds each task\'s model calls to its recorded service (the newest record wins); tasks of no service and calls of no task are unassigned', () => {
    const clock = { t: Date.UTC(2026, 11, 20, 12) };
    const store = new SqliteStateStore(':memory:', { now: () => clock.t });
    const u = (usd: number) => ({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: usd, model: 'm' });
    store.audit({ task: 'acme/a#1', actor: 'core', kind: 'task.service', data: { service: 'billing' } });
    store.audit({ task: 'acme/a#2', actor: 'core', kind: 'task.service', data: { service: null } });
    store.audit({ task: 'acme/a#3', actor: 'core', kind: 'task.service', data: { service: 'api' } });
    store.audit({ task: 'acme/a#3', actor: 'anna', kind: 'task.service', data: { service: 'billing' } }); // a person's later choice
    recordUsage(store, u(0.2) as never, 'triage', 'acme/a#1');
    recordUsage(store, u(0.1) as never, 'step build', 'acme/a#1');
    recordUsage(store, u(0.05) as never, 'triage', 'acme/a#2');
    recordUsage(store, u(0.3) as never, 'triage', 'acme/a#3');
    recordUsage(store, u(0.01) as never, 'slack-sort');
    clock.t += 3 * 86_400_000;
    recordUsage(store, u(0.4) as never, 'triage', 'acme/a#4');
    const all = usageByService(store, { from: 0 });
    expect(all.source).toBe('tokens');
    expect(all.services).toEqual([{ service: 'billing', usd: 0.6, tokens: 450, tasks: 2 }]);
    expect(all.unassigned).toEqual({ usd: 0.46, tokens: 450 });
    expect(all.total.usd).toBeCloseTo(1.06, 6);
    // since a time: only the calls after it
    expect(usageByService(store, { from: clock.t - 1000 }).services).toEqual([]);
  });
});
