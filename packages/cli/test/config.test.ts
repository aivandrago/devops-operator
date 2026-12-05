import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('devops-operator config', () => {
  it('ls, show, apply (dry run, now, W1), history, revert, approve', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-cfg-'));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--allow', join(dir, 'allow')];
    writeFileSync(join(dir, 'allow'), 'acme/aws-source\n');

    let r = await cli('config', 'ls', ...common);
    expect(r.out).toContain('# config.db is the source of truth');
    expect(r.out).toContain('ok      Playbook/p6-terraform-change (shared)  config.db (v1)');
    expect(r.out).toContain('Credential/aws-nonprod  config.db (v1)  secret aws-source: set');
    expect(r.out).toContain('Credential/gh-app  config.db (v1)  secret');
    expect(r.out).not.toContain('globex');
    expect(r.out).toContain('missing (devops-operator secret set acme');

    r = await cli('config', 'show', 'Playbook/p6-terraform-change', '--shared', ...common);
    expect(r.out).toContain('# Playbook/p6-terraform-change from config.db (v1)');
    const yaml = r.out.split('\n').filter((l) => !l.startsWith('#')).join('\n');

    const pb = join(dir, 'pb.yaml');
    writeFileSync(pb, yaml.replace('title: Terraform change (bump, variable, resize)', 'title: Terraform change, reviewed'));
    r = await cli('config', 'apply', '-f', pb, '--dry-run', ...common);
    expect(r.out).toContain('Playbook/p6-terraform-change: changed, in force at once');
    expect(r.out).toMatch(/\+ +title: Terraform change, reviewed/);
    expect((await cli('config', 'apply', '-f', pb, ...common)).err).toContain('--by');
    expect((await cli('config', 'apply', '-f', pb, '--by', 'anna', '--why', 'clearer', ...common)).out).toContain('Playbook/p6-terraform-change: v2 in force');
    expect((await cli('config', 'apply', '-f', pb, '--by', 'anna', ...common)).out).toContain('unchanged');

    const pol = join(dir, 'pol.yaml');
    const policy = (await cli('config', 'show', 'Policy/default', '--shared', ...common)).out.split('\n').filter((l) => !l.startsWith('#')).join('\n');
    writeFileSync(pol, `${policy}\n`.replace(/W1:\n(\s+)- platform-lead/, 'W1:\n$1- platform-lead\n$1- sre-lead'));
    r = await cli('config', 'apply', '-f', pol, '--by', 'anna', ...common);
    expect(r.out).toMatch(/Policy\/default: W1 \(a Policy change\): proposal #\d+ waits for a second person \(platform-lead\)/);
    const id = /proposal #(\d+)/.exec(r.out)![1]!;
    expect((await cli('config', 'approve', id, '--by', 'boris', '--roles', 'platform-lead', ...common)).out).toContain(`proposal #${id} approved`);

    r = await cli('config', 'history', 'Playbook/p6-terraform-change', '--shared', ...common);
    expect(r.out).toMatch(/v1 {2}superseded .* import: imported from /);
    expect(r.out).toMatch(/v2 {2}running {4}.* anna: clearer/);
    writeFileSync(pb, yaml.replace('title: Terraform change (bump, variable, resize)', 'title: again'));
    await cli('config', 'apply', '-f', pb, '--by', 'anna', ...common);
    expect((await cli('config', 'revert', 'Playbook/p6-terraform-change', '2', '--by', 'anna', '--shared', ...common)).out).toContain('v4 in force (back to v2)');

    const bad = join(dir, 'bad.yaml');
    writeFileSync(bad, 'apiVersion: devops-operator/v1alpha1\nkind: Agent\nmetadata: { name: broken, workspace: acme }\nspec: { role: task, model: nope, instructions: prompts/task.md }\n');
    r = await cli('config', 'apply', '-f', bad, '--by', 'anna', ...common);
    expect(r.code).toBe(1);
    expect(r.out).toContain('Agent/broken: refused');

    // delete: refused while used, then a source nobody uses; history and restore
    expect((await cli('config', 'delete', 'Credential/eks-staging', '--by', 'anna', ...common)).err).toContain('is still used');
    r = await cli('config', 'delete', 'Source/alert-prom-staging', '--by', 'anna', '--why', 'not wanted', ...common);
    expect(r.out).toContain('Source/alert-prom-staging deleted (v2); restore it with: devops-operator config revert Source/alert-prom-staging 1 --by <you>');
    r = await cli('config', 'ls', ...common);
    expect(r.out).toContain('deleted Source/alert-prom-staging  v2 by anna: not wanted');
    expect(r.out).not.toContain('ok      Source/alert-prom-staging');
    expect((await cli('config', 'history', 'Source/alert-prom-staging', ...common)).out).toMatch(/v2 {2}deleted .* anna: not wanted/);
    expect((await cli('config', 'revert', 'Source/alert-prom-staging', '1', '--by', 'anna', ...common)).out).toContain('v3 in force (back to v1)');
    expect((await cli('config', 'ls', ...common)).out).toContain('ok      Source/alert-prom-staging');
  }, 20_000);

  it('a new store imports the folder once; afterwards the folder only differs until applied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-imp-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme'];
    expect((await cli('config', 'ls', ...common)).out).toContain('# config.db is the source of truth');
    // a folder edit does not change what is in force
    const f = join(agents, 'playbooks', 'p6-terraform-change.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('title: Terraform change (bump, variable, resize)', 'title: from the folder'));
    let r = await cli('config', 'ls', ...common);
    expect(r.out).toContain('the folder differs: Playbook/p6-terraform-change');
    expect((await cli('config', 'show', 'Playbook/p6-terraform-change', '--shared', ...common)).out).toContain('title: Terraform change (bump, variable, resize)');
    // even a broken folder file does not stop the workspace
    writeFileSync(join(agents, 'broken.yaml'), 'kind: [');
    expect((await cli('config', 'ls', ...common)).code).toBe(0);
    rmSync(join(agents, 'broken.yaml'));
    r = await cli('config', 'apply', '-f', agents, '--by', 'anna', '--why', 'from git', ...common);
    expect(r.out).toContain('Playbook/p6-terraform-change: v2 in force');
    expect(r.out).toContain('Source/skt-staging: unchanged');
    expect((await cli('config', 'ls', ...common)).out).not.toContain('the folder differs');
    expect((await cli('config', 'import', ...common)).err).toContain('imported already');
  }, 20_000);
});
