import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { namespaceName } from '@devops-operator/state';
import { pollerCluster } from '../src/pollers.js';

// The pollers' names in the store cluster carry the same prefix as core's (namespaceName).
describe('the pollers\' cluster namespace', () => {
  const addon = mkdtempSync(join(tmpdir(), 'dop-pc-'));
  writeFileSync(join(addon, 'cluster.js'), 'exports.clusterFeatures = []; exports.open = async () => ({ fake: true });\n');
  const env = { DOP_POLLERS_CLUSTER: 'on', DOP_STORE_CLUSTER: '127.0.0.1:9', DOP_KURWA_ADDON: addon };
  const io = { out: () => undefined, err: (s: string) => { throw new Error(s); } };
  const ns = async (ws: string | undefined, more: Record<string, string> = {}) => (await pollerCluster(io, ws, { ...env, ...more }))?.ns;

  it('is short names like hs and cloud as before; a long name is core\'s shortened form; none keeps no prefix', async () => {
    expect(await ns('hs')).toBe('hs.');
    expect(await ns('cloud')).toBe('cloud.');
    const a = `${'p'.repeat(40)}-alpha`, b = `${'p'.repeat(40)}-beta`;
    expect(await ns(a)).toBe(`${namespaceName(a)}.`);
    expect(await ns(a)).not.toBe(await ns(b));
    expect(await ns('hs', { DOP_STORE_CLUSTER_NS: 'none' })).toBe('');
    expect(await ns(undefined)).toBe('');
    expect(await pollerCluster(io, 'hs', {})).toBeUndefined();
  });
});
