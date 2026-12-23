/**
 * Parity of the poller pods (SPEC §11.1.1): the TypeScript PollerRunner and the Go one (pollers/, image dop-pollers)
 * must push exactly the same to core for the same assignment and the same answers of the services. Each fixture in
 * pollers/testdata/parity holds what core assigns, what the services answer, and `expected`: the pushes, the calls made,
 * the log lines and the errors of each round. This test runs the TypeScript runner against every fixture; the Go test
 * (pollers/internal/poller/parity_test.go) runs the Go runner against the same files.
 *
 *   PARITY_REGEN=1 npx vitest run packages/core/test/poller-parity.test.ts   rewrites `expected` from the TypeScript
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PollerRunner, type KubeApi } from '../src/index.js';

const DIR = join(__dirname, '../../../pollers/testdata/parity');

interface Svc { method: string; url: string; status: number; json?: unknown; text?: string; match?: string; headers?: Record<string, string>; times?: number; error?: { code?: string; timeout?: boolean; message?: string } }
interface Fixture {
  name: string; now: number; step: number; cycles: number; groups: string[]; assignments: unknown[]; services: Svc[]; dns: Record<string, string[]>; kube: boolean;
  expected: Expected | null;
}
interface Round { pushes: Record<string, unknown>[]; errors: string[]; ran: string[]; error?: string }
interface Expected { rounds: Round[]; calls: string[]; log: string[] }

/** A call as recorded: method, URL and the scheme of its sign-in (a key without a scheme is "key"), never the secret. */
const auth = (h: Record<string, string> | undefined): string => {
  const a = Object.entries(h ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
  if (!a) return '';
  const w = a.trim().split(/\s+/);
  return ` auth=${w.length > 1 ? w[0] : 'key'}`;
};

/** The services of a fixture: the first entry that matches the method, URL and body text (an entry with `times` is used that often). */
function services(f: Fixture, calls: string[]) {
  const used = new Map<number, number>();
  const find = (method: string, url: string, body: string) => {
    const i = f.services.findIndex((s, n) => s.method === method && s.url === url && (!s.match || body.includes(s.match)) && (s.times === undefined || (used.get(n) ?? 0) < s.times));
    if (i >= 0) used.set(i, (used.get(i) ?? 0) + 1);
    return i >= 0 ? f.services[i] : undefined;
  };
  const answer = (method: string, url: string, headers: Record<string, string>, body: string): Response => {
    calls.push(`${method} ${url}${auth(headers)}`);
    const s = find(method, url, body);
    if (!s) return new Response(JSON.stringify({ message: 'no fixture' }), { status: 404, headers: { 'content-type': 'application/json' } });
    if (s.error) {
      if (s.error.timeout) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      if (s.error.message) throw new Error(s.error.message);
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: s.error.code } });
    }
    const text = s.text ?? (s.json === undefined ? '' : JSON.stringify(s.json));
    const nobody = [204, 205, 304].includes(s.status);
    return new Response(nobody ? null : text, { status: s.status, headers: { ...(s.json !== undefined ? { 'content-type': 'application/json' } : {}), ...(s.headers ?? {}) } });
  };
  const fetch = async (url: string, init?: { method?: string; headers?: unknown; body?: unknown }) =>
    answer((init?.method ?? 'GET').toUpperCase(), url, (init?.headers ?? {}) as Record<string, string>, typeof init?.body === 'string' ? init.body : '');
  const kube: KubeApi = {
    get: async (path) => {
      const r = answer('GET', `kube:${path}`, {}, '');
      const text = await r.text();
      return { status: r.status, body: /json/.test(r.headers.get('content-type') ?? '') ? JSON.parse(text) : text };
    },
    mergePatch: async () => { throw new Error('a poller never writes'); },
  };
  return { fetch, kube };
}

async function run(f: Fixture): Promise<Expected> {
  const calls: string[] = [];
  const log: string[] = [];
  const s = services(f, calls);
  let now = f.now;
  let beat = 0;
  const rounds: Round[] = [];
  let pushes: Record<string, unknown>[] = [];
  const core = async (url: string, init: { body?: string }) => {
    const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
    if (url.endsWith('/api/internal/pollers/beat')) {
      const a = f.assignments[Math.min(beat++, f.assignments.length - 1)];
      return { status: 200, text: async () => JSON.stringify(a) };
    }
    expect(String(body.once)).toMatch(/^[0-9a-f]{12}-\d+$/);
    const { once: _o, ms: _m, ...rest } = body;
    pushes.push(rest);
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const runner = new PollerRunner({
    core: 'http://core.test:8771/w/hs', token: 't'.repeat(40), pod: 'dop-pollers-test-0', groups: f.groups as never,
    coreFetch: core, serviceFetch: s.fetch as never, amFetch: s.fetch as never, checkFetch: s.fetch as never,
    ...(f.kube ? { kube: s.kube, kubeFor: () => s.kube } : {}),
    resolve: async (name, type) => { const v = f.dns[`${name} ${type}`]; if (!v) throw Object.assign(new Error(`queryA ENOTFOUND ${name}`), { code: 'ENOTFOUND' }); return v; },
    log: (x) => log.push(x), now: () => now, sleep: async () => undefined,
  });
  for (let i = 0; i < f.cycles; i++) {
    pushes = [];
    try {
      const r = await runner.cycle();
      rounds.push({ pushes, errors: r.errors, ran: r.ran });
    } catch (e) {
      rounds.push({ pushes, errors: [], ran: [], error: (e as Error).message });
    }
    now += f.step;
  }
  return { rounds, calls, log };
}

const files = readdirSync(DIR).filter((x) => x.endsWith('.json')).sort();

describe('poller parity: the TypeScript runner against the recorded fixtures', () => {
  it('has fixtures', () => { expect(files.length).toBeGreaterThan(5); });
  for (const file of files) {
    it(file.replace(/\.json$/, ''), async () => {
      const p = join(DIR, file);
      const f = JSON.parse(readFileSync(p, 'utf8')) as Fixture;
      const got = await run(f);
      if (process.env.PARITY_REGEN) {
        f.expected = JSON.parse(JSON.stringify(got)) as Expected;
        const big = readFileSync(p, 'utf8').length > 200_000;
        writeFileSync(p, `${JSON.stringify(f, null, big ? undefined : 1)}\n`);
        return;
      }
      expect(f.expected, `${file} has no expected yet: run with PARITY_REGEN=1`).toBeTruthy();
      expect(JSON.parse(JSON.stringify(got))).toEqual(f.expected);
    }, 60_000);
  }
});
