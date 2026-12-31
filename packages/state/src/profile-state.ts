/**
 * The state store of a profile: its record in the store (record-state.ts), embedded in the profile's folder or on the
 * store cluster (DOP_STORE, record-profile.ts). Core opens its profiles through here.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordConfigStore, openProfileConfig } from './record-config.js';
import { RecordProfile, recordMode, type RecordMode } from './record-profile.js';
import { RecordStateStore } from './record-state.js';
import { StateError } from './store.js';

/** What core uses of a profile's state store. */
export type ProfileState = RecordStateStore;

export interface StateOptions {
  /** Clock in ms; tests inject a fake one. */
  now?: () => number;
  /** Environment of the store (DOP_STORE, DOP_KURWA_ADDON, DOP_EMBED_MODEL, DOP_BACKUP_DIR); process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** Where the store reports; stderr by default. */
  log?: (s: string) => void;
  readOnly?: boolean;
  waitLeaseMs?: number;
}

/** Open a profile's state store (`opts.env`, else the process's, says where it is). */
export function openProfileState(dataDir: string, workspace: string, opts: StateOptions = {}): ProfileState {
  if (!/^[a-z0-9-]+$/.test(workspace)) throw new StateError(`bad workspace name "${workspace}"`, 'invalid');
  const env = opts.env ?? process.env;
  const p = RecordProfile.open(join(dataDir, workspace), env, { ...(opts.now ? { now: opts.now } : {}), ...(opts.log ? { log: opts.log } : {}), ...(opts.readOnly ? { readOnly: true } : {}), ...(opts.waitLeaseMs !== undefined ? { waitLeaseMs: opts.waitLeaseMs } : {}) });
  try { return new RecordStateStore(p, { ...(opts.now ? { now: opts.now } : {}) }); } catch (e) { p.release(); throw e; }
}

/** The record mode DOP_STORE names, or none. */
export { recordMode, type RecordMode };

/** A profile that lives only until it is closed: an embedded store in a temporary folder, removed with it (a plan, a check). */
export function scratchProfile(opts: { now?: () => number } = {}): { config: RecordConfigStore; store: ProfileState; close(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'dop-scratch-'));
  const env: NodeJS.ProcessEnv = { ...process.env, DOP_STORE: 'kurwa-embedded', DOP_BACKUP_DIR: '', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_EMBED_MODEL: '' };
  try {
    const store = openProfileState(dir, 'scratch', { ...opts, env });
    const config = openProfileConfig(dir, 'scratch', { ...opts, env });
    return { config, store, close: () => { try { config.close(); store.close(); } finally { rmSync(dir, { recursive: true, force: true }); } } };
  } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
}
