import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openWorkspaceState } from '@devops-operator/state';
import { run } from '../src/main.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('devops-operator findings', () => {
  it('scan, list, draft, dismiss and record a ticket, all audited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-findings-'));
    const allow = join(dir, 'allow');
    writeFileSync(allow, 'acme/aws-source\n');
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--allow', allow];
    expect((await cli('findings', ...common)).out).toBe('no open findings');

    // three tickets blocked on the same quota, three hours of approvals each
    let now = Date.now() - 5 * 86_400_000;
    const st = openWorkspaceState(join(dir, 'data'), 'acme', { now: () => now });
    for (let i = 1; i <= 3; i++) {
      st.upsertTask({ key: `PLAT-${i}`, workspace: 'acme', title: `t${i}`, state: 'New' });
      st.audit({ task: `PLAT-${i}`, actor: 'core', kind: 'task.state', data: { from: 'Executing', to: 'Blocked', reason: `GPU quota ${i}/4 on proj-${i}` } });
      now += 3_600_000;
    }
    st.close();

    let r = await cli('findings', '--scan', ...common);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^scanned 30 days: 0 approval\(s\), 3 block\(s\), 0 reopened$/m);
    expect(r.out).toMatch(/^#1 {2}Blocked 3× on the same thing: GPU quota 1\/4 on proj-1 {2}seen 1×$/m);

    r = await cli('findings', 'draft', '1', ...common);
    expect(r.out).toMatch(/^\[devops-operator\] Blocked 3×/);
    expect(r.out).toContain('Tickets: PLAT-1, PLAT-2, PLAT-3');

    expect((await cli('findings', 'ticket', '1', 'PLAT-50', ...common)).code).toBe(2);    // needs --as
    expect((await cli('findings', 'ticket', '1', 'not a key', '--as', 'anna', ...common)).code).toBe(2);
    expect((await cli('findings', 'ticket', '1', 'PLAT-50', '--as', 'anna', ...common)).out).toBe('#1 → PLAT-50');
    expect((await cli('findings', 'dismiss', '1', '--as', 'anna', ...common)).code).toBe(1);   // no longer open
    expect((await cli('findings', '--status', 'ticketed', ...common)).out).toContain('PLAT-50');
    expect((await cli('findings', 'dismiss', '9', '--as', 'anna', ...common)).code).toBe(2);

    const check = openWorkspaceState(join(dir, 'data'), 'acme');
    const kinds = check.auditRows(0, 1000).map((x) => `${x.actor}:${x.kind}`);
    check.close();
    expect(kinds).toContain('cli:flow.scan');
    expect(kinds).toContain('anna:finding.ticket');
  }, 20_000);
});
