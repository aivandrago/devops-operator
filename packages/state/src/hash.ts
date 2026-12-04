import { createHash } from 'node:crypto';

/** JSON with object keys sorted, so that equal values always give equal bytes (the audit chain depends on it). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sort(value));
}

function sort(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sort);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sort(x);
    }
    return out;
  }
  return v;
}

export function sha256(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}
