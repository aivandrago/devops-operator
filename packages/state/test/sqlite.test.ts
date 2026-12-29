import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { STATE_SCHEMA, SqliteStateStore, openWorkspaceState } from '../src/index.js';
import { stateStoreContract } from './contract.js';

stateStoreContract('sqlite :memory:', (clock) => new SqliteStateStore(':memory:', { now: () => clock.t }));

describe('sqlite specifics', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'dop-state-'));

  it('one file per workspace, WAL, FULL sync, foreign keys', () => {
    const dir = tmp();
    const s = openWorkspaceState(dir, 'acme');
    expect(existsSync(join(dir, 'acme', 'state.db'))).toBe(true);
    const pragma = (p: string) => Object.values(s.db.prepare(`PRAGMA ${p}`).get() as object)[0];
    expect(pragma('journal_mode')).toBe('wal');
    expect(pragma('synchronous')).toBe(2);
    expect(pragma('foreign_keys')).toBe(1);
    s.close();
    expect(() => openWorkspaceState(dir, '../etc')).toThrow(/bad workspace/);
  });

  it('survives a reopen (migrations are idempotent)', () => {
    const file = join(tmp(), 'state.db');
    const a = new SqliteStateStore(file);
    a.markSeen('jira', 'x');
    a.audit({ actor: 'core', kind: 'start' });
    a.close();
    const b = new SqliteStateStore(file);
    expect(b.markSeen('jira', 'x')).toBe(false);
    expect(b.verifyAudit().ok).toBe(true);
    b.close();
  });

  it('a work item reads back its own key (stored after a NUL, which some Node versions stop a text value at)', () => {
    const s = new SqliteStateStore(':memory:');
    const d = { workspace: 'w', title: 'T', links: [], status: 'running', createdBy: 'mcp:helper', key: 'release-1' } as const;
    const a = s.addWork(d);
    expect(a).toMatchObject({ created: true, item: { key: 'release-1' } });
    expect(s.addWork(d)).toMatchObject({ created: false, item: { id: a.item.id, key: 'release-1' } });
    expect(s.getWork(a.item.id)?.key).toBe('release-1');
    expect(s.findWork('w', 'mcp:helper', 'release-1')?.key).toBe('release-1');
    expect(s.listWork({ workspace: 'w' }).map((w) => w.key)).toEqual(['release-1']);
    expect(s.updateWork(a.item.id, { status: 'done', by: 'mcp:helper' })?.key).toBe('release-1');
    s.close();
  });

  it('audit rows cannot be updated or deleted through SQL', () => {
    const s = new SqliteStateStore(':memory:');
    s.audit({ actor: 'core', kind: 'x' });
    expect(() => s.db.exec(`UPDATE audit SET actor = 'evil'`)).toThrow(/append-only/);
    expect(() => s.db.exec('DELETE FROM audit')).toThrow(/append-only/);
  });

  it('detects tampering done behind the triggers', () => {
    const file = join(tmp(), 'state.db');
    const s = new SqliteStateStore(file);
    for (let i = 1; i <= 4; i++) s.audit({ task: 'PLAT-1', actor: 'core', kind: 'decision', data: { verdict: 'ask', i } });
    s.close();

    // an attacker with file access drops the triggers and edits a row
    const raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete;');
    raw.exec(`UPDATE audit SET data = '{"i":2,"verdict":"allow"}' WHERE seq = 2`);
    raw.close();
    const t = new SqliteStateStore(file);
    expect(t.verifyAudit()).toMatchObject({ ok: false, brokenAt: 2, reason: expect.stringContaining('hash') });
    t.close();

    // a deleted row is found too
    const raw2 = new DatabaseSync(file);
    raw2.exec('DELETE FROM audit WHERE seq = 3');
    raw2.close();
    const u = new SqliteStateStore(file);
    expect(u.verifyAudit()).toMatchObject({ ok: false, brokenAt: 2 });
    u.close();
  });

  it('detects a deleted row in an otherwise valid chain', () => {
    const file = join(tmp(), 'state.db');
    const s = new SqliteStateStore(file);
    for (let i = 1; i <= 3; i++) s.audit({ actor: 'core', kind: 'k', data: { i } });
    s.close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER audit_no_delete; DELETE FROM audit WHERE seq = 2;');
    raw.close();
    const t = new SqliteStateStore(file);
    expect(t.verifyAudit()).toMatchObject({ ok: false, brokenAt: 3, reason: 'missing row 2' });
    t.close();
  });

  it('backup writes a consistent copy', () => {
    const dir = tmp();
    const s = new SqliteStateStore(join(dir, 'state.db'));
    s.audit({ actor: 'core', kind: 'k' });
    s.backup(join(dir, 'backup', 'state-copy.db'));
    s.close();
    const b = new SqliteStateStore(join(dir, 'backup', 'state-copy.db'));
    expect(b.verifyAudit()).toEqual({ ok: true, rows: 1 });
    b.close();
  });

  it('a claim race between two connections has exactly one winner', () => {
    const file = join(tmp(), 'state.db');
    const a = new SqliteStateStore(file);
    const b = new SqliteStateStore(file);
    const results = [a.claimStep('PLAT-1/apply', 'wa', 60_000), b.claimStep('PLAT-1/apply', 'wb', 60_000)];
    expect(results.filter((r) => r.won)).toHaveLength(1);
    a.close();
    b.close();
  });
});

