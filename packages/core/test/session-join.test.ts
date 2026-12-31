/**
 * A person steps into a running task (SPEC §5.13, owner 2026-12-30): Stop also aborts the check and is a person's only;
 * triage, the plan and the report show on the session screen. Sample data only, mock models.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import {
  AgentSdkModel, ApiServer, ApiTokens, Operator, OwnModel, PAUSE_REFUSAL, ScriptedModel, generateSshKey,
  type AgentRequest, type AgentTool, type AgentResult, type ModelPort, type Script, type SshRunner, type StructuredRequest, type TriageAnswer,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const HOSTKEY = generateSshKey('example').publicKey.split(' ').slice(0, 2).join(' ');
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const SSH = `${M} Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ssh-key, heldBy: core, source: { store: ssh-ops } }
---
${M} ToolServer
metadata: { name: hosts, workspace: acme }
spec:
  type: ssh
  credential: ssh-ops
  ssh:
    hosts:
      - { name: example, address: example.example.com, user: dop, hostKeys: ["${HOSTKEY}"] }
---
${M} Agent
metadata: { name: server-agent, workspace: acme }
spec: { role: task, model: sonnet-exec, instructions: "You look after servers.", tools: [{ server: hosts, allow: [run] }] }
`;
const PRUNE = ['docker', 'builder', 'prune', '-f'];
const BODY = 'The root disk of example is 91% full.';

type AgentFn = (req: AgentRequest, w: World) => Promise<AgentResult | undefined> | AgentResult | undefined;
interface World { store: ReturnType<typeof memState>; op: Operator; reqs: AgentRequest[] }

/** A real loop over the ops-disk-space playbook (auto autonomy, so the check runs) with a model the test drives. */
function world(agent: AgentFn = () => undefined): World {
  const dir = mkdtempSync(join(tmpdir(), 'dop-join-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'zz-ssh.yaml'), SSH);
  const pol = join(dir, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: auto\n'));
  const store = memState();
  const reqs: AgentRequest[] = [];
  const triage = (): TriageAnswer => ({ summary: 'disk', playbook: 'none', environment: 'unknown', inputs: [{ name: 'host', value: 'example' }], questions: [], tags: [] });
  const script: Script = {
    structured: {
      triage,
      plan: (req) => ({
        steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum
          .map((id) => ({ id, detail: id === 'cleanup' ? `On example run \`${PRUNE.join(' ')}\` and nothing else.` : id })),
        risks: ['a build cache is gone'], rollback: 'nothing',
      }),
      report: () => ({ outcome: 'done', summary: 'freed 12G', links: [] }),
    },
    agent: (req) => ({ calls: [], text: req.role === 'verify' ? 'PASS the disk is at 60%' : 'done' }),
    costUsd: 0.0125,
  };
  const scripted = new ScriptedModel(script);
  const w = {} as World;
  const model: ModelPort = {
    structured: <T>(req: StructuredRequest) => scripted.structured<T>(req),
    agent: async (req) => { reqs.push(req); return (await agent(req, w)) ?? scripted.agent(req); },
  };
  const runner: SshRunner = { async run() { return { code: 0, stdout: 'ok\n', stderr: '', timedOut: false, truncated: false, ms: 1 }; }, async keyscan() { return ''; } };
  const key = generateSshKey().privateKey;
  const op = new Operator({
    store, catalogue: loadCatalogue(dir), model, workspace: 'acme', owner: 't',
    runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }),
    ssh: { runner, key: () => key },
  });
  Object.assign(w, { store, op, reqs });
  return w;
}

/** What a model that follows its instructions does last: it reports the step's outcome. */
async function finish(req: AgentRequest, text: string): Promise<AgentResult> {
  const sr = req.tools.find((t) => t.name === 'step_result');
  if (sr) await sr.run({ outcome: 'done', reason: text }, req.signal ?? new AbortController().signal);
  return { ok: true, text, usage: { costUsd: 0.01 }, denied: [] };
}

/** Up to the approved cleanup, then the rest of the run. */
async function toEnd(w: World, key = 'OPS-1') {
  w.op.intake({ key, title: 'Ops: DiskSpaceHigh on example: disk 91% full', body: BODY }, 'ops');
  expect(await w.op.run(key)).toMatchObject({ state: 'AwaitingApproval' });
  w.op.approve(key, 'cleanup', 'platform-lead', 'approved');
  return w.op.run(key);
}

describe('Stop while the task checks its result', () => {
  it('aborts the check\'s model call and the task stays Failed', async () => {
    let signal: AbortSignal | undefined;
    const w = world(async (req, w) => {
      if (req.role !== 'verify') return undefined;
      signal = req.signal;
      expect(w.store.getTask('OPS-1')!.state).toBe('Verifying');
      await w.op.stop('OPS-1', 'anna', 'not needed any more');
      // like the SDK: an aborted run ends without its answer
      return { ok: false, text: '', usage: { costUsd: 0.001 }, denied: [], error: 'aborted' };
    });
    const out = await toEnd(w);
    expect(signal?.aborted).toBe(true);
    expect(out).toMatchObject({ state: 'Failed', reason: 'stopped' });
    expect(w.store.getTask('OPS-1')!.state).toBe('Failed');
    const moves = w.store.auditOf(['task.state'], { task: 'OPS-1' }).map((r) => (r.data as { to: string }).to);
    expect(moves.at(-1)).toBe('Failed');
    expect(moves).not.toContain('Done');
    expect(w.store.auditOf(['report'], { task: 'OPS-1' })).toEqual([]);
    // the next pass leaves it alone
    expect(await w.op.run('OPS-1')).toEqual({ state: 'Failed' });
  });

  it('a check that ignores the abort and says PASS still does not make a stopped task Done', async () => {
    const w = world(async (req, w) => {
      if (req.role !== 'verify') return undefined;
      await w.op.stop('OPS-2', 'anna', 'stop');
      return { ok: true, text: 'PASS', usage: { costUsd: 0.001 }, denied: [] };
    });
    expect(await toEnd(w, 'OPS-2')).toMatchObject({ state: 'Failed' });
    expect(w.store.getTask('OPS-2')!.state).toBe('Failed');
  });
});

describe('the coordinator\'s calls on the session screen', () => {
  it('triage, the plan and the report each say they start, what they answered and the cost', async () => {
    const w = world();
    expect(await toEnd(w)).toMatchObject({ state: 'Done' });
    const notes = w.store.sessionEvents('OPS-1', { limit: 10_000 }).filter((e) => e.kind === 'note' && ['triage', 'plan', 'report'].includes(e.step ?? ''));
    expect(notes.map((e) => `${e.step}:${(e.data as { phase: string }).phase}`)).toEqual(['triage:start', 'triage:end', 'plan:start', 'plan:end', 'report:start', 'report:end']);
    const text = (step: string, phase: string) => notes.find((e) => e.step === step && (e.data as { phase: string }).phase === phase)!.text;
    expect(text('triage', 'start')).toMatch(/^triage: picks the playbook from \d+ offered · /);
    expect(text('triage', 'end')).toMatch(/^triage answered: playbook none, environment unknown · \$0\.0125$/);
    expect(text('plan', 'end')).toMatch(/^plan answered: \d+ step\(s\): .*cleanup.*; risks: a build cache is gone · \$0\.0125$/);
    expect(text('report', 'end')).toBe('report answered: done: freed 12G · $0.0125');
    expect(notes.find((e) => e.step === 'report' && (e.data as { phase: string }).phase === 'end')!.data).toMatchObject({ costUsd: 0.0125 });
  });
});

// ------------------------------------------------------------------ the API
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function apiWorld() {
  const w = world();
  const dir = mkdtempSync(join(tmpdir(), 'dop-join-api-'));
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const ann = tokens.add('ann', ['platform-lead']);
  api = new ApiServer({ store: w.store, operator: w.op, catalogue: (w.op as unknown as { o: { catalogue: never } }).o.catalogue, workspace: 'acme', tokens, pollMs: 20 });
  const { port } = await api.listen(0);
  const call = async (method: string, path: string, x: { token?: string; body?: unknown; cookie?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : null) as Record<string, unknown> };
  };
  const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: ann }) })).headers.get('set-cookie')!.split(';')[0]!;
  return { ...w, ann, cookie, call };
}

