/**
 * The knowledge vacuum (SPEC §5.6.7): the cheap pass, the model only for near duplicates, alone only when safe (never a
 * conflict, never a person's fact except as the one kept of an exact pair), stale and orphan items archived softly, a dry
 * run that changes nothing, idempotence, undo of one action and of a run, the budget, the schedule and its quiet window.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { DEDUPE_SYSTEM, Learner, Reviewer, ScriptedModel, Vacuum, usageView, type StructuredRequest } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: platform }`,
].join('\n---\n');
const DAY = 86_400_000;

function world(o: { vacuum?: string; dedupe?: (r: StructuredRequest) => unknown; costUsd?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kvac-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const pol = join(dir, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('spec:\n', `spec:\n  context: { vacuum: ${o.vacuum ?? '{ dryRun: false }'} }\n`));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const clock = { t: Date.UTC(2026, 11, 19, 12) };
  const store = new SqliteStateStore(':memory:', { now: () => clock.t });
  const know = store.knowledge('acme');
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({ structured: { report: (r) => { requests.push(r); return r.system === DEDUPE_SYSTEM ? (o.dedupe ?? (() => ({ groups: [] })))(r) : {}; } }, costUsd: o.costUsd ?? 0.003 });
  const learner = new Learner({ store, know, workspace: 'acme', catalogue: () => cat, model, now: () => clock.t });
  const reviewer = new Reviewer({ store, know, workspace: 'acme', catalogue: () => cat, model, learner, now: () => clock.t });
  const vacuum = new Vacuum({ store, know, workspace: 'acme', catalogue: () => cat, reviewer, now: () => clock.t });
  const fact = (text: string, status: 'proposed' | 'confirmed' = 'confirmed', kind: 'person' | 'learned' = 'learned', extra: Record<string, unknown> = {}) =>
    know.addFact({ node: 'service:billing', text, status, source: { kind, by: kind === 'person' ? 'anna' : 'learn', confidence: 0.85, ...extra } as never });
  return { cat, store, know, reviewer, vacuum, requests, clock, fact };
}
const status = (w: ReturnType<typeof world>, id: number) => w.know.getFact(id)!.status;

describe('the knowledge vacuum', () => {
  it('merges exact duplicates and sure near duplicates alone; never a conflict, never a person\'s fact but as the one kept; idempotent', async () => {
    const w = world({ dedupe: () => ({ groups: [
      { ids: ['F3', 'F4'], kind: 'duplicate', merged: 'Changing instance_size or node_count may replace the node pool.', keep: 'F3', why: 'same pitfall', confidence: 0.95 },
      { ids: ['F5', 'F6'], kind: 'conflict', merged: 'Billing deploys run on Mondays.', keep: 'F6', why: 'opposite days', confidence: 0.95 },
      { ids: ['F7', 'F8'], kind: 'duplicate', merged: 'Billing alerts page the platform team on call.', keep: 'F8', why: 'same', confidence: 0.95 },
      { ids: ['F9', 'F10'], kind: 'duplicate', merged: 'Billing keeps sessions in Redis.', keep: 'F10', why: 'probably same', confidence: 0.7 },
    ] }) });
    const p1 = w.fact('Billing runs three replicas.', 'confirmed', 'person');
    const l1 = w.fact('billing runs three replicas', 'proposed');
    const a = w.fact('Changing instance_size may replace the node pool.');
    const b = w.fact('Changing node_count can replace instances.', 'proposed');
    const fri = w.fact('Billing deploys run on Fridays.');
    const mon = w.fact('Billing deploys run on Mondays.', 'proposed');
    const pa = w.fact('Billing alerts page the platform team.', 'confirmed', 'person');
    const pb = w.fact('Alerts of billing go to the platform on-call.');
    const r1 = w.fact('Billing keeps sessions in Redis.');
    const r2 = w.fact('Sessions of billing live in Redis.', 'proposed');
    const run = await w.vacuum.run('vacuum', 'now');
    expect(run).toMatchObject({ dry: false, trigger: 'now' });
    // exact: the person's one kept, the learned twin retired
    expect([status(w, p1.id), status(w, l1.id)]).toEqual(['confirmed', 'retired']);
    // sure near duplicate, no person's fact: merged, the merged text on the kept one, which stays as it was (not confirmed by the vacuum)
    expect(w.know.getFact(a.id)).toMatchObject({ status: 'confirmed', text: 'Changing instance_size or node_count may replace the node pool.' });
    expect(status(w, b.id)).toBe('retired');
    // a conflict, a person's fact in a near pair, a less sure pair: left for a person
    expect([status(w, fri.id), status(w, mon.id), status(w, pa.id), status(w, pb.id), status(w, r1.id), status(w, r2.id)]).toEqual(['confirmed', 'proposed', 'confirmed', 'confirmed', 'confirmed', 'proposed']);
    expect(run.actions.map((x) => x.kind)).toEqual(['merge', 'merge']);
    expect(run.left).toBe(3);
    expect(w.store.auditOf(['knowledge.vacuum']).at(-1)!.data).toMatchObject({ workspace: 'acme', merged: 2, run: run.run });
    // usage: its own stage
    expect(usageView(w.store, { days: 1 }).stages.find((s) => s.stage === 'vacuum')!.calls).toBe(1);
    // idempotent: a second run does nothing, and does not ask the model again (nothing changed)
    w.clock.t += 2 * 3_600_000;
    const calls = w.requests.length;
    const again = await w.vacuum.run('vacuum', 'now');
    expect(again.actions).toEqual([]);
    expect(w.requests.length).toBe(calls);
  });

  it('a dry run reports and changes nothing; undo of one action and of a whole run', async () => {
    const w = world({ vacuum: '{ dryRun: true, usdPerDay: 0 }' });
    const a = w.fact('Billing runs three replicas.');
    const b = w.fact('billing runs three replicas!', 'proposed');
    const c = w.fact('Billing logs go to Loki.');
    const d = w.fact('billing logs go to loki', 'proposed');
    const dry = await w.vacuum.run('vacuum', 'now');
    expect(dry).toMatchObject({ dry: true, merged: 2 });
    expect(dry.actions.every((x) => x.combine === undefined)).toBe(true);
    expect([status(w, b.id), status(w, d.id)]).toEqual(['proposed', 'proposed']);
    expect(w.requests).toHaveLength(0);
    // for real (Run now, not dry)
    w.clock.t += 2 * 3_600_000;
    const real = await w.vacuum.run('anna', 'now', { dry: false });
    expect([status(w, b.id), status(w, d.id)]).toEqual(['retired', 'retired']);
    const x1 = real.actions.find((x) => x.items.includes(`F${b.id}`));
    const x2 = real.actions.find((x) => x !== x1);
    expect(w.vacuum.undo('anna', { combine: x1!.combine! })).toEqual({ done: [x1!.combine], failed: [] });
    expect(status(w, b.id)).toBe('proposed');
    expect(w.vacuum.undo('anna', { run: real.run })).toEqual({ done: [x2!.combine], failed: [] });
    expect([status(w, a.id), status(w, b.id), status(w, c.id), status(w, d.id)]).toEqual(['confirmed', 'proposed', 'confirmed', 'proposed']);
    expect(w.vacuum.view().runs[0]!.actions.every((x) => x.undone)).toBe(true);
    expect(() => w.vacuum.undo('anna', { combine: 999 })).toThrow(/no such vacuum action/);
  });

  it('archives a stale learned fact a newer one says, and a learned link whose end is gone; softly', async () => {
    const w = world({ vacuum: '{ dryRun: false, usdPerDay: 0, staleDays: 30 }' });
    const old = w.fact('Terraform for the sandbox runs from infra in the repository.');
    const person = w.fact('Billing invoices are kept for ten years by law.', 'confirmed', 'person');
    w.clock.t += 40 * DAY;
    const newer = w.fact('Terraform for the sandbox always runs from the infra folder of the repository, never the root.');
    w.know.upsertLearned({ kind: 'edge', type: 'edge', name: 'runs-on', title: 'billing runs-on host gone', node: 'service:billing', target: 'host:gone', rel: 'runs-on', status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 't#1', title: 't', at: 1 }, by: 'learn' });
    const run = await w.vacuum.run('vacuum', 'now');
    expect(run.actions.map((x) => [x.kind, x.items])).toEqual([['archive', [`F${old.id}`]], ['archive', ['L1']]]);
    expect(status(w, old.id)).toBe('retired');
    expect(w.know.getLearned(1)!.status).toBe('rejected');
    expect([status(w, newer.id), status(w, person.id)]).toEqual(['confirmed', 'confirmed']);
    w.vacuum.undo('anna', { run: run.run });
    expect(status(w, old.id)).toBe('confirmed');
    expect(w.know.getLearned(1)!.status).toBe('accepted');
  });

  it('stops at its daily budget: the cheap pass still runs', async () => {
    const w = world({ vacuum: '{ dryRun: false, usdPerDay: 0.05 }', costUsd: 0.04, dedupe: () => ({ groups: [] }) });
    w.fact('Billing runs three replicas.');
    w.fact('billing runs three replicas', 'proposed');
    for (let i = 0; i < 2; i++) { w.fact(`Billing fact ${i} on queues and workers.`); }
    const r = await w.vacuum.run('vacuum', 'now');
    expect(r.merged).toBe(1);
    w.clock.t += 2 * 3_600_000;
    w.fact('Billing uses Postgres 16 for invoices.');
    const r2 = await w.vacuum.run('vacuum', 'now');
    expect(r2.stopped).toMatch(/vacuum budget of today is spent/);
    expect(w.vacuum.spentToday()).toBeLessThanOrEqual(0.05);
  });

  it('runs nightly at its hour, early when much was learned or many facts are duplicates, never in the quiet window', async () => {
    const w = world({ vacuum: '{ dryRun: true, usdPerDay: 0, at: "03:00", quiet: "21:30-00:30", newLearned: 3, dupRatio: 0.3 }' });
    w.clock.t = Date.UTC(2026, 11, 19, 2, 0);
    expect(w.vacuum.due()).toBeUndefined();
    w.clock.t = Date.UTC(2026, 11, 19, 3, 5);
    expect(w.vacuum.due()).toBe('schedule');
    await w.vacuum.run('vacuum', 'schedule');
    w.clock.t = Date.UTC(2026, 11, 19, 6, 0);
    expect(w.vacuum.due()).toBeUndefined();
    expect(w.vacuum.next()).toBe(Date.UTC(2026, 11, 20, 3, 0));
    for (let i = 0; i < 3; i++) w.fact(`Learned fact ${i} about billing workers.`);
    expect(w.vacuum.due()).toBe('learned');
    w.clock.t = Date.UTC(2026, 11, 19, 22, 0);
    expect(w.vacuum.due()).toBeUndefined();
    // the tick runs it when due (a dry run here) and records it
    w.clock.t = Date.UTC(2026, 11, 20, 3, 1);
    const r = await w.vacuum.tick();
    expect(r).toMatchObject({ trigger: 'schedule', dry: true });
    expect(await w.vacuum.tick()).toBeUndefined();
  });
});
