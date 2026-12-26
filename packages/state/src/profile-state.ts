/**
 * The state store of a profile, whichever mode DOP_STORE names: SQLite (`<data>/<profile>/state.db`, with or without
 * the double write) or the record mode (DOP_STORE=kurwa, kurwa-embedded: the profile's record in the store, no SQLite).
 * Core opens its profiles through here; the SQLite-only admin commands open their files with SqliteStateStore.
 */
import { join } from 'node:path';
import type { KnowledgeStore } from './knowledge.js';
import { RecordProfile, recordMode, type RecordMode } from './record-profile.js';
import { RecordStateStore } from './record-state.js';
import { openWorkspaceState, type SqliteOptions } from './sqlite.js';
import { StateError, type StateStore, type StoreHealthView, type StoreMetricsView } from './store.js';

/** What core uses of a profile's state store. */
export type ProfileState = StateStore & {
  knowledge(workspace: string): KnowledgeStore;
  storeHealth(): StoreHealthView | undefined;
  storeMetrics(range?: '24h' | '7d', o?: { series?: boolean }): StoreMetricsView | undefined;
  close(): void;
};

/** Open a profile's state store in the mode DOP_STORE names (`opts.env`, else the process's). */
export function openProfileState(dataDir: string, workspace: string, opts: SqliteOptions & { readOnly?: boolean; waitLeaseMs?: number } = {}): ProfileState {
  if (!/^[a-z0-9-]+$/.test(workspace)) throw new StateError(`bad workspace name "${workspace}"`, 'invalid');
  const env = opts.env ?? process.env;
  if (!recordMode(env)) return openWorkspaceState(dataDir, workspace, opts);
  const p = RecordProfile.open(join(dataDir, workspace), env, { ...(opts.now ? { now: opts.now } : {}), ...(opts.log ? { log: opts.log } : {}), ...(opts.readOnly ? { readOnly: true } : {}), ...(opts.waitLeaseMs !== undefined ? { waitLeaseMs: opts.waitLeaseMs } : {}) });
  try { return new RecordStateStore(p, { ...(opts.now ? { now: opts.now } : {}) }); } catch (e) { p.release(); throw e; }
}

/** The record mode DOP_STORE names, or none. */
export { recordMode, type RecordMode };
