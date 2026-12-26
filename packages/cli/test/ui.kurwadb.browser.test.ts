/**
 * KurwaDB in dop (owner 2026-12-26): a card on Settings → Infrastructure →
 * Operators beside dop core (its drum icon and colour, Healthy / Degraded / Off, Dashboard → its page, the gear →
 * Settings → Health's store block) and its page #op/kurwadb/<profile> with tiles, charts, the store against SQLite, sizes,
 * records, chains, side-by-side reads, reads, the read switch, errors; degraded when a read differed; light, dark, 390 px.
 * The metrics are sample data (the double write is not on in the test core). Runs only with DOP_PLAYWRIGHT=<path to
 * playwright-core>; DOP_SHOTS=<dir> writes kurwadb-card-light.png, kurwadb-card-dark.png, kurwadb-page-light.png,
 * kurwadb-page-dark.png, kurwadb-page-degraded.png, kurwadb-phone-390-light.png, kurwadb-phone-390-dark.png.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kurwadb-'));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const anna = out.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
  return { url: `http://127.0.0.1:${port}`, anna, stop: async () => { ac.abort(); await done; } };
}

const FIELDS = ['ops', 'p50', 'p99', 'get.ops', 'get.p50', 'get.p99', 'put.ops', 'put.p50', 'put.p99', 'list.ops', 'list.p50', 'list.p99', 'search.ops', 'search.p50', 'search.p99', 'chain.ops', 'chain.p50', 'chain.p99',
  'rssMb', 'addedMb', 'diskBytes', 'stateDbBytes', 'walBytes', 'walKbPerMin', 'records', 'chainRows', 'compared', 'diffs', 'readsStore', 'fallbacks', 'errors', 'backlog'];
/** Sample metrics of the store: 3 parts, two days of minutes; `diffs` side-by-side reads that differed. */
function metrics(diffs: number) {
  const now = Date.now();
  const points = Array.from({ length: 120 }, (_, i) => {
    const p: Record<string, number> = { at: now - (119 - i) * 60_000 };
    for (const f of FIELDS) p[f] = 1;
    Object.assign(p, { ops: 5 + (i % 7), p50: 12 + (i % 5), p99: 2900 + (i % 11) * 40, 'get.ops': 3 + (i % 4), 'put.ops': 1 + (i % 3), 'chain.ops': 0.5, rssMb: 150 + (i % 9), diskBytes: 11_000_000 + i * 900, stateDbBytes: 48_000_000 + i * 300,
      walKbPerMin: 3 + (i % 6), records: 400 + i, compared: 4000 + i * 3, diffs: i > 100 ? diffs : 0, readsStore: i * 2, fallbacks: 0 });
    return p;
  });
  const lv = (ops: number, p50: number, p99: number, count: number) => ({ opsPerSec: ops, p50us: p50, p99us: p99, count });
  return {
    build: { version: 'test' }, workspace: 'acme',
    store: {
      mode: 'dual', open: true, now, range: '24h', status: diffs ? 'degraded' : 'healthy', why: diffs ? `${diffs} side-by-side reads differed` : '4399 side-by-side reads, no difference', parts: ['knowledge', 'spend', 'audit'],
      addon: { sha: '7ab4b8c0123456789', format: 'KWS3', features: ['schemas', 'transactions', 'key sets'] },
      ops: { ...lv(6.6, 13, 3200, 91234), byKind: { get: lv(4.1, 7, 120, 60000), put: lv(1.2, 40, 2900, 20000), list: lv(0.8, 25, 400, 8000), search: lv(0.2, 900, 3100, 1200), chain: lv(0.3, 2, 60, 2034) } },
      memory: { addedAtOpenMb: 6.5, rssMb: 158, coldRamKb: 0, setsKb: null, sqliteCacheKb: 2000 },
      disk: { at: now - 120_000, bytes: 11_534_336, snapshotBytes: 6_000_000, walBytes: 1_200_000, coldBytes: 0, chains: { audit: 3_800_000, 'knowledge.facts': 300_000, 'knowledge.learned': 234_336 }, stateDbBytes: 48_234_496,
        byPart: { audit: 3_800_000, knowledge: 534_336 }, sharedBytes: 7_200_000 },
      collections: [{ name: 'rec.facts', part: 'knowledge', kind: 'records', count: 318 }, { name: 'rec.learned', part: 'knowledge', kind: 'records', count: 60 }],
      counters: 45,
      chains: [{ name: 'knowledge.facts', part: 'knowledge', rows: 740, first: 1, bytes: 300_000, verify: { at: now - 3_600_000, ok: true, rows: 740, ms: 8.2 } },
        { name: 'audit', part: 'audit', rows: 8021, first: 1, bytes: 3_800_000, verify: null }],
      compaction: { generation: 4, lastAt: now - 5 * 3_600_000, snapshotAgeS: 18_000, durationMs: null, seenSince: now - 86_400_000 },
      wal: { bytes: 1_200_000, kbPerMin: 4.2, fsyncPerMin: null },
      shadow: { compared: 4399, diffs, since: now - 3 * 86_400_000, ...(diffs ? { lastDiffAt: now - 600_000 } : {}),
        byPart: { knowledge: { compared: 2400, diffs, ...(diffs ? { lastDiffAt: now - 600_000 } : {}) }, spend: { compared: 503, diffs: 0 }, audit: { compared: 1496, diffs: 0 } },
        byKind: {}, recent: diffs ? [{ at: now - 600_000, what: 'fact-get', key: 'acme/12' }] : [] },
      reads: { requested: ['knowledge', 'spend'], serving: diffs ? ['spend'] : ['knowledge', 'spend'], held: diffs ? { knowledge: 'back on SQLite until restart: fact-get acme/12 differed' } : {}, store: 1200, fallbacks: diffs, reasons: diffs ? { difference: diffs } : {} },
      searches: { compared: 40, same: 40 },
      searchEval: { at: now - 7_200_000, ok: true, recall: 1, scored: 245, queries: 245, cited: { kept: 1, inSqlite: 1 }, dropped: [] },
      flip: [{ part: 'knowledge', state: diffs ? 'held' : 'serving', ...(diffs ? { reason: 'back on SQLite until restart: fact-get acme/12 differed' } : {}), eligibleAt: now - 86_400_000 },
        { part: 'spend', state: 'serving', eligibleAt: now - 86_400_000 }, { part: 'audit', state: 'not asked', reason: 'not asked for', eligibleAt: now + 2 * 86_400_000 }],
      errors: { count: 0, list: [] },
      backlog: 0,
      versus: {
        rows: [
          { kind: 'fact-get', op: 'read', part: 'knowledge', store: { p50us: 8, p99us: 22.6, n: 900 }, sqlite: { p50us: 32, p99us: 90.5, n: 900 }, ratio: 4 },
          { kind: 'audit-tail', op: 'read', part: 'audit', store: { p50us: 1024, p99us: 2048, n: 120 }, sqlite: { p50us: 512, p99us: 724.1, n: 120 }, ratio: 0.5 },
          { kind: 'write:knowledge', op: 'write', part: 'knowledge', store: { p50us: 64, p99us: 256, n: 50 }, sqlite: { p50us: 256, p99us: 1024, n: 400 }, ratio: 4 }],
        hourly: Array.from({ length: 24 }, (_, i) => ({ at: Math.floor(now / 3_600_000) * 3_600_000 - (23 - i) * 3_600_000, storeP50: 8 + (i % 3), sqliteP50: 30 + (i % 5), storeP99: 60, sqliteP99: 120, n: 40 })),
      },
      series: { stepMs: 60_000, fields: FIELDS, points },
    },
  };
}

