import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  KnowledgeError, connectionStoreFor, ftsQuery, openProfileConfig, openProfileState, peopleStoreFor, RecordConfigStore, RecordConnectionStore, RecordKnowledgeStore, RecordPeopleStore,
  type ConfigStoreApi, type ConnectionStore, type KnowledgeStore, type PeopleStore,
} from '../src/index.js';
import { RecordProfile } from '../src/record-profile.js';

// The knowledge, config, people and connection stores of a profile (record-knowledge.ts, record-config.ts).
const ADDON = process.env.DOP_KURWA_ADDON;
const recEnv = () => ({ DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_KURWA_ADDON: ADDON! });
const dirs: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'dop-recknow-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

interface Side { name: string; know(ws?: string, now?: () => number): { k: KnowledgeStore; close(): void }; config(now?: () => number): { c: ConfigStoreApi; people(key: () => Buffer | undefined): PeopleStore; conns(key: (create: boolean) => Buffer | undefined): ConnectionStore; close(): void } }

const record: Side = {
  name: 'record (embedded store)',
  know(ws = 'acme', now) {
    const p = RecordProfile.open(dir(), recEnv());
    return { k: new RecordKnowledgeStore(p, ws, now ? { now } : {}), close: () => p.release() };
  },
  config(now) {
    const c = RecordConfigStore.open(dir(), recEnv(), now ? { now } : {});
    return { c, people: (key) => new RecordPeopleStore(c.profile, 'acme', key, now ? { now } : {}), conns: (key) => new RecordConnectionStore(c.profile, 'acme', key, now ? { now } : {}), close: () => c.close() };
  },
};

