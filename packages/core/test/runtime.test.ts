import { describe, expect, it } from 'vitest';
import { memState } from '../../state/test/stores.js';
import type { Decision } from '@devops-operator/policy';
import {
  AgentSdkModel, ClaudeNotConnectedError, claudeLoginError, ScriptedModel, UnderBookedLog, bookedCost, estimateCostUsd, TransitionError, canMove, gateToolCall, makeRedactor, move, runArgv, sdkEnv,
  type AgentTool, type Gate,
} from '../src/index.js';

const allow = (reason = 'ok'): Decision => ({ verdict: 'allow', reason, server: 'x' });
const refuse = (reason: string): Decision => ({ verdict: 'deny', reason, server: 'x' });
const ask = (reason: string): Decision => ({ verdict: 'ask', reason, server: 'x' });

function cliTool(ran: string[]): AgentTool {
  return {
    name: 'run',
    description: 'run one command',
    schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
    toCall: (i) => ({ server: 'aws', kind: 'cli', command: i.command! }),
    run: async (i) => { ran.push(i.command!); return { text: `ran ${i.command}` }; },
  };
}

describe('lifecycle', () => {
  const store = () => {
    const s = memState();
    s.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'red CI', state: 'New' });
    return s;
  };

  it('walks the happy path and audits every move', () => {
    const s = store();
    for (const to of ['Triaged', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying', 'Done'] as const) move(s, 'OPS-1', to, 'core', 'test');
    expect(s.getTask('OPS-1')!.state).toBe('Done');
    const moves = s.auditRows().filter((r) => r.kind === 'task.state').map((r) => (r.data as { to: string }).to);
    expect(moves).toEqual(['Triaged', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying', 'Done']);
    expect(s.verifyAudit().ok).toBe(true);
  });

  it('refuses illegal moves and leaves the state alone', () => {
    const s = store();
    expect(() => move(s, 'OPS-1', 'Executing', 'core', 'skip the plan')).toThrow(TransitionError);
    expect(s.getTask('OPS-1')!.state).toBe('New');
    expect(canMove('Done', 'Executing')).toBe(false);
    expect(canMove('Failed', 'Triaged')).toBe(false);
  });
});

describe('redaction', () => {
  const r = makeRedactor(['s3cr3t-minted-value']);
  it.each([
    ['AKI\x41ABCDEFGHIJKLMNOP', 'aws-access-key'],
    ['ghp_' + 'a'.repeat(36), 'github-token'],
    ['sk-ant-api03-' + 'x'.repeat(30), 'anthropic-key'],
    ['xoxb\x2d1234567890-abcdef', 'slack-token'],
    ['ey\x4ahbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLXZhbHVl', 'jwt'],
  ])('removes %s', (secret, name) => {
    const out = r(`before ${secret} after`);
    expect(out).not.toContain(secret);
    expect(out).toContain(`[REDACTED:${name}]`);
  });

  it('keeps labels, removes values', () => {
    expect(r('password=hunter2hunter2')).toBe('password=[REDACTED:assignment]');
    expect(r('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toBe('Authorization: Bearer [REDACTED:bearer]');
    expect(r('postgres://app:pa55word@db:5432/x')).toBe('postgres://app:[REDACTED:url-password]@db:5432/x');
  });

  it('removes known minted values, even inside other text', () => {
    expect(r('token is s3cr3t-minted-value.')).toBe('token is [REDACTED].');
  });
});

describe('run', () => {
  const redact = makeRedactor();

  it('never uses a shell: metacharacters are plain arguments', async () => {
    const out = await runArgv(['echo', 'a;', 'id', '$(id)', '|', 'cat'], { redact });
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toBe('a; id $(id) | cat');
  });

  it('passes only the base environment', async () => {
    process.env.DOP_TEST_LEAK = 'should-not-leak';
    const out = await runArgv(['env'], { redact });
    expect(out.stdout).not.toContain('DOP_TEST_LEAK');
    delete process.env.DOP_TEST_LEAK;
  });

  it('redacts and caps output, reports exit codes and missing binaries', async () => {
    const out = await runArgv(['printf', 'key AKI\x41ABCDEFGHIJKLMNOP and %s', 'x'.repeat(200)], { redact, maxBytes: 64 });
    expect(out.stdout).toContain('[REDACTED:aws-access-key]');
    expect(out.truncated).toBe(true);
    expect((await runArgv(['false'], { redact })).code).toBe(1);
    const missing = await runArgv(['/nonexistent/bin'], { redact });
    expect(missing.code).toBeNull();
    expect(missing.stderr).toContain('ENOENT');
  });
});

describe('gate', () => {
  const tools = [cliTool([])];

  it('allows only offered tools with valid input that the policy allows', () => {
    expect(gateToolCall(tools, () => allow(), 'mcp__ops__run', { command: 'aws s3 ls' })).toBeUndefined();
    expect(gateToolCall(tools, () => allow(), 'Bash', { command: 'id' })).toMatch(/not offered/);
    expect(gateToolCall(tools, () => allow(), 'mcp__ops__other', {})).toMatch(/not offered/);
    expect(gateToolCall(tools, () => allow(), 'mcp__ops__run', { command: 'x', extra: '1' })).toMatch(/unknown field/);
    expect(gateToolCall(tools, () => allow(), 'mcp__ops__run', {})).toMatch(/required/);
    expect(gateToolCall(tools, () => refuse('X tier'), 'mcp__ops__run', { command: 'aws iam delete-user' })).toBe('X tier');
    expect(gateToolCall(tools, () => ask('W1 on prod'), 'mcp__ops__run', { command: 'terraform apply' })).toMatch(/needs a human approval/);
  });

  it('sdkEnv passes only auth and routing variables', () => {
    const env = sdkEnv({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', AWS_SECRET_ACCESS_KEY: 'no', GITHUB_TOKEN: 'no' });
    expect(env).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k' });
  });
});

describe('ScriptedModel', () => {
  it('runs allowed calls and reports refused ones', async () => {
    const ran: string[] = [];
    const gate: Gate = (c) => (c.kind === 'cli' && c.command.includes('apply') ? ask('W1') : allow());
    const m = new ScriptedModel({
      agent: () => ({ calls: [{ tool: 'run', input: { command: 'terraform plan' } }, { tool: 'run', input: { command: 'terraform apply' } }], text: 'done' }),
    });
    const res = await m.agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools: [cliTool(ran)], gate });
    expect(ran).toEqual(['terraform plan']);
    expect(res.denied).toEqual([{ tool: 'run', reason: 'W1' }]);
  });
});

describe('AgentSdkModel (fake SDK)', () => {
  /** A fake SDK that "calls" one tool through the same three gates as the real one, then returns a result. */
  function fakeSdk(toolName: string, input: Record<string, unknown>, log: string[]) {
    return {
      tool: (name: string, _d: string, _s: unknown, handler: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => ({ name, handler }),
      createSdkMcpServer: (o: { tools: { name: string; handler: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }[] }) => o,
      query: ({ options }: { options: Record<string, any> }) => (async function* () {
        log.push(`tools=${JSON.stringify(options.tools)} settings=${JSON.stringify(options.settingSources)}`);
        const hook = options.hooks.PreToolUse[0].hooks[0];
        const h = await hook({ tool_name: toolName, tool_input: input });
        if (h.hookSpecificOutput?.permissionDecision === 'deny') log.push('hook denied');
        const p = await options.canUseTool(toolName, input);
        if (p.behavior === 'deny') log.push('canUseTool denied');
        const server = options.mcpServers.ops;
        const t = server.tools.find((x: { name: string }) => `mcp__ops__${x.name}` === toolName);
        if (t) log.push((await t.handler(input)).content[0]!.text);
        yield { type: 'result', subtype: 'success', result: 'finished', total_cost_usd: 0.02, num_turns: 2, session_id: 's1' };
      })(),
    };
  }

  it('turns off built-in tools and settings, and every gate refuses a denied call', async () => {
    const log: string[] = [];
    const ran: string[] = [];
    const m = new AgentSdkModel({ sdk: fakeSdk('mcp__ops__run', { command: 'aws iam delete-user' }, log) as never });
    const res = await m.agent({ role: 'execute', model: 'claude-sonnet-5-5', system: '', prompt: 'p', tools: [cliTool(ran)], gate: () => refuse('X tier') });
    expect(log[0]).toBe('tools=[] settings=[]');
    expect(log).toContain('hook denied');
    expect(log).toContain('canUseTool denied');
    expect(log).toContain('refused: X tier');
    expect(ran).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.denied).toEqual([{ tool: 'run', reason: 'X tier' }]);
    expect(res.usage.costUsd).toBe(0.02);
  });

  it('runs an allowed call once', async () => {
    const log: string[] = [];
    const ran: string[] = [];
    const m = new AgentSdkModel({ sdk: fakeSdk('mcp__ops__run', { command: 'aws s3 ls' }, log) as never });
    const res = await m.agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools: [cliTool(ran)], gate: () => allow() });
    expect(ran).toEqual(['aws s3 ls']);
    expect(res.denied).toEqual([]);
    expect(res.sessionId).toBe('s1');
  });
});

describe('AgentSdkModel without a Claude sign-in (owner 2026-12-31: never "internal error")', () => {
  /** A fake SDK that throws as the real one does when Claude Code has no sign-in, after its error result. */
  const loginSdk = (o: { throwIt?: boolean; text?: string } = {}) => ({
    tool: () => ({}),
    createSdkMcpServer: () => ({}),
    query: () => (async function* () {
      const text = o.text ?? 'Not logged in · Please run /login';
      yield { type: 'result', subtype: 'success', is_error: true, result: text };
      if (o.throwIt !== false) throw new Error(`Claude Code returned an error result: ${text}`);
    })(),
  });
  const req = { role: 'learn', model: 'claude-opus-5-6', system: 's', prompt: 'p', schema: { type: 'object' } } as const;

  it('a structured call and a step say Claude is not connected in this profile, with the link, and tell the state', async () => {
    const seen: (string | undefined)[] = [];
    const m = new AgentSdkModel({ sdk: loginSdk() as never, onSignIn: (e) => seen.push(e?.reason) });
    const e = await m.structured(req as never).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ClaudeNotConnectedError);
    expect(e).toMatchObject({ code: 'claude-not-connected', reason: 'missing', link: '#connections/add/other/claude', message: expect.stringMatching(/^Claude is not connected in this profile/) });
    const a = await m.agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools: [], gate: () => allow() }).catch((x: unknown) => x);
    expect(a).toBeInstanceOf(ClaudeNotConnectedError);
    // the result alone (no throw after it) means the same
    const b = await new AgentSdkModel({ sdk: loginSdk({ throwIt: false }) as never }).agent({ role: 'execute', model: 'm', system: '', prompt: 'p', tools: [], gate: () => allow() }).catch((x: unknown) => x);
    expect(b).toBeInstanceOf(ClaudeNotConnectedError);
    expect(seen).toEqual(['missing', 'missing']);
  });

  it('a refused token is "connect again"; other errors stay what they were', async () => {
    const r = await new AgentSdkModel({ sdk: loginSdk({ text: 'OAuth token has expired' }) as never }).structured(req as never).catch((x: unknown) => x);
    expect(r).toMatchObject({ reason: 'refused', message: expect.stringMatching(/refused the sign-in of this profile.*connect Claude again/) });
    const other = await new AgentSdkModel({ sdk: loginSdk({ text: 'Reached maximum budget ($0.5)' }) as never }).structured(req as never).catch((x: unknown) => x);
    expect(other).not.toBeInstanceOf(ClaudeNotConnectedError);
    expect(claudeLoginError('Not logged in · Please run /login')?.reason).toBe('missing');
    expect(claudeLoginError('the deploy has 401 pods')).toBeUndefined();
  });
});

