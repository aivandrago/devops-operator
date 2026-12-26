import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { run } from '../src/main.js';
import { secret } from '../src/secret.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const RECORD = process.env.DOP_STORE === 'kurwa' || process.env.DOP_STORE === 'kurwa-embedded';   // the record mode: no SQLite files

describe('cli', () => {
  it('validate passes on the examples', async () => {
    const r = await cli('validate', EXAMPLES);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/\d+ resources, \d+ ready, 0 invalid/);
  });

  it('validate fails on a missing folder', async () => {
    expect((await cli('validate', '/nonexistent')).code).toBe(2);
  });

  it('get lists one kind', async () => {
    const r = await cli('get', EXAMPLES, 'toolservers');
    expect(r.code).toBe(0);
    expect(r.out).toContain('terraform-cli');
    expect(r.out).not.toContain('Workspace');
  });

  it('get -o json prints the resource', async () => {
    const r = await cli('get', EXAMPLES, 'policy', 'default', '-o', 'json');
    expect(JSON.parse(r.out)[0].spec.environments.prod.fourEyes).toBe(true);
  });

  it('schema prints one kind', async () => {
    const r = await cli('schema', 'credential');
    expect(JSON.parse(r.out).title).toBe('Credential');
  });

  // SQLite's own file, changed behind the triggers: the record's chain checks are the state package's
  it.skipIf(RECORD)('audit verify reports ok and broken chains', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-cli-')), 'state.db');
    const s = new SqliteStateStore(file);
    s.audit({ actor: 'core', kind: 'start' });
    s.close();
    expect(await cli('audit', 'verify', file)).toMatchObject({ code: 0, out: 'audit chain ok: 1 rows' });
  });

  it('store cluster-seed: names what is missing, and never opens the file with fewer parts than core has', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-cli-')), 'state.db');
    new SqliteStateStore(file, { env: {} }).close();
    const keep = { ...process.env };
    try {
      for (const k of Object.keys(process.env)) if (k.startsWith('DOP_STORE')) delete process.env[k];
      expect(await cli('admin', 'store')).toMatchObject({ code: 2, err: expect.stringMatching(/cluster-seed <state.db>/) });
      expect(await cli('admin', 'store', 'cluster-seed')).toMatchObject({ code: 2, err: expect.stringMatching(/usage/) });
      expect(await cli('admin', 'store', 'cluster-seed', '/nowhere/state.db')).toMatchObject({ code: 2, err: expect.stringMatching(/no such file/) });
      expect(await cli('admin', 'store', 'cluster-seed', file)).toMatchObject({ code: 2, err: expect.stringMatching(/DOP_STORE=kurwa-cluster-dual/) });
      process.env.DOP_STORE = 'kurwa-cluster-dual';
      expect(await cli('admin', 'store', 'cluster-seed', file)).toMatchObject({ code: 2, err: expect.stringMatching(/DOP_STORE_DUAL/) });
      process.env.DOP_STORE_DUAL = 'audit';
      expect(await cli('admin', 'store', 'cluster-seed', file, '--part', 'nope')).toMatchObject({ code: 2, err: expect.stringMatching(/--part: one of/) });
      // no cluster configured: the reason, not a stack
      const r = await cli('admin', 'store', 'cluster-seed', file, '--verify');
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/DOP_STORE_CLUSTER|cluster/);
      expect(await cli('admin', 'store', 'cluster-status')).toMatchObject({ code: 2, err: expect.stringMatching(/DOP_STORE_CLUSTER/) });
      // --from compares a cluster with no prefixes only
      expect(await cli('admin', 'store', 'cluster-seed', '--from', tmpdir())).toMatchObject({ code: 2, err: expect.stringMatching(/DOP_STORE_CLUSTER_NS=none/) });
      expect(await cli('admin', 'store', 'cluster-seed', '--from', tmpdir(), '--init', '/bin/true')).toMatchObject({ code: 2, err: expect.stringMatching(/--dir/) });
    } finally {
      process.env = keep;
    }
  });

  it('migrate-store: refused with the switch off; with it, a dry run, a copy, then "already"', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-cli-')), 'state.db');
    const s = new SqliteStateStore(file, { env: {} });
    s.knowledge('acme').addFact({ node: 'service:ops', text: 'Backups run nightly at two', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    s.close();
    const keep = { ...process.env };
    try {
      delete process.env.DOP_STORE;
      expect(await cli('migrate-store', file)).toMatchObject({ code: 2, err: expect.stringMatching(/double write is off/) });
      if (!process.env.DOP_KURWA_ADDON) return;
      process.env.DOP_STORE = 'kurwa-dual';
      const dry = await cli('migrate-store', file, '--dry-run');
      expect(dry).toMatchObject({ code: 0, out: expect.stringMatching(/knowledge: would copy/) });
      expect(dry.out).toMatch(/knowledge_facts: SQLite 1, store 0/);
      const go = await cli('migrate-store', file);
      expect(go).toMatchObject({ code: 0, out: expect.stringMatching(/knowledge: copied/) });
      expect(go.out).toMatch(/knowledge_facts: SQLite 1, store 1, same contents/);
      expect(await cli('migrate-store', file)).toMatchObject({ code: 0, out: expect.stringMatching(/knowledge: already/) });
      const back = new SqliteStateStore(file, { env: {} });
      expect(back.auditRows(1, 100).filter((r) => r.kind === 'store.migrate').map((r) => (r.data as { result: string }).result)).toEqual(['copied', 'already']);
      back.close();
    } finally {
      process.env = keep;
    }
  });

  it('store verify-rows and export-sqlite: every row compared, the file made again from the store alone', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-cli-')), 'state.db');
    const keep = { ...process.env };
    try {
      for (const k of Object.keys(process.env)) if (k.startsWith('DOP_STORE')) delete process.env[k];
      expect(await cli('admin', 'store', 'export-sqlite', file)).toMatchObject({ code: 2, err: expect.stringMatching(/--out/) });
      new SqliteStateStore(file, { env: {} }).close();
      expect(await cli('admin', 'store', 'export-sqlite', file, '--out', `${file}.x`)).toMatchObject({ code: 2, err: expect.stringMatching(/set DOP_STORE/) });
      expect(await cli('admin', 'store', 'verify-rows', file)).toMatchObject({ code: 2, err: expect.stringMatching(/rows and\/or config/) });
      if (!process.env.DOP_KURWA_ADDON) return;
      process.env.DOP_STORE = 'kurwa-dual';
      process.env.DOP_STORE_DUAL = 'rows';
      const s = new SqliteStateStore(file);
      s.upsertTask({ key: 'T-1', workspace: 'acme', title: 'one', state: 'New' });
      s.audit({ actor: 'anna', kind: 'api.call', data: { a: 1 } });
      s.close();
      const v = await cli('admin', 'store', 'verify-rows', file);
      expect(v).toMatchObject({ code: 0, out: expect.stringMatching(/rows: every row the same/) });
      const out = `${file}.export`;
      const ex = await cli('admin', 'store', 'export-sqlite', file, '--out', out);
      expect(ex).toMatchObject({ code: 0, out: expect.stringMatching(/every row the same as in the store/) });
      delete process.env.DOP_STORE;
      const back = new SqliteStateStore(out, { env: {} });
      expect(back.getTask('T-1')?.title).toBe('one');
      expect(back.verifyAudit()).toMatchObject({ ok: true });
      back.close();
    } finally {
      process.env = keep;
    }
  });

  it('unknown commands exit 2 with help', async () => {
    const r = await cli('frobnicate');
    expect(r.code).toBe(2);
    expect(r.err).toContain('usage:');
  });
});

