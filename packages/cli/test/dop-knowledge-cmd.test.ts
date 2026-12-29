/**
 * dop knowledge export / import against a stand-in dop (fake fetch): what is sent, what is written, what is refused.
 */
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CredStore } from '../src/tui/creds.js';
import { docsPlanLines, knowledge, knowledgePlanLines, type DocsPlanView, type KnowledgePlanView } from '../src/tui/knowledge-cmd.js';
import type { ProfileIo } from '../src/tui/profile-cmd.js';

const plan: KnowledgePlanView = {
  name: 'hs', from: 'hs', exportedBy: 'anna', exportedAt: '2026-12-25T10:00:00.000Z', scope: null, format: 'json', encrypted: false, digest: 'edited',
  keepStatus: { asked: false, allowed: true },
  nodes: [{ id: 'service:shop', path: ['acme', 'web', 'shop'], kind: 'service', title: 'Shop', status: 'unknown', action: 'create', to: 'service:shop', why: 'not on this tree' }, { id: 'org:acme', path: ['acme'], kind: 'company', title: 'Acme', status: 'known', action: 'use', to: 'org:acme' }],
  facts: [
    { ref: 'F3', node: 'service:billing', to: 'service:billing', text: 'Billing deploys through Argo CD, never by hand.', status: 'confirmed', plan: 'changed', becomes: 'proposed', existing: { id: 3, text: 'Billing deploys through Argo CD.' } },
    { ref: 'new-1', node: 'service:shop', to: 'service:shop', text: 'Shop caches for ten minutes.', status: 'proposed', plan: 'new', becomes: 'proposed' },
    { ref: 'F4', node: 'org:acme', to: 'org:acme', text: 'Deploys freeze on Fridays.', status: 'confirmed', plan: 'same' },
    { ref: 'F5', node: 'org:acme', to: 'org:acme', text: 'Deploy freeze on Friday.', status: 'confirmed', plan: 'duplicate', existing: { id: 4, text: 'Deploys freeze on Fridays.' }, why: '80% alike F4' },
    { ref: 'F6', node: 'org:acme', to: 'org:acme', text: 'The token is [REDACTED:github-token].', status: 'confirmed', plan: 'new', becomes: 'proposed', masked: ['github-token'] },
  ],
  learned: [{ ref: 'L1', kind: 'edge', title: 'shop calls billing', plan: 'new', becomes: 'review' }],
  counts: { new: 2, changed: 1, same: 1, duplicate: 1, conflict: 0, invalid: 0, skipped: 0, masked: 1, create: 1, learned: 1 },
  masked: [{ ref: 'F6', field: 'text', kinds: ['github-token'] }],
};
const docsPlan = (extracted: boolean): DocsPlanView => ({
  kind: 'documents', name: 'hs', file: 'DevOps KB.md', format: 'md', layout: 'folders', root: 'org:acme', rootTitle: 'Acme', nodes: [],
  files: [{ path: 'DevOps KB.md', node: 'org:acme', action: 'use', sections: 3, encoding: 'windows-1251' }], skipped: [],
  facts: extracted ? [{ ref: 'D1', node: 'org:acme', file: 'DevOps KB.md', heading: 'KB > Deploys', text: 'Deploys go through Argo CD.', plan: 'new' }] : [],
  ai: { on: true, model: 'claude-haiku-5-5', calls: 1, estimateUsd: 0.02, capUsd: 0.5, extracted, unread: 0, ...(extracted ? { costUsd: 0.004 } : {}) },
  counts: { files: 1, sections: 3, new: extracted ? 1 : 0, same: 0, duplicate: 0, invalid: 0, masked: 0, create: 0 },
});
const AGE = Buffer.concat([Buffer.from('age-encryption.org/v1\n-> scrypt c2FsdA 18\nbW9jaw\n--- aGVhZA\n'), Buffer.from([0, 1, 2, 250])]);

