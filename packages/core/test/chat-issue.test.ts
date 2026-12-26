import { appendFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ChatIssues, ChatService, GiteaIssues, Operator, Outbox, ScriptedModel, unreadReason, type AgentRequest, type GiteaHttp, type SoloState, type Tracker } from '../src/index.js';

const LOGIN = JSON.stringify({ url: 'https://git.example.com', token: 'c'.repeat(40) });

/** Gitea as an issue made from the chat uses it: the labels of a repository and its organisation, and new issues. */
function fakeGitea() {
  const g = { posts: [] as { path: string; body: Record<string, unknown> }[], labels: [{ id: 1, name: 'bug' }, { id: 2, name: 'dop' }], org: [{ id: 9, name: 'ops' }], refuse: 0,
    assignees: [{ id: 3, login: 'anna', full_name: 'Anna Berg', email: 'anna@example.com', avatar_url: 'https://git.example.com/avatars/3' }, { id: 4, login: 'bob', full_name: '', email: 'bob@example.com', avatar_url: 'javascript:alert(1)' }, { id: 5, login: 'carl', full_name: '  Carl   Dahl ', email: '' }] as Record<string, unknown>[],
    assigneeGets: [] as string[] };
  const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(json) });
  const f: GiteaHttp = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    if (init.method === 'GET' && /^\/repos\/(acme|tools)\/[a-z]+\/labels$/.test(path)) return ok(g.labels);
    if (init.method === 'GET' && path === '/orgs/acme/labels') return ok(g.org);
    if (init.method === 'GET' && /^\/repos\/(acme|tools)\/[a-z]+\/assignees$/.test(path)) { g.assigneeGets.push(path); return g.assignees === null ? ok({ message: 'forbidden' }, 403) : ok(g.assignees); }
    if (init.method === 'POST' && /^\/repos\/(acme|tools)\/[a-z]+\/issues$/.test(path)) {
      if (g.refuse) { g.refuse--; return ok({ message: 'user does not exist [name: ghost]' }, 422); }
      const body = JSON.parse(init.body!) as Record<string, unknown>;
      g.posts.push({ path, body });
      const n = 40 + g.posts.length;
      return ok({ number: n, html_url: `https://git.example.com${path.replace('/repos', '')}/${n}` }, 201);
    }
    return ok({ message: 'not found' }, 404);
  };
  return { g, f };
}

const CHAT_AGENT = (r: AgentRequest) => (r.prompt.includes('issue please')
  ? { calls: [{ tool: 'suggest_issue', input: { title: 'Raise the memory limit of web', why: 'web-1 is killed for memory 7 times a day' } }], text: 'You can create an issue from the card.' }
  : { calls: [], text: 'web-1 runs out of memory: its limit is 256Mi and it was OOMKilled 7 times. token=abcdef1234567890' });

function world(o: { tier?: 'W1'; writes?: boolean; dashboard?: boolean; trackers?: Tracker[] } = {}) {
  const clock = { t: Date.now() };
  const dir = mkdtempSync(join(tmpdir(), 'dop-chat-issue-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  if (o.tier) writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('  wip: 3\n', '  wip: 3\n  outbox: { issueTier: W1 }\n'));
  if (o.dashboard) writeFileSync(join(dir, 'workspaces.yaml'), readFileSync(join(dir, 'workspaces.yaml'), 'utf8').replace('  title: ACME (main job)\n', '  title: ACME (main job)\n  dashboardUrl: https://dop.example.com\n'));
  appendFileSync(join(dir, 'credentials.yaml'), '\n---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Credential\nmetadata: { name: gitea-write, workspace: acme }\nspec: { type: gitea-token, source: { store: gitea-write }, repositories: ["acme/infra", "tools/*"] }\n');
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const prompts: string[] = [];
  const model = new ScriptedModel({ agent: CHAT_AGENT, structured: { chat: (r) => {
    prompts.push(r.prompt);
    return r.prompt.includes('The person asks for: shorter')
      ? { title: 'Raise the web memory limit', body: '## What\n\nRaise it to 512Mi.' }
      : { title: 'Raise the memory limit of web in shop', body: '## What\n\nRaise the limit of web to 512Mi.\n\n## Why\n\nweb-1 was OOMKilled 7 times (limit 256Mi). The token ghp\x5faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa leaked.\n\n## Acceptance\n\n- [ ] no OOMKilled for a day' };
  } } });
  const { g, f } = fakeGitea();
  let issues: ChatIssues | undefined;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, issues: () => !!issues?.targets().length });
  const outbox = new Outbox({ store, workspace: 'acme' });
  issues = new ChatIssues({
    store, workspace: 'acme', catalogue: () => cat, chat, outbox, model, writes: () => o.writes ?? true, trackers: () => o.trackers ?? [], now: () => clock.t,
    gitea: {
      repos: () => [{ repo: 'acme/infra', intake: 'gitea-issues', labels: ['dop'] }, { repo: 'acme/web', credential: 'gitea-write' }, { repo: 'tools/*', credential: 'gitea-write' }],
      issues: (repo) => (/^(acme\/(infra|web)|tools\/[a-z]+)$/.test(repo) ? new GiteaIssues({ repository: repo, auth: async () => LOGIN, fetch: f }) : undefined),
    },
  });
  const talk = async (by: string, text: string, id?: string, context?: string) => { const r = chat.ask(by, text, id, context); await chat.idle(); return r.id; };
  return { store, chat, issues, outbox, g, prompts, talk, model, clock, dir, cat };
}