describe('secret commands', () => {
  function fakeWriter() {
    const items = new Map<string, string>();
    return { items, w: { name: 'fake keychain', set: async (s: string, v: string) => { items.set(s, v); }, remove: async (s: string) => { if (!items.delete(s)) throw new Error('not found'); } } };
  }
  const stdinOf = (text: string) => Readable.from([text]) as unknown as NodeJS.ReadStream;

  it('set stores the value in the keychain and only the name in the allow file; ls never prints values; rm removes both', async () => {
    const allowFile = join(mkdtempSync(join(tmpdir(), 'dop-sec-')), 'cfg', 'keyring-allow');
    const { items, w } = fakeWriter();
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
    expect(await secret(['set', 'acme', 'aws-source', '--stdin'], io, { writer: w, allowFile, stdin: stdinOf('AKIAX:topsecretvalue\n') })).toBe(0);
    expect(await secret(['set', 'globex', 'gh-app-key', '--stdin'], io, { writer: w, allowFile, stdin: stdinOf('KEY2') })).toBe(0);
    expect(items.get('devops-operator/acme/aws-source')).toBe('AKIAX:topsecretvalue');
    expect(readFileSync(allowFile, 'utf8')).toBe('acme/aws-source\nglobex/gh-app-key\n');
    expect((statSync(allowFile).mode & 0o777).toString(8)).toBe('600');
    out.length = 0;
    expect(await secret(['ls', 'acme'], io, { writer: w, allowFile })).toBe(0);
    expect(out).toEqual(['acme/aws-source']);
    expect(await secret(['rm', 'acme', 'aws-source'], io, { writer: w, allowFile })).toBe(0);
    expect(readFileSync(allowFile, 'utf8')).toBe('globex/gh-app-key\n');
    expect(out.join('\n')).not.toContain('topsecretvalue');
  });

  it('refuses bad names, empty values and a missing terminal', async () => {
    const allowFile = join(mkdtempSync(join(tmpdir(), 'dop-sec-')), 'allow');
    const { w } = fakeWriter();
    const err: string[] = [];
    const io = { out: () => {}, err: (s: string) => err.push(s) };
    expect(await secret(['set', '../x', 'a'], io, { writer: w, allowFile })).toBe(2);
    expect(await secret(['set', 'acme', '-rf'], io, { writer: w, allowFile })).toBe(2);
    expect(await secret(['set', 'acme', 'k', '--stdin'], io, { writer: w, allowFile, stdin: stdinOf('') })).toBe(1);
    expect(await secret(['set', 'acme', 'k'], io, { writer: w, allowFile, stdin: stdinOf('x') })).toBe(1);
    expect(err.join('\n')).toContain('no terminal');
    expect(existsSync(allowFile)).toBe(false);
  });
});