const person = { kind: 'person' as const, by: 'anna' };
const agent = { kind: 'agent' as const, by: 'task-default', task: 'OPS-1' };
const doc = (enabled: boolean) => ({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Source', metadata: { name: 's' }, spec: { type: 'skt', enabled } });
const origin = (ref: string) => ({ kind: 'task' as const, ref, title: ref, at: 1 });

for (const side of ADDON ? [record] : []) {
  describe(`knowledge: ${side.name}`, () => {
    it('claims: kept with the fact through every write, the end of a replaced one, and the past by the day', () => {
      let t = Date.UTC(2026, 10, 1, 12);
      const { k, close } = side.know('acme', () => t);
      const old = k.addFact({ node: 'service:billing', text: 'The billing region is eu-1', status: 'confirmed', source: { ...person, claim: { said: 'ben', from: '2026-01-10' } } });
      const on = (asOf: string) => k.search({ text: 'billing region', nodes: ['service:billing'], limit: 5, asOf }).map((h) => h.id);
      k.setClaim(old.id, (c) => ({ ...c, doubt: { at: t, why: 'the page is gone' } }), 'dop', 'in doubt: the page is gone');
      expect(k.getFact(old.id)).toMatchObject({ updated: old.updated, source: { by: 'anna', claim: { said: 'ben', from: '2026-01-10', doubt: { why: 'the page is gone' } } } });
      expect(k.search({ text: 'billing region', nodes: ['service:billing'], limit: 5 }).map((h) => h.id)).toEqual([old.id]);
      t += 3 * 86_400_000;
      const p = k.addFact({ node: 'service:billing', text: 'The billing region is eu-2', status: 'proposed', source: { ...agent, claim: { from: '2026-10-20' } }, replaces: old.id });
      expect(on('2026-10-20')).toEqual([old.id]);
      k.decideFact(p.id, 'confirmed', 'ben');
      expect(k.getFact(old.id)!.source.claim).toMatchObject({ said: 'ben', to: '2026-10-20' });
      expect([on('2026-01-09'), on('2026-10-19'), on('2026-10-20'), on('2026-11-04')]).toEqual([[], [old.id], [p.id], [p.id]]);
      const no = k.addFact({ node: 'service:billing', text: 'The billing region is moon-1', status: 'proposed', source: agent });
      k.decideFact(no.id, 'retired', 'ben');
      expect(on('2026-11-04')).toEqual([p.id]);
      expect(k.history(old.id).map((x) => x.action)).toEqual(['added', 'in doubt: the page is gone', `replaced by #${p.id}`]);
      expect(() => k.setClaim(999, (c) => c, 'dop')).toThrow(KnowledgeError);
      close();
    });

    it('facts: confirm, propose, duplicates, history, search by BM25 within nodes, expiry, reads', () => {
      const { k, close } = side.know();
      const a = k.addFact({ node: 'service:billing', text: 'Billing database restarts need the payments team on call', status: 'confirmed', source: person, always: true });
      expect(() => k.addFact({ node: 'service:billing', text: '  billing database restarts   need the payments team on call ', status: 'proposed', source: agent })).toThrow(KnowledgeError);
      const other = k.addFact({ node: 'service:shop', text: 'Billing database restarts need the payments team on call', status: 'confirmed', source: person });
      const p = k.addFact({ node: 'service:billing', text: 'Billing database restarts take 4 minutes', status: 'proposed', source: agent, replaces: a.id });
      expect(k.similar('service:billing', p.text).map((x) => x.fact.id)).toEqual([a.id]);
      // the closest by words: confirmed ones on the nodes asked, never a proposal, the same words in full
      expect(k.closeFacts(['service:billing'], 'Restarts of the billing database need the payments team').map((x) => x.fact.id)).toEqual([a.id]);
      expect(k.closeFacts(['service:billing', 'service:shop'], a.text).map((x) => [x.fact.id, x.score])).toEqual([[a.id, 1], [other.id, 1]]);
      expect(k.closeFacts(['service:other'], a.text)).toEqual([]);
      expect(k.closeFacts(['service:billing'], 'Invoices are sent on Mondays')).toEqual([]);
      expect(k.closeFacts([], a.text)).toEqual([]);
      expect(k.search({ text: 'restarts minutes', nodes: ['service:billing'], limit: 5 }).map((h) => h.id)).toEqual([a.id]);
      k.decideFact(p.id, 'confirmed', 'ben');
      expect(k.getFact(a.id)!.status).toBe('retired');
      expect(k.history(a.id).map((x) => x.action)).toEqual(['added', `replaced by #${p.id}`]);
      expect(k.search({ text: 'how long does a billing database restart take', nodes: ['service:billing'], limit: 5 }).map((h) => h.id)).toEqual([p.id]);
      expect(k.search({ text: 'billing database restart', nodes: ['service:other'], limit: 5 })).toEqual([]);
      expect(k.search({ text: 'billing database restart', nodes: ['service:shop'], limit: 5 }).map((h) => h.id)).toEqual([other.id]);
      k.updateFact(p.id, { text: 'Billing database restarts take about 4 minutes', always: true }, 'anna');
      expect(k.alwaysOn(['service:billing']).map((f) => f.text)).toEqual(['Billing database restarts take about 4 minutes']);
      expect(k.search({ text: 'about four', nodes: ['service:billing'], limit: 5 }).map((h) => h.id)).toEqual([p.id]);
      expect(k.history(p.id).map((x) => x.action)).toEqual(['proposed', 'confirmed', 'edited']);
      k.markRead('fact', [p.id]);
      expect(k.getFact(p.id)!.reads).toBe(1);
      expect(k.search({ text: 'about four', nodes: ['service:billing'], limit: 5 }).map((h) => h.id)).toEqual([p.id]);
      const old = k.addFact({ node: 'org:acme', text: 'Freeze until the audit ends', status: 'confirmed', source: person, always: true, expires: Date.now() - 1000 });
      expect(k.alwaysOn(['org:acme'])).toEqual([]);
      expect(k.search({ text: 'freeze audit', nodes: ['org:acme'], limit: 5 })).toEqual([]);
      expect(k.getFact(old.id)).toBeDefined();
      expect(k.listFacts({ status: ['confirmed'] }).map((f) => f.id)).toEqual([old.id, p.id, other.id]);
      expect(k.counts()).toEqual({ 'service:billing': { confirmed: 1, proposed: 0, chunks: 0 }, 'service:shop': { confirmed: 1, proposed: 0, chunks: 0 }, 'org:acme': { confirmed: 1, proposed: 0, chunks: 0 } });
      expect(() => k.addFact({ node: 'nowhere', text: 'x', status: 'confirmed', source: person })).toThrow(/not a node/);
      close();
    });

    it('another workspace in the same store reads nothing of this one', () => {
      const { k, close } = side.know('acme');
      k.addFact({ node: 'org:acme', text: 'Acme runs on three regions', status: 'confirmed', source: person });
      const g = (k as unknown as { profile?: RecordProfile }).profile ? new RecordKnowledgeStore((k as RecordKnowledgeStore).profile, 'globex') : undefined;
      if (g) {
        expect(g.listFacts()).toEqual([]);
        expect(g.search({ text: 'regions', nodes: ['org:acme'], limit: 5 })).toEqual([]);
        expect(g.counts()).toEqual({});
      }
      close();
    });

    it('document chunks: replaced per file, listed, counted per node, searched with their heading, touched, dropped', () => {
      const { k, close } = side.know();
      const repo = 'gitea:acme/billing';
      k.putFile({ service: 'billing', repo, path: 'docs/runbook.md', sha: 'a1', commit: 'c1', bytes: 100, chunks: [{ heading: 'Runbook > Restart', text: 'Scale the deployment to zero, then back to two replicas.' }, { heading: 'Runbook > Alerts', text: 'The latency alert fires above 300 ms.' }] });
      k.putFile({ service: 'billing', repo, path: 'docs/a.md', sha: 'b1', commit: 'c1', bytes: 10, chunks: [{ heading: 'A', text: 'Alpha text about restarts.' }] });
      k.putFile({ service: 'shop', repo: 'gitea:acme/shop', path: 'README.md', sha: 's1', commit: 'c9', bytes: 10, chunks: [{ heading: 'Shop', text: 'The shop restarts nightly.' }] });
      expect(k.files('billing', repo).get('docs/runbook.md')).toMatchObject({ sha: 'a1', chunks: 2 });
      expect(k.search({ text: 'restart replicas', nodes: ['service:billing'], limit: 3 })[0]).toMatchObject({ kind: 'chunk', heading: 'Runbook > Restart', path: 'docs/runbook.md' });
      expect(k.chunks().map((c) => `${c.repo} ${c.path} ${c.ord}`)).toEqual([`${repo} docs/a.md 0`, `${repo} docs/runbook.md 0`, `${repo} docs/runbook.md 1`, 'gitea:acme/shop README.md 0']);
      expect(k.chunks({ service: 'billing', limit: 2, offset: 1 }).map((c) => `${c.path} ${c.ord}`)).toEqual(['docs/runbook.md 0', 'docs/runbook.md 1']);
      expect(k.chunks({ path: 'README.md' }).map((c) => c.service)).toEqual(['shop']);
      k.touchFiles('billing', repo, 'c2');
      expect(k.chunks({ service: 'billing' }).map((c) => c.commit)).toEqual(['c2', 'c2', 'c2']);
      expect(k.search({ text: 'latency alert', nodes: ['service:billing'], limit: 3 })[0]).toMatchObject({ heading: 'Runbook > Alerts' });
      const id = k.chunks({ path: 'docs/a.md' })[0]!.id;
      k.markRead('chunk', [id]);
      expect(k.getChunk(id)!.reads).toBe(1);
      k.putFile({ service: 'billing', repo, path: 'docs/runbook.md', sha: 'a2', commit: 'c2', bytes: 50, chunks: [{ heading: 'Runbook', text: 'Ask the payments team first.' }] });
      expect(k.chunks({ service: 'billing', path: 'docs/runbook.md' }).map((c) => c.text)).toEqual(['Ask the payments team first.']);
      expect(k.search({ text: 'replicas', nodes: ['service:billing'], limit: 3 })).toEqual([]);
      expect(k.counts()).toEqual({ 'service:billing': { confirmed: 0, proposed: 0, chunks: 2 }, 'service:shop': { confirmed: 0, proposed: 0, chunks: 1 } });
      k.setRepo({ service: 'billing', repo, commit: 'c2', at: 5, ok: true, files: 2, chunks: 2, skipped: [{ path: 'x.bin', why: 'binary' }], errors: [] });
      k.setRepo({ service: 'billing', repo, commit: 'c3', at: 6, ok: false, files: 2, chunks: 2, skipped: [], errors: ['boom'] });
      k.setRepo({ service: 'aaa', repo: 'gitea:acme/aaa', at: 1, ok: true, files: 0, chunks: 0, skipped: [], errors: [] });
      expect(k.repos().map((r) => `${r.service} ${r.commit ?? '-'} ${r.ok} ${r.errors.join()}`)).toEqual(['aaa - true ', 'billing c3 false boom']);
      k.dropRepo('billing', repo);
      expect(k.chunks().map((c) => c.service)).toEqual(['shop']);
      expect(k.repos('billing')).toEqual([]);
      k.removeFile('shop', 'gitea:acme/shop', 'README.md');
      expect(k.chunks()).toEqual([]);
      close();
    });

    it('a team repository\'s chunks sit on their own nodes and are counted there (SPEC §5.20.4)', () => {
      const { k, close } = side.know();
      k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/a.md', sha: 'a', commit: 'c', bytes: 1, chunks: [{ heading: 'A', text: 'Billing alpha.' }] });
      k.putFile({ service: '.dop:org:platform', repo: 'gitea:acme/platform', path: '.dop/memory/m.md', sha: 'm', commit: 'c', bytes: 1, chunks: [
        { heading: 'memory', text: 'Restarts take five minutes.', node: 'org:platform' }, { heading: 'memory', text: 'The queue is SQS.', node: 'service:billing' }, { heading: 'memory', text: 'Freeze on Fridays.', node: 'org:acme' },
      ] });
      expect(k.chunks({ service: '.dop:org:platform' }).map((c) => c.node)).toEqual(['org:platform', 'service:billing', 'org:acme']);
      expect(k.search({ text: 'restarts minutes', nodes: ['org:platform'], limit: 3 })[0]).toMatchObject({ kind: 'chunk', node: 'org:platform', path: '.dop/memory/m.md' });
      expect(k.counts()).toEqual({ 'org:acme': { confirmed: 0, proposed: 0, chunks: 1 }, 'org:platform': { confirmed: 0, proposed: 0, chunks: 1 }, 'service:billing': { confirmed: 0, proposed: 0, chunks: 2 } });
      close();
    });

    it('a knowledge base: links swap with their file, relink, and internal chunks only when asked (docs/knowledge-repos.md)', () => {
      const { k, close } = side.know();
      const repo = 'gitea:acme/handbook';
      k.putFile({ service: '.kb:hb', repo, path: 'a.md', sha: 'a1', commit: 'c1', bytes: 1, chunks: [{ heading: 'A', text: 'Deploys roll out on Tuesdays.', node: 'org:platform' }],
        links: [{ target: 'b', kind: 'wiki', to: 'b.md' }, { target: 'gone.md', kind: 'md', to: '' }] });
      k.putFile({ service: '.kb:hb!internal', repo, path: 'internal/b.md', sha: 'b1', commit: 'c1', bytes: 1, chunks: [{ heading: 'B', text: 'The vault deploys key rotates on Tuesdays.', node: 'org:platform' }],
        links: [{ target: 'a', kind: 'wiki', to: 'a.md' }] });
      expect(k.links({ service: '.kb:hb', repo }).map((l) => [l.from, l.ord, l.target, l.to])).toEqual([['a.md', 0, 'b', 'b.md'], ['a.md', 1, 'gone.md', '']]);
      expect(k.links({ service: '.kb:hb!internal', repo, to: 'a.md' }).map((l) => l.from)).toEqual(['internal/b.md']);
      k.relink('.kb:hb', repo, [{ from: 'a.md', ord: 0, to: 'internal/b.md' }]);
      expect(k.links({ service: '.kb:hb', repo, from: 'a.md' }).map((l) => l.to)).toEqual(['internal/b.md', '']);
      // the file again: its links swap with its chunks (one fewer now)
      k.putFile({ service: '.kb:hb', repo, path: 'a.md', sha: 'a2', commit: 'c2', bytes: 1, chunks: [{ heading: 'A', text: 'Deploys roll out on Tuesdays.', node: 'org:platform' }], links: [{ target: 'c', kind: 'wiki', to: '' }] });
      expect(k.links({ service: '.kb:hb', repo }).map((l) => l.target)).toEqual(['c']);
      // internal: never in a search, a page of chunks or a read unless asked
      expect(k.search({ text: 'tuesdays deploys', nodes: ['org:platform'], limit: 5 }).map((h) => h.path)).toEqual(['a.md']);
      expect(k.search({ text: 'tuesdays deploys', nodes: ['org:platform'], limit: 5, internal: true }).map((h) => h.path).sort()).toEqual(['a.md', 'internal/b.md']);
      expect(k.chunks({ repo }).map((c) => c.path)).toEqual(['a.md']);
      expect(k.chunks({ service: '.kb:hb!internal' })).toEqual([]);
      expect(k.chunks({ repo, internal: true }).map((c) => c.path)).toEqual(['a.md', 'internal/b.md']);
      const id = k.chunks({ service: '.kb:hb!internal', internal: true })[0]!.id;
      expect(k.getChunk(id)).toBeUndefined();
      expect(k.getChunk(id, { internal: true })?.path).toBe('internal/b.md');
      expect(k.counts()['org:platform']!.chunks).toBe(2);
      k.removeFile('.kb:hb!internal', repo, 'internal/b.md');
      expect(k.links({ service: '.kb:hb!internal', repo })).toEqual([]);
      k.dropRepo('.kb:hb', repo);
      expect(k.links({ service: '.kb:hb', repo })).toEqual([]);
      expect(k.chunks({ repo, internal: true })).toEqual([]);
      close();
    });

    it('learned items, decisions, history; drafts; distinct pairs', () => {
      let t = 1000;
      const { k, close } = side.know('acme', () => t++);
      const a = k.upsertLearned({ kind: 'node', type: 'service', name: 'billing', title: 'Billing', node: 'service:billing', status: 'review', confidence: 0.4, source: origin('T-1'), by: 'learn', repos: [{ host: 'gitea', repo: 'acme/billing' }], evidence: ['e1'] });
      expect(a.created).toBe(true);
      const b = k.upsertLearned({ kind: 'node', type: 'service', name: 'billing', title: 'Billing', node: 'service:billing', status: 'review', confidence: 0.7, source: origin('T-2'), by: 'learn', evidence: ['e2'] });
      expect(b).toMatchObject({ created: false, item: { confidence: 0.7, evidence: ['e1', 'e2'] } });
      expect(b.item.sources.map((s) => s.ref)).toEqual(['T-1', 'T-2']);
      const e = k.upsertLearned({ kind: 'edge', type: 'edge', name: 'calls', title: 'billing calls db', node: 'service:billing', target: 'service:db', rel: 'calls', status: 'accepted', confidence: 0.9, source: origin('T-1'), by: 'learn' });
      expect(k.learnedByKey('edge:service:billing|calls|service:db')!.id).toBe(e.item.id);
      expect(k.decideLearned(a.item.id, 'anna', { to: 'accepted', title: 'Billing service' })).toMatchObject({ status: 'accepted', title: 'Billing service', version: 2, decidedBy: 'anna' });
      expect(() => k.decideLearned(a.item.id, 'anna', {})).toThrow(/already/);
      expect(k.learnedHistory(a.item.id).map((h) => h.action)).toEqual(['learned, to review', 'seen again', 'accepted']);
      expect(k.listLearned({ kind: 'edge' }).map((x) => x.id)).toEqual([e.item.id]);
      expect(k.listLearned({ status: ['accepted'] }).map((x) => x.id)).toEqual([e.item.id, a.item.id]);
      expect(k.listLearned({ since: 1_000_000 })).toEqual([]);
      k.setDraft('F1', { text: 'x' });
      k.setDraft('F1', { text: 'y' });
      k.setDraft('L2', [1, 2]);
      expect(k.getDraft('F1')!.draft).toEqual({ text: 'y' });
      expect([...k.drafts().keys()].sort()).toEqual(['F1', 'L2']);
      // drafts() parses each draft once while its text stays the same: a change and a drop are seen at once, and the
      // shared copy is frozen in the tests (a caller that changes one fails)
      const d1 = k.drafts<{ text: string }>().get('F1')!.draft;
      if (side.name.startsWith('record')) {
        expect(k.drafts<{ text: string }>().get('F1')!.draft).toBe(d1);
        expect(() => { (d1 as { text: string }).text = 'z'; }).toThrow();
      }
      k.setDraft('F1', { text: 'w' });
      expect(k.drafts<{ text: string }>().get('F1')!.draft).toEqual({ text: 'w' });
      k.dropDraft('F1');
      expect([...k.drafts().keys()]).toEqual(['L2']);
      expect(k.getDraft('F1')).toBeUndefined();
      k.markDistinct('F2', 'F1', 'anna');
      k.markDistinct('F1', 'F2', 'anna');
      expect([...k.distinctPairs()]).toEqual(['F1|F2']);
      k.unmarkDistinct('F2', 'F1');
      expect(k.distinctPairs().size).toBe(0);
      close();
    });

    it('combine (merge facts, merge nodes with their links), undo, snapshots and restore', () => {
      const { k, close } = side.know();
      const f1 = k.addFact({ node: 'service:billing', text: 'Billing deploys with Argo CD', status: 'proposed', source: agent });
      const f2 = k.addFact({ node: 'service:billing', text: 'Billing is deployed by Argo', status: 'proposed', source: agent });
      const c = k.combine({ action: 'merge', keep: `F${f1.id}`, items: [`F${f2.id}`], text: 'Billing deploys only through Argo CD', by: 'anna' });
      expect(k.getFact(f1.id)).toMatchObject({ status: 'confirmed', text: 'Billing deploys only through Argo CD' });
      expect(k.getFact(f2.id)!.status).toBe('retired');
      expect(k.search({ text: 'only through argo', nodes: ['service:billing'], limit: 3 }).map((h) => h.id)).toEqual([f1.id]);
      expect(k.listCombines().map((x) => x.id)).toEqual([c.id]);
      k.undoCombine(c.id, 'anna');
      expect(k.getFact(f1.id)).toMatchObject({ status: 'proposed', text: 'Billing deploys with Argo CD' });
      expect(k.getFact(f2.id)!.status).toBe('proposed');
      expect(k.getCombine(c.id)!.undoneBy).toBe('anna');
      expect(() => k.undoCombine(c.id, 'anna')).toThrow(/undone already/);
      expect(k.history(f1.id).map((h) => h.action)).toEqual(['proposed', `merged F${f2.id}`, `undone: merge #${c.id}`]);

      const n1 = k.upsertLearned({ kind: 'node', type: 'service', name: 'pay', title: 'Pay', node: 'service:pay', status: 'review', confidence: 0.5, source: origin('T-1'), by: 'learn' }).item;
      const n2 = k.upsertLearned({ kind: 'node', type: 'service', name: 'payments', title: 'Payments', node: 'service:payments', status: 'review', confidence: 0.6, source: origin('T-2'), by: 'learn' }).item;
      const edge = k.upsertLearned({ kind: 'edge', type: 'edge', name: 'calls', title: 'payments calls db', node: 'service:payments', target: 'service:db', rel: 'calls', status: 'review', confidence: 0.5, source: origin('T-2'), by: 'learn' }).item;
      const m = k.combine({ action: 'merge', keep: `L${n1.id}`, items: [`L${n2.id}`], by: 'anna' });
      expect(k.getLearned(n1.id)!.status).toBe('accepted');
      expect(k.getLearned(n2.id)!.status).toBe('rejected');
      expect(k.getLearned(edge.id)).toMatchObject({ node: 'service:pay', key: 'edge:service:pay|calls|service:db' });
      k.undoCombine(m.id, 'anna');
      expect(k.getLearned(edge.id)).toMatchObject({ node: 'service:payments', key: 'edge:service:payments|calls|service:db' });
      const before = k.snapshots([`L${n1.id}`, 'nonsense', `F${f1.id}`]);
      expect(before.map((s) => s.ref)).toEqual([`L${n1.id}`, `F${f1.id}`]);
      k.decideLearned(n1.id, 'ben', { to: 'accepted', title: 'Pay!' });
      k.decideFact(f1.id, 'confirmed', 'ben');
      const after = k.snapshots([`L${n1.id}`, `F${f1.id}`]);
      k.restore(before, after, 'ben', 'undo accept');
      expect(k.getLearned(n1.id)).toMatchObject({ status: 'review', title: 'Pay' });
      expect(k.getFact(f1.id)!.status).toBe('proposed');
      expect(() => k.restore(before, after, 'ben', 'again')).toThrow(/changed since/);
      const arch = k.combine({ action: 'archive', items: [`F${f2.id}`], note: 'old', by: 'vacuum', run: 'run-1234567890' });
      expect(k.listCombines({ run: 'run-1234567890' }).map((x) => x.id)).toEqual([arch.id]);
      expect(k.getFact(f2.id)!.status).toBe('retired');
      close();
    });
  });

  describe(`config, people, connections: ${side.name}`, () => {
    it('versions: save, propose, decide, solo, history, meta, rewrite', () => {
      let t = 1000;
      const { c, close } = side.config(() => t++);
      expect(c.isEmpty()).toBe(true);
      const v1 = c.save({ kind: 'Source', workspace: 'acme', name: 's', doc: doc(false), by: 'anna', why: 'off', file: 'x.yaml' });
      const v2 = c.save({ kind: 'Source', workspace: 'acme', name: 's', doc: doc(true), by: 'anna', why: 'on' });
      expect([v1.version, v2.version, v2.file]).toEqual([1, 2, 'x.yaml']);
      expect(c.current('Source', 'acme', 's')).toMatchObject({ version: 2, by: 'anna', why: 'on', doc: doc(true) });
      expect(c.history('Source', 'acme', 's').map((v) => v.status)).toEqual(['superseded', 'running']);
      const p = c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(true), by: 'anna', why: 'new' });
      expect(c.pending().map((x) => x.id)).toEqual([p.id]);
      expect(() => c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(true), by: 'boris', why: 'x' })).toThrow('already has a proposal');
      expect(() => c.decide(p.id, 'anna', 'approved')).toThrow('a second person');
      expect(() => c.decide(p.id, 'boris', 'approved', undefined, { self: true })).toThrow('proposed by anna');
      expect(c.decide(p.id, 'anna', 'approved', 'alone', { self: true })).toMatchObject({ status: 'running', decidedBy: 'anna', solo: true, comment: 'alone' });
      const q = c.propose({ kind: 'Source', workspace: '', name: 's', doc: doc(false), by: 'anna', why: 'later' });
      c.save({ kind: 'Source', workspace: '', name: 's', doc: doc(true), by: 'carl', why: 'meanwhile' });
      expect(() => c.decide(q.id, 'boris', 'approved')).toThrow('changed since');
      expect(c.decide(q.id, 'boris', 'rejected', 'stale')).toMatchObject({ status: 'rejected', comment: 'stale' });
      expect(c.running().map((x) => `${x.workspace}/${x.version}`)).toEqual(['acme/2', '/3']);
      c.setMeta('imported', 'yes'); c.setMeta('imported', 'twice');
      expect([c.meta('imported'), c.meta('schema'), c.meta('none')]).toEqual(['twice', '1', undefined]);
      expect(() => c.batch(() => { c.save({ kind: 'K', name: 'n', doc: doc(true), by: 'a', why: 'w' }); throw new Error('stop'); })).toThrow('stop');
      expect(c.current('K', '', 'n')).toBeUndefined();
      expect(c.rewriteApiVersion(['dop.hypersurgery.dev/v1alpha1'], 'other/v1', { dryRun: true })).toEqual({ versions: 5, rewritten: 5 });
      expect(c.rewriteApiVersion(['dop.hypersurgery.dev/v1alpha1'], 'other/v1')).toMatchObject({ rewritten: 5 });
      expect(c.get(v1.id)!.doc.apiVersion).toBe('other/v1');
      close();
    });

    it('people: seeds encrypted, roles, invites taken once, sign-in state, remove', () => {
      let t = 1000;
      const { people, close } = side.config(() => t++);
      const key = randomBytes(32);
      const s = people(() => key);
      s.put({ name: 'ben', secret: 'SEEDBEN', roles: ['admin'] });
      const a = s.put({ name: 'anna', secret: 'SEEDANNA', email: 'a@example.org' });
      expect(a).toMatchObject({ name: 'anna', roles: [], email: 'a@example.org' });
      expect(s.list().map((x) => x.name)).toEqual(['anna', 'ben']);
      expect(s.secret('anna')).toBe('SEEDANNA');
      expect(() => people(() => randomBytes(32)).secret('anna')).toThrow(/another key/);
      expect(s.setRoles('anna', ['viewer'])).toBe(true);
      expect(s.setRoles('nobody', ['x'])).toBe(false);
      s.setEmail('anna', null);
      expect(s.get('anna')).toMatchObject({ roles: ['viewer'] });
      expect(s.get('anna')!.email).toBeUndefined();
      s.setSignState('anna', { lastStep: 7, fails: [1, 2], signedIn: 500 });
      expect(s.signState('anna')).toEqual({ lastStep: 7, fails: [1, 2] });
      expect(s.get('anna')!.lastSignIn).toBe(500);
      const created = s.get('anna')!.created;
      s.put({ name: 'anna', secret: 'NEW' });
      expect(s.signState('anna')).toEqual({ fails: [] });
      expect(s.get('anna')).toMatchObject({ roles: ['viewer'], created, lastSignIn: 500 });
      const i1 = s.invite('anna', 10_000);
      const i2 = s.invite('anna', 20_000);
      expect(s.get('anna')!.invite).toBe(i2.expires);
      expect(s.takeInvite(i1.token)).toEqual({ why: 'unknown' });
      expect(s.takeInvite(i2.token)).toEqual({ name: 'anna' });
      expect(s.takeInvite(i2.token)).toEqual({ why: 'unknown' });
      const i3 = s.invite('ben', 1);
      t += 10;
      expect(s.takeInvite(i3.token)).toEqual({ why: 'expired' });
      s.invite('ben', 10_000);
      expect(s.remove('ben')).toBe(true);
      expect(s.remove('ben')).toBe(false);
      expect(s.list().map((x) => x.name)).toEqual(['anna']);
      close();
    });

    it('connections: encrypted, versions, tests, keys, remove', () => {
      const { conns, close } = side.config();
      const key = randomBytes(32);
      const asked: boolean[] = [];
      const s = conns((create) => { asked.push(create); return key; });
      const put = (name = 'linear', token = 'lin_api_secret') => s.put({ name, provider: 'linear', public: { site: 'x' }, secret: { token }, by: 'anna' });
      expect(put()).toMatchObject({ name: 'linear', version: 1, secretFields: ['token'] });
      expect(s.open('linear').secret).toEqual({ token: 'lin_api_secret' });
      s.recordTest('linear', 1, true, 'ok');
      expect(s.get('linear')!.test).toMatchObject({ ok: true, note: 'ok' });
      expect(put('linear', 'other').version).toBe(2);
      expect(s.get('linear')!.test).toBeUndefined();
      s.recordTest('linear', 1, true, 'late');
      expect(s.get('linear')!.test).toBeUndefined();
      put('alpha', 'a');
      expect(s.list().map((c) => c.name)).toEqual(['alpha', 'linear']);
      expect(asked).toEqual([true, false, false, false]);
      expect(() => conns(() => randomBytes(32)).open('linear')).toThrow(/another key/);
      expect(() => conns(() => undefined).open('linear')).toThrow(/key of the credential store is missing/);
      expect(() => put('Bad Name')).toThrow(/lower case/);
      expect(() => put('third', 'x') && undefined).not.toThrow();
      expect(() => conns(() => randomBytes(32)).put({ name: 'fourth', provider: 'linear', public: {}, secret: { token: 'x' }, by: 'anna' })).toThrow(/another key/);
      expect(s.remove('linear')).toBe(true);
      expect(() => s.open('linear')).toThrow(/no connection/);
      close();
    });

    it('connections: another workspace, a changed or a swapped row: none decrypts; nothing in plain text on disk', () => {
      const d = dir(), key = randomBytes(32), SECRET = 'lin_api_very-secret-value-123';
      const c = RecordConfigStore.open(d, recEnv());
      const s = new RecordConnectionStore(c.profile, 'acme', () => key);
      s.put({ name: 'linear', provider: 'linear', public: { site: 'x' }, secret: { token: SECRET }, by: 'anna' });
      s.put({ name: 'second', provider: 'linear', public: { site: 'x' }, secret: { token: 'second-value' }, by: 'anna' });
      expect(JSON.stringify(s.list())).not.toContain(SECRET);
      expect(() => new RecordConnectionStore(c.profile, 'globex', () => key).open('linear')).toThrow(/another key/);
      const db = c.profile.config, t = db.t('connections');
      const set = (name: string, v: Record<string, unknown>) => db.tx((w) => { w.update(t, t.get(name)!, v); });
      const first = t.get('linear')!;
      set('second', { data: first.data, nonce: first.nonce });
      expect(() => s.open('second')).toThrow(/does not decrypt/);
      set('linear', { public: '{"site":"evil"}' });
      expect(() => s.open('linear')).toThrow(/does not decrypt/);
      c.close();
      const files = readdirSync(join(d, 'kurwa'));
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) expect(readFileSync(join(d, 'kurwa', f)).includes(SECRET), f).toBe(false);
    });
  });
}