/** The same metrics with the store cluster as the mirror (DOP_STORE=kurwa-cluster-dual); `paused`: the cluster away. */
function clusterMetrics(paused = false) {
  const m = metrics(0) as { store: Record<string, unknown> };
  const now = Date.now();
  const rep = (i: number, ok = true) => ({ addr: `kurwa-${i}.kurwa-peers:7700`, ok, at: now - 2000, id: i, state: i === 1 ? 'Leader' : 'Follower', term: 7, leader: 1, applied: 9000 - i * 3, snapshot: 8000, leaderContactMs: i === 1 ? null : 40, lag: i * 3, ...(ok ? {} : { error: 'connect ECONNREFUSED', lag: null }) });
  const cluster = {
    addrs: 3, namespace: 'acme', at: now - 2000, reachable: paused ? 1 : 3, leader: paused ? null : 1, term: 7, voters: [0, 1, 2], learners: [], clusterId: 'c-1',
    replicas: paused ? [rep(0), rep(1, false), rep(2, false)] : [rep(0), rep(1), rep(2)], lastSnapshotIndex: 8000, lastBackup: null,
    lease: { held: !paused, fence: 41 }, pauses: paused ? 2 : 1, resumes: 1, pausedMs: 31_000,
    ...(paused ? { paused: { since: now - 45_000, why: 'KURWA_DENIED: the store cluster refused this core\'s client token (bad token): DOP_STORE_CLUSTER_TOKEN_FILE must hold a token of the cluster\'s clientTokens Secret', tries: 1 } } : {}),
    placement: { pods: 3, ready: paused ? 1 : 3, nodes: 1 },
    client: { tls: true, token: true, features: ['tls', 'token', 'setScan', 'setDrop', 'chainCheckpoint'], ...(paused ? { denied: 3 } : { checkpointKeyId: 'k1' }) },
  };
  Object.assign(m.store, { backend: 'cluster', cluster, ...(paused ? { open: false, status: 'off', error: 'the store cluster is not reachable now: KURWA_TIMEOUT', why: 'the store cluster is not reachable now' } : {}) });
  return m;
}

