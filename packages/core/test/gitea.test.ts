import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ChatService, GITEA_TOOLS, giteaTools, provider, ScriptedModel, type AgentRequest } from '../src/index.js';
import { makeRedactor } from '../src/redact.js';

const TOKEN = 'a'.repeat(40);
const API = 'https://git.example.com/api/v1';
function server(routes: Record<string, unknown>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const hit = routes[url.slice(API.length)] ?? routes[url.slice(API.length).split('?')[0]!];
    if (hit instanceof Response) return hit;
    if (hit === undefined) return new Response('{}', { status: 404 });
    return new Response(typeof hit === 'string' ? hit : JSON.stringify(hit), { status: 200 });
  };
  const call = async (name: string, i: Record<string, string>) => giteaTools({ server: 'gitea', login: () => ({ url: 'https://git.example.com', token: TOKEN, repositories: ['acme/infra', 'tools/*'] }), redact: makeRedactor(), fetch: f }).find((t) => t.name === `gitea_${name}`)!.run(i, new AbortController().signal);
  return { calls, f, call };
}
const PR = { number: 7, title: 'Bump nodes', state: 'open', user: { login: 'anna' }, head: { ref: 'bump', sha: 'abc123' }, base: { ref: 'main' }, mergeable: false, updated_at: '2026-12-17T10:00:00Z', body: 'bigger', changed_files: 1 };

