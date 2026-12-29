/**
 * Worker sessions (SPEC §5.13): the screen of each worker. Redacted before it is stored and before it is streamed,
 * capped without losing commands or exit codes, in order, resumable from a seq, kept for keepDays; both the agent's
 * tool calls and the commands core runs itself are on it.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { ClusterError, STATE_SCHEMA, SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, Broker, Daemon, Operator, ScriptedModel, SessionLog, WorkerPool, makeRedactor, plainText,
  type ContainerSpec, type DockerPort, type ExecRequest, type KeyringPort, type Minter, type Script, type Broker as BrokerT,
} from '../src/index.js';
import { ShellDocker } from './shell-docker.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const T0 = Date.parse('2026-12-18T09:00:00Z');
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEYAB';
const GH_TOKEN = 'ghs\x5fTASKTOKEN0123456789abcdefghijklmnopq';
const MINTED = 'mintedVALUE-4f9a1c77e2b04d0b9d6a';
const KEY_BLOCK = '-----BEGIN RSA PRIVATE\x20KEY-----\nMIIEowIBAAKCAQEAsecretkeymaterial0123456789\nabcdefghijklmnop\n-----END RSA PRIVATE KEY-----\n';

function log(o: { maxTaskBytes?: number; keepDays?: number; now?: () => number } = {}) {
  const clock = { t: T0 };
  const now = o.now ?? (() => clock.t);
  const store = new SqliteStateStore(':memory:', { now });
  const redact = makeRedactor([MINTED]);
  const s = new SessionLog({ store, workspace: 'acme', redact, now, flushMs: 5, ...(o.maxTaskBytes ? { maxTaskBytes: o.maxTaskBytes } : {}), ...(o.keepDays ? { keepDays: () => o.keepDays } : {}) });
  return { store, s, clock, redact };
}
const all = (store: SqliteStateStore, task = 'PLAT-1') => store.sessionEvents(task, { limit: 10_000 });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('session log: redacted before it is stored', () => {
  it('a secret split over chunks, an env value, a private key block over chunks and ANSI never reach the store', async () => {
    const { store, s } = log();
    s.stepStart('PLAT-1', 'plan', { by: 'agent', agent: 'terraform-specialist', model: 'claude-sonnet-5-5', does: 'plan it' });
    const c = s.command('PLAT-1', 'plan', { argv: ['sh', '-c', 'echo $TOKEN'], by: 'agent' });
    c.hide(['envvalue-not-a-pattern-123']);
    c.out('stdout', Buffer.from('token: mintedVALUE-4f9a'));      // the known value, split in two chunks
    c.out('stdout', Buffer.from('1c77e2b04d0b9d6a\nenv=envvalue-'));
    c.out('stdout', Buffer.from('not-a-pattern-123\n\x1b[31mred\x1b[0m done\n'));
    c.out('stderr', Buffer.from(KEY_BLOCK.slice(0, 50)));
    await wait(30);                                                // a flush happens while the key block is open
    c.out('stderr', Buffer.from(KEY_BLOCK.slice(50)));
    c.out('stdout', Buffer.from('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456\n'));
    c.end({ code: 0, ms: 12 });
    const ev = all(store);
    const text = JSON.stringify(ev);
    expect(text).not.toContain(MINTED);
    expect(text).not.toContain('mintedVALUE');
    expect(text).not.toContain('envvalue-not-a-pattern-123');
    expect(text).not.toContain('secretkeymaterial');
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(text).not.toContain('\\u001b');
    expect(ev.filter((e) => e.kind === 'out').map((e) => e.text).join('')).toContain('red done');
    expect(ev.find((e) => e.kind === 'cmd')).toMatchObject({ text: "sh -c 'echo $TOKEN'", data: { by: 'agent', dir: '.' } });
    expect(ev.at(-1)).toMatchObject({ kind: 'exit', text: 'exit 0', data: { code: 0, ms: 12 } });
    expect(plainText('a\x1b[1;32mb\x1b[0m\rc\x07')).toBe('ab\nc');
  });

  it('tool calls: arguments redacted, a written file only by its size; results and refusals redacted', () => {
    const { store, s } = log();
    const ref = s.toolCall('PLAT-1', 'fix', 'write_file', { path: 'repo/.env', content: `TOKEN=${GH_TOKEN}` });
    s.toolResult('PLAT-1', 'fix', 'write_file', { text: `wrote with ${GH_TOKEN}`, ms: 3 }, ref);
    s.toolCall('PLAT-1', 'fix', 'run', { server: 'gh', command: `gh api -H "Authorization: Bearer ${GH_TOKEN}"` });
    s.denied('PLAT-1', 'fix', 'run', `kubectl delete with ${MINTED}`);
    s.text('PLAT-1', 'fix', `I will use ${MINTED}`);
    const ev = all(store);
    expect(JSON.stringify(ev)).not.toContain(GH_TOKEN);
    expect(JSON.stringify(ev)).not.toContain(MINTED);
    expect(ev[0]).toMatchObject({ kind: 'tool', text: 'write_file', data: { input: { path: 'repo/.env', content: `[${`TOKEN=${GH_TOKEN}`.length} bytes]` } } });
    expect(ev[1]).toMatchObject({ kind: 'result', ref: ev[0]!.seq, data: { tool: 'write_file', ms: 3 } });
    expect(ev.map((e) => e.kind)).toEqual(['tool', 'result', 'tool', 'denied', 'text']);
  });
});

describe('session log: caps, order, resume, retention', () => {
  it('past the session limit the oldest output loses its text; command lines and exit codes stay', () => {
    const { store, s } = log({ maxTaskBytes: 4000 });
    for (let i = 0; i < 6; i++) {
      const c = s.command('PLAT-1', 'run', { argv: ['echo', String(i)], by: 'core' });
      c.out('stdout', `${String(i).repeat(999)}\n`);
      c.end({ code: i === 5 ? 2 : 0, ms: 1 });
    }
    const ev = all(store);
    const x = store.getSession('PLAT-1')!;
    expect(x.bytes).toBeLessThanOrEqual(4000);
    expect(x.trimmed).toBeGreaterThan(0);
    expect(x.commands).toBe(6);
    expect(x.failed).toBe(1);
    expect(ev.filter((e) => e.kind === 'cmd').map((e) => e.text)).toEqual(['echo 0', 'echo 1', 'echo 2', 'echo 3', 'echo 4', 'echo 5']);
    expect(ev.filter((e) => e.kind === 'exit').map((e) => (e.data as { code: number }).code)).toEqual([0, 0, 0, 0, 0, 2]);
    const outs = ev.filter((e) => e.kind === 'out');
    expect(outs[0]).toMatchObject({ text: '', trimmed: 1000 });        // the oldest went first
    expect(outs.at(-1)!.text).toContain('5555');                       // the newest stays
  });

  it('a command\'s stream is cut at its cap with a marker; a chunk at most maxChunk', () => {
    const store = new SqliteStateStore(':memory:');
    const s = new SessionLog({ store, workspace: 'acme', redact: makeRedactor(), maxCommandBytes: 1000, maxChunk: 300, flushMs: 1 });
    const c = s.command('PLAT-1', 'run', { argv: ['yes'], by: 'agent' });
    c.out('stdout', 'y\n'.repeat(2000));
    c.end({ code: 0 });
    const ev = all(store);
    const outs = ev.filter((e) => e.kind === 'out');
    expect(outs.map((e) => e.text).join('').length).toBe(1000);
    expect(Math.max(...outs.map((e) => e.text.length))).toBeLessThanOrEqual(300);
    expect(ev.find((e) => e.kind === 'note')!.text).toBe('[stdout cut at 1000 bytes]');
  });

  it('in order; output and exit point at their command; reading resumes after a seq; a step filter', () => {
    const { store, s } = log();
    s.worker('PLAT-1', 'dop-acme-plat-1-ab12cd');
    s.stepStart('PLAT-1', 'plan', { by: 'core' });
    const c = s.command('PLAT-1', 'plan', { argv: ['terraform', 'plan'], by: 'core', dir: 'repo' });
    c.out('stdout', 'line 1\nline 2\n');
    c.end({ code: 0 });
    s.stepEnd('PLAT-1', 'plan', 'done');
    s.stepStart('PLAT-1', 'apply', { by: 'agent', agent: 'terraform-specialist', model: 'claude-x' });
    s.text('PLAT-1', 'apply', 'applying');
    const ev = all(store);
    expect(ev.map((e) => e.seq)).toEqual([...ev.map((e) => e.seq)].sort((a, b) => a - b));
    expect(ev.map((e) => e.kind)).toEqual(['worker', 'step', 'cmd', 'out', 'exit', 'step', 'step', 'text']);
    const cmd = ev.find((e) => e.kind === 'cmd')!;
    expect(ev.filter((e) => e.ref === cmd.seq).map((e) => e.kind)).toEqual(['out', 'exit']);
    expect(store.sessionEvents('PLAT-1', { after: cmd.seq }).map((e) => e.kind)).toEqual(['out', 'exit', 'step', 'step', 'text']);
    expect(store.sessionEvents('PLAT-1', { step: 'apply' }).map((e) => e.kind)).toEqual(['step', 'text']);
    expect(store.getSession('PLAT-1')).toMatchObject({ worker: 'dop-acme-plat-1-ab12cd', steps: ['plan', 'apply'], step: 'apply', agent: 'terraform-specialist', model: 'claude-x', commands: 1, failed: 0 });
  });

  it('an ended session is history; late output does not reopen it, a new step does', () => {
    const { store, s } = log();
    s.stepStart('PLAT-1', 'plan', { by: 'agent' });
    s.end('PLAT-1', 'Failed: stopped by dana');
    s.text('PLAT-1', 'plan', 'late text of a stopped agent');
    expect(store.getSession('PLAT-1')).toMatchObject({ outcome: 'Failed: stopped by dana', ended: T0 });
    expect(s.running()).toEqual([]);
    expect(s.history().map((x) => x.task)).toEqual(['PLAT-1']);
    s.stepStart('PLAT-1', 'plan', { by: 'agent' });   // a retry
    expect(store.getSession('PLAT-1')!.ended).toBeUndefined();
    expect(s.running().map((x) => x.task)).toEqual(['PLAT-1']);
  });

  it('retention: ended sessions go after keepDays, open ones untouched for three times as long', () => {
    const { store, s, clock } = log({ keepDays: 7 });
    s.text('OLD-1', 'a', 'old');
    s.end('OLD-1', 'Done');
    s.text('KEEP-1', 'a', 'kept');
    s.end('KEEP-1', 'Done');
    s.text('OPEN-1', 'a', 'still open');
    clock.t += 6 * 86_400_000;
    s.text('KEEP-1', 'a', 'touched');   // late text does not reopen it
    s.stepStart('KEEP-1', 'b', { by: 'agent' });
    s.end('KEEP-1', 'Done');            // a retry ran: ended again at T0 + 6 days
    clock.t += 2 * 86_400_000;
    expect(s.keepDays).toBe(7);
    expect(s.cleanup()).toBe(1);
    expect(store.getSession('OLD-1')).toBeUndefined();
    expect(store.sessionEvents('OLD-1')).toEqual([]);
    expect(store.getSession('KEEP-1')).toBeDefined();
    expect(store.getSession('OPEN-1')).toBeDefined();
    clock.t += 14 * 86_400_000;          // 22 days untouched: past 3 × 7
    expect(s.cleanup()).toBe(2);
    expect(store.getSession('OPEN-1')).toBeUndefined();
  });

  it('the default keeps 30 days', () => {
    expect(log().s.keepDays).toBe(30);
  });
});

describe('state migration 17 (sessions)', () => {
  it('a file of the version before gets the tables, nothing else changes', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-state-')), 'state.db');
    new SqliteStateStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP TABLE session_events; DROP TABLE sessions; PRAGMA user_version = 18;');
    raw.close();
    const s = new SqliteStateStore(file);
    expect(Number((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(STATE_SCHEMA);
    s.appendSession({ task: 'A-1', workspace: 'w', kind: 'text', text: 'hello' });
    expect(s.getSession('A-1')).toMatchObject({ task: 'A-1', workspace: 'w', events: 1, bytes: 5 });
    s.close();
  });
});

// ------------------------------------------------------------------ through the operator: the agent's tools, core's commands

/** A Docker whose commands stream their output in small pieces: the session gets them as they come. */
class StreamingDocker implements DockerPort {
  containers = new Map<string, ContainerSpec>();
  private n = 0;
  async create(spec: ContainerSpec) { const id = `c${++this.n}`; this.containers.set(id, spec); return id; }
  async start() {}
  async exec(_id: string, req: ExecRequest) {
    // the command prints its environment, as a careless tool might, in pieces of 7 bytes
    const out = Buffer.from(`${(req.env ?? []).join('\n')}\nplanned\n`);
    for (let i = 0; i < out.length; i += 7) req.onOutput?.('stdout', out.subarray(i, i + 7));
    return { code: 0, stdout: out, stderr: Buffer.alloc(0) };
  }
  async remove(id: string) { this.containers.delete(id); }
  async list(labels: Record<string, string>) { return [...this.containers.entries()].filter(([, c]) => Object.entries(labels).every(([k, v]) => c.labels[k] === v)).map(([id, c]) => ({ id, labels: c.labels })); }
  async inspect() { return undefined; }
}

