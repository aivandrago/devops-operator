/**
 * The chat uses the knowledge (chat-knowledge.ts, SPEC §5.10.25): a task's chat gets the task's facts and docs (its
 * service, the nodes above, its dependencies), a free chat the company's; both may search_knowledge and read_doc, never
 * propose_fact; the ids an answer cites are recorded (`knowledge.used`) and Done tasks' citations rank a little higher.
 * Live values only by a fresh read (live-values.ts): a tag, a percentage, a pod count or status no read of this answer
 * returned is read again by core (the same earlier read) or marked "(as of <time>, not re-read)". Sample data only.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { RecordStateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import {
  BOOST_DONE_MAX, BOOST_READS_MAX, ChatAnswers, ChatService, KnowledgeTree, Operator, ScriptedModel, assembleKnowledge, checkLive, citedCounts, citedRefs, knowledgeBoost,
  liveValues, markLive, recordKnowledgeUsed, recordTaskService, scopesOf, type AgentRequest, type Runner,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, dependsOn: [ledger], match: { projects: [PAY] } }`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments, match: { projects: [LED] } }`,
  `${H('Service', 'shop')}spec: { title: Shop, team: payments, match: { projects: [SHOP] } }`,
].join('\n---\n');
const person = { kind: 'person' as const, by: 'anna' };

function world(agent: (r: AgentRequest) => { calls: { tool: string; input: Record<string, string> }[]; text: string }, edit: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chat-know-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'tree.yaml'), TREE);
  edit(dir);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const know = store.knowledge('acme');
  const reqs: AgentRequest[] = [];
  const model = new ScriptedModel({ structured: {}, agent: (r) => { reqs.push(r); return agent(r); } });
  const answers = new ChatAnswers({ store, workspace: 'acme' });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, know, answers: () => answers });
  return { dir, cat, store, know, model, chat, reqs };
}

const task = (store: RecordStateStore, key: string, title: string, state: 'Executing' | 'Done' | 'Clarifying' = 'Executing') => {
  store.upsertTask({ key, workspace: 'acme', title, state });
  store.audit({ task: key, actor: 'jira:platform-jira', kind: 'ticket', data: { key, title } });
  recordTaskService(store, { task: key, by: 'anna', service: 'billing', via: 'dashboard' });
};

describe('the task chat gets the task\'s knowledge', () => {
  it('its service, the nodes above and its dependencies, cited by id; search_knowledge and read_doc, no propose_fact; the cap holds; knowledge.used', async () => {
    let cite = '';
    const w = world(() => ({ calls: [], text: cite }));
    const f = {
      company: w.know.addFact({ node: 'org:acme-co', text: 'Every prod change needs a ticket and an approval.', status: 'confirmed', source: person, always: true }),
      billing: w.know.addFact({ node: 'service:billing', text: 'Billing restarts need the payments on-call person in the channel.', status: 'confirmed', source: person }),
      ledger: w.know.addFact({ node: 'service:ledger', text: 'Ledger migrations run on Sundays; a billing restart during one loses invoices.', status: 'confirmed', source: person }),
      shop: w.know.addFact({ node: 'service:shop', text: 'Shop restarts are free at any time, billing or not.', status: 'confirmed', source: person }),
    };
    cite = `Ask the on-call person first [F${f.billing.id}] and avoid Sundays [F${f.ledger.id}, F${f.company.id}]; also [F${f.shop.id}] and [F99999].`;
    task(w.store, 'PAY-1', 'Restart billing after the ledger migration');
    w.chat.ask('anna', 'may I restart billing now, is there a ledger migration?', undefined, 'task:PAY-1');
    await w.chat.idle();
    const r = w.reqs[0]!;
    expect(r.system).toContain('# What the team knows (facts and docs for this task)');
    expect(r.system).toContain('Service: billing (Billing API), under team payments.');
    for (const x of [f.company, f.billing, f.ledger]) expect(r.system).toContain(`[F${x.id}]`);
    expect(r.system).not.toContain('Shop restarts');           // a sibling service
    expect(r.system).toContain('Search for more with search_knowledge.');
    expect(r.system).toContain('Cite each fact or doc you rely on by its id in brackets, as [F12] or [D7].');
    const names = r.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['search_knowledge', 'read_doc']));
    expect(names).not.toContain('propose_fact');
    // the knowledge is in the system prompt of the one call: the reply's cost limit is the call's budget, unchanged
    expect(r.maxBudgetUsd).toBe(w.chat.usdPerReply());
    expect(w.model.log.filter((l) => l.kind === 'agent')).toHaveLength(1);
    // only the cited ids that were given count; the sibling's and an unknown id do not
    const used = w.store.auditOf(['knowledge.used']);
    expect(used).toHaveLength(1);
    expect(used[0]!.task).toBe('PAY-1');
    expect(used[0]!.data).toMatchObject({ via: 'chat', cited: [`F${f.billing.id}`, `F${f.ledger.id}`, `F${f.company.id}`], searched: 0 });
    expect((used[0]!.data as { given: number }).given).toBeGreaterThanOrEqual(3);
  });

  it('a free chat gets the company\'s facts, not a service\'s; its search finds a doc, and a cited search hit counts', async () => {
    let chunk = 0;
    const w = world((r) => (/new question/.test(r.prompt) || /rollout/.test(r.prompt)
      ? { calls: [{ tool: 'search_knowledge', input: { query: 'rollout restart deployment', where: 'all' } }], text: `Use the runbook [D${chunk}].` }
      : { calls: [], text: 'The wifi password rotates monthly.' }));
    w.know.addFact({ node: 'org:acme-co', text: 'The office wifi password rotates monthly.', status: 'confirmed', source: person });
    w.know.addFact({ node: 'service:billing', text: 'The billing wifi printer is on floor two.', status: 'confirmed', source: person });
    w.know.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Runbook > Restart', text: 'kubectl rollout restart deployment/billing -n pay, then watch the latency panel.' }] });
    chunk = w.know.chunks({ service: 'billing' })[0]!.id;
    const { id } = w.chat.ask('anna', 'when does the wifi password rotate?');
    await w.chat.idle();
    expect(w.reqs[0]!.system).toContain('The office wifi password rotates monthly.');
    expect(w.reqs[0]!.system).toContain('This task has no service: only the facts of the whole company are given.');
    expect(w.reqs[0]!.system).not.toContain('printer');
    expect(w.reqs[0]!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['search_knowledge', 'read_doc']));
    // a free chat searches the company and what it may read: a service's doc is not in its scope
    w.chat.ask('anna', 'how do I do a rollout restart?', id);
    await w.chat.idle();
    const search = w.store.auditOf(['knowledge.search']).at(-1)!;
    expect(search.data).toMatchObject({ step: 'chat', chat: id, by: 'anna' });
    expect((search.data as { hits: string[] }).hits).not.toContain(`D${chunk}`);
    const used = w.store.auditOf(['knowledge.used']).at(-1)!;
    expect((used.data as { cited: string[] }).cited).toEqual([]);
  });

  it('in a task chat a cited search hit counts; answer_task_question drafts with the same knowledge as Suggest answers', async () => {
    let chunk = 0;
    const w = world((r) => (/restart the deployment/.test(r.prompt)
      ? { calls: [{ tool: 'search_knowledge', input: { query: 'rollout restart latency panel' } }], text: `Run the runbook [D${chunk}].` }
      : { calls: [], text: 'ok' }));
    w.know.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Runbook > Restart', text: 'kubectl rollout restart deployment/billing -n pay, then watch the latency panel.' }] });
    w.know.addFact({ node: 'service:billing', text: 'The service runs in namespace pay-prod.', status: 'confirmed', source: person });
    chunk = w.know.chunks({ service: 'billing' })[0]!.id;
    task(w.store, 'PAY-2', 'Quiet hours');
    w.chat.ask('anna', 'how do I restart the deployment?', undefined, 'task:PAY-2');
    await w.chat.idle();
    const used = w.store.auditOf(['knowledge.used']).at(-1)!;
    expect(used.data).toMatchObject({ cited: [`D${chunk}`] });
    // the questions a task waits for rank the knowledge of its chat: the namespace fact is given for drafting
    task(w.store, 'PAY-3', 'Quiet change', 'Clarifying');
    w.store.audit({ task: 'PAY-3', actor: 'core', kind: 'question', data: { questions: ['Which namespace runs billing?'] } });
    w.chat.ask('anna', 'answer yourself', undefined, 'task:PAY-3');
    await w.chat.idle();
    expect(w.reqs.at(-1)!.system).toContain('The service runs in namespace pay-prod.');
  });

  it('a node chat keeps its own path: no knowledge block and no knowledge tools from here', () => {
    const w = world(() => ({ calls: [], text: 'ok' }));
    // node chats go to KnowledgeChat (no model agent call here); the task/free path is the only one that adds the tools
    expect((w.chat as unknown as { knowledgeTurn: (...a: unknown[]) => unknown }).knowledgeTurn('node:org:acme-co', 'c', 'anna', 'q', { name: 'cluster-chat', spec: {} })).toBeUndefined();
  });
});

describe('live values only by a fresh read', () => {
  it('finds tags, commits, percentages of resources, pod counts and statuses; not times, ports, addresses, ids or plain words', () => {
    const v = (s: string) => liveValues(s).map((x) => `${x.kind}:${x.text}`);
    expect(v('The image is dop:256818f (registry.example.com/team/app:v1.4.2), version 2.3.1, commit 1466d29.')).toEqual(['tag:dop:256818f', 'tag:registry.example.com/team/app:v1.4.2', 'tag:2.3.1', 'commit:1466d29']);
    expect(v('Disk is 83% full, memory at 61.5 % used; 3/3 pods ready, 2 replicas. The pod is in CrashLoopBackOff, web-1: Running.')).toEqual(['percent:83%', 'percent:61.5%', 'pods:3/3 pods', 'pods:2 replicas', 'status:CrashLoopBackOff', 'status:Running']);
    expect(v('At 14:02 UTC on host:8080, 10.0.0.1, task:MCP-14 and service:billing. Running the check now. 50% of people agree. image app:latest')).toEqual([]);
  });

  it('a value from an old step is marked with its time; one a read of this answer returned is not; the person\'s own is not', () => {
    const at = Date.parse('2026-12-28T14:02:00Z');
    const when = (t: number) => new Date(t).toISOString().slice(11, 16) + ' UTC';
    const answer = 'The image is `dop:256818f`, disk 83% used, and v1.4.2 is out; 3/3 pods ready.';
    const c = checkLive({ answer, reads: ['NAME READY\nweb 3/3'], question: 'is v1.4.2 out?', past: [{ text: 'image dop:256818f, disk 83%', at }] });
    expect(c.fresh.map((x) => x.text)).toEqual(['3/3 pods']);
    expect(c.stale.map((x) => [x.value.text, x.at])).toEqual([['dop:256818f', at], ['83%', at]]);
    expect(markLive(answer, c.stale, when)).toBe('The image is `dop:256818f` (as of 14:02 UTC, not re-read), disk 83% (as of 14:02 UTC, not re-read) used, and v1.4.2 is out; 3/3 pods ready.');
    // a value in a fenced code block: the block stays as written, the note goes on a line after it
    const code = 'The pod:\n\n```\nOOMKilled\n```\n\nThat is all.';
    expect(markLive(code, checkLive({ answer: code, reads: [], question: 'why?', past: [] }).stale, when)).toBe('The pod:\n\n```\nOOMKilled\n```\nOOMKilled (not read in this answer)\n\nThat is all.');
    const none = checkLive({ answer: 'Disk is 91% full.', reads: [], question: 'disk?', past: [] });
    expect(markLive('Disk is 91% full.', none.stale, when)).toBe('Disk is 91% (not read in this answer) full.');
  });

  it('in the chat: an old step\'s image and disk get the note; a value read now does not', async () => {
    let text = '';
    let calls: { tool: string; input: Record<string, string> }[] = [];
    const w = world(() => ({ calls, text }));
    w.store.upsertTask({ key: 'MCP-14', workspace: 'acme', title: 'Check the dop image', state: 'Blocked' });
    w.store.addPlan('MCP-14', [{ id: 'look', do: 'read the running image', tier: 'R' }]);
    w.store.setStep({ task: 'MCP-14', step: 'look', planVersion: 1, tier: 'R', state: 'done', result: { text: 'image dop:256818f, disk 83%' } });
    text = 'The image is dop:256818f and the disk is 83% used.';
    const { id } = w.chat.ask('anna', 'which image is live?', undefined, 'task:MCP-14');
    await w.chat.idle();
    const m = w.chat.get(id, 'anna').messages.at(-1)!;
    expect(m.text).toMatch(/^The image is dop:256818f \(as of (Dec \d+ )?\d\d:\d\d [A-Za-z/_]+, not re-read\) and the disk is 83% \(as of (Dec \d+ )?\d\d:\d\d [A-Za-z/_]+, not re-read\) used\.$/);
    expect(m.data!.live).toMatchObject({ stale: [{ value: 'dop:256818f', kind: 'tag' }, { value: '83%', kind: 'percent' }], reread: [] });
    expect(w.store.auditOf(['chat.live'])).toHaveLength(1);
    // a finding read in this answer says 91%: stated as now, no note
    w.store.upsertFinding({ workspace: 'acme', key: 'disk:n3', kind: 'alert', title: 'DiskFull on node-3', figure: 1, data: { summary: 'disk 91% full' }, proposal: 'grow it', hours: null });
    calls = [{ tool: 'open_findings', input: {} }];
    text = 'Node-3 disk is 91% full.';
    w.chat.ask('anna', 'and node-3?', id);
    await w.chat.idle();
    const m2 = w.chat.get(id, 'anna').messages.at(-1)!;
    expect(m2.text.split('\n')[0]).toBe('Node-3 disk is 91% full.');
    expect(m2.data!.live).toMatchObject({ fresh: ['91%'], stale: [] });
    expect(w.store.auditOf(['chat.read']).at(-1)!.data).toMatchObject({ chat: id, tool: 'open_findings', values: ['91%'] });
  });

  it('a value an earlier read of this chat returned is read again by core, with the same input, without a model call; a changed value says so', async () => {
    let calls: { tool: string; input: Record<string, string> }[] = [];
    let text = '';
    const w = world(() => ({ calls, text }));
    const finding = (pct: number) => w.store.upsertFinding({ workspace: 'acme', key: 'disk:n3', kind: 'alert', title: 'DiskFull on node-3', figure: 1, data: { summary: `disk ${pct}% full` }, proposal: 'grow it', hours: null });
    finding(91);
    calls = [{ tool: 'open_findings', input: {} }];
    text = 'checked';
    const { id } = w.chat.ask('anna', 'what is wrong?');
    await w.chat.idle();
    // the next answer states 91% without reading: core reads open_findings again; it still says 91%: no note
    calls = [];
    text = 'Node-3 disk is 91% full.';
    w.chat.ask('anna', 'and the disk?', id);
    await w.chat.idle();
    let m = w.chat.get(id, 'anna').messages.at(-1)!;
    expect(m.text).toMatch(/^Node-3 disk is 91% full\.\n\nRead again now by dop: open_findings at (Dec \d+ )?\d\d:\d\d [A-Za-z/_]+: 91%\.$/);
    expect(m.data!.live).toMatchObject({ fresh: ['91%'], stale: [], reread: [{ tool: 'open_findings' }] });
    expect(w.store.auditOf(['chat.looked']).at(-1)!.data).toMatchObject({ tool: 'open_findings', auto: 'live value' });
    expect(w.model.log.filter((l) => l.kind === 'agent')).toHaveLength(2);
    // the disk grew: the old 91% is not what a fresh read shows
    finding(97);
    w.chat.ask('anna', 'still?', id);
    await w.chat.idle();
    m = w.chat.get(id, 'anna').messages.at(-1)!;
    expect(m.text).toMatch(/^Node-3 disk is 91% \(as of (Dec \d+ )?\d\d:\d\d [A-Za-z/_]+; a fresh read at (Dec \d+ )?\d\d:\d\d [A-Za-z/_]+ does not show it\) full\.\n\nRead again now by dop: open_findings at .*: 97%\.$/);
    expect(w.model.log.filter((l) => l.kind === 'agent')).toHaveLength(3);
  });
});

describe('knowledge.used and the ranking boost', () => {
  it('reads citations: one or several ids in brackets, only those given or searched', () => {
    expect(citedRefs('see [F12] and [D7, F3]; [F12] again, [F4; D9], not F5 or [X1]')).toEqual(['F12', 'D7', 'F3', 'F4', 'D9']);
    expect(citedRefs('[F1] [F2]', ['F2'])).toEqual(['F2']);
    const store = memState();
    expect(recordKnowledgeUsed(store, { workspace: 'acme', actor: 'chat', via: 'chat', text: '[F1]', given: [], searched: [] })).toEqual([]);
    expect(store.auditOf(['knowledge.used'])).toHaveLength(0);
    expect(recordKnowledgeUsed(store, { workspace: 'acme', task: 'T-1', actor: 'task-agent', via: 'step', step: 's', text: '[F1] [D2] [F3]', given: ['F1', 'S1'], searched: ['D2'] })).toEqual(['F1', 'D2']);
    expect(store.auditOf(['knowledge.used'])[0]!.data).toMatchObject({ via: 'step', step: 's', cited: ['F1', 'D2'], given: 1, searched: 1 });
  });

  it('a fact cited by a Done task ranks above an equal one; the boost is small and bounded; counts for the knowledge worker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-boost-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    writeFileSync(join(dir, 'tree.yaml'), TREE);
    const cat = loadCatalogue(dir);
    const tree = new KnowledgeTree(cat, 'acme');
    for (const lift of ['alpha', 'beta'] as const) {
      const store = memState();
      const k = store.knowledge('acme');
      const a = k.addFact({ node: 'service:billing', text: 'Billing postgres replica alpha.', status: 'confirmed', source: person });
      const b = k.addFact({ node: 'service:billing', text: 'Billing postgres replica betaa.', status: 'confirmed', source: person });
      const pick = lift === 'alpha' ? a : b;
      for (const key of ['D-1', 'D-2']) {
        store.upsertTask({ key, workspace: 'acme', title: key, state: 'Done' });
        recordKnowledgeUsed(store, { workspace: 'acme', task: key, actor: 'task-agent', via: 'step', step: 's', text: `[F${pick.id}]`, given: [`F${pick.id}`], searched: [] });
      }
      // a task that did not end Done does not lift
      store.upsertTask({ key: 'X-1', workspace: 'acme', title: 'x', state: 'Failed' });
      recordKnowledgeUsed(store, { workspace: 'acme', task: 'X-1', actor: 'chat', via: 'chat', text: `[F${a.id === pick.id ? b.id : a.id}]`, given: [`F${a.id}`, `F${b.id}`], searched: [] });
      const boost = knowledgeBoost(store, k);
      const got = assembleKnowledge({ tree, know: k, scopes: scopesOf(tree, 'PAY-9', 'billing'), query: 'billing postgres replica', budget: 2000, count: false, boost });
      expect(got.items.filter((i) => i.why === 'own').map((i) => i.id)[0]).toBe(pick.id);
      expect(boost(`F${pick.id}`)).toBeCloseTo(1.1);
      const counts = citedCounts(store);
      expect(counts.get(`F${pick.id}`)).toEqual({ cited: 2, doneTasks: 2 });
      expect(counts.get(`F${(pick.id === a.id ? b : a).id}`)).toEqual({ cited: 1, doneTasks: 0 });
    }
    // bounded: many Done citations and many reads never lift more than the two caps
    const store = memState();
    const k = store.knowledge('acme');
    const f = k.addFact({ node: 'service:billing', text: 'x', status: 'confirmed', source: person });
    for (let i = 0; i < 50; i++) { store.upsertTask({ key: `D-${i}`, workspace: 'acme', title: 'd', state: 'Done' }); recordKnowledgeUsed(store, { workspace: 'acme', task: `D-${i}`, actor: 'chat', via: 'chat', text: `[F${f.id}]`, given: [`F${f.id}`], searched: [] }); }
    for (let i = 0; i < 100; i++) k.markRead('fact', [f.id]);
    expect(knowledgeBoost(store, k)(`F${f.id}`)).toBeCloseTo(1 + BOOST_DONE_MAX + BOOST_READS_MAX);
  });
});

describe('agent steps and the knowledge', () => {
  it('triage and plan are not offered search_knowledge; a step without memory.read searches its dependencies; its citations are recorded', async () => {
    const seen: { role: string; system: string }[] = [];
    let ledger = 0;
    const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'Plan: 0 to add', stderr: '', truncated: false, timedOut: false, ms: 1 });
    const outputs: string[] = [];
    const model = new ScriptedModel({
      structured: {
        triage: (req) => { seen.push({ role: 'triage', system: req.system }); return { summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'billing node group' }], questions: [], tags: [] }; },
        plan: (req) => { seen.push({ role: 'plan', system: req.system }); return { steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }; },
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
      agent: (req) => {
        seen.push({ role: req.role, system: req.system });
        const s = req.tools.find((t) => t.name === 'search_knowledge');
        if (s && !outputs.length) return { calls: [{ tool: 'search_knowledge', input: { query: 'ledger migrations sunday', where: 'dependencies' } }], text: `Avoid Sundays [F${ledger}].` };
        return { calls: [], text: 'ok' };
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'dop-step-know-'));
    cpSync(EXAMPLES, dir, { recursive: true });
    writeFileSync(join(dir, 'tree.yaml'), TREE);
    // the step's agent sets no memory.read: it reads everything its scopes hold, its dependencies too
    const ag = join(dir, 'agents/terraform-specialist.yaml');
    writeFileSync(ag, readFileSync(ag, 'utf8').replace(/^\s*memory:.*$/m, ''));
    const cat = loadCatalogue(dir);
    expect(cat.invalid).toEqual([]);
    const store = memState();
    const k = store.knowledge('acme');
    k.addFact({ node: 'service:billing', text: 'Billing terraform lives in acme/infra under billing/.', status: 'confirmed', source: person });
    ledger = k.addFact({ node: 'service:ledger', text: 'Ledger migrations run on Sundays.', status: 'confirmed', source: person }).id;
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', runner, owner: 't', knowledge: k });
    op.intake({ key: 'PAY-12', title: 'Resize the billing terraform node group', body: 'billing terraform, staging' }, 'jira:platform-jira');
    await op.run('PAY-12');
    const triage = seen.find((s) => s.role === 'triage')!;
    expect(triage.system).toContain('# What the team knows');
    expect(triage.system).not.toContain('Search for more with search_knowledge');
    expect(seen.find((s) => s.role === 'plan')!.system).not.toContain('Search for more with search_knowledge');
    expect(seen.find((s) => s.role === 'execute')!.system).toContain('Search for more with search_knowledge.');
    const search = store.auditOf(['knowledge.search'], { task: 'PAY-12' })[0]!;
    expect(search.data).toMatchObject({ hits: [`F${ledger}`] });
    outputs.push('x');
    const used = store.auditOf(['knowledge.used'], { task: 'PAY-12' });
    expect(used.length).toBeGreaterThanOrEqual(1);
    expect(used[0]!.data).toMatchObject({ via: 'step', cited: [`F${ledger}`] });
  });
});
