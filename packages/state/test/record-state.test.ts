import { spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RecordProfile, RecordStateStore, SqliteStateStore, backupGate, storeAway, exportRows, openProfileState, rowsDigest, type KurwaStore, type StateStore } from '../src/index.js';
import { openSqlite } from '../src/sqlite-load.js';
import { stateStoreContract, type Clock } from './contract.js';

// The record mode (ADR 0001 §2.3): the StateStore contract and the SQLite store's own cases on the record, on the
// embedded store (DOP_KURWA_ADDON) and on a real cluster of three kurwa-server processes (DOP_TEST_KURWA_SERVER).
const ADDON = process.env.DOP_KURWA_ADDON;
const BIN = process.env.DOP_TEST_KURWA_SERVER;
const tmp = () => mkdtempSync(join(tmpdir(), 'dop-rec-'));
const embedded = (more: Record<string, string> = {}) => ({ DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_KURWA_ADDON: ADDON!, ...more });
const quiet = { log: () => undefined };

if (ADDON) stateStoreContract('record (embedded store)', (clock) => openProfileState(tmp(), 'acme', { env: embedded(), now: () => clock.t, ...quiet }));

import { sleep, threeReplicas, type TestCluster } from './cluster-procs.js';

const clusterEnv = (cl: TestCluster, more: Record<string, string> = {}) => ({ DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_KURWA_ADDON: ADDON!, DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_STORE_CLUSTER_STATUS_MS: '500', ...more });

const ON_CLUSTER = !!BIN && !!ADDON;
if (ON_CLUSTER) {
  let cl: TestCluster | undefined;
  let n = 0;
  const open: StateStore[] = [];
  beforeAll(async () => { cl = await threeReplicas(BIN!); }, 60_000);
  afterAll(async () => { for (const s of open) { try { s.close(); } catch { /* closed */ } } await cl?.stop(); });
  // every case in a profile of its own (its namespace): the same cluster for all of them
  stateStoreContract('record (store cluster, three replicas)', (clock) => {
    const d = join(tmp(), `p${++n}`);
    const s = openProfileState(d.slice(0, d.lastIndexOf('/')), `p${n}`, { env: clusterEnv(cl!), now: () => clock.t, ...quiet });
    open.push(s);
    return s;
  });
}

const dbg = (x: string) => { if (process.env.DOP_TEST_DEBUG) appendFileSync(process.env.DOP_TEST_DEBUG, `${new Date().toISOString().slice(11, 23)} ${x}\n`); else process.stderr.write(`${x}\n`); };
describe.skipIf(!ON_CLUSTER)('record on the cluster: the leader killed during writes', () => {
  it('nothing written is lost, nothing is written twice, the chain holds', async () => {
    const cl = await threeReplicas(BIN!);
    dbg('failover: cluster up');
    try {
      const d = tmp();
      let t = 1_700_000_000_000;
      const s = openProfileState(d, 'fo', { env: clusterEnv(cl), now: () => t, ...quiet }) as RecordStateStore;
      dbg('failover: opened');
      const done: number[] = [];
      let killed = -1;
      let t40 = 0;
      for (let i = 0; i < 120; i++) {
        t += 10;
        // the leader killed by another process while this one is inside its writes (they block this thread)
        if (i % 10 === 0) dbg(`failover: at ${i}`);
        if (i === 40) { t40 = Date.now(); killed = (await cl.leader()) ?? 0; spawn('sh', ['-c', `sleep 0.05; kill -9 ${cl.pid(killed)}`], { stdio: 'ignore' }); }
        if (i === 80) {
          dbg(`failover: writes 40..79 took ${Date.now() - t40} ms\n`);
          expect(await cl.leader()).not.toBe(killed);   // the old leader is gone, another leads
          dbg('failover: leader checked');
          await cl.kill(killed); cl.start(killed);
          dbg('failover: restarted');
        }
        // every write returns once, the leader gone or not: a lost answer is read back inside the call
        const w0 = Date.now();
        s.audit({ actor: 'core', kind: 'w', task: 'T-1', data: { i } });
        s.upsertTask({ key: `T-${i}`, workspace: 'fo', title: String(i), state: 'New' });
        expect(s.markSeen('jira', `c${i}`)).toBe(true);
        if (Date.now() - w0 > 300) dbg(`failover: write ${i} took ${Date.now() - w0} ms\n`);
        done.push(i);
      }
      dbg('failover: writes done');
      const rows = s.auditRows(1, 1000);
      const is = rows.map((r) => (r.data as { i: number }).i);
      // a write repeated after an unsure outcome is there once: the read back settled it
      expect(new Set(is).size).toBe(is.length);
      expect(is).toEqual(done);
      expect(rows.map((r) => r.seq)).toEqual(rows.map((_, k) => k + 1));
      expect(s.verifyAudit()).toEqual({ ok: true, rows: 120 });
      expect(s.listTasks({ workspace: 'fo' }).length).toBe(120);
      dbg(`failover: ${JSON.stringify(s.profile.rows.stats)}\n`);
      s.close();
      // a fresh open reads the same from the cluster
      const s2 = openProfileState(d, 'fo', { env: clusterEnv(cl), now: () => t, ...quiet }) as RecordStateStore;
      expect(s2.verifyAudit()).toEqual({ ok: true, rows: 120 });
      expect(s2.auditRows(1, 1000).map((r) => r.hash)).toEqual(rows.map((r) => r.hash));
      expect(s2.markSeen('jira', 'c7')).toBe(false);
      s2.close();
    } finally { await cl.stop(); }
  }, 120_000);
});

