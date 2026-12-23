/**
 * Who approves a profile proposal, judged by what it gives (profileTier), the same rule as Settings proposals:
 * a new empty profile grants nothing, so anyone signed in approves it, its author too; a profile that brings
 * credentials (a copy, a template) needs a second person, or the solo owner signed in with a code who types the
 * name; an MCP token or a Hyperhands seat never approves.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ProfileManager, Settings, profileTier, soloState, type ConnectionService, type SoloApproval } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-papprove-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(join(dir, 'agents'), { overrides }), apply: () => undefined });
  const started: string[] = [];
  const m = new ProfileManager({
    dataRoot: join(dir, 'data'), folderNames: () => ['acme'],
    handles: () => [{ name: 'acme', settings, store, config, connections: { list: () => [] } as unknown as ConnectionService }],
    load: (overrides) => loadCatalogue(join(dir, 'agents'), { overrides, folder: false }),
    start: async (name) => { started.push(name); },
    stop: async () => undefined,
  });
  return { m, store, started };
}

const anna = { name: 'anna', roles: ['platform-lead'], profile: 'acme' };
const bob = { name: 'bob', roles: ['platform-lead'], profile: 'acme' };
const carl = { name: 'carl', roles: [], profile: 'acme' };
const ON = soloState('anna', ['anna']);
const solo = (o: Partial<SoloApproval> = {}): SoloApproval => ({ state: ON, via: 'code', confirm: 'lab', ...o });
const yes = () => true;

describe('profile proposals: the tier', () => {
  it('only a new empty profile grants nothing; a copy, a template, archive, restore, delete and move are W1', () => {
    expect(profileTier({ op: 'create', input: { name: 'x', title: 'X' } })).toMatchObject({ tier: 'now', why: [expect.stringContaining('grants nothing')] });
    expect(profileTier({ op: 'create', input: { name: 'x', title: 'X', from: 'acme', copy: ['Credential'] } })).toMatchObject({ tier: 'W1', why: ['it copies Credential from acme'] });
    expect(profileTier({ op: 'create', input: { name: 'x', title: 'X', from: 'acme', copy: [] } }).tier).toBe('W1');
    expect(profileTier({ op: 'create', input: { name: 'x', title: 'X', template: { id: 't' } } }).tier).toBe('W1');
    for (const op of ['archive', 'restore', 'delete', 'move'] as const) expect(profileTier({ op, input: { name: 'x' } }).tier).toBe('W1');
  });
});

describe('profile proposals: who approves', () => {
  it('a new empty profile: its author approves it, and so does anyone signed in, also without the W1 role', async () => {
    const { m, store, started } = world();
    const p = m.propose('create', { name: 'awds', title: 'A' }, anna, yes);
    expect(p).toMatchObject({ status: 'proposed', tier: 'now', approvers: [] });
    expect(await m.approve(p.id, anna)).toMatchObject({ status: 'approved', op: 'create', name: 'awds' });
    expect(started).toEqual(['awds']);
    expect(store.auditOf(['profile.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { id: p.id, proposedBy: 'anna', self: true, tier: 'now' } });
    const q = m.propose('create', { name: 'other', title: 'O' }, anna, yes);
    expect(await m.approve(q.id, carl)).toMatchObject({ status: 'approved' });
  });

  it('a profile that brings a credential needs a second person who may approve W1, unless its author is the solo owner', async () => {
    const { m, store } = world();
    const p = m.propose('create', { name: 'lab', title: 'Lab', from: 'acme', copy: ['Credential'] }, anna, yes);
    expect(p).toMatchObject({ tier: 'W1', approvers: ['platform-lead'], because: ['it copies Credential from acme'] });
    await expect(m.approve(p.id, anna)).rejects.toThrow('a second person approves it, because it copies Credential from acme');
    await expect(m.approve(p.id, carl)).rejects.toThrow('may not approve a W1 change');
    // the solo path: a code sign-in, the name typed, solo mode on, the owner's own change
    await expect(m.approve(p.id, anna, undefined, solo({ via: 'token' }))).rejects.toThrow('not a token');
    await expect(m.approve(p.id, anna, undefined, solo({ confirm: 'nope' }))).rejects.toThrow('type "lab" to confirm');
    await expect(m.approve(p.id, anna, undefined, solo({ state: soloState('anna', ['anna', 'bob']) }))).rejects.toThrow('solo owner mode is off');
    await expect(m.approve(p.id, bob, undefined, solo())).rejects.toThrow('only the solo owner anna');
    await expect(m.approve(p.id, anna, undefined, solo())).resolves.toMatchObject({ status: 'approved', name: 'lab' });
    expect(store.auditOf(['profile.approved']).at(-1)).toMatchObject({ actor: 'anna', data: { self: true, solo: true, tier: 'W1' } });
  });

  it('someone else\'s W1 proposal: a second person approves it the usual way, not by the solo button', async () => {
    const { m } = world();
    const p = m.propose('create', { name: 'lab', title: 'Lab', from: 'acme', copy: ['Credential'] }, bob, yes);
    await expect(m.approve(p.id, anna, undefined, solo())).rejects.toThrow('not your own');
    await expect(m.approve(p.id, anna)).resolves.toMatchObject({ status: 'approved' });
  });

  it('an MCP token or a Hyperhands seat never approves, not even an empty profile', async () => {
    const { m } = world();
    const p = m.propose('create', { name: 'awds', title: 'A' }, anna, yes);
    await expect(m.approve(p.id, { name: 'mcp:bot', roles: [], profile: 'acme' })).rejects.toThrow('never by an MCP token');
    await expect(m.approve(p.id, { name: 'hyperhands:s1', roles: ['platform-lead'], profile: 'acme' })).rejects.toThrow('never by an MCP token');
    await expect(m.approve(p.id, { name: 'x', roles: ['mcp:any'], profile: 'acme' })).rejects.toThrow('never by an MCP token');
    const w = m.propose('create', { name: 'lab', title: 'Lab', from: 'acme', copy: ['Credential'] }, anna, yes);
    await expect(m.approve(w.id, { name: 'mcp:anna', roles: ['platform-lead'], profile: 'acme' }, undefined, solo())).rejects.toThrow('never by an MCP token');
  });
});
