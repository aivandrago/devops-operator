/** Renaming a profile whose record is the embedded store (state/record-rename.ts, core/profile-rename.ts). */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectionStoreFor, loadKurwa, moveProfileKey, openProfileConfig, openProfileState, peopleStoreFor, profileIdOf, profileMaster, RecordProfile } from '@devops-operator/state';
import { renamePending, renameProfileData } from '@devops-operator/core';

const able = (() => { try { return !!process.env.DOP_KURWA_ADDON && !!loadKurwa().Store.backup; } catch { return false; } })();
const VARS = ['DOP_STORE', 'DOP_STORE_RECORD_NO_BACKUP', 'DOP_BACKUP_DIR'] as const;
const doc = (kind: string, name: string, workspace?: string, spec: Record<string, unknown> = {}) => ({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind, metadata: { name, ...(workspace ? { workspace } : {}) }, spec });

describe.skipIf(!able)('renaming a profile in the embedded store', () => {
  const was = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
  beforeEach(() => { for (const v of VARS) delete process.env[v]; process.env.DOP_STORE = 'kurwa-embedded'; process.env.DOP_STORE_RECORD_NO_BACKUP = 'accept'; });
  afterEach(() => { for (const v of VARS) if (was[v] === undefined) delete process.env[v]; else process.env[v] = was[v]; });
  const key = randomBytes(32);

  /** A profile acme with something in every place that names it. */
  function world() {
    const root = mkdtempSync(join(tmpdir(), 'dop-rns-'));
    const st = openProfileState(root, 'acme');
    st.upsertTask({ key: 'T-1', workspace: 'acme', title: 'one task', state: 'New', pins: { 'Agent/acme/coordinator': 'h1', 'Agent/_shared/x': 'h2' } });
    st.addDecision({ workspace: 'acme', once: 'q1', createdBy: 'bot', title: 'A question', question: 'yes?', options: [{ id: 'yes', label: 'Yes' }], allowText: false, urgency: 'normal', answerers: ['anna'], tags: [] } as never);
    st.addDeny('workspace:acme', 'rename test');
    st.audit({ actor: 'core', kind: 'cred.probe', data: { workspace: 'acme' } });
    const k = st.knowledge('acme');
    k.addFact({ node: 'service:billing', text: 'Invoices are made at midnight', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    k.putFile({ service: 'billing', repo: 'gitea:x/billing', path: 'docs/a.md', sha: 'a1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Restart', text: 'Scale the deployment to zero, then back to two replicas.' }], links: [{ target: 'b.md', kind: 'md', to: 'docs/b.md' }] });
    const c = openProfileConfig(root, 'acme');
    c.save({ kind: 'Workspace', name: 'acme', doc: doc('Workspace', 'acme', undefined, { title: 'Acme' }), by: 'anna', why: 'first' });
    c.save({ kind: 'Source', workspace: 'acme', name: 's', doc: doc('Source', 's', 'acme', { type: 'skt' }), by: 'anna', why: 'first' });
    connectionStoreFor(c, 'acme', () => key).put({ name: 'linear', provider: 'linear', public: { site: 'x' }, secret: { token: 'fixture-token' }, by: 'anna' });
    peopleStoreFor(c, 'acme', () => key).put({ name: 'dana', secret: 'FIXTURESEED', roles: ['platform-lead'] });
    c.close(); st.close();
    return root;
  }
  const look = (root: string, ws: string) => {
    const st = openProfileState(root, ws);
    const c = openProfileConfig(root, ws);
    try {
      const k = st.knowledge(ws);
      return {
        task: st.getTask('T-1'), decisions: st.listDecisions({ workspace: ws }).map((d) => d.title), denied: !!st.isDenied([`workspace:${ws}`]), audit: st.verifyAudit(),
        fact: k.search({ text: 'invoices midnight', nodes: ['service:billing'], limit: 3 }).map((h) => h.kind), chunk: k.search({ text: 'scale replicas', nodes: ['service:billing'], limit: 3 }).map((h) => h.kind),
        links: k.links({ service: 'billing', repo: 'gitea:x/billing', to: 'docs/b.md' }).length,
        token: connectionStoreFor(c, ws, () => key).open('linear').secret.token, seed: peopleStoreFor(c, ws, () => key).secret('dana'), people: peopleStoreFor(c, ws, () => key).list().map((p) => p.name),
        running: c.running().map((v) => ({ kind: v.kind, ws: v.workspace, name: v.name, doc: v.doc as unknown as { metadata: unknown; spec: Record<string, unknown> } })),
      };
    } finally { c.close(); st.close(); }
  };

  it('moves everything that names the profile, search and sign-in go on, and moves back', () => {
    const root = world();
    const log: string[] = [];
    const r = renameProfileData({ dataRoot: root, from: 'acme', to: 'hs', masterKey: () => key, workspaceDoc: doc('Workspace', 'hs', undefined, { title: 'Hypersurgery', aliases: ['acme'] }), log: (s) => log.push(s) })!;
    expect(r.state).toMatchObject({ tasks: 1, decisions: 1, deny: 1, knowledge_facts: 1, knowledge_chunks: 1, knowledge_kb_links: 1 });
    expect(r.config).toMatchObject({ connections: 1, people: 1 });
    expect(readlinkSync(join(root, 'acme'))).toBe('hs');
    expect(readdirSync(join(root, 'hs')).filter((n) => n !== 'kurwa')).toEqual([expect.stringMatching(/^acme-before-rename-hs-/)]);
    expect(readdirSync(root).sort()).toEqual(['acme', 'hs', ...readdirSync(root).filter((n) => n === 'profiles.json')].sort());
    const got = look(root, 'hs');
    expect(got).toMatchObject({ task: { workspace: 'hs', pins: { 'Agent/hs/coordinator': 'h1', 'Agent/_shared/x': 'h2' } }, decisions: ['A question'], denied: true, audit: { ok: true }, fact: ['fact'], chunk: ['chunk'], links: 1, token: 'fixture-token', seed: 'FIXTURESEED', people: ['dana'] });
    expect(got.running.find((v) => v.kind === 'Workspace')).toMatchObject({ name: 'hs', doc: { metadata: { name: 'hs' }, spec: { title: 'Hypersurgery', aliases: ['acme'] } } });
    expect(got.running.find((v) => v.kind === 'Source')).toMatchObject({ ws: 'hs', doc: { metadata: { workspace: 'hs' } } });
    // the same question asked again under the new name is the one that is there
    const st = openProfileState(root, 'hs');
    st.addDecision({ workspace: 'hs', once: 'q1', createdBy: 'bot', title: 'again', question: 'yes?', options: [{ id: 'yes', label: 'Yes' }], allowText: false, urgency: 'normal', answerers: ['anna'], tags: [] } as never);
    expect(st.listDecisions({ workspace: 'hs' })).toHaveLength(1);
    st.close();
    expect(renamePending(root, 'acme', 'hs')).toBe(false);
    renameProfileData({ dataRoot: root, from: 'hs', to: 'acme', masterKey: () => key });
    expect(lstatSync(join(root, 'acme')).isSymbolicLink()).toBe(false);
    expect(look(root, 'acme')).toMatchObject({ task: { workspace: 'acme' }, denied: true, audit: { ok: true }, fact: ['fact'], chunk: ['chunk'], links: 1, token: 'fixture-token', seed: 'FIXTURESEED' });
  });

  it('a profile with a key of its own keeps it, and its id, under the new name (issue 574)', () => {
    const root = world();
    const c = openProfileConfig(root, 'acme');
    expect(moveProfileKey(c, 'acme', () => key)).toMatchObject({ moved: true, connections: 1, people: 1 });
    const id = profileIdOf(c);
    c.close();
    renameProfileData({ dataRoot: root, from: 'acme', to: 'hs', masterKey: () => key });
    const n = openProfileConfig(root, 'hs');
    try {
      expect(profileIdOf(n)).toBe(id);
      const k = profileMaster(n, () => key);
      expect(connectionStoreFor(n, 'hs', k).open('linear').secret.token).toBe('fixture-token');
      expect(peopleStoreFor(n, 'hs', k).secret('dana')).toBe('FIXTURESEED');
      expect(() => connectionStoreFor(n, 'hs', () => key).open('linear')).toThrow(/another key/);
    } finally { n.close(); }
  });

  it('changes nothing with another key, or while another dop has the store open', () => {
    const root = world();
    expect(() => renameProfileData({ dataRoot: root, from: 'acme', to: 'hs', masterKey: () => randomBytes(32) })).toThrow(/was not encrypted for profile acme; nothing was changed/);
    expect(() => renameProfileData({ dataRoot: root, from: 'acme', to: 'hs' })).toThrow(/key of the credential store is needed/);
    const st = openProfileState(root, 'acme');
    expect(() => renameProfileData({ dataRoot: root, from: 'acme', to: 'hs', masterKey: () => key })).toThrow(/stop it first; nothing was changed/);
    st.close();
    expect(readdirSync(root)).toEqual(['acme']);
    expect(readdirSync(join(root, 'acme'))).toEqual(['kurwa']);
    expect(look(root, 'acme')).toMatchObject({ task: { workspace: 'acme' }, token: 'fixture-token' });
  });

  it('a stop on the way: the next start goes on, with the store as it was or the renamed one', () => {
    const root = world();
    // stopped between the two renames of the folders, with a half-made copy beside
    renameSync(join(root, 'acme', 'kurwa'), join(root, 'acme', '.kurwa-before-rename'));
    mkdirSync(join(root, '.rename-acme', 'kurwa'), { recursive: true });
    expect(renamePending(root, 'acme', 'hs')).toBe(true);
    renameProfileData({ dataRoot: root, from: 'acme', to: 'hs', masterKey: () => key });
    expect(look(root, 'hs')).toMatchObject({ task: { workspace: 'hs' }, token: 'fixture-token', seed: 'FIXTURESEED' });
    // stopped after the store took its place, before the profile's folder moved: done again, nothing left to change
    rmSync(join(root, 'acme'));
    renameSync(join(root, 'hs'), join(root, 'acme'));
    const r = renameProfileData({ dataRoot: root, from: 'acme', to: 'hs', masterKey: () => key })!;
    expect([r.state, r.config]).toEqual([{}, {}]);
    expect(readdirSync(join(root, 'hs')).filter((n) => n.startsWith('acme-before-rename-hs-'))).toHaveLength(2);
    expect(look(root, 'hs')).toMatchObject({ task: { workspace: 'hs' }, audit: { ok: true }, chunk: ['chunk'] });
    expect(existsSync(join(root, '.rename-acme'))).toBe(false);
  });

  it('the copies go to the backup folder, and are the store as it was', () => {
    const root = world();
    process.env.DOP_BACKUP_DIR = mkdtempSync(join(tmpdir(), 'dop-rnb-'));
    const r = renameProfileData({ dataRoot: root, from: 'acme', to: 'hs', masterKey: () => key })!;
    expect(r.backups[0]!.startsWith(process.env.DOP_BACKUP_DIR)).toBe(true);
    const back = mkdtempSync(join(tmpdir(), 'dop-rnc-'));
    renameSync(r.backups[0]!, join(back, 'kurwa'));
    const p = RecordProfile.open(back);
    expect(p.rows.t('tasks').get('T-1')).toMatchObject({ workspace: 'acme' });
    p.release();
  });
});
