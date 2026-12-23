import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { profileNameProblem, profileRegistry, strictPolicy } from '../src/profiles.js';

describe('profile names', () => {
  it('a DNS label, not a reserved word', () => {
    for (const ok of ['lab', 'client-b', 'a', 'x1', 'a'.repeat(63)]) expect(profileNameProblem(ok), ok).toBeUndefined();
    for (const bad of ['', 'Lab', 'a_b', '-a', 'a-', 'a'.repeat(64), 'a.b', '../x', 'api', 'manage', 'requests', 'trash']) expect(profileNameProblem(bad), bad).toBeDefined();
    expect(profileNameProblem(undefined)).toBe('a name is needed');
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
