import { describe, expect, it } from 'vitest';
import { memState } from '../../state/test/stores.js';
import { SECOND_TTL, SECOND_WAIT, SecondApprovals } from '../src/second-approval.js';

describe('requests that wait for a second person', () => {
  it('one per asker and details; never approved by its asker unless allowed; used once; ends after its time', () => {
    const store = memState();
    let t = 1_000_000;
    const s = new SecondApprovals({ workspace: 'acme', store, now: () => t });
    const a = s.ask('export-secrets', 'acme', 'anna', { to: 'passphrase', facts: false });
    expect(a).toMatchObject({ created: true, request: { id: 1, status: 'waiting' } });
    expect(s.ask('export-secrets', 'acme', 'anna', { facts: false, to: 'passphrase' }).created).toBe(false);
    expect(() => s.decide(1, 'anna', 'approved')).toThrow('a second person approves it');
    expect(s.take('export-secrets', 'acme', 'anna', { to: 'passphrase', facts: false })).toBeUndefined();
    expect(s.decide(1, 'boris', 'approved')).toMatchObject({ status: 'approved', decidedBy: 'boris' });
    // another asker or other details get nothing from it
    expect(s.take('export-secrets', 'acme', 'boris', { to: 'passphrase', facts: false })).toBeUndefined();
    expect(s.take('export-secrets', 'acme', 'anna', { to: 'passphrase', facts: true })).toBeUndefined();
    expect(s.take('export-secrets', 'acme', 'anna', { to: 'passphrase', facts: false })).toMatchObject({ id: 1, status: 'used' });
    expect(s.take('export-secrets', 'acme', 'anna', { to: 'passphrase', facts: false })).toBeUndefined();
    // an approval not used within the hour ends
    s.ask('export-secrets', 'acme', 'anna', { to: 'age', recipient: 'age1x', facts: false });
    s.decide(2, 'anna', 'approved', { self: true, how: 'solo owner' });
    expect(s.get(2)).toMatchObject({ status: 'approved', self: true });
    t += SECOND_TTL + 1;
    expect(s.get(2)!.status).toBe('expired');
    // a request nobody decides ends after a week; new details replace a waiting one
    s.ask('reinvite', 'carl', 'anna', { lastSignIn: true });
    expect(s.ask('reinvite', 'carl', 'anna', { lastSignIn: false }).request.id).toBe(4);
    expect(s.get(3)).toMatchObject({ status: 'expired', comment: 'replaced by a new request' });
    t += SECOND_WAIT + 1;
    expect(s.list({ open: true })).toEqual([]);
    expect(() => s.decide(4, 'boris', 'approved')).toThrow('no request #4 waits');
    expect(store.auditOf(['second.asked', 'second.approved', 'second.used', 'second.expired']).length).toBeGreaterThanOrEqual(7);
  });
});
