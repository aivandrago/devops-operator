/**
 * The Canvas (SPEC §11.4): the layout model (ui/canvas-layout.js, data → territory) and the install's default
 * (DOP_CANVAS → /api/me ui.canvas). The drawing and the input are in ui.canvas.browser.test.ts.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { parseCanvas, serve } from '../src/serve.js';

type Rect = { x: number; y: number; w: number; h: number };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let L: any;
beforeAll(async () => {
  await import(pathToFileURL(join(import.meta.dirname, '../ui/canvas-layout.js')).href);
  L = (globalThis as unknown as { dopCanvasLayout: unknown }).dopCanvasLayout;
});

const inside = (a: Rect, b: Rect) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const zero = { confirmed: 0, proposed: 0, chunks: 0 };

/** A knowledge map: one company, one department, teams t<i> with services s<i>-<j>. */
function tree(teams: number, perTeam: number, extra: object[] = []) {
  const nodes: object[] = [{ id: 'company:acme', kind: 'company', name: 'acme', title: 'Acme', parent: null, total: zero }];
  nodes.push({ id: 'department:eng', kind: 'department', name: 'eng', title: 'Engineering', parent: 'company:acme', total: zero });
  for (let i = 0; i < teams; i++) {
    nodes.push({ id: `team:t${i}`, kind: 'team', name: `t${i}`, title: `Team ${i}`, parent: 'department:eng', total: zero });
    for (let j = 0; j < perTeam; j++) nodes.push({ id: `service:s${i}-${j}`, kind: 'service', name: `s${i}-${j}`, title: `Service ${i}.${j}`, parent: `team:t${i}`, team: `t${i}`, total: { confirmed: j, proposed: 0, chunks: 0 }, dependsOn: j ? [{ name: `s${i}-0`, known: true }] : [], used: { calls7: j % 2, tasks30: 0 } });
  }
  return [...nodes, ...extra];
}
const byName = (m: { buildings: { name: string }[] }, n: string) => m.buildings.find((b) => b.name === n) as unknown as Rect & { health: string; needs: string[]; agents: string[] };

