/**
 * The whole Jira issue in the task (docs/jira.md "The whole ticket"): ADF to Markdown with the issue's pictures, every
 * comment page, the 64 KB cap with its marker, attachments with their limits, 429 on a download, and the loop's sync of
 * one ticket: heard once whether a poll or the sync reads it first, a deleted comment marked, a webhook that relaxes polling.
 */
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { memState } from '../../state/test/stores.js';
import { Daemon, JiraClient, Operator, ScriptedModel, TicketMedia, adfMarkdown, capText, jiraTracker, RELAXED_MS, TEXT_MAX, TRUNCATED, type FetchLike, type JiraAttachment } from '../src/index.js';
import { loadCatalogue } from '@devops-operator/resources';

const SITE = 'https://acme.atlassian.net';
const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, marks?: unknown[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) });
const SHOT: JiraAttachment = { id: '10001', filename: 'error.png', mimeType: 'image/png', size: 68, author: 'Bob', created: Date.UTC(2026, 11, 1) };
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a0e1d8f90000000049454e44ae426082', 'hex');

describe('ADF to Markdown', () => {
  it('headings, marks, links, lists, code, quotes, tables, mentions, task lists; a picture of the issue by its id', () => {
    const md = adfMarkdown(doc(
      { type: 'heading', attrs: { level: 2 }, content: [t('Deploy failed')] },
      p(t('The '), t('api', [{ type: 'strong' }]), t(' is '), t('down', [{ type: 'em' }]), t(', see '), t('the run', [{ type: 'link', attrs: { href: 'https://ci.example.com/run/812' } }]), t(' and '), t('kubectl get pods', [{ type: 'code' }]), { type: 'hardBreak' }, { type: 'mention', attrs: { text: '@Anna' } }),
      { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('one'))] }, { type: 'listItem', content: [p(t('two')), { type: 'orderedList', content: [{ type: 'listItem', content: [p(t('two a'))] }] }] }] },
      { type: 'codeBlock', attrs: { language: 'bash' }, content: [t('kubectl rollout undo deploy/api\necho ok')] },
      { type: 'blockquote', content: [p(t('quoted'))] },
      { type: 'table', content: [
        { type: 'tableRow', content: [{ type: 'tableHeader', content: [p(t('pod'))] }, { type: 'tableHeader', content: [p(t('state'))] }] },
        { type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('api-1'))] }, { type: 'tableCell', content: [p(t('CrashLoop|Back'))] }] },
      ] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'f6c1-uuid', type: 'file', collection: 'jira-1', alt: 'error.png' } }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x', type: 'file', alt: 'gone.png' } }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'external', url: 'https://img.example.com/a.png', alt: 'outside' } }] },
      { type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'DONE' }, content: [t('roll back')] }, { type: 'taskItem', attrs: { state: 'TODO' }, content: [t('post-mortem')] }] },
      p(t('a link '), t('javascript', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }])),
    ), [SHOT]);
    expect(md).toBe([
      '## Deploy failed',
      'The **api** is _down_, see [the run](https://ci.example.com/run/812) and `kubectl get pods`\n@Anna',
      '- one\n- two\n   1. two a',
      '```bash\nkubectl rollout undo deploy/api\necho ok\n```',
      '> quoted',
      '| pod | state |\n| --- | --- |\n| api-1 | CrashLoop\\|Back |',
      '![error.png](attachment:10001)',
      '[attachment: gone.png]',
      '[outside](https://img.example.com/a.png)',
      '- [x] roll back\n- [ ] post-mortem',
      'a link javascript',
    ].join('\n\n'));
  });

  it('a text over 64 KB is cut with the marker', () => {
    const long = 'x'.repeat(TEXT_MAX + 10);
    const c = capText(long);
    expect(c.length).toBe(TEXT_MAX);
    expect(c.endsWith(TRUNCATED)).toBe(true);
    expect(capText('short')).toBe('short');
  });
});