describe('reading Gitea', () => {
  it('pull requests with their checks; a failed run down to the end of its log', async () => {
    const s = server({
      '/repos/acme/infra/pulls': [PR], '/repos/acme/infra/commits/abc123/status': { state: 'failure', statuses: [{ context: 'ci / test', status: 'failure', description: 'Failing after 2m' }] },
      '/repos/acme/infra/pulls/7': PR, '/repos/acme/infra/pulls/7/files': [{ filename: 'main.tf', status: 'changed', additions: 1, deletions: 2 }], '/repos/acme/infra/pulls/7/reviews': [{ user: { login: 'ben' }, state: 'APPROVED' }],
      '/repos/acme/infra/issues/7/comments': [{ user: { login: 'ben' }, created_at: '2026-12-17T10:00:00Z', body: 'token=abcdef1234567' }],
      '/repos/acme/infra/actions/runs': { workflow_runs: [{ id: 5, path: 'ci.yml@refs/heads/bump', status: 'completed', conclusion: 'failure', event: 'push', head_branch: 'bump', head_sha: 'abc123', display_title: 'Bump' }] },
      '/repos/acme/infra/actions/runs/5/jobs': { jobs: [{ id: 9, name: 'test', status: 'completed', conclusion: 'failure', steps: [{ name: 'build', conclusion: 'success' }, { name: 'unit', conclusion: 'failure' }] }] },
      '/repos/acme/infra/actions/jobs/9/logs': `${'x'.repeat(99)}\n`.repeat(20_000) + 'FAIL: quota exceeded\n',
    });
    expect((await s.call('pulls', { repo: 'acme/infra' })).text).toBe('#7 Bump nodes: open, by anna, bump → main, checks failure, cannot be merged as it is, updated 2026-12-17 10:00');
    const one = (await s.call('pull', { repo: 'acme/infra', number: '7' })).text;
    for (const x of ['ci / test: failure (Failing after 2m)', 'ben approved', 'main.tf changed +1 −2', 'Comments (1)']) expect(one).toContain(x);
    expect(one).not.toContain('abcdef1234567');
    expect((await s.call('ci', { repo: 'acme/infra' })).text).toContain('run 5 ci.yml: failure, push on bump');
    expect((await s.call('ci', { repo: 'acme/infra', run: '5' })).text).toBe('job 9 test: failure\n  failed step: unit');
    const log = (await s.call('ci_log', { repo: 'acme/infra', job: '9', lines: '3' })).text;
    expect(log.split('\n')).toHaveLength(3);
    expect(log).toContain('FAIL: quota exceeded');
    const found = (await s.call('ci_log', { repo: 'acme/infra', job: '9', find: 'fail:' })).text;
    expect(found.split('\n').length).toBeLessThan(12);
    expect(found.endsWith('FAIL: quota exceeded')).toBe(true);
    expect((await s.call('ci_log', { repo: 'acme/infra', job: '9', find: 'segfault' })).text).toContain('is not in the log');
    expect(s.calls.every((c) => (c.init.method ?? 'GET') === 'GET' && c.init.redirect === 'manual' && c.url.startsWith(API))).toBe(true);
  });

  it('a pull request without any check has none, not pending ones', async () => {
    const s = server({ '/repos/acme/infra/pulls': [PR], '/repos/acme/infra/commits/abc123/status': { state: 'pending', statuses: null, total_count: 0 } });
    expect((await s.call('pulls', { repo: 'acme/infra' })).text).toContain('checks none');
  });

  it('only the listed repositories, whatever the token sees; nothing leaves its place in the path', async () => {
    const s = server({ '/repos/search': { data: [{ full_name: 'acme/infra' }, { full_name: 'acme/payroll' }, { full_name: 'Tools/x' }] } });
    const list = (await s.call('repos', {})).text;
    expect(list).toContain('acme/infra'); expect(list).toContain('Tools/x'); expect(list).not.toContain('payroll');
    s.calls.length = 0;
    for (const repo of ['acme/payroll', 'acme/infra/../payroll', 'tools/..', 'acme/infra?x=', 'toolsx/y', '']) for (const t of GITEA_TOOLS.filter((x) => x !== 'repos')) expect((await s.call(t, { repo, number: '1', job: '1' })).isError).toBe(true);
    for (const i of [{ path: '../../payroll/contents/x' }, { path: '.env' }, { path: 'a/prod.tfstate' }, { path: 'keys/id_rsa' }]) expect((await s.call('file', { repo: 'acme/infra', ...i })).isError).toBe(true);
    expect((await s.call('pull', { repo: 'acme/infra', number: '1/merge' })).isError).toBe(true);
    expect(s.calls).toEqual([]);
  });

  it('reads files and folders; a redirect, a refusal and a binary file are said plainly, without the token', async () => {
    const file = (b: Buffer) => ({ type: 'file', size: b.length, content: b.toString('base64') });
    const s = server({ '/repos/acme/infra/contents': [{ name: 'src', type: 'dir' }, { name: 'a.txt', type: 'file', size: 2 }], '/repos/acme/infra/contents/a%20b/c.txt?ref=v1': file(Buffer.from('привет')), '/repos/acme/infra/contents/x.bin': file(Buffer.from([1, 0, 2])),
      '/repos/acme/infra/issues/1': new Response(null, { status: 301, headers: { location: 'https://evil.example/' } }), '/repos/acme/infra/commits': new Response('{}', { status: 403 }) });
    expect((await s.call('file', { repo: 'acme/infra' })).text).toBe('src/\na.txt (2 bytes)');
    expect((await s.call('file', { repo: 'acme/infra', path: 'a b/c.txt', ref: 'v1' })).text).toBe('привет');
    expect((await s.call('file', { repo: 'acme/infra', path: 'x.bin' })).text).toContain('binary');
    expect((await s.call('issue', { repo: 'acme/infra', number: '1' })).text).toContain('redirect');
    expect((await s.call('commits', { repo: 'acme/infra' })).text).toContain('no read scope');
  });

  it('the connection test names the user and warns about an administrator', async () => {
    const p = provider('gitea')!;
    const f = async () => new Response(JSON.stringify({ login: 'bot', is_admin: true }));
    expect(await p.test({ url: 'https://git.example.com', token: TOKEN }, f, Date.now)).toContain('bot (an administrator');
    expect(p.check!({ url: 'http://git.example.com', token: 'x' })).toContain('https');
  });
});

const CRED = (repos: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Credential\nmetadata: { name: gitea, workspace: acme }\nspec:\n  type: gitea-token\n  source: { store: gitea }\n${repos}`;
const SERVER = (more = '') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ToolServer\nmetadata: { name: gitea, workspace: acme }\nspec:\n  type: gitea\n  credential: gitea\n  tools:\n    - { name: pulls, tier: R }\n${more}`;
const AGENT = `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Agent\nmetadata: { name: asker, workspace: acme }\nspec:\n  role: chat\n  model: sonnet-exec\n  instructions: prompts/cluster-chat.md\n  tools:\n    - server: gitea\n      allow: [pulls]\n`;
function agents(cred: string, srv: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-gitea-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'agents/zz.yaml'), [cred, srv, AGENT].join('---\n'));
  return loadCatalogue(dir);
}

