/**
 * Schema upgrades of the record inside the store (ADR docs/adr/0001-store-record.md §2.6).
 *
 * A record says which schema it was written with (record 1 of its meta collection). A build with another one compares:
 *
 * - **Added tables and columns** need no change of the rows: a table without records is empty, and a column a row does
 *   not have reads as its default (`RecTable.decode`); the row gets it with its next change. The record's schema is
 *   written again, nothing else.
 * - **Everything else** (a table or a column gone, another key, a column that must have a value and has no default,
 *   rows to fill or to change) is the work of a step in RECORD_STEPS.
 * - **Every version needs its step here**, also when it has nothing to do (`{ to, why }`): the author of a migration
 *   says that its rows need nothing, dop never guesses it. A test fails without it.
 *
 * Order: the caller's backup, the new tables' collections, the steps from the old version up, the schema record last.
 * A process stopped on the way finds the old version and does it all again: a step must give the same when run twice.
 */
import type { RecordDb } from './record-db.js';
import type { RecordColumn, RecordPart, RecordTableDef } from './record-schema.js';
import type { RowSchema } from './store-rows.js';
import { StateError } from './store.js';

/** The first version the record was made with: older ones were never in a store. */
export const RECORD_FROM: Record<'rows' | 'config', number> = { rows: 28, config: 0 };

export interface RecordStep {
  /** The version (STATE_SCHEMA) this step ends at. */
  to: number;
  /** What changed, for the log; for a step without `run`, why the rows need nothing. */
  why: string;
  /** The changes that are not additions which this step takes care of: `table`, `table.column`. */
  handles?: string[];
  /** Change the rows, through `db.tx` (at most 500 a transaction). Run twice it must give the same. */
  run?: (db: RecordDb) => void;
}
export const RECORD_STEPS: Record<'rows' | 'config', RecordStep[]> = {
  rows: [
    // the clusters of the DOP Cluster Agent come from the files beside the profile, taken in once by core at its
    // start under the writer lease (core cluster-hub.ts), not by this step: it has no rows to change
    { to: 29, why: 'two new tables, clusters and cluster_pictures: additions only, empty until core takes in clusters.json' },
    // the step journal starts empty: the calls of steps that ran before it were never journaled, and nothing is made up
    { to: 30, why: 'a new table, step_journal: an addition only, empty until an agent step makes a changing call' },
    // a conversation archived by hand: a column that may be empty, every row from before reads as not archived
    { to: 31, why: 'new columns chat_about.archived_at and kept_at: additions only, empty (not archived) on every row from before' },
  ],
  config: [],
};

export interface RecordUpgrade { from: number; to: number; tables: string[]; columns: string[]; steps: RecordStep[] }

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
/** A column's DEFAULT as SQLite gives it (the literals dop's schema uses). */
export function columnDefault(c: RecordColumn): string | number | null {
  const d = c.dflt;
  if (d === null || d === undefined || /^NULL$/i.test(d)) return null;
  const m = /^'(.*)'$/s.exec(d);
  if (m) return m[1]!.replace(/''/g, "'");
  if (NUMERIC.test(d)) return Number(d);
  throw new Error(`column ${c.name}: default ${d} is not a literal`);
}

/** What opening a record of schema `had` with `defs` has to do; undefined: nothing. Throws when it cannot be done. */
export function planUpgrade(part: 'rows' | 'config', had: Pick<RowSchema, 'userVersion' | 'tables'>, defs: Pick<RecordPart, 'userVersion'> & { tables: RecordTableDef[] }, all: RecordStep[] = RECORD_STEPS[part]): RecordUpgrade | undefined {
  const from = had.userVersion, to = defs.userVersion;
  const steps: RecordStep[] = [];
  const problems: string[] = [];
  for (let v = from + 1; v <= to; v++) {
    const s = all.find((x) => x.to === v);
    if (s) steps.push(s); else problems.push(`no step to version ${v}`);
  }
  const handled = new Set(steps.flatMap((s) => s.handles ?? []));
  const tables: string[] = [], columns: string[] = [];
  const old = new Map(had.tables.map((t) => [t.name, t]));
  for (const d of defs.tables) {
    const o = old.get(d.name);
    if (!o) { tables.push(d.name); continue; }
    if ((o.id !== d.id || o.pk.join() !== d.pk.join()) && !handled.has(d.name)) problems.push(`table ${d.name} has another key`);
    for (const c of d.cols) {
      if (o.cols.includes(c.name)) continue;
      columns.push(`${d.name}.${c.name}`);
      if (c.notnull && columnDefault(c) === null && !handled.has(`${d.name}.${c.name}`)) problems.push(`column ${d.name}.${c.name} must have a value and has no default`);
    }
  }
  // the same version with more than this build knows is another build's addition: left as it is
  if (to > from) {
    const now = new Map(defs.tables.map((t) => [t.name, t]));
    for (const o of had.tables) {
      const d = now.get(o.name);
      if (!d) { if (!handled.has(o.name)) problems.push(`table ${o.name} is gone`); continue; }
      for (const c of o.cols) if (!d.cols.some((x) => x.name === c) && !handled.has(`${o.name}.${c}`)) problems.push(`column ${o.name}.${c} is gone`);
    }
  }
  if (problems.length) throw new StateError(`the record of ${part} has schema ${from} and this build ${to}, and this build cannot upgrade it (${problems.join('; ')}): nothing was changed, run the build from before`, 'invalid');
  return steps.length || tables.length || columns.length ? { from, to, tables, columns, steps } : undefined;
}
