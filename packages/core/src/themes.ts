/**
 * Theme tags of recurring work (SPEC §5.11): triage gives every ticket 1–3 tags from the workspace's vocabulary.
 * A tag outside the vocabulary is never stored silently: it is kept as a proposed theme in the audit, for a person to
 * add to the Workspace's `themes`.
 */
import type { Catalogue, Workspace } from '@devops-operator/resources';

/** The vocabulary of a workspace that names none (Workspace `spec.themes`). */
export const DEFAULT_THEMES: readonly string[] = [
  'access request', 'permissions', 'onboarding', 'offboarding',
  'red ci', 'flaky tests', 'build and deploy', 'rollback',
  'secret rotation', 'certificates', 'dns', 'vpn issues', 'networking',
  'capacity', 'disk full', 'node pool resize', 'kubernetes workloads',
  'database', 'backups', 'monitoring and alerts', 'noisy alerts', 'incident',
  'cost', 'terraform change', 'dependency upgrade', 'other',
];

/** The theme vocabulary of a workspace: its own list, else the default one. */
export function themesOf(cat: Catalogue, workspace: string): string[] {
  const own = (cat.find('Workspace', workspace)?.resource as Workspace | undefined)?.spec.themes;
  return own?.length ? [...own] : [...DEFAULT_THEMES];
}

const norm = (s: string) => s.toLowerCase().replace(/[\s_]+/g, ' ').trim();

/**
 * The model's tags against the vocabulary: at most three that are in it, in order, without repeats; the rest are
 * proposed themes. A plural or a different case still matches ("VPN Issue" → `vpn issues`).
 */
export function sortTags(raw: string[], vocabulary: readonly string[]): { tags: string[]; proposed: string[] } {
  const byNorm = new Map<string, string>();
  for (const v of vocabulary) {
    byNorm.set(norm(v), v);
    byNorm.set(norm(v).replace(/s$/, ''), v);
  }
  const tags: string[] = [];
  const proposed: string[] = [];
  for (const r of raw) {
    const n = norm(String(r)).slice(0, 48);
    if (!n) continue;
    const hit = byNorm.get(n) ?? byNorm.get(n.replace(/s$/, ''));
    if (hit) { if (!tags.includes(hit) && tags.length < 3) tags.push(hit); }
    else if (!proposed.includes(n) && proposed.length < 3) proposed.push(n);
  }
  return { tags, proposed };
}
