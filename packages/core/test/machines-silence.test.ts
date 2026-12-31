/**
 * A machine that sends no SKT report: the silence counts from when devops-operator was up to take reports (a restart or an
 * outage of its own is not the agent's), it is one finding per machine that updates in place, it resolves when reports come
 * back, and the auto-filing rule drafts one ticket for it, never one per silence.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { memState, stateIn } from '../../state/test/stores.js';
import { AutoFiler, FindingFiler, SourceReader, isAutoDraftMoot, parseMachineReport, type Tracker, type TicketDraft } from '../src/index.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-30T14:50:00Z');
const SOURCE = '---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: servers, workspace: acme }\nspec: { type: skt, machines: true }\n';
const GITEA = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Intake', metadata: { name: 'gitea-sandbox', workspace: 'acme' }, spec: { type: 'gitea', repository: 'acme/sandbox', labels: ['devops'], coordinator: 'coordinator' } };

function catalogue(autoFile?: Record<string, unknown>): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-silence-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'machines.yaml'), SOURCE);
  const pol = loadCatalogue(dir).find('Policy', 'default')!.resource! as unknown as { spec: Record<string, unknown> };
  return loadCatalogue(dir, { overrides: [
    { kind: 'Intake', name: 'gitea-sandbox', workspace: 'acme', doc: GITEA, label: 'test' },
    ...(autoFile ? [{ kind: 'Policy', name: 'default', doc: { ...pol, spec: { ...pol.spec, improve: { autoFile } } }, label: 'test' }] : []),
  ] });
}

/** A report of one machine as the API stores it (the HTTP side is covered in machines.test.ts). */
const send = (store: StateStore, node: string) => {
  const { machine, events } = parseMachineReport({ format: 1, node, mode: 'auto', improvement: 0, held: [], results: [], symptoms: [], suggested: [], events: [] });
  store.putMachineReport({ workspace: 'acme', source: 'servers', node, report: machine, improvement: machine.improvement, events });
};
const silent = (store: StateStore, status?: 'open' | 'resolved') => store.listFindings({ workspace: 'acme', ...(status ? { status } : {}) }).filter((f) => f.key.endsWith(':silent'));

