/**
 * The rename of the resources' apiVersion (docs/cli.md): devops-operator/v1alpha1 → dop.hypersurgery.dev/v1alpha1.
 * dop reads both as the current one, writes the current one, and `dop admin migrate-resources` rewrites what config.db
 * holds: idempotent, with a dry run, a copy before it writes, and --back for a rollback.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_VERSION, LEGACY_API_VERSIONS, jsonSchemas, parseResources, toYaml, withCurrentApiVersion } from '@devops-operator/resources';
import { ConfigStore } from '@devops-operator/state';
import { run } from '../src/main.js';

const OLD = 'devops-operator/v1alpha1';
const NEW = 'dop.hypersurgery.dev/v1alpha1';
const source = (apiVersion: string, enabled = true) => ({ apiVersion, kind: 'Source', metadata: { name: 'skt' }, spec: { type: 'skt', enabled } });

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('apiVersion: read both, write the new one', () => {
  it('the names', () => {
    expect(API_VERSION).toBe(NEW);
    expect(LEGACY_API_VERSIONS).toEqual([OLD]);
  });

  it('a document with the old apiVersion is Ready, read as the new one, with the same hash', () => {
    const [o] = parseResources(toYaml(source(OLD)), 'old.yaml');
    const [n] = parseResources(toYaml(source(NEW)), 'new.yaml');
    expect(o!.status).toBe('Ready');
    expect(o!.errors).toEqual([]);
    expect((o!.resource as unknown as { apiVersion: string }).apiVersion).toBe(NEW);
    expect(o!.hash).toBe(n!.hash);
    // written back (export, the editor): the new one
    expect(toYaml(o!.resource)).toContain(`apiVersion: ${NEW}`);
  });

  it('anything else is still refused', () => {
    const [x] = parseResources(toYaml(source('other/v1')), 'x.yaml');
    expect(x!.status).toBe('Invalid');
    expect(x!.errors.join(' ')).toContain('/apiVersion');
  });

  it('the JSON Schema names both, for editors with old files', () => {
    const s = jsonSchemas().Source as { properties: { apiVersion: { anyOf: { const: string }[] } } };
    expect(s.properties.apiVersion.anyOf.map((x) => x.const)).toEqual([NEW, OLD]);
  });

  it('withCurrentApiVersion: a copy with the new one, others unchanged', () => {
    const d = source(OLD);
    expect(withCurrentApiVersion(d).apiVersion).toBe(NEW);
    expect(d.apiVersion).toBe(OLD);
    const x = source('other/v1');
    expect(withCurrentApiVersion(x)).toBe(x);
  });
});

describe('config.db: rewriteApiVersion and dop admin migrate-resources', () => {
  function profile(root: string, name: string) {
    mkdirSync(join(root, name), { recursive: true });
    const c = new ConfigStore(join(root, name, 'config.db'));
    c.save({ kind: 'Source', workspace: name, name: 'skt', doc: source(OLD, false), by: 'anna', why: 'v1' });
    c.save({ kind: 'Source', workspace: name, name: 'skt', doc: source(OLD, true), by: 'anna', why: 'v2' });
    c.propose({ kind: 'Source', workspace: name, name: 'skt', doc: source(OLD, false), by: 'anna', why: 'off?' });
    c.save({ kind: 'Policy', workspace: name, name: 'p', doc: { apiVersion: NEW, kind: 'Policy', metadata: { name: 'p' }, spec: {} }, by: 'anna', why: 'new already' });
    c.close();
  }
  const versions = (f: string) => { const c = new ConfigStore(f); try { return c.history('Source', f.split('/').at(-2)!, 'skt').map((v) => [v.doc.apiVersion, v.hash]); } finally { c.close(); } };

  it('dry run counts, the run rewrites every version with its hash and keeps a copy, the second run finds nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-api-'));
    profile(root, 'acme');
    profile(root, 'globex');
    const before = versions(join(root, 'acme', 'config.db'));
    expect(before.map(([a]) => a)).toEqual([OLD, OLD, OLD]);

    const dry = await cli('admin', 'migrate-resources', '--data', root, '--dry-run', '--json');
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out).profiles).toEqual([{ profile: 'acme', versions: 4, rewritten: 3 }, { profile: 'globex', versions: 4, rewritten: 3 }]);
    expect(versions(join(root, 'acme', 'config.db'))).toEqual(before);
    expect(readdirSync(join(root, 'acme')).some((f) => f.startsWith('config.before-api-'))).toBe(false);

    const r = await cli('admin', 'migrate-resources', '--data', root);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^acme: 3 of 4 versions got apiVersion dop\.hypersurgery\.dev\/v1alpha1 \(copy before: .*config\.before-api-\d{8}T\d{6}(-\d+)?\.db\)$/m);
    const after = versions(join(root, 'acme', 'config.db'));
    expect(after.map(([a]) => a)).toEqual([NEW, NEW, NEW]);
    // each hash follows its document; the documents otherwise unchanged
    const c = new ConfigStore(join(root, 'acme', 'config.db'));
    expect(c.history('Source', 'acme', 'skt').map((v) => [v.status, v.doc])).toEqual([['superseded', source(NEW, false)], ['running', source(NEW, true)], ['proposed', source(NEW, false)]]);
    c.close();
    expect(after[1]![1]).not.toBe(before[1]![1]);
    // the copy holds the file as it was
    const copy = readdirSync(join(root, 'acme')).find((f) => f.startsWith('config.before-api-'))!;
    expect(versions(join(root, 'acme', copy)).map(([a]) => a)).toEqual([OLD, OLD, OLD]);

    const again = await cli('admin', 'migrate-resources', '--data', root, '--json');
    expect(JSON.parse(again.out).profiles.map((p: { rewritten: number }) => p.rewritten)).toEqual([0, 0]);
    expect(readdirSync(join(root, 'acme')).filter((f) => f.startsWith('config.before-api-'))).toHaveLength(1);
  });

  it('--back writes the old one again (a rollback to a build before the rename); --ws picks one profile', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-api-'));
    profile(root, 'acme');
    profile(root, 'globex');
    await cli('admin', 'migrate-resources', '--data', root);
    const b = await cli('admin', 'migrate-resources', '--data', root, '--ws', 'acme', '--back', '--json');
    expect(b.code).toBe(0);
    expect(JSON.parse(b.out)).toMatchObject({ to: OLD, profiles: [{ profile: 'acme', rewritten: 4 }] });
    expect(versions(join(root, 'acme', 'config.db')).map(([a]) => a)).toEqual([OLD, OLD, OLD]);
    expect(versions(join(root, 'globex', 'config.db')).map(([a]) => a)).toEqual([NEW, NEW, NEW]);
  });

  it('refuses a missing folder or profile', async () => {
    expect((await cli('admin', 'migrate-resources', '--data', '/nonexistent')).code).toBe(2);
    const root = mkdtempSync(join(tmpdir(), 'dop-api-'));
    expect((await cli('admin', 'migrate-resources', '--data', root, '--ws', 'nope')).code).toBe(2);
    expect(existsSync(join(root, 'nope'))).toBe(false);
  });
});
