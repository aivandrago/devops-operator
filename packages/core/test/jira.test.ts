import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { JiraClient, JiraError, adfText, pollJira, type FetchLike, type IntakeSink } from '../src/index.js';

const AUTH = 'bot@acme.example:ATATTsecretjiratoken0001';
const adf = (s: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] });
const issue = (key: string, summary: string) => ({ key, fields: { summary, description: adf(`please ${summary}`), reporter: { accountId: 'acc-1' }, status: { name: 'To Do' }, labels: ['devops-operator'] } });

function fakeJira(pages: unknown[][], opts: { throttleFirst?: boolean; status?: number } = {}) {
  const calls: { url: string; body: Record<string, unknown>; auth: string }[] = [];
  let throttled = !opts.throttleFirst;
  const f: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
    calls.push({ url, body, auth: init.headers.Authorization! });
    const res = (status: number, json: unknown, headers: Record<string, string> = {}) => ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => JSON.stringify(json) });
    if (opts.status) return res(opts.status, { errorMessages: ['Client must be authenticated'] });
    if (!throttled) { throttled = true; return res(429, {}, { 'retry-after': '7' }); }
    const page = body.nextPageToken ? Number(body.nextPageToken) : 0;
    const last = page === pages.length - 1;
    return res(200, { issues: pages[page], ...(last ? { isLast: true } : { nextPageToken: String(page + 1), isLast: false }) });
  };
  return { f, calls };
}

describe('Jira intake', () => {
  it('ADF to text', () => {
    expect(adfText({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'mention', attrs: { text: '@sre' } }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b' }] }] }] }] })).toBe('a\n@sre\nb\n\n');
  });

  it('pages through the JQL, waits on 429, and picks every ticket once, also after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-jira-'));
    const { f, calls } = fakeJira([[issue('PLAT-1', 'bump terraform'), issue('PLAT-2', 'rotate certs')], [issue('PLAT-3', 'new bucket')]], { throttleFirst: true });
    const slept: number[] = [];
    const client = new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => AUTH, fetch: f, sleep: async (ms) => { slept.push(ms); } });

    const sinkOf = (store: SqliteStateStore): IntakeSink => ({
      intake: (t, source) => (store.markSeen(source ?? 'jira', t.key) ? store.upsertTask({ key: t.key, workspace: 'acme', title: t.title, state: 'New' }) : undefined),
    });
    let store = new SqliteStateStore(join(dir, 'state.db'));
    const first = await pollJira(client, 'project = PLAT AND labels = devops-operator', sinkOf(store), 'jira:platform-jira');
    expect(first).toEqual({ found: 3, picked: ['PLAT-1', 'PLAT-2', 'PLAT-3'] });
    expect(slept).toEqual([7000]);
    expect(calls[0]!.url).toBe('https://acme.atlassian.net/rest/api/3/search/jql');
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from(AUTH).toString('base64')}`);
    expect(calls.at(-1)!.body.nextPageToken).toBe('1');
    expect(store.getTask('PLAT-1')!.title).toBe('bump terraform');
    expect((await pollJira(client, 'x', sinkOf(store), 'jira:platform-jira')).picked).toEqual([]);

    store.close(); // restart
    store = new SqliteStateStore(join(dir, 'state.db'));
    expect((await pollJira(client, 'x', sinkOf(store), 'jira:platform-jira')).picked).toEqual([]);
    store.close();
  });

  it('an auth error says the status and Jira message, never the token', async () => {
    const { f } = fakeJira([[]], { status: 401 });
    const client = new JiraClient({ site: 'https://acme.atlassian.net', auth: async () => AUTH, fetch: f, sleep: async () => {} });
    const e = await client.search('x').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(JiraError);
    expect((e as JiraError).message).toBe('Jira POST /rest/api/3/search/jql: 401 Client must be authenticated');
    expect((e as JiraError).message).not.toContain('ATATT');
  });

  it('refuses a site that is not https://host', () => {
    expect(() => new JiraClient({ site: 'http://acme.atlassian.net', auth: async () => '' })).toThrow();
    expect(() => new JiraClient({ site: 'https://acme.atlassian.net/evil?x=', auth: async () => '' })).toThrow();
  });
});
