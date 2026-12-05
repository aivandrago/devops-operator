import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('devops-operator operators', () => {
  it('ls, off with why, on again, and a never-on connection that needs a second person', async () => {
    const common = ['--agents', EXAMPLES, '--data', join(mkdtempSync(join(tmpdir(), 'dop-ops-')), 'data'), '--ws', 'acme'];
    let r = await cli('operators', 'ls', ...common);
    expect(r.out).toContain('on   Source/skt-staging  (skt)');
    expect(r.out).toContain('off  Source/alert-prom-staging  (alert)');
    expect(r.out).toContain('on   Intake/devops-slack  (slack, shared)');

    expect((await cli('operators', 'off', 'skt-staging', ...common)).err).toContain('--by');
    r = await cli('operators', 'off', 'skt-staging', '--by', 'anna', '--why', 'not in staging', ...common);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Source/skt-staging is off (v2)');
    expect(r.out).toContain('kernel findings');
    r = await cli('operators', 'ls', ...common);
    expect(r.out).toMatch(/off  Source\/skt-staging  \(skt\)  v2 by anna .*: not in staging/);
    expect((await cli('operators', 'on', 'skt-staging', '--by', 'anna', ...common)).out).toContain('is on (v3)');

    r = await cli('operators', 'on', 'alert-prom-staging', '--by', 'anna', ...common);
    expect(r.out).toMatch(/proposal #\d+ waits for a second person \(platform-lead\)/);
    const id = /proposal #(\d+)/.exec(r.out)![1]!;
    expect((await cli('operators', 'approve', id, '--by', 'anna', '--roles', 'platform-lead', ...common)).err).toContain('a second person');
    expect((await cli('operators', 'approve', id, '--by', 'boris', '--roles', 'platform-lead', ...common)).out).toContain(`proposal #${id} approved`);
    expect((await cli('operators', 'ls', ...common)).out).toContain('on   Source/alert-prom-staging');
    expect((await cli('operators', 'off', 'nope', '--by', 'anna', ...common)).err).toContain('no Source or Intake "nope"');
  }, 20_000);
});