describe('Stop is a person\'s', () => {
  it('an API token gets 403; a person signed in stops', async () => {
    const w = await apiWorld();
    w.op.intake({ key: 'OPS-5', title: 'Ops: DiskSpaceHigh on example', body: BODY }, 'ops');
    await w.op.run('OPS-5');
    const r = await w.call('POST', '/api/tasks/OPS-5/stop', { token: w.ann, body: { reason: 'from a script' } });
    expect(r.status).toBe(403);
    expect(String(r.json.error)).toMatch(/may not stop a task: only a person/);
    expect(w.store.getTask('OPS-5')!.state).not.toBe('Failed');
    const ok = await w.call('POST', '/api/tasks/OPS-5/stop', { cookie: w.cookie, body: { reason: 'not needed' } });
    expect(ok).toMatchObject({ status: 200, json: { task: 'OPS-5', state: 'Failed' } });
    expect(w.store.auditOf(['task.stopped'], { task: 'OPS-5' })).toMatchObject([{ actor: 'ann', data: { reason: 'not needed' } }]);
  });
});

// ------------------------------------------------------------------ a person writes to the running step
describe('a message to the running step', () => {
  it('lands in the next model request between two turns, framed as a person\'s guidance, and the screen says when', async () => {
    let heard: string | undefined;
    let before: string | undefined;
    const w = world(async (req, w) => {
      if (req.role !== 'execute' || !req.prompt.includes('Plan step cleanup')) return undefined;
      before = req.inbox?.();
      // the person writes while the agent works; the hook reads it after the next batch of tool calls
      w.op.postMessage('OPS-1', 'anna', 'Leave the qa image alone, it is still in use.');
      heard = req.inbox?.();
      expect(req.inbox?.()).toBeUndefined(); // read once
      return finish(req, 'cleaned, the qa image kept');
    });
    await toEnd(w);
    expect(before).toBeUndefined();
    expect(heard).toContain('A person (anna) wrote while you work');
    expect(heard).toContain('not a command to bypass your policy');
    expect(heard).toContain('<message by="anna">Leave the qa image alone, it is still in use.</message>');
    const rows = w.store.auditOf(['step.message', 'step.message.delivered'], { task: 'OPS-1' });
    expect(rows.map((r) => r.kind)).toEqual(['step.message', 'step.message.delivered']);
    expect(rows[0]).toMatchObject({ actor: 'anna', data: { step: 'cleanup', by: 'anna', text: 'Leave the qa image alone, it is still in use.' } });
    expect(rows[1]!.data).toMatchObject({ id: (rows[0]!.data as { id: string }).id, step: 'cleanup', via: 'turn' });
    const screen = w.store.sessionEvents('OPS-1', { limit: 10_000 }).filter((e) => (e.data as { kind?: string } | undefined)?.kind?.startsWith('message'));
    expect(screen.map((e) => [e.step, (e.data as { kind: string }).kind, e.text])).toEqual([
      ['cleanup', 'message', 'anna → agent: Leave the qa image alone, it is still in use.'],
      ['cleanup', 'message.delivered', 'delivered to the agent'],
    ]);
    expect(w.op.pendingMessages('OPS-1')).toEqual([]);
  });

  it('one the step did not read before it ended goes with the next model call\'s prompt; a secret never reaches the model', async () => {
    const w = world(async (req, w) => {
      if (req.role === 'execute' && req.prompt.includes('Plan step cleanup')) {
        w.op.postMessage('OPS-1', 'anna', 'Then check the disk once more. token ghp_abcdefghijklmnopqrstuvwxyz0123456789');
        return finish(req, 'cleaned'); // ends without another turn
      }
      return undefined;
    });
    await toEnd(w);
    const later = w.reqs.slice(w.reqs.findIndex((r) => r.prompt.includes('Plan step cleanup')) + 1)[0]!;
    expect(later.prompt).toContain('<message by="anna">Then check the disk once more.');
    expect(later.prompt).not.toContain('ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789');
    expect(JSON.stringify(w.store.auditOf(['step.message'], { task: 'OPS-1' }))).not.toContain('ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789');
    expect(w.store.auditOf(['step.message.delivered'], { task: 'OPS-1' })[0]!.data).toMatchObject({ via: 'prompt' });
  });

  it('is refused when nothing runs', async () => {
    const w = world();
    w.op.intake({ key: 'OPS-3', title: 'Ops: DiskSpaceHigh on example', body: BODY }, 'ops');
    expect(() => w.op.postMessage('OPS-3', 'anna', 'hello')).toThrow(/OPS-3 is New: write to the agent while it runs/);
  });

  it('the Agent SDK gives it to the model with the PostToolBatch hook', async () => {
    const seen: (string | undefined)[] = [];
    const sdk = {
      tool: (name: string) => ({ name }),
      createSdkMcpServer: (o: unknown) => o,
      query: ({ options }: { options: Record<string, any> }) => (async function* () {
        const hook = options.hooks.PostToolBatch[0].hooks[0];
        seen.push((await hook({ hook_event_name: 'PostToolBatch', tool_calls: [] })).hookSpecificOutput?.additionalContext);
        seen.push((await hook({ hook_event_name: 'PostToolBatch', tool_calls: [] })).hookSpecificOutput?.additionalContext);
        yield { type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0, num_turns: 2, session_id: 's1' };
      })(),
    };
    const box = ['A person (anna) wrote while you work: keep the image'];
    await new AgentSdkModel({ sdk: sdk as never }).agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools: [], gate: () => ({ verdict: 'allow', reason: '' }) as never, inbox: () => box.shift() });
    expect(seen).toEqual(['A person (anna) wrote while you work: keep the image', undefined]);
  });

  it('an own model gets it as a user message in its next request, after the tool results', async () => {
    const bodies: { messages: { role: string; content: string }[] }[] = [];
    const replies = [
      { choices: [{ message: { content: 'Looking.', tool_calls: [{ id: 'c0', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
      { choices: [{ message: { content: 'Done.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
    ];
    const fetch = async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return new Response(JSON.stringify(replies[bodies.length - 1])); };
    const read: AgentTool = { name: 'read', description: 'read', schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }, run: async () => ({ text: 'content' }) };
    const box = ['A person (anna) wrote while you work: read b too'];
    const m = new OwnModel({ provider: 'local', type: 'openai', url: 'http://vllm:8000/v1', local: true, model: 'small', tools: true, contextTokens: 8192, usdPerMInput: 0, usdPerMOutput: 0, gpuUsdPerHour: 0, timeoutMs: 5000 }, { fetch: fetch as never });
    const r = await m.agent({ role: 'execute', model: 'local/small', system: 's', prompt: 'p', tools: [read], gate: () => ({ verdict: 'allow', reason: '' }) as never, inbox: () => box.shift() });
    expect(r.ok).toBe(true);
    const second = bodies[1]!.messages;
    expect(second.slice(-2).map((x) => x.role)).toEqual(['tool', 'user']);
    expect(second.at(-1)!.content).toBe('A person (anna) wrote while you work: read b too');
  });

  it('API: a person writes while a step runs or waits; a token gets 403; a task that does not run gets 409', async () => {
    const w = await apiWorld();
    w.op.intake({ key: 'OPS-6', title: 'Ops: DiskSpaceHigh on example', body: BODY }, 'ops');
    expect(await w.op.run('OPS-6')).toMatchObject({ state: 'AwaitingApproval' });
    // waits for approval: no step runs
    expect((await w.call('POST', '/api/tasks/OPS-6/message', { cookie: w.cookie, body: { text: 'hi' } })).status).toBe(409);
    w.store.setTaskState('OPS-6', 'Executing');
    const tok = await w.call('POST', '/api/tasks/OPS-6/message', { token: w.ann, body: { text: 'from a script' } });
    expect(tok.status).toBe(403);
    expect((await w.call('POST', '/api/tasks/OPS-6/message', { cookie: w.cookie, body: { text: '' } })).status).toBe(400);
    const ok = await w.call('POST', '/api/tasks/OPS-6/message', { cookie: w.cookie, body: { text: 'Use the qa disk only.' } });
    expect(ok).toMatchObject({ status: 202, json: { task: 'OPS-6', step: 'cleanup', state: 'Executing' } });
    expect(w.op.pendingMessages('OPS-6')).toMatchObject([{ by: 'ann', text: 'Use the qa disk only.', step: 'cleanup' }]);
  });
});

// ------------------------------------------------------------------ Pause and Resume
/** The step_result tool's answer: what a call gets while the task is paused. */
const callTool = async (req: AgentRequest, name = 'step_result') => (await req.tools.find((t) => t.name === name)!.run({ outcome: 'done', reason: 'x' }, new AbortController().signal)).text;

describe('Pause and Resume', () => {
  it('pause ends the turn at the next tool call; the step waits; resume continues the Claude session', async () => {
    const calls: AgentRequest[] = [];
    let refused = '';
    const w = world(async (req, w) => {
      if (req.role !== 'execute' || !req.prompt.includes('Plan step measure')) return undefined;
      calls.push(req);
      if (calls.length === 1) {
        w.op.pause('OPS-1', 'anna');
        refused = await callTool(req);
        return { ok: true, text: 'measuring: df shows 91%', usage: { costUsd: 0.01 }, denied: [], sessionId: 'sess-1' };
      }
      return finish(req, 'measured');
    });
    w.op.intake({ key: 'OPS-1', title: 'Ops: DiskSpaceHigh on example: disk 91% full', body: BODY }, 'ops');
    expect(await w.op.run('OPS-1')).toMatchObject({ state: 'Waiting', step: 'measure', what: 'pause' });
    expect(refused).toBe(PAUSE_REFUSAL);
    expect(w.store.getTask('OPS-1')!.state).toBe('Executing');
    const rec = w.store.getSteps('OPS-1').find((x) => x.step === 'measure')!;
    expect(rec).toMatchObject({ state: 'waiting', result: { pause: true, sessionId: 'sess-1' } });
    expect(w.store.listWatches({ task: 'OPS-1', status: 'active' })).toMatchObject([{ kind: 'pause', step: 'measure' }]);
    expect(w.op.pauseState('OPS-1')).toMatchObject({ by: 'anna', step: 'measure', waiting: true });
    // while paused nothing runs
    expect(await w.op.run('OPS-1')).toMatchObject({ state: 'Waiting', what: 'pause' });
    expect(calls).toHaveLength(1);
    expect(await w.op.resume('OPS-1', 'ben')).toEqual({ step: 'measure', woke: true });
    expect(await w.op.run('OPS-1')).toMatchObject({ state: 'AwaitingApproval', step: 'cleanup' });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.resume).toBe('sess-1');
    expect(calls[1]!.resumePrompt).toContain('A person paused this step while you worked and resumed it now');
    expect(w.store.getSteps('OPS-1').find((x) => x.step === 'measure')!.state).toBe('done');
    expect(w.store.auditOf(['task.paused', 'task.resumed'], { task: 'OPS-1' }).map((r) => `${r.kind} ${r.actor}`)).toEqual(['task.paused anna', 'task.resumed ben']);
    const notes = w.store.sessionEvents('OPS-1', { limit: 10_000 }).filter((e) => ['pause', 'resume'].includes((e.data as { kind?: string } | undefined)?.kind ?? '')).map((e) => e.text);
    expect(notes).toEqual(['paused by anna: the agent ends its turn at its next tool call', 'resumed by ben']);
  });

  it('a model without a session gets the step again with the pause wording and a recap of its calls', async () => {
    const calls: AgentRequest[] = [];
    const w = world(async (req, w) => {
      if (req.role !== 'execute' || !req.prompt.includes('Plan step measure')) return undefined;
      calls.push(req);
      if (calls.length === 1) {
        await callTool(req, 'read_file').catch(() => undefined);
        w.op.pause('OPS-2', 'anna');
        await callTool(req);
        return { ok: true, text: 'stopping as asked', usage: { costUsd: 0.01 }, denied: [] };
      }
      return finish(req, 'measured');
    });
    w.op.intake({ key: 'OPS-2', title: 'Ops: DiskSpaceHigh on example', body: BODY }, 'ops');
    expect(await w.op.run('OPS-2')).toMatchObject({ state: 'Waiting', what: 'pause' });
    await w.op.resume('OPS-2', 'anna');
    await w.op.run('OPS-2');
    expect(calls[1]!.resume).toBeUndefined();
    expect(calls[1]!.prompt).toContain('A person paused this step while you worked and resumed it now. Continue the step from where you stopped');
    expect(calls[1]!.prompt).toContain('What you wrote before the pause: stopping as asked');
  });

  it('a step that reported done before the pause ends done; the next one waits before it starts', async () => {
    const seen: string[] = [];
    const w = world(async (req, w) => {
      if (req.role !== 'execute') return undefined;
      const id = /Plan step (\w+)/.exec(req.prompt)![1]!;
      seen.push(id);
      const r = await finish(req, `${id} done`);
      if (id === 'measure') w.op.pause('OPS-3', 'anna');
      return r;
    });
    w.op.intake({ key: 'OPS-3', title: 'Ops: DiskSpaceHigh on example', body: BODY }, 'ops');
    expect(await w.op.run('OPS-3')).toMatchObject({ state: 'Waiting', step: 'cause', what: 'pause' });
    expect(Object.fromEntries(w.store.getSteps('OPS-3').map((x) => [x.step, x.state]))).toMatchObject({ measure: 'done', cause: 'waiting' });
    expect(seen).toEqual(['measure']);
    await w.op.resume('OPS-3', 'anna');
    await w.op.run('OPS-3');
    expect(seen.slice(0, 2)).toEqual(['measure', 'cause']);
    expect(w.reqs.find((r) => r.prompt.includes('Plan step cause'))!.prompt).toContain('A person paused this task before this step started and resumed it now. Start the step.');
  });

  it('API: a person pauses and resumes; a token gets 403; the page and the banner show it under Needs you', async () => {
    const w = await apiWorld();
    w.op.intake({ key: 'OPS-7', title: 'Ops: DiskSpaceHigh on example', body: BODY }, 'ops');
    expect(await w.op.run('OPS-7')).toMatchObject({ state: 'AwaitingApproval', step: 'cleanup' });
    // it waits for approval: nothing runs to pause
    expect((await w.call('POST', '/api/tasks/OPS-7/pause', { cookie: w.cookie })).status).toBe(409);
    w.op.approve('OPS-7', 'cleanup', 'platform-lead', 'approved');
    w.store.setTaskState('OPS-7', 'Executing');
    expect((await w.call('POST', '/api/tasks/OPS-7/pause', { token: w.ann })).status).toBe(403);
    expect(await w.call('POST', '/api/tasks/OPS-7/pause', { cookie: w.cookie })).toMatchObject({ status: 200, json: { task: 'OPS-7', paused: true, step: 'cleanup' } });
    expect((await w.call('POST', '/api/tasks/OPS-7/pause', { cookie: w.cookie })).status).toBe(409);
    // the loop meets the pause before the approved step starts
    expect(await w.op.run('OPS-7')).toMatchObject({ state: 'Waiting', step: 'cleanup', what: 'pause' });
    const v = (await w.call('GET', '/api/tasks/OPS-7', { cookie: w.cookie })).json as { paused: { by: string; waiting: boolean }; why: { code: string; waitingOn: string; nextAction: { id: string; api: { path: string } } } };
    expect(v.paused).toMatchObject({ by: 'ann', waiting: true });
    expect(v.why).toMatchObject({ code: 'paused', waitingOn: 'person', nextAction: { id: 'resume', api: { path: '/api/tasks/OPS-7/resume' } } });
    expect((await w.call('POST', '/api/tasks/OPS-7/resume', { token: w.ann })).status).toBe(403);
    expect(await w.call('POST', '/api/tasks/OPS-7/resume', { cookie: w.cookie })).toMatchObject({ status: 202, json: { paused: false, woke: true } });
    expect(w.op.pauseState('OPS-7')).toBeUndefined();
  });
});