describe.skipIf(!ON_CLUSTER)('record on the cluster: the whole cluster stalls (every replica busy at once, as while each packs its snapshot)', () => {
  // the read requests the replicas got (each replica's /metrics), over all three
  const reads = async (cl: TestCluster) => {
    let n = 0;
    for (const h of cl.http) {
      const t = await (await fetch(`http://${h}/metrics`, { signal: AbortSignal.timeout(2000) })).text();
      n += Number(/^kurwa_request_seconds_count\{kind="read"\} (\d+)/m.exec(t)?.[1] ?? 0);
    }
    return n;
  };
  // stops every replica for `ms` from another process (a call holds this thread)
  const stall = (cl: TestCluster, ms: number) => {
    const pids = [0, 1, 2].map((i) => cl.pid(i)).join(' ');
    spawn('sh', ['-c', `kill -STOP ${pids}; sleep ${ms / 1000}; kill -CONT ${pids}`], { stdio: 'ignore' });
  };
  const kvOf = (s: StateStore) => (s as RecordStateStore).profile.kv;

  it('a slow answer inside the budget is waited for once, not sent again every two seconds', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const s = openProfileState(tmp(), 'sl', { env: clusterEnv(cl, { DOP_STORE_CLUSTER_TIMEOUT_MS: '8000', DOP_STORE_CLUSTER_STATUS_MS: '600000' }), ...quiet });
      s.upsertTask({ key: 'T-1', workspace: 'sl', title: 'one', state: 'New' });
      const kv = kvOf(s);
      // one read when nothing stalls: how many requests the replicas count for it
      let r0 = await reads(cl);
      kv.chainLast('audit');
      await sleep(200);
      const one = (await reads(cl)) - r0;
      expect(one).toBeGreaterThan(0);
      r0 = await reads(cl);
      stall(cl, 4500);
      await sleep(150);
      const t0 = Date.now();
      kv.chainLast('audit');
      expect(Date.now() - t0).toBeGreaterThan(3500);
      await sleep(300);
      // the call waited for its first attempt: attempts of 2 s would have sent it three times by the end of the stall
      // (one more is allowed: the replicas may elect again when they all wake up, and a read is then asked again)
      expect((await reads(cl)) - r0).toBeLessThanOrEqual(2 * one);
      s.close();
    } finally { await cl.stop(); }
  }, 90_000);

  it('a stall over the budget fails as away (at once after the first), and reads alone bring the store back', async () => {
    const cl = await threeReplicas(BIN!);
    try {
      const s = openProfileState(tmp(), 'aw', { env: clusterEnv(cl, { DOP_STORE_CLUSTER_TIMEOUT_MS: '1500' }), ...quiet });
      s.upsertTask({ key: 'T-1', workspace: 'aw', title: 'one', state: 'New' });
      const kv = kvOf(s);
      stall(cl, 3500);
      await sleep(150);
      let first: unknown;
      try { kv.chainLast('audit'); } catch (e) { first = e; }
      expect(String((first as Error)?.message)).toMatch(/KURWA_(TIMEOUT|UNKNOWN)/);
      expect(storeAway(first)).toBe(true);
      const t1 = Date.now();
      let second: unknown;
      try { kv.chainLast('audit'); } catch (e) { second = e; }
      expect(String((second as Error)?.message)).toMatch(/KURWA_DOWN/);
      expect(Date.now() - t1).toBeLessThan(500);
      // the replicas back; no write in between: a read asks again by itself (at most every 3 s)
      await sleep(3000);
      let back = false;
      for (let end = Date.now() + 15_000; !back && Date.now() < end;) {
        try { kv.chainLast('audit'); back = true; } catch (e) { expect(storeAway(e)).toBe(true); await sleep(500); }
      }
      expect(back).toBe(true);
      expect(s.listTasks({ workspace: 'aw' }).map((t) => t.title)).toEqual(['one']);
      s.close();
    } finally { await cl.stop(); }
  }, 90_000);
});