/** Jira with one issue PLAT-1: `n` comments, the picture above, answers by path. */
function fakeJira(o: { n: number; big?: boolean; throttle?: number }) {
  const calls: string[] = [];
  const comments = Array.from({ length: o.n }, (_, i) => ({
    id: String(1000 + i), author: { displayName: i % 2 ? 'Bob' : 'Eve' }, created: new Date(Date.UTC(2026, 11, 1, 10, i)).toISOString(),
    body: doc(p(t(`comment ${i}`, i === 0 ? [{ type: 'strong' }] : undefined)), ...(i === 1 ? [{ type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', alt: 'error.png' } }] }] : [])),
    properties: i === 2 ? [{ key: 'devops-operator', value: { once: 'PLAT-1:report:1' } }] : [],
  }));
  let throttle = o.throttle ?? 0;
  const res = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), arrayBuffer: async () => { const b = body as Buffer; return b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer; } });
  const files = [{ id: SHOT.id, filename: SHOT.filename, mimeType: 'image/png', size: PNG.length, author: { displayName: 'Bob' }, created: '2026-12-01T10:00:00.000+0000' },
    { id: '10002', filename: 'dump.bin', mimeType: 'application/octet-stream', size: o.big ? 11 * 1024 * 1024 : 40, author: { displayName: 'Eve' } }];
  const f: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}${u.search}`);
    if (u.pathname.startsWith('/rest/api/3/attachment/content/')) {
      if (throttle > 0) { throttle--; return res(429, '', { 'retry-after': '3' }); }
      const id = u.pathname.split('/').pop();
      return id === SHOT.id ? res(200, PNG, { 'content-length': String(PNG.length) }) : res(200, Buffer.alloc(40, 1), { 'content-length': '40' });
    }
    if (u.pathname === '/rest/api/3/issue/PLAT-1') return res(200, { key: 'PLAT-1', fields: { summary: 'api down', status: { name: 'In Progress' }, description: doc(p(t('see '), t('this', [{ type: 'strong' }])), { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', alt: 'error.png' } }] }), attachment: files } });
    if (u.pathname === '/rest/api/3/issue/PLAT-1/comment') {
      const start = Number(u.searchParams.get('startAt') ?? 0), max = Number(u.searchParams.get('maxResults') ?? 50);
      const list = u.searchParams.get('orderBy') === '-created' ? [...comments].reverse() : comments;
      return res(200, { startAt: start, maxResults: max, total: comments.length, comments: list.slice(start, start + max) });
    }
    if (u.pathname === '/rest/api/3/search/jql') return res(200, { issues: [{ key: 'PLAT-1', fields: { summary: 'api down', labels: [] } }], isLast: true });
    return res(404, { errorMessages: ['nope'] });
  };
  return { f, calls, comments };
}
const clientOf = (f: FetchLike, slept: number[] = []) => new JiraClient({ site: SITE, auth: async () => 'bot@acme.example:tok', fetch: f, sleep: async (ms) => { slept.push(ms); } });

describe('the whole issue', () => {
  it('reads every comment page (230 comments: 3 pages of 100), Markdown with the picture, core\'s own marked', async () => {
    const j = fakeJira({ n: 230 });
    const full = await clientOf(j.f).fullIssue('PLAT-1');
    expect(j.calls.filter((c) => c.includes('/comment'))).toEqual([0, 100, 200].map((s) => `GET /rest/api/3/issue/PLAT-1/comment?orderBy=created&startAt=${s}&maxResults=100&expand=properties`));
    expect(full.comments).toHaveLength(230);
    expect(full.comments[0]).toMatchObject({ id: '1000', author: 'Eve', text: 'comment 0', markdown: '**comment 0**', own: false });
    expect(full.comments[1]!.markdown).toBe('comment 1\n\n![error.png](attachment:10001)');
    expect(full.comments[2]!.own).toBe(true);
    expect(full.description).toBe('see **this**\n\n![error.png](attachment:10001)');
    expect(full).toMatchObject({ summary: 'api down', status: 'In Progress', url: `${SITE}/browse/PLAT-1` });
    expect(full.attachments.map((a) => [a.id, a.filename, a.size])).toEqual([['10001', 'error.png', PNG.length], ['10002', 'dump.bin', 40]]);
  });

  it('a download waits on 429 (Retry-After), then gives the bytes; a file above the limit is refused by its length', async () => {
    const j = fakeJira({ n: 0, throttle: 2 });
    const slept: number[] = [];
    const c = clientOf(j.f, slept);
    expect(await c.attachmentContent('10001', 1024)).toEqual(PNG);
    expect(slept).toEqual([3000, 3000]);
    await expect(c.attachmentContent('10001', 10)).rejects.toMatchObject({ status: 413 });
    await expect(c.attachmentContent('../x', 10)).rejects.toThrow(/a number/);
  });
});

describe('TicketMedia', () => {
  it('keeps files within the per-file and per-task limits; one above is listed with the reason, never read', async () => {
    const store = memState();
    const dir = mkdtempSync(join(tmpdir(), 'dop-media-'));
    const m = new TicketMedia({ dir, store, fileMax: 100, taskMax: 150 });
    const got: string[] = [];
    const get = async (id: string) => { got.push(id); return Buffer.alloc(id === '3' ? 90 : 80, 7); };
    const r = await m.take('PLAT-1', 'jira:platform', [
      { id: '1', filename: 'a.png', mimeType: 'image/png', size: 80 },
      { id: '2', filename: 'huge.zip', mimeType: 'application/zip', size: 5000 },
      { id: '3', filename: 'b.log', mimeType: 'text/plain', size: 90 },
    ], get);
    expect(r).toEqual({ stored: ['1'], skipped: ['2', '3'], errors: [] });
    expect(got).toEqual(['1']);
    expect(m.list('PLAT-1').map((x) => [x.id, x.stored, x.why ?? ''])).toEqual([['1', true, ''], ['2', false, 'larger than 0 MB (0 MB): open it in the ticket'], ['3', false, 'the files of this task are kept up to 0 MB: open it in the ticket']]);
    expect(m.read('PLAT-1', '1')).toMatchObject({ inline: true, row: { name: 'a.png' } });
    expect(m.read('PLAT-1', '2')).toBeUndefined();
    expect(m.read('PLAT-1', '../../etc')).toBeUndefined();
    // a second look reads nothing again
    expect((await m.take('PLAT-1', 'jira:platform', [{ id: '1', filename: 'a.png', mimeType: 'image/png', size: 80 }], get)).stored).toEqual([]);
    // a failed download is not written down: tried again next time
    const e = await m.take('PLAT-2', 'jira:platform', [{ id: '9', filename: 'x.svg', mimeType: 'image/svg+xml', size: 10 }], async () => { throw new Error('socket hang up'); });
    expect(e.errors).toEqual(['9: socket hang up']);
    expect(m.list('PLAT-2')).toEqual([]);
    // an SVG is never shown inline
    await m.take('PLAT-2', 'jira:platform', [{ id: '9', filename: 'x.svg', mimeType: 'image/svg+xml', size: 10 }], async () => Buffer.from('<svg/>'));
    expect(m.read('PLAT-2', '9')!.inline).toBe(false);
    // no task key becomes a path
    expect(readdirSync(dir).every((d) => /^[0-9a-f]{32}$/.test(d))).toBe(true);
  });
});

function world(j: ReturnType<typeof fakeJira>, o: { media?: boolean } = {}) {
  let now = Date.UTC(2026, 11, 2);
  const store = memState({ now: () => now });
  const catalogue = loadCatalogue(join(import.meta.dirname, '../../../examples/agents'));
  const operator = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'core-1', now: () => now } as ConstructorParameters<typeof Operator>[0]);
  const tracker = jiraTracker(clientOf(j.f), { source: 'jira:platform', jql: 'project = PLAT', once: store });
  const dir = mkdtempSync(join(tmpdir(), 'dop-media-'));
  const media = o.media ? new TicketMedia({ dir, store }) : undefined;
  const daemon = new Daemon({ operator, store, trackers: [tracker], now: () => now, ...(media ? { media } : {}) });
  store.audit({ task: 'PLAT-1', actor: 'jira:platform', kind: 'ticket', data: { key: 'PLAT-1', title: 'api down' } });
  // known to the intake, and waiting on its requester: the loop reads its comments but runs no step
  store.markSeen('jira:platform', 'PLAT-1');
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'api down', state: 'Clarifying' });
  return { store, daemon, tracker, media, dir, tick: (ms: number) => { now += ms; } };
}

describe('the loop reads a ticket whole', () => {
  it('a sync hears each person\'s comment once, keeps its Markdown, keeps the files; a later poll hears nothing again', async () => {
    const j = fakeJira({ n: 60 });
    const w = world(j, { media: true });
    const r = await w.daemon.syncTicket('jira:platform', 'PLAT-1');
    expect(r).toMatchObject({ heard: 59, comments: 60, deleted: 0, stored: 2, skipped: 0 });
    expect(w.store.auditOf(['ticket.comment'], { task: 'PLAT-1' })).toHaveLength(59);
    const rich = w.store.auditOf(['ticket.comment.full'], { task: 'PLAT-1' }).map((x) => x.data as { id: string; markdown: string });
    expect(rich.find((x) => x.id === '1001')!.markdown).toContain('![error.png](attachment:10001)');
    expect(w.store.auditOf(['ticket.full'], { task: 'PLAT-1' })[0]!.data).toMatchObject({ description: 'see **this**\n\n![error.png](attachment:10001)', status: 'In Progress' });
    expect(w.media!.read('PLAT-1', '10001')!.body).toEqual(PNG);
    // the poll reads the newest 50 and hears none of them again; the ticket is seen for the first time, so it is synced
    const before = j.calls.length;
    const t = await w.daemon.tick();
    await w.daemon.syncsIdle();
    expect(t.heard ?? []).toEqual([]);
    expect(j.calls.slice(before).some((c) => c.startsWith('GET /rest/api/3/issue/PLAT-1/comment?orderBy=-created'))).toBe(true);
    expect(w.store.auditOf(['ticket.comment'], { task: 'PLAT-1' })).toHaveLength(59);
    // the second sync writes nothing new and downloads nothing again
    const n = w.store.auditOf(['ticket.comment.full', 'ticket.full', 'ticket.attachment'], { task: 'PLAT-1' }).length;
    const c0 = j.calls.filter((c) => c.includes('/attachment/content/')).length;
    expect(await w.daemon.syncTicket('jira:platform', 'PLAT-1')).toMatchObject({ heard: 0, stored: 0 });
    expect(w.store.auditOf(['ticket.comment.full', 'ticket.full', 'ticket.attachment'], { task: 'PLAT-1' })).toHaveLength(n);
    expect(j.calls.filter((c) => c.includes('/attachment/content/'))).toHaveLength(c0);
  });

  it('a comment heard by a poll first is not heard again by the sync; one deleted in Jira is marked deleted', async () => {
    const j = fakeJira({ n: 5 });
    const w = world(j);
    await w.daemon.tick();
    await w.daemon.syncsIdle();
    expect(w.store.auditOf(['ticket.comment'], { task: 'PLAT-1' })).toHaveLength(4);
    j.comments.splice(3, 1); // comment 1003 deleted
    const r = await w.daemon.syncTicket('jira:platform', 'PLAT-1');
    expect(r).toMatchObject({ heard: 0, deleted: 1 });
    expect(w.store.auditOf(['ticket.comment.deleted'], { task: 'PLAT-1' }).map((x) => (x.data as { id: string }).id)).toEqual(['1003']);
    expect((await w.daemon.syncTicket('jira:platform', 'PLAT-1'))!.deleted).toBe(0);
  });

  it('a ticket of another intake, an ended task, or no task is not read', async () => {
    const j = fakeJira({ n: 1 });
    const w = world(j);
    expect(w.daemon.webhook('jira:platform', 'PLAT-404')).toEqual({ sync: false, why: 'no task for this ticket' });
    expect(w.daemon.webhook('jira:other', 'PLAT-1')).toEqual({ sync: false, why: 'the ticket is not of this intake' });
    w.store.setTaskState('PLAT-1', 'Done');
    expect(w.daemon.webhook('jira:platform', 'PLAT-1')).toEqual({ sync: false, why: 'its task has ended' });
    expect(await w.daemon.syncTicket('jira:platform', 'PLAT-1')).toBeUndefined();
    expect(j.calls).toEqual([]);
  });

  it('while webhooks come, comments are polled only every 15 minutes; without them, every tick', async () => {
    const j = fakeJira({ n: 1 });
    const w = world(j);
    const reads = () => j.calls.filter((c) => c.startsWith('GET /rest/api/3/issue/PLAT-1/comment?orderBy=-created')).length;
    await w.daemon.tick(); // first look
    await w.daemon.syncsIdle();
    w.tick(60_000); await w.daemon.tick();
    expect(reads()).toBe(2); // the first look, then the one the changed-issues search asked for
    expect(w.daemon.webhook('jira:platform', 'PLAT-1')).toEqual({ sync: true });
    await w.daemon.syncsIdle();
    const n = j.calls.filter((c) => c.startsWith('POST /rest/api/3/search/jql')).length;
    w.tick(60_000); await w.daemon.tick();
    w.tick(60_000); await w.daemon.tick();
    // the intake poll goes on; the comment poll waits
    expect(j.calls.filter((c) => c.startsWith('POST /rest/api/3/search/jql')).length).toBe(n + 2);
    w.tick(RELAXED_MS); await w.daemon.tick();
    expect(j.calls.filter((c) => c.startsWith('POST /rest/api/3/search/jql')).length).toBe(n + 4);
    expect(w.daemon.webhookHealthy('jira:platform')).toBe(true);
    expect(existsSync(w.dir)).toBe(true);
  });
});
