/**
 * Suggest answers on dop's questions (a task in Clarifying, SPEC §5.6.13): the answers' shape and sources (a fact, the
 * ssh rules of a tool server, a file read through the read-only Gitea lookup), what is not known stays open, a cited
 * source must be one given or read, no secret reaches the model, the gate and the budget and kill switch refuse, the
 * rate limit, the audit (never an answer), the "used" record, and the API (a person only, never an API token).
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, AskSuggester, OPEN_MARK, Operator, type AgentRequest, type AgentTool, type AskSuggestOptions, type Gate, type ModelPort } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLEhostkeyEXAMPLEhostkeyEXAMPLEhostk';
const H = (kind: string, name: string, ws = 'acme') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: ${ws} }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co, owners: [maria] }`,
  `${H('Credential', 'gitea-ops')}spec: { type: gitea-token, source: { store: gitea-ops }, repositories: ["acme/ops"] }`,
  `${H('Service', 'build-pool')}spec: { title: Build pool, team: platform, environments: [staging], repos: [{ host: gitea, credential: gitea-ops, repo: acme/ops }] }`,
  `${H('Credential', 'ssh-ops')}spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }`,
  `${H('ToolServer', 'build-hosts')}spec:
  type: ssh
  credential: ssh-ops
  tools: [{ name: run, tier: W1 }]
  ssh:
    hosts:
      - { name: build-1, address: build-1.example.com, user: dop, environment: staging, hostKeys: ["${HOSTKEY}"] }
    rules:
      W1: ["docker system prune --filter until=<word>", "fstrim -v /var/lib/pool"]
    sudo: ["fstrim -v /var/lib/pool", "docker system prune *"]`,
].join('\n---\n');

const QUESTIONS = [
  'Which commands need an approval every time on the build host?',
  'Where does the DiskSpaceHigh rule live, and what runbook_url should it point to?',
  'Who approves the cleanup on the build host, and in which window?',
  'Should log rotation be set up as part of this ticket?',
];
const TOKEN = 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB';
const PASSWORD = 'Sup3rS3cretPw';
const FILES: Record<string, string> = {
  'alerts/disk.yml': `groups:\n- name: disk\n  rules:\n  - alert: DiskSpaceHigh\n    annotations:\n      runbook_url: https://wiki.example.com/runbooks/disk\n# password: ${PASSWORD}\n`,
};

type Plan = { calls?: { tool: string; input: Record<string, string> }[]; answers?: (seen: Seen) => unknown[] | undefined; error?: Error; ok?: false };
interface Seen { reqs: AgentRequest[]; texts: string[]; outputs: string[]; denied: { tool: string; reason: string }[] }

/** A model that makes the given lookups through the real gate and tools, then answers through answer_questions. */
function fakeModel(plan: (req: AgentRequest, seen: Seen) => Plan): { port: ModelPort; seen: Seen } {
  const seen: Seen = { reqs: [], texts: [], outputs: [], denied: [] };
  const port: ModelPort = {
    structured: async () => { throw new Error('not used'); },
    agent: async (req) => {
      seen.reqs.push(req);
      seen.texts.push(`${req.system}\n${req.prompt}`);
      const p = plan(req, seen);
      if (p.error) throw p.error;
      const signal = new AbortController().signal;
      for (const c of p.calls ?? []) {
        const tool = req.tools.find((t) => t.name === c.tool);
        if (!tool) { seen.denied.push({ tool: c.tool, reason: 'not offered' }); continue; }
        const call = tool.toCall?.(c.input);
        if (call) { const d = req.gate(call); if (d.verdict !== 'allow') { seen.denied.push({ tool: c.tool, reason: d.reason }); continue; } }
        seen.outputs.push((await tool.run(c.input, signal)).text);
      }
      const a = p.answers?.(seen);
      if (a) await req.tools.find((t) => t.name === 'answer_questions')!.run({ answers: JSON.stringify(a) }, signal);
      return { ok: p.ok ?? true, text: '', usage: { costUsd: 0.012, model: req.model }, denied: seen.denied, ...(p.ok === false ? { error: 'budget' as const } : {}) };
    },
  };
  return { port, seen };
}

