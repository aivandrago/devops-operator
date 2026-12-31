/**
 * The Jira webhook of an intake (POST /api/sources/<intake>/jira, docs/jira.md): only signed with the intake's webhook
 * secret (X-Hub-Signature, or the secret as a Bearer token), the receiver forwards it with its signature, a ticket of the
 * intake is synced; and the task page's ticket: Markdown comments, deleted ones gone, the kept files served safely.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memConnections, memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, ConnectionService, Operator, ScriptedModel, TicketMedia, WebhookReceiver } from '../src/index.js';

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = (extra = '  webhookSecret: jira-hook\n') => `${M} Workspace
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
---
${M} Intake
metadata: { name: platform, workspace: acme }
spec:
  type: jira
  site: https://acme.atlassian.net
  jql: project = PLAT
  coordinator: coordinator
${extra}---
${M} Intake
metadata: { name: open, workspace: acme }
spec:
  type: jira
  site: https://acme.atlassian.net
  jql: project = OPS
  coordinator: coordinator
`;
const SECRET = 'a-very-long-jira-webhook-secret-0123456789';
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

const servers: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

async function core() {
  const d = mkdtempSync(join(tmpdir(), 'dop-jira-hook-'));
  writeFileSync(join(d, 'all.yaml'), YAML());
  writeFileSync(join(d, 'c.md'), 'coordinate');
  const cat = loadCatalogue(d);
  expect(cat.invalid.map((e) => e.errors.join())).toEqual([]);
  const store = memState();
  const key = randomBytes(32);
  const conns = new ConnectionService({ connections: memConnections('acme', () => key), store, workspace: 'acme', catalogue: () => cat });
  conns.save({ name: 'jira-hook', provider: 'webhook-secret', fields: { secret: SECRET } }, 'anna', ['lead']);
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test' });
  const synced: [string, string][] = [];
  const media = new TicketMedia({ dir: join(d, 'media'), store });
  const tokens = new ApiTokens(join(d, 't.json'));
  const token = tokens.add('anna', ['lead']);
  const pollerTokens = new ApiTokens(join(d, 'p.json'));
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, pollerTokens, connections: conns, media, internalApart: true,
    ticketHooks: { webhook: (source: string, k: string) => { synced.push([source, k]); return { sync: true }; } } } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  servers.push(api);
  return { api, store, media, synced, token, pollerTokens, url: `http://127.0.0.1:${port}` };
}

const sig = (raw: string, s = SECRET) => `sha256=${createHmac('sha256', s).update(raw).digest('hex')}`;
const event = (webhookEvent: string, key = 'PLAT-1') => JSON.stringify({ timestamp: 1, webhookEvent, issue: { id: '10001', key, fields: { summary: 'api down' } }, comment: { id: '1000', body: 'private words' } });
async function post(url: string, raw: string, h: Record<string, string> = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: raw });
  const t = await r.text();
  return { status: r.status, json: t ? JSON.parse(t) : null };
}

describe('the Jira webhook of an intake', () => {
  it('unsigned or wrongly signed: 401; signed (X-Hub-Signature or Bearer secret): the ticket is synced; other events and intakes are not', async () => {
    const c = await core();
    const at = `${c.url}/api/sources/platform/jira`;
    const raw = event('comment_created');
    expect((await post(at, raw)).status).toBe(401);
    expect((await post(at, raw, { 'X-Hub-Signature': sig(raw, 'another-secret-of-some-length') })).status).toBe(401);
    expect((await post(at, raw, { 'X-Hub-Signature': sig(event('comment_created', 'PLAT-2')) })).status).toBe(401); // signed, another body
    expect((await post(at, raw, { Authorization: 'Bearer not-the-secret' })).status).toBe(401);
    expect(c.synced).toEqual([]);
    expect(c.store.auditOf(['intake.webhook.refused'], { sinceMs: 0 })).toHaveLength(1); // once a minute at most
    expect(await post(at, raw, { 'X-Hub-Signature': sig(raw) })).toEqual({ status: 200, json: { ok: true, event: 'comment_created', key: 'PLAT-1', sync: true } });
    for (const e of ['comment_updated', 'comment_deleted', 'jira:issue_updated']) expect((await post(at, event(e), { 'X-Hub-Signature': sig(event(e)) })).json.sync).toBe(true);
    expect((await post(at, event('comment_created', 'PLAT-3'), { Authorization: `Bearer ${SECRET}` })).json.sync).toBe(true);
    expect(c.synced).toEqual([['jira:platform', 'PLAT-1'], ['jira:platform', 'PLAT-1'], ['jira:platform', 'PLAT-1'], ['jira:platform', 'PLAT-1'], ['jira:platform', 'PLAT-3']]);
    const other = event('jira:issue_created');
    expect((await post(at, other, { 'X-Hub-Signature': sig(other) })).json).toMatchObject({ ok: true, sync: false });
    // an intake without webhookSecret takes none; an unknown one is not found; GET is 405
    expect((await post(`${c.url}/api/sources/open/jira`, raw, { 'X-Hub-Signature': sig(raw) })).status).toBe(409);
    expect((await post(`${c.url}/api/sources/nope/jira`, raw, { 'X-Hub-Signature': sig(raw) })).status).toBe(404);
    expect((await fetch(at)).status).toBe(405);
    // nothing of the body but the event and the key is kept
    expect(JSON.stringify(c.store.auditOf(['intake.webhook'], { sinceMs: 0 }))).not.toContain('private words');
    expect(c.synced).toHaveLength(5);
  });

  it('the receiver forwards it with its signature; core checks the same bytes', async () => {
    const c = await core();
    const inner = `http://127.0.0.1:${(await c.api.listenInternal(0)).port}`;
    const rcv = new WebhookReceiver({ core: inner, token: c.pollerTokens.add('edge', ['receiver']) });
    const at = await rcv.listen(0);
    servers.push(rcv);
    const url = `http://127.0.0.1:${at.port}/api/sources/platform/jira`;
    const raw = event('comment_updated');
    expect((await post(url, raw)).status).toBe(401);
    expect((await post(url, raw, { 'X-Hub-Signature': sig(raw, 'another-secret-of-some-length') })).status).toBe(401);
    expect(await post(url, raw, { 'X-Hub-Signature': sig(raw) })).toEqual({ status: 200, json: { ok: true, event: 'comment_updated', key: 'PLAT-1', sync: true } });
    // on the public port of a core with its internal API apart, the internal path is not served
    expect((await post(`${c.url}/api/internal/receiver/sources/platform/jira`, raw, { 'X-Hub-Signature': sig(raw) })).status).toBe(404);
  });
});

describe('the ticket on the task page', () => {
  it('comments with their Markdown, a deleted one gone; the description and files; a picture inline, any other file a download', async () => {
    const c = await core();
    const s = c.store;
    s.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'api down', state: 'Triaged' });
    s.audit({ task: 'PLAT-1', actor: 'jira:platform', kind: 'ticket', data: { key: 'PLAT-1', title: 'api down' } });
    s.audit({ task: 'PLAT-1', actor: 'jira:platform', kind: 'ticket.comment', data: { id: '1', version: '1', author: 'Bob', at: 1, text: 'see this' } });
    s.audit({ task: 'PLAT-1', actor: 'jira:platform', kind: 'ticket.comment.full', data: { id: '1', version: '1', author: 'Bob', at: 1, markdown: 'see **this**\n\n![error.png](attachment:10001)' } });
    s.audit({ task: 'PLAT-1', actor: 'jira:platform', kind: 'ticket.comment', data: { id: '2', version: '2', author: 'Eve', at: 2, text: 'oops' } });
    s.audit({ task: 'PLAT-1', actor: 'jira:platform', kind: 'ticket.comment.deleted', data: { id: '2' } });
    s.audit({ task: 'PLAT-1', actor: 'jira:platform', kind: 'ticket.full', data: { summary: 'api down', description: '## Steps\n\n- one', url: 'https://acme.atlassian.net/browse/PLAT-1' } });
    await c.media.take('PLAT-1', 'jira:platform', [{ id: '10001', filename: 'error.png', mimeType: 'image/png', size: PNG.length }, { id: '10002', filename: 'page.html', mimeType: 'text/html', size: 20 }],
      async (id) => (id === '10001' ? PNG : Buffer.from('<script>x</script>')));
    const get = (p: string) => fetch(`${c.url}${p}`, { headers: { Authorization: `Bearer ${c.token}` } });
    const v = await (await get('/api/tasks/PLAT-1')).json() as { comments: { id: string; markdown?: string }[]; ticket: { description: string; attachments: { id: string; stored: boolean }[] } };
    expect(v.comments.map((x) => [x.id, x.markdown])).toEqual([['1', 'see **this**\n\n![error.png](attachment:10001)']]);
    expect(v.ticket.description).toBe('## Steps\n\n- one');
    expect(v.ticket.attachments.map((a) => [a.id, a.stored])).toEqual([['10001', true], ['10002', true]]);
    const pic = await get('/api/tasks/PLAT-1/attachments/10001');
    expect(pic.status).toBe(200);
    expect(pic.headers.get('content-type')).toBe('image/png');
    expect(pic.headers.get('content-disposition')).toBe('inline; filename="error.png"');
    expect(pic.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await pic.arrayBuffer())).toEqual(PNG);
    const html = await get('/api/tasks/PLAT-1/attachments/10002');
    expect(html.headers.get('content-type')).toBe('application/octet-stream');
    expect(html.headers.get('content-disposition')).toBe('attachment; filename="page.html"');
    expect(html.headers.get('content-security-policy')).toContain('sandbox');
    expect((await get('/api/tasks/PLAT-1/attachments/99')).status).toBe(404);
    expect((await fetch(`${c.url}/api/tasks/PLAT-1/attachments/10001`)).status).toBe(401);
  });
});