describe('canvas layout: data → territory', () => {
  it('teams become districts, their services buildings inside them, nothing overlaps', () => {
    const m = L.build({ nodes: tree(5, 7) });
    expect(m.districts).toHaveLength(5);
    expect(m.buildings).toHaveLength(35);
    for (const b of m.buildings) expect(inside(b, m.districts.find((d: { id: string }) => d.id === b.district)), b.name).toBe(true);
    for (let i = 0; i < m.buildings.length; i++) for (let j = i + 1; j < m.buildings.length; j++) expect(overlap(m.buildings[i], m.buildings[j])).toBe(false);
    for (let i = 0; i < m.districts.length; i++) for (let j = i + 1; j < m.districts.length; j++) expect(overlap(m.districts[i], m.districts[j])).toBe(false);
    expect(m.districts[0]).toMatchObject({ label: 'Team 0', sub: 'Engineering', team: 't0' });
    expect(m.wires).toHaveLength(30); // dependsOn: every service but the first of a team needs the first
    for (const r of [...m.districts, ...m.buildings]) expect(inside(r, m.bounds)).toBe(true);
  });

  it('is the same map for the same data (no clock, no randomness)', () => {
    const d = { nodes: tree(3, 4), sources: [{ name: 'jira', kind: 'Intake', state: 'failing' }], needs: [{ id: 'a', kind: 'approval', title: 'x', task: 'T-1', service: 's1-1' }], agents: [{ id: 'job:T-2', label: 'DEV', task: 'T-2', service: 's2-0' }] };
    expect(JSON.stringify(L.build(d))).toBe(JSON.stringify(L.build(structuredClone(d))));
  });

  it('a service of no team goes to the "No team" district', () => {
    const nodes = [...tree(1, 1), { id: 'service:lonely', kind: 'service', name: 'lonely', title: 'Lonely', parent: 'company:acme', total: zero }];
    const m = L.build({ nodes });
    expect(m.districts.map((d: { label: string }) => d.label)).toEqual(['Team 0', 'No team']);
    expect(m.buildings.find((b: { name: string }) => b.name === 'lonely').district).toBe('district:none');
  });

  it('pins land on the exact service, numbered in order; an unknown or missing service pins on the core', () => {
    const m = L.build({ nodes: tree(2, 3), needs: [
      { id: 'a:T-1/apply', kind: 'approval', title: 'Approve apply', task: 'T-1', service: 's1-2' },
      { id: 'b:T-2/plan', kind: 'blocked', title: 'Blocked', task: 'T-2', service: 's1-2' },
      { id: 'a:T-3/x', kind: 'approval', title: 'Approve x', task: 'T-3', service: 'not-a-service' },
      { id: 'a:T-4/y', kind: 'approval', title: 'Approve y', task: 'T-4' }] });
    expect(m.pins.map((p: { n: number; target: string }) => [p.n, p.target])).toEqual([[1, 'svc:s1-2'], [2, 'svc:s1-2'], [3, 'core'], [4, 'core']]);
    const b = byName(m, 's1-2');
    expect(b.health).toBe('crit'); // a blocked job on it
    expect(b.needs).toEqual(['a:T-1/apply', 'b:T-2/plan']);
    expect(m.pins[0].x).not.toBe(m.pins[1].x); // two pins on one building sit side by side
    expect(m.districts.find((d: { team: string }) => d.team === 't1').health).toBe('crit');
    expect(byName(m, 's0-1').health).toBe('ok'); // used this week
    expect(byName(m, 's0-0').health).toBe('idle');
  });

  it('an approval alone makes a service wait for you (warn)', () => {
    const m = L.build({ nodes: tree(1, 2), needs: [{ id: 'a', kind: 'approval', title: 'A', task: 'T-1', service: 's0-0' }] });
    expect(byName(m, 's0-0').health).toBe('warn');
  });

  it('running jobs become cursors on their service, else beside the core', () => {
    const m = L.build({ nodes: tree(1, 2), agents: [{ id: 'job:T-1', label: 'DEVELOPER', task: 'T-1', service: 's0-1' }, { id: 'work:7', label: 'FEATURE', sub: 'Canvas' }] });
    expect(m.cursors.map((c: { target: string }) => c.target)).toEqual(['svc:s0-1', 'core']);
    const b = byName(m, 's0-1');
    expect(b.agents).toEqual(['job:T-1']);
    expect(inside({ x: m.cursors[0].x, y: m.cursors[0].y, w: 1, h: 1 }, b)).toBe(true);
  });

  it('sources are pipes from the left edge into the core, coloured by their state', () => {
    const m = L.build({ nodes: [], sources: [{ name: 'github', kind: 'Intake', state: 'flowing' }, { name: 'prom', kind: 'Source', state: 'silent' }, { name: 'jira', kind: 'Intake', state: 'failing' }, { name: 'old', kind: 'Source', state: 'paused' }] });
    expect(m.pipes.map((p: { name: string; tone: string }) => `${p.name}:${p.tone}`)).toEqual(['github:ok', 'prom:warn', 'jira:crit', 'old:off']);
    for (const p of m.pipes) { expect(p.x).toBeLessThan(m.core.x); expect(p.path.endsWith(`${m.core.x - m.core.r} ${m.core.y.toFixed(1)}`)).toBe(true); }
    expect(m.pipes[1].y - m.pipes[0].y).toBe(m.pipes[2].y - m.pipes[1].y);
    expect(m.buildings).toEqual([]);
  });

  it('clusters, worker pools and learned hosts become areas below the districts, with their nodes', () => {
    const m = L.build({
      nodes: tree(2, 2, [{ id: 'host:db1', kind: 'host', name: 'db1', title: 'db1', parent: 'company:acme', total: zero }]),
      clusters: [{ name: 'prod', title: 'Cluster prod', state: 'fault', nodes: [{ name: 'n1', state: 'ok' }, { name: 'n2', state: 'error' }] }, { name: 'own', title: 'This cluster', state: 'ok', nodes: [{ name: 'cp', state: 'ok' }] }],
      pools: [{ name: 'dop-workers', link: { ok: true }, capacity: { accept: false }, used: 1, max: 2, nodes: [{ name: 'w1', ready: true }] }],
    });
    expect(m.areas.map((a: { id: string; state: string }) => `${a.id}:${a.state}`)).toEqual(['cluster:own:ok', 'cluster:prod:crit', 'pool:dop-workers:warn', 'known:infra:off']);
    const below = Math.max(...m.districts.map((d: Rect) => d.y + d.h));
    for (const a of m.areas) { expect(a.y).toBeGreaterThan(below); for (const n of a.nodes) expect(inside(n, a)).toBe(true); }
    expect(m.areas[1].nodes.map((n: { state: string }) => n.state)).toEqual(['ok', 'crit']);
  });

  it('200 services lay out fast and stay inside their bounds', () => {
    const d = { nodes: tree(20, 10), needs: Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, kind: 'approval', title: `A${i}`, task: `T-${i}`, service: `s${i % 20}-${i % 10}` })), agents: Array.from({ length: 20 }, (_, i) => ({ id: `job:${i}`, label: 'X', task: `T-${i}`, service: `s${i}-1` })) };
    const t0 = performance.now();
    const m = L.build(d);
    expect(performance.now() - t0).toBeLessThan(250);
    expect(m.buildings).toHaveLength(200);
    for (const b of m.buildings) expect(inside(b, m.bounds)).toBe(true);
    expect(m.bounds.w).toBeLessThan(2600); // rows wrap: not one long line
  });

  it('search finds services, teams, areas, sources and pins by their words', () => {
    const m = L.build({ nodes: tree(2, 2), sources: [{ name: 'jira', kind: 'Intake', state: 'failing' }], needs: [{ id: 'a:T-9/apply', kind: 'approval', title: 'Approve apply', task: 'T-9', service: 's0-1' }] });
    const p = L.places(m);
    const find = (q: string) => p.filter((x: { words: string }) => q.split(' ').every((w) => x.words.includes(w))).map((x: { id: string }) => x.id);
    expect(find('service 1.1')).toEqual(['svc:s1-1']);
    expect(find('team 0')).toContain('district:t0');
    expect(find('jira')).toEqual(['source:Intake:jira']);
    expect(find('t-9')).toEqual(['pin:a:T-9/apply']);
  });

  it('layers: the Cost bins are fixed dollars; an owner is the first person named on a service, else its team, with initials and a stable hue', () => {
    expect([0, 0.004, 0.09, 0.1, 0.99, 1, 9.99, 10, 500].map((u) => L.costLevel(u))).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4]);
    expect(L.costLevel(undefined)).toBe(0);
    const nodes = tree(1, 2);
    (nodes.find((n: { id: string }) => n.id === 'service:s0-0') as Record<string, unknown>).owners = ['Anna Berg', 'bob'];
    const m = L.build({ nodes });
    const [a, b] = m.buildings;
    const d = m.districts[0];
    expect(a.owners).toEqual(['Anna Berg', 'bob']);
    expect(L.ownerOf(a, d)).toMatchObject({ kind: 'person', name: 'Anna Berg', initials: 'AB', all: ['Anna Berg', 'bob'] });
    expect(L.ownerOf(a, d).hue).toBe(L.ownerOf({ owners: ['Anna Berg'] }).hue);
    expect(L.ownerOf(b, d)).toMatchObject({ kind: 'team', name: d.team, hue: d.hue });
    expect(L.ownerOf({ owners: [] }, null)).toMatchObject({ kind: 'none', initials: '?' });
    expect([L.initials('platform-team'), L.initials('anna'), L.initials('@ops.on_call')]).toEqual(['PT', 'AN', 'OO']);
  });

  it('the camera: fit shows the whole rectangle, zoomAt keeps the point under the pointer, levels switch', () => {
    const c = L.fit({ x: 0, y: 0, w: 2000, h: 1000 }, 1000, 500, 0.1, 3, 0);
    expect(c.z).toBeCloseTo(0.5);
    expect(c.x).toBeCloseTo(0); expect(c.y).toBeCloseTo(0);
    const z = L.zoomAt({ x: 10, y: 20, z: 1 }, 2, 110, 120);
    expect((110 - z.x) / z.z).toBeCloseTo(100); expect((120 - z.y) / z.z).toBeCloseTo(100);
    expect(L.zoomAt({ x: 0, y: 0, z: 2.4 }, 2, 0, 0).z).toBe(2.5);
    expect([L.level(0.3), L.level(1), L.level(1.6)]).toEqual(['far', 'mid', 'near']);
  });
});

