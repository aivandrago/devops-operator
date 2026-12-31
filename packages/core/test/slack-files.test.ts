/**
 * Files of a task's Slack thread (SPEC §7.1, slack-files.ts): kept in the one cache of the ticket's files with its
 * limits, read with the bot token, a snippet's text kept for the page, written down once (a second look, a restart),
 * deletions marked, "no access (needs files:read)" without the scope; the service reads them from messages, its
 * thread on binding and after a start; the task page's list and the file's address serve them like Jira's.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { memConnections, memState as mem } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, ConnectionService, NO_ACCESS, Operator, ScriptedModel, SlackError, SlackFiles, SlackService, TEXT_CUT, SLACK_TEXT_MAX, TicketMedia, fileText, slackDownload,
  type FileMessage, type ModelPort, type SlackDownload, type SlackFetch, type SlackFile, type SlackLogin, type WsLike,
} from '../src/index.js';

const memState = (): StateStore => mem() as unknown as StateStore;
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const LOG = Buffer.from('2026-12-30 ERROR disk full on /var\n2026-12-30 ERROR retry\n');

/** Slack's files as these tests know them; `denied` answers missing_scope, `gone` file_deleted. */
function slackWorld() {
  const files = new Map<string, SlackFile & { body: Buffer }>();
  const thread: FileMessage[] = [];
  const s = { denied: false, gone: new Set<string>(), calls: [] as { method: string; args: Record<string, unknown> }[], downloads: [] as { url: string; token: string }[] };
  const add = (f: SlackFile & { body: Buffer }) => { files.set(f.id, f); return { id: f.id, name: f.name } as SlackFile; };
  const web = {
    call: async <T,>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
      s.calls.push({ method, args });
      if (method === 'files.info') {
        if (s.denied) throw new SlackError('Slack files.info: missing_scope', 'missing_scope');
        const f = files.get(String(args.file));
        if (!f || s.gone.has(f.id)) throw new SlackError('Slack files.info: file_deleted', 'file_deleted');
        const rest: SlackFile = { ...f };
        delete (rest as { body?: Buffer }).body;
        return { file: { ...rest, size: f.body.length, url_private_download: `https://files.slack.com/files-pri/T1-${f.id}/download/${f.name}`, permalink: `https://acme.slack.com/files/U1/${f.id}` } } as T;
      }
      if (method === 'conversations.replies') return { messages: thread } as T;
      throw new SlackError(`Slack ${method}: unknown_method`, 'unknown_method');
    },
  };
  const download: SlackDownload = async (url, token, max) => {
    s.downloads.push({ url, token });
    const id = /T1-(F[A-Z0-9]+)\//.exec(url)![1]!;
    const b = files.get(id)!.body;
    if (b.length > max) throw Object.assign(new Error('too big'), { status: 413 });
    return b;
  };
  return { s, files, thread, add, web, download };
}

function setup(o: { fileMax?: number; taskMax?: number } = {}) {
  const store = memState();
  const dir = mkdtempSync(join(tmpdir(), 'dop-slack-files-'));
  const media = new TicketMedia({ dir, store, ...o });
  const w = slackWorld();
  const files = new SlackFiles({ web: w.web, token: async () => 'xoxb-bot', media, store, botUserId: 'UBOT', download: w.download });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'disk full', state: 'Executing' });
  return { store, media, files, w, dir };
}

const rows = (store: StateStore, task = 'PLAT-1') => store.auditOf(['slack.file'], { task });