function agentWorld() {
  const store = new SqliteStateStore(':memory:', { now: () => T0 });
  const keyring: KeyringPort = { async get() { return 'root-secret-never-in-a-worker'; } };
  const aws: Minter = { type: 'aws-sts', async mint(ctx) { return { env: { AWS_ACCESS_KEY_ID: 'ASI\x41TASK000000000001', AWS_SECRET_ACCESS_KEY: AWS_SECRET }, secrets: [AWS_SECRET], expiresAt: ctx.now() + 3_600_000 }; } };
  const gh: Minter = { type: 'github-app', async mint(ctx) { return { env: { GH_TOKEN }, secrets: [GH_TOKEN], expiresAt: ctx.now() + 3_600_000 }; } };
  const cat = loadCatalogue(EXAMPLES);
  const broker = new Broker({ store, catalogue: cat, workspace: 'acme', keyring, minters: [aws, gh], redact: makeRedactor(), now: () => T0 });
  const docker = new StreamingDocker();
  const script: Script = {
    structured: {
      triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
      plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: (req) => (req.prompt.includes('Plan step plan')
      ? { calls: [{ tool: 'run', input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } }, { tool: 'run', input: { server: 'terraform-cli', command: 'terraform apply -auto-approve' } }], text: 'Planning the change.' }
      : { calls: [], text: 'ok' }),
    costUsd: 0.01,
  };
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', owner: 't', broker, now: () => T0, workers: new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' }) });
  return { store, op };
}

