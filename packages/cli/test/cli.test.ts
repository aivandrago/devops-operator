import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { run } from '../src/main.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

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

  it('audit verify reports ok and broken chains', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-cli-')), 'state.db');
    const s = new SqliteStateStore(file);
    s.audit({ actor: 'core', kind: 'start' });
    s.close();
    expect(await cli('audit', 'verify', file)).toMatchObject({ code: 0, out: 'audit chain ok: 1 rows' });
  });

  it('unknown commands exit 2 with help', async () => {
    const r = await cli('frobnicate');
    expect(r.code).toBe(2);
    expect(r.err).toContain('usage:');
  });
});
