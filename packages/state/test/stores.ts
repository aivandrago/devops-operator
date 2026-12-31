/** Empty stores for tests: the embedded store in a folder of its own, gone when the test process ends. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connectionStoreFor, openProfileConfig, openProfileState, peopleStoreFor,
  ftsTerms, type ConfigStoreApi, type ConnectionStore, type PeopleStore, type RecordConfigStore, type RecordStateStore,
} from '@devops-operator/state';

type Now = { now?: () => number };
type Key = (create: boolean) => Buffer | undefined;
const env = () => ({ ...process.env, DOP_STORE: 'kurwa-embedded', DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_BACKUP_DIR: '' });
const dirs: string[] = [];
process.on('exit', () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'dop-mem-')); dirs.push(d); return d; };

export const memState = (o: Now = {}): RecordStateStore => openProfileState(dir(), 'acme', { env: env(), log: () => undefined, ...o }) as RecordStateStore;
export const memConfig = (o: Now = {}): ConfigStoreApi => openProfileConfig(dir(), 'acme', { env: env(), ...o });
export const memConnections = (workspace: string, key: Key, o: Now = {}): ConnectionStore => connectionStoreFor(memConfig(), workspace, key, o);
export const memPeople = (workspace: string, key: Key, o: Now = {}): PeopleStore => peopleStoreFor(memConfig(), workspace, key, o);

/** The profile `acme` in `root`, to open it again after a restart. */
export const stateIn = (root: string, o: Now = {}): RecordStateStore => openProfileState(root, 'acme', { env: env(), log: () => undefined, ...o }) as RecordStateStore;
/** Every row of a table as the store keeps it (to look for what must not be there in plain text). */
export const rowsOf = (c: ConfigStoreApi, table: string): Record<string, unknown>[] => (c as RecordConfigStore).profile.config.t(table).all();
/** Facts made older than they are. */
export function ageFacts(s: RecordStateStore, ids: number[], set: { updated: number; created?: number }): void {
  const db = s.profile.rows, t = db.t('knowledge_facts');
  db.tx((w) => { for (const id of ids) { const r = t.get(id)!; w.update(t, r, set, { terms: ftsTerms(String(r.text)) }); } });
}
