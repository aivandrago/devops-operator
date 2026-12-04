import { KINDS, SCHEMAS } from './kinds.js';

/** Plain JSON Schemas (draft-07 style, as TypeBox emits them) for editors and CI, one per kind. */
export function jsonSchemas(): Record<string, object> {
  const out: Record<string, object> = {};
  for (const k of KINDS) {
    out[k] = { $schema: 'http://json-schema.org/draft-07/schema#', title: k, ...JSON.parse(JSON.stringify(SCHEMAS[k])) };
  }
  return out;
}
