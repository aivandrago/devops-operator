import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { KnowledgeError, STATE_SCHEMA, SqliteStateStore, ftsQuery, openWorkspaceState } from '../src/index.js';

const person = { kind: 'person' as const, by: 'anna' };

describe('knowledge store (migration 16)', () => {
  it('a file of the version before gets the knowledge tables, and its other data stays', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-know-')), 'state.db');
    const s0 = new SqliteStateStore(file);
    s0.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 't', state: 'New' });
    s0.close();
    const raw = new DatabaseSync(file);
    raw.exec(`DROP TABLE knowledge_facts; DROP TABLE knowledge_facts_hist; DROP TABLE knowledge_chunks; DROP TABLE knowledge_files; DROP TABLE knowledge_repos;
      DROP TABLE knowledge_facts_fts; DROP TABLE knowledge_chunks_fts; PRAGMA user_version = 17;`);
    raw.close();
    const s = new SqliteStateStore(file);
    expect(Number((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(STATE_SCHEMA);   // and on to 17 (sessions)
    expect(s.getTask('OPS-1')?.title).toBe('t');
    const k = s.knowledge('acme');
    expect(k.addFact({ node: 'service:billing', text: 'Billing deploys only through Argo CD', status: 'confirmed', source: person }).status).toBe('confirmed');
    s.close();
  });

  it('facts: people confirm at once, agents propose; exact duplicates refused; edits and decisions keep history; search by BM25 within nodes', () => {
    const s = openWorkspaceState(mkdtempSync(join(tmpdir(), 'dop-know-')), 'acme');
    const k = s.knowledge('acme');
    const a = k.addFact({ node: 'service:billing', text: 'Billing database restarts need the payments team on call', status: 'confirmed', source: person, always: true });
    expect(() => k.addFact({ node: 'service:billing', text: '  billing database restarts   need the payments team on call ', status: 'proposed', source: { kind: 'agent', by: 'task-default', task: 'OPS-1' } }))
      .toThrow(KnowledgeError);
    // the same text on another node is another fact
    const other = k.addFact({ node: 'service:shop', text: 'Billing database restarts need the payments team on call', status: 'confirmed', source: person });
    const p = k.addFact({ node: 'service:billing', text: 'Billing database restarts take 4 minutes', status: 'proposed', source: { kind: 'agent', by: 'task-default', task: 'OPS-1' }, replaces: a.id });
    expect(p.status).toBe('proposed');
    expect(k.similar('service:billing', p.text).map((x) => x.fact.id)).toEqual([a.id]);
    // a proposal is not searchable until confirmed
    expect(k.search({ text: 'restarts minutes', nodes: ['service:billing'], limit: 5 }).map((h) => h.id)).toEqual([a.id]);
    k.decideFact(p.id, 'confirmed', 'ben');
    expect(k.getFact(a.id)!.status).toBe('retired');   // replaced
    expect(k.history(a.id).map((x) => x.action)).toEqual(['added', `replaced by #${p.id}`]);
    const hits = k.search({ text: 'how long does a billing database restart take', nodes: ['service:billing'], limit: 5 });
    expect(hits.map((h) => h.id)).toEqual([p.id]);
    // never outside the nodes asked for
    expect(k.search({ text: 'billing database restart', nodes: ['service:other'], limit: 5 })).toEqual([]);
    expect(k.search({ text: 'billing database restart', nodes: ['service:shop'], limit: 5 }).map((h) => h.id)).toEqual([other.id]);
    k.updateFact(p.id, { text: 'Billing database restarts take about 4 minutes', always: true }, 'anna');
    expect(k.alwaysOn(['service:billing']).map((f) => f.text)).toEqual(['Billing database restarts take about 4 minutes']);
    expect(k.history(p.id).map((x) => x.action)).toEqual(['proposed', 'confirmed', 'edited']);
    k.markRead('fact', [p.id]);
    expect(k.getFact(p.id)!.reads).toBe(1);
    // expired facts are hidden from search and from always-on, kept in the store
    const old = k.addFact({ node: 'org:acme', text: 'Freeze until the audit ends', status: 'confirmed', source: person, always: true, expires: Date.now() - 1000 });
    expect(k.alwaysOn(['org:acme'])).toEqual([]);
    expect(k.getFact(old.id)).toBeDefined();
    expect(() => k.addFact({ node: 'nowhere', text: 'x', status: 'confirmed', source: person })).toThrow(/not a node/);
    s.close();
  });

  it('knowledge never crosses profiles: each profile has its own file and the workspace is checked on every row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-know-'));
    const a = openWorkspaceState(dir, 'acme');
    const b = openWorkspaceState(dir, 'globex');
    a.knowledge('acme').addFact({ node: 'org:acme', text: 'Acme runs on three regions', status: 'confirmed', source: person });
    expect(b.knowledge('globex').search({ text: 'regions', nodes: ['org:acme'], limit: 5 })).toEqual([]);
    expect(b.knowledge('globex').listFacts()).toEqual([]);
    // even in one file, another workspace's rows are not read
    expect(a.knowledge('globex').listFacts()).toEqual([]);
    a.close(); b.close();
  });

  it('document chunks: replaced per file, counted per node, searched with their heading', () => {
    const s = openWorkspaceState(mkdtempSync(join(tmpdir(), 'dop-know-')), 'acme');
    const k = s.knowledge('acme');
    k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 'a1', commit: 'c1', bytes: 100, chunks: [{ heading: 'Runbook > Restart', text: 'Scale the deployment to zero, then back to two replicas.' }, { heading: 'Runbook > Alerts', text: 'The latency alert fires above 300 ms.' }] });
    expect(k.files('billing', 'gitea:acme/billing').get('docs/runbook.md')).toMatchObject({ sha: 'a1', chunks: 2 });
    expect(k.search({ text: 'restart replicas', nodes: ['service:billing'], limit: 3 })[0]).toMatchObject({ kind: 'chunk', heading: 'Runbook > Restart', path: 'docs/runbook.md' });
    k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 'a2', commit: 'c2', bytes: 50, chunks: [{ heading: 'Runbook', text: 'Ask the payments team first.' }] });
    expect(k.chunks({ service: 'billing' }).map((c) => c.text)).toEqual(['Ask the payments team first.']);
    expect(k.search({ text: 'replicas', nodes: ['service:billing'], limit: 3 })).toEqual([]);
    expect(k.counts()['service:billing']).toEqual({ confirmed: 0, proposed: 0, chunks: 1 });
    k.dropRepo('billing', 'gitea:acme/billing');
    expect(k.chunks()).toEqual([]);
    s.close();
  });

  it('a query is built from words only: FTS syntax in ticket text cannot break it', () => {
    expect(ftsQuery('restart "billing" NEAR(a b) -- OR *')).toBe('"restart" OR "billing" OR "near"');
    expect(ftsQuery('!!')).toBe('');
    // split where FTS5's tokenizer splits: two words, as they are two terms in the index
    expect(ftsQuery('add a runbook_url')).toBe('"add" OR "runbook" OR "url"');
  });
});
