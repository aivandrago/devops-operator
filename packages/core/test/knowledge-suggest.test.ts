/**
 * Suggest with AI for the blanks of starter facts: the evidence is collected only from this profile (its resources, its
 * services' docs chunks, its repositories through the read path, its tasks); a value without evidence is never given;
 * a value whose words are not in what it cites is low (not pre-filled); the per-fact and per-run budgets; dry-run, the
 * kill switch and the daily budget refuse; the rate limit; cancel; the audit; and the API.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, FactSuggester, KnowledgeView, Operator, ScriptedModel, giteaDocs, type StructuredRequest, type SuggestOptions } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Credential', 'gitea-read')}spec: { type: gitea-token, source: { store: gitea-read }, repositories: ["acme/billing"] }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [prod], repos: [{ host: gitea, credential: gitea-read, repo: acme/billing, docsPath: docs/ }] }`,
  // another profile: its names must never reach acme's suggestions
  `${H('OrgUnit', 'globex-co', 'globex')}spec: { level: company, title: Globex }`,
  `${H('Credential', 'globex-git', 'globex')}spec: { type: gitea-token, source: { store: globex-git }, repositories: ["globex/ledger"] }`,
  `${H('Service', 'ledger', 'globex')}spec: { title: Globex Ledger, team: globex-co, repos: [{ host: gitea, credential: globex-git, repo: globex/ledger, docsPath: docs/ }] }`,
].join('\n---\n');

const TOKEN = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB';
const DEPLOY = ['name: deploy', 'on:', '  push:', '    branches: [main]', 'jobs:', '  deploy:', '    runs-on: ubuntu-latest', '    environment: production', '    steps:', '      - uses: actions/checkout@v4', '      - name: sync', '        run: argocd app sync billing', ''].join('\n');
const FILES: Record<string, string> = {
  '.gitea/workflows/deploy.yml': DEPLOY,
  'README.md': `# Billing\n\nAsk in #billing-dev.\n\nexport GITEA_TOKEN=${TOKEN}\n`,
  'CODEOWNERS': '* @payments-leads\n',
  '.env': 'DB_PASSWORD=hunter2\n',
  'src/main.go': 'package main\n',
};

/** A Gitea that serves one repository (commits, trees, blobs) and remembers what was asked. */
function fakeGitea() {
  const asked: string[] = [];
  const sha = (p: string) => Buffer.from(p).toString('hex').slice(0, 40).padEnd(40, '0');
  const fetchLike = async (url: string) => {
    const u = new URL(url);
    asked.push(u.pathname);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    const m = /^\/api\/v1\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(u.pathname);
    if (!m || `${m[1]}/${m[2]}` !== 'acme/billing') return json({ message: 'not found' }, 404);
    if (m[3] === 'commits') return json([{ sha: 'c0ffee' }]);
    if (m[3].startsWith('git/trees/')) return json({ tree: Object.keys(FILES).map((p) => ({ path: p, type: 'blob', sha: sha(p), size: FILES[p]!.length })), truncated: false });
    const b = /^git\/blobs\/(.+)$/.exec(m[3]);
    const path = b ? Object.keys(FILES).find((p) => sha(p) === b[1]) : undefined;
    if (path) return json({ content: Buffer.from(FILES[path]!).toString('base64') });
    return json({ message: 'not found' }, 404);
  };
  const host = giteaDocs({ url: 'https://git.example.com', token: 't'.repeat(40), repositories: ['acme/billing', 'globex/ledger'] }, fetchLike as never);
  return { asked, host };
}

type Script = (r: StructuredRequest) => unknown;
function world(o: { script?: Script; costUsd?: number; opts?: Partial<SuggestOptions> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ksuggest-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const view = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme' });
  const draft = (node: string, text: string) => view.draft('anna', { node, text }, 'knowledge-small-company');
  know.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 'a1', commit: 'c0ffee', bytes: 80, chunks: [{ heading: 'Runbook > Deploy', text: 'Billing is deployed by the deploy workflow with Argo CD; the on-call rotation is in Opsgenie.' }] });
  // globex's own docs: never read for acme
  store.knowledge('globex').putFile({ service: 'ledger', repo: 'gitea:globex/ledger', path: 'docs/x.md', sha: 'b1', commit: 'd00d', bytes: 40, chunks: [{ heading: 'Deploy', text: 'Ledger is deployed by Spinnaker, the pipeline every team uses.' }] });
  const requests: StructuredRequest[] = [];
  const model = new ScriptedModel({ structured: { chat: (r) => { requests.push(r); return (o.script ?? (() => ({ blanks: [] })))(r); } }, ...(o.costUsd !== undefined ? { costUsd: o.costUsd } : {}) });
  const g = fakeGitea();
  const suggester = new FactSuggester({ store, know, workspace: 'acme', catalogue: () => cat, model, modelId: () => 'claude-test', writes: () => true, repoHost: () => g.host, ...o.opts });
  return { cat, store, know, view, draft, suggester, requests, gitea: g, model };
}
const refOf = (prompt: string, label: RegExp) => { const m = new RegExp(`\\[([RDFTC]\\d+)\\] ${label.source}`).exec(prompt); if (!m) throw new Error(`no ref for ${label}`); return m[1]!; };

