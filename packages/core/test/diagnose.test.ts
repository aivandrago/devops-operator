import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { loadCatalogue } from '@devops-operator/resources';
import { join } from 'node:path';
import { Operator, ScriptedModel, diagnose, routeWarning, sdkEnv, tail, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('diagnose: why a command failed', () => {
  it('finds an expired session per system', () => {
    expect(diagnose('Error loading SSO Token: The SSO session associated with this profile has expired or is otherwise invalid.')).toMatchObject({ cause: 'expired-session', system: 'aws-sso' });
    expect(diagnose('An error occurred (ExpiredToken) when calling the DescribeInstances operation: The security token included in the request is expired')).toMatchObject({ cause: 'expired-session', system: 'aws' });
    expect(diagnose('ERROR: (gcloud.compute.instances.list) There was a problem refreshing your current auth tokens: Reauthentication required.')).toMatchObject({ cause: 'expired-session', system: 'gcp' });
    expect(diagnose('error: You must be logged in to the server (Unauthorized)')).toMatchObject({ cause: 'expired-session', system: 'kubernetes' });
    expect(diagnose('HTTP 401: Bad credentials (https://api.github.com/repos/acme/infra)')).toMatchObject({ cause: 'expired-session', system: 'github' });
  });

  it('extracts the missing permission, the resource and the role', () => {
    const d = diagnose('An error occurred (UnauthorizedOperation) when calling the DescribeInstances operation: User: arn:aws:sts::111111111111:assumed-role/devops-operator-nonprod/PLAT-7 is not authorized to perform: ec2:DescribeInstances on resource: arn:aws:ec2:eu-west-1:111111111111:instance/* because no identity-based policy allows the ec2:DescribeInstances action')!;
    expect(d).toMatchObject({ cause: 'missing-permission', system: 'aws', action: 'ec2:DescribeInstances', resource: 'arn:aws:ec2:eu-west-1:111111111111:instance/*' });
    expect(d.fix).toContain('`devops-operator-nonprod`');
    expect(diagnose("ERROR: (gcloud.compute.instances.list) PERMISSION_DENIED: Permission 'compute.instances.list' denied on resource 'projects/globex-stg'")).toMatchObject({ cause: 'missing-permission', system: 'gcp', action: 'compute.instances.list', resource: 'projects/globex-stg' });
    expect(diagnose('Error from server (Forbidden): pods is forbidden: User "devops-operator" cannot list resource "pods" in API group "" in the namespace "payments"')).toMatchObject({ cause: 'missing-permission', system: 'kubernetes', action: 'list pods', resource: 'namespace payments' });
    expect(diagnose('HTTP 403: Resource not accessible by integration')).toMatchObject({ cause: 'missing-permission', system: 'github' });
  });

  it('knows the rest and leaves unknown errors to the agent', () => {
    expect(diagnose('An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded')?.cause).toBe('throttled');
    expect(diagnose('Could not connect to the endpoint URL: "https://ec2.eu-west-1.amazonaws.com/"')?.cause).toBe('network');
    expect(diagnose('Error: Unsupported argument; An argument named "foo" is not expected here.')).toBeUndefined();
  });

  it('keeps the tail of long output', () => {
    const t = tail(`${'x'.repeat(5000)}\nlast line`, 100);
    expect(t.length).toBeLessThanOrEqual(101);
    expect(t.endsWith('last line')).toBe(true);
  });
});

describe('the loop guard', () => {
  function run(stderr: string, calls = 6) {
    const store = new SqliteStateStore(':memory:');
    let n = 0;
    const runner: Runner = async () => { n++; return { code: 254, signal: null, stdout: '', stderr, truncated: false, timedOut: false, ms: 3 }; };
    const script: Script = {
      structured: {
        triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
        plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
      // the agent keeps retrying the same command
      agent: (req) => (req.prompt.includes('Plan step plan')
        ? { calls: Array.from({ length: calls }, () => ({ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } })), text: 'could not fix it' }
        : { calls: [], text: 'ok' }),
      costUsd: 0.01,
    };
    const op = new Operator({ store, catalogue: loadCatalogue(EXAMPLES), model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'test' });
    return { store, op, ran: () => n };
  }

  it('stops at the second expired session and blocks with the fix, posted once', async () => {
    const { store, op, ran } = run('Error when retrieving token from sso: Token has expired and refresh failed');
    op.intake({ key: 'PLAT-9', title: 'Resize', requester: 'dana' });
    const out = await op.run('PLAT-9');
    expect(out.state).toBe('Blocked');
    expect((out as { reason: string }).reason).toContain('expired session (aws-sso)');
    expect((out as { reason: string }).reason).toContain('aws sso login');
    expect(ran()).toBe(2); // not 6: the agent is stopped
    const diag = store.auditRows(0, 1000).filter((r) => r.kind === 'step.diagnosis');
    expect(diag).toHaveLength(1);
    expect((diag[0]!.data as { evidence: unknown[] }).evidence).toHaveLength(2);
    const runs = store.auditRows(0, 1000).filter((r) => r.kind === 'run');
    expect((runs[0]!.data as { error: string; cause: string }).cause).toBe('expired-session');
    expect(store.getSteps('PLAT-9').find((s) => s.step === 'plan')!.state).toBe('failed');
  });

  it('an unknown error is left to the agent', async () => {
    const { op, ran } = run('Error: Unsupported argument', 4);
    op.intake({ key: 'PLAT-10', title: 'Resize', requester: 'dana' });
    await op.run('PLAT-10');
    expect(ran()).toBe(4);
  });
});

describe('Claude route', () => {
  const env = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: 'k', AWS_REGION: 'eu-west-1' };
  it('passes only the chosen route\'s credentials', () => {
    expect(sdkEnv(env, 'subscription')).toEqual({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'o' });
    expect(sdkEnv(env, 'api')).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k' });
    expect(sdkEnv(env)).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: 'k' });
  });
  it('warns when another route has credentials too', () => {
    expect(routeWarning('subscription', env)).toContain('an API key bills per token');
    expect(routeWarning('subscription', { CLAUDE_CODE_OAUTH_TOKEN: 'o' })).toBeUndefined();
  });
});