function stand(o: { workspace?: string } = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'dop-kcmd-')), 'dop');
  const creds = new CredStore({ dir, keychain: null });
  creds.save({ url: 'https://dop.example.com', name: 'anna', device: 'mac', session: 's', access: 'dopd_a', refresh: 'dopr_a', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 }, 'prod');
  const sent: { method: string; path: string; body: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method: init?.method ?? 'GET', path: `${u.pathname}${u.search}`, body });
    const p = u.pathname.replace(/^\/w\/[a-z0-9-]+/, '');
    if (p === '/api/me') return Response.json({ name: 'anna', workspace: o.workspace ?? 'hs', roles: [] });
    if (p === '/api/knowledge/export') {
      const file = body.passphrase ? AGE : Buffer.from(body.format === 'md' ? 'PK\x03\x04zip' : '{"schema":"dop.knowledge/v1"}\n');
      return Response.json({ name: 'hs', filename: 'hs.knowledge.json', file: file.toString('base64'), bytes: file.length, sha256: 'ab'.repeat(32), counts: { facts: 7, learned: 2, nodes: 5, ...(body.format === 'md' ? { files: 3 } : {}) }, masked: [{ ref: 'F1' }],
        ...(body.layout === 'files' ? { files: [{ path: 'README.md', text: '# hs\n' }, { path: 'acme/billing.md', text: '---\nnode: "service:billing"\n---\n' }] } : {}) });
    }
    if (p === '/api/knowledge/import/plan' && /\.(md|txt)$/.test(body.name ?? '')) return Response.json(docsPlan(body.extract === true));
    if (p === '/api/knowledge/import' && body.mode) return Response.json({ batch: { id: 'I5', counts: { facts: body.mode === 'facts' ? 1 : 0, confirmed: 0, learned: 0, nodes: 0, docs: 1 } }, failed: [] });
    if (p === '/api/knowledge/import/plan') return Response.json(body.keepStatus ? { ...plan, keepStatus: { asked: true, allowed: false, why: 'the file was exported by boris' } } : plan);
    if (p === '/api/knowledge/import') return Response.json({ batch: { id: 'I4', counts: { facts: 3, confirmed: 0, learned: 1, nodes: 1 } }, failed: [] });
    if (p === '/api/knowledge/imports') return Response.json({ imports: [{ id: 'I4', at: Date.parse('2026-12-25T11:00:00Z'), by: 'anna', from: 'hs', keepStatus: false, counts: { facts: 3 } }] });
    if (p === '/api/knowledge/imports/I4/undo') return Response.json({ id: 'I4', undone: { at: 1, by: 'anna', left: ['F9'] } });
    return Response.json({ error: 'not found' }, { status: 404 });
  }) as typeof fetch;
  const out: string[] = [];
  const err: string[] = [];
  const written: (Buffer | string)[] = [];
  const answers: string[] = [];
  const io: ProfileIo = {
    out: (s) => out.push(s), err: (s) => err.push(s), write: (b) => written.push(b), stdoutTTY: false, creds, fetch: f, env: {},
    ask: async () => { if (!answers.length) throw new Error('no terminal'); return answers.shift()!; },
  };
  return { io, sent, out, err, written, answers };
}

describe('dop knowledge export', () => {
  it('JSON to stdout, the counts on stderr; --node, --format md and --history go to the server', async () => {
    const s = stand();
    expect(await knowledge(['export', 'hs'], s.io)).toBe(0);
    expect(String(s.written[0])).toBe('{"schema":"dop.knowledge/v1"}\n');
    expect(s.err[0]).toBe('knowledge of hs: 7 facts, 2 learned nodes and links, 30 bytes, sha256 abababababababab; 1 secret masked');
    expect(s.sent.map((x) => x.path)).toEqual(['/api/me', '/api/knowledge/export']);
    expect(await knowledge(['export', 'hs', '--node', 'acme/payments', '--format', 'md', '--history'], s.io)).toBe(0);
    expect(s.sent.at(-1)!.body).toEqual({ format: 'md', history: true, node: 'acme/payments' });
  });

  it('--out writes the Markdown files to a new folder; refused for JSON, encrypted, or a folder with files', async () => {
    const s = stand();
    const dir = join(mkdtempSync(join(tmpdir(), 'dop-kout-')), 'kb');
    expect(await knowledge(['export', 'hs', '--format', 'md', '--out', dir], s.io)).toBe(0);
    expect(s.sent.at(-1)!.body.layout).toBe('files');
    expect(readFileSync(join(dir, 'acme/billing.md'), 'utf8')).toContain('service:billing');
    expect(s.written).toEqual([]);
    expect(await knowledge(['export', 'hs', '--format', 'md', '--out', dir], s.io)).toBe(2);
    expect(s.err.at(-1)).toContain('is not empty');
    expect(await knowledge(['export', 'hs', '--out', dir], s.io)).toBe(2);
    expect(await knowledge(['export', 'hs', '--format', 'pdf'], s.io)).toBe(2);
    expect(await knowledge(['export', 'hs', '--recipient', 'age1x'], s.io)).toBe(2);
  });

  it('--encrypt asks the passphrase twice and sends it in the body only; a binary file is never written to a terminal', async () => {
    const s = stand();
    s.answers.push('correct horse battery staple', 'correct horse battery staple');
    expect(await knowledge(['export', 'hs', '--encrypt'], s.io)).toBe(0);
    expect(s.sent.at(-1)!.body.passphrase).toBe('correct horse battery staple');
    expect(Buffer.isBuffer(s.written[0]) && (s.written[0] as Buffer).equals(AGE)).toBe(true);
    expect([...s.out, ...s.err].join('\n')).not.toContain('correct horse');
    const t = stand();
    t.io.stdoutTTY = true;
    expect(await knowledge(['export', 'hs', '--format', 'md'], t.io)).toBe(2);
    expect(t.err[0]).toContain('redirect it');
  });
});