describe('the agent\'s turns and commands on the screen', () => {
  it('worker, step, the model\'s text, each tool call with its result, a refusal, the command streamed; no minted value anywhere', async () => {
    const { store, op } = agentWorld();
    op.intake({ key: 'PLAT-8', title: 'Resize', requester: 'dana' });
    await op.run('PLAT-8');
    const ev = store.sessionEvents('PLAT-8', { limit: 10_000 });
    const text = JSON.stringify(ev);
    expect(text).not.toContain(AWS_SECRET);
    expect(text).not.toContain(GH_TOKEN);
    expect(text).not.toContain('root-secret-never-in-a-worker');
    // the worker starts with the step's first command, before its output
    const worker = ev.find((e) => e.kind === 'worker')!;
    expect(worker.text).toBe('dop-acme-plat-8');
    expect(worker.seq).toBeLessThan(ev.find((e) => e.kind === 'out')!.seq);
    expect(ev.find((e) => e.kind === 'step')).toMatchObject({ step: 'plan', data: { phase: 'start', by: 'agent', agent: 'terraform-specialist' } });
    expect(ev.find((e) => e.kind === 'text')!.text).toContain('Planning the change');
    const tools = ev.filter((e) => e.kind === 'tool');
    expect(tools[0]).toMatchObject({ text: 'run', data: { input: { server: 'terraform-cli', command: 'terraform plan -out=tf.plan' } } });
    // the apply is refused by the policy in a plan step: a refusal, and the call never ran
    expect(ev.some((e) => e.kind === 'denied' && e.text.startsWith('run:'))).toBe(true);
    const cmd = ev.find((e) => e.kind === 'cmd')!;
    expect(cmd).toMatchObject({ text: 'terraform plan -out=tf.plan', data: { by: 'agent' } });
    const out = ev.filter((e) => e.kind === 'out' && e.ref === cmd.seq).map((e) => e.text).join('');
    expect(out).toContain('planned');
    expect(out).toContain('AWS_SECRET_ACCESS_KEY=[REDACTED]');
    expect(ev.find((e) => e.kind === 'exit' && e.ref === cmd.seq)).toMatchObject({ text: 'exit 0', data: { code: 0 } });
    expect(ev.find((e) => e.kind === 'result' && e.data?.tool === 'run')).toBeDefined();
    expect(ev.some((e) => e.kind === 'step' && e.data?.phase === 'end' && e.step === 'plan')).toBe(true);
    // the apply waits: said once, however often the loop looks at it
    await op.run('PLAT-8');
    expect(store.sessionEvents('PLAT-8', { limit: 10_000 }).filter((e) => e.kind === 'step' && e.step === 'apply').map((e) => e.text)).toEqual(['apply waits for approval']);
    // waits for approval of the apply: the session runs on (the worker is kept)
    expect(store.getSession('PLAT-8')).toMatchObject({ steps: ['plan'], commands: 1 });
    expect(store.getSession('PLAT-8')!.ended).toBeUndefined();
    op.approve('PLAT-8', 'apply', 'platform-lead', 'approved');
    await op.run('PLAT-8');
    expect(store.getTask('PLAT-8')!.state).toBe('Done');
    expect(store.getSession('PLAT-8')).toMatchObject({ outcome: 'Done' });
  });
});

