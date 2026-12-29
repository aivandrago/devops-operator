/**
 * Near-duplicate questions (SPEC §5.6.20): the triage and core's own "What is the <input>?" may ask one thing twice
 * ("Which repository holds the alert rule?" and "What is the repo?"). A cheap normalized check, no model call: the
 * meaning words of one are all in the other's, with a few synonyms (repository = repo, environment = env).
 */
const Q_STOP = new Set(['a', 'an', 'the', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'is', 'are', 'was', 'be', 'it', 'its', 'this', 'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'where', 'when', 'how', 'do', 'does', 'did', 'should', 'shall', 'would', 'could', 'can', 'will', 'we', 'you', 'i', 'our', 'your', 'there', 'please', 'and', 'or', 'exactly', 'name', 'value', 'one', 'use']);
const Q_SAME: Record<string, string> = { repository: 'repo', repositories: 'repo', repos: 'repo', environment: 'env', environments: 'env', namespace: 'ns', namespaces: 'ns', cluster: 'cluster', clusters: 'cluster' };
/** The words that carry a question's meaning, normalized: lower case, no stop words, the same word for its synonyms. */
export function questionWords(q: string): Set<string> {
  const out = new Set<string>();
  for (const raw of q.toLowerCase().match(/[\p{L}\p{N}_./-]+/gu) ?? []) {
    let w = raw.replace(/^[-_./]+|[-_./]+$/g, '');
    if (!w || Q_STOP.has(w)) continue;
    w = Q_SAME[w] ?? (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
    out.add(Q_SAME[w] ?? w);
  }
  return out;
}

/** `a` asks nothing `b` does not ask already (its meaning words are all in `b`'s): "What is the repo?" vs "Which repository holds the rule?". */
export function asksSame(a: string, b: string): boolean {
  const x = questionWords(a), y = questionWords(b);
  if (!x.size || !y.size) return a.trim().toLowerCase() === b.trim().toLowerCase();
  return [...x].every((w) => y.has(w)) || [...y].every((w) => x.has(w));
}

/** The questions with their near-duplicates collapsed: the one that says more stays, at the place of the first. */
export function dedupeQuestions(questions: string[]): string[] {
  const out: string[] = [];
  for (const q of questions.map((x) => String(x).trim()).filter(Boolean)) {
    const i = out.findIndex((k) => asksSame(q, k));
    if (i < 0) { out.push(q); continue; }
    if (questionWords(q).size > questionWords(out[i]!).size) out[i] = q;
  }
  return out;
}