describe('the files of a task\'s Slack thread', () => {
  it('keeps a picture and a log with its text, once; a second look and a restart write nothing new', async () => {
    const { store, media, files, w, dir } = setup();
    const pic = w.add({ id: 'F0PIC0001', name: 'df.png', mimetype: 'image/png', user: 'U1', created: 1_800_000_000, body: PNG });
    const log = w.add({ id: 'F0LOG0001', name: 'api.log', mimetype: 'text/plain', mode: 'snippet', user: 'U2', body: LOG });
    const m: FileMessage = { channel: 'C1', ts: '1.2', thread_ts: '1.1', user: 'U1', files: [pic, log] };
    const r = await files.fromMessage('PLAT-1', m);
    expect(r.stored).toEqual(['F0PIC0001', 'F0LOG0001']);
    expect(w.s.downloads.every((d) => d.token === 'xoxb-bot' && d.url.startsWith('https://files.slack.com/'))).toBe(true);
    const list = media.list('PLAT-1');
    expect(list.map((x) => [x.id, x.source, x.stored, x.channel, x.ts, x.thread, x.author])).toEqual([
      ['F0PIC0001', 'slack', true, 'C1', '1.2', '1.1', 'U1'], ['F0LOG0001', 'slack', true, 'C1', '1.2', '1.1', 'U2']]);
    expect(list[0]!.created).toBe(1_800_000_000_000);
    expect(list[0]!.link).toBe('https://acme.slack.com/files/U1/F0PIC0001');
    expect(list[0]!.text).toBeUndefined();
    expect(list[1]!.text).toBe(LOG.toString());
    expect(media.read('PLAT-1', 'F0PIC0001')).toMatchObject({ inline: true });
    expect(media.read('PLAT-1', 'F0LOG0001')).toMatchObject({ inline: false });
    // again: the same message, then the thread read
    w.thread.push({ channel: 'C1', ts: '1.1', user: 'U3', text: 'root' } as FileMessage, m);
    await files.fromMessage('PLAT-1', m);
    await files.readThread('PLAT-1', 'C1', '1.1');
    expect(rows(store)).toHaveLength(2);
    // a restart: a new cache object over the same folder and audit
    const again = new SlackFiles({ web: w.web, token: async () => 'xoxb-bot', media: new TicketMedia({ dir, store }), store, botUserId: 'UBOT', download: w.download });
    await again.readThread('PLAT-1', 'C1', '1.1');
    expect(rows(store)).toHaveLength(2);
    expect(w.s.downloads).toHaveLength(2);
  });

  it('two looks at once write each file once', async () => {
    const { store, files, w } = setup();
    const f = w.add({ id: 'F0RACE001', name: 'a.png', mimetype: 'image/png', body: PNG });
    const m: FileMessage = { channel: 'C1', ts: '1.1', user: 'U1', files: [f] };
    w.thread.push(m);
    await Promise.all([files.fromMessage('PLAT-1', m), files.readThread('PLAT-1', 'C1', '1.1'), files.fromMessage('PLAT-1', m)]);
    expect(rows(store)).toHaveLength(1);
  });

  it('reads the message that started the thread; skips the bot\'s own; marks a file gone from the thread deleted', async () => {
    const { store, media, files, w } = setup();
    const root = w.add({ id: 'F0ROOT001', name: 'trace.txt', mimetype: 'text/plain', body: Buffer.from('trace') });
    const mine = w.add({ id: 'F0BOT0001', name: 'bot.png', mimetype: 'image/png', body: PNG });
    const later = w.add({ id: 'F0LATE001', name: 'late.png', mimetype: 'image/png', body: PNG });
    w.thread.push({ channel: 'C1', ts: '1.1', user: 'U1', files: [root] }, { channel: 'C1', ts: '1.2', user: 'UBOT', bot_id: 'B1', files: [mine] }, { channel: 'C1', ts: '1.3', user: 'U2', files: [later] });
    const r = await files.readThread('PLAT-1', 'C1', '1.1');
    expect(r.stored).toEqual(['F0ROOT001', 'F0LATE001']);
    expect(media.list('PLAT-1').map((x) => [x.id, x.thread])).toEqual([['F0ROOT001', '1.1'], ['F0LATE001', '1.1']]);
    // the reply with late.png is deleted, the root's file is tombstoned
    w.thread.splice(1, 2);
    w.thread[0] = { ...w.thread[0]!, files: [{ id: 'F0ROOT001', mode: 'tombstone' }] };
    const r2 = await files.readThread('PLAT-1', 'C1', '1.1');
    expect(r2.deleted.sort()).toEqual(['F0LATE001', 'F0ROOT001']);
    const l = media.list('PLAT-1');
    expect(l.map((x) => [x.id, x.deleted, x.stored, x.why])).toEqual([['F0ROOT001', true, false, 'deleted in Slack'], ['F0LATE001', true, false, 'deleted in Slack']]);
    expect(l[0]!.text).toBeUndefined();
    expect(media.read('PLAT-1', 'F0LATE001')).toBeUndefined();
    // read again: nothing new
    await files.readThread('PLAT-1', 'C1', '1.1');
    expect(rows(store)).toHaveLength(4);
  });

  it('a file posted outside the thread (a message that names the task) is not deleted by a read of the thread', async () => {
    const { media, files, w } = setup();
    const f = w.add({ id: 'F0ELSE001', name: 'x.png', mimetype: 'image/png', body: PNG });
    await files.fromMessage('PLAT-1', { channel: 'C2', ts: '5.5', user: 'U1', files: [f] });
    await files.readThread('PLAT-1', 'C1', '1.1');
    expect(media.list('PLAT-1')[0]).toMatchObject({ id: 'F0ELSE001', stored: true });
    expect(media.list('PLAT-1')[0]!.deleted).toBeUndefined();
  });

  it('file_deleted: marked on every task that kept it, its bytes removed', async () => {
    const { store, media, files, w, dir } = setup();
    store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'other', state: 'Executing' });
    const f = w.add({ id: 'F0BOTH001', name: 'x.png', mimetype: 'image/png', body: PNG });
    await files.fromMessage('PLAT-1', { channel: 'C1', ts: '1.1', user: 'U1', files: [f] });
    await files.fromMessage('PLAT-2', { channel: 'C1', ts: '1.1', user: 'U1', files: [f] });
    expect(files.gone('F0BOTH001').sort()).toEqual(['PLAT-1', 'PLAT-2']);
    expect(files.gone('F0BOTH001')).toEqual([]);
    expect(media.list('PLAT-2')[0]).toMatchObject({ deleted: true, stored: false });
    const left = readdirSync(dir, { recursive: true }).map(String).filter((x) => x.endsWith('F0BOTH001'));
    expect(left).toEqual([]);
  });

  it('without files:read: listed as no access, once; read by itself when the scope is added', async () => {
    const { store, media, files, w } = setup();
    w.s.denied = true;
    const f = w.add({ id: 'F0SCOPE01', name: 'shot.png', mimetype: 'image/png', body: PNG });
    const m: FileMessage = { channel: 'C1', ts: '1.1', user: 'U1', files: [f] };
    w.thread.push(m);
    await files.fromMessage('PLAT-1', m);
    expect(media.list('PLAT-1')[0]).toMatchObject({ id: 'F0SCOPE01', name: 'shot.png', stored: false, why: NO_ACCESS, retry: true });
    expect(NO_ACCESS).toBe('no access (needs files:read)');
    await files.readThread('PLAT-1', 'C1', '1.1');
    await files.fromMessage('PLAT-1', m);
    expect(rows(store)).toHaveLength(1);
    w.s.denied = false;
    await files.readThread('PLAT-1', 'C1', '1.1');
    expect(media.list('PLAT-1')[0]).toMatchObject({ stored: true });
    expect(media.list('PLAT-1')[0]!.retry).toBeUndefined();
    expect(rows(store)).toHaveLength(2);
  });

  it('the limits are the task\'s, Jira\'s and Slack\'s files together; a large one is listed with a link to Slack', async () => {
    const { media, files, w } = setup({ fileMax: 100, taskMax: 150 });
    await media.take('PLAT-1', 'jira:platform', [{ id: '10001', filename: 'j.bin', mimeType: 'application/octet-stream', size: 90 }], async () => Buffer.alloc(90));
    const big = w.add({ id: 'F0BIG0001', name: 'big.bin', mimetype: 'application/octet-stream', body: Buffer.alloc(200) });
    const fits = w.add({ id: 'F0FIT0001', name: 'fit.bin', mimetype: 'application/octet-stream', body: Buffer.alloc(80) });
    await files.fromMessage('PLAT-1', { channel: 'C1', ts: '1.1', user: 'U1', files: [big, fits] });
    const l = media.list('PLAT-1');
    expect(l.map((x) => [x.id, x.source, x.stored])).toEqual([['10001', 'jira', true], ['F0BIG0001', 'slack', false], ['F0FIT0001', 'slack', false]]);
    expect(l[1]!.why).toMatch(/^larger than 0 MB .*: open it in Slack$/);
    expect(l[2]!.why).toMatch(/kept up to .*: open it in Slack$/);
    expect(l[1]!.link).toBe('https://acme.slack.com/files/U1/F0BIG0001');
  });

  it('external files and files hidden by a plan limit are listed, not read', async () => {
    const { media, files, w } = setup();
    w.add({ id: 'F0EXT0001', name: 'doc', mimetype: 'application/vnd.google-apps.document', is_external: true, body: Buffer.alloc(0) });
    w.add({ id: 'F0HID0001', name: 'old.png', mimetype: 'image/png', mode: 'hidden_by_limit', body: PNG });
    await files.fromMessage('PLAT-1', { channel: 'C1', ts: '1.1', user: 'U1', files: [{ id: 'F0EXT0001' }, { id: 'F0HID0001' }] });
    expect(media.list('PLAT-1').map((x) => [x.stored, x.why])).toEqual([[false, 'kept outside Slack: open it in Slack'], [false, 'hidden by Slack (the workspace\'s file limit)']]);
    expect(w.s.downloads).toHaveLength(0);
  });

  it('fileText: snippets and text types, capped; binaries and pictures have none', () => {
    expect(fileText({ mime: 'application/json' }, Buffer.from('{"a":1}'))).toBe('{"a":1}');
    expect(fileText({ mime: 'application/octet-stream', mode: 'snippet' }, Buffer.from('x=1'))).toBe('x=1');
    expect(fileText({ mime: 'image/png' }, PNG)).toBeUndefined();
    expect(fileText({ mime: 'text/plain' }, Buffer.from([65, 0, 66]))).toBeUndefined();
    const long = fileText({ mime: 'text/plain' }, Buffer.from('a'.repeat(SLACK_TEXT_MAX + 50)))!;
    expect(long.length).toBe(SLACK_TEXT_MAX);
    expect(long.endsWith(TEXT_CUT)).toBe(true);
  });

  it('slackDownload: the token only to slack.com, a sign-in page is no access, capped', async () => {
    const seen: { url: string; auth: string }[] = [];
    const resp = (status: number, body: Buffer, h: Record<string, string> = {}) => ({ status, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer });
    let next = resp(200, PNG, { 'content-type': 'image/png' });
    const dl = slackDownload(async (url, init) => { seen.push({ url, auth: init.headers.Authorization! }); return next; });
    expect(await dl('https://files.slack.com/files-pri/T1-F1/x.png', 'xoxb-1', 100)).toEqual(PNG);
    expect(seen[0]!.auth).toBe('Bearer xoxb-1');
    await expect(dl('https://evil.example/files.slack.com/x', 'xoxb-1', 100)).rejects.toThrow(/not a Slack address/);
    await expect(dl('http://files.slack.com/x', 'xoxb-1', 100)).rejects.toThrow(/not a Slack address/);
    expect(seen).toHaveLength(1);
    next = resp(200, Buffer.from('<html>sign in</html>'), { 'content-type': 'text/html; charset=utf-8' });
    await expect(dl('https://files.slack.com/x', 't', 100)).rejects.toMatchObject({ denied: NO_ACCESS });
    next = resp(200, Buffer.alloc(10), { 'content-length': '500' });
    await expect(dl('https://files.slack.com/x', 't', 100)).rejects.toMatchObject({ status: 413 });
    next = resp(200, Buffer.alloc(200));
    await expect(dl('https://files.slack.com/x', 't', 100)).rejects.toMatchObject({ status: 413 });
  });
});

