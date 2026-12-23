import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Broker, BrokerError, KeyringError, Operator, ScriptedModel, SocketKeyring, makeRedactor, type KeyringPort, type Minter } from '../src/index.js';

const T0 = Date.UTC(2026, 11, 4, 9);
const ROOT = 'AKI\x41ROOTSOURCEKEY0001';
const MINTED = 'minted-session-secret-xyz';

/** The examples, with aws-prod also granted to the terraform agent so the W1 mint rule can be tested. */
function catalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'agents/terraform-specialist.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('credentials: [aws-nonprod, gh-app]', 'credentials: [aws-nonprod, gh-app, aws-prod, gcp-staging, atlassian-bot]'));
  return loadCatalogue(dir);
}

function world(opts: { locked?: boolean } = {}) {
  const clock = { t: T0 };
  const store = new SqliteStateStore(':memory:', { now: () => clock.t });
  const gets: string[] = [];
  const keyring: KeyringPort = {
    async get(ws, item, task) {
      gets.push(`${ws}/${item}@${task}`);
      if (opts.locked) throw new KeyringError('locked', 'locked');
      return ROOT;
    },
  };
  const revoked: { lease: number; secret?: string }[] = [];
  let failRevoke = false;
  const aws: Minter = {
    type: 'aws-sts',
    async mint(ctx) {
      const root = await ctx.root();
      expect(root).toBe(ROOT);
      return { env: { AWS_ACCESS_KEY_ID: 'ASIAMINTED', AWS_SECRET_ACCESS_KEY: MINTED }, secrets: [MINTED], expiresAt: ctx.now() + 3_600_000, revoke: { session: ctx.task }, revokeSecret: 'revoke-only-secret-1' };
    },
    async revoke(l, secret) {
      if (failRevoke) throw new Error(`AccessDenied for ${MINTED}`);
      revoked.push({ lease: l.id, ...(secret ? { secret } : {}) });
      return `inline deny for session ${(l.revoke as { session: string }).session}`;
    },
  };
  const redact = makeRedactor();
  const cat = catalogue();
  const broker = new Broker({ store, catalogue: cat, workspace: 'acme', keyring, minters: [aws], redact, now: () => clock.t });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing', playbook: 'p6-terraform-change', env: 'staging' });
  return { clock, store, broker, gets, revoked, redact, cat, setFail: (v: boolean) => { failRevoke = v; } };
}