/** The chat agent's read-only Gitea lookup, as ChatService.readLookups gives it: file reads pass, the rest is refused. */
const lookups = () => ({
  tools: [
    { name: 'gitea_file', description: 'A file', schema: { type: 'object', properties: { repo: { type: 'string' }, path: { type: 'string' }, ref: { type: 'string' } }, required: ['repo'], additionalProperties: false }, toCall: () => ({ server: 'gitea', kind: 'mcp', tool: 'file' }), run: async (i) => (FILES[i.path ?? ''] ? { text: FILES[i.path!]! } : { text: 'not found', isError: true }) },
    { name: 'gitea_commits', description: 'Commits', schema: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'], additionalProperties: false }, toCall: () => ({ server: 'gitea', kind: 'mcp', tool: 'commits' }), run: async () => ({ text: 'c0ffee fix' }) },
  ] as AgentTool[],
  gate: ((call) => (call.kind === 'mcp' && call.tool === 'file' ? { verdict: 'allow', reason: 'R', server: call.server, tier: 'R' } : { verdict: 'deny', reason: 'not granted to the chat agent', server: call.server })) as Gate,
});

function world(plan: (req: AgentRequest, seen: Seen) => Plan, opts: Partial<AskSuggestOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-asksg-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'asks.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const know = store.knowledge('acme');
  store.upsertTask({ key: 'PLAT-7', workspace: 'acme', title: 'Find what fills the disk on the build pool and add runbook_url', state: 'Clarifying', playbook: 'p6-terraform-change', env: 'staging', requester: 'lee' });
  store.audit({ task: 'PLAT-7', actor: 'intake', kind: 'ticket', data: { title: 'Disk on the build pool', body: `The pool is full again. The bot token is ${TOKEN} and password: ${PASSWORD} for the box.` } });
  store.audit({ task: 'PLAT-7', actor: 'core', kind: 'task.service', data: { service: 'build-pool', why: 'test' } });
  store.audit({ task: 'PLAT-7', actor: 'core', kind: 'question', data: { questions: QUESTIONS } });
  const fact = know.addFact({ node: 'service:build-pool', text: 'Cleanups on the build pool are approved by maria and run in the CI window 02:00-04:00 UTC.', status: 'confirmed', source: { kind: 'person', by: 'maria' } });
  const m = fakeModel(plan);
  const sg = new AskSuggester({ store, know, workspace: 'acme', catalogue: () => cat, model: m.port, configured: () => 'claude-sonnet-5-5', lookups, ...opts });
  return { dir, cat, store, know, fact, sg, seen: m.seen, port: m.port };
}
const refOf = (text: string, label: string) => { const m = new RegExp(`\\[([A-Z]\\d+)\\] ${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).exec(text); if (!m) throw new Error(`no ref for ${label}`); return m[1]!; };

/** The usual good answers: Q1 from the ssh rules, Q2 from the file read (G1), Q3 from the fact, Q4 not known. */
const good = (req: AgentRequest): Plan => ({
  calls: [{ tool: 'gitea_file', input: { repo: 'acme/ops', path: 'alerts/disk.yml' } }],
  answers: () => [
    { question: 1, found: true, answer: 'docker system prune --filter until=<word> and fstrim -v /var/lib/pool are W1: approval every time.', confidence: 'high', sources: [refOf(req.prompt, 'ToolServer build-hosts ssh rules')], why: 'the W1 list of build-hosts' },
    { question: 2, found: true, answer: 'In acme/ops alerts/disk.yml; runbook_url https://wiki.example.com/runbooks/disk', confidence: 'high', sources: ['G1'], why: 'the rule file' },
    { question: 3, found: true, answer: 'maria approves; the CI window 02:00-04:00 UTC.', confidence: 'medium', sources: [/\[(F\d+)\] F\d+ on service build-pool/.exec(req.prompt)![1]!], why: 'a confirmed fact' },
    { question: 4, found: false, answer: '', confidence: 'low', sources: [], why: 'nothing says whether it is in scope: the requester decides' },
  ],
});

describe('Suggest answers', () => {
  it('answers each question with its sources; what is not known stays open; a numbered draft; the audit has no answer', async () => {
    const w = world(good);
    const r = await w.sg.suggest('lee', 'PLAT-7');
    expect(r.model).toBe('claude-opus-5-6'); // no chat model given here: the model of the learn step
    expect(w.seen.reqs[0]!.use).toBe('suggest');
    expect(w.seen.reqs[0]!.maxBudgetUsd).toBe(0.5); // askUsd, below the chat's $2 a reply
    expect(w.seen.reqs[0]!.system).toContain('"Yes" or "No" first');
    expect(r.answers.map((a) => a.status)).toEqual(['proposed', 'proposed', 'proposed', 'open']);
    expect(r.answers[0]!.sources).toEqual([{ ref: expect.stringMatching(/^R\d+$/), kind: 'resource', label: 'ToolServer build-hosts ssh rules' }]);
    expect(r.answers[1]!.sources).toEqual([{ ref: 'G1', kind: 'file', label: 'acme/ops alerts/disk.yml' }]);
    expect(r.answers[2]!.sources).toEqual([{ ref: `F${w.fact.id}`, kind: 'fact', label: `F${w.fact.id} on service build-pool`, link: '#knowledge/node/service/build-pool' }]);
    expect(r.answers[2]!.confidence).toBe('medium');
    expect(r.answers[3]).toMatchObject({ status: 'open', answer: '', why: 'nothing says whether it is in scope: the requester decides', sources: [] });
    expect(r.draft.split('\n')).toEqual([
      '1. docker system prune --filter until=<word> and fstrim -v /var/lib/pool are W1: approval every time.',
      '2. In acme/ops alerts/disk.yml; runbook_url https://wiki.example.com/runbooks/disk',
      '3. maria approves; the CI window 02:00-04:00 UTC.',
      `4. ${OPEN_MARK}`,
    ]);
    expect(r.costUsd).toBe(0.012);
    expect(r.looked).toBe(1);
    // what the model got: the task, the questions, the fact, the ssh rules and sudo list, the credentials by name only
    const text = w.seen.texts[0]!;
    for (const q of QUESTIONS) expect(text).toContain(q);
    expect(text).toContain('Cleanups on the build pool are approved by maria');
    expect(text).toContain('sudo -n allowed for: fstrim -v /var/lib/pool | docker system prune *');
    expect(text).toContain('- gitea-ops: gitea-token for acme/ops');
    // the audit: who, the model, the cost, the sources; never an answer
    const row = w.store.auditOf(['ask.suggested'], { task: 'PLAT-7' }).at(-1)!;
    expect(row.actor).toBe('lee');
    expect(row.data).toMatchObject({ model: 'claude-opus-5-6', costUsd: 0.012, questions: 4, proposed: 3, open: 1, suggestion: r.id, looked: 1 });
    expect((row.data as { sources: string[] }).sources).toContain('G1 acme/ops alerts/disk.yml');
    expect(JSON.stringify(row.data)).not.toContain('wiki.example.com');
    // the spend is counted on the task (budgets see it)
    expect(w.store.spent('PLAT-7').task).toBeCloseTo(0.012);
    // nothing was written on the task: the person sends
    expect(w.store.auditOf(['ticket.comment'], { task: 'PLAT-7' })).toEqual([]);
  });

  it('never invents: an unknown source, no source, a secret are open; words not in the sources are low', async () => {
    const w = world((req) => ({
      answers: () => [
        { question: 1, found: true, answer: 'Everything needs approval.', confidence: 'high', sources: ['R99', 'F999', 'G7'], why: '' },
        { question: 2, found: true, answer: 'In the monitoring repo.', confidence: 'high', sources: [], why: '' },
        { question: 3, found: true, answer: `Use token ${TOKEN}`, confidence: 'high', sources: [refOf(req.prompt, 'task PLAT-7')], why: '' },
        { question: 4, found: true, answer: 'Quarterly kubernetes upgrades.', confidence: 'high', sources: [refOf(req.prompt, 'task PLAT-7')], why: '' },
      ],
    }));
    const r = await w.sg.suggest('lee', 'PLAT-7');
    expect(r.answers.map((a) => [a.status, a.why])).toEqual([
      ['open', 'no source for an answer: left for you'],
      ['open', 'no source for an answer: left for you'],
      ['open', 'the answer looked like a secret: left out'],
      ['proposed', ''],
    ]);
    expect(r.answers[3]!.confidence).toBe('low');
    expect(r.draft).not.toContain(TOKEN);
  });

  it('no secret value reaches the model: the ticket and a file read are redacted; a refused lookup is no source', async () => {
    const w = world(() => ({
      calls: [{ tool: 'gitea_file', input: { repo: 'acme/ops', path: 'alerts/disk.yml' } }, { tool: 'gitea_commits', input: { repo: 'acme/ops' } }, { tool: 'gitea_comment', input: { repo: 'acme/ops' } }],
      answers: () => [{ question: 1, found: true, answer: 'c0ffee fix', confidence: 'high', sources: ['G2'], why: '' }],
    }));
    const r = await w.sg.suggest('lee', 'PLAT-7');
    const all = [...w.seen.texts, ...w.seen.outputs].join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(PASSWORD);
    expect(all).toContain('runbook_url: https://wiki.example.com/runbooks/disk'); // the file itself did arrive
    // only read tools are offered; the gate refuses what is not granted; no write tool exists at all
    expect(w.seen.reqs[0]!.tools.map((t) => t.name).sort()).toEqual(['answer_questions', 'gitea_commits', 'gitea_file', 'read_doc', 'search_knowledge']);
    expect(w.seen.denied).toEqual([{ tool: 'gitea_commits', reason: 'not granted to the chat agent' }, { tool: 'gitea_comment', reason: 'not offered' }]);
    expect(r.answers[0]).toMatchObject({ status: 'open' }); // G2 was never read
    expect(r.answers.slice(1).every((a) => a.status === 'open' && a.why === 'the model did not answer this one')).toBe(true);
  });

  it('search_knowledge finds more facts, and those may be cited', async () => {
    let extra = 0;
    const w = world((req) => {
      // a fact that came after the sources were gathered: only the search finds it
      extra = w.know.addFact({ node: 'service:build-pool', text: 'Logrotate on the build pool is a separate ticket, not part of disk cleanups.', status: 'confirmed', source: { kind: 'person', by: 'maria' } }).id;
      expect(req.prompt).not.toContain('Logrotate');
      return { calls: [{ tool: 'search_knowledge', input: { query: 'logrotate' } }], answers: (seen) => [{ question: 4, found: true, answer: 'Logrotate is a separate ticket.', confidence: 'high', sources: [/\[(F\d+)\]/.exec(seen.outputs[0]!)![1]!], why: '' }] };
    });
    const r = await w.sg.suggest('lee', 'PLAT-7');
    expect(r.answers[3]).toMatchObject({ status: 'proposed', confidence: 'high', sources: [{ ref: `F${extra}`, kind: 'fact' }] });
  });

  it('refuses: no model, the kill switch, the budget, a task that asks nothing, too many presses; a failed call is audited', async () => {
    const none = world(good, { model: undefined });
    expect(none.sg.state()).toMatchObject({ on: false, off: true, model: null });
    await expect(none.sg.suggest('lee', 'PLAT-7')).rejects.toMatchObject({ status: 409 });
    const budget = world(good, { blocked: () => 'the daily budget of $5 is spent' });
    expect(budget.sg.state()).toMatchObject({ on: false, off: false, why: 'the daily budget of $5 is spent' });
    await expect(budget.sg.suggest('lee', 'PLAT-7')).rejects.toMatchObject({ status: 409, message: 'the daily budget of $5 is spent' });
    expect(budget.seen.reqs).toEqual([]); // no model call at all
    const w = world(good);
    w.store.addDeny('workspace:acme', 'stop (anna)');
    await expect(w.sg.suggest('lee', 'PLAT-7')).rejects.toMatchObject({ status: 409, message: 'the kill switch is on' });
    w.store.removeDeny('workspace:acme');
    w.store.upsertTask({ key: 'PLAT-8', workspace: 'acme', title: 'x', state: 'Executing' });
    await expect(w.sg.suggest('lee', 'PLAT-8')).rejects.toMatchObject({ status: 409 });
    await expect(w.sg.suggest('lee', 'NOPE-1')).rejects.toMatchObject({ status: 404 });
    for (let i = 0; i < 10; i++) await w.sg.suggest('lee', 'PLAT-7');
    await expect(w.sg.suggest('lee', 'PLAT-7')).rejects.toMatchObject({ status: 429 });
    await w.sg.suggest('anna', 'PLAT-7'); // per person
    // the model stops at its cost limit before answering: a plain error, recorded
    const cap = world(() => ({ ok: false }));
    await expect(cap.sg.suggest('lee', 'PLAT-7')).rejects.toMatchObject({ status: 409, message: 'it reached its cost limit ($0.50) before answering' });
    expect(cap.store.auditOf(['ask.suggested'], { task: 'PLAT-7' }).at(-1)!.data).toMatchObject({ failed: 'it reached its cost limit ($0.50) before answering' });
    const err = world(() => ({ error: new Error('overloaded') }));
    await expect(err.sg.suggest('lee', 'PLAT-7')).rejects.toMatchObject({ status: 409, message: 'the model could not be asked: overloaded' });
  });

  it('by itself when the card shows: drafted once and cached; a press drafts again; the switch and the chat\'s model and cap', async () => {
    const w = world(good, { chatModel: () => 'claude-sonnet-5-5', usdPerReply: () => 0.1 });
    const a = await w.sg.suggest('lee', 'PLAT-7', { auto: true });
    expect(a).toMatchObject({ auto: true, cached: false, model: 'claude-sonnet-5-5' });
    expect(w.seen.reqs[0]!.maxBudgetUsd).toBe(0.1); // the chat's cap per reply, lower than askUsd
    const b = await w.sg.suggest('anna', 'PLAT-7', { auto: true });
    expect(b).toMatchObject({ id: a.id, cached: true });
    expect(w.sg.cachedClarify('PLAT-7')).toMatchObject({ id: a.id, cached: true });
    expect(w.seen.reqs).toHaveLength(1);
    const c = await w.sg.suggest('lee', 'PLAT-7');
    expect(c.id).not.toBe(a.id);
    expect(w.seen.reqs).toHaveLength(2);
    expect(w.store.auditOf(['ask.suggested'], { task: 'PLAT-7' }).map((x) => (x.data as { auto: boolean }).auto)).toEqual([true, false]);
    // nothing was sent
    expect(w.store.auditOf(['ticket.comment'], { task: 'PLAT-7' })).toEqual([]);
    // the person's switch off: no auto draft (the button still drafts)
    const fresh = world(good);
    fresh.sg.set('maria', false);
    await expect(fresh.sg.suggest('maria', 'PLAT-7', { auto: true })).rejects.toMatchObject({ status: 409 });
    expect(fresh.seen.reqs).toHaveLength(0);
    await fresh.sg.suggest('maria', 'PLAT-7');
    expect(fresh.seen.reqs).toHaveLength(1);
    // a new round of questions: the old draft is not shown
    w.store.audit({ task: 'PLAT-7', actor: 'core', kind: 'question', data: { questions: ['Which host?'] } });
    expect(w.sg.cachedClarify('PLAT-7')).toBeNull();
  });

  it('records whether the answer sent was the draft, unchanged or edited (never the text)', async () => {
    const w = world(good);
    const a = await w.sg.suggest('lee', 'PLAT-7');
    w.sg.used('lee', 'PLAT-7', a.id, a.draft);
    const b = await w.sg.suggest('lee', 'PLAT-7');
    w.sg.used('lee', 'PLAT-7', b.id, b.draft.replace(OPEN_MARK, 'No: a separate ticket.'));
    w.sg.used('lee', 'PLAT-7', 'not-a-suggestion', 'x');
    w.sg.used('lee', 'PLAT-7', a.id, a.draft); // once only
    const rows = w.store.auditOf(['ask.suggestion.used'], { task: 'PLAT-7' }).map((x) => x.data);
    expect(rows).toEqual([
      { workspace: 'acme', suggestion: a.id, as: 'unchanged', kept: 1 },
      { workspace: 'acme', suggestion: b.id, as: 'edited', kept: 0.75 },
    ]);
  });
});

describe('the API', () => {
  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });
  it('POST /api/tasks/<key>/answer/suggest: a person signed in; an API token may not; the answer records its use', async () => {
    const w = world(good);
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const lee = tokens.add('lee', ['platform-lead']);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.port, workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, askSuggester: w.sg } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: lee }) })).headers.get('set-cookie')!.split(';')[0]!;
    const call = async (method: string, path: string, o: { body?: unknown; cookie?: string; token?: string }) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'X-DOP': '1', 'Content-Type': 'application/json', ...(o.cookie ? { Cookie: o.cookie } : {}), ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}) }, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    // the task view says whether the button shows: for a person yes, for a token no
    expect((await call('GET', '/api/tasks/PLAT-7', { cookie })).body.asked.suggest).toEqual({ show: true, on: true, auto: true, why: null, autoWhy: null, model: 'claude-opus-5-6', usd: 0.5 });
    expect((await call('GET', '/api/tasks/PLAT-7', { token: lee })).body.asked.suggest).toMatchObject({ show: false, on: false });
    const t = await call('POST', '/api/tasks/PLAT-7/answer/suggest', { token: lee, body: {} });
    expect(t.status).toBe(403);
    expect(w.seen.reqs).toEqual([]);
    const r = await call('POST', '/api/tasks/PLAT-7/answer/suggest', { cookie, body: {} });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ task: 'PLAT-7', model: 'claude-opus-5-6', costUsd: 0.012 });
    expect(r.body.answers).toHaveLength(4);
    expect((await call('POST', '/api/tasks/NOPE-1/answer/suggest', { cookie, body: {} })).status).toBe(404);
    // the next view of the task has the draft on the card: a redraw makes no request and no model call
    expect((await call('GET', '/api/tasks/PLAT-7', { cookie })).body.asked.suggestion).toMatchObject({ id: r.body.id, cached: true });
    expect((await call('GET', '/api/tasks/PLAT-7', { token: lee })).body.asked.suggestion).toBeUndefined();
    const again = await call('POST', '/api/tasks/PLAT-7/answer/suggest', { cookie, body: { auto: true } });
    expect(again.body).toMatchObject({ id: r.body.id, cached: true });
    expect(w.seen.reqs).toHaveLength(1);
    // nothing was sent: the person sends the edited draft, and its use is recorded
    expect(w.store.auditOf(['ticket.comment'], { task: 'PLAT-7' })).toEqual([]);
    const sent = await call('POST', '/api/tasks/PLAT-7/answer', { cookie, body: { text: r.body.draft.replace(OPEN_MARK, 'Only decide it.'), suggestion: r.body.id } });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(w.store.auditOf(['ask.suggestion.used'], { task: 'PLAT-7' }).map((x) => x.data)).toEqual([{ workspace: 'acme', suggestion: r.body.id, as: 'edited', kept: 0.75 }]);
    // answered: the task asks nothing now
    expect((await call('POST', '/api/tasks/PLAT-7/answer/suggest', { cookie, body: {} })).status).toBe(409);
  });
});