// ---------------------------------------------------------------- the SQLite store's own cases, on the record
describe.skipIf(!ADDON)('record specifics (embedded store)', () => {
  const open = (dir: string, more: Record<string, string> = {}, now?: () => number) => openProfileState(dir, 'acme', { env: embedded(more), ...(now ? { now } : {}), ...quiet }) as RecordStateStore;

  it('survives a reopen; the profile directory holds the store, no SQLite file', () => {
    const dir = tmp();
    const a = open(dir);
    a.markSeen('jira', 'x');
    a.audit({ actor: 'core', kind: 'start' });
    a.upsertTask({ key: 'K-1', workspace: 'acme', title: 't', state: 'New' });
    a.close();
    expect(existsSync(join(dir, 'acme', 'state.db'))).toBe(false);
    expect(existsSync(join(dir, 'acme', 'kurwa'))).toBe(true);
    const b = open(dir);
    expect(b.hasSeen('jira', 'x')).toBe(true);
    expect(b.markSeen('jira', 'x')).toBe(false);
    expect(b.auditTail(5).map((r) => r.kind)).toEqual(['start']);
    expect(b.verifyAudit()).toEqual({ ok: true, rows: 1 });
    expect(b.getTask('K-1')).toMatchObject({ title: 't' });
    b.close();
  });

  it('a work item reads back its own key (stored after a NUL)', () => {
    const s = open(tmp());
    const a = s.addWork({ workspace: 'w', key: 'k1', title: 't', links: [], status: 'running', createdBy: 'bot' } as never);
    expect(a.item.key).toBe('k1');
    expect(s.findWork('w', 'bot', 'k1')?.id).toBe(a.item.id);
    expect(s.addWork({ workspace: 'w', key: 'k1', title: 'other', links: [], status: 'running', createdBy: 'bot' } as never).created).toBe(false);
    s.close();
  });

  it('detects a row changed behind its back and a deleted row', () => {
    const dir = tmp();
    const s = open(dir);
    for (let i = 0; i < 5; i++) s.audit({ actor: 'a', kind: 'k', data: { i } });
    const kv = s.profile.kv;
    const body = JSON.parse(kv.get('row.t.audit', 3)!.body) as Record<string, unknown>;
    kv.txn!([{ put: 'row.t.audit', record: { id: 3, body: JSON.stringify({ ...body, data: '{"i":99}' }) } }]);
    expect(s.verifyAudit()).toMatchObject({ ok: false, brokenAt: 3, reason: 'row content does not match its hash' });
    kv.txn!([{ put: 'row.t.audit', record: { id: 3, body: JSON.stringify(body) } }]);
    expect(s.verifyAudit()).toMatchObject({ ok: true });
    kv.txn!([{ delete: 'row.t.audit', id: 2 }]);
    expect(s.verifyAudit()).toMatchObject({ ok: false, brokenAt: 3, reason: 'missing row 2' });
    s.close();
  });

  it('the store\'s own audit chain follows the table, row for row', () => {
    const s = open(tmp());
    expect(s.auditChain).toBe(true);
    for (let i = 0; i < 4; i++) s.audit({ actor: 'a', kind: 'k', task: i % 2 ? 'T-1' : undefined, data: { i } });
    const chain = s.profile.kv.chainRead('audit', 1, 10);
    expect(chain.map((r) => [r.seq, r.hash])).toEqual(s.auditRows(1, 10).map((r) => [r.seq, r.hash]));
    expect(s.profile.kv.chainVerify('audit')).toMatchObject({ ok: true, rows: 4 });
    s.close();
  });

  it('a change whose answer was lost is read back inside the call: once, whether it was committed or not', () => {
    const s = open(tmp());
    const kv = s.profile.kv as KurwaStore;
    const real = kv.txn!.bind(kv);
    let mode: 'commit-then-lose' | 'lose' | undefined;
    (kv as { txn: typeof real }).txn = (ops, conds) => {
      const m = mode; mode = undefined;
      if (m === 'commit-then-lose') { real(ops, conds); throw new Error('TIMEOUT: no answer'); }
      if (m === 'lose') throw new Error('TIMEOUT: no answer');
      return real(ops, conds);
    };
    mode = 'commit-then-lose';
    s.audit({ actor: 'a', kind: 'k', data: { n: 1 } });
    mode = 'lose';
    s.audit({ actor: 'a', kind: 'k', data: { n: 2 } });
    mode = 'commit-then-lose';
    expect(s.markSeen('jira', 'x')).toBe(true);
    expect(s.auditRows(1, 10).map((r) => (r.data as { n: number }).n)).toEqual([1, 2]);
    expect(s.verifyAudit()).toEqual({ ok: true, rows: 2 });
    expect(s.markSeen('jira', 'x')).toBe(false);
    expect(s.profile.rows.stats.readBacks).toBe(3);
    s.close();
  });

  it('a second process beside the writer reads a picture and writes nothing', () => {
    const dir = tmp();
    const w = open(dir);
    w.upsertTask({ key: 'K-1', workspace: 'acme', title: 't', state: 'New' });
    w.close();
    const p = RecordProfile.open(join(dir, 'acme'), embedded(), { readOnly: true });
    const r = new RecordStateStore(p);
    expect(r.getTask('K-1')).toMatchObject({ title: 't' });
    expect(() => r.upsertTask({ key: 'K-2', workspace: 'acme', title: 't', state: 'New' })).toThrow(/read only/);
    r.close();
  });

  it('refuses to start without a backup unless accepted; the gate reads lastOk', () => {
    expect(() => openProfileState(tmp(), 'acme', { env: embedded({ DOP_STORE_RECORD_NO_BACKUP: '' }), ...quiet })).toThrow(/no backup of its own/);
    const now = 10 * 3_600_000;
    expect(backupGate({ lastBackup: { ok: true, at: now - 30 * 60_000, target: 'x' } }, {}, now)).toMatchObject({ ok: true, lastOkAt: now - 30 * 60_000 });
    expect(backupGate({ lastBackup: { ok: false, at: now - 60_000, lastOkAt: now - 90 * 60_000 } }, {}, now)).toMatchObject({ ok: true, lastOkAt: now - 90 * 60_000 });
    expect(backupGate({ lastBackup: { ok: false, at: now - 60_000, lastOkAt: now - 3 * 3_600_000 } }, {}, now)).toMatchObject({ ok: true, lastOkAt: now - 3 * 3_600_000 });
    expect(backupGate({ lastBackup: { ok: false, at: now - 60_000, lastOkAt: now - 60 * 3_600_000 } }, {}, now + 60 * 3_600_000)).toMatchObject({ ok: false, why: expect.stringMatching(/5 days old/) });
    expect(backupGate({}, {}, now)).toMatchObject({ ok: false, why: expect.stringMatching(/no successful backup/) });
    expect(backupGate({}, { DOP_STORE_RECORD_NO_BACKUP: 'accept' }, now)).toMatchObject({ ok: true, accepted: true });
    expect(backupGate({ lastBackup: { ok: true, at: now - 5 * 3_600_000 } }, { DOP_STORE_BACKUP_PERIOD_MS: String(3 * 3_600_000) }, now)).toMatchObject({ ok: true });
  });

  it('resolved findings: reopen on the next upsert, a filed one keeps its status, a resolved one can be closed', () => {
    const s = open(tmp());
    const f = (key: string) => s.upsertFinding({ workspace: 'w', key, kind: 'alert', title: key, figure: 2, data: { state: 'firing' }, proposal: 'look', hours: null }).finding;
    const a = f('a');
    expect(s.resolveFinding(a.id, { state: 'resolved' })).toMatchObject({ status: 'resolved', data: { state: 'resolved' } });
    expect(s.listFindings({ workspace: 'w', status: 'resolved' }).map((x) => x.key)).toEqual(['a']);
    expect(s.upsertFinding({ workspace: 'w', key: 'a', kind: 'alert', title: 'a', figure: 2, data: { state: 'firing' }, proposal: 'look', hours: null })).toMatchObject({ change: 'reopened', finding: { id: a.id, status: 'open' } });
    const b = f('b');
    s.ticketFinding(b.id, 'OPS-1');
    expect(s.resolveFinding(b.id, { state: 'resolved' })).toMatchObject({ status: 'ticketed', data: { state: 'resolved' } });
    s.resolveFinding(a.id, { state: 'resolved' });
    s.closeFinding(a.id);
    s.closeFinding(b.id);
    expect(s.listFindings({ workspace: 'w' }).map((x) => x.key)).toEqual(['b']);
    s.close();
  });

  it('what a chat is about: one conversation per person and context, unread answers', () => {
    const s = open(tmp());
    const m = s.addChatMessage({ workspace: 'w', chat: 't1', by: 'anna', role: 'person', text: 'why blocked?' });
    s.setChatContext('w', 't1', 'anna', 'task:OPS-1');
    s.markChatSeen('w', 't1', m.id);
    s.setChatContext('w', 't1', 'anna', 'task:OPS-2');
    expect(s.chatContext('w', 't1')).toBe('task:OPS-1');
    expect(s.chatAbout('w', 'anna', 'task:OPS-1')).toBe('t1');
    expect(s.chatAbout('w', 'ben', 'task:OPS-1')).toBeUndefined();
    s.setChatContext('w', 't2', 'anna', 'task:OPS-1');   // taken by t1: refused (the unique index)
    expect(s.chatContext('w', 't2')).toBeUndefined();
    s.setChatContext('w', 'q1', 'anna', 'question');
    s.setChatContext('w', 'q2', 'anna', 'question');
    expect(s.chatContext('w', 'q2')).toBe('question');
    const a = s.addChatMessage({ workspace: 'w', chat: 't1', by: 'anna', role: 'agent', text: 'an approval waits' });
    expect(s.listChats('w', 'anna').find((c) => c.id === 't1')).toMatchObject({ context: 'task:OPS-1', unread: 1, title: 'why blocked?' });
    s.markChatSeen('w', 't1', a.id);
    s.markChatSeen('w', 't1', m.id);
    expect(s.listChats('w', 'anna').find((c) => c.id === 't1')).toMatchObject({ unread: 0 });
    expect(s.moveChat('w', 'q1', 'anna', 'task:OPS-9')).toBe(true);
    expect(s.moveChat('w', 'q2', 'anna', 'task:OPS-9')).toBe(false);
    s.close();
  });

  it('the outbox: drafted once, one claim wins, sent or discarded, never both', () => {
    let now = 1000;
    const s = open(tmp(), {}, () => now);
    const input = { workspace: 'w', once: 'OPS-1:report:7', target: 'jira', where: { via: 'comment' as const, source: 'jira:j', label: 'OPS-1' }, kind: 'summary' as const, task: 'OPS-1', facts: { summary: 'done' }, text: 'Done.', lang: 'en', source: 'template' as const, author: 'reporter' };
    const a = s.addOutbox(input);
    expect(a.created).toBe(true);
    expect(s.addOutbox({ ...input, text: 'other' })).toMatchObject({ created: false, draft: { id: a.draft.id, text: 'Done.' } });
    expect(s.setOutboxText(a.draft.id, { text: 'Done, thanks.', source: 'person', versions: [{ text: 'Done.', by: 'core', source: 'template', at: 1000 }] })).toMatchObject({ text: 'Done, thanks.', source: 'person' });
    // facts change only when given (a question asked again updates its open draft)
    expect(s.getOutbox(a.draft.id)!.facts).toEqual({ summary: 'done' });
    expect(s.setOutboxText(a.draft.id, { text: 'Done, thanks.', source: 'person', versions: [{ text: 'Done.', by: 'core', source: 'template', at: 1000 }], facts: { summary: 'done again' } })!.facts).toEqual({ summary: 'done again' });
    expect(s.claimOutbox(a.draft.id)).toBe(true);
    expect(s.claimOutbox(a.draft.id)).toBe(false);
    expect(s.settleOutbox(a.draft.id, { status: 'discarded', by: 'ann' })).toBeUndefined();
    expect(s.settleOutbox(a.draft.id, { status: 'draft', error: 'Jira 503' })).toMatchObject({ status: 'draft', error: 'Jira 503' });
    expect(s.claimOutbox(a.draft.id)).toBe(true);
    now += 11 * 60_000;
    expect(s.claimOutbox(a.draft.id)).toBe(true);
    expect(s.settleOutbox(a.draft.id, { status: 'sent', by: 'ann', text: 'Done, thanks.' })).toMatchObject({ status: 'sent', sentBy: 'ann', sentAt: now });
    expect(s.claimOutbox(a.draft.id)).toBe(false);
    s.close();
  });
});