// ---------------------------------------------------------------- the service: messages, binding, a restart

class Ws implements WsLike {
  sent: string[] = []; on: Record<string, ((e: { data?: unknown }) => void)[]> = {};
  send(d: string) { this.sent.push(d); }
  close() {}
  addEventListener(t: string, f: (e: { data?: unknown }) => void) { (this.on[t] ??= []).push(f); }
  event(event: Record<string, unknown>) { for (const f of this.on.message!) f({ data: JSON.stringify({ envelope_id: `e${this.sent.length}`, type: 'events_api', payload: { event } }) }); }
}

function fakeSlack(world: ReturnType<typeof slackWorld>) {
  const fetch: SlackFetch = async (url, init) => {
    const method = url.split('/').pop()!;
    const args = JSON.parse(init.body) as Record<string, unknown>;
    const j: Record<string, unknown> | undefined = {
      'auth.test': { user_id: 'UBOT' }, 'apps.connections.open': { url: 'wss://x' },
      'users.conversations': { channels: [{ id: 'C1', name: 'devops' }] }, 'chat.getPermalink': { permalink: 'https://s/p' },
    }[method];
    if (j) return { status: 200, headers: { get: () => null }, json: async () => ({ ok: true, ...j }) };
    const out = await world.web.call<Record<string, unknown>>(method, args).then((r) => ({ ok: true, ...r }), (e: SlackError) => ({ ok: false, error: e.code }));
    return { status: 200, headers: { get: () => null }, json: async () => out };
  };
  return fetch;
}

