/**
 * How a profile's rows are kept in the store: one collection per table (`row.t.<table>` for the state, `cfg.t.<table>`
 * for the config), a record's id from the row's key, and the schema they were written with beside them (`row.m`).
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJson } from './hash.js';

export type RowPart = 'rows' | 'config';
/** The collection prefix of each part: `<prefix>.t.<table>` the rows, `<prefix>.m` the schema (id 1) and the marks. */
export const ROW_PREFIX: Record<RowPart, string> = { rows: 'row', config: 'cfg' };
/** The format of the records. */
export const ROWS_FORMAT = 1;

export interface RowTable {
  name: string;
  cols: string[];
  /** The primary key's columns, in key order. */
  pk: string[];
  /** int: the integer key is the record id; hash: 52 bits of the key's SHA-256; rowid: a table without a key. */
  id: 'int' | 'hash' | 'rowid';
}

/** The record id of a key that is not an integer: 52 bits of the SHA-256 of the key as canonical JSON (never 0). */
export function hashId(key: unknown[]): number {
  return parseInt(createHash('sha256').update(canonicalJson(key)).digest('hex').slice(0, 13), 16) + 1;
}

/** The schema the rows were written with. */
export interface RowSchema {
  format: number;
  part: RowPart;
  token: string;
  userVersion: number;
  tables: RowTable[];
  sig: string;
  at: number;
  counts: Record<string, number>;
  /** The upgrades made inside the store (record-upgrade.ts), the newest last. */
  upgrades?: { from: number; to: number; at: number }[];
}

/** A profile's folder, the same name whatever path it was opened by. */
export function dirKey(dir: string): string {
  const d = resolve(dir);
  try { return realpathSync(d); } catch { return d; }
}