describe('DOP_CANVAS: where the Canvas is the start page', () => {
  it('parses all, off, and profile names', () => {
    expect(parseCanvas(undefined)('hs')).toBe(false);
    expect(parseCanvas('off')('hs')).toBe(false);
    expect(parseCanvas('all')('x')).toBe(true);
    expect(parseCanvas('on')('x')).toBe(true);
    const f = parseCanvas('hs, acme');
    expect([f('hs'), f('acme'), f('globex'), f('new', ['hs'])]).toEqual([true, true, false, true]);
    expect(() => parseCanvas('hs,Bad Name')).toThrow(/not a profile name/);
  });

  let stop: (() => Promise<unknown>) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; delete process.env.DOP_CANVAS; });
  it('/api/me says ui.canvas per profile; the page serves the canvas files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-canvas-'));
    const common = ['--agents', join(import.meta.dirname, '../../../examples/agents'), '--data', join(dir, 'data'), '--model', 'none'];
    const token = async (ws: string) => { const out: string[] = []; await run(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', ws, ...common], { out: (s) => out.push(s), err: () => undefined }); return out.join('\n').split('\n')[0]!; };
    const a = await token('acme'), g = await token('globex');
    process.env.DOP_CANVAS = 'acme';
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--ws', 'all', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); void done.then(() => r(0)); });
    stop = async () => { ac.abort(); return done; };
    const me = async (ws: string, t: string) => (await (await fetch(`http://127.0.0.1:${port}/w/${ws}/api/me`, { headers: { Authorization: `Bearer ${t}` } })).json()) as { ui: { canvas: boolean } };
    expect((await me('acme', a)).ui).toEqual({ canvas: true });
    expect((await me('globex', g)).ui).toEqual({ canvas: false });
    for (const f of ['canvas.js', 'canvas-layout.js', 'canvas.css']) expect((await fetch(`http://127.0.0.1:${port}/w/acme/${f}`)).status, f).toBe(200);
  }, 20_000);
});