describe('resolved findings', () => {
  it('an open one becomes resolved and reopens on the next upsert; a filed one keeps its status; a resolved one can be closed', () => {
    const s = new SqliteStateStore(':memory:');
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
    expect(() => s.db.exec("UPDATE findings SET status = 'gone'")).toThrow();
  });

  it('a state file of the version before keeps its findings', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-state-')), 'state.db');
    new SqliteStateStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec(`DROP TABLE findings;
      CREATE TABLE findings (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        figure REAL NOT NULL, data TEXT NOT NULL, proposal TEXT NOT NULL, hours REAL, first INTEGER NOT NULL, last INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('open','dismissed','ticketed')), dismissed_at INTEGER, dismissed_by TEXT, dismissed_figure REAL, ticket TEXT, ticket_url TEXT,
        filing TEXT, filing_at INTEGER, ticket_by TEXT,
        UNIQUE (workspace, key));
      INSERT INTO findings (workspace, key, kind, title, figure, data, proposal, hours, first, last, seen, status, ticket, ticket_url, ticket_by)
        VALUES ('w', 'k', 'source', 't', 1, '{}', 'p', NULL, 1, 2, 3, 'ticketed', 'OPS-2', 'https://tracker.example.com/OPS-2', 'auto');
      INSERT INTO findings (workspace, key, kind, title, figure, data, proposal, hours, first, last, seen, status, filing, filing_at)
        VALUES ('w', 'f', 'bottleneck', 't', 1, '{}', 'p', NULL, 1, 2, 1, 'open', 'core-1234', 5);
      PRAGMA user_version = 12;`);
    raw.close();
    // the file is at user_version 12 (migrations up to the one numbered 10, poller_day); the rebuild (numbered 11, the
    // 13th) keeps the columns of 8 (ticket_url) and 9 (filing, filing_at, ticket_by); then 12 (poller_hour, poller_run, the 14th)
    // and 13 (chat_about, the 15th), 14 (chat_tags, the 16th), 15 (outbox, the 17th), 16 (knowledge, the 18th), 17 (sessions, the 19th)
    const s = new SqliteStateStore(file);
    expect(Number((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(STATE_SCHEMA);
    expect(s.listFindings({ workspace: 'w' }).find((x) => x.key === 'k')).toMatchObject({ seen: 3, status: 'ticketed', ticket: 'OPS-2', ticketUrl: 'https://tracker.example.com/OPS-2', ticketBy: 'auto' });
    expect(s.listFindings({ workspace: 'w' }).find((x) => x.key === 'f')).toMatchObject({ status: 'open', filing: { by: 'core-1234', at: 5 } });
    expect(s.claimFindingTicket(s.listFindings({ workspace: 'w' }).find((x) => x.key === 'f')!.id, 'core-other')).toBe(false);   // still taken
    s.close();
  });
});

describe('what a chat is about', () => {
  it('one conversation per person and context, any number of questions; unread answers; a chat made before is a read question', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-state-')), 'state.db');
    new SqliteStateStore(file).close();
    const raw = new DatabaseSync(file);
    // a file of the version before (14): a chat without a context
    raw.exec(`DROP TABLE chat_about; PRAGMA user_version = 14;
      INSERT INTO chat (workspace, chat, by, role, at, text) VALUES ('w', 'old', 'anna', 'person', 1, 'old question'), ('w', 'old', 'anna', 'agent', 2, 'old answer');`);
    raw.close();
    const s = new SqliteStateStore(file);
    expect(Number((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(STATE_SCHEMA);
    expect(s.listChats('w', 'anna')).toEqual([{ id: 'old', title: 'old question', at: 2, context: 'question', unread: 0 }]);
    const m = s.addChatMessage({ workspace: 'w', chat: 't1', by: 'anna', role: 'person', text: 'why blocked?' });
    s.setChatContext('w', 't1', 'anna', 'task:OPS-1');
    s.markChatSeen('w', 't1', m.id);
    s.setChatContext('w', 't1', 'anna', 'task:OPS-2');   // a conversation keeps its first context
    expect(s.chatContext('w', 't1')).toBe('task:OPS-1');
    expect(s.chatAbout('w', 'anna', 'task:OPS-1')).toBe('t1');
    expect(s.chatAbout('w', 'ben', 'task:OPS-1')).toBeUndefined();
    expect(() => s.db.prepare("INSERT INTO chat_about (workspace, chat, by, context) VALUES ('w', 't2', 'anna', 'task:OPS-1')").run()).toThrow();
    s.setChatContext('w', 'q1', 'anna', 'question');
    s.setChatContext('w', 'q2', 'anna', 'question');
    expect(s.chatContext('w', 'q2')).toBe('question');
    const a = s.addChatMessage({ workspace: 'w', chat: 't1', by: 'anna', role: 'agent', text: 'an approval waits' });
    expect(s.listChats('w', 'anna').find((c) => c.id === 't1')).toMatchObject({ context: 'task:OPS-1', unread: 1 });
    s.markChatSeen('w', 't1', a.id);
    s.markChatSeen('w', 't1', m.id);   // never back
    expect(s.listChats('w', 'anna').find((c) => c.id === 't1')).toMatchObject({ unread: 0 });
    s.close();
  });
});

describe('the outbox', () => {
  it('a once key is drafted once; one claim wins; a person sends or discards a draft, never both', () => {
    let now = 1000;
    const s = new SqliteStateStore(':memory:', { now: () => now });
    const input = { workspace: 'w', once: 'OPS-1:report:7', target: 'jira', where: { via: 'comment' as const, source: 'jira:j', label: 'OPS-1' }, kind: 'summary' as const, task: 'OPS-1', facts: { summary: 'done' }, text: 'Done.', lang: 'en', source: 'template' as const, author: 'reporter' };
    const a = s.addOutbox(input);
    expect(a.created).toBe(true);
    expect(s.addOutbox({ ...input, text: 'other' })).toMatchObject({ created: false, draft: { id: a.draft.id, text: 'Done.' } });
    expect(s.setOutboxText(a.draft.id, { text: 'Done, thanks.', source: 'person', versions: [{ text: 'Done.', by: 'core', source: 'template', at: 1000 }] })).toMatchObject({ text: 'Done, thanks.', source: 'person' });
    // facts change only when given (a question asked again updates its open draft)
    expect(s.getOutbox(a.draft.id)!.facts).toEqual({ summary: 'done' });
    expect(s.setOutboxText(a.draft.id, { text: 'Done, thanks.', source: 'person', versions: [{ text: 'Done.', by: 'core', source: 'template', at: 1000 }], facts: { summary: 'done again' } })!.facts).toEqual({ summary: 'done again' });
    expect(s.listOutbox({ workspace: 'w', status: 'draft', task: 'OPS-1' })).toHaveLength(1);
    expect(s.claimOutbox(a.draft.id)).toBe(true);
    expect(s.claimOutbox(a.draft.id)).toBe(false);
    expect(s.settleOutbox(a.draft.id, { status: 'discarded', by: 'ann' })).toBeUndefined();   // being sent: no discard
    expect(s.settleOutbox(a.draft.id, { status: 'draft', error: 'Jira 503' })).toMatchObject({ status: 'draft', error: 'Jira 503' });
    expect(s.claimOutbox(a.draft.id)).toBe(true);
    now += 11 * 60_000;
    expect(s.claimOutbox(a.draft.id)).toBe(true);   // a send a crash cut short is taken again
    expect(s.settleOutbox(a.draft.id, { status: 'sent', by: 'ann', text: 'Done, thanks.' })).toMatchObject({ status: 'sent', sentBy: 'ann', sentText: 'Done, thanks.', sentAt: now });
    expect(s.setOutboxText(a.draft.id, { text: 'x', source: 'person', versions: [] })).toBeUndefined();
    expect(s.claimOutbox(a.draft.id)).toBe(false);
    const b = s.addOutbox({ ...input, once: 'OPS-1:report:8' }).draft;
    expect(s.settleOutbox(b.id, { status: 'discarded', by: 'ann' })).toMatchObject({ status: 'discarded', discardedBy: 'ann' });
    expect(s.claimOutbox(b.id)).toBe(false);
    s.close();
  });
});
