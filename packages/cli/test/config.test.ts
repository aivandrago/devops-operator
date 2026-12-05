import { mkdtempSync, writeFileSync } from 'node:fs';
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
    expect(r.out).toContain('ok      Playbook/p6-terraform-change (shared)  playbooks/p6-terraform-change.yaml');
    expect(r.out).toContain('Credential/aws-nonprod  credentials.yaml  secret aws-source: set');
    expect(r.out).toContain('Credential/gh-app  credentials.yaml  secret');
    expect(r.out).toContain('missing (devops-operator secret set acme');

    r = await cli('config', 'show', 'Playbook/p6-terraform-change', '--shared', ...common);
    expect(r.out).toContain('# Playbook/p6-terraform-change from playbooks/p6-terraform-change.yaml');
    const yaml = r.out.split('\n').filter((l) => !l.startsWith('#')).join('\n');

    const pb = join(dir, 'pb.yaml');
    writeFileSync(pb, yaml.replace('title: Terraform change (bump, variable, resize)', 'title: Terraform change, reviewed'));
    r = await cli('config', 'apply', '-f', pb, '--dry-run', ...common);
    expect(r.out).toContain('Playbook/p6-terraform-change: changed, in force at once');
    expect(r.out).toMatch(/\+ +title: Terraform change, reviewed/);
    expect((await cli('config', 'apply', '-f', pb, ...common)).err).toContain('--by');
    expect((await cli('config', 'apply', '-f', pb, '--by', 'anna', '--why', 'clearer', ...common)).out).toContain('Playbook/p6-terraform-change: v1 in force');
    expect((await cli('config', 'apply', '-f', pb, '--by', 'anna', ...common)).out).toContain('unchanged');

    const pol = join(dir, 'pol.yaml');
    const policy = (await cli('config', 'show', 'Policy/default', '--shared', ...common)).out.split('\n').filter((l) => !l.startsWith('#')).join('\n');
    writeFileSync(pol, `${policy}\n`.replace(/W1:\n(\s+)- platform-lead/, 'W1:\n$1- platform-lead\n$1- sre-lead'));
    r = await cli('config', 'apply', '-f', pol, '--by', 'anna', ...common);
    expect(r.out).toMatch(/Policy\/default: W1 \(a Policy change\): proposal #2 waits for a second person \(platform-lead\)/);
    expect((await cli('config', 'approve', '2', '--by', 'boris', '--roles', 'platform-lead', ...common)).out).toContain('proposal #2 approved');

    r = await cli('config', 'history', 'Playbook/p6-terraform-change', '--shared', ...common);
    expect(r.out).toMatch(/v1 {2}running {4}.* anna: clearer/);
    writeFileSync(pb, yaml.replace('title: Terraform change (bump, variable, resize)', 'title: again'));
    await cli('config', 'apply', '-f', pb, '--by', 'anna', ...common);
    expect((await cli('config', 'revert', 'Playbook/p6-terraform-change', '1', '--by', 'anna', '--shared', ...common)).out).toContain('v3 in force (back to v1)');

    const bad = join(dir, 'bad.yaml');
    writeFileSync(bad, 'apiVersion: devops-operator/v1alpha1\nkind: Agent\nmetadata: { name: broken, workspace: acme }\nspec: { role: task, model: nope, instructions: prompts/task.md }\n');
    r = await cli('config', 'apply', '-f', bad, '--by', 'anna', ...common);
    expect(r.code).toBe(1);
    expect(r.out).toContain('Agent/broken: refused');
  });
});
