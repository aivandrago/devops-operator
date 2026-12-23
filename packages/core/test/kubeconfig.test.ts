import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Broker, awsSts, kubeconfig, makeRedactor, parseCluster, type ExecFn } from '../src/index.js';

const T0 = Date.UTC(2026, 11, 4, 9);
const ROOT = 'AKI\x41ROOTSOURCEKEY0001:rootSecretAccessKey0000000000000000000000';

function setup(grant: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'agents/terraform-specialist.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('credentials: [aws-nonprod, gh-app]', `credentials: [${grant}]`));
  const cat = loadCatalogue(dir);
  expect(cat.ok).toBe(true);
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const exec: ExecFn = async (argv, env) => {
    calls.push({ argv, env });
    if (argv[1] === 'sts') return { code: 0, stderr: '', stdout: JSON.stringify({ Credentials: { AccessKeyId: 'ASI\x41TASKSESSION00001', SecretAccessKey: 'sessionSecretValue000000000000000000000000', SessionToken: 'tok'.padEnd(120, 'x'), Expiration: new Date(T0 + 3_600_000).toISOString() } }) };
    if (argv[1] === 'eks') return { code: 0, stderr: '', stdout: JSON.stringify({ cluster: { endpoint: 'https://ABC.gr7.eu-west-1.eks.amazonaws.com', certificateAuthority: { data: 'LS0tCA==' } } }) };
    return { code: 0, stdout: '', stderr: '' };
  };
  const store = new SqliteStateStore(':memory:', { now: () => T0 });
  const broker = new Broker({ store, catalogue: cat, workspace: 'acme', keyring: { get: async () => ROOT }, minters: [awsSts(exec), kubeconfig(exec)], redact: makeRedactor(), now: () => T0 });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing', playbook: 'p6-terraform-change' });
  return { store, broker, calls };
}

describe('kubeconfig', () => {
  it('parses cluster names', () => {
    expect(parseCluster('eks:staging')).toEqual({ kind: 'eks', name: 'staging' });
    expect(parseCluster('gke:globex-stg/europe-west4/main')).toEqual({ kind: 'gke', project: 'globex-stg', location: 'europe-west4', name: 'main' });
    expect(() => parseCluster('staging')).toThrow();
  });

  it('EKS: endpoint from describe-cluster with the task session, token only through the exec plugin, revoked with the session', async () => {
    const { store, broker, calls } = setup('aws-nonprod, eks-staging');
    const m = await broker.mint('PLAT-1', 'eks-staging', 'plan');
    const describe = calls.find((c) => c.argv[1] === 'eks')!;
    expect(describe.argv).toEqual(['aws', 'eks', 'describe-cluster', '--name', 'staging', '--region', 'eu-west-1', '--output', 'json']);
    expect(describe.env.AWS_ACCESS_KEY_ID).toBe('ASI\x41TASKSESSION00001'); // the session, never the root key
    const kc = JSON.parse(m.files!['kube/config']!);
    expect(kc.clusters[0].cluster).toEqual({ server: 'https://ABC.gr7.eu-west-1.eks.amazonaws.com', 'certificate-authority-data': 'LS0tCA==' });
    expect(kc.users[0].user.exec).toMatchObject({ command: 'aws', args: ['eks', 'get-token', '--cluster-name', 'staging', '--region', 'eu-west-1', '--output', 'json'], interactiveMode: 'Never' });
    expect(m.files!['kube/config']).not.toMatch(/token:|sessionSecret/);
    expect(m.env).toMatchObject({ KUBECONFIG: '~/.dop/kube/config', AWS_ACCESS_KEY_ID: 'ASI\x41TASKSESSION00001' });

    expect(store.listLeases({ task: 'PLAT-1' }).map((l) => l.credential)).toEqual(['aws-nonprod', 'eks-staging']);
    const ended = await broker.revokeTask('PLAT-1');
    expect(ended.map((l) => l.status)).toEqual(['revoked', 'revoked']);
    expect(calls.some((c) => c.argv[2] === 'put-role-policy')).toBe(true);
    expect(store.exportAudit()).not.toContain('rootSecretAccessKey');
  });

  it('the session it rides on must be granted too', async () => {
    const { broker } = setup('eks-staging');
    await expect(broker.mint('PLAT-1', 'eks-staging', 'plan')).rejects.toThrow(/aws-nonprod: not granted/);
  });
});
