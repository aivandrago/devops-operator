import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { envFromFiles } from '../src/env-files.js';

describe('settings from files (DOP_TOKEN_FILE and friends)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dop-envfile-'));
  const file = (name: string, body: string) => { const p = join(dir, name); writeFileSync(p, body); return p; };

  it('reads NAME from NAME_FILE without the final newline', () => {
    const env: NodeJS.ProcessEnv = { DOP_TOKEN_FILE: file('token', 'x'.repeat(40) + '\n'), DOP_TOKEN_NAME_FILE: file('name', 'admin'), DOP_TOKEN_ROLES_FILE: file('roles', 'platform-lead,sre\r\n') };
    expect(envFromFiles(env)).toBeUndefined();
    expect(env.DOP_TOKEN).toBe('x'.repeat(40));
    expect(env.DOP_TOKEN_NAME).toBe('admin');
    expect(env.DOP_TOKEN_ROLES).toBe('platform-lead,sre');
  });

  it('leaves the environment alone without *_FILE', () => {
    const env: NodeJS.ProcessEnv = { DOP_TOKEN: 'y'.repeat(40) };
    expect(envFromFiles(env)).toBeUndefined();
    expect(env).toEqual({ DOP_TOKEN: 'y'.repeat(40) });
  });

  it('refuses both NAME and NAME_FILE, and a file it cannot read, without saying what is in them', () => {
    const both: NodeJS.ProcessEnv = { DOP_TOKEN: 'secret-value-1234567890-1234567890', DOP_TOKEN_FILE: file('t2', 'other') };
    const e1 = envFromFiles(both);
    expect(e1).toMatch(/DOP_TOKEN and DOP_TOKEN_FILE are both set/);
    expect(e1).not.toContain('secret-value');
    const missing: NodeJS.ProcessEnv = { DOP_TOKEN_FILE: join(dir, 'nope') };
    expect(envFromFiles(missing)).toMatch(/DOP_TOKEN_FILE: cannot read .*ENOENT/);
    expect(missing.DOP_TOKEN).toBeUndefined();
  });

  it('only the listed names', () => {
    const env: NodeJS.ProcessEnv = { OTHER_FILE: file('o', 'v') };
    expect(envFromFiles(env)).toBeUndefined();
    expect(env.OTHER).toBeUndefined();
  });
});