describe('an issue from the chat', () => {
  it('is drafted by the chat model from the conversation, redacted, with links back; Regenerate takes an instruction', async () => {
    const w = world({ dashboard: true });
    const id = await w.talk('platform-lead', 'why does web-1 restart?');
    const d = await w.issues.draft('platform-lead', id);
    expect(d).toMatchObject({ title: 'Raise the memory limit of web in shop', source: 'model' });
    expect(d.once).toMatch(/^[0-9a-f-]{36}$/);
    expect(w.prompts[0]).toContain('Person: why does web-1 restart?');
    expect(w.prompts[0]).toContain('Assistant: web-1 runs out of memory');
    expect(w.prompts[0]).not.toContain('abcdef1234567890');      // the chat's answer was redacted when it was said
    expect(d.body).not.toContain('ghp_aaaa');
    expect(d.body).toContain('[REDACTED');
    expect(d.body).toContain(`## Links\n\n- The conversation: https://dop.example.com/w/acme/#chat/${id}`);
    const again = await w.issues.draft('platform-lead', id, { instruction: 'shorter', previous: { title: d.title, body: d.body } });
    expect(again.title).toBe('Raise the web memory limit');
    expect(w.prompts[1]).toContain('<previous>');
    expect(w.store.auditOf(['chat.issue.drafted']).map((r) => r.data)).toEqual([
      expect.objectContaining({ chat: id, source: 'model' }), expect.objectContaining({ chat: id, source: 'model', instruction: 'shorter' })]);
    // someone else's conversation is not theirs to draft from
    await expect(w.issues.draft('bob', id)).rejects.toThrow('no such chat');
  });

  it('without a model a plain template drafts it', async () => {
    const w = world();
    const id = await w.talk('platform-lead', 'why does web-1 restart?');
    const noModel = new ChatIssues({ store: w.store, workspace: 'acme', catalogue: () => loadCatalogue(join(import.meta.dirname, '../../../examples/agents')), chat: w.chat, outbox: new Outbox({ store: w.store }), writes: () => true, trackers: () => [] });
    const d = await noModel.draft('platform-lead', id);
    expect(d).toMatchObject({ title: 'why does web-1 restart?', source: 'template' });
    expect(d.body).toContain('## Acceptance');
  });

  it('W0: Create files it in Gitea through the outbox, with the dop label and an assignee; audited, linked, once', async () => {
    const w = world();
    const id = await w.talk('platform-lead', 'why does web-1 restart?');
    const opts = w.issues.options('platform-lead', id);
    expect(opts).toMatchObject({ tier: 'W0', default: 'gitea:acme/infra', blocked: null });
    expect(opts.targets.map((t) => [t.id, t.dopLabel, t.intake ?? null, !!t.pattern])).toEqual([['gitea:acme/infra', 'dop', 'gitea-issues', false], ['gitea:acme/web', 'dop', null, false], ['gitea:tools/*', 'dop', null, true]]);
    // why dop would not take it: one text for the dashboard's button and the voice tool's take
    expect(opts.targets.map((t) => t.unread ?? null)).toEqual([null, 'No intake of this profile reads Gitea acme/web: dop would not see the label “dop”.', 'No intake of this profile reads Gitea tools/*: dop would not see the label “dop”.']);
    expect(unreadReason({ intake: 'gitea-issues', label: 'Gitea acme/infra', dopLabel: 'dop' })).toBeUndefined();
    expect(await w.issues.labels('gitea:acme/infra')).toEqual(['bug', 'dop', 'ops']);
    const input = { chat: id, once: 'card-0001-aaaa', target: 'gitea:acme/infra', title: 'Raise the memory limit of web', body: '## What\n\nRaise it.\n\npassword: hunter2hunter2', labels: ['bug'], dop: true, assignee: 'anna' };
    const r = await w.issues.create('platform-lead', [], input);
    expect(r).toEqual({ state: 'created', key: 'acme/infra#41', url: 'https://git.example.com/acme/infra/issues/41', target: 'gitea:acme/infra' });
    expect(w.g.posts).toHaveLength(1);
    expect(w.g.posts[0]!.body).toMatchObject({ title: 'Raise the memory limit of web', labels: [1, 2], assignees: ['anna'] });
    expect(String(w.g.posts[0]!.body.body)).toContain('## What');       // the person's text as written: headings stay
    expect(String(w.g.posts[0]!.body.body)).not.toContain('hunter2');
    // through the outbox: the person's click is the Send
    expect(w.store.auditOf(['outbox.sent'])[0]).toMatchObject({ actor: 'platform-lead', data: { kind: 'new-ticket', where: 'Gitea acme/infra', written: 'person' } });
    expect(w.store.auditOf(['chat.issue.created'])[0]).toMatchObject({ actor: 'platform-lead', data: { workspace: 'acme', chat: id, by: 'platform-lead', repo: 'acme/infra', key: 'acme/infra#41', number: 41, labels: ['bug', 'dop'], assignee: 'anna', dop: true, tier: 'W0' } });
    expect(w.store.auditOf(['chat.from'], { task: 'acme/infra#41' })[0]).toMatchObject({ data: { chat: id, context: 'question' } });
    expect(JSON.stringify(w.store.auditRows(1, 10_000))).not.toContain('c'.repeat(40));
    // the conversation shows the issue and knows it
    const c = w.chat.get(id, 'platform-lead');
    expect(c.messages.at(-1)!.data).toMatchObject({ issue: { key: 'acme/infra#41', url: 'https://git.example.com/acme/infra/issues/41', dop: true, watched: true } });
    expect(c.issues).toEqual([expect.objectContaining({ key: 'acme/infra#41', task: null })]);
    // a second Create of the same card files nothing more
    expect(await w.issues.create('platform-lead', [], input)).toMatchObject({ state: 'created', key: 'acme/infra#41' });
    expect(w.g.posts).toHaveLength(1);
    // the last one used is the default next time
    const other = await w.talk('platform-lead', 'and the disk of node-a?');
    await w.issues.create('platform-lead', [], { ...input, once: 'card-0002-bbbb', chat: other, target: 'gitea:acme/web', dop: false, labels: [] });
    expect(w.issues.options('platform-lead', other).default).toBe('gitea:acme/web');
    expect(w.chat.get(other, 'platform-lead').messages.at(-1)!.data).toMatchObject({ issue: { key: 'acme/web#42', dop: false, watched: false } });
  });

  it('when dop takes the issue as a task, the free question becomes that task\'s conversation, and the task knows it', async () => {
    const w = world();
    const id = await w.talk('platform-lead', 'why does web-1 restart?');
    await w.issues.create('platform-lead', [], { chat: id, once: 'card-0003-cccc', target: 'gitea:acme/infra', title: 'Raise the memory limit', body: 'b', dop: true });
    w.store.upsertTask({ key: 'acme/infra#41', workspace: 'acme', title: 'Raise the memory limit', state: 'Triaged' });
    const list = w.chat.list('platform-lead');
    expect(list.chats.find((c) => c.id === id)).toMatchObject({ context: 'task:acme/infra#41', group: 'tasks' });
    expect(w.chat.of('platform-lead', 'task:acme/infra#41').id).toBe(id);
    const c = w.chat.get(id, 'platform-lead');
    expect(c.messages.at(-1)!.text).toBe('dop took acme/infra#41 as a task: this conversation is now its chat.');
    expect(c.issues[0]!.task).toBe('#task/acme%2Finfra%2341');
    expect(w.store.auditOf(['chat.moved'])).toHaveLength(1);
    w.chat.list('platform-lead');
    expect(w.store.auditOf(['chat.moved'])).toHaveLength(1);            // once
    // the task's chat is told where it came from (only its own person's conversation)
    expect(w.chat.contextPrompt('task:acme/infra#41', 'platform-lead')).toContain('## The conversation this ticket was made from');
    expect(w.chat.contextPrompt('task:acme/infra#41', 'bob')).not.toContain('## The conversation this ticket was made from');
  });

  it('W1: an approval card; the person who asked cannot approve, an approver creates it; a rejection discards it', async () => {
    const w = world({ tier: 'W1' });
    const id = await w.talk('platform-lead', 'why does web-1 restart?');
    const r = await w.issues.create('platform-lead', [], { chat: id, once: 'card-0004-dddd', target: 'gitea:acme/infra', title: 'Raise the memory limit', body: 'b', labels: ['bug'] });
    expect(r.state).toBe('waiting');
    if (r.state !== 'waiting') return;
    expect(r.card).toMatchObject({ tier: 'W1', approvers: ['platform-lead'], requester: 'platform-lead', where: 'Gitea acme/infra', labels: ['bug'] });
    expect(w.g.posts).toEqual([]);
    expect(w.issues.pending().map((c) => c.id)).toEqual([r.card.id]);
    // To send cannot send it past the card
    expect(() => w.outbox.blockedWhy(w.outbox.get(r.card.outbox))).not.toThrow();
    expect(w.outbox.blockedWhy(w.outbox.get(r.card.outbox))).toContain('waits for an approver');
    await expect(w.outbox.send(r.card.outbox, 'platform-lead')).rejects.toThrow('waits for an approver');
    await expect(w.issues.decide(id, r.card.id, 'platform-lead', [], 'approved')).rejects.toThrow('a second person approves');
    await expect(w.issues.decide(id, r.card.id, 'carol', [], 'approved')).rejects.toThrow('may not approve');
    // the solo owner may approve their own, typing the repository
    const solo: SoloState = { on: true, owner: 'platform-lead', why: '' };
    await expect(w.issues.decide(id, r.card.id, 'platform-lead', [], 'approved', undefined, { state: solo, via: 'code', confirm: 'acme/web' })).rejects.toThrow('type "acme/infra"');
    const ok = await w.issues.decide(id, r.card.id, 'bob', ['platform-lead'], 'approved');
    expect(ok).toMatchObject({ decision: 'approved', key: 'acme/infra#41' });
    expect(w.g.posts).toHaveLength(1);
    expect(w.store.auditOf(['chat.issue.created'])[0]).toMatchObject({ actor: 'bob', data: { by: 'platform-lead', tier: 'W1' } });
    expect(w.store.auditOf(['chat.issue.decided'])[0]).toMatchObject({ actor: 'bob', data: { decision: 'approved', card: r.card.id } });
    expect(w.issues.pending()).toEqual([]);
    expect(w.chat.get(id, 'platform-lead').messages.at(-1)).toMatchObject({ text: expect.stringContaining('approved by bob'), data: { issueDone: r.card.id, decision: 'approved' } });
    await expect(w.issues.decide(id, r.card.id, 'bob', ['platform-lead'], 'approved')).rejects.toThrow('decided already');
    // a rejection: nothing is filed, the message is discarded
    const r2 = await w.issues.create('platform-lead', [], { chat: id, once: 'card-0005-eeee', target: 'gitea:acme/infra', title: 'Another', body: 'b' });
    if (r2.state !== 'waiting') throw new Error('waits');
    await expect(w.issues.decide(id, r2.card.id, 'bob', ['platform-lead'], 'rejected')).rejects.toThrow('needs a comment');
    await w.issues.decide(id, r2.card.id, 'bob', ['platform-lead'], 'rejected', 'not now');
    expect(w.outbox.get(r2.card.outbox).status).toBe('discarded');
    expect(w.g.posts).toHaveLength(1);
  });

  it('files nothing in dry-run, under the kill switch, for someone who may not, or where no credential reaches', async () => {
    const dry = world({ writes: false });
    const id = await dry.talk('platform-lead', 'why does web-1 restart?');
    const base = { chat: id, once: 'card-0006-ffff', target: 'gitea:acme/infra', title: 'T', body: 'b' };
    expect(dry.issues.options('platform-lead', id).blocked).toContain('dry-run');
    await expect(dry.issues.create('platform-lead', [], base)).rejects.toThrow('dry-run');
    const w = world();
    const id2 = await w.talk('platform-lead', 'why does web-1 restart?');
    const b2 = { ...base, chat: id2 };
    const anna = await w.talk('anna', 'hello');
    await expect(w.issues.create('anna', [], { ...b2, chat: anna })).rejects.toThrow('may not create issues (platform-lead may)');
    await expect(w.issues.create('platform-lead', [], { ...b2, target: 'gitea:other/repo' })).rejects.toThrow('may not write to other/repo');
    await expect(w.issues.create('platform-lead', [], { ...b2, target: 'gitea:tools/*' })).rejects.toThrow('name the repository');
    expect(await w.issues.create('platform-lead', [], { ...b2, target: 'gitea:tools/*', repo: 'tools/ci' })).toMatchObject({ key: 'tools/ci#41' });
    await expect(w.issues.create('platform-lead', [], { ...b2, once: 'card-0007-gggg', labels: ['a,b'] })).rejects.toThrow('labels');
    // Gitea refuses (a 4xx): the message is discarded, the card says why
    w.g.refuse = 1;
    await expect(w.issues.create('platform-lead', [], { ...b2, once: 'card-0008-hhhh', assignee: 'anna' })).rejects.toThrow('422');
    expect(w.outbox.list({ status: 'draft' })).toEqual([]);
    w.store.addDeny('workspace:acme', 'kill switch');
    await expect(w.issues.create('platform-lead', [], { ...b2, once: 'card-0009-iiii' })).rejects.toThrow('kill switch');
  });

  it('files in Jira or Linear through the intake\'s filer', async () => {
    const filed: { summary: string; labels?: string[] }[] = [];
    const jira: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async () => 'posted', transition: async () => 'moved',
      filer: (f) => ({ fileIn: 'Jira project PLAT', create: async (d) => { filed.push({ summary: d.summary, ...(f.labels ? { labels: f.labels } : {}) }); return { key: 'PLAT-12', url: 'https://example.atlassian.net/browse/PLAT-12' }; } }) };
    const w = world({ trackers: [jira] });
    const id = await w.talk('platform-lead', 'why does web-1 restart?');
    expect(w.issues.targets().find((t) => t.provider === 'jira')).toMatchObject({ id: 'tracker:jira:platform-jira', label: 'Jira project PLAT', assignee: false });
    await expect(w.issues.create('platform-lead', [], { chat: id, once: 'card-0010-jjjj', target: 'tracker:jira:platform-jira', title: 'T', body: 'b', assignee: 'anna' })).rejects.toThrow('no assignee');
    const r = await w.issues.create('platform-lead', [], { chat: id, once: 'card-0010-jjjj', target: 'tracker:jira:platform-jira', title: 'Raise the limit', body: 'b', labels: ['ops'], dop: true });
    expect(r).toMatchObject({ key: 'PLAT-12' });
    expect(filed).toEqual([{ summary: 'Raise the limit', labels: ['ops', 'dop'] }]);
  });

  it('the chat agent may only suggest one: a card, nothing is filed', async () => {
    const w = world();
    const id = await w.talk('platform-lead', 'issue please: web-1 keeps restarting');
    const msgs = w.chat.get(id, 'platform-lead').messages;
    expect(msgs.find((m) => m.data?.issueSuggest)?.data).toMatchObject({ issueSuggest: { title: 'Raise the memory limit of web', why: expect.stringContaining('7 times') } });
    expect(w.g.posts).toEqual([]);
    expect(w.store.auditOf(['chat.issue.suggested'])).toHaveLength(1);
  });
  it('who can be assigned: Gitea\'s assignees of the repository, mapped (no e-mail, only http avatars), kept 5 minutes per repository, same allow-list as labels', async () => {
    const w = world();
    const list = await w.issues.assignees('gitea:acme/infra');
    expect(list).toEqual([
      { login: 'anna', fullName: 'Anna Berg', avatarUrl: 'https://git.example.com/avatars/3' },
      { login: 'bob', fullName: '' },
      { login: 'carl', fullName: 'Carl Dahl' },
    ]);
    expect(JSON.stringify(list)).not.toContain('@example.com');
    expect(w.g.assigneeGets).toEqual(['/repos/acme/infra/assignees']);
    // kept: a second read and another case of the name do not ask Gitea; another repository does
    await w.issues.assignees('gitea:acme/infra');
    expect(w.g.assigneeGets).toHaveLength(1);
    await w.issues.assignees('gitea:tools/*', 'tools/ci');
    expect(w.g.assigneeGets).toEqual(['/repos/acme/infra/assignees', '/repos/tools/ci/assignees']);
    // after 5 minutes Gitea is asked again
    w.clock.t += 5 * 60_000 + 1;
    await w.issues.assignees('gitea:acme/infra');
    expect(w.g.assigneeGets).toHaveLength(3);
    // the allow-list: a repository no intake or credential lists, a pattern without a repository; Jira and Linear none
    await expect(w.issues.assignees('gitea:other/repo')).rejects.toThrow('may not write to other/repo');
    await expect(w.issues.assignees('gitea:tools/*')).rejects.toThrow('name the repository');
    expect(w.g.assigneeGets).toHaveLength(3);
    // Gitea refuses: a plain error (502), nothing kept; an answer that is not a list: nobody
    w.g.assignees = null as unknown as Record<string, unknown>[];
    await expect(w.issues.assignees('gitea:acme/web')).rejects.toMatchObject({ status: 502, message: expect.stringContaining('Gitea GET /repos/acme/web/assignees: 403') });
    w.g.assignees = 'nope' as unknown as Record<string, unknown>[];
    expect(await w.issues.assignees('gitea:acme/web')).toEqual([]);
  });

  it('Create refuses an assignee Gitea does not list for that repository; one given access since is found by asking again', async () => {
    const w = world();
    const id = await w.talk('platform-lead', 'why does web-1 restart?');
    const base = { chat: id, target: 'gitea:acme/infra', title: 'Raise the limit', body: 'b', labels: [] };
    await w.issues.assignees('gitea:acme/infra');
    await expect(w.issues.create('platform-lead', [], { ...base, once: 'card-0011-kkkk', assignee: 'mallory' })).rejects.toThrow('mallory cannot be assigned in acme/infra: pick someone from the list');
    expect(w.g.posts).toEqual([]);
    expect(w.g.assigneeGets).toHaveLength(2); // the kept list did not have it: asked once more
    // given access a moment ago: the kept list is old, the fresh one has her
    w.g.assignees = [...w.g.assignees, { login: 'Dana', full_name: 'Dana Ek' }];
    expect(await w.issues.create('platform-lead', [], { ...base, once: 'card-0012-llll', assignee: 'dana' })).toMatchObject({ state: 'created' });
    expect(w.g.posts[0]!.body).toMatchObject({ assignees: ['Dana'] }); // Gitea's own spelling of the login
    // one in the kept list: Gitea is not asked again
    const n = w.g.assigneeGets.length;
    await w.issues.create('platform-lead', [], { ...base, once: 'card-0013-mmmm', assignee: 'anna' });
    expect(w.g.assigneeGets).toHaveLength(n);
    expect(w.g.posts[1]!.body).toMatchObject({ assignees: ['anna'] });
  });

  it('GET /api/chat/issue/assignees: signed in only, the same allow-list, errors plain', async () => {
    const w = world();
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const lee = tokens.add('platform-lead');
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.model, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, chat: w.chat, chatIssues: w.issues, outbox: w.outbox, trackersWrite: () => true } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    try {
      const get = async (path: string, token?: string) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'X-DOP': '1', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }); return { status: r.status, body: await r.json() as Record<string, any> }; };
      expect((await get('/api/chat/issue/assignees?target=gitea:acme/infra')).status).toBe(401);
      expect((await get('/api/chat/issue/assignees?target=gitea:acme/infra', 'x'.repeat(40))).status).toBe(401);
      expect(w.g.assigneeGets).toEqual([]);
      const ok = await get('/api/chat/issue/assignees?target=gitea:acme/infra', lee);
      expect(ok.status).toBe(200);
      expect(ok.body.assignees.map((a: { login: string }) => a.login)).toEqual(['anna', 'bob', 'carl']);
      expect(JSON.stringify(ok.body)).not.toContain('email');
      expect(await get(`/api/chat/issue/assignees?target=${encodeURIComponent('gitea:tools/*')}&repo=tools/ci`, lee)).toMatchObject({ status: 200 });
      expect(await get('/api/chat/issue/assignees?target=gitea:other/repo', lee)).toMatchObject({ status: 403, body: { error: expect.stringContaining('may not write to other/repo') } });
      expect(await get(`/api/chat/issue/assignees?target=${encodeURIComponent('gitea:tools/*')}`, lee)).toMatchObject({ status: 400, body: { error: 'name the repository: owner/name' } });
    } finally { await api.close(); }
  });
});