const noModel = { complete: async () => { throw new Error('no model in this test'); } } as unknown as ModelPort;
const flush = () => new Promise((r) => setTimeout(r, 20));

function service(store: StateStore, media: TicketMedia, world: ReturnType<typeof slackWorld>) {
  const sockets: Ws[] = [];
  const login: SlackLogin = { name: 'ops', version: '1', enabled: () => true, spec: { type: 'slack', channels: 'auto', coordinator: 'c', sort: 'mentions' }, tokens: async () => ({ botToken: 'xoxb-1', appToken: 'xapp-1' }) };
  const svc = new SlackService({
    store, workspace: 'acme', logins: () => [login], model: noModel, modelId: () => 'h', writes: () => true, fetch: fakeSlack(world), ws: () => { const w = new Ws(); sockets.push(w); return w; },
    openTasks: () => store.listTasks({ workspace: 'acme' }).filter((t) => t.state !== 'Done').map((t) => ({ key: t.key, title: t.title })), media, download: world.download,
  });
  return { svc, sockets };
}

describe('the Slack service and the files of task threads', () => {
  it('a file posted in the thread, the root\'s file when the task is named, file_deleted, and the threads read again after a start', async () => {
    const store = memState();
    const dir = mkdtempSync(join(tmpdir(), 'dop-slack-files-svc-'));
    const media = new TicketMedia({ dir, store });
    const world = slackWorld();
    store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'The build host disk is full', state: 'Executing' });
    const a = service(store, media, world);
    await a.svc.tick();
    // someone's thread: its first message has a screenshot; a reply names the task
    const shot = world.add({ id: 'F0SHOT001', name: 'df.png', mimetype: 'image/png', body: PNG });
    world.thread.push({ channel: 'C1', ts: '1700000000.0001', user: 'U1', files: [shot] });
    const named = { type: 'message', channel: 'C1', user: 'U2', ts: '1700000000.0002', thread_ts: '1700000000.0001', text: 'this is PLAT-1' };
    world.thread.push(named);
    a.sockets[0]!.event(named);
    await flush(); await a.svc.filesIdle();
    expect(media.list('PLAT-1').map((x) => [x.id, x.stored, x.thread])).toEqual([['F0SHOT001', true, '1700000000.0001']]);
    // a log posted in the thread (subtype file_share), no text: the context names it
    const log = world.add({ id: 'F0LOG0002', name: 'api.log', mimetype: 'text/plain', body: LOG });
    const posted = { type: 'message', subtype: 'file_share', channel: 'C1', user: 'U3', ts: '1700000000.0003', thread_ts: '1700000000.0001', text: '', files: [log] };
    world.thread.push(posted);
    a.sockets[0]!.event(posted);
    await flush(); await a.svc.filesIdle();
    expect(media.list('PLAT-1').map((x) => x.id)).toEqual(['F0SHOT001', 'F0LOG0002']);
    expect(media.list('PLAT-1')[1]!.text).toBe(LOG.toString());
    expect(store.auditOf(['slack.context'], { task: 'PLAT-1' }).map((r) => (r.data as { text: string }).text)).toEqual(['this is PLAT-1', '[files: api.log]']);
    // deleted in Slack
    a.sockets[0]!.event({ type: 'file_deleted', file_id: 'F0SHOT001' });
    await flush();
    expect(media.list('PLAT-1')[0]).toMatchObject({ id: 'F0SHOT001', deleted: true, stored: false });
    // the message with the log deleted
    a.sockets[0]!.event({ type: 'message', subtype: 'message_deleted', channel: 'C1', ts: '1700000000.0003', previous_message: { files: [{ id: 'F0LOG0002' }] } });
    await flush();
    expect(media.list('PLAT-1')[1]).toMatchObject({ id: 'F0LOG0002', deleted: true });
    const n = store.auditOf(['slack.file']).length;
    await a.svc.close();
    // while away: a new file in the thread; after a start the thread is read again, the known ones stay as they are
    const late = world.add({ id: 'F0AWAY001', name: 'away.png', mimetype: 'image/png', body: PNG });
    world.thread.push({ channel: 'C1', ts: '1700000000.0009', thread_ts: '1700000000.0001', user: 'U1', files: [late] });
    const b = service(store, new TicketMedia({ dir, store }), world);
    await b.svc.tick();
    await b.svc.filesIdle();
    expect(store.auditOf(['slack.file']).length).toBe(n + 1);
    expect(media.list('PLAT-1').map((x) => [x.id, x.stored])).toEqual([['F0SHOT001', false], ['F0LOG0002', false], ['F0AWAY001', true]]);
    await b.svc.close();
  });
});