describe('a machine that sends no SKT report', () => {
  it('a restart of devops-operator itself is not the agents\' silence: it counts from when core was up again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-silence-root-'));
    let now = T0;
    const cat = catalogue();
    let store = stateIn(root, { now: () => now });
    let reader = new SourceReader({ store, workspace: 'acme', catalogue: () => cat, now: () => now });
    for (; now < T0 + 6 * MIN; now += MIN) { send(store, 'web-1'); send(store, 'web-2'); await reader.tick(); }
    expect(silent(store)).toEqual([]);
    // the last reports at 14:55; core goes down for seven minutes (the server it runs on lost power)
    store.close();
    now += 7 * MIN;
    store = stateIn(root, { now: () => now });
    reader = new SourceReader({ store, workspace: 'acme', catalogue: () => cat, now: () => now });
    // the first read after the start: the reports are 8 minutes old, but core has been up for seconds only
    now += 30_000; await reader.tick();
    expect(silent(store)).toEqual([]);
    expect(reader.state('servers')!.machines!.map((m) => [m.node, !!m.stale])).toEqual([['web-1', false], ['web-2', false]]);
    // web-1 reports again (its first tries timed out while core started); web-2 does not
    now += 40_000; send(store, 'web-1');
    for (let i = 0; i < 3; i++) { now += MIN; send(store, 'web-1'); await reader.tick(); }
    expect(silent(store).map((f) => [f.title, f.data.lastReport])).toEqual([['web-2 sends no SKT reports', '2026-12-30 14:55 UTC']]);
    store.close();
  });

  it('is one finding per machine: a longer silence updates it, reports resolve it, the next silence reopens the same one', async () => {
    let now = T0;
    const store = memState({ now: () => now });
    const cat = catalogue();
    const reader = new SourceReader({ store, workspace: 'acme', catalogue: () => cat, now: () => now });
    send(store, 'web-1'); await reader.tick();
    now += 4 * MIN; await reader.tick();
    const [first] = silent(store, 'open');
    expect(first).toMatchObject({ key: 'source:servers:web-1:silent', title: 'web-1 sends no SKT reports', data: { machine: 'web-1', lastReport: '2026-12-30 14:50 UTC' } });
    for (let i = 0; i < 5; i++) { now += MIN; await reader.tick(); }
    expect(silent(store).map((f) => [f.id, f.title, f.status])).toEqual([[first!.id, 'web-1 sends no SKT reports', 'open']]);
    // reports come back: resolved, kept (not deleted)
    send(store, 'web-1'); now += MIN; await reader.tick();
    expect(silent(store).map((f) => [f.id, f.status, f.data.state])).toEqual([[first!.id, 'resolved', 'resolved']]);
    expect(reader.state('servers')!.findings).toBe(0);
    // silent again later: the same finding opens again, with the new time of the last report as a figure
    now += 10 * MIN; send(store, 'web-1');
    now += 4 * MIN; await reader.tick();
    expect(silent(store).map((f) => [f.id, f.status, f.title, f.data.lastReport])).toEqual([[first!.id, 'open', 'web-1 sends no SKT reports', '2026-12-30 15:10 UTC']]);
    // a resolved silence is forgotten after 30 days
    send(store, 'web-1'); now += MIN; await reader.tick();
    now += 31 * 24 * 60 * MIN;
    for (let i = 0; i < 2; i++) { send(store, 'web-1'); now += MIN; await reader.tick(); }
    expect(silent(store)).toEqual([]);
  });

  it('the auto-filing rule drafts one ticket for a machine, out of the Inbox while it reports, the same one when it is silent again', async () => {
    let now = T0;
    const store = memState({ now: () => now });
    const cat = catalogue({ tracker: 'gitea-sandbox', kinds: ['source'] });
    const filed: TicketDraft[] = [];
    const t: Tracker = {
      name: 'Gitea', source: 'gitea:gitea-sandbox', fileIn: 'Gitea gitea-sandbox', poll: async () => [], comment: async () => 'posted' as const, transition: async () => 'moved' as const,
      create: async (d: TicketDraft) => { filed.push(d); return { key: `acme/sandbox#${filed.length}`, url: 'https://tracker.example/1' }; },
      filer: () => ({ fileIn: 'Gitea gitea-sandbox', create: async (d: TicketDraft) => { filed.push(d); return { key: `acme/sandbox#${filed.length}`, url: 'https://tracker.example/1' }; } }),
    };
    const auto = new AutoFiler({ store, workspace: 'acme', catalogue: () => cat, trackers: () => [t], writes: () => true, filer: new FindingFiler(store), now: () => now });
    const reader = new SourceReader({ store, workspace: 'acme', catalogue: () => cat, now: () => now });
    const drafts = () => store.listOutbox({ workspace: 'acme', status: 'draft' });
    const shown = () => drafts().filter((d) => !isAutoDraftMoot(d, (id) => store.getFinding(id)));
    send(store, 'web-1'); await reader.tick();
    for (let round = 0; round < 3; round++) {
      now += 4 * MIN; await reader.tick(); await auto.run();
      expect(drafts().map((d) => d.facts.title)).toEqual(['[devops-operator] web-1 sends no SKT reports']);
      expect(shown()).toHaveLength(1);
      send(store, 'web-1'); now += MIN; await reader.tick(); await auto.run();
      expect(shown()).toEqual([]);
      expect(drafts()).toHaveLength(1);
    }
    expect(filed).toEqual([]);
    // a draft whose finding is gone (as after a version that deleted resolved silences) is discarded by the next pass
    store.closeFinding(silent(store)[0]!.id);
    await auto.run();
    expect(drafts()).toEqual([]);
    expect(store.listOutbox({ workspace: 'acme', status: 'discarded' }).map((d) => d.facts.title)).toEqual(['[devops-operator] web-1 sends no SKT reports']);
  });
});
