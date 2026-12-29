import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { A2aClient, Operator, ScriptedModel, type A2aFetch } from '../src/index.js';

const CARD = 'http://kagent-controller.kagent:8083/api/a2a/kagent/cluster-reader/.well-known/agent-card.json';
const URL_ = 'http://kagent-controller.kagent:8083/api/a2a/kagent/cluster-reader/';

/** As kagent 0.10.7 answers: the card names the .svc host, a run is a task with a status. */
function kagent(answers: object[], card: object = { name: 'cluster_reader', description: 'reads', url: 'http://kagent-controller.kagent.svc:8083/elsewhere/' }) {
  const calls: { method: string; url: string; auth?: string; body?: any }[] = [];
  const f: A2aFetch = async (url, init) => {
    calls.push({ method: init.method, url, ...(init.headers.Authorization ? { auth: init.headers.Authorization } : {}), ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    const j = init.method === 'GET' ? card : { jsonrpc: '2.0', id: 'x', ...answers.shift() };
    return { status: 200, text: async () => JSON.stringify(j) };
  };
  return { f, calls };
}
const said = (text: string) => ({ kind: 'message', role: 'agent', parts: [{ kind: 'text', text }] });

describe('A2A client', () => {
  it('asks at the configured address, waits for a running task and returns its artifacts', async () => {
    const k = kagent([{ result: { kind: 'task', id: 't1', status: { state: 'working' } } }, { result: { kind: 'task', id: 't1', status: { state: 'completed' }, artifacts: [{ parts: [{ kind: 'text', text: '12 pods, 1 failing' }] }] } }]);
    expect(await new A2aClient(CARD, { fetch: k.f, sleep: async () => {} }).ask('how many pods?')).toEqual({ ok: true, state: 'completed', text: '12 pods, 1 failing' });
    expect(k.calls.map((c) => c.url)).toEqual([CARD, URL_, URL_]); // not the host the card names
    expect(k.calls[1]!.body).toMatchObject({ method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'how many pods?' }] } } });
    expect(k.calls[2]!.body).toMatchObject({ method: 'tasks/get', params: { id: 't1' } });
  });
  it('sends the model key with the question only, never with the card request, and adds up the tokens of each model call once', async () => {
    const step = (id: string, m: object) => ({ ...said('x'), messageId: id, metadata: { adk_usage_metadata: m } });
    const a = step('m1', { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10 });
    const k = kagent([{ result: { kind: 'task', id: 't', status: { state: 'completed' }, history: [{ ...a, role: 'user' }, a, a, step('m2', { promptTokenCount: 120, candidatesTokenCount: 5 })], artifacts: [{ parts: [{ kind: 'text', text: 'ok' }] }] } }]);
    const r = await new A2aClient(CARD, { fetch: k.f, bearer: 'sk-ant-api03-x' }).ask('?');
    expect(r.usage).toEqual({ inputTokens: 180, cacheReadTokens: 40, outputTokens: 15 });
    expect(k.calls.map((c) => c.auth)).toEqual([undefined, 'Bearer sk-ant-api03-x']);
  });
  it('a failed run, an RPC error, a redirect and a page that is no card are errors, not answers', async () => {
    const failed = kagent([{ result: { kind: 'task', id: 't', status: { state: 'failed', message: said('401 Unauthorized') } } }]);
    expect(await new A2aClient(CARD, { fetch: failed.f }).ask('x')).toEqual({ ok: false, state: 'failed', text: '401 Unauthorized' });
    await expect(new A2aClient(CARD, { fetch: kagent([{ error: { message: 'invalid request' } }]).f }).ask('x')).rejects.toThrow('invalid request');
    await expect(new A2aClient(CARD, { fetch: async () => ({ status: 302, text: async () => '' }) }).ask('x')).rejects.toThrow('answered 302');
    await expect(new A2aClient(CARD, { fetch: kagent([], { error: 'x' }).f }).describe()).rejects.toThrow('not an agent card');
  });
});

describe('an agent asks kagent', () => {
  it('through the policy gate, also in dry-run; without the grant there is no tool; what was asked is in the audit', async () => {
    const run = async (grant: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), 'dop-a2a-'));
      cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
      // the examples carry no A2A tool server any more: the test brings its own
      writeFileSync(join(dir, 'tools/kagent-prod-k8s.yaml'), [
        'apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: ToolServer', 'metadata: { name: kagent-prod-k8s }', 'spec:', '  type: a2a',
        '  agentCard: https://kagent.prod.example.internal/api/a2a/kagent/k8s-agent/.well-known/agent-card.json', '  tools:', '    - { name: ask, tier: R }', ''].join('\n'));
      const p = join(dir, 'agents/terraform-specialist.yaml');
      if (grant) writeFileSync(p, readFileSync(p, 'utf8').replace('  tools:\n', '  tools:\n    - server: kagent-prod-k8s\n      allow: [ask]\n'));
      const cat = loadCatalogue(dir);
      expect(cat.invalid).toEqual([]);
      const k = kagent(Array.from({ length: 9 }, () => ({ result: said('all pods run') })));
      const store = new SqliteStateStore(':memory:');
      const names: string[][] = [];
      const model = new ScriptedModel({
        structured: {
          triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'dev', inputs: [{ name: 'repo', value: 'a/b' }, { name: 'environment', value: 'dev' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
          plan: (r: any) => ({ steps: r.schema.properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: '' }),
          report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
        },
        agent: (r) => { names.push(r.tools.map((t) => t.name)); return { calls: [{ tool: 'ask_kagent_prod_k8s', input: { question: 'are all pods healthy?' } }], text: 'ok' }; },
      });
      const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', a2aFetch: k.f, runner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
      op.intake({ key: 'PLAT-1', title: 't' });
      await op.run('PLAT-1');
      return { names, k, asked: store.auditOf(['a2a.asked']).map((r) => r.data as Record<string, unknown>) };
    };
    const yes = await run(true);
    expect(yes.names[0]).toContain('ask_kagent_prod_k8s');
    expect(yes.asked[0]).toMatchObject({ server: 'kagent-prod-k8s', question: 'are all pods healthy?', ok: true, answer: 'all pods run' });
    const no = await run(false);
    expect(no.names[0]).not.toContain('ask_kagent_prod_k8s');
    expect(no.k.calls).toEqual([]);
  });
});