// ---------------------------------------------------------------- the task page and the file's address

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = `${M} Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: p }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { environments: {}, approvers: { W1: [lead] } }
---
${M} ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
${M} Agent
metadata: { name: coordinator }
spec: { role: coordinator, model: m, instructions: c.md }
`;
const servers: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

describe('the task page lists Slack files with the ticket\'s and serves them the same way', () => {
  it('source on each row; a picture inline, a log as a download; an unknown or deleted one 404', async () => {
    const d = mkdtempSync(join(tmpdir(), 'dop-slack-files-api-'));
    writeFileSync(join(d, 'all.yaml'), YAML);
    writeFileSync(join(d, 'c.md'), 'coordinate');
    const cat = loadCatalogue(d);
    const store = memState();
    const key = randomBytes(32);
    const conns = new ConnectionService({ connections: memConnections('acme', () => key), store, workspace: 'acme', catalogue: () => cat });
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test' });
    const media = new TicketMedia({ dir: join(d, 'media'), store });
    const tokens = new ApiTokens(join(d, 't.json'));
    const token = tokens.add('anna', ['lead']);
    const pollerTokens = new ApiTokens(join(d, 'p.json'));
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, pollerTokens, connections: conns, media, internalApart: true } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    servers.push(api);
    store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'disk full', state: 'Executing' });
    await media.take('PLAT-1', 'jira:platform', [{ id: '10001', filename: 'j.png', mimeType: 'image/png', size: PNG.length }], async () => PNG);
    const w = slackWorld();
    const files = new SlackFiles({ web: w.web, token: async () => 'xoxb', media, store, botUserId: 'UBOT', download: w.download });
    const pic = w.add({ id: 'F0PIC0009', name: 'df.png', mimetype: 'image/png', body: PNG });
    const log = w.add({ id: 'F0LOG0009', name: 'api.log', mimetype: 'text/plain', body: LOG });
    await files.fromMessage('PLAT-1', { channel: 'C1', ts: '1.1', user: 'U1', files: [pic, log] });
    const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { headers: { Authorization: `Bearer ${token}` } });
    const v = await (await get('/api/tasks/PLAT-1')).json() as { ticket: { attachments: { id: string; source: string; stored: boolean; text?: string }[] } };
    expect(v.ticket.attachments.map((a) => [a.id, a.source, a.stored])).toEqual([['10001', 'jira', true], ['F0PIC0009', 'slack', true], ['F0LOG0009', 'slack', true]]);
    expect(v.ticket.attachments[2]!.text).toBe(LOG.toString());
    const p = await get('/api/tasks/PLAT-1/attachments/F0PIC0009');
    expect(p.status).toBe(200);
    expect(p.headers.get('content-type')).toBe('image/png');
    expect(p.headers.get('x-content-type-options')).toBe('nosniff');
    const l = await get('/api/tasks/PLAT-1/attachments/F0LOG0009');
    expect(l.headers.get('content-type')).toBe('application/octet-stream');
    expect(l.headers.get('content-disposition')).toBe('attachment; filename="api.log"');
    expect(l.headers.get('content-security-policy')).toContain('sandbox');
    expect((await get('/api/tasks/PLAT-1/attachments/F0NOPE001')).status).toBe(404);
    files.gone('F0PIC0009');
    expect((await get('/api/tasks/PLAT-1/attachments/F0PIC0009')).status).toBe(404);
  });
});
