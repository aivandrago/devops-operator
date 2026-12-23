import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ChatService, ScriptedModel, accessCard, checkRequest, isAccessAsk, parseAccess, requestOfCredential, secretsIn } from '../src/index.js';
import { makeRedactor } from '../src/redact.js';

const conn = (name: string, provider: string, pub: Record<string, string> = {}, test?: { ok: boolean; note: string }) => ({ name, provider, public: pub, ...(test ? { test: { ...test, at: 1 } } : {}) });

describe('access asked for in the chat', () => {
  it('knows the words that ask for dop\'s own access, and leaves other questions to the agent', () => {
    for (const t of ['give dop read access to github.com/acme/api', '/access github.com/acme', 'Grant you write access to server web-1', 'dop needs access to cluster prod', 'дай доступ к github.com/acme/api'])
      expect(isAccessAsk(t), t).toBe(true);
    for (const t of ['why can the pod not access S3?', 'we need to check the access logs', 'who has access to the bucket?'])
      expect(isAccessAsk(t), t).toBe(false);
  });

  it('parses what, where and the level', () => {
    expect(parseAccess('give dop read access to github.com/acme/api').request).toEqual({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/api', level: 'read' });
    expect(parseAccess('/access https://github.com/acme pr only').request).toEqual({ kind: 'org', provider: 'github', host: 'github.com', target: 'acme', level: 'pr' });
    expect(parseAccess('/access git.example.com/ops/infra.git write', ['git.example.com']).request).toMatchObject({ provider: 'gitea', target: 'ops/infra', level: 'write' });
    expect(parseAccess('/access gitlab.com/acme/web').request).toMatchObject({ provider: 'gitlab', host: 'gitlab.com' });
    expect(parseAccess('/access server web-1.example.test as deploy').request).toEqual({ kind: 'server', provider: 'ssh', host: 'web-1.example.test', target: 'web-1.example.test', user: 'deploy', level: 'read' });
    expect(parseAccess('/access aws 123456789012 read').request).toEqual({ kind: 'cloud', provider: 'aws', target: '123456789012', level: 'read' });
    expect(parseAccess('/access aws').missing).toContain('account id');
    expect(parseAccess('/access').missing).toContain('a repository');
    expect(parseAccess('/access cluster prod-eu').request).toMatchObject({ kind: 'cluster', target: 'prod-eu' });
    expect(parseAccess('/access mcp grafana').request).toMatchObject({ kind: 'mcp', target: 'grafana' });
  });

  it('checks a request sent back by a card, field by field', () => {
    expect(checkRequest({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/api', level: 'pr', extra: 1 })).toEqual({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/api', level: 'pr' });
    for (const bad of [{ kind: 'repo', provider: 'github', target: '../x', level: 'read' }, { kind: 'repo', provider: 'github', target: 'a/b', level: 'admin' }, { kind: 'x', provider: 'github', target: 'a/b', level: 'read' }, { kind: 'repo', provider: 'github', host: 'a b', target: 'a/b', level: 'read' }])
      expect(() => checkRequest(bad)).toThrow();
  });

  it('a card without a stored connection proposes nothing: the secret first (the old "Credential/github — no connection")', () => {
    const r = parseAccess('/access github.com/acme/api').request!;
    const c = accessCard(r, { workspace: 'acme', credentials: [], connections: [] });
    expect(c.status).toMatchObject({ state: 'none', testable: false });
    expect(c.blocked).toContain('store the secret first');
    expect(c.proposal).toMatchObject({ isNew: true, kind: 'Credential', doc: { spec: { type: 'github-token', source: { store: 'github' }, repositories: ['acme/api'] } } });
    expect(c.options.map((o) => o.how)).toEqual(['app', 'app', 'deploy-key', 'token']);
    expect(c.options.find((o) => o.how === 'token')!.href).toBe('#connection/new/github/github');
    expect(c.options.find((o) => o.how === 'token')!.text).toContain('never into the chat');
  });

  it('adds the repository to the Credential that works, PR-only and write levels say what they allow', () => {
    const credentials = [{ name: 'gh', workspace: 'acme', spec: { type: 'github-token' as const, source: { store: 'github' }, repositories: ['acme/web'] } }];
    const connections = [conn('github', 'github', {}, { ok: true, note: 'octo' })];
    const c = accessCard({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/api', level: 'pr' }, { workspace: 'acme', credentials, connections });
    expect(c.status).toMatchObject({ state: 'ok', connection: 'github', credential: 'gh', testable: true });
    expect(c.blocked).toBeUndefined();
    expect(c.proposal).toMatchObject({ name: 'gh', isNew: false, changes: ['repositories + acme/api'], doc: { metadata: { name: 'gh', workspace: 'acme', annotations: { 'dop/access-level': 'pr' } }, spec: { repositories: ['acme/web', 'acme/api'] } } });
    expect(c.level.text).toContain('a person merges');
    const w = accessCard({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/api', level: 'write' }, { workspace: 'acme', credentials, connections });
    expect(w.proposal!.doc).toMatchObject({ spec: { mintTier: 'W1' } });
    const again = accessCard({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/web', level: 'read' }, { workspace: 'acme', credentials, connections });
    expect(again).toMatchObject({ granted: true, proposal: null });
  });

  it('a Gitea repository uses the connection of its host; a server an SSH key; cloud and clusters point to their pages', () => {
    const g = accessCard({ kind: 'repo', provider: 'gitea', host: 'git.example.com', target: 'ops/infra', level: 'read' }, { workspace: 'acme', credentials: [], connections: [conn('gitea-x', 'gitea', { url: 'https://other.example.com' }), conn('gitea-git', 'gitea', { url: 'https://git.example.com' })] });
    expect(g.proposal!.doc).toMatchObject({ spec: { type: 'gitea-token', source: { store: 'gitea-git' }, repositories: ['ops/infra'] } });
    expect(g.status).toMatchObject({ state: 'untested', connection: 'gitea-git' });
    const s = accessCard({ kind: 'server', provider: 'ssh', host: 'web-1', target: 'web-1', user: 'deploy', level: 'read' }, { workspace: 'acme', credentials: [], connections: [conn('ssh', 'ssh', {}, { ok: false, note: 'refused' })] });
    expect(s.proposal!.doc).toMatchObject({ spec: { type: 'ssh-key', hosts: [{ host: 'web-1', user: 'deploy' }] } });
    expect(s.status.state).toBe('failing');
    const a = accessCard({ kind: 'cloud', provider: 'aws', target: '123456789012', level: 'read' }, { workspace: 'acme', credentials: [], connections: [] });
    expect(a).toMatchObject({ proposal: null, options: [{ href: '#settings/cloud' }] });
  });

  it('a Credential a task could not use becomes a request; secrets in words are found by their marks', () => {
    expect(requestOfCredential({ name: 'gh', workspace: 'acme', spec: { type: 'github-token', source: { store: 'github' } } }, 'acme/api#3')).toEqual({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/api', level: 'read' });
    const red = makeRedactor();
    const t = 'here: ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB and glpat\x2dabcdefghijklmnopqrstu';
    expect(secretsIn(red(t), t)).toEqual(['github-token', 'gitlab-token']);
    expect(secretsIn('nothing', 'nothing')).toEqual([]);
  });
});

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-access-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const cat = loadCatalogue(dir);
  const store = new SqliteStateStore(':memory:');
  const model = new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'model answer' }) });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, giteaHosts: () => ['git.example.com'] });
  return { store, model, chat };
}

describe('the chat and access', () => {
  it('answers /access with a card from core, no model call, and words never grant', async () => {
    const w = world();
    const { id } = w.chat.ask('anna', 'give dop read access to github.com/acme/api');
    await w.chat.idle();
    const c = w.chat.get(id, 'anna');
    expect(c.messages.map((m) => m.role)).toEqual(['person', 'agent']);
    expect(c.messages[1]!.data!.access).toEqual({ kind: 'repo', provider: 'github', host: 'github.com', target: 'acme/api', level: 'read' });
    expect(c.messages[1]!.text).toContain('never grant');
    expect(w.model.log).toHaveLength(0);
    expect(w.store.auditOf(['chat.access-asked'])).toHaveLength(1);
    w.chat.ask('anna', '/access', id);
    await w.chat.idle();
    expect(w.chat.get(id, 'anna').messages.at(-1)!.data!.accessAsk).toBe(true);
  });

  it('refuses a pasted token: redacted in the transcript, never sent to the model, rotate it', async () => {
    const w = world();
    const token = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB';
    const { id } = w.chat.ask('anna', `here is the token ${token}`);
    await w.chat.idle();
    const c = w.chat.get(id, 'anna');
    expect(JSON.stringify(c.messages)).not.toContain(token);
    expect(c.messages[0]!.text).toContain('[REDACTED:github-token]');
    expect(c.messages[1]!.data!.secretRefused).toEqual({ kinds: ['github-token'] });
    expect(c.messages[1]!.text).toMatch(/rotate it now/);
    expect(w.model.log).toHaveLength(0);
    expect(JSON.stringify(w.store.auditOf(['chat.secret-refused', 'chat.asked']))).not.toContain(token);
  });
});
