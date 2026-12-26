/**
 * node:sqlite, loaded when a SQLite file is opened and not before: in the record mode (DOP_STORE=kurwa,
 * kurwa-embedded) no SQLite file is opened, so the module is never loaded (test/record-no-sqlite.test.ts).
 */
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';

const req = createRequire(import.meta.url);
type Sqlite = typeof import('node:sqlite');
let mod: Sqlite | undefined;

/** The module itself. */
export function sqliteModule(): Sqlite { return (mod ??= req('node:sqlite') as Sqlite); }

/** A SQLite file (or ':memory:') opened. */
export function openSqlite(path: string, o?: ConstructorParameters<Sqlite['DatabaseSync']>[1]): DatabaseSync {
  const M = sqliteModule();
  return o ? new M.DatabaseSync(path, o) : new M.DatabaseSync(path);
}
