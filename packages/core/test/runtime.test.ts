import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import type { Decision } from '@devops-operator/policy';
import {
  AgentSdkModel, ScriptedModel, TransitionError, canMove, gateToolCall, makeRedactor, move, runArgv, sdkEnv,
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
    const s = new SqliteStateStore(':memory:');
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
