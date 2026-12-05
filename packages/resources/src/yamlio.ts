/** YAML in and out for the resource editor and `config apply` (one document at a time). */
import { parseAllDocuments, stringify } from 'yaml';

type Parsed = { doc?: Record<string, unknown>; error?: string };

function docs(text: string) {
  return parseAllDocuments(text).filter((d) => d.contents !== null || d.errors.length);
}

function one(d: ReturnType<typeof docs>[number]): Parsed {
  if (d.errors.length) return { error: `YAML: ${d.errors[0]!.message.split('\n')[0]}` };
  const obj = d.toJS() as unknown;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'a resource is a mapping with apiVersion, kind, metadata and spec' };
  return { doc: obj as Record<string, unknown> };
}

/** One YAML document as an object; errors as text. */
export function parseOne(text: string): Parsed {
  const all = docs(text);
  if (!all.length) return { error: 'empty document' };
  if (all.length > 1) return { error: 'one resource at a time: remove the other documents (---)' };
  return one(all[0]!);
}

/** Every document of a YAML text, for `config apply -f`. */
export function parseMany(text: string): Parsed[] {
  return docs(text).map(one);
}

export function toYaml(doc: unknown): string {
  return stringify(doc, { lineWidth: 0 });
}
