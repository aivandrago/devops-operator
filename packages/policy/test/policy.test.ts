import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Agent, type Policy, type ToolServer } from '@devops-operator/resources';
import { builtinX, decide, decideTier, matchesDeny, matchesPrefix, splitCommand, type Call } from '../src/index.js';

const cat = loadCatalogue(join(import.meta.dirname, '../../../examples/agents'));
const servers = Object.fromEntries(cat.ofKind('ToolServer').map((e) => [e.name, (e.resource as ToolServer).spec]));
const agent = (n: string) => (cat.find('Agent', n)!.resource as Agent).spec;
const basePolicy = (cat.find('Policy', 'default')!.resource as Policy).spec;
const auto: Policy['spec'] = { ...basePolicy, autonomy: 'auto' };

const cli = (server: string, command: string): Call => ({ server, kind: 'cli', command });
const mcp = (server: string, tool: string): Call => ({ server, kind: 'mcp', tool });
const run = (call: Call, opts: { agent?: string; env?: string; policy?: Policy['spec'] } = {}) =>
  decide({ policy: opts.policy ?? auto, agent: agent(opts.agent ?? 'terraform-specialist'), servers, env: opts.env ?? 'dev', call });

describe('argv', () => {
  it('splits quotes and escapes like a shell', () => {
    expect(splitCommand(`aws logs filter-log-events --filter-pattern "ERROR timeout" --log-group-name '/aws/x y'`)).toEqual([
      'aws', 'logs', 'filter-log-events', '--filter-pattern', 'ERROR timeout', '--log-group-name', '/aws/x y',
    ]);
    expect(splitCommand('echo a\\ b "c\\"d"')).toEqual(['echo', 'a b', 'c"d']);
  });

  it.each([
    'terraform plan; terraform apply -auto-approve',
    'terraform plan && terraform apply',
    'aws s3 ls | sh',
    'aws s3 ls > /tmp/x',
    'echo `id`',
    'echo $(id)',
    'echo "$(id)"',
    'echo ${HOME}',
    'terraform plan\nterraform apply',
    'echo "open',
  ])('refuses shell syntax: %s', (c) => expect(() => splitCommand(c)).toThrow());

  it('keeps operators that are inside single quotes', () => {
    expect(splitCommand(`aws logs filter-log-events --filter-pattern 'a | b; c'`)[4]).toBe('a | b; c');
  });
});

describe('patterns', () => {
  it('prefix match with alternatives and groups', () => {
    expect(matchesPrefix('aws * describe-* | aws * list-*', ['aws', 'ec2', 'describe-instances', '--max-items', '5'])).toBe(true);
    expect(matchesPrefix('aws * describe-* | aws * list-*', ['aws', 's3api', 'list-buckets'])).toBe(true);
    expect(matchesPrefix('aws logs (filter|get)-*', ['aws', 'logs', 'get-log-events'])).toBe(true);
    expect(matchesPrefix('aws logs (filter|get)-*', ['aws', 'logs', 'put-log-events'])).toBe(false);
    expect(matchesPrefix('terraform plan *', ['terraform', 'plan'])).toBe(true);
    expect(matchesPrefix('terraform plan *', ['terraform'])).toBe(false);
  });

  it('deny is a subsequence match, so leading options do not hide a command', () => {
    expect(matchesDeny('aws iam delete-*', ['aws', '--region', 'eu-west-1', 'iam', 'delete-user', '--user-name', 'x'])).toBe(true);
    expect(matchesDeny('terraform destroy *', ['terraform', '-chdir=infra', 'destroy'])).toBe(true);
    expect(matchesDeny('aws iam delete-*', ['aws', 'iam', 'list-users'])).toBe(false);
  });

  it.each([
    [['git', 'push', '--force', 'origin', 'main'], true],
    [['git', 'push', 'origin', '+main'], true],
    [['git', 'push', 'origin', '+feature:refs/heads/master'], true],
    [['git', 'push', 'origin', ':main'], true],
    [['git', 'push', '-f'], true],
    [['git', '-C', 'repo', 'push', '-fu', 'origin', 'main'], true],
    [['git', 'push', '--force', 'origin', 'fix/plat-1'], false],
    [['git', 'push', 'origin', 'main'], false],
    [['git', 'push', '-u', 'origin', 'fix/plat-1'], false],
    [['devops-operator', 'secret', 'set', 'acme', 'aws-source'], true],
    [['/usr/local/bin/devops-operator', 'secret', 'ls'], true],
    [['devops-operator-keyring', '-socket', '/tmp/x'], true],
    [['security', 'find-generic-password', '-s', 'devops-operator/acme/aws-source', '-w'], true],
    [['secret-tool', 'lookup', 'service', 'x'], true],
    [['devops-operator', 'task', 'list'], false],
  ])('built-in X for %j = %s', (argv, isX) => expect(builtinX(argv) !== undefined).toBe(isX));
});

