import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KnowledgeStore, KurwaKnowledgeStore, SqliteStateStore, kurwaOn, loadKurwa, openWorkspaceState } from '../src/index.js';

// The embedded store is a native module built elsewhere; these tests run when DOP_KURWA_ADDON names it
// (DOP_EMBED_MODEL adds the vector tests), and are skipped otherwise.
const ADDON = process.env.DOP_KURWA_ADDON;
const MODEL = process.env.DOP_EMBED_MODEL;
const env = (more: Record<string, string> = {}) => ({ DOP_STORE: 'kurwa-knowledge', ...(ADDON ? { DOP_KURWA_ADDON: ADDON } : {}), ...more });
const person = { kind: 'person' as const, by: 'anna' };
const dir = () => mkdtempSync(join(tmpdir(), 'dop-kurwa-'));

describe('the store switch', () => {
  it('is off unless DOP_STORE=kurwa-knowledge', () => {
    expect(kurwaOn({})).toBe(false);
    expect(kurwaOn({ DOP_STORE: 'sqlite' })).toBe(false);
    expect(kurwaOn({ DOP_STORE: 'kurwa-knowledge' })).toBe(true);
    expect(kurwaOn({ DOP_STORE: 'kurwa' })).toBe(false);
  });
  it('a missing module is an error that says what to do, not a silent fallback', () => {
    expect(() => loadKurwa({ DOP_KURWA_ADDON: '/nonexistent/kurwa' })).toThrow(/cannot be loaded.*unset DOP_STORE/);
    const s = openWorkspaceState(dir(), 'acme', { env: { DOP_STORE: 'kurwa-knowledge', DOP_KURWA_ADDON: '/nonexistent/kurwa' } });
    expect(() => s.knowledge('acme')).toThrow(/cannot be loaded/);
    s.close();
  });
  it('without the switch the knowledge store is the SQLite one', () => {
    const s = openWorkspaceState(dir(), 'acme', { env: {} });
    expect(s.knowledge('acme')).not.toBeInstanceOf(KurwaKnowledgeStore);
    s.close();
  });
});

