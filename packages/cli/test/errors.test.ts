import { describe, expect, it } from 'vitest';
import { renderErrors } from '../src/task.js';

describe('task show --errors', () => {
  it('shows the cause, the fix, the evidence and the next command', () => {
    const at = Date.UTC(2026, 11, 5, 10);
    const text = renderErrors('PLAT-21', {
      steps: [{ step: 'plan', diagnosis: { cause: 'expired-session', system: 'aws-sso', fix: 'Run `aws sso login` for the source profile.', signature: 's' }, failures: [{ argv: ['terraform', 'plan'], code: 254, excerpt: 'line 1\nToken has expired and refresh failed', at }] }],
      commands: [{ at, argv: ['terraform', 'plan'], code: 254, cause: 'expired-session' }],
      egress: [{ at, host: 'pypi.org', port: 443, why: "pypi.org is not in the task's egress allow-list" }],
      credentials: [],
      retries: [],
    });
    expect(text).toContain('step plan: expired-session (aws-sso)');
    expect(text).toContain('fix: Run `aws sso login`');
    expect(text).toContain('$ terraform plan   (exit 254, 2026-12-05 10:00:00)');
    expect(text).toContain('    Token has expired and refresh failed');
    expect(text).toContain('pypi.org:443');
    expect(text).toContain('after the fix: devops-operator task retry PLAT-21 --by <you>');
  });
});
