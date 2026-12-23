import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { Daemon, autoOutbox } from '../src/index.js';

describe('a diagnosis in the Slack thread carries the Retry button', () => {
  it('posts the fix with a dop.retry button for the step', async () => {
    const store = new SqliteStateStore(':memory:');
    store.upsertTask({ key: 'PLAT-21', workspace: 'acme', title: 'Resize', state: 'Blocked' });
    store.audit({ task: 'PLAT-21', actor: 'core', kind: 'step.diagnosis', data: { step: 'plan', cause: 'expired-session', system: 'aws-sso', fix: 'Run aws sso login.', signature: 's', evidence: [] } });
    const sent: { text: string; blocks?: unknown[] }[] = [];
    const threads = {
      reply: async (_c: unknown, _k: string, text: string, blocks?: unknown[]) => { sent.push({ text, ...(blocks ? { blocks } : {}) }); return 'posted' as const; },
      askApproval: async () => 'posted' as const,
    };
    const d = new Daemon({ operator: {} as never, store, outbox: autoOutbox(store), slack: { threads: threads as never } });
    await d.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('Run aws sso login.');
    const actions = (sent[0]!.blocks as { type: string; elements?: { action_id: string; value: string }[] }[]).find((b) => b.type === 'actions')!;
    expect(actions.elements![0]).toMatchObject({ action_id: 'dop.retry', value: JSON.stringify({ task: 'PLAT-21', step: 'plan' }) });
  });
});