describe('Suggest with AI', () => {
  it('grounds a value in this profile only: resources, docs chunks, repository files (secret files never read, tokens redacted); evidence with the line; nothing saved; audited', async () => {
    const w = world({
      script: (r) => ({ blanks: [{ blank: 1, found: true, value: 'the Gitea deploy workflow (argocd app sync)', confidence: 'high', evidence: [{ ref: refOf(r.prompt, /acme\/billing \.gitea\/workflows\/deploy\.yml/), line: 12 }, { ref: refOf(r.prompt, /docs acme\/billing docs\/runbook\.md/), line: 0 }], why: 'the workflow runs argocd app sync' }] }),
    });
    const f = w.draft('service:billing', 'Billing is deployed by [to fill: the pipeline or tool that deploys it].');
    const res = await w.suggester.suggest('anna', f.id);
    expect(res.blanks).toHaveLength(1);
    expect(res.blanks[0]).toMatchObject({ status: 'suggested', confidence: 'high', value: 'the Gitea deploy workflow (argocd app sync)' });
    expect(res.blanks[0]!.evidence.map((e) => e.label)).toEqual(['acme/billing .gitea/workflows/deploy.yml line 12', 'docs acme/billing docs/runbook.md § Runbook > Deploy']);
    expect(res.blanks[0]!.evidence[1]!.link).toBe('#knowledge/service/billing');
    expect(res.costUsd).toBe(0.01);
    expect(res.model).toBe('claude-test');

    const r = w.requests[0]!;
    expect(r.maxBudgetUsd).toBe(0.05);
    expect(r.model).toBe('claude-test');
    // this profile's resources, docs and files
    expect(r.prompt).toMatch(/Policy default approvers[\s\S]*W1: platform-lead/);
    expect(r.prompt).toMatch(/Slack intake devops-slack[\s\S]*#devops-help/);
    expect(r.prompt).toMatch(/credentials \(names only\)[\s\S]*gitea-read: gitea-token/);
    expect(r.prompt).toMatch(/Service billing[\s\S]*acme\/billing \(gitea, docs docs\/\)/);
    expect(r.prompt).toContain('12:         run: argocd app sync billing');
    expect(r.prompt).toContain('Argo CD');
    // never another profile's, never a secret file, never a token
    for (const x of ['globex-oncall', 'Jira OPS', 'globex-git', 'Globex Ledger', 'Spinnaker', 'hunter2', TOKEN]) expect(r.prompt).not.toContain(x);
    expect(w.gitea.asked.some((p) => p.includes('globex'))).toBe(false);
    expect(w.gitea.asked.filter((p) => p.includes('/git/blobs/')).length).toBe(3); // deploy.yml, CODEOWNERS, README: not .env, not code

    // nothing saved: the fact still waits with its blank
    expect(w.know.getFact(f.id)).toMatchObject({ status: 'proposed', text: f.text });
    const audit = w.store.auditRows(0, 1000).filter((x) => x.kind === 'knowledge.suggest');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor).toBe('anna');
    expect(audit[0]!.data).toMatchObject({ ids: [f.id], model: 'claude-test', costUsd: 0.01, suggested: 1, low: 0, notFound: 0, evidence: ['acme/billing .gitea/workflows/deploy.yml line 12', 'docs acme/billing docs/runbook.md § Runbook > Deploy'] });
    expect(JSON.stringify(audit[0]!.data)).not.toContain(TOKEN);
    // the spend counts toward the daily budget, under its own stage
    expect(w.store.auditOf(['model.usage']).map((x) => (x.data as { what: string }).what)).toEqual(['knowledge']);
    // the repository is read once in ten minutes
    const blobs = w.gitea.asked.length;
    await w.suggester.suggest('anna', f.id);
    expect(w.gitea.asked.length).toBe(blobs);
  });

  it('never invents: no evidence → not found; unknown refs → not found; a value not in what it cites → low, not pre-filled; a secret → dropped', async () => {
    const w = world({
      script: (r) => {
        const policy = refOf(r.prompt, /Policy default approvers/);
        return {
          blanks: [
            { blank: 1, found: true, value: 'PagerDuty', confidence: 'high', evidence: [], why: 'usual tool' },
            { blank: 2, found: true, value: '#incidents', confidence: 'high', evidence: [{ ref: 'R99', line: 0 }], why: '' },
            { blank: 3, found: true, value: 'Sarah Connor', confidence: 'high', evidence: [{ ref: policy, line: 0 }], why: 'the approver' },
            { blank: 4, found: true, value: TOKEN, confidence: 'high', evidence: [{ ref: policy, line: 0 }], why: '' },
            { blank: 5, found: false, value: '', confidence: 'low', evidence: [], why: 'no channel for this is configured' },
          ],
        };
      },
    });
    const f = w.draft('org:acme-co', 'On-call: [to fill: a]; incidents: [to fill: b]; approver: [to fill: c]; token: [to fill: d]; chat: [to fill: e].');
    const res = await w.suggester.suggest('anna', f.id);
    expect(res.blanks.map((b) => [b.status, b.value ?? null])).toEqual([['not-found', null], ['not-found', null], ['low', 'Sarah Connor'], ['not-found', null], ['not-found', null]]);
    expect(res.blanks[0]!.why).toMatch(/no evidence/);
    expect(res.blanks[2]!.evidence.map((e) => e.label)).toEqual(['Policy default approvers']);
    expect(res.blanks[3]!.why).toMatch(/secret/);
    expect(res.blanks[4]!.why).toBe('no channel for this is configured');
    expect(JSON.stringify(w.store.auditRows(0, 1000))).not.toContain(TOKEN);
    // grounded in the cited evidence: the Policy approver is high when the model says so
    const w2 = world({ script: (r) => ({ blanks: [{ blank: 1, found: true, value: 'platform-lead', confidence: 'high', evidence: [{ ref: refOf(r.prompt, /Policy default approvers/), line: 0 }], why: '' }] }) });
    const g = w2.draft('org:acme-co', 'Production changes need approval from [to fill: who approves them] before they start.');
    expect((await w2.suggester.suggest('anna', g.id)).blanks[0]).toMatchObject({ status: 'suggested', value: 'platform-lead', confidence: 'high' });
  });

  it('budgets: $0.05 a fact, $0.50 a run (measured with the fake: 10 facts at $0.01 = $0.10); a spent run asks no more', async () => {
    const answer = () => ({ blanks: [{ blank: 1, found: false, value: '', confidence: 'low', evidence: [], why: 'not found' }] });
    const w = world({ script: answer });
    const ids = Array.from({ length: 10 }, (_, i) => w.draft('service:billing', `Fact ${i} lives in [to fill: a place].`).id);
    const run = w.suggester.start('anna', ids);
    expect(run).toMatchObject({ ids, capUsd: 0.5, perFactUsd: 0.05, model: 'claude-test' });
    let spent = 0;
    for (const id of ids) spent += (await w.suggester.suggest('anna', id, run.run)).costUsd;
    expect(Math.round(spent * 100) / 100).toBe(0.1);
    expect(w.requests.every((r) => r.maxBudgetUsd === 0.05)).toBe(true);

    // an expensive model: the run stops before it passes its cap
    const x = world({ script: answer, costUsd: 0.2 });
    const more = Array.from({ length: 5 }, (_, i) => x.draft('service:billing', `Fact ${i} lives in [to fill: a place].`).id);
    const r2 = x.suggester.start('anna', more);
    const out = [];
    for (const id of more) out.push(await x.suggester.suggest('anna', id, r2.run));
    expect(out.map((o) => o.stopped ?? 'asked')).toEqual(['asked', 'asked', 'asked', 'the budget of this run ($0.50) is spent', 'the budget of this run ($0.50) is spent']);
    expect(x.requests).toHaveLength(3);
    expect(out[3]!.blanks[0]!.status).toBe('not-found');
  });

  it('dry-run, the kill switch and the daily budget refuse before any model call; no model refuses', async () => {
    const dry = world({ opts: { writes: () => false } });
    const f = dry.draft('service:billing', 'Billing is deployed by [to fill: the tool].');
    await expect(dry.suggester.suggest('anna', f.id)).rejects.toThrow(/dry-run/);
    expect(() => dry.suggester.start('anna', [f.id])).toThrow(/dry-run/);
    expect(dry.suggester.state()).toMatchObject({ on: false, why: expect.stringMatching(/dry-run/) });
    expect(dry.requests).toHaveLength(0);

    const kill = world();
    const g = kill.draft('service:billing', 'Billing is deployed by [to fill: the tool].');
    kill.store.addDeny('workspace:acme', 'stop');
    await expect(kill.suggester.suggest('anna', g.id)).rejects.toThrow(/kill switch/);

    const spent = world({ opts: { blocked: () => 'the daily budget of $30 is spent' } });
    const k = spent.draft('service:billing', 'Billing is deployed by [to fill: the tool].');
    await expect(spent.suggester.suggest('anna', k.id)).rejects.toThrow(/daily budget/);

    const none = world({ opts: { modelId: () => undefined } });
    expect(none.suggester.state()).toMatchObject({ on: true, model: 'claude-sonnet-5-5' }); // the Workspace's ModelConfig
    const noModel = new FactSuggester({ store: none.store, know: none.know, workspace: 'acme', catalogue: () => none.cat, writes: () => true });
    expect(noModel.state()).toMatchObject({ on: false, why: expect.stringMatching(/no model/) });

    // a confirmed fact or one without a blank is not asked about
    const ok = world();
    const done = ok.draft('service:billing', 'Billing is deployed by [to fill: the tool].');
    ok.view.fill('anna', done.id, { answers: ['Argo CD'] });
    await expect(ok.suggester.suggest('anna', done.id)).rejects.toThrow(/no blank/);
  });

  it('rate limit per person; cancel stops a run; a run is its owner\'s only', async () => {
    const w = world({ opts: { limits: { factsPer10Min: 2 } } });
    const ids = [1, 2, 3].map((i) => w.draft('service:billing', `Fact ${i} lives in [to fill: a place].`).id);
    await w.suggester.suggest('anna', ids[0]!);
    await w.suggester.suggest('anna', ids[1]!);
    await expect(w.suggester.suggest('anna', ids[2]!)).rejects.toThrow(/at most 2 facts in ten minutes/);
    await w.suggester.suggest('boris', ids[2]!); // another person has their own allowance

    const c = world();
    const more = [1, 2].map((i) => c.draft('service:billing', `Fact ${i} lives in [to fill: a place].`).id);
    const run = c.suggester.start('anna', more);
    await expect(c.suggester.suggest('boris', more[0]!, run.run)).rejects.toThrow(/no such run of yours/);
    await c.suggester.suggest('anna', more[0]!, run.run);
    expect(c.suggester.cancel('anna', run.run)).toMatchObject({ cancelled: true, done: 1 });
    await expect(c.suggester.suggest('anna', more[1]!, run.run)).rejects.toThrow(/stopped/);
    expect(c.store.auditRows(0, 1000).filter((x) => x.kind === 'knowledge.suggest').map((x) => (x.data as { cancelled?: boolean }).cancelled ?? false)).toEqual([false, true]);
  });
});