describe.skipIf(!ADDON)('records without terms', () => {
  it('are indexed at the first open of the knowledge store', () => {
    const d = dir();
    const p = RecordProfile.open(d, recEnv());
    const k = new RecordKnowledgeStore(p, 'acme');
    const f = k.addFact({ node: 'org:acme', text: 'The bastion host rotates its keys weekly', status: 'confirmed', source: person });
    // as another writer left it: the same body, no terms, and the layout mark gone
    const coll = 'row.t.knowledge_facts';
    const r = p.kv.get(coll, f.id)!;
    p.kv.txn!([{ put: coll, record: { id: f.id, body: r.body, fields: { workspace: 'acme', status: 'confirmed', node: 'org:acme' } } }, { delete: 'row.m', id: 4 }], []);
    expect(p.kv.search(coll, { terms: ['bastion'], k: 5 })).toEqual([]);
    const k2 = new RecordKnowledgeStore(p, 'acme');
    expect(k2.search({ text: 'bastion keys', nodes: ['org:acme'], limit: 5 }).map((h) => h.id)).toEqual([f.id]);
    p.release();
  });
});

it('a query is built from words only: search syntax in ticket text cannot break it', () => {
  expect(ftsQuery('restart "billing" NEAR(a b) -- OR *')).toBe('"restart" OR "billing" OR "near"');
  expect(ftsQuery('!!')).toBe('');
  expect(ftsQuery('add a runbook_url')).toBe('"add" OR "runbook" OR "url"');
});

describe('composition', () => {
  it.skipIf(!ADDON)('no SQLite file, one record for state, knowledge, config, people and connections', () => {
    const d = dir();
    const st = openProfileState(d, 'acme', { env: recEnv() });
    const c = openProfileConfig(d, 'acme', { env: recEnv() });
    expect(c).toBeInstanceOf(RecordConfigStore);
    const key = randomBytes(32);
    peopleStoreFor(c, 'acme', () => key).put({ name: 'anna', secret: 'S' });
    connectionStoreFor(c, 'acme', () => key).put({ name: 'git', provider: 'gitea', public: {}, secret: { token: 'T' }, by: 'anna' });
    expect(st.knowledge('acme')).toBeInstanceOf(RecordKnowledgeStore);
    c.close(); st.close();
    expect(existsSync(join(d, 'acme', 'config.db'))).toBe(false);
    expect(existsSync(join(d, 'acme', 'state.db'))).toBe(false);
    const c2 = openProfileConfig(d, 'acme', { env: recEnv() });
    expect(peopleStoreFor(c2, 'acme', () => key).secret('anna')).toBe('S');
    expect(connectionStoreFor(c2, 'acme', () => key).open('git').secret).toEqual({ token: 'T' });
    c2.close();
  });
});