describe('decide: cli', () => {
  it('reads are allowed', () => {
    expect(run(cli('aws-cli', 'aws ec2 describe-instances'))).toMatchObject({ verdict: 'allow', tier: 'R', tool: 'describe' });
    expect(run(cli('terraform-cli', 'terraform plan -out=tfplan'))).toMatchObject({ verdict: 'allow', tier: 'R', tool: 'plan' });
  });

  it('deny patterns are X, before any tool entry', () => {
    expect(run(cli('aws-cli', 'aws iam delete-user --user-name bob'))).toMatchObject({ verdict: 'deny', tier: 'X' });
    expect(run(cli('terraform-cli', 'terraform destroy -auto-approve'))).toMatchObject({ verdict: 'deny', tier: 'X' });
  });

  it('a tool entry the agent is not allowed is denied, even if the server declares it', () => {
    // terraform-specialist has fmt/validate/plan/show, not apply
    expect(run(cli('terraform-cli', 'terraform apply tfplan'))).toMatchObject({ verdict: 'deny', tool: 'apply', reason: expect.stringContaining('allow list') });
    // aws "write" is W1 but the agent only has describe + logs
    expect(run(cli('aws-cli', 'aws s3 rm s3://bucket/key'))).toMatchObject({ verdict: 'deny', tool: 'write' });
  });

  it('commands not declared by the server are denied', () => {
    expect(run(cli('terraform-cli', 'terraform import aws_s3_bucket.b b'))).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('not declared') });
  });

  it('shell syntax is denied with a reason', () => {
    expect(run(cli('terraform-cli', 'terraform plan; terraform apply -auto-approve'))).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('shell operator') });
  });

  it('a server the agent was not given is denied', () => {
    expect(run(cli('aws-cli', 'aws ec2 describe-instances'), { agent: 'coordinator' })).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('not granted') });
  });

  it('a cli call to an mcp server is denied', () => {
    expect(run(cli('github-mcp', 'get_file'))).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('mcp-stdio') });
  });
});

describe('decide: mcp', () => {
  it('maps tool names through server globs', () => {
    expect(run(mcp('github-mcp', 'get_file_contents'))).toMatchObject({ verdict: 'allow', tier: 'R', tool: 'get_*' });
    expect(run(mcp('github-mcp', 'create_pull_request'), { env: 'dev' })).toMatchObject({ verdict: 'allow', tier: 'W0' });
  });

  it('W0 needs approval where the environment says so', () => {
    expect(run(mcp('github-mcp', 'create_pull_request'), { env: 'prod' })).toMatchObject({ verdict: 'ask', tier: 'W0', fourEyes: true, approvers: ['platform-lead'] });
  });

  it('an environment not in the policy gets the strictest rule', () => {
    expect(run(mcp('github-mcp', 'create_branch'), { env: 'qa' })).toMatchObject({ verdict: 'ask', fourEyes: true, reason: expect.stringContaining('strictest') });
  });

  it('server deny and missing allow are denied', () => {
    expect(run(mcp('github-mcp', 'delete_repository'))).toMatchObject({ verdict: 'deny', tier: 'X' });
    expect(run(mcp('github-mcp', 'merge_pull_request'))).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('allow list') });
  });

  it('a pattern posing as a tool name is refused', () => {
    expect(run(mcp('github-mcp', 'merge_*'))).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('bad tool name') });
  });

  it('the coordinator allow list narrows the atlassian server', () => {
    expect(run(mcp('atlassian-mcp', 'searchConfluencePages'), { agent: 'coordinator' })).toMatchObject({ verdict: 'allow', tier: 'R' });
    expect(run(mcp('atlassian-mcp', 'createConfluencePage'), { agent: 'coordinator' })).toMatchObject({ verdict: 'deny' });
  });
});

describe('decide: autonomy, deny table, budgets', () => {
  it('dry-run (the default) allows reads and denies writes, saying what it would have done', () => {
    const dry = { ...basePolicy };
    delete (dry as { autonomy?: string }).autonomy;
    expect(run(cli('aws-cli', 'aws ec2 describe-instances'), { policy: dry })).toMatchObject({ verdict: 'allow' });
    expect(run(mcp('github-mcp', 'create_branch'), { policy: dry })).toMatchObject({ verdict: 'deny', wouldBe: 'allow', reason: expect.stringContaining('dry-run') });
  });

  it('assisted asks for every W0 write', () => {
    expect(run(mcp('github-mcp', 'create_branch'), { policy: { ...basePolicy, autonomy: 'assisted' } })).toMatchObject({ verdict: 'ask' });
  });

  it('W1 always asks; X always denies', () => {
    expect(decideTier(auto, 'W1', 'dev')).toMatchObject({ verdict: 'ask', approvers: ['platform-lead'] });
    expect(decideTier(auto, 'X', 'dev')).toMatchObject({ verdict: 'deny' });
  });

  it('the deny table blocks a matching context', () => {
    const d = decide({
      policy: auto, agent: agent('terraform-specialist'), servers, env: 'dev', call: cli('aws-cli', 'aws ec2 describe-instances'),
      denyKeys: ['aws:111111111111'], isDenied: (k) => (k.includes('aws:111111111111') ? { key: 'aws:111111111111', reason: 'freeze' } : undefined),
    });
    expect(d).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('freeze') });
  });

  it('spent budgets deny', () => {
    const base = { policy: auto, agent: agent('terraform-specialist'), servers, env: 'dev', call: cli('aws-cli', 'aws ec2 describe-instances') };
    expect(decide({ ...base, spentUsd: { task: 5 } })).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('task budget') });
    expect(decide({ ...base, spentUsd: { day: 30 } })).toMatchObject({ verdict: 'deny', reason: expect.stringContaining('daily budget') });
    expect(decide({ ...base, spentUsd: { task: 4.99, day: 29 } })).toMatchObject({ verdict: 'allow' });
  });
});
