/**
 * The StateStore contract: every implementation (the embedded store, the store cluster) must pass these.
 * `make` gets a fake clock; the store must read time only from it.
 */
import { describe, expect, it } from 'vitest';
import { DAY, StateError, type JournalCall, type StateStore } from '../src/store.js';

export interface Clock { t: number }

export function stateStoreContract(name: string, make: (clock: Clock) => StateStore) {
  const fresh = () => {
    const clock = { t: 1_700_000_000_000 };
    return { s: make(clock), clock };
  };
  const withTask = (s: StateStore, key = 'PLAT-1', requester?: string) =>
    s.upsertTask({ key, workspace: 'acme', title: 'resize the db', state: 'Planned', ...(requester ? { requester } : {}) });

  describe(`${name}: dedup`, () => {
    it('markSeen is true only the first time, again after the TTL', () => {
      const { s, clock } = fresh();
      expect(s.markSeen('jira', 'PLAT-1:c1', 1000)).toBe(true);
      expect(s.markSeen('jira', 'PLAT-1:c1', 1000)).toBe(false);
      expect(s.hasSeen('jira', 'PLAT-1:c1')).toBe(true);
      clock.t += 1001;
      expect(s.hasSeen('jira', 'PLAT-1:c1')).toBe(false);
      expect(s.markSeen('jira', 'PLAT-1:c1', 1000)).toBe(true);
    });

    it('markPosted dedups posts by key', () => {
      const { s } = fresh();
      expect(s.markPosted('PLAT-1:plan:v1')).toBe(true);
      expect(s.markPosted('PLAT-1:plan:v1')).toBe(false);
      expect(s.markPosted('PLAT-1:plan:v2')).toBe(true);
    });
  });

  describe(`${name}: exactly-once steps`, () => {
    it('the first claim wins with fence 1, others lose while the lease is live', () => {
      const { s } = fresh();
      expect(s.claimStep('PLAT-1/apply', 'w1', 60_000)).toMatchObject({ won: true, fence: 1 });
      expect(s.claimStep('PLAT-1/apply', 'w2', 60_000)).toMatchObject({ won: false, fence: 1, owner: 'w1' });
      expect(s.claimStep('PLAT-1/apply', 'w1', 60_000)).toMatchObject({ won: true, fence: 1 });
    });

    it('an expired lease is taken over with a higher fence; the stale owner cannot complete', () => {
      const { s, clock } = fresh();
      const a = s.claimStep('k', 'w1', 1000);
      clock.t += 1001;
      const b = s.claimStep('k', 'w2', 1000);
      expect(b).toMatchObject({ won: true, fence: 2, owner: 'w2' });
      expect(s.completeStep('k', 'w1', a.fence, true)).toBe(false);
      expect(s.renewStep('k', 'w1', a.fence, 1000)).toBe(false);
      expect(s.completeStep('k', 'w2', b.fence, true, { pr: 42 })).toBe(true);
      expect(s.getClaim('k')).toMatchObject({ state: 'done', result: { pr: 42 } });
    });

    it('a done step is never claimed again', () => {
      const { s, clock } = fresh();
      const a = s.claimStep('k', 'w1', 1000);
      s.completeStep('k', 'w1', a.fence, true);
      clock.t += 10 * DAY;
      expect(s.claimStep('k', 'w2', 1000)).toMatchObject({ won: false, state: 'done' });
    });

    it('a plan step reopens on request (plan again), with a new fence; a running claim does not', () => {
      const { s } = fresh();
      const a = s.claimStep('k', 'w1', 1000);
      expect(s.reopenPlanStep('k')).toBe(false);
      s.completeStep('k', 'w1', a.fence, true);
      expect(s.reopenStep('k')).toBe(false);
      expect(s.reopenPlanStep('k')).toBe(true);
      expect(s.claimStep('k', 'w2', 1000)).toMatchObject({ won: true, owner: 'w2' });
    });

    it('renew keeps the lease alive', () => {
      const { s, clock } = fresh();
      const a = s.claimStep('k', 'w1', 1000);
      clock.t += 900;
      expect(s.renewStep('k', 'w1', a.fence, 1000)).toBe(true);
      clock.t += 900;
      expect(s.claimStep('k', 'w2', 1000).won).toBe(false);
    });

    it('a lease given back is free at once; only its owner with its fence gives it back', () => {
      const { s, clock } = fresh();
      const a = s.claimStep('drive:T-1', 'w1', 60_000);
      expect(s.releaseStep('drive:T-1', 'w2', a.fence)).toBe(false);
      expect(s.releaseStep('drive:T-1', 'w1', a.fence + 1)).toBe(false);
      expect(s.claimStep('drive:T-1', 'w2', 60_000).won).toBe(false);
      expect(s.releaseStep('drive:T-1', 'w1', a.fence)).toBe(true);
      expect(s.getClaim('drive:T-1')).toBeUndefined();
      const b = s.claimStep('drive:T-1', 'w2', 1000);
      expect(b.won).toBe(true);
      // a lease that ran out and was taken over: the old owner cannot give the new one back
      clock.t += 1001;
      const c = s.claimStep('drive:T-1', 'w3', 1000);
      expect(c).toMatchObject({ won: true, owner: 'w3' });
      expect(s.releaseStep('drive:T-1', 'w2', b.fence)).toBe(false);
      expect(s.getClaim('drive:T-1')).toMatchObject({ owner: 'w3' });
      // a done step is never given back
      const d = s.claimStep('k', 'w1', 1000);
      s.completeStep('k', 'w1', d.fence, true);
      expect(s.releaseStep('k', 'w1', d.fence)).toBe(false);
      expect(s.getClaim('k')).toMatchObject({ state: 'done' });
    });

    it('sweep never removes a running claim', () => {
      const { s, clock } = fresh();
      s.claimStep('k', 'w1', 1000);
      clock.t += 400 * DAY;
      s.sweep();
      expect(s.getClaim('k')).toBeDefined();
    });
  });

  describe(`${name}: deny`, () => {
    it('blocks by any matching key', () => {
      const { s } = fresh();
      s.addDeny('aws:222222222222', 'incident freeze');
      expect(s.isDenied(['repo:infra', 'aws:222222222222'])).toEqual({ key: 'aws:222222222222', reason: 'incident freeze' });
      s.removeDeny('aws:222222222222');
      expect(s.isDenied(['aws:222222222222'])).toBeUndefined();
      expect(s.isDenied([])).toBeUndefined();
    });
  });

  describe(`${name}: tasks and plans`, () => {
    it('stores tasks, keeps the first pins, refuses a workspace change', () => {
      const { s } = fresh();
      s.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'New', pins: { a: '1' } });
      const t = s.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't2', state: 'Triaged', pins: { a: '2' } });
      expect(t).toMatchObject({ title: 't2', state: 'Triaged', pins: { a: '1' } });
      expect(() => s.upsertTask({ key: 'PLAT-1', workspace: 'globex', title: 'x', state: 'New' })).toThrow(StateError);
      expect(s.listTasks({ workspace: 'acme', states: ['Triaged'] })).toHaveLength(1);
      expect(s.listTasks({ workspace: 'globex' })).toHaveLength(0);
    });

    it('plans are versioned with a content hash; steps follow the plan', () => {
      const { s } = fresh();
      withTask(s);
      const p1 = s.addPlan('PLAT-1', [{ id: 'branch', do: 'branch', tier: 'W0' }, { id: 'apply', do: 'apply', tier: 'W1' }]);
      const p2 = s.addPlan('PLAT-1', [{ id: 'apply', do: 'apply (new)', tier: 'W1' }]);
      expect([p1.version, p2.version]).toEqual([1, 2]);
      expect(p1.hash).not.toBe(p2.hash);
      expect(s.getPlan('PLAT-1')!.version).toBe(2);
      expect(s.getSteps('PLAT-1').map((x) => x.step)).toEqual(['apply']);
      expect(s.getSteps('PLAT-1', 1).map((x) => x.step)).toEqual(['branch', 'apply']);
      s.setStep({ task: 'PLAT-1', step: 'apply', planVersion: 2, tier: 'W1', state: 'done', result: { ok: 1 } });
      expect(s.getSteps('PLAT-1')[0]).toMatchObject({ state: 'done', result: { ok: 1 } });
      expect(() => s.addPlan('PLAT-1', [{ id: 'a', do: 'x', tier: 'R' }, { id: 'a', do: 'y', tier: 'R' }])).toThrow(/duplicate/);
      expect(() => s.addPlan('NOPE-1', [])).toThrow(StateError);
    });
  });

  describe(`${name}: approvals`, () => {
    it('one decision per (task, step, plan version)', () => {
      const { s } = fresh();
      withTask(s);
      s.addPlan('PLAT-1', [{ id: 'apply', do: 'apply', tier: 'W1' }]);
      expect(s.approve({ task: 'PLAT-1', step: 'apply', planVersion: 1, decision: 'approved', by: 'lead' })).toMatchObject({ decision: 'approved' });
      expect(() => s.approve({ task: 'PLAT-1', step: 'apply', planVersion: 1, decision: 'rejected', by: 'other' })).toThrow(/already approved/);
      // a new plan version needs a new approval
      s.addPlan('PLAT-1', [{ id: 'apply', do: 'apply v2', tier: 'W1' }]);
      expect(s.getApproval('PLAT-1', 'apply', 2)).toBeUndefined();
    });

    it('a withdrawn approval no longer counts; the step is approved anew', () => {
      const { s } = fresh();
      withTask(s);
      s.addPlan('PLAT-1', [{ id: 'apply', do: 'apply', tier: 'W1' }]);
      s.approve({ task: 'PLAT-1', step: 'apply', planVersion: 1, decision: 'approved', by: 'lead' });
      expect(s.withdrawApproval('PLAT-1', 'apply', 1)).toBe(true);
      expect(s.getApproval('PLAT-1', 'apply', 1)).toBeUndefined();
      expect(s.withdrawApproval('PLAT-1', 'apply', 1)).toBe(false);
      expect(s.approve({ task: 'PLAT-1', step: 'apply', planVersion: 1, decision: 'approved', by: 'other' }).by).toBe('other');
    });

    it('four eyes: the requester cannot approve their own step', () => {
      const { s } = fresh();
      withTask(s, 'PLAT-2', 'alice');
      s.addPlan('PLAT-2', [{ id: 'apply', do: 'apply', tier: 'W1' }]);
      expect(() => s.approve({ task: 'PLAT-2', step: 'apply', planVersion: 1, decision: 'approved', by: 'alice', fourEyes: true })).toThrow(/four eyes/);
      expect(s.approve({ task: 'PLAT-2', step: 'apply', planVersion: 1, decision: 'approved', by: 'bob', fourEyes: true }).by).toBe('bob');
    });

    it('solo owner: the requester approves their own four-eyes step only with self, and only their own', () => {
      const { s } = fresh();
      withTask(s, 'PLAT-3', 'alice');
      s.addPlan('PLAT-3', [{ id: 'apply', do: 'apply', tier: 'W1' }]);
      expect(() => s.approve({ task: 'PLAT-3', step: 'apply', planVersion: 1, decision: 'approved', by: 'alice', fourEyes: true })).toThrow(/four eyes/);
      expect(() => s.approve({ task: 'PLAT-3', step: 'apply', planVersion: 1, decision: 'approved', by: 'bob', fourEyes: true, self: true })).toThrow(/requested by alice/);
      expect(s.approve({ task: 'PLAT-3', step: 'apply', planVersion: 1, decision: 'approved', by: 'alice', fourEyes: true, self: true }).by).toBe('alice');
    });

    it('an X step or an unknown step cannot be approved', () => {
      const { s } = fresh();
      withTask(s);
      s.addPlan('PLAT-1', [{ id: 'nuke', do: 'x', tier: 'X' }]);
      expect(() => s.approve({ task: 'PLAT-1', step: 'nuke', planVersion: 1, decision: 'approved', by: 'lead' })).toThrow(/never/);
      expect(() => s.approve({ task: 'PLAT-1', step: 'ghost', planVersion: 1, decision: 'approved', by: 'lead' })).toThrow(StateError);
    });
  });

  describe(`${name}: audit`, () => {
    it('rows by kind and time are the same after the clock stepped back', () => {
      const { s, clock } = fresh();
      const t0 = clock.t;
      s.audit({ task: 'PLAT-1', actor: 'core', kind: 'a', data: { i: 1 } });
      clock.t += 500;
      s.audit({ task: 'PLAT-1', actor: 'core', kind: 'b', data: { i: 2 } });
      clock.t -= 300; // the clock stepped back: this row is older than the one before
      s.audit({ task: 'PLAT-2', actor: 'core', kind: 'a', data: { i: 3 } });
      clock.t += 1000;
      s.audit({ actor: 'core', kind: 'a', data: { i: 4 } });
      const of = (kinds: string[], o: { sinceMs?: number } = {}) => s.auditOf(kinds, o).map((r) => (r.data as { i: number }).i);
      expect(of(['a'])).toEqual([1, 3, 4]);
      expect(of(['a', 'b'])).toEqual([1, 2, 3, 4]);
      expect(of(['a', 'b'], { sinceMs: t0 + 300 })).toEqual([2, 4]);
      expect(of(['a'], { sinceMs: t0 + 100 })).toEqual([3, 4]);
    });

    it('chains rows and verifies', () => {
      const { s } = fresh();
      for (let i = 0; i < 5; i++) s.audit({ task: 'PLAT-1', actor: 'core', kind: 'decision', data: { i, verdict: 'allow' } });
      s.audit({ actor: 'ui', kind: 'login' });
      const rows = s.auditRows();
      expect(rows).toHaveLength(6);
      expect(rows[0]!.prev).toBe('0'.repeat(64));
      expect(rows[1]!.prev).toBe(rows[0]!.hash);
      expect(s.verifyAudit()).toEqual({ ok: true, rows: 6 });
      const lines = s.exportAudit().trim().split('\n');
      expect(lines).toHaveLength(6);
      expect(JSON.parse(lines[5]!)).toMatchObject({ seq: 6, actor: 'ui', task: null });
    });

    it('auditAt: the rows of these seqs in one read, oldest first, once each; seqs the chain lacks are left out', () => {
      const { s } = fresh();
      for (let i = 0; i < 2600; i++) s.audit({ ...(i % 4 ? {} : { task: 'PLAT-1' }), actor: 'core', kind: 'k', data: { i } });
      const all = s.auditRows(1, 3000);
      const want = [1, 5, 9, 1201, 2599, 2600];
      expect(s.auditAt!([2600, 9, 1, 5, 5, 1201, 2599, 2601, 0]).map((r) => r.seq)).toEqual(want);
      expect(s.auditAt!(want)).toEqual(want.map((x) => all[x - 1]));
      expect(s.auditAt!([])).toEqual([]);
    }, 30_000); // 2,600 synced writes: 2.5 s on three replicas alone, more beside other test files

    it('auditOf read again after new rows: the same rows as the chain says, by kind, task and time, a clock that stepped back too', () => {
      const { s, clock } = fresh();
      const want = (kinds: string[], o: { sinceMs?: number; task?: string } = {}) => s.auditRows(1, 10_000)
        .filter((r) => kinds.includes(r.kind) && r.at >= (o.sinceMs ?? 0) && (!o.task || r.task === o.task)).map((r) => r.seq);
      const of = (kinds: string[], o: { sinceMs?: number; task?: string } = {}) => s.auditOf(kinds, o).map((r) => r.seq);
      const t0 = clock.t;
      const write = (n: number) => { for (let i = 0; i < n; i++) { clock.t += 1000; s.audit({ ...(i % 3 ? { task: `T-${i % 2}` } : {}), actor: 'core', kind: ['a', 'b', 'c'][i % 3]!, data: { i } }); } };
      const calls: [string[], { sinceMs?: number; task?: string }][] = [[['a'], {}], [['a', 'b'], {}], [['b'], { task: 'T-1' }], [['a', 'c'], { task: 'T-0' }], [['c'], { sinceMs: t0 + 5000 }], [['zz'], {}]];
      write(30);
      for (const [k, o] of calls) expect(of(k, o), JSON.stringify([k, o])).toEqual(want(k, o));
      write(30);
      // the clock steps back: rows newer by seq, older by time (sinceMs filters on the time, not the order)
      clock.t -= 50_000;
      write(9);
      for (const [k, o] of calls) expect(of(k, o), JSON.stringify([k, o])).toEqual(want(k, o));
      expect(of(['a'], { sinceMs: t0 + 20_000 })).toEqual(want(['a'], { sinceMs: t0 + 20_000 }));
    });

    it('the newest session and work log seqs, and the heads after a seq, follow every append', () => {
      const { s } = fresh();
      withTask(s);
      expect(s.sessionHeads(s.lastSessionSeq())).toEqual([]);
      const w = s.addWork({ workspace: 'acme', key: 'k', title: 't', links: [], status: 'running', createdBy: 'bot' } as never).item.id;
      for (let i = 0; i < 3; i++) {
        const before = s.lastSessionSeq(), logBefore = s.lastWorkLogSeq();
        expect(s.sessionHeads(before)).toEqual([]);
        expect(s.workLogHeads(logBefore)).toEqual([]);
        const e = s.appendSession({ task: 'PLAT-1', workspace: 'acme', kind: 'out', step: 's1', stream: 'stdout', text: `line ${i}` });
        const l = s.appendWorkLog(w, [{ at: 1, stream: 'stdout', text: `log ${i}` }], { lines: 100, bytes: 100_000 });
        expect(s.lastSessionSeq()).toBe(e.seq);
        expect(s.sessionHeads(before)).toEqual([{ task: 'PLAT-1', seq: e.seq }]);
        expect(s.lastWorkLogSeq()).toBe(l.last);
        expect(s.workLogHeads(logBefore)).toEqual([{ item: w, seq: l.last }]);
      }
    });
  });

  describe(`${name}: quota, tags, checkpoints, sweep`, () => {
    it('token bucket refills over time', () => {
      const { s, clock } = fresh();
      expect(s.takeQuota('claude', 2, 2, 1)).toBe(true);
      expect(s.takeQuota('claude', 1, 2, 1)).toBe(false);
      clock.t += 1000;
      expect(s.takeQuota('claude', 1, 2, 1)).toBe(true);
    });

    it('counts tags by distinct task', () => {
      const { s } = fresh();
      s.tagTask('A', 'ci-red'); s.tagTask('B', 'ci-red'); s.tagTask('A', 'ci-red'); s.tagTask('A', 'terraform');
      expect(s.tagCounts()).toEqual([{ tag: 'ci-red', tasks: 2 }, { tag: 'terraform', tasks: 1 }]);
    });

    it('spend adds up per task and per UTC day', () => {
      const { s, clock } = fresh();
      s.addSpend('A', 0.5); s.addSpend('A', 0.25); s.addSpend('B', 1);
      expect(s.spent('A')).toEqual({ task: 0.75, day: 1.75 });
      clock.t += DAY;
      s.addSpend('A', 0.1);
      expect(s.spent('A').task).toBeCloseTo(0.85);
      expect(s.spent().day).toBeCloseTo(0.1);
      expect(() => s.addSpend('A', -1)).toThrow(StateError);
      // a day gone by (a correction): its task total grows, today does not
      const yesterday = new Date(clock.t - DAY).toISOString().slice(0, 10);
      s.addSpend('A', 2, yesterday);
      expect(s.spent('A').task).toBeCloseTo(2.85);
      expect(s.spent().day).toBeCloseTo(0.1);
      expect(() => s.addSpend('A', 1, '2026-1-1')).toThrow(StateError);
    });

    it('watches: due order, backoff, one ending only, filters', () => {
      const { s, clock } = fresh();
      withTask(s, 'A');
      expect(() => s.addWatch({ task: 'nope', kind: 'http', spec: {}, deadline: clock.t + 1000 })).toThrow(StateError);
      expect(() => s.addWatch({ task: 'A', kind: 'http', spec: {}, deadline: clock.t })).toThrow(StateError);
      const w1 = s.addWatch({ task: 'A', step: 'pr', kind: 'github-checks', spec: { repo: 'acme/infra', pr: 812 }, deadline: clock.t + 60_000 });
      const w2 = s.addWatch({ task: 'A', kind: 'http', spec: { url: 'https://x' }, deadline: clock.t + 60_000, nextAt: clock.t + 5000 });
      expect(w1).toMatchObject({ status: 'active', attempts: 0, errors: 0, spec: { repo: 'acme/infra', pr: 812 }, step: 'pr' });
      expect(s.dueWatches().map((w) => w.id)).toEqual([w1.id]);
      s.updateWatch(w1.id, { nextAt: clock.t + 30_000, attempt: true, result: { pending: 3 } });
      s.updateWatch(w1.id, { nextAt: clock.t + 30_000, attempt: true, error: true });
      expect(s.getWatch(w1.id)).toMatchObject({ attempts: 2, errors: 1, result: { pending: 3 } });
      clock.t += 5000;
      expect(s.dueWatches().map((w) => w.id)).toEqual([w2.id]);
      expect(s.updateWatch(w2.id, { status: 'fired', result: { ok: true }, attempt: true })).toMatchObject({ status: 'fired', ended: clock.t, errors: 0 });
      expect(s.updateWatch(w2.id, { status: 'timeout' })).toBeUndefined(); // an ended watch never changes again
      expect(s.listWatches({ task: 'A', status: 'active' }).map((w) => w.id)).toEqual([w1.id]);
      expect(s.listWatches({ status: 'fired' }).length).toBe(1);
    });

    it('credential leases: one ending, filters, no values', () => {
      const { s, clock } = fresh();
      const a = s.addLease({ task: 'A', workspace: 'acme', credential: 'aws-nonprod', type: 'aws-sts', expires: clock.t + 3_600_000, revoke: { role: 'r', session: 'A' } });
      s.addLease({ task: 'B', workspace: 'acme', credential: 'gh-app', type: 'github-app', expires: clock.t + 3_600_000 });
      expect(a).toMatchObject({ status: 'active', revoke: { role: 'r', session: 'A' } });
      expect(s.listLeases({ task: 'A', status: 'active' }).map((l) => l.id)).toEqual([a.id]);
      clock.t += 10;
      expect(s.endLease(a.id, 'revoked', 'inline deny')).toMatchObject({ status: 'revoked', ended: clock.t, note: 'inline deny' });
      expect(s.endLease(a.id, 'expired')).toBeUndefined();
      expect(s.listLeases({ workspace: 'acme', status: 'active' }).map((l) => l.credential)).toEqual(['gh-app']);
    });

    it('Slack asks: one per thread, repeats counted, closed once', () => {
      const { s, clock } = fresh();
      const a = s.addAsk({ workspace: 'acme', channel: 'C1', thread: '1.1', ts: '1.1', user: 'U1', groups: ['sre'], text: '502s on checkout?', link: 'https://x.slack.com/archives/C1/p11' });
      expect(a).toMatchObject({ created: true, ask: { status: 'open', messages: 1, groups: ['sre'] } });
      clock.t += 5;
      expect(s.addAsk({ workspace: 'acme', channel: 'C1', thread: '1.1', ts: '1.2', user: 'U2', groups: ['sre'], text: 'still?' })).toMatchObject({ created: false, ask: { id: a.ask.id, messages: 2, text: '502s on checkout?', updated: clock.t } });
      s.addAsk({ workspace: 'globex', channel: 'C9', thread: '2.1', ts: '2.1', user: 'U9', groups: [], text: 'dm' });
      expect(s.listAsks({ workspace: 'acme', status: 'open' }).map((x) => x.id)).toEqual([a.ask.id]);
      expect(s.closeAsk(a.ask.id, 'ticket', 'PLAT-12')).toMatchObject({ status: 'ticket', ticket: 'PLAT-12' });
      expect(s.closeAsk(a.ask.id, 'not-ours')).toBeUndefined();
      expect(s.listAsks({ status: 'open' }).map((x) => x.workspace)).toEqual(['globex']);
    });

    it('poller counters add up per UTC day and keep the last run', () => {
      const { s, clock } = fresh();
      const day = (t: number) => new Date(t).toISOString().slice(0, 10);
      s.addPollerRun({ component: 'intake:jira:x', ok: true, read: 5, byCode: 4, byModel: 1 });
      s.addPollerRun({ component: 'intake:jira:x', ok: false, error: 'Jira answered 503' });
      expect(s.pollerStats(day(clock.t))).toEqual([{ component: 'intake:jira:x', today: { runs: 2, errors: 1, read: 5, byCode: 4, byModel: 1 }, last: { at: clock.t, ok: false, read: 0, error: 'Jira answered 503' } }]);
      // a push source adds items without a run
      s.addPollerRun({ component: 'intake:jira:x', ok: true, read: 2, byCode: 2, count: false });
      expect(s.pollerStats(day(clock.t))[0]!.today).toMatchObject({ runs: 2, read: 7, byCode: 6 });
      // the next day: zeros for today, the last run stays
      clock.t += DAY;
      expect(s.pollerStats(day(clock.t))).toEqual([{ component: 'intake:jira:x', today: { runs: 0, errors: 0, read: 0, byCode: 0, byModel: 0 }, last: { at: clock.t - DAY, ok: true, read: 2 } }]);
      clock.t += 91 * DAY;
      s.sweep();
      expect(s.pollerStats(day(clock.t))).toEqual([]);
    });

    it('poller counters per hour (7 days) and the last 50 runs of each component', () => {
      const { s, clock } = fresh();
      const HOUR = 3_600_000;
      const start = clock.t;
      s.addPollerRun({ component: 'watch:http', ok: true, read: 1, byCode: 1, ms: 12.4 });
      s.addPollerRun({ component: 'watch:http', ok: true, byModel: 1, count: false });
      s.addPollerRun({ component: 'intake:gitea:x', ok: false, error: 'Gitea answered 502' });
      clock.t += HOUR;
      s.addPollerRun({ component: 'watch:http', ok: true, read: 1, byCode: 1 });
      const hours = s.pollerSeries({ from: start, step: 'hour' });
      const h0 = start - (start % HOUR);
      expect(hours).toEqual([
        { component: 'intake:gitea:x', at: h0, runs: 1, errors: 1, read: 0, byCode: 0, byModel: 0 },
        { component: 'watch:http', at: h0, runs: 1, errors: 0, read: 1, byCode: 1, byModel: 1 },
        { component: 'watch:http', at: h0 + HOUR, runs: 1, errors: 0, read: 1, byCode: 1, byModel: 0 },
      ]);
      expect(s.pollerSeries({ from: start, step: 'hour', component: 'watch:http' }).map((x) => x.runs)).toEqual([1, 1]);
      expect(s.pollerSeries({ from: start, step: 'day', component: 'watch:http' })).toHaveLength(1);
      // newest first; the pushed ending is in the ring but not a run
      const runs = s.pollerRuns('watch:http');
      expect(runs.map((r) => [r.run, r.byCode, r.byModel])).toEqual([[true, 1, 0], [false, 0, 1], [true, 1, 0]]);
      expect(runs[2]).toMatchObject({ ms: 12, ok: true, read: 1 });
      expect(runs[0]!.ms).toBeUndefined();
      expect(s.pollerRuns('intake:gitea:x')[0]).toMatchObject({ ok: false, error: 'Gitea answered 502' });
      // a ring of 50
      for (let i = 0; i < 60; i++) s.addPollerRun({ component: 'watch:http', ok: true, read: i });
      const ring = s.pollerRuns('watch:http');
      expect(ring).toHaveLength(50);
      expect(ring[0]!.read).toBe(59);
      expect(ring[49]!.read).toBe(10);
      expect(s.pollerRuns('intake:gitea:x')).toHaveLength(1);
      // hours older than 7 days go; days stay 90; the runs of a component without hours go with them
      clock.t += 8 * DAY;
      s.sweep();
      expect(s.pollerSeries({ from: start, step: 'hour' })).toEqual([]);
      expect(s.pollerSeries({ from: start, step: 'day' }).length).toBeGreaterThan(0);
      expect(s.pollerRuns('watch:http')).toEqual([]);
    });

    it('checkpoints and sweep of expired rows', () => {
      const { s, clock } = fresh();
      s.setCheckpoint('A', '/data/ck/A.json', 'h1', 1000);
      expect(s.getCheckpoint('A')).toMatchObject({ path: '/data/ck/A.json', hash: 'h1' });
      s.markSeen('jira', 'x', 1000);
      clock.t += 1001;
      expect(s.sweep()).toBe(2);
      expect(s.getCheckpoint('A')).toBeUndefined();
    });
  });

  describe(`${name}: the step journal`, () => {
    const call = (o: Partial<JournalCall> = {}): JournalCall => ({ attempt: 0, session: 's1', tool: 'run', target: 'kube', tier: 'W0', argsHash: 'h1', args: '{"command":"kubectl apply -f a.yaml"}', ...o });
    const claimOf = (s: StateStore, owner: string, lease = 1000) => {
      const c = s.claimStep('PLAT-1#1#change', owner, lease);
      return { key: 'PLAT-1#1#change', owner, fence: c.fence, task: 'PLAT-1', planVersion: 1, step: 'change' };
    };

    it('an intent, then its result: numbered in the step, oldest first; kept per task, version and step', () => {
      const { s, clock } = fresh();
      const c = claimOf(s, 'w1');
      expect(s.journalIntent(c, call())).toBe(1);
      clock.t += 5;
      expect(s.journalIntent(c, call({ argsHash: 'h2' }))).toBe(2);
      expect(s.journalOf('PLAT-1', 1, 'change').map((r) => [r.n, r.state, r.result])).toEqual([[1, 'intent', undefined], [2, 'intent', undefined]]);
      clock.t += 5;
      expect(s.journalResult(c, 1, { ok: true, result: 'exit 0' })).toBe(true);
      expect(s.journalResult(c, 2, { ok: false, result: 'exit 1' })).toBe(true);
      // a result is written once
      expect(s.journalResult(c, 1, { ok: false, result: 'again' })).toBe(false);
      const rows = s.journalOf('PLAT-1', 1, 'change');
      expect(rows[0]).toMatchObject({ task: 'PLAT-1', planVersion: 1, step: 'change', n: 1, attempt: 0, session: 's1', tool: 'run', target: 'kube', tier: 'W0', argsHash: 'h1', state: 'done', result: 'exit 0', intentAt: clock.t - 10, endedAt: clock.t, fence: 1 });
      expect(rows[1]).toMatchObject({ n: 2, state: 'error', result: 'exit 1' });
      expect(s.journalOf('PLAT-1', 2, 'change')).toEqual([]);
      expect(s.journalOf('PLAT-1', 1, 'other')).toEqual([]);
    });

    it('every write is fenced by the step\'s claim: a core whose claim was taken over writes nothing', () => {
      const { s, clock } = fresh();
      const old = claimOf(s, 'w1');
      expect(s.journalIntent(old, call())).toBe(1);
      clock.t += 1001;
      const now = claimOf(s, 'w2');
      expect(now.fence).toBe(2);
      expect(s.journalIntent(old, call({ argsHash: 'h2' }))).toBeUndefined();
      expect(s.journalResult(old, 1, { ok: true, result: 'late' })).toBe(false);
      expect(s.journalOf('PLAT-1', 1, 'change').map((r) => [r.n, r.state])).toEqual([[1, 'intent']]);
      // the new holder numbers on
      expect(s.journalIntent(now, call({ session: 's2' }))).toBe(2);
      // a step that is done takes no more rows; no claim at all neither
      expect(s.completeStep(now.key, 'w2', now.fence, true)).toBe(true);
      expect(s.journalIntent(now, call())).toBeUndefined();
      expect(s.journalIntent({ ...now, key: 'nope' }, call())).toBeUndefined();
    });

    it('kept 90 days, then swept', () => {
      const { s, clock } = fresh();
      const c = claimOf(s, 'w1');
      s.journalIntent(c, call());
      clock.t += 89 * DAY;
      s.sweep();
      expect(s.journalOf('PLAT-1', 1, 'change')).toHaveLength(1);
      clock.t += 2 * DAY;
      s.sweep();
      expect(s.journalOf('PLAT-1', 1, 'change')).toEqual([]);
    });
  });

  describe(`${name}: clusters of the DOP Cluster Agent`, () => {
    it('a cluster is written by id with its audit row in the same write; listed oldest first, per workspace', () => {
      const { s, clock } = fresh();
      s.putCluster('acme', { id: 'c_b', name: 'stage', created: 20, record: '{"name":"stage"}' }, { actor: 'anna', kind: 'cluster.code', data: { cluster: 'stage' } });
      s.putCluster('acme', { id: 'c_a', name: 'prod', created: 10, record: '{"name":"prod"}' });
      s.putCluster('other', { id: 'c_c', name: 'prod', created: 5, record: '{}' });
      clock.t += 1000;
      s.putCluster('acme', { id: 'c_b', name: 'stage', created: 99, record: '{"name":"stage","removed":1}' }, { actor: 'anna', kind: 'cluster.removed', data: { cluster: 'stage' } });
      expect(s.listClusters('acme').map((c) => [c.id, c.created, c.record])).toEqual([['c_a', 10, '{"name":"prod"}'], ['c_b', 20, '{"name":"stage","removed":1}']]);
      expect(s.listClusters('acme')[1]!.updated).toBe(clock.t);
      expect(s.auditRows().map((r) => r.kind)).toEqual(['cluster.code', 'cluster.removed']);
      expect(s.verifyAudit().ok).toBe(true);
    });

    it('pictures by name; the import is one write, only into a workspace with no cluster', () => {
      const { s } = fresh();
      expect(s.getClusterPicture('acme', 'prod')).toBeUndefined();
      s.putClusterPicture('acme', 'prod', '{"events":[]}');
      s.putClusterPicture('acme', 'prod', '{"events":[1]}');
      expect(s.getClusterPicture('acme', 'prod')).toBe('{"events":[1]}');
      const audit = { actor: 'core', kind: 'cluster.imported', data: { clusters: 1 } };
      expect(s.importClusters('acme', [{ id: 'c_1', name: 'prod', created: 1, record: '{"name":"prod"}' }], [{ name: 'prod', picture: '{"events":[2]}' }], audit)).toBe('imported');
      expect(s.importClusters('acme', [{ id: 'c_2', name: 'other', created: 2, record: '{}' }], [], audit)).toBe('had');
      expect(s.listClusters('acme').map((c) => c.name)).toEqual(['prod']);
      expect(s.getClusterPicture('acme', 'prod')).toBe('{"events":[2]}');
      expect(s.auditRows().map((r) => r.kind)).toEqual(['cluster.imported']);
    });
  });
}
