/** Shared by the SQLite store and the record mode, with no SQLite: the audit chain's hash. */
import { canonicalJson, sha256 } from './hash.js';
import type { AuditRow } from './store.js';

/** The `prev` of the first audit row. */
export const GENESIS_HASH = '0'.repeat(64);

/** An audit row's hash: SHA-256 of its fields (the hash itself left out) as canonical JSON. */
export function auditRowHash(r: Omit<AuditRow, 'hash'>): string {
  return sha256(canonicalJson({ seq: r.seq, at: r.at, task: r.task, actor: r.actor, kind: r.kind, data: r.data, prev: r.prev }));
}