describe('dop knowledge import', () => {
  it('shows the plan, asks, then imports one batch and says how to undo it', async () => {
    const s = stand();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kin-'));
    writeFileSync(join(dir, 'hs.json'), '{"schema":"dop.knowledge/v1"}');
    s.answers.push('y');
    expect(await knowledge(['import', 'hs', join(dir, 'hs.json')], s.io)).toBe(0);
    const text = s.out.join('\n');
    expect(text).toContain('Facts: 2 new, 1 changed, 1 the same, 1 duplicates, 0 conflicts, 0 invalid, 0 left out; 1 secret masked');
    expect(text).toContain('+ acme/web/shop  created');
    expect(text).toContain('~ F3 changed → proposed on service:billing');
    expect(text).toContain('here F3: Billing deploys through Argo CD.');
    expect(text).toContain('masked: github-token');
    expect(text).toContain('import I4: 3 facts (0 confirmed, 3 to review), 1 learned, 1 node created');
    expect(text).toContain('undo it all: dop knowledge undo hs I4');
    expect(s.sent.map((x) => x.path)).toEqual(['/api/me', '/api/knowledge/import/plan', '/api/knowledge/import']);
    expect(Buffer.from(s.sent[1]!.body.file, 'base64').toString()).toBe('{"schema":"dop.knowledge/v1"}');
  });

  it('no answer: nothing is imported; --keep-status refused by the server stops; a folder is sent as its files', async () => {
    const s = stand();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kin-'));
    writeFileSync(join(dir, 'f.json'), '{}');
    expect(await knowledge(['import', 'hs', join(dir, 'f.json')], s.io)).toBe(1);
    expect(s.out.at(-1)).toBe('nothing was imported');
    expect(await knowledge(['import', 'hs', join(dir, 'f.json'), '--keep-status'], s.io)).toBe(2);
    expect(s.out.join('\n')).toContain('--keep-status refused: the file was exported by boris');
    const kb = join(dir, 'kb');
    mkdirSync(join(kb, 'acme'), { recursive: true });
    writeFileSync(join(kb, 'README.md'), '---\nschema: "dop.knowledge/v1"\n---\n');
    writeFileSync(join(kb, 'acme', 'billing.md'), '---\nnode: "service:billing"\n---\n');
    writeFileSync(join(kb, 'logo.png'), 'not text');
    expect(await knowledge(['import', 'hs', kb, '--yes'], s.io)).toBe(0);
    expect(s.sent.at(-1)!.body.files.map((f: { path: string }) => f.path).sort()).toEqual(['README.md', 'acme/billing.md']);
  });

  it('your own Markdown: the documents plan, documents only by default, --extract brings the facts in', async () => {
    const s = stand();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kdoc-'));
    writeFileSync(join(dir, 'DevOps KB.md'), '# KB\n\n## Deploys\n\nDeploys go through Argo CD.\n');
    expect(await knowledge(['import', 'hs', join(dir, 'DevOps KB.md'), '--yes'], s.io)).toBe(0);
    const text = s.out.join('\n');
    expect(text).toContain('Your own Markdown (not a dop export): DevOps KB.md, into hs');
    expect(text).toContain('read as windows-1251');
    expect(text).toContain('--extract reads 1 part with claude-haiku-5-5: at most $0.02 (cap $0.5)');
    expect(s.sent.at(-1)!.body).toMatchObject({ name: 'DevOps KB.md', mode: 'documents', extract: false });
    expect(s.out.at(-2)).toBe('import I5: 1 document, 0 facts to review, 0 nodes created');
    expect(await knowledge(['import', 'hs', join(dir, 'DevOps KB.md'), '--extract', '--one', '--node', 'payments', '--yes'], s.io)).toBe(0);
    expect(s.sent.at(-1)!.body).toMatchObject({ mode: 'facts', extract: true, layout: 'one', root: 'payments' });
    expect(docsPlanLines(docsPlan(true)).join('\n')).toContain('+ D1 new on org:acme: Deploys go through Argo CD.\n    DevOps KB.md › KB > Deploys');
  });

  it('an encrypted file asks its passphrase; imports and undo list and take back a batch', async () => {
    const s = stand();
    const dir = mkdtempSync(join(tmpdir(), 'dop-kin-'));
    writeFileSync(join(dir, 'x.age'), AGE);
    s.answers.push('correct horse battery staple');
    expect(await knowledge(['import', 'hs', join(dir, 'x.age'), '--yes'], s.io)).toBe(0);
    expect(s.sent[1]!.body.passphrase).toBe('correct horse battery staple');
    expect(await knowledge(['imports', 'hs'], s.io)).toBe(0);
    expect(s.out.at(-1)).toBe('I4  2026-12-25 11:00  anna  from hs  3 facts');
    expect(await knowledge(['undo', 'hs', 'I4'], s.io)).toBe(0);
    expect(s.out.at(-1)).toBe('import I4 undone; edited since, left as they are: F9');
    expect(await knowledge(['undo', 'hs', 'nope'], s.io)).toBe(2);
    expect(await knowledge(['frobnicate'], s.io)).toBe(2);
  });

  it('the plan lines name keep-status and proposals', () => {
    expect(knowledgePlanLines(plan).at(-1)).toBe('Facts come in as proposed: confirm them under Knowledge → To review.');
    expect(knowledgePlanLines({ ...plan, keepStatus: { asked: true, allowed: true } }).at(-1)).toContain('Statuses kept as in the file');
    expect(knowledgePlanLines(plan)[1]).toContain('edited after export');
  });
});