// ---------------------------------------------------------------- the record is the rows layout: export-sqlite gives SQLite's file
/** Many writes of every area, at fixed times: the same calls on SQLite and on the record must leave the same rows. */
export function scenario(s: StateStore, clock: Clock, tag: string): void {
  const step = () => { clock.t += 1000; };
  s.markSeen('jira', `${tag}:c1`, 50_000); step();
  s.markPosted(`${tag}:post`); step();
  s.upsertTask({ key: `${tag}-1`, workspace: 'acme', title: 'resize', state: 'Planned', requester: 'anna', pins: { a: '1' } }); step();
  s.upsertTask({ key: `${tag}-2`, workspace: 'acme', title: 'other', state: 'New' }); step();
  s.setTaskState(`${tag}-1`, 'Executing'); step();
  s.taskTimeMove(`${tag}-1`, 'Planned', 'Executing'); step();
  s.setTaskEstimate(`${tag}-1`, { minutes: 5 } as never, 'db'); step();
  const p = s.addPlan(`${tag}-1`, [{ id: 's1', tier: 'W0', title: 'a' } as never, { id: 's2', tier: 'W1', title: 'b' } as never]); step();
  s.setStep({ task: `${tag}-1`, step: 's1', planVersion: p.version, tier: 'W0', state: 'done', result: { ok: 1 } }); step();
  s.approve({ task: `${tag}-1`, step: 's2', planVersion: p.version, decision: 'approved', by: 'ben', comment: 'go' }); step();
  const c = s.claimStep(`${tag}-1/s2`, 'w1', 60_000); step();
  s.completeStep(`${tag}-1/s2`, 'w1', c.fence, true, { pr: 1 }); step();
  s.addDeny(`${tag}:deny`, 'no'); step();
  for (let i = 0; i < 3; i++) { s.audit({ actor: 'core', kind: 'k', task: `${tag}-1`, data: { i, f: 1.5 } }); step(); }
  s.takeQuota(`${tag}:q`, 1, 10, 0.5); step();
  s.tagTask(`${tag}-1`, 'db'); step();
  s.setCheckpoint(`${tag}-1`, '/x', 'h', 10_000); step();
  s.addSpend(`${tag}-1`, 0.1); s.addSpend(`${tag}-1`, 0.2); step();
  const w = s.addWatch({ task: `${tag}-1`, kind: 'http', spec: { u: 1 }, deadline: clock.t + 100_000 }); step();
  s.updateWatch(w.id, { attempt: true, result: { r: 1 } }); step();
  const l = s.addLease({ task: `${tag}-1`, workspace: 'acme', credential: 'c', type: 'pg', expires: clock.t + 5000 }); step();
  s.endLease(l.id, 'revoked', 'n'); step();
  const ask = s.addAsk({ workspace: 'acme', channel: 'C1', thread: `${tag}t`, ts: '1', user: 'u', groups: ['g'], text: 'hi' }).ask; step();
  s.addAsk({ workspace: 'acme', channel: 'C1', thread: `${tag}t`, ts: '2', user: 'u', groups: ['g'], text: 'hi again' }); step();
  s.setAskDraft(ask.id, { text: 'd' } as never); step();
  const f = s.upsertFinding({ workspace: 'acme', key: `${tag}:f`, kind: 'alert', title: 'f', figure: 3, data: { a: 1 }, proposal: 'p', hours: 2.5 }).finding; step();
  s.upsertFinding({ workspace: 'acme', key: `${tag}:f`, kind: 'alert', title: 'f2', figure: 4, data: { a: 2 }, proposal: 'p', hours: null }); step();
  s.dismissFinding(f.id, 'anna'); step();
  s.muteFinding({ workspace: 'acme', key: `${tag}:m`, reason: 'r', by: 'b', at: clock.t, until: null, mode: 'forever' } as never); step();
  s.setFindingLink('acme', `${tag}:f`, 'b', { ticket: 'T-1', state: 'open' } as never); step();
  const m = s.addChatMessage({ workspace: 'acme', chat: `${tag}c`, by: 'anna', role: 'person', text: 'q', data: { x: 1 } }); step();
  s.setChatContext('acme', `${tag}c`, 'anna', `task:${tag}-1`); s.markChatSeen('acme', `${tag}c`, m.id); step();
  s.setChatTags('acme', `${tag}c`, { text: ['a'] }); step();
  s.putMachineReport({ workspace: 'acme', source: 'skt', node: 'n1', report: { a: 1 }, improvement: 0.25, events: [{ at: clock.t, reason: 'r', message: 'm' }, { at: clock.t, reason: 'r', message: 'm' }] }); step();
  const d = s.addDecision({ workspace: 'acme', once: `${tag}d`, title: 't', question: 'q', options: [{ id: 'a', label: 'A' }], allowText: true, urgency: 'normal', answerers: ['anna'], createdBy: 'bot', tags: ['x'] } as never).decision; step();
  s.answerDecision(d.id, { by: 'anna', option: 'a' }); step();
  s.answerDecision(d.id, { by: 'anna', text: 'changed' }, { change: true }); step();
  const wi = s.addWork({ workspace: 'acme', key: `${tag}w`, title: 'w', links: [{ kind: 'pr', url: 'u', label: 'l' }], status: 'running', createdBy: 'bot', progress: 'p' } as never).item; step();
  s.updateWork(wi.id, { by: 'bot', status: 'done', progress: 'fin' } as never); step();
  s.appendWorkLog(wi.id, [{ at: clock.t, stream: 'out', text: 'line 1' }, { at: clock.t, stream: 'err', text: 'line 2' }, { at: clock.t, stream: 'out', text: 'line 3' }] as never, { lines: 2, bytes: 1_000_000 }); step();
  s.addWorkMessage(wi.id, 'anna', 'hello'); step();
  const o = s.addOutbox({ workspace: 'acme', once: `${tag}o`, target: 'jira', where: { via: 'comment', source: 'j', label: 'L' }, kind: 'summary', task: `${tag}-1`, facts: { a: 1 }, text: 'x', lang: 'en', source: 'template', author: 'r' } as never).draft; step();
  s.claimOutbox(o.id); s.settleOutbox(o.id, { status: 'sent', by: 'a', text: 'x' }); step();
  for (let i = 0; i < 4; i++) { s.appendSession({ task: `${tag}-1`, workspace: 'acme', kind: i === 0 ? 'step' : 'out', step: 's1', text: 'x'.repeat(40), ...(i === 0 ? { data: { phase: 'start', agent: 'claude' } } : { stream: 'stdout' }) } as never, { maxBytes: 100 }); step(); }
  s.endSession(`${tag}-1`, 'ok'); step();
  for (let i = 0; i < 3; i++) { s.addPollerRun({ component: `${tag}:jira`, ok: i !== 1, ms: 12.4, read: 3, byCode: 1, ...(i === 1 ? { error: 'x' } : {}) } as never); step(); }
  s.reopenPlanStep(`${tag}-1/s2`); step();
  s.withdrawApproval(`${tag}-1`, 's2', p.version); step();
  s.removeDeny(`${tag}:deny`); step();
  clock.t += 200_000;
  s.sweep();
}