describe.runIf(!!PW)('KurwaDB: the card on Settings → Operators and its page', () => {
  it('store cluster: the card counts replicas; the page shows leader, voters, lag per replica, placement and the lease; paused, the replicas still', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    let paused = false;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/store/metrics*', (r) => r.fulfill({ json: clusterMetrics(paused) }));
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=kurwadb] [data-kw-fact=replicas]');
      expect(await page.textContent('[data-op-tile=kurwadb] [data-kw-fact=replicas]')).toBe('3/3 replicas');
      expect(await page.locator('[data-op-tile=kurwadb] [data-kw-fact=disk]').count()).toBe(0);
      await page.goto(`${w.url}/#op/kurwadb/acme`);
      await page.waitForSelector('[data-kw-card=cluster]');
      expect(await page.getAttribute('[data-kw-backend]', 'data-kw-backend')).toBe('cluster');
      expect(await page.textContent('[data-kw-backend]')).toContain('store cluster of 3 replicas');
      expect(await page.getAttribute('[data-kw-card=cluster]', 'data-kw-cluster')).toBe('ok');
      expect(await page.textContent('[data-kw-leader]')).toContain('replica 1 · term 7');
      expect(await page.textContent('[data-kw-placement]')).toContain('3 of 3 replicas ready, on 1 node');
      expect(await page.textContent('[data-kw-placement]')).toContain('one node: no protection from losing it');
      expect(await page.getAttribute('[data-kw-lease]', 'data-kw-lease')).toBe('held');
      expect(await page.textContent('[data-kw-replica="kurwa-2.kurwa-peers:7700"]')).toContain('6 behind');
      expect(await page.textContent('[data-kw-backup]')).toContain('not reported');
      expect(await page.getAttribute('[data-kw-client]', 'data-kw-client')).toBe('tls+token');
      expect(await page.textContent('[data-kw-client]')).toContain("signed by the replicas' key k1");
      const tiles = await page.$$eval('[data-op-dash=kurwadb] [data-tile]', (xs) => xs.map((x) => x.getAttribute('data-tile')));
      expect(tiles).toContain('Replicas');
      expect(tiles).not.toContain('On disk');
      expect(await page.locator('[data-kw-file=snapshot]').count()).toBe(0);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'kurwadb-cluster-page.png'), fullPage: true });

      paused = true;
      await page.reload();
      await page.waitForSelector('[data-kw-off=paused]');
      expect(await page.textContent('[data-kw-off=paused]')).toContain('SQLite is complete');
      expect(await page.getAttribute('[data-kw-card=cluster]', 'data-kw-cluster')).toBe('paused');
      expect(await page.getAttribute('[data-kw-replica="kurwa-1.kurwa-peers:7700"]', 'data-ok')).toBe('no');
      expect(await page.textContent('[data-kw-pauses]')).toContain('refused this core\'s client token');
      expect(await page.textContent('[data-kw-client]')).toContain('token refused 3×');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'kurwadb-cluster-paused.png'), fullPage: true });
      // a phone: nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      paused = false;
      await page.reload();
      await page.waitForSelector('[data-kw-card=cluster]');
      const wide = await page.evaluate(() => [...document.querySelectorAll('[data-op-dash=kurwadb] *')].filter((x) => x.getBoundingClientRect().right > 391 && !x.closest('.od-tw')).slice(0, 5).map((x) => `${x.tagName}.${x.className} ${(x.textContent || '').slice(0, 40)}`));
      expect(wide).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);


  it('card beside dop core with its status and buttons; the page with numbers, charts, KurwaDB vs SQLite; degraded; light, dark, 390 px', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    let diffs = 0;
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      page.on('pageerror', (e) => errors.push(e.message));
      const asked: string[] = [];
      await page.route('**/api/store/metrics*', async (r) => { asked.push(new URL(r.request().url()).search); await r.fulfill({ json: metrics(diffs) }); });
      await page.goto(`${w.url}/`);
      await page.fill('input[aria-label="API token"]', w.anna);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-profile-switcher] .psw-btn');

      for (const theme of ['light', 'dark']) {
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        // ---- the card: second, after dop core; healthy; its icon, Dashboard and gear
        await page.goto(`${w.url}/#settings/infrastructure/operators`);
        await page.reload();
        await page.waitForSelector('[data-op-tile=kurwadb] .ob svg');
        const keys = await page.$$eval('[data-op-tile]', (xs) => xs.map((x) => x.getAttribute('data-op-tile')));
        expect(keys.slice(0, 2), theme).toEqual(['devops', 'kurwadb']);
        const card = await page.evaluate(() => {
          const t = document.querySelector('[data-op-tile=kurwadb]') as HTMLElement;
          const q = (s: string) => t.querySelector(s) as HTMLElement;
          return { k: t.dataset.k, health: t.dataset.health, word: q('[data-op-health]').textContent, name: q('[data-op-open]').textContent, version: q('[data-op-version]')?.textContent,
            dash: q('[data-op-dashctl]').getAttribute('href'), icon: q('[data-op-dashbtn]').getAttribute('href'), gear: q('[data-op-setbtn]').getAttribute('href'),
            facts: [...t.querySelectorAll('[data-kw-fact]')].map((x) => x.textContent), h: Math.round(t.getBoundingClientRect().height), dopH: Math.round(document.querySelector('[data-op-tile=devops]')!.getBoundingClientRect().height) };
        });
        expect(card, theme).toMatchObject({ k: 'kw', health: 'ok', word: 'Healthy', name: 'KurwaDB', version: '7ab4b8c', dash: '#op/kurwadb/acme', icon: '#op/kurwadb/acme', gear: '#settings/infrastructure/health/store' });
        expect(card.facts, theme).toEqual(['6.6 calls/s', 'p99 3.2 ms', '11.0 MB on disk']);
        expect(card.h, `${theme} one height with dop core`).toBe(card.dopH);
        expect(asked.at(-1)).toContain('series=0');
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `kurwadb-card-${theme}.png`) });

        // ---- Dashboard → the page
        await page.click('[data-op-tile=kurwadb] [data-op-dashctl]');
        await page.waitForSelector('[data-op-dash=kurwadb] [data-kw-status=""]');
        expect(page.url()).toContain('#op/kurwadb/acme');
        expect(await page.getAttribute('[data-kw-status]', 'data-status')).toBe('healthy');
        expect(await page.textContent('[data-kw-addon]')).toContain('7ab4b8c · format KWS3');
        const tiles = await page.$$eval('[data-op-dash=kurwadb] [data-tile]', (xs) => xs.map((x) => [x.getAttribute('data-tile'), x.querySelector('b')!.textContent]));
        expect(tiles).toEqual([['Calls per second', '6.6'], ['Latency p50 / p99', '13 µs / 3.2 ms'], ['Memory added', '+6.5 MB'], ['On disk', '11.0 MB'], ['Records', '423'], ['Differences', '0']]);
        // KurwaDB vs SQLite: faster in green, slower in red
        expect(await page.textContent('[data-kw-vs=fact-get] [data-kw-ratio]')).toBe('4.0× faster');
        expect(await page.getAttribute('[data-kw-vs=fact-get] [data-kw-ratio]', 'class')).toContain('ok');
        expect(await page.textContent('[data-kw-vs=audit-tail] [data-kw-ratio]')).toBe('2.0× slower');
        expect(await page.getAttribute('[data-kw-vs=audit-tail] [data-kw-ratio]', 'class')).toContain('bad');
        expect(await page.textContent('[data-kw-vs="write:knowledge"]')).toContain('50 changes · 400 transactions');
        expect(await page.textContent('[data-kw-sizes]')).toContain('state.db 46.0 MB');
        // the charts, the tables of kinds, records, chains, the switch
        expect(await page.$$eval('[data-kw-chart] svg polyline', (xs) => xs.length)).toBeGreaterThan(15);
        for (const c of ['ops', 'latency', 'versus', 'memory', 'disk', 'records', 'wal', 'shadow', 'reads']) expect(await page.locator(`[data-kw-chart=${c}] svg`).count(), c).toBe(1);
        expect(await page.textContent('[data-kw-kind=search]')).toContain('900 µs');
        expect(await page.textContent('[data-kw-coll="rec.facts"]')).toContain('318');
        expect(await page.textContent('[data-kw-coll=counters]')).toContain('45');
        expect(await page.textContent('[data-kw-chain=audit]')).toContain('not verified since start');
        expect(await page.textContent('[data-kw-chain="knowledge.facts"]')).toContain('740 rows in 8.2 ms');
        expect(await page.getAttribute('[data-kw-flip=knowledge]', 'data-state')).toBe('serving');
        expect(await page.textContent('[data-kw-flip=audit]')).toContain('not asked for');
        expect(await page.textContent('[data-kw-file=snapshot]')).toContain('5.7 MB');
        expect(await page.textContent('[data-kw-search]')).toContain('recall@10 1');
        expect(await page.locator('[data-kw-noerrors]').count()).toBe(1);
        expect(await page.locator('[data-kw-degraded]').count()).toBe(0);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `kurwadb-page-${theme}.png`), fullPage: true });
      }

      // ---- the period: 7 days asks for it
      await page.click('[data-kw-range="7d"]');
      await page.waitForSelector('[data-kw-range="7d"][aria-current]');
      expect(asked.at(-1)).toContain('range=7d');

      // ---- degraded: reads differed
      diffs = 3;
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.waitForSelector('[data-op-tile=kurwadb][data-health=warn]');
      expect(await page.textContent('[data-op-tile=kurwadb] [data-op-health]')).toBe('Degraded');
      expect(await page.textContent('[data-op-tile=kurwadb] [data-kw-fact=diffs]')).toBe('3 differed');
      await page.goto(`${w.url}/#op/kurwadb/acme`);
      await page.waitForSelector('[data-kw-degraded="3"]');
      expect(await page.getAttribute('[data-kw-status]', 'data-status')).toBe('degraded');
      expect(await page.getAttribute('[data-tile=Differences]', 'class')).toContain('bad');
      expect(await page.getAttribute('[data-kw-side=knowledge]', 'data-diffs')).toBe('3');
      expect(await page.getAttribute('[data-kw-flip=knowledge]', 'data-state')).toBe('held');
      expect(await page.textContent('[data-kw-fallbacks]')).toBe('3 back to SQLite');
      if (SHOTS) await page.screenshot({ path: join(SHOTS, 'kurwadb-page-degraded.png'), fullPage: true });
      diffs = 0;

      // ---- the gear: Settings → Health with the store block in view (the test core has the store off: the page itself)
      await page.goto(`${w.url}/#settings/infrastructure/operators`);
      await page.click('[data-op-tile=kurwadb] [data-op-setbtn]');
      await page.waitForURL(/#settings\/infrastructure\/health\/store$/);
      await page.waitForSelector('[data-health-creds]');

      // ---- a phone, both themes: nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((x) => localStorage.setItem('dop-theme', x), theme);
        await page.goto(`${w.url}/#op/kurwadb/acme`);
        await page.reload();
        await page.waitForSelector('[data-op-dash=kurwadb] [data-tile]');
        expect(await page.evaluate(() => document.documentElement.scrollWidth), `${theme} 390 px`).toBeLessThanOrEqual(390);
        expect(await page.$$eval('[data-op-dash=kurwadb] [data-kw-card]', (xs) => xs.every((x) => x.getBoundingClientRect().right <= 391))).toBe(true);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `kurwadb-phone-390-${theme}.png`), fullPage: true });
      }
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