describe('credential broker', () => {
  it('mints a granted credential of its own workspace, redacts every value and keeps none in the audit', async () => {
    const { store, broker, gets, redact } = world();
    const m = await broker.mint('PLAT-1', 'aws-nonprod', 'plan');
    expect(m.env).toMatchObject({ AWS_SECRET_ACCESS_KEY: MINTED });
    expect(gets).toEqual(['acme/aws-source@PLAT-1']);
    expect(store.listLeases({ task: 'PLAT-1', status: 'active' })).toMatchObject([{ credential: 'aws-nonprod', type: 'aws-sts', revoke: { session: 'PLAT-1' } }]);
    expect(redact(`key ${ROOT} session ${MINTED} rv revoke-only-secret-1`)).toBe('key [REDACTED] session [REDACTED] rv [REDACTED]');
    const audit = store.exportAudit();
    expect(audit).toContain('cred.minted');
    for (const v of [ROOT, MINTED, 'revoke-only-secret-1', 'ASIAMINTED']) expect(audit).not.toContain(v);
  });

  it('refuses what crosses a line: other workspace, core-only, not granted, W1 without approval, a stopped workspace', async () => {
    const { store, broker, gets } = world();
    const refused = async (name: string, re: RegExp) => {
      const e = await broker.mint('PLAT-1', name, 'plan').catch((x) => x);
      expect(e).toBeInstanceOf(BrokerError);
      expect(e.message).toMatch(re);
    };
    await refused('gcp-staging', /no credential gcp-staging in workspace acme/); // Globex's, even though granted by name
    await refused('atlassian-bot', /held by core only/);
    await refused('ssh-bastion', /not granted/);
    await refused('aws-prod', /needs step plan approved/);
    store.upsertTask({ key: 'GLX-1', workspace: 'globex', title: 't', state: 'Executing', playbook: 'p6-terraform-change' });
    await expect(broker.mint('GLX-1', 'aws-nonprod', 'plan')).rejects.toThrow(/belongs to workspace globex/);
    store.addDeny('workspace:acme', 'kill switch');
    await refused('aws-nonprod', /stopped: kill switch/);
    expect(gets).toEqual([]); // nothing was read from the keychain for any refusal
    expect(store.auditRows().filter((r) => r.kind === 'cred.refused').length).toBe(6);
    expect(store.listLeases().length).toBe(0);
  });

  it('a W1 credential mints once its step is approved', async () => {
    const { store, broker } = world();
    const plan = store.addPlan('PLAT-1', [{ id: 'apply', do: 'terraform apply', tier: 'W1' }]);
    store.setStep({ task: 'PLAT-1', step: 'apply', planVersion: plan.version, tier: 'W1', state: 'awaiting-approval' });
    store.approve({ task: 'PLAT-1', step: 'apply', planVersion: plan.version, decision: 'approved', by: 'platform-lead' });
    await expect(broker.mint('PLAT-1', 'aws-prod', 'apply')).resolves.toMatchObject({ secrets: [MINTED] });
  });

  it('a locked keychain fails closed and leaves no lease', async () => {
    const { store, broker } = world({ locked: true });
    await expect(broker.mint('PLAT-1', 'aws-nonprod', 'plan')).rejects.toMatchObject({ code: 'locked' });
    expect(store.listLeases().length).toBe(0);
    expect(store.auditRows().map((r) => r.kind)).toContain('cred.failed');
  });

  it('revokes at the end once, records failures and expiry, never throws', async () => {
    const { clock, store, broker, revoked, setFail } = world();
    await broker.mint('PLAT-1', 'aws-nonprod', 'plan');
    const ls = await broker.revokeTask('PLAT-1');
    expect(ls).toMatchObject([{ status: 'revoked', note: 'task ended; inline deny for session PLAT-1' }]);
    expect(revoked).toEqual([{ lease: ls[0]!.id, secret: 'revoke-only-secret-1' }]);
    await broker.revokeTask('PLAT-1');
    expect(revoked.length).toBe(1);

    await broker.mint('PLAT-1', 'aws-nonprod', 'plan');
    setFail(true);
    const failed = (await broker.revokeTask('PLAT-1')).at(-1)!;
    expect(failed.status).toBe('revoke-failed');
    expect(failed.note).not.toContain(MINTED);

    setFail(false);
    await broker.mint('PLAT-1', 'aws-nonprod', 'plan');
    clock.t += 2 * 3_600_000;
    expect((await broker.revokeWorkspace('startup')).valueOf()).toBe(1);
    expect(store.listLeases().at(-1)!.status).toBe('expired');
    expect(store.exportAudit()).not.toContain(MINTED);
  });

  it('the operator revokes a task’s credentials when it ends', async () => {
    const { store, broker, cat } = world();
    const model = new ScriptedModel({
      structured: {
        triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
        plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'r' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
    });
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', broker, now: () => T0, runner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
    op.intake({ key: 'PLAT-2', title: 'resize', requester: 'dana' });
    await op.run('PLAT-2');
    await broker.mint('PLAT-2', 'aws-nonprod', 'plan');
    op.approve('PLAT-2', 'apply', 'platform-lead', 'approved');
    expect(await op.run('PLAT-2')).toMatchObject({ state: 'Done' });
    expect(store.listLeases({ task: 'PLAT-2' })).toMatchObject([{ status: 'revoked', note: expect.stringContaining('task Done') }]);
  });

  it('the kill switch stops running tasks and revokes what waiting ones still hold', async () => {
    const { store, broker, cat, revoked } = world();
    const model = new ScriptedModel({
      structured: {
        triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
        plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'r' }),
        report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
      },
    });
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', broker, now: () => T0, runner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
    op.intake({ key: 'PLAT-3', title: 'resize', requester: 'dana' });
    expect(await op.run('PLAT-3')).toMatchObject({ state: 'AwaitingApproval' });
    await broker.mint('PLAT-3', 'aws-nonprod', 'plan');   // minted for the plan step; the task now waits for a person
    await broker.mint('PLAT-1', 'aws-nonprod', 'plan');   // PLAT-1 is Executing
    const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-kill-')), 'tokens.json'));
    const lead = tokens.add('platform-lead');
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, pollMs: 20 });
    const { port } = await api.listen(0);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/kill`, { method: 'POST', headers: { Authorization: `Bearer ${lead}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true, reason: 'incident' }) });
      expect(r.status).toBe(200);
    } finally { await api.close(); }
    expect(store.getTask('PLAT-1')!.state).toBe('Failed');
    expect(store.getTask('PLAT-3')!.state).toBe('AwaitingApproval');
    expect(store.listLeases({ workspace: 'acme', status: 'active' })).toEqual([]);
    expect(revoked).toHaveLength(2);
    expect(store.exportAudit()).toContain('kill.revoked');
    await expect(broker.mint('PLAT-3', 'aws-nonprod', 'plan')).rejects.toThrow(/kill switch|incident/);
  });
});

const PEM = '-----BEGIN RSA PRIVATE\x20KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n';

describe('socket keyring client', () => {
  it('speaks JSON lines to the bridge and maps its errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-kr-'));
    const path = join(dir, 'k.sock');
    const seen: unknown[] = [];
    const srv = createServer((c) => {
      c.on('data', (d) => {
        const r = JSON.parse(d.toString().trim());
        seen.push(r);
        const value = r.item === 'ok' ? 'v-123456' : r.item === 'pem' ? `base64:${Buffer.from(PEM).toString('base64')}` : undefined;
        c.write(JSON.stringify(value ? { ok: true, value } : { ok: false, error: r.item }) + '\n');
      });
    });
    await new Promise<void>((res) => srv.listen(path, res));
    const k = new SocketKeyring(path);
    expect(await k.get('acme', 'ok', 'PLAT-1')).toBe('v-123456');
    expect(await k.get('acme', 'pem', 'PLAT-1')).toBe(PEM);   // macOS keeps a multi-line key as base64: on one line
    await expect(k.get('acme', 'locked', 'PLAT-1')).rejects.toMatchObject({ code: 'locked' });
    await expect(k.get('acme', 'not-allowed', 'PLAT-1')).rejects.toMatchObject({ code: 'not-allowed' });
    expect(seen[0]).toEqual({ op: 'get', workspace: 'acme', item: 'ok', task: 'PLAT-1' });
    srv.close();
    await expect(new SocketKeyring(join(dir, 'none.sock')).get('acme', 'ok', 'X')).rejects.toMatchObject({ code: 'unavailable' });
  });
});