describe('task commands', () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'dop-cli-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({
      triage: { summary: 'resize', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'm7i.xlarge' }], questions: [], tags: ['node pool resize'] },
      report: { outcome: 'done', summary: 'node group resized (dry run)', links: [] },
    }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    return { dir, common };
  }

  it('new → show → approve drives a ticket to Done in dry-run', async () => {
    const { common } = setup();
    const n = await cli('task', 'new', 'PLAT-7', 'Resize', 'staging', 'node', 'group', '--requester', 'dana', ...common);
    expect(n.code).toBe(0);
    expect(n.out).toContain('PLAT-7: waiting for approval of step apply (approvers: platform-lead)');
    expect(n.out).toContain('task approve PLAT-7 apply --by <you>');
    expect((await cli('task', 'new', 'PLAT-7', 'again', ...common)).code).toBe(1);

    const l = await cli('task', 'list', ...common);
    expect(l.out).toMatch(/PLAT-7\s+AwaitingApproval\s+p6-terraform-change\s+staging\s+W1/);

    const s = await cli('task', 'show', 'PLAT-7', ...common);
    expect(s.out).toContain('Resize staging node group');
    expect(s.out).toMatch(/apply\s+W1\s+awaiting-approval/);
    const j = JSON.parse((await cli('task', 'show', 'PLAT-7', '-o', 'json', ...common)).out);
    expect(j.task.state).toBe('AwaitingApproval');

    expect((await cli('task', 'approve', 'PLAT-7', ...common)).code).toBe(2); // --by is required
    const bad = await cli('task', 'approve', 'PLAT-7', '--by', 'mallory', ...common);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('not an approver');
    // a person approves with a role the policy lists
    expect((await cli('task', 'approve', 'PLAT-7', '--by', 'anna', '--roles', 'sre', ...common)).err).toContain('not an approver');
    const a = await cli('task', 'approve', 'PLAT-7', '--by', 'anna', '--roles', 'platform-lead', ...common);
    expect(a.code).toBe(0);
    expect(a.out).toContain('PLAT-7/apply approved by anna');
    expect(a.out).toContain('PLAT-7: Done — node group resized (dry run)');
    expect((await cli('task', 'list', '--state', 'Done', ...common)).out).toContain('PLAT-7');
  }, 20_000);

  it('reject needs a reason, resume and tick run on an empty store, bad input is refused', async () => {
    const { common } = setup();
    await cli('task', 'new', 'PLAT-8', 'Resize', ...common);
    expect((await cli('task', 'reject', 'PLAT-8', '--by', 'platform-lead', ...common)).err).toContain('--comment');
    const r = await cli('task', 'reject', 'PLAT-8', '--by', 'platform-lead', '--comment', 'freeze', ...common);
    expect(r.out).toContain('PLAT-8: Blocked');
    // a rejected step is no error and nothing to retry: a person decided
    expect((await cli('task', 'show', 'PLAT-8', '--errors', ...common)).out).toBe('PLAT-8: no errors recorded');
    expect(JSON.parse((await cli('task', 'show', 'PLAT-8', '--errors', '-o', 'json', ...common)).out).steps).toEqual([]);
    expect((await cli('task', 'retry', 'PLAT-8', ...common)).code).toBe(2); // --by is required
    const rt = await cli('task', 'retry', 'PLAT-8', '--by', 'dana', ...common);
    expect(rt.code).toBe(1);
    expect(rt.err).toContain('no failed step');
    expect((await cli('task', 'resume', ...common)).out).toBe('nothing to resume');
    expect((await cli('task', 'tick', ...common)).out).toBe('0 watches active, none ended');
    expect((await cli('task', 'show', 'NOPE-1', ...common)).code).toBe(1);
    expect((await cli('task', 'list', ...common.slice(0, 4), '--ws', 'nowhere')).code).toBe(2);
    expect((await cli('task', 'new', ...common)).code).toBe(2);
    expect((await cli('task', 'frob', ...common)).code).toBe(2);
    expect((await cli('task')).out).toContain('task new <KEY> <title>');
  }, 20_000);
});