describe.skipIf(!ADDON)('knowledge through the embedded store (DOP_STORE=kurwa-knowledge)', () => {
  it('search follows every change made in SQLite: add, edit, retire, expire, documents', () => {
    let t = 1_797_000_000_000;
    const s = openWorkspaceState(dir(), 'acme', { env: env(), now: () => t });
    const k = s.knowledge('acme');
    expect(k).toBeInstanceOf(KurwaKnowledgeStore);
    const a = k.addFact({ node: 'service:billing', text: 'Billing deploys only through Argo CD', status: 'confirmed', source: person });
    k.addFact({ node: 'service:web', text: 'The web tier runs on nginx behind the proxy', status: 'confirmed', source: person });
    const p = k.addFact({ node: 'service:billing', text: 'Billing invoices are sent at midnight', status: 'proposed', source: { kind: 'agent', by: 'dop' } });
    const nodes = ['service:billing', 'service:web'];
    expect(k.search({ text: 'how does billing deploy', nodes, limit: 5 }).map((h) => h.id)).toEqual([a.id]);
    expect(k.search({ text: 'nginx', nodes: ['service:billing'], limit: 5 })).toEqual([]);
    // a proposal is not found until it is confirmed
    expect(k.search({ text: 'invoices midnight', nodes, limit: 5 })).toEqual([]);
    t += 1;
    k.decideFact(p.id, 'confirmed', 'anna');
    expect(k.search({ text: 'invoices midnight', nodes, limit: 5 }).map((h) => h.id)).toEqual([p.id]);
    t += 1;
    k.updateFact(a.id, { text: 'Billing deploys through Flux now' }, 'anna');
    expect(k.search({ text: 'argo', nodes, limit: 5 })).toEqual([]);
    expect(k.search({ text: 'flux', nodes, limit: 5 })[0]).toMatchObject({ kind: 'fact', id: a.id, node: 'service:billing', text: 'Billing deploys through Flux now' });
    t += 1;
    k.decideFact(a.id, 'retired', 'anna');
    expect(k.search({ text: 'flux', nodes, limit: 5 })).toEqual([]);
    t += 1;
    const e = k.addFact({ node: 'service:web', text: 'Freeze of the web until Friday', status: 'confirmed', source: person, expires: t + 1000 });
    expect(k.search({ text: 'freeze', nodes, limit: 5 }).map((h) => h.id)).toEqual([e.id]);
    t += 2000;
    expect(k.search({ text: 'freeze', nodes, limit: 5 })).toEqual([]);
    // documents: replaced and removed files leave the index too
    k.putFile({ service: 'web', repo: 'gitea:o/web', path: 'README.md', sha: '1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Deploy', text: 'Run make release to ship the web' }] });
    expect(k.search({ text: 'make release', nodes: ['service:web'], limit: 5 })[0]).toMatchObject({ kind: 'chunk', heading: 'Deploy', path: 'README.md', repo: 'gitea:o/web' });
    k.putFile({ service: 'web', repo: 'gitea:o/web', path: 'README.md', sha: '2', commit: 'c2', bytes: 10, chunks: [{ heading: 'Deploy', text: 'Run the pipeline to ship the web' }] });
    expect(k.search({ text: 'make', nodes: ['service:web'], limit: 5 })).toEqual([]);
    expect(k.search({ text: 'pipeline', nodes: ['service:web'], limit: 5 })).toHaveLength(1);
    k.removeFile('web', 'gitea:o/web', 'README.md');
    expect(k.search({ text: 'pipeline', nodes: ['service:web'], limit: 5 })).toEqual([]);
    s.close();
  });

  it('agrees with the SQLite search on which facts match', () => {
    const texts = ['Billing deploys only through Argo CD', 'Restart the runner with systemctl', 'Certificates renew every month by certbot', 'The api logs are in Loki', 'Backups run nightly at two'];
    const plain = openWorkspaceState(dir(), 'acme', { env: {} });
    const kw = openWorkspaceState(dir(), 'acme', { env: env() });
    for (const s of [plain, kw]) for (const text of texts) s.knowledge('acme').addFact({ node: 'service:ops', text, status: 'confirmed', source: person });
    for (const q of ['argo', 'restart runner', 'certbot certificates', 'loki logs', 'nightly backups', 'nothing matches this']) {
      const a = plain.knowledge('acme').search({ text: q, nodes: ['service:ops'], limit: 5 }).map((h) => h.id).sort();
      const b = kw.knowledge('acme').search({ text: q, nodes: ['service:ops'], limit: 5 }).map((h) => h.id).sort();
      expect(b, q).toEqual(a);
    }
    plain.close();
    kw.close();
  });

  it('a fact written by another process (or with the switch off) is found after it', () => {
    const d = dir();
    const kw = openWorkspaceState(d, 'acme', { env: env() });
    const k = kw.knowledge('acme');
    k.addFact({ node: 'service:ops', text: 'First fact about runners', status: 'confirmed', source: person });
    expect(k.search({ text: 'runners', nodes: ['service:ops'], limit: 5 })).toHaveLength(1);
    // a second store on the same file: the embedded directory is held, so it works on SQLite alone
    const other = openWorkspaceState(d, 'acme', { env: env() });
    expect(other.knowledge('acme')).not.toBeInstanceOf(KurwaKnowledgeStore);
    expect(other.knowledge('acme')).toBeInstanceOf(KnowledgeStore);
    other.knowledge('acme').addFact({ node: 'service:ops', text: 'Second fact about runners', status: 'confirmed', source: person });
    other.close();
    expect(k.search({ text: 'runners', nodes: ['service:ops'], limit: 5 })).toHaveLength(2);
    kw.close();
  });

  it('drafts (answers of the model) live in the cache; old rows are moved once and kept', () => {
    const d = dir();
    const plain = openWorkspaceState(d, 'acme', { env: {} });
    plain.knowledge('acme').setDraft('F1', { question: 'still true?' });
    plain.close();
    const kw = openWorkspaceState(d, 'acme', { env: env() });
    const k = kw.knowledge('acme');
    expect(k.getDraft('F1')?.draft).toEqual({ question: 'still true?' });
    k.setDraft('Q:F2', { recommended: 'yes' });
    expect([...k.drafts().keys()].sort()).toEqual(['F1', 'Q:F2']);
    k.dropDraft('F1');
    expect(k.getDraft('F1')).toBeUndefined();
    kw.close();
    // the switch off: the SQLite rows are still there
    const back = new SqliteStateStore(join(d, 'acme', 'state.db'), { env: {} });
    expect(back.knowledge('acme').getDraft('F1')?.draft).toEqual({ question: 'still true?' });
    back.close();
  });

  it.skipIf(!MODEL)('with an embedding model, similar() finds a paraphrase the text index misses', () => {
    const plain = openWorkspaceState(dir(), 'acme', { env: {} });
    const kw = openWorkspaceState(dir(), 'acme', { env: env({ DOP_EMBED_MODEL: MODEL! }) });
    for (const s of [plain, kw]) {
      const k = s.knowledge('acme');
      k.addFact({ node: 'service:git', text: 'Restart the Gitea service with systemctl on the git host', status: 'confirmed', source: person });
      k.addFact({ node: 'service:git', text: 'Certificates are renewed by certbot every month', status: 'confirmed', source: person });
    }
    // no word of the question is in the fact ("the" is a stop word), so only the vectors can find it
    const q = 'reboot the repository server';
    expect(plain.knowledge('acme').similar('service:git', q)).toEqual([]);
    const hits = kw.knowledge('acme').similar('service:git', q);
    expect(hits[0]?.fact.text).toMatch(/Restart the Gitea/);
    expect(hits[0]!.score).toBeGreaterThan(0.3);
    plain.close();
    kw.close();
  });
});
