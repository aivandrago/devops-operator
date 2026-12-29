/**
 * The Inbox's search (owner 2026-12-29): GET /api/tasks?q= finds a task by its key (OPS-4, acme/api#12, a bare 15) in
 * any state, or by words in its title, its plan's steps, its questions and the viewer's own chat about it; plain
 * substring tests, case-insensitive, this profile only. GET /api/work?q= finds an item by its number too.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, WorkBoard, keyMatches, searchQuery, wordsIn } from '../src/index.js';

describe('search queries', () => {
  it('reads a key, a bare number, an issue key and words; nothing for an empty one', () => {
    expect(searchQuery('')).toBeNull();
    expect(searchQuery('   ')).toBeNull();
    expect(searchQuery(undefined)).toBeNull();
    expect(searchQuery('OPS-4')).toMatchObject({ key: { full: 'ops-4' } });
    expect(searchQuery(' 15 ')).toMatchObject({ text: '15', key: { num: 15 } });
    expect(searchQuery('#15')).toMatchObject({ key: { num: 15 } });
    expect(searchQuery('acme/api#12')).toMatchObject({ key: { full: 'acme/api#12' } });
    expect(searchQuery('Disk  FULL')).toEqual({ text: 'Disk FULL', words: ['disk', 'full'] });
    expect(searchQuery('x'.repeat(500))!.text.length).toBe(200);
  });
  it('a key is the whole key (OPS-4 is not OPS-41); a number is the end of a key', () => {
    const k = searchQuery('ops-4')!;
    expect(keyMatches('OPS-4', k)).toBe(true);
    expect(keyMatches('OPS-41', k)).toBe(false);
    expect(keyMatches('XOPS-4', k)).toBe(false);
    const n = searchQuery('15')!;
    expect(['MCP-15', 'acme/api#15', 'work-15', 'MCP-150', 'A-115', '15'].map((x) => keyMatches(x, n))).toEqual([true, true, true, false, false, false]);
  });
  it('words are plain text: what looks like a pattern matches only itself', () => {
    expect(wordsIn(searchQuery('.*')!, 'anything')).toBe(false);
    expect(wordsIn(searchQuery('.*')!, 'a .* b')).toBe(true);
    expect(wordsIn(searchQuery('(a+)+$')!, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!')).toBe(false);
    expect(wordsIn(searchQuery('disk node')!, 'Node n3', 'the DISK is full')).toBe(true);
    expect(wordsIn(searchQuery('disk node')!, 'the disk is full')).toBe(false);
  });
});

describe('GET /api/tasks?q= and /api/work?q=', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  async function world() {
    const now = Date.parse('2026-12-29T10:00:00Z');
    const c = loadCatalogue(join(import.meta.dirname, '../../../examples/agents'));
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const op = new Operator({ store, catalogue: c, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't', now: () => now } as ConstructorParameters<typeof Operator>[0]);
    store.upsertTask({ key: 'OPS-4', workspace: 'acme', title: 'Restart the payment worker', state: 'Done' });
    store.upsertTask({ key: 'OPS-41', workspace: 'acme', title: 'Rotate the bastion key', state: 'Failed' });
    store.upsertTask({ key: 'MCP-15', workspace: 'acme', title: 'Resize the node group', state: 'Executing' });
    store.upsertTask({ key: 'acme/api#12', workspace: 'acme', title: 'Bump the base image', state: 'New' });
    store.upsertTask({ key: 'OTHER-1', workspace: 'beta', title: 'Restart the payment worker elsewhere', state: 'New' });
    store.addPlan('MCP-15', [{ id: 'scale', do: 'terraform apply the blue Autoscaler change', tier: 'W1' }]);
    store.audit({ actor: 'core', kind: 'ask.asked', task: 'acme/api#12', data: { kind: 'preflight', questions: [{ id: 'q1', text: 'Which registry mirror holds the image?', node: 'svc' }] } });
    // anna's own conversation about OPS-41, and bob's about OPS-4 (never searched for anna)
    store.addChatMessage({ workspace: 'acme', chat: '00000000-0000-4000-8000-000000000001', by: 'anna', role: 'person', text: 'the jumphost fingerprint changed?' });
    store.setChatContext('acme', '00000000-0000-4000-8000-000000000001', 'anna', 'task:OPS-41');
    store.addChatMessage({ workspace: 'acme', chat: '00000000-0000-4000-8000-000000000002', by: 'bob', role: 'person', text: 'a secret word: walrus' });
    store.setChatContext('acme', '00000000-0000-4000-8000-000000000002', 'bob', 'task:OPS-4');
    const board = new WorkBoard({ store, workspace: 'acme', now: () => now });
    const dir = mkdtempSync(join(tmpdir(), 'dop-search-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const tok = tokens.add('anna', ['platform-lead']);
    api = new ApiServer({ store, operator: op, catalogue: c, workspace: 'acme', tokens, now: () => now } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const get = async (p: string) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${tok}`, 'X-DOP': '1' } }); return { status: r.status, json: await r.json() as any }; };
    return { get, store, board };
  }
  const keys = (j: any) => (Array.isArray(j) ? j : j.tasks).map((t: any) => t.key).sort();

  it('a key in any state, exactly; a bare number; an issue key', async () => {
    const { get } = await world();
    expect(keys((await get('/api/tasks?q=ops-4')).json)).toEqual(['OPS-4']);
    expect((await get('/api/tasks?q=OPS-4')).json[0]).toMatchObject({ key: 'OPS-4', state: 'Done', match: { in: 'key', text: 'OPS-4' } });
    expect(keys((await get('/api/tasks?q=OPS-41')).json)).toEqual(['OPS-41']);
    expect(keys((await get('/api/tasks?q=15')).json)).toEqual(['MCP-15']);
    expect(keys((await get(`/api/tasks?q=${encodeURIComponent('acme/api#12')}`)).json)).toEqual(['acme/api#12']);
    expect(keys((await get('/api/tasks?q=12')).json)).toEqual(['acme/api#12']);
    // the list without q is as before (no match field)
    const all = (await get('/api/tasks')).json;
    expect(keys(all)).toEqual(['MCP-15', 'OPS-4', 'OPS-41', 'acme/api#12']);
    expect(all[0]).not.toHaveProperty('match');
  });

  it('words in the title, the steps, the questions and the own chat; this profile only, case-insensitive', async () => {
    const { get } = await world();
    const pay = (await get('/api/tasks?q=PAYMENT%20worker')).json;
    expect(keys(pay)).toEqual(['OPS-4']);
    expect(pay[0].match).toEqual({ in: 'title', text: 'Restart the payment worker' });
    expect((await get('/api/tasks?q=autoscaler')).json.map((t: any) => [t.key, t.match.in])).toEqual([['MCP-15', 'step']]);
    expect((await get('/api/tasks?q=registry%20mirror')).json.map((t: any) => [t.key, t.match.in, t.match.text])).toEqual([['acme/api#12', 'question', 'Which registry mirror holds the image?']]);
    expect((await get('/api/tasks?q=fingerprint')).json.map((t: any) => [t.key, t.match.in])).toEqual([['OPS-41', 'chat']]);
    // another person's chat is never searched
    expect((await get('/api/tasks?q=walrus')).json).toEqual([]);
    expect((await get('/api/tasks?q=elsewhere')).json).toEqual([]);
    // a query that looks like a pattern is plain text
    expect((await get(`/api/tasks?q=${encodeURIComponent('.*')}`)).json).toEqual([]);
    expect((await get(`/api/tasks?q=${encodeURIComponent('(a+)+$[')}`)).status).toBe(200);
    // with a page
    const page = (await get('/api/tasks?q=the&limit=1')).json;
    expect(page.total).toBe(4);
    expect(page.tasks).toHaveLength(1);
    expect(page.tasks[0]).toHaveProperty('match');
  });

  it('/api/work?q= finds an item by its number (work-N, #N, N) and by words', async () => {
    const { get, board } = await world();
    const a = board.start('anna', { title: 'Inbox search', repo: 'acme/dop', product: 'dop', kind: 'feature' }).item;
    board.start('anna', { title: 'Release notes', kind: 'docs' });
    for (const q of [`work-${a.id}`, `%23${a.id}`, String(a.id), 'INBOX%20SEARCH']) {
      const r = await get(`/api/work?status=all&q=${q}`);
      expect(r.json.items.map((x: any) => x.id), q).toEqual([a.id]);
    }
  });
});