describe.skipIf(!ADDON)('the record is the rows layout of the double write', () => {
  it('the copy of the double write is read as the record; writes on both leave the same rows; export-sqlite gives them back', async () => {
    const dir = tmp();
    const clock = { t: 1_700_000_000_000 };
    // 1. SQLite with the parts rows of the double write: the copy in <profile>/kurwa
    const dual = new SqliteStateStore(join(dir, 'acme', 'state.db'), { env: { DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: 'rows', DOP_KURWA_ADDON: ADDON! }, now: () => clock.t, ...quiet });
    scenario(dual, clock, 'A');
    dual.close();
    // a plain copy of the file goes on with SQLite alone (the double write off: its triggers removed)
    const sqlDir = tmp();
    cpSync(join(dir, 'acme', 'state.db'), join(sqlDir, 'state.db'));
    const before = rowsDigest(openSqlite(join(dir, 'acme', 'state.db')));
    // 2. the record mode reads that copy
    const clock2 = { t: clock.t };
    const rec = openProfileState(dir, 'acme', { env: embedded(), now: () => clock2.t, ...quiet }) as RecordStateStore;
    const sql = new SqliteStateStore(join(sqlDir, 'state.db'), { env: {}, now: () => clock2.t });
    for (const [a, b] of [[rec, sql]] as const) {
      expect(a.listTasks({ workspace: 'acme' })).toEqual(b.listTasks({ workspace: 'acme' }));
      expect(a.auditTail(10)).toEqual(b.auditTail(10));
      expect(a.verifyAudit()).toEqual(b.verifyAudit());
      expect(a.listFindings({ workspace: 'acme' })).toEqual(b.listFindings({ workspace: 'acme' }));
      expect(a.sessionEvents('A-1')).toEqual(b.sessionEvents('A-1'));
      expect(a.workLog(1)).toEqual(b.workLog(1));
      expect(a.pollerRuns('A:jira')).toEqual(b.pollerRuns('A:jira'));
      expect(a.spent('A-1')).toEqual(b.spent('A-1'));
    }
    const kv = rec.profile.kv as KurwaStore;
    const out1 = join(tmp(), 'export1.db');
    await exportRows(kv, 'row', out1);
    expect(rowsDigest(openSqlite(out1))).toEqual(before);
    // 3. the same calls on both
    scenario(rec, clock2, 'B');
    rec.close();
    const clockS = { t: clock.t };
    const sql2 = new SqliteStateStore(join(sqlDir, 'state.db'), { env: {}, now: () => clockS.t });
    scenario(sql2, clockS, 'B');
    sql2.close();
    sql.close();
    const recAgain = RecordProfile.open(join(dir, 'acme'), embedded(), { readOnly: true });
    const out2 = join(tmp(), 'export2.db');
    await exportRows(recAgain.kv, 'row', out2);
    recAgain.release();
    expect(rowsDigest(openSqlite(out2))).toEqual(rowsDigest(openSqlite(join(sqlDir, 'state.db'))));
  }, 60_000);
});

