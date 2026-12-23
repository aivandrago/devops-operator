import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Broker, Daemon, Operator, ScriptedModel, credentialHealth, makeRedactor, type Minter, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const SSO = 'Error when retrieving token from sso: Token has expired and refresh failed';

/** A terraform task whose plan step fails with an expired SSO session until `fixed` is set. */
function world() {
  const store = new SqliteStateStore(':memory:');
  const state = { fixed: false, calls: 0 };
  const runner: Runner = async () => {
    state.calls++;
    return state.fixed
      ? { code: 0, signal: null, stdout: 'Plan: 0 to add, 1 to change, 0 to destroy.', stderr: '', truncated: false, timedOut: false, ms: 3 }
      : { code: 254, signal: null, stdout: '', stderr: SSO, truncated: false, timedOut: false, ms: 3 };
  };
  const script: Script = {
    structured: {
      triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: (req) => (req.prompt.includes('Plan step plan')
      ? { calls: [0, 1, 2].map(() => ({ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } })), text: 'planned' }
      : { calls: [], text: 'ok' }),
    costUsd: 0.01,
  };
  const op = new Operator({ store, catalogue: loadCatalogue(EXAMPLES), model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'test' });
  return { store, op, state };
}

describe('retry a blocked step', () => {
  it('after the fix the same step runs again, once, and the task goes on', async () => {
    const { store, op, state } = world();
    op.intake({ key: 'PLAT-21', title: 'Resize', requester: 'dana' });
    expect((await op.run('PLAT-21')).state).toBe('Blocked');
    expect(state.calls).toBe(2);

    // what a person reads first
    const e = op.errors('PLAT-21');
    expect(e.steps).toHaveLength(1);
    expect(e.steps[0]).toMatchObject({ step: 'plan', diagnosis: { cause: 'expired-session', system: 'aws-sso' } });
    expect(e.steps[0]!.failures).toHaveLength(2);
    expect(e.commands).toHaveLength(2);
    expect(e.commands[0]).toMatchObject({ code: 254, cause: 'expired-session', argv: ['terraform', 'plan', '-out=tf.plan'] });

    // retrying before the fix blocks again with the same cause; nothing else ran
    await expect(op.retry('PLAT-21', 'dana', 'nope')).rejects.toThrow('no step nope');
    state.fixed = true;
    const out = await op.retry('PLAT-21', 'dana');
    expect(out.state).not.toBe('Blocked');
    expect(store.getSteps('PLAT-21').find((s) => s.step === 'plan')!.state).toBe('done');
    expect(state.calls).toBe(5); // 2 before, 3 now
    const retry = store.auditRows(0, 10_000).filter((r) => r.kind === 'step.retry');
    expect(retry).toHaveLength(1);
    expect(retry[0]).toMatchObject({ actor: 'dana', data: { step: 'plan', cause: 'expired-session' } });
    expect(op.errors('PLAT-21').retries).toEqual([expect.objectContaining({ by: 'dana', step: 'plan' })]);

    // a done step is never reopened, and a task that is not blocked has nothing to retry
    expect(store.reopenStep(`PLAT-21#${store.getPlan('PLAT-21')!.version}#plan`)).toBe(false);
    await expect(op.retry('PLAT-21', 'dana')).rejects.toThrow('only a blocked task');
  });
});

describe('credential health probes', () => {
  function brokerWorld(expired: { aws: boolean }) {
    const store = new SqliteStateStore(':memory:');
    const revoked: string[] = [];
    const aws: Minter = {
      type: 'aws-sts',
      async mint(ctx) {
        await ctx.root();
        if (expired.aws) throw new Error('An error occurred (ExpiredToken) when calling the AssumeRole operation: The security token included in the request is expired');
        return { env: { AWS_SESSION_TOKEN: 'probe-session-secret' }, secrets: ['probe-session-secret'], expiresAt: Date.now() + 3600_000, revoke: { session: ctx.task } };
      },
      async revoke(lease) { revoked.push(lease.credential); },
    };
    const kube: Minter = {
      type: 'kubeconfig',
      async mint(ctx) { const a = await ctx.dependency('aws-nonprod'); return { files: { kube: 'cfg' }, secrets: a.secrets, expiresAt: a.expiresAt }; },
    };
    const gh: Minter = { type: 'github-app', async mint() { return { env: { GH_TOKEN: 'ghs_probe' }, secrets: ['ghs_probe'], expiresAt: Date.now() + 3600_000 }; } };
    const broker = new Broker({ store, catalogue: loadCatalogue(EXAMPLES), workspace: 'acme', keyring: { get: async () => 'ROOTSECRETVALUE0001' }, minters: [aws, kube, gh], redact: makeRedactor() });
    return { store, broker, revoked };
  }

  it('test-mints each credential and revokes at once; W1 and unknown types read the root only', async () => {
    const { store, broker, revoked } = brokerWorld({ aws: false });
    const r = Object.fromEntries((await broker.probeAll()).map((p) => [p.credential, p]));
    expect(r['aws-nonprod']).toMatchObject({ ok: true, checked: 'mint' });
    expect(r['eks-staging']).toMatchObject({ ok: true, checked: 'mint' });
    expect(r['gh-app']).toMatchObject({ ok: true, checked: 'mint' });
    expect(r['aws-prod']).toMatchObject({ ok: true, checked: 'root' });
    expect(r['ssh-bastion']).toMatchObject({ ok: true, checked: 'root' });
    expect(r['gcp-staging']).toBeUndefined(); // another workspace
    expect(store.listLeases({ status: 'active' })).toHaveLength(0);
    expect(revoked).toContain('aws-nonprod');
    const text = JSON.stringify(store.auditRows(0, 10_000));
    expect(text).not.toContain('probe-session-secret');
    expect(text).not.toContain('ROOTSECRETVALUE0001');
    expect(credentialHealth(store, 'acme').map((p) => p.credential)).toEqual(['atlassian-bot', 'aws-nonprod', 'aws-prod', 'eks-staging', 'gh-app', 'ssh-bastion']);
    // a credential deleted since keeps its probes in the audit but is not listed
    expect(credentialHealth(store, 'acme', (n) => n !== 'aws-prod').map((p) => p.credential)).toEqual(['atlassian-bot', 'aws-nonprod', 'eks-staging', 'gh-app', 'ssh-bastion']);
  });

  it('an expired root shows in Health with the cause and the fix, and so do credentials riding on it', async () => {
    const { store, broker } = brokerWorld({ aws: true });
    await broker.probeAll();
    const h = Object.fromEntries(credentialHealth(store, 'acme').map((p) => [p.credential, p]));
    expect(h['aws-nonprod']).toMatchObject({ ok: false, checked: 'mint', cause: 'expired-session' });
    expect(h['aws-nonprod']!.fix).toBeTruthy();
    expect(h['eks-staging']).toMatchObject({ ok: false, cause: 'expired-session' });
    expect(h['gh-app']).toMatchObject({ ok: true });
  });

  it('the daemon probes on its own schedule, not every tick', async () => {
    const clock = { t: 0 };
    let n = 0;
    const store = new SqliteStateStore(':memory:');
    const d = new Daemon({ operator: {} as never, store, now: () => clock.t, probes: { everyMs: 60_000, broker: { probeAll: async () => { n++; return [{ credential: 'x', ok: false, checked: 'mint', at: 0, ms: 1, error: 'expired' }]; } } } });
    expect((await d.tick()).probes).toHaveLength(1);
    clock.t = 30_000;
    expect((await d.tick()).probes).toBeUndefined();
    clock.t = 61_000;
    await d.tick();
    expect(n).toBe(2);
  });
});
