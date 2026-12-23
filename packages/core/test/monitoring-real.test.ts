/**
 * Against a real Prometheus (SPEC §5.10.15). Runs only with DOP_PROMETHEUS_URL set, e.g. a prom/prometheus container
 * that scrapes itself; skipped otherwise.
 */
import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { MonitoringService, provider } from '../src/index.js';
import { makeRedactor } from '../src/redact.js';
import { loadCatalogue } from '@devops-operator/resources';
import { join } from 'node:path';

const URL_ = process.env.DOP_PROMETHEUS_URL;

describe.runIf(!!URL_)('a real Prometheus', () => {
  const cat = loadCatalogue(join(import.meta.dirname, '../../../examples/agents'));
  const store = new SqliteStateStore(':memory:');
  const m = new MonitoringService({ store, workspace: 'acme', catalogue: () => cat, redact: makeRedactor(), source: { list: () => [{ name: 'prom', provider: 'prometheus', url: URL_! }], login: () => ({ url: URL_!, maxRange: '1d' }) } });

  it('the connection test, an instant query, a range, a bad query, and before/after evidence of its own series', async () => {
    expect(await provider('prometheus')!.test({ url: URL_! }, fetch, Date.now)).toMatch(/^PromQL works \(version \d+\.\d+/);
    const up = await m.instant({ query: 'up{job="prometheus"}' }, { by: 'test' });
    expect(up.result.series[0]!.points[0]![1]).toBe(1);
    const r = await m.range({ query: 'sum(prometheus_http_requests_total)', start: '5m', step: '15s' }, { by: 'test' });
    expect(r.result.resultType).toBe('matrix');
    expect(m.rangeText(r)).toMatch(/last \d+/);
    await expect(m.instant({ query: 'sum(' }, { by: 'test' })).rejects.toThrow(/parse error/);
    await expect(m.range({ query: 'up', start: '2d' }, { by: 'test' })).rejects.toThrow(/at most 24 h/);
    store.upsertTask({ key: 'REAL-1', workspace: 'acme', title: 'real', state: 'Executing' });
    m.record('REAL-1', m.evidenceOf(await m.instant({ query: 'sum(prometheus_http_requests_total)' }, { by: 'test', task: 'REAL-1' }), 'before', 'requests served', 'agent'));
    // our own queries raise the counter: after is larger than before
    for (let i = 0; i < 3; i++) await m.instant({ query: 'up' }, { by: 'test' });
    await new Promise((res) => setTimeout(res, 6000));
    const said = await m.verify('REAL-1', { dryRun: false });
    expect(said).toMatch(/requests served: before \d+, after \d+/);
    const after = m.evidence('REAL-1').find((e) => e.phase === 'after')!;
    expect(after.value!).toBeGreaterThanOrEqual(after.before!.value!);
  }, 30_000);
});
