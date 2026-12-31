import { mkdirSync, mkdtempSync, statSync, symlinkSync } from 'node:fs';
import { namespaceName } from '@devops-operator/state';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clusterNamespaceClash, profileNameProblem, profileRegistry, strictPolicy } from '../src/profiles.js';

describe('profile names', () => {
  it('a DNS label, not a reserved word', () => {
    for (const ok of ['lab', 'client-b', 'a', 'x1', 'a'.repeat(63)]) expect(profileNameProblem(ok), ok).toBeUndefined();
    for (const bad of ['', 'Lab', 'a_b', '-a', 'a-', 'a'.repeat(64), 'a.b', '../x', 'api', 'manage', 'requests', 'trash']) expect(profileNameProblem(bad), bad).toBeDefined();
    expect(profileNameProblem(undefined)).toBe('a name is needed');
  });
});

describe('a new profile in the store cluster', () => {
  const kurwa = { DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: 'a:7700' };
  it('is refused when its namespace is an existing profile\'s, or when the names have no prefix (NS=none)', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'dop-ns-')), 'data');
    mkdirSync(join(root, 'hs'), { recursive: true });
    mkdirSync(join(root, 'cloud'));
    // the embedded store keeps each profile apart on disk: nothing to check
    const long = 'q'.repeat(50), short = namespaceName(long);
    mkdirSync(join(root, long));
    expect(clusterNamespaceClash(root, short, ['hs', 'cloud'], {})).toBeUndefined();
    expect(clusterNamespaceClash(root, 'lab', ['hs', 'cloud'], kurwa)).toBeUndefined();
    expect(clusterNamespaceClash(root, `${'q'.repeat(50)}r`, [], kurwa)).toBeUndefined();
    // a data folder, a known name or an archived one
    expect(clusterNamespaceClash(root, short, [], kurwa)).toBe(`name: ${short} would share the store cluster's namespace "${short}" with the profile ${long}, and so its state: choose another name`);
    expect(clusterNamespaceClash(root, long, [short], kurwa)).toMatch(/would share the store cluster's namespace/);
    // a linked (renamed) profile is the folder it links to
    symlinkSync(join(root, 'hs'), join(root, 'sandbox'));
    expect(clusterNamespaceClash(root, 'lab', [], kurwa)).toBeUndefined();
    // no prefix: one profile only
    expect(clusterNamespaceClash(root, 'lab', [], { ...kurwa, DOP_STORE_CLUSTER_NS: 'none' })).toMatch(/DOP_STORE_CLUSTER_NS=none .*one profile only/);
    const empty = join(mkdtempSync(join(tmpdir(), 'dop-ns-')), 'data');
    expect(clusterNamespaceClash(empty, 'lab', [], { ...kurwa, DOP_STORE_CLUSTER_NS: 'none' })).toBeUndefined();
  });
});

describe('the profile registry', () => {
  it('is written whole, 0600, and keeps open proposals', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-reg-'));
    const r = profileRegistry(join(dir, 'data'));
    expect(r.read()).toMatchObject({ profiles: [], archived: {}, requests: [], next: 1 });
    r.update((f) => {
      f.profiles.push({ name: 'lab', title: 'Lab', created: 1, by: 'anna' });
      for (let i = 0; i < 250; i++) f.requests.push({ id: f.next++, op: 'create', profile: 'acme', by: 'anna', at: i, why: '', input: {}, status: i === 3 ? 'proposed' : 'rejected', summary: '' });
    });
    expect(statSync(join(dir, 'data', 'profiles.json')).mode & 0o777).toBe(0o600);
    const f = r.read();
    expect(f.requests.length).toBe(201);
    expect(f.requests.some((x) => x.id === 4 && x.status === 'proposed')).toBe(true);
    expect(f.next).toBe(251);
    expect(r.names()).toEqual(['lab']);
    r.update((x) => { x.archived.lab = { at: 2, by: 'bob' }; });
    expect(r.names()).toEqual([]);
    expect(r.names({ archived: true })).toEqual(['lab']);
    expect(r.isArchived('lab')).toBe(true);
  });

  it('a new profile starts with the strictest rules', () => {
    const p = strictPolicy('lab', []) as { metadata: { workspace: string }; spec: { autonomy: string; environments: Record<string, { W0: string; fourEyes: boolean }>; approvers: { W1: string[] } } };
    expect(p.metadata.workspace).toBe('lab');
    expect(p.spec.autonomy).toBe('dry-run');
    for (const r of Object.values(p.spec.environments)) expect(r).toMatchObject({ W0: 'approve', fourEyes: true });
    expect(p.spec.approvers.W1).toEqual(['platform-lead']);
    expect((strictPolicy('lab', ['ops']) as typeof p).spec.approvers.W1).toEqual(['ops']);
  });
});