describe('granting Gitea', () => {
  it('needs a list of repositories; only known, read-only tools', () => {
    const bad = (c: string, s: string) => agents(c, s).invalid.flatMap((e) => e.errors).join('\n');
    expect(bad(CRED('  repositories: [acme/infra]\n'), SERVER())).toBe('');
    expect(bad(CRED(''), SERVER())).toContain('repositories');
    expect(bad(CRED('  repositories: ["*"]\n'), SERVER())).toContain('not owner/name');
    expect(bad(CRED('  repositories: [acme/infra]\n'), SERVER('    - { name: merge, tier: W1 }\n'))).toContain('not "merge"');
    expect(bad(CRED('  repositories: [acme/infra]\n'), SERVER().replace('tier: R', 'tier: W0'))).toContain('its tier is R');
  });

  it('the chat gets the tools and the gate allows only what was granted', async () => {
    const cat = agents(CRED('  repositories: [acme/infra]\n'), SERVER());
    let req: AgentRequest | undefined;
    const used: string[] = [];
    const s = server({ '/repos/acme/infra/pulls': [] });
    const model = new ScriptedModel({ structured: {}, agent: (r) => { req = r; return { calls: [{ tool: 'gitea_pulls', input: { repo: 'acme/infra' } }, { tool: 'gitea_issues', input: { repo: 'acme/infra' } }], text: 'ok' }; } });
    const chat = new ChatService({ store: new SqliteStateStore(':memory:'), workspace: 'acme', catalogue: () => cat, model, reads: { gitea: (c, f) => { used.push(`${c} ${f}`); return { url: 'https://git.example.com', token: TOKEN, repositories: ['acme/infra'] }; }, giteaFetch: s.f } });
    chat.ask('anna', 'open pull requests?'); await chat.idle();
    expect(req!.tools.map((t) => t.name)).toContain('gitea_pulls');
    expect(used).toEqual(['gitea ToolServer gitea']);
    expect(s.calls).toHaveLength(1);
  });

  it('a file at a short commit id, the diff of a commit, and the commits between two refs', async () => {
    const FULL = 'cd94cf2cb08514ca8cd38f5a86c1578ec154e14b', OLD = '23815cc0000000000000000000000000000000aa';
    const file = (b: Buffer) => ({ type: 'file', size: b.length, content: b.toString('base64') });
    const DIFF = 'diff --git a/shop/calc.py b/shop/calc.py\n-    return round(amount * (1 - rate), 2)\n+    return round(amount * rate, 2)\n';
    const s = server({
      '/repos/acme/infra/git/commits/cd94cf2': { sha: FULL }, '/repos/acme/infra/git/commits/23815cc': { sha: OLD },
      [`/repos/acme/infra/contents/shop/calc.py?ref=${FULL}`]: file(Buffer.from('def apply_discount(): pass\n')),
      [`/repos/acme/infra/git/commits/${FULL}.diff`]: DIFF + 'diff --git a/README.md b/README.md\n+x\n',
      [`/repos/acme/infra/compare/${OLD}...${FULL}`]: { total_commits: 1, commits: [{ sha: FULL }] },
    });
    // the contents API wants the full id: the short one is resolved first
    expect((await s.call('file', { repo: 'acme/infra', path: 'shop/calc.py', ref: 'cd94cf2' })).text).toContain('apply_discount');
    expect(s.calls.some((x) => x.url.endsWith(`contents/shop/calc.py?ref=${FULL}`))).toBe(true);
    const one = (await s.call('commits', { repo: 'acme/infra', ref: 'cd94cf2', diff: 'true' })).text;
    expect(one).toContain('amount * rate');
    expect(one).toContain('README.md');
    expect((await s.call('commits', { repo: 'acme/infra', ref: 'cd94cf2', diff: 'true', path: 'shop/calc.py' })).text).not.toContain('README.md');
    const range = (await s.call('commits', { repo: 'acme/infra', base: '23815cc', ref: 'cd94cf2', diff: 'true' })).text;
    expect(range).toContain('# commit cd94cf2cb0');
    expect(range).toContain('amount * rate');
    expect((await s.call('commits', { repo: 'acme/infra', diff: 'true' })).isError).toBe(true);
    expect((await s.call('file', { repo: 'acme/infra', path: 'a', ref: '../x' })).isError).toBe(true);
  });
});