describe('AgentSdkModel cost guard', () => {
  /** A fake SDK whose structured call ends with the given result fields. */
  function resultSdk(extra: Record<string, unknown>) {
    return {
      tool: () => ({}),
      createSdkMcpServer: () => ({}),
      query: () => (async function* () {
        yield { type: 'result', subtype: 'success', structured_output: { ok: true }, ...extra };
      })(),
    };
  }
  const req = { role: 'learn', model: 'claude-opus-5-6', system: 's', prompt: 'p', schema: { type: 'object' } } as const;
  const usage = { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 12159, cache_creation_input_tokens: 17246, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 17246 } };

  it('prices opus-5-6 tokens like the SDK does', () => {
    // The SDK reported $0.1404878 for exactly these tokens.
    expect(estimateCostUsd('claude-opus-5-6', usage)).toBeCloseTo(0.1404878, 7);
  });

  it('books an estimate when the SDK reports no cost for a call that used tokens', async () => {
    for (const cost of [undefined, 0]) {
      const m = new AgentSdkModel({ sdk: resultSdk({ total_cost_usd: cost, usage }) as never });
      const r = await m.structured(req as never);
      expect(r.usage.costUsd).toBeGreaterThan(0.14);
    }
  });

  it('keeps the SDK cost when it has one, and $0 when no tokens were used', async () => {
    const m = new AgentSdkModel({ sdk: resultSdk({ total_cost_usd: 0.5, usage }) as never });
    expect((await m.structured(req as never)).usage.costUsd).toBe(0.5);
    const z = new AgentSdkModel({ sdk: resultSdk({ total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }) as never });
    expect((await z.structured(req as never)).usage.costUsd).toBe(0);
  });

  it('prices an unknown model like the dearest known one, and cache writes of unknown lifetime at the 1 h rate', () => {
    const u = { input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 };
    expect(estimateCostUsd('claude-new-9', u)).toBe(estimateCostUsd('claude-opus-5-6', u));
    expect(estimateCostUsd('claude-opus-5-6', u)).toBe(12);
    expect(estimateCostUsd('us.anthropic.claude-haiku-5-5', { output_tokens: 1_000_000 })).toBe(0.5);
  });

  it('books the list price when the SDK books half of it, and says so', async () => {
    const warned: string[] = [];
    const m = new AgentSdkModel({ sdk: resultSdk({ total_cost_usd: 0.1404878 / 2, usage }) as never, warn: (l) => warned.push(l) });
    expect((await m.structured(req as never)).usage.costUsd).toBeCloseTo(0.1404878, 7);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/claude-opus-5-6 \$0\.0702439 \(list \$0\.1404878\)/);
  });

  it('says an under-booking once per model per UTC day, then only a count for the day', async () => {
    const warned: string[] = [];
    let now = new Date('2026-12-30T08:00:00Z');
    const m = new AgentSdkModel({ sdk: resultSdk({ total_cost_usd: 0.1404878 / 2, usage }) as never, warn: (l) => warned.push(l), now: () => now });
    for (let i = 0; i < 5; i++) expect((await m.structured(req as never)).usage.costUsd).toBeCloseTo(0.1404878, 7);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/claude-opus-5-6 \$0\.0702439 \(list \$0\.1404878\); booking the list price/);
    now = new Date('2026-12-30T23:59:59Z');
    await m.structured(req as never);
    expect(warned).toHaveLength(1);
    // next UTC day: the count of the day before, then the full line again
    now = new Date('2026-12-31T00:00:01Z');
    expect((await m.structured(req as never)).usage.costUsd).toBeCloseTo(0.1404878, 7);
    expect(warned.slice(1)).toEqual([
      'model cost: 5 more calls of claude-opus-5-6 under-booked on 2026-12-30; each booked at the list price',
      expect.stringMatching(/^model cost: the SDK booked claude-opus-5-6 .*once per model per UTC day/),
    ]);
  });

  it('counts each model on its own and says a new model at once', () => {
    const out: string[] = [];
    const log = new UnderBookedLog((l) => out.push(l), () => new Date('2026-12-30T12:00:00Z'));
    const opus = { model: 'claude-opus-5-6', sdk: 1, est: 2 };
    const haiku = { model: 'claude-haiku-5-5', sdk: 0.1, est: 0.2 };
    log.note([opus]); log.note([opus]); log.note([opus, haiku]); log.note([]);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatch(/booked claude-haiku-5-5 \$0\.1 \(list \$0\.2\)/);
    expect(out[1]).not.toMatch(/opus/);
    log.flush();
    expect(out.slice(2)).toEqual(['model cost: 2 more calls of claude-opus-5-6 under-booked on 2026-12-30; each booked at the list price']);
    log.flush();
    expect(out).toHaveLength(3);
  });

  it('prices each model of modelUsage on its own and names the one that answered', () => {
    const mu = (costUSD: number, o: Record<string, number>) => ({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD, ...o });
    // asked for opus-5-6, sonnet-5-5 answered: its own (lower) price is right, no warning
    const warned: string[] = [];
    const s = bookedCost({ type: 'result', subtype: 'success', total_cost_usd: 4, modelUsage: { 'claude-sonnet-5-5': mu(4, { outputTokens: 400_000 }) } }, 'claude-opus-5-6', (l) => warned.push(l));
    expect(s).toEqual({ costUsd: 4, model: 'claude-sonnet-5-5' });
    expect(warned).toEqual([]);
    // haiku booked above list stays as booked; opus booked at half gets its list price
    const two = bookedCost({ type: 'result', subtype: 'success', modelUsage: {
      'claude-haiku-5-5': mu(0.65, { outputTokens: 1_000_000 }),
      'claude-opus-5-6': mu(10, { outputTokens: 1_000_000 }),
    } }, 'claude-opus-5-6');
    expect(two).toEqual({ costUsd: 20.65, model: 'claude-opus-5-6' });
  });
});
