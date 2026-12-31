import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RecordProfile, openProfileState, profileFile } from '../src/index.js';

// A profile's JSON files (ADR 0001 §2.3 Files): whole-file records of the profile's store; any other name is a file.
const ADDON = process.env.DOP_KURWA_ADDON;
const tmp = () => mkdtempSync(join(tmpdir(), 'dop-files-'));
const embedded = { DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_KURWA_ADDON: ADDON ?? '' };

describe('files that are not a profile\'s', () => {
  it('are files: written whole, 0600, read back, removed', () => {
    const d = tmp();
    const f = profileFile(join(d, 'profiles.json'), {});
    expect(f.where).toBe('disk');
    expect(f.exists()).toBe(false);
    expect(f.read()).toBeUndefined();
    expect(f.mtime()).toBe(-1);
    f.write('[1]');
    expect(readFileSync(join(d, 'profiles.json'), 'utf8')).toBe('[1]');
    expect(statSync(join(d, 'profiles.json')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(d, 'profiles.json.tmp'))).toBe(false);
    expect(f.mtime()).toBe(statSync(join(d, 'profiles.json')).mtimeMs);
    f.remove();
    expect(f.exists()).toBe(false);
  });
});

describe.skipIf(!ADDON)('profile files in the record mode (embedded store)', () => {
  it('are records of the open profile: no file on disk, mtime moves, removed', () => {
    const d = tmp();
    const s = openProfileState(d, 'acme', { env: embedded, log: () => undefined });
    const path = join(d, 'acme', 'device-sessions.json');
    const f = profileFile(path, embedded);
    expect(f.where).toBe('record');
    expect(f.exists()).toBe(false);
    expect(f.mtime()).toBe(-1);
    f.write('[{"a":1}]');
    expect(existsSync(path)).toBe(false);
    expect(f.read()).toBe('[{"a":1}]');
    const m1 = f.mtime();
    expect(m1).toBeGreaterThan(0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    f.write('[]');
    expect(f.mtime()).toBeGreaterThan(m1);
    f.remove();
    expect(f.exists()).toBe(false);
    s.close();
  });

  it('a file left on disk is taken in at the first read and kept as <name>.imported; the record wins after', () => {
    const d = tmp();
    mkdirSync(join(d, 'acme'), { recursive: true });
    const path = join(d, 'acme', 'api-tokens.json');
    writeFileSync(path, '["old"]', { mode: 0o600 });
    const s = openProfileState(d, 'acme', { env: embedded, log: () => undefined });
    expect(profileFile(path, embedded).read()).toBe('["old"]');
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}.imported`, 'utf8')).toBe('["old"]');
    profileFile(path, embedded).write('["new"]');
    writeFileSync(path, '["stray"]', { mode: 0o600 });   // written to disk by an older image
    expect(profileFile(path, embedded).read()).toBe('["new"]');
    expect(existsSync(path)).toBe(false);
    s.close();
  });

  it('a command with no profile open opens the record for the call; beside a writer it reads and may not write', () => {
    const d = tmp();
    const path = join(d, 'acme', 'machine-tokens.json');
    mkdirSync(join(d, 'acme'), { recursive: true });
    // nobody has the profile open: the call opens it, writes, and lets it go
    profileFile(path, embedded).write('["m"]');
    expect(RecordProfile.openAt(join(d, 'acme'))).toBeUndefined();
    expect(profileFile(path, embedded).read()).toBe('["m"]');
    // the record read as a second process does it (read only)
    const s = openProfileState(d, 'acme', { env: embedded, log: () => undefined });
    s.close();
    const ro = RecordProfile.open(join(d, 'acme'), embedded, { readOnly: true });
    expect(ro.getFile('machine-tokens.json')?.text).toBe('["m"]');
    expect(() => ro.putFile('machine-tokens.json', '[]')).toThrow(/read only/);
    expect(profileFile(path, embedded).read()).toBe('["m"]');
    expect(() => profileFile(path, embedded).write('[]')).toThrow(/read only/);
    ro.release();
  });
});
