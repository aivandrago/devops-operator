import { describe, expect, it } from 'vitest';
import { CONFIG_SCHEMA, RECORD_SCHEMA, STATE_SCHEMA, columnDefault } from '../src/index.js';

// The tables of the record (record-schema.ts). Another digest: the tables changed. A build then opens the records older ones
// wrote through planUpgrade: raise userVersion, add the step (record-upgrade.ts) and only then change the digest here.
describe('the record schema', () => {
  it('changes only with its version', () => {
    expect([RECORD_SCHEMA.rows.userVersion, RECORD_SCHEMA.rows.sig]).toEqual([29, '3723b652f7d3e2a7']);
    expect([RECORD_SCHEMA.config.userVersion, RECORD_SCHEMA.config.sig]).toEqual([0, '105ba0c0e027e912']);
    expect([STATE_SCHEMA, CONFIG_SCHEMA]).toEqual([29, 1]);
  });

  it('every table has its key among its columns, and defaults that can be read', () => {
    for (const part of ['rows', 'config'] as const) {
      const names = RECORD_SCHEMA[part].tables.map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
      for (const t of RECORD_SCHEMA[part].tables) {
        const cols = t.cols.map((c) => c.name);
        expect(new Set(cols).size, t.name).toBe(cols.length);
        expect(cols, t.name).toEqual(expect.arrayContaining(t.pk));
        expect(t.id === 'int' ? t.pk.length : 1, t.name).toBe(1);
        for (const c of t.cols) expect(() => columnDefault(c), `${t.name}.${c.name}`).not.toThrow();
      }
    }
  });
});
