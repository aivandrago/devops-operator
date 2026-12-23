import { KINDS, SCHEMAS } from './kinds.js';
import { relaxRequired } from './defaults.js';

/** Plain JSON Schemas (draft-07 style, as TypeBox emits them) for editors and CI, one per kind. Fields with a default (defaults.ts) are not required. */
export function jsonSchemas(): Record<string, object> {
  const out: Record<string, object> = {};
  for (const k of KINDS) {
    out[k] = { $schema: 'http://json-schema.org/draft-07/schema#', title: k, ...relaxRequired(k, JSON.parse(JSON.stringify(SCHEMAS[k])) as Record<string, unknown>) };
  }
  return out;
}
