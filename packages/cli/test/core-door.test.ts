/** Sign-in commands beside a core that keeps its record in the embedded store (core-door.ts). */
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Io } from '../src/commands.js';
import { askCore, doorPath, openDoor, withoutFolders } from '../src/core-door.js';

const env = {};
function io() { const lines: string[] = []; return { lines, io: { out: (s: string) => { lines.push(s); }, err: (s: string) => { lines.push(`! ${s}`); } } satisfies Io }; }

describe('sign-in commands beside core', () => {
  it('run in core on its own folders; the output and the exit code come back', async () => {
    const data = mkdtempSync(join(tmpdir(), 'dop-door-'));
    const got: unknown[] = [];
    const door = await openDoor({ data, agents: '/its/agents', log: () => {}, run: async (cmd, args, o) => { got.push([cmd, args]); o.out('otpauth://x'); o.err('a note'); return 3; } });
    expect(statSync(doorPath(data)).mode & 0o777).toBe(0o600);
    const t = io();
    expect(await askCore(data, 'api', ['user', 'add', 'dana', '--roles', 'platform-lead', '--data', '/other', '--agents=/other'], t.io, env)).toBe(3);
    expect(got).toEqual([['api', ['user', 'add', 'dana', '--roles', 'platform-lead', '--data', data, '--agents', '/its/agents']]]);
    expect(t.lines).toEqual(['otpauth://x', '! a note']);
    // what the command read on its side goes along; text of any length and script arrives whole
    const long = 'ж€'.repeat(200_000);
    let input: string | undefined;
    const d2 = mkdtempSync(join(tmpdir(), 'dop-door-'));
    const door2 = await openDoor({ data: d2, agents: 'a', log: () => {}, run: async (_c, _a, o, i) => { input = i; o.out(long); return 0; } });
    const v = io();
    expect(await askCore(d2, 'config', ['apply'], v.io, env, long)).toBe(0);
    expect(input === long && v.lines[0] === long).toBe(true);
    await door2!.close();
    // only these commands
    const u = io();
    expect(await askCore(data, 'backup' as never, ['x'], u.io, env)).toBe(2);
    expect(u.lines).toEqual(['! core does not run this command']);
    // with the store cluster nothing is asked
    expect(await askCore(data, 'api', ['user', 'ls'], io().io, { DOP_STORE: 'kurwa' })).toBeUndefined();
    await door!.close();
    expect(existsSync(doorPath(data))).toBe(false);
    expect(await askCore(data, 'api', ['user', 'ls'], io().io, env)).toBeUndefined();
  });

  it('an error in the command is its answer, core goes on', async () => {
    const data = mkdtempSync(join(tmpdir(), 'dop-door-'));
    const door = await openDoor({ data, agents: 'a', log: () => {}, run: async () => { throw new Error('no such profile'); } });
    for (let i = 0; i < 2; i++) { const t = io(); expect(await askCore(data, 'api', ['user', 'ls'], t.io, env)).toBe(2); expect(t.lines).toEqual(['! no such profile']); }
    await door!.close();
  });

  it('a path too long for a socket is said, never an exception', async () => {
    const log: string[] = [];
    expect(await openDoor({ data: `/tmp/${'x'.repeat(120)}`, agents: 'a', log: (s) => log.push(s), run: async () => 0 })).toBeUndefined();
    expect(log[0]).toContain('too long');
  });

  it('an answer that is cut short is an error, not a success', async () => {
    const data = mkdtempSync(join(tmpdir(), 'dop-door-'));
    const s = createServer((c) => { c.on('data', () => c.end('{"code":0,"li')); });
    await new Promise<void>((r) => { s.listen(doorPath(data), r); });
    await expect(askCore(data, 'api', ['user', 'ls'], io().io, env)).rejects.toThrow(/before it answered/);
    s.close();
  });

  it('withoutFolders drops --data and --agents in both forms', () => {
    expect(withoutFolders(['a', '--data', 'x', '--ws', 'acme', '--agents=y', 'b'])).toEqual(['a', '--ws', 'acme', 'b']);
  });
});