const CORE_RUN = `
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: tf-core, workspace: acme }
spec:
  type: cli
  workdir: repo
  tools: [{ name: show, match: "terraform show *", tier: R }]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: tf-apply, workspace: acme }
spec:
  title: Terraform apply by core
  agent: terraform-specialist
  steps:
    - id: plan
      do: core plans
      tier: R
      runBy: core
      credential: aws-nonprod
      run: { server: tf-core, commands: ["terraform plan -input=false -out=tfplan", "terraform validate"], planFile: repo/tfplan }
`;

function coreRunWorld(): { store: SqliteStateStore; op: Operator; cat: Catalogue } {
  const dir = mkdtempSync(join(tmpdir(), 'dop-sessions-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('spec:\n  environments:', 'spec:\n  autonomy: auto\n  environments:'));
  writeFileSync(join(dir, 'agents/zz-core-run.yaml'), CORE_RUN);
  const cat = loadCatalogue(dir);
  const store = new SqliteStateStore(':memory:');
  const docker: ShellDocker = new ShellDocker((argv) => {
    if (argv.includes('-out=tfplan')) {
      mkdirSync(join(docker.dir(), 'repo'), { recursive: true });
      writeFileSync(join(docker.dir(), 'repo', 'tfplan'), 'plan');
      return { stdout: `Plan: 0 to add, 1 to change.\nusing key ${AWS_SECRET}\n` };
    }
    return { code: 1, stderr: 'Error: invalid value\n' };
  });
  let lease = 0;
  const broker = {
    mintForCoreStep: async () => ({ env: { AWS_SECRET_ACCESS_KEY: AWS_SECRET }, files: {}, secrets: [AWS_SECRET], expiresAt: T0 + 3600_000, lease: ++lease }),
    revokeLease: async () => undefined, revokeTask: async () => [], revokeWorkspace: async () => 0, reload: () => undefined,
  } as unknown as BrokerT;
  const model = new ScriptedModel({
    structured: {
      triage: () => ({ summary: 'apply', playbook: 'tf-apply', environment: 'staging', inputs: [], questions: [], tags: [] }),
      plan: () => ({ steps: [{ id: 'plan', detail: '' }], risks: [], rollback: 'revert' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: () => { throw new Error('no model call in a step core runs'); },
  });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 'core-run', now: () => T0, workers: new WorkerPool({ docker, workspace: 'acme', image: 'toolbox' }), broker });
  return { store, op, cat };
}

describe('commands core runs itself on the screen', () => {
  it('each command with its folder, output (redacted) and exit code; the failed one ends the session Blocked', async () => {
    const { store, op } = coreRunWorld();
    op.intake({ key: 'PLAT-1', title: 'apply', requester: 'dana' });
    expect(await op.run('PLAT-1')).toMatchObject({ state: 'Blocked' });
    const ev = store.sessionEvents('PLAT-1', { limit: 10_000 });
    expect(JSON.stringify(ev)).not.toContain(AWS_SECRET);
    const cmds = ev.filter((e) => e.kind === 'cmd');
    expect(cmds.map((e) => [e.text, (e.data as { by: string }).by, (e.data as { dir: string }).dir])).toEqual([['terraform plan -input=false -out=tfplan', 'core', 'repo'], ['terraform validate', 'core', 'repo']]);
    expect(ev.filter((e) => e.kind === 'exit').map((e) => (e.data as { code: number }).code)).toEqual([0, 1]);
    expect(ev.filter((e) => e.kind === 'out' && e.stream === 'stderr').map((e) => e.text).join('')).toContain('Error: invalid value');
    expect(ev.filter((e) => e.kind === 'out' && e.stream === 'stdout').map((e) => e.text).join('')).toContain('using key [REDACTED]');
    expect(ev.find((e) => e.kind === 'step')).toMatchObject({ step: 'plan', data: { phase: 'start', by: 'core' } });
    expect(store.getSession('PLAT-1')).toMatchObject({ commands: 2, failed: 1, outcome: expect.stringMatching(/^Blocked/) });
    expect(ev.some((e) => e.kind === 'step' && e.data?.phase === 'end' && e.data?.state === 'failed')).toBe(true);
  });
});

// ------------------------------------------------------------------ the API: workers, a session, its stream

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function apiWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-sessions-api-'));
  const store = new SqliteStateStore(':memory:');
  const catalogue = loadCatalogue(EXAMPLES);
  const op = new Operator({ store, catalogue, model: new ScriptedModel({ agent: () => ({ calls: [], text: 'ok' }) }), workspace: 'acme', owner: 'api' });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const lead = tokens.add('anna');
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, pollMs: 20, wip: 3 });
  const { port } = await api.listen(0);
  const get = async (path: string) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${lead}` } }); return { status: r.status, json: await r.json() as any }; };
  /** Reads the SSE stream until `until` says enough, then closes it. */
  const stream = (path: string, until: (body: string) => boolean, headers: Record<string, string> = {}) => new Promise<string>((resolve, reject) => {
    let body = '';
    const req = http.get({ host: '127.0.0.1', port, path, headers: { Authorization: `Bearer ${lead}`, ...headers } }, (res) => {
      expect(res.headers['content-type']).toBe('text/event-stream');
      res.on('data', (c: Buffer) => { body += c.toString('utf8'); if (until(body)) { req.destroy(); resolve(body); } });
    });
    req.on('error', (e) => { if (!until(body)) reject(e); });
  });
  return { store, op, get, stream, port, lead };
}

describe('API: workers, sessions, the stream', () => {
  it('lists running workers and the history; a session with its events; nobody without a token', async () => {
    const w = await apiWorld();
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'resize', state: 'Executing' });
    w.store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'old one', state: 'Done' });
    w.op.sessions.worker('PLAT-1', 'dop-sandbox-acme-plat-1-ddbb13');
    w.op.sessions.stepStart('PLAT-1', 'plan', { by: 'agent', agent: 'terraform-specialist', model: 'claude-sonnet-5-5' });
    w.op.sessions.text('PLAT-2', 'plan', 'done long ago');
    w.op.sessions.end('PLAT-2', 'Done');
    const r = await w.get('/api/workers');
    expect(r.status).toBe(200);
    expect(r.json.workers).toEqual([expect.objectContaining({ task: 'PLAT-1', title: 'resize', state: 'Executing', running: true, worker: 'dop-sandbox-acme-plat-1-ddbb13', step: 'plan', agent: 'terraform-specialist', model: 'claude-sonnet-5-5' })]);
    expect(r.json).toMatchObject({ wip: 3, keepDays: 30 });
    const h = await w.get('/api/sessions');
    expect(h.json.sessions.map((x: { task: string }) => x.task)).toEqual(['PLAT-2']);
    const one = await w.get('/api/tasks/PLAT-1/session');
    expect(one.json.session).toMatchObject({ task: 'PLAT-1', running: true });
    expect(one.json.events.map((e: { kind: string }) => e.kind)).toEqual(['worker', 'step']);
    expect((await w.get(`/api/tasks/PLAT-1/session?after=${one.json.events[0].seq}`)).json.events.map((e: { kind: string }) => e.kind)).toEqual(['step']);
    expect((await w.get('/api/tasks/NOPE-1/session')).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${w.port}/api/workers`)).status).toBe(401);
  });

  it('the history says when a worker last ran and which tasks since then ended before a worker started, with why', async () => {
    const w = await apiWorld();
    // no session at all: no last run, every task without one counts
    w.store.upsertTask({ key: 'OPS-0', workspace: 'acme', title: 'asked first', state: 'Clarifying' });
    expect((await w.get('/api/sessions')).json.since).toEqual({ lastRun: null, ended: [], endedCount: 0, waiting: 1 });
    w.store.upsertTask({ key: 'PLAT-2', workspace: 'acme', title: 'ran', state: 'Done' });
    w.op.sessions.text('PLAT-2', 'plan', 'did it');
    w.op.sessions.end('PLAT-2', 'Done');
    const lastRun = w.store.getSession('PLAT-2')!.ended!;
    const later = lastRun + 60_000;
    w.store.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'disk full', state: 'Failed', created: later });
    w.store.audit({ actor: 'anna', kind: 'task.state', task: 'OPS-1', data: { from: 'New', to: 'Clarifying', reason: 'questions for the requester' } });
    w.store.audit({ actor: 'anna', kind: 'task.state', task: 'OPS-1', data: { from: 'Clarifying', to: 'Failed', reason: 'stopped by anna: stopped from the dashboard' } });
    w.store.upsertTask({ key: 'FIX-1', workspace: 'acme', title: 'asks', state: 'Clarifying', created: later });
    w.store.upsertTask({ key: 'FIX-2', workspace: 'acme', title: 'plans', state: 'AwaitingApproval', created: later });
    const h = await w.get('/api/sessions');
    expect(h.json.sessions.map((x: { task: string }) => x.task)).toEqual(['PLAT-2']);
    expect(h.json.since).toEqual({ lastRun, endedCount: 1, waiting: 2,
      ended: [expect.objectContaining({ key: 'OPS-1', title: 'disk full', state: 'Failed', reason: 'stopped by anna: stopped from the dashboard' })] });
    // the next pages of the history do not repeat it
    expect((await w.get(`/api/sessions?before=${Date.now() + 1}`)).json.since).toBeUndefined();
  });

  it('the stream sends lines as they are written, resumes after a seq, says when the session ends; a secret never in it', async () => {
    const w = await apiWorld();
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'resize', state: 'Executing' });
    w.op.sessions.stepStart('PLAT-1', 'plan', { by: 'agent' });
    const first = w.store.sessionEvents('PLAT-1')[0]!.seq;
    const got = w.stream('/api/tasks/PLAT-1/session/stream', (b) => b.includes('"ended"'));
    await wait(60);
    const c = w.op.sessions.command('PLAT-1', 'plan', { argv: ['cat', 'creds'], by: 'agent' });
    c.out('stdout', `aws_secret_access_key = ${AWS_SECRET}\nok\n`);
    c.end({ code: 0 });
    await wait(60);
    w.op.sessions.end('PLAT-1', 'Done');
    const body = await got;
    expect(body).not.toContain(AWS_SECRET);
    expect(body).toContain(`id: ${first}\nevent: line`);
    expect(body).toContain('"kind":"cmd"');
    expect(body).toContain('[REDACTED');
    expect(body).toMatch(/event: session\ndata: .*"running":false/);
    // resumed after the first line: the first is not sent again
    const again = await w.stream('/api/tasks/PLAT-1/session/stream', (b) => b.includes('"kind":"exit"'), { 'Last-Event-ID': String(first) });
    expect(again).not.toContain(`id: ${first}\n`);
    expect(again).toContain('"kind":"cmd"');
  });

  it('the page\'s one stream says a session got lines (task and seq, never the text, never an id)', async () => {
    const w = await apiWorld();
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'resize', state: 'Executing' });
    const got = w.stream('/api/events', (b) => b.includes('event: screen'));
    await wait(80);
    w.op.sessions.text('PLAT-1', 'plan', `secret words ${AWS_SECRET}`);
    const body = await got;
    const seq = w.store.lastSessionSeq();
    expect(body).toContain(`event: screen\ndata: {"task":"PLAT-1","seq":${seq}}`);
    expect(body).not.toContain('secret words');
    expect(body).not.toMatch(/id: \d+\nevent: screen/);
  });

  it('a store away for a while never ends core: the page\'s stream skips its turns and goes on; any other failure ends that stream only', async () => {
    const w = await apiWorld();
    w.store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'resize', state: 'Executing' });
    const heads = w.store.sessionHeads.bind(w.store);
    let away = true, calls = 0;
    // the cluster away: every read of the tick fails as the cluster client fails (thrown out of a timer before)
    (w.store as unknown as { sessionHeads: typeof heads }).sessionHeads = (after) => { calls++; if (away) throw new ClusterError('KURWA_DOWN', 'the cluster is away since 17:22:27 UTC (no answer in 3000 ms (getBodies))'); return heads(after); };
    const got = w.stream('/api/events', (b) => b.includes('event: screen'));
    await wait(300);
    // the ticks wait (1 s, then longer) instead of asking every 20 ms
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(4);
    away = false;
    w.op.sessions.text('PLAT-1', 'plan', 'back');
    const body = await got;
    expect(body).toContain('event: screen\ndata: {"task":"PLAT-1"');
    // the server still answers
    expect((await w.get('/api/tasks/PLAT-1/session')).status).toBe(200);
    // not the store being away: that stream ends, the server goes on
    (w.store as unknown as { sessionHeads: typeof heads }).sessionHeads = () => { throw new Error('a broken row'); };
    const ended = await new Promise<boolean>((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: w.port, path: '/api/events', headers: { Authorization: `Bearer ${w.lead}` } }, (res) => { res.resume(); res.on('end', () => resolve(true)); });
      req.on('error', () => resolve(true));
      setTimeout(() => { req.destroy(); resolve(false); }, 3000);
    });
    expect(ended).toBe(true);
    expect((await w.get('/api/tasks/PLAT-1/session')).status).toBe(200);
  });

  it('the loop skips a turn while the store is away and goes on; another failure still ends it', async () => {
    const { store } = log();
    const said: string[] = [];
    const d = new Daemon({ store, operator: { resumeAll: async () => undefined } as unknown as Operator, trackers: () => [], log: (x) => said.push(x) });
    let n = 0;
    const ac = new AbortController();
    (d as unknown as { tick: () => Promise<unknown> }).tick = async () => {
      n++;
      if (n <= 2) throw new ClusterError('KURWA_TIMEOUT', 'the cluster did not answer getBodies in 3000 ms');
      if (n === 4) ac.abort();
      return {};
    };
    await d.serve(5, ac.signal);
    expect(n).toBe(4);
    expect(said.filter((x) => x.startsWith('store away'))).toHaveLength(1);
    expect(said).toContain('store back after 2 skipped turns');
    const d2 = new Daemon({ store, operator: { resumeAll: async () => undefined } as unknown as Operator, trackers: () => [], log: () => undefined });
    (d2 as unknown as { tick: () => Promise<unknown> }).tick = async () => { throw new Error('a bug'); };
    await expect(d2.serve(5, new AbortController().signal)).rejects.toThrow('a bug');
  });

  it('the loop applies the retention once an hour', async () => {
    const { store, s, clock } = log({ keepDays: 1 });
    s.text('OLD-1', 'a', 'x');
    s.end('OLD-1', 'Done');
    clock.t += 2 * 86_400_000;
    const d = new Daemon({ store, operator: { sessions: s } as unknown as Operator, trackers: () => [], now: () => clock.t });
    await d.tick().catch(() => undefined);
    expect(store.getSession('OLD-1')).toBeUndefined();
  });
});
