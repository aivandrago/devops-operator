/**
 * Own models (SPEC §5.1.1): the OpenAI-compatible and Ollama adapters, the router (routes, fallback, tool capability,
 * local only), egress under local only, config tiers and Spend.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  EgressProxy, LocalOnlyError, ModelUnavailableError, OwnModel, QuotaError, RoutedModel, configTier, extractJson, fitText, modelApiHost, modelsInForce,
  recordUsage, routeKeys, schemaProblems, taskEgress, usageView,
  type AgentRequest, type AgentTool, type ModelPort, type OwnModelSpec, type StructuredRequest,
} from '../src/index.js';

const H = (kind: string, name: string, ws?: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}${ws ? `, workspace: ${ws}` : ''} }\n`;
function catalogue(o: { ws?: string; policy?: string; extra?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-own-'));
  writeFileSync(join(dir, 'all.yaml'), [
    `${H('Workspace', 'w1')}spec:\n  title: W1\n  keychainPrefix: devops-operator/w1/\n  policy: p1\n  model: m-claude\n  egress: ["api.openai.com", "github.com", "*.amazonaws.com", "*.openai.com"]\n${o.ws ?? ''}`,
    `${H('Policy', 'p1', 'w1')}spec:\n  environments: { sandbox: { W0: auto, W1: approve } }\n${o.policy ?? ''}`,
    `${H('ModelConfig', 'm-claude', 'w1')}spec: { model: claude-sonnet-5-5, route: subscription }`,
    `${H('ModelConfig', 'm-small', 'w1')}spec: { model: local/small, fallback: [claude-haiku-5-5] }`,
    `${H('ModelProvider', 'local', 'w1')}spec:\n  type: openai\n  url: http://vllm:8000/v1\n  models: [{ name: small }, { name: big, tools: true, contextTokens: 32768 }]`,
    `${H('ModelProvider', 'ext', 'w1')}spec:\n  type: openai\n  url: https://gw.example.com/v1\n  location: external\n  credential: gw-key\n  models: [{ name: gpt, tools: true, usdPerMInput: 1, usdPerMOutput: 2 }]`,
    `${H('Credential', 'gw-key', 'w1')}spec: { type: model-api }`,
    `${H('ToolServer', 'web', 'w1')}spec:\n  type: cli\n  egress: ["api.openai.com", "github.com", "*.openai.com"]\n  tools: [{ name: curl, match: "curl *", tier: R }]`,
    o.extra ?? '',
  ].filter(Boolean).join('\n---\n'));
  const cat = loadCatalogue(dir);
  return cat;
}

type Body = Record<string, unknown>;
/** A fake model server: records each request body and answers with the next scripted reply. */
function server(replies: ((b: Body, url: string) => { status?: number; body: unknown } | Error)[]) {
  const calls: { url: string; body: Body; headers: Record<string, string> }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) as Body : {};
    calls.push({ url, body, headers: (init.headers ?? {}) as Record<string, string> });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!(body, url);
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
  };
  return { calls, fetch };
}
const oa = (content: string, o: { calls?: { name: string; args: unknown }[]; in?: number; out?: number } = {}) => ({
  body: { choices: [{ message: { content, ...(o.calls ? { tool_calls: o.calls.map((c, i) => ({ id: `c${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}) } }], usage: { prompt_tokens: o.in ?? 100, completion_tokens: o.out ?? 20 } },
});
const spec = (o: Partial<OwnModelSpec> = {}): OwnModelSpec => ({ provider: 'local', type: 'openai', url: 'http://vllm:8000/v1', local: true, model: 'small', tools: false, contextTokens: 8192, usdPerMInput: 0, usdPerMOutput: 0, gpuUsdPerHour: 0, timeoutMs: 5000, ...o });
const SCHEMA = { type: 'object', properties: { facts: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 } }, required: ['text', 'confidence'], additionalProperties: false } } }, required: ['facts'], additionalProperties: false };
const sreq = (o: Partial<StructuredRequest> = {}): StructuredRequest => ({ role: 'report', model: 'claude-haiku-5-5', system: 'You learn.', prompt: 'What did we learn?', schema: SCHEMA, ...o });

/** A Claude stand-in: counts calls, answers or throws as told. */
function claude(o: { fail?: Error } = {}) {
  const seen: (StructuredRequest | AgentRequest)[] = [];
  const m: ModelPort = {
    async structured<T>(r: StructuredRequest) { seen.push(r); if (o.fail) throw o.fail; return { value: { facts: [] } as T, usage: { costUsd: 0.01, model: r.model } }; },
    async agent(r: AgentRequest) { seen.push(r); if (o.fail) throw o.fail; return { ok: true, text: 'claude did it', usage: { costUsd: 0.02, model: r.model }, denied: [] }; },
  };
  return { m, seen };
}

describe('own model: the OpenAI-compatible adapter', () => {
  it('structured: the schema goes as response_format and into the prompt; the answer is checked; usage is tokens at $0', async () => {
    const s = server([() => oa('{"facts":[{"text":"billing runs on k8s","confidence":0.9,"extra":1}]}', { in: 1200, out: 80 })]);
    const m = new OwnModel(spec(), { fetch: s.fetch });
    const r = await m.structured<{ facts: { text: string }[] }>(sreq());
    expect(r.value).toEqual({ facts: [{ text: 'billing runs on k8s', confidence: 0.9 }] }); // a key the closed schema lacks is dropped
    expect(r.usage).toEqual({ costUsd: 0, inputTokens: 1200, outputTokens: 80, model: 'local/small', provider: 'local', local: true });
    expect(s.calls[0]!.url).toBe('http://vllm:8000/v1/chat/completions');
    expect(s.calls[0]!.body.model).toBe('small');
    expect((s.calls[0]!.body.response_format as Body).type).toBe('json_schema');
    expect(String(((s.calls[0]!.body.messages as Body[])[0]!).content)).toMatch(/must match this JSON Schema/);
    expect(s.calls[0]!.headers.Authorization).toBeUndefined();
  });

  it('a server that refuses the schema form gets JSON mode, then none; a fenced answer is read; it remembers the form', async () => {
    const s = server([
      () => ({ status: 400, body: { error: 'response_format json_schema is not supported' } }),
      () => oa('Sure!\n```json\n{"facts":[]}\n```'),
      () => oa('{"facts":[]}'),
    ]);
    const m = new OwnModel(spec(), { fetch: s.fetch, key: () => 'sk-local-123456' });
    expect((await m.structured(sreq())).value).toEqual({ facts: [] });
    expect((s.calls[1]!.body.response_format as Body).type).toBe('json_object');
    expect(s.calls[1]!.headers.Authorization).toBe('Bearer sk-local-123456');
    await m.structured(sreq());
    expect((s.calls[2]!.body.response_format as Body).type).toBe('json_object');
  });

  it('an answer off the schema is asked for once more with the problems; twice off is an error', async () => {
    const s = server([() => oa('{"facts":[{"text":"x"}]}'), () => oa('{"facts":[{"text":"x","confidence":0.5}]}')]);
    const r = await new OwnModel(spec(), { fetch: s.fetch }).structured(sreq());
    expect(r.value).toEqual({ facts: [{ text: 'x', confidence: 0.5 }] });
    expect(String((s.calls[1]!.body.messages as Body[]).at(-1)!.content)).toMatch(/confidence: is required/);
    const bad = server([() => oa('no json here')]);
    await expect(new OwnModel(spec(), { fetch: bad.fetch }).structured(sreq())).rejects.toThrow(/answer of local\/small failed/);
  });

  it('no answer at all is ModelUnavailableError (down, 5xx, unknown model, refused key); a 400 is not', async () => {
    for (const r of [() => new TypeError('fetch failed'), () => ({ status: 503, body: 'loading' }), () => ({ status: 404, body: 'model not found' }), () => ({ status: 401, body: '' })] as const) {
      await expect(new OwnModel(spec(), { fetch: server([r]).fetch }).structured(sreq())).rejects.toBeInstanceOf(ModelUnavailableError);
    }
    const s = server([() => ({ status: 400, body: 'bad' })]);
    const m = new OwnModel(spec(), { fetch: s.fetch });
    await expect(m.structured(sreq())).rejects.not.toBeInstanceOf(ModelUnavailableError);
  });

  it('prices: tokens at the provider price plus the GPU hour share of the time the call took', async () => {
    let t = 0;
    const s = server([() => { t += 2000; return oa('{"facts":[]}', { in: 1_000_000, out: 500_000 }); }]);
    const m = new OwnModel(spec({ usdPerMInput: 0.1, usdPerMOutput: 0.4, gpuUsdPerHour: 1.8 }), { fetch: s.fetch, now: () => t });
    const r = await m.structured(sreq());
    expect(r.usage.costUsd).toBeCloseTo(0.1 + 0.2 + 0.001, 6);
    expect(r.usage.gpuSeconds).toBe(2);
  });

  it('a prompt longer than the context is cut in the middle; head and tail stay', async () => {
    const s = server([() => oa('{"facts":[]}')]);
    await new OwnModel(spec({ contextTokens: 1024 }), { fetch: s.fetch }).structured(sreq({ prompt: `HEAD ${'x'.repeat(50_000)} TAIL` }));
    const sent = String((s.calls[0]!.body.messages as Body[])[1]!.content);
    expect(sent.length).toBeLessThan(4000);
    expect(sent).toMatch(/^HEAD/);
    expect(sent).toMatch(/TAIL$/);
    expect(sent).toMatch(/cut to fit/);
    expect(fitText('short', 10)).toBe('short');
  });
});

describe('own model: the agent loop', () => {
  const ran: string[] = [];
  const tools: AgentTool[] = [
    { name: 'read', description: 'read a file', schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }, toCall: (i) => ({ tool: 'read', server: 'fs', input: i }) as never, run: async (i) => { ran.push(`read ${i.path}`); return { text: `content of ${i.path}` }; } },
    { name: 'write', description: 'write a file', schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }, toCall: (i) => ({ tool: 'write', server: 'fs', input: i }) as never, run: async (i) => { ran.push(`write ${i.path}`); return { text: 'written' }; } },
  ];
  const gate = (c: { tool?: string }) => (c.tool === 'write' ? { verdict: 'deny', reason: 'W1 needs a person' } : { verdict: 'allow', reason: '' }) as never;

  it('OpenAI tools: every call through the one policy check; a refused call goes back as a refusal and never runs', async () => {
    ran.length = 0;
    const s = server([
      () => oa('Looking.', { calls: [{ name: 'read', args: { path: 'a.txt' } }, { name: 'write', args: { path: 'b.txt' } }] }),
      () => oa('', { calls: [{ name: 'nope', args: {} }, { name: 'read', args: { path: 7 } }] }),
      () => oa('Done: a.txt says hello.'),
    ]);
    const events: string[] = [];
    const r = await new OwnModel(spec({ tools: true }), { fetch: s.fetch }).agent({ role: 'execute', model: 'local/small', system: 'sys', prompt: 'do it', tools, gate, onEvent: (e) => events.push(e.kind) });
    expect(r.ok).toBe(true);
    expect(r.text).toBe('Done: a.txt says hello.');
    expect(r.turns).toBe(3);
    expect(ran).toEqual(['read a.txt', 'read 7']); // a number is taken as its text
    expect(r.denied.map((d) => d.tool)).toEqual(['write', 'nope']);
    const msgs = s.calls[1]!.body.messages as Body[];
    expect(msgs.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(['content of a.txt', 'refused: W1 needs a person']);
    expect((s.calls[0]!.body.tools as Body[]).map((t) => (t.function as Body).name)).toEqual(['read', 'write']);
    expect(events).toContain('denied');
  });

  it('Ollama native: /api/chat with the tools, num_ctx and tool_name; max turns and budget stop it', async () => {
    ran.length = 0;
    const ol = (content: string, calls?: { name: string; args: unknown }[]) => ({ body: { message: { content, ...(calls ? { tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.args } })) } : {}) }, prompt_eval_count: 50, eval_count: 5 } });
    const s = server([() => ol('', [{ name: 'read', args: { path: 'x' } }]), () => ol('ok')]);
    const r = await new OwnModel(spec({ type: 'ollama', url: 'http://ollama:11434', tools: true, contextTokens: 16384 }), { fetch: s.fetch }).agent({ role: 'execute', model: 'x', system: 's', prompt: 'p', tools, gate });
    expect(r).toMatchObject({ ok: true, text: 'ok', usage: { inputTokens: 100, outputTokens: 10, costUsd: 0 } });
    expect(s.calls[0]!.url).toBe('http://ollama:11434/api/chat');
    expect(s.calls[0]!.body).toMatchObject({ stream: false, options: { num_ctx: 16384 } });
    expect((s.calls[1]!.body.messages as Body[]).at(-1)).toEqual({ role: 'tool', content: 'content of x', tool_name: 'read' });
    const loop = server([() => ol('', [{ name: 'read', args: { path: 'y' } }])]);
    expect((await new OwnModel(spec({ type: 'ollama', tools: true }), { fetch: loop.fetch }).agent({ role: 'execute', model: 'x', system: 's', prompt: 'p', tools, gate, maxTurns: 2 })).error).toBe('max-turns');
    const paid = server([() => oa('', { calls: [{ name: 'read', args: { path: 'z' } }], in: 1_000_000 })]);
    expect((await new OwnModel(spec({ tools: true, usdPerMInput: 1 }), { fetch: paid.fetch }).agent({ role: 'execute', model: 'x', system: 's', prompt: 'p', tools, gate, maxBudgetUsd: 0.5 })).error).toBe('budget');
    // Ollama structured: the schema as `format`
    const st = server([() => ol('{"facts":[]}')]);
    await new OwnModel(spec({ type: 'ollama' }), { fetch: st.fetch }).structured(sreq());
    expect(st.calls[0]!.body.format).toEqual(SCHEMA);
  });

  it('health check: GET /models or /api/tags, and whether the model is served', async () => {
    const s = server([() => ({ body: { data: [{ id: 'small' }, { id: 'other' }] } })]);
    expect(await new OwnModel(spec(), { fetch: s.fetch }).check()).toMatchObject({ ok: true, text: 'local serves small' });
    const o = server([() => ({ body: { models: [{ name: 'qwen2.5:0.5b' }] } })]);
    expect((await new OwnModel(spec({ type: 'ollama', url: 'http://ollama:11434', model: 'qwen2.5:7b' }), { fetch: o.fetch }).check()).text).toMatch(/does not serve qwen2.5:7b \(it serves qwen2.5:0.5b\)/);
    expect(o.calls[0]!.url).toBe('http://ollama:11434/api/tags');
    expect(s.calls[0]!.url).toBe('http://vllm:8000/v1/models');
  });

  it('JSON helpers', () => {
    expect(extractJson('text {"a": {"b": "}"}} more')).toEqual({ a: { b: '}' } });
    expect(schemaProblems({ type: 'object', properties: { k: { enum: ['a', 'b'] } }, required: ['k'] }, { k: 'c' })).toEqual(['$.k: must be one of "a", "b"']);
    expect(schemaProblems({ anyOf: [{ type: 'string' }, { type: 'null' }] }, null)).toEqual([]);
  });
});

describe('routing', () => {
  const ok = () => oa('{"facts":[]}');

  it('route keys: playbook, agent, use, role, *; the Policy wins per key', () => {
    expect(routeKeys({ role: 'execute', use: undefined, agent: 'task-default', playbook: 'red-ci' })).toEqual(['playbook:red-ci', 'agent:task-default', 'execute', '*']);
    expect(routeKeys({ role: 'report', use: 'learn' })).toEqual(['learn', 'report', '*']);
    const cat = catalogue({ ws: '  models:\n    routes: { learn: [local/small], "*": [claude-sonnet-5-5] }\n', policy: '  models:\n    routes: { learn: [claude-haiku-5-5] }\n' });
    expect(cat.ok, JSON.stringify(cat.invalid.map((e) => e.errors))).toBe(true);
    expect(modelsInForce(cat, 'w1')).toEqual({ localOnly: false, localOnlyBy: [], routes: { learn: ['claude-haiku-5-5'], '*': ['claude-sonnet-5-5'] } });
  });

  it('a route sends the learn step to the own model; without one the caller\'s model, then its ModelConfig fallback', async () => {
    const cat = catalogue({ ws: '  models:\n    routes: { learn: [local/small, claude-haiku-5-5], "agent:chatty": [local/big] }\n' });
    const c = claude();
    const s = server([ok]);
    const r = new RoutedModel({ claude: c.m, catalogue: () => cat, workspace: 'w1', fetch: s.fetch });
    const a = await r.structured(sreq({ use: 'learn' }));
    expect(a.usage).toMatchObject({ model: 'local/small', provider: 'local', local: true, costUsd: 0 });
    expect(c.seen).toHaveLength(0);
    // no route for triage: Claude, with the caller's request unchanged
    const req = sreq({ role: 'triage', model: 'claude-sonnet-5-5' });
    await r.structured(req);
    expect(c.seen[0]).toBe(req);
    // the caller names an own model: its ModelConfig fallback follows when it is down
    const down = server([() => ({ status: 503, body: '' })]);
    const r2 = new RoutedModel({ claude: c.m, catalogue: () => cat, workspace: 'w1', fetch: down.fetch });
    const b = await r2.structured(sreq({ role: 'report', model: 'local/small' }));
    expect(b.usage.model).toBe('claude-haiku-5-5');
    expect(b.usage.fellBack).toEqual([{ model: 'local/small', why: expect.stringMatching(/HTTP 503/) }]);
    expect(r.plan(sreq({ role: 'chat', agent: 'chatty' }), true).try.map((x) => x.ref)).toEqual(['local/big']);
  });

  it('tools: a model without tools is skipped for an agent call with tools, kept for one without', async () => {
    const cat = catalogue({ ws: '  models:\n    routes: { execute: [local/small, local/big] }\n' });
    const r = new RoutedModel({ claude: claude().m, catalogue: () => cat, workspace: 'w1', fetch: server([ok]).fetch });
    const p = r.plan({ role: 'execute', model: 'claude-sonnet-5-5', system: '', prompt: '', tools: [{ name: 'x' } as AgentTool], gate: () => ({}) as never }, true);
    expect(p.try.map((x) => x.ref)).toEqual(['local/big']);
    expect(p.skipped).toEqual([{ model: 'local/small', why: expect.stringMatching(/cannot call tools/) }]);
    expect(r.plan(sreq({ role: 'execute' }), false).try.map((x) => x.ref)).toEqual(['local/small', 'local/big']);
  });

  it('an agent call falls back only when the model gave no answer at all (nothing ran yet)', async () => {
    const cat = catalogue({ ws: '  models:\n    routes: { execute: [local/big, claude-sonnet-5-5] }\n' });
    const c = claude();
    const areq: AgentRequest = { role: 'execute', model: 'claude-sonnet-5-5', system: 's', prompt: 'p', tools: [], gate: () => ({ verdict: 'allow' }) as never, resume: 'sess-1' };
    const down = new RoutedModel({ claude: c.m, catalogue: () => cat, workspace: 'w1', fetch: server([() => new TypeError('fetch failed')]).fetch });
    const r = await down.agent(areq);
    expect(r.text).toBe('claude did it');
    expect(r.usage.fellBack?.[0]?.model).toBe('local/big');
    expect((c.seen[0] as AgentRequest).resume).toBe('sess-1');
    const broken = new RoutedModel({ claude: c.m, catalogue: () => cat, workspace: 'w1', fetch: server([() => ({ status: 400, body: 'bad tools' })]).fetch });
    await expect(broken.agent(areq)).rejects.toThrow(/HTTP 400/);
    expect(c.seen).toHaveLength(1);
    // Claude over quota moves on to the next model too
    const cat2 = catalogue({ ws: '  models:\n    routes: { execute: [claude-sonnet-5-5, local/big] }\n' });
    const q = new RoutedModel({ claude: claude({ fail: new QuotaError('over quota') }).m, catalogue: () => cat2, workspace: 'w1', fetch: server([() => oa('done locally')]).fetch });
    const qr = await q.agent(areq);
    expect(qr).toMatchObject({ ok: true, text: 'done locally', usage: { model: 'local/big', local: true } });
  });

  it('local only: Claude and external providers are never called; nothing local fits: refused and audited', async () => {
    const store = new SqliteStateStore(':memory:');
    const cat = catalogue({ policy: '  models: { localOnly: true }\n', ws: '  models:\n    routes: { learn: [ext/gpt, local/small], execute: [ext/gpt, claude-sonnet-5-5] }\n' });
    expect(modelsInForce(cat, 'w1')).toMatchObject({ localOnly: true, localOnlyBy: ['Policy'] });
    const c = claude();
    const s = server([ok]);
    const r = new RoutedModel({ claude: c.m, catalogue: () => cat, workspace: 'w1', fetch: s.fetch, store });
    expect((await r.structured(sreq({ use: 'learn' }))).usage.model).toBe('local/small');
    expect(s.calls.every((x) => x.url.startsWith('http://vllm:8000/'))).toBe(true);
    await expect(r.structured(sreq({ role: 'triage' }))).rejects.toBeInstanceOf(LocalOnlyError);
    await expect(r.agent({ role: 'execute', model: 'claude-sonnet-5-5', system: '', prompt: '', tools: [], gate: () => ({}) as never })).rejects.toThrow(/no local model for execute \(local only is on\): ext\/gpt: local only: ModelProvider ext is outside your network; claude-sonnet-5-5: local only: Claude is outside your network/);
    expect(c.seen).toHaveLength(0);
    const refused = store.auditRows(0, 100).filter((x) => x.kind === 'model.refused');
    expect(refused).toHaveLength(2);
    expect(refused[0]!.data).toMatchObject({ workspace: 'w1', use: 'triage', localOnly: true });
    expect(r.view()).toMatchObject({ localOnly: true, localOnlyBy: ['Policy'], providers: expect.arrayContaining([expect.objectContaining({ name: 'ext', location: 'external' }), expect.objectContaining({ name: 'local', location: 'local' })]) });
  });

  it('the key of a provider comes from its credential, read for each call', async () => {
    const cat = catalogue({ ws: '  models:\n    routes: { learn: [ext/gpt] }\n' });
    const s = server([ok]);
    const keys: string[] = [];
    const r = new RoutedModel({ claude: claude().m, catalogue: () => cat, workspace: 'w1', fetch: s.fetch, key: (c, why) => { keys.push(`${c}: ${why}`); return 'sk-gw-abcdefgh'; } });
    const a = await r.structured(sreq({ use: 'learn' }));
    expect(s.calls[0]!.headers.Authorization).toBe('Bearer sk-gw-abcdefgh');
    expect(keys).toEqual(['gw-key: the model ext/gpt']);
    expect(a.usage).toMatchObject({ local: false, provider: 'ext', costUsd: 0.00014 });
  });
});

describe('local only in egress, config tiers, Spend, validation', () => {
  it('task egress drops hosted model APIs under local only; the proxy refuses them even when a grant has them', async () => {
    const open = catalogue();
    expect(taskEgress(open, 'w1', ['web']).allow).toEqual(['*.openai.com', 'api.openai.com', 'github.com']);
    const strict = catalogue({ ws: '  models: { localOnly: true }\n' });
    expect(taskEgress(strict, 'w1', ['web'])).toEqual({ allow: ['github.com'], outside: ['*.openai.com', 'api.openai.com'], localOnly: true });
    for (const h of ['api.anthropic.com', 'api.openai.com', 'x.openai.azure.com', 'bedrock-runtime.eu-west-1.amazonaws.com', 'generativelanguage.googleapis.com', 'openrouter.ai']) expect(modelApiHost(h), h).toBe(true);
    for (const h of ['github.com', 's3.eu-west-1.amazonaws.com', 'vllm.internal']) expect(modelApiHost(h), h).toBe(false);
    let on = true;
    const proxy = new EgressProxy({ localOnly: (ws) => ws === 'w1' && on, resolve: async () => ['203.0.113.7'] });
    const g = { task: 't', workspace: 'w1', hosts: ['*.amazonaws.com'] };
    expect(await proxy.decide(g, 'bedrock-runtime.us-east-1.amazonaws.com', 443)).toEqual({ ok: false, why: expect.stringMatching(/hosted AI model API and local only is on/) });
    expect(await proxy.decide(g, 's3.us-east-1.amazonaws.com', 443)).toEqual({ ok: true, ip: '203.0.113.7' });
    on = false;
    expect((await proxy.decide(g, 'bedrock-runtime.us-east-1.amazonaws.com', 443)).ok).toBe(true);
  });

  it('config tiers: a new model server or another address is W1; prices at once; local only off is W1, on at once', () => {
    const doc = (spec: object) => ({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'ModelProvider', metadata: { name: 'local' }, spec });
    const base = { type: 'openai', url: 'http://vllm:8000/v1', models: [{ name: 'small' }] };
    expect(configTier('ModelProvider', undefined, doc(base))).toEqual({ tier: 'W1', why: ['a new model server: prompts routed to it go to http://vllm:8000/v1'] });
    expect(configTier('ModelProvider', doc(base), doc({ ...base, models: [{ name: 'small', usdPerMInput: 0.2 }], gpuUsdPerHour: 2 })).tier).toBe('now');
    expect(configTier('ModelProvider', doc(base), doc({ ...base, url: 'https://gw.example.com/v1', location: 'external' })).why).toEqual(['changes the address to https://gw.example.com/v1', 'changes location']);
    const ws = (models?: object) => ({ kind: 'Workspace', metadata: { name: 'w1' }, spec: { policy: 'p1', ...(models ? { models } : {}) } });
    expect(configTier('Workspace', ws(), ws({ localOnly: true })).tier).toBe('now');
    expect(configTier('Workspace', ws({ localOnly: true }), ws({ localOnly: false })).why).toEqual(['turns local only off: prompts may go to models outside your network again']);
    expect(configTier('Workspace', ws({ routes: { learn: ['local/small'] } }), ws({ routes: { learn: ['claude-haiku-5-5'] } })).tier).toBe('now');
  });

  it('Spend: own model calls are tokens at $0, shown apart', () => {
    const store = new SqliteStateStore(':memory:');
    recordUsage(store, { costUsd: 0, inputTokens: 900, outputTokens: 100, model: 'local/small', provider: 'local', local: true }, 'learn');
    recordUsage(store, { costUsd: 0.03, inputTokens: 2000, outputTokens: 300, model: 'claude-sonnet-5-5' }, 'triage', 'T-1');
    const u = usageView(store, { from: 0 });
    expect(u.own).toMatchObject({ calls: 1, tokens: 1000, usd: 0, local: { calls: 1, tokens: 1000 } });
    expect(u.models.find((m) => m.model === 'local/small')).toMatchObject({ provider: 'local', local: true, usd: 0, tokens: 1000 });
    expect(u.models.find((m) => m.model === 'claude-sonnet-5-5')!.provider).toBeUndefined();
    expect(store.spent().day).toBeCloseTo(0.03, 6);
  });

  it('validation: references to providers and models, keys over plain http, ModelConfig rules', () => {
    const bad = catalogue({
      ws: '  models:\n    routes: { learn: [nosuch/x, local/missing] }\n',
      extra: [
        `${H('ModelConfig', 'm-bad', 'w1')}spec: { model: local/small, credential: gw-key, fallback: [local/small] }`,
        `${H('ModelProvider', 'leaky', 'w1')}spec: { type: openai, url: "http://models.example.com/v1", credential: gw-key, models: [{ name: a }, { name: a }] }`,
        `${H('ModelProvider', 'wrongcred', 'w1')}spec: { type: ollama, url: "http://ollama:11434", credential: wc, models: [{ name: a }] }`,
        `${H('Credential', 'wc', 'w1')}spec: { type: github-token }`,
      ].join('\n---\n'),
    });
    const errs = Object.fromEntries(bad.invalid.map((e) => [`${e.kind}/${e.name}`, e.errors.join(' | ')]));
    expect(errs['Workspace/w1']).toMatch(/spec.models.routes.learn\[0\]: ModelProvider "nosuch" not found/);
    expect(errs['Workspace/w1']).toMatch(/spec.models.routes.learn\[1\]: ModelProvider "local" lists no model "missing"/);
    expect(errs['ModelConfig/m-bad']).toMatch(/signs in with the credential of its ModelProvider/);
    expect(errs['ModelConfig/m-bad']).toMatch(/lists the model itself/);
    expect(errs['ModelProvider/leaky']).toMatch(/plain http only to a host of your own network/);
    expect(errs['ModelProvider/leaky']).toMatch(/"a" is listed twice/);
    expect(errs['ModelProvider/wrongcred']).toMatch(/is not a model-api credential/);
    const good = catalogue();
    expect(good.ok, JSON.stringify(good.invalid.map((e) => [e.name, e.errors]))).toBe(true);
  });

  it('the examples of docs/own-model.md load with the example profile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-own-ex-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    cpSync(join(import.meta.dirname, '../../../examples/own-model'), join(dir, 'own-model'), { recursive: true });
    const cat = loadCatalogue(dir);
    expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
    expect(cat.ofKind('ModelProvider').map((e) => e.name).sort()).toEqual(['gpu', 'local']);
  });
});