describe('the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('GET /api/knowledge/suggest, POST /api/knowledge/suggest, facts/<id>/suggest, suggest/<run>/cancel', async () => {
    const w = world({ script: (r) => ({ blanks: [{ blank: 1, found: true, value: 'platform-lead', confidence: 'high', evidence: [{ ref: refOf(r.prompt, /Policy default approvers/), line: 0 }], why: '' }] }) });
    const dir = mkdtempSync(join(tmpdir(), 'dop-ksuggest-api-'));
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const t = tokens.add('anna', ['platform-lead']);
    const t2 = tokens.add('boris', []);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.model, workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, knowledge: w.view, suggester: w.suggester } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown, tok = t) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const a = w.draft('org:acme-co', 'Production changes need approval from [to fill: who approves them] before they start.');
    const b = w.draft('org:acme-co', 'Incidents go to [to fill: the channel].');
    expect((await call('GET', '/api/knowledge/suggest')).body).toEqual({ on: true, why: null, model: 'claude-test', perFactUsd: 0.05, perRunUsd: 0.5 });
    const one = await call('POST', `/api/knowledge/facts/${a.id}/suggest`, {});
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.blanks[0]).toMatchObject({ status: 'suggested', value: 'platform-lead' });
    const run = await call('POST', '/api/knowledge/suggest', { ids: [a.id, b.id, 999] });
    expect(run.body).toMatchObject({ ids: [a.id, b.id], capUsd: 0.5 });
    expect((await call('POST', `/api/knowledge/facts/${b.id}/suggest`, { run: run.body.run }, t2)).status).toBe(404);
    expect((await call('POST', `/api/knowledge/facts/${b.id}/suggest`, { run: run.body.run })).status).toBe(200);
    expect((await call('POST', `/api/knowledge/suggest/${run.body.run}/cancel`, {})).body).toMatchObject({ cancelled: true, done: 1 });
    expect((await call('POST', '/api/knowledge/suggest', { ids: [] })).status).toBe(400);
    expect((await call('POST', `/api/knowledge/facts/${a.id}/suggest`, { run: '00000000-0000-0000-0000-000000000000' })).status).toBe(404);
    // the fact is still the person's to save and confirm
    expect(w.know.getFact(a.id)!.status).toBe('proposed');
  });
});
