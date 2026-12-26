import type { DatabaseSync } from 'node:sqlite';
import { openSqlite } from './sqlite-load.js';
import { ftsQuery, searchWords } from './knowledge.js';

export { ftsQuery, searchWords };

type Row = Record<string, unknown>;

/**
 * Knowledge searches for comparing the text ranking of the embedded store with SQLite's, before searches move to the
 * store. A fixed set, written after real task contexts (CI, Terraform, certificates, disks, alerts, releases, the
 * console) with no names of hosts, people or customers; the profile's own task titles, step names, work items and the
 * questions people asked in chat are added to it where it runs, and never leave the profile.
 */
export const SEARCH_EVAL_QUERIES: readonly string[] = [
  "CI is red on main: unit tests fail after a change",
  "find the failing unit test, report only, no pull request",
  "Terraform: grow the worker pool to 3 medium nodes",
  "Terraform plan shows a node pool change",
  "smoke check of the second worker pool, read-only",
  "renew the TLS certificates of the public sites",
  "certificate expires soon on the ingress",
  "rename the API group and kind of a CRD (v1alpha1)",
  "README: link the guides in the documentation list",
  "site page: name the code-change playbook",
  "DiskSpaceHigh: disk 91% full on a server",
  "find what takes the disk space and add a runbook_url to the alert",
  "mute a finding on a DaemonSet in the cluster",
  "navigation order of the Inbox and Sources",
  "change a decision's answer, reopen, undo",
  "profile self-approval fix",
  "A/B test of a tuning change with CI as the workload",
  "read-only bottleneck finder for a cluster",
  "security operator observe-only release",
  "cost operator first release",
  "upgrade test starts from the published version",
  "client portal roles, views, team, privacy",
  "work board phase 1 and the Gitea intake",
  "second Gitea runner with operator labels",
  "ssh_run resolves a server by host",
  "sandbox worker pool on a build server",
  "terminal UI and device login",
  "two-person rule for approvals",
  "move a CI job to the operator runner label",
  "knowledge graph and memory grow from finished work",
  "stop everything: kill switch",
  "rename the sandbox profile and the profile switcher",
  "knowledge review quick answers mode",
  "button in the Inbox does nothing",
  "nightly encrypted backup to the storage box",
  "preferences kept on the server, profile export encrypted",
  "read-only cluster agent",
  "accept all recommended facts, auto-apply policy, second opinion",
  "your own AI model, OpenAI-compatible, local only",
  "first trial of the operators on the cluster and the pool",
  "embedded agent memory for the operator",
  "harden the clusters after the security trial",
  "flip cards on the overview, one Fleet page",
  "items-read control panel on Sources",
  "pending proposal conflict, approve inline",
  "finding actions: mute, ticket, fix",
  "move the security controller into the namespace",
  "cloud identity federation, AWS and GCP read-only",
  "release workflow on the runner",
  "operators run without AI",
  "retake the screenshots of the site",
  "production bell: environment and health",
  "knowledge entity pages with all facts",
  "knowledge chat about a selected node",
  "full test suite green and stable",
  "patterns filters do nothing",
  "fix on an infra finding starts an ops task",
  "DOM morphing for live redraws",
  "approve where you are, permission rules",
  "deploy the image from main after the merge",
  "rollback a deployment to the previous image",
  "restart the runner after a deploy",
  "where are the logs of the pollers",
  "database backup and restore before a migration",
  "Prometheus alert rule for memory pressure",
  "kubectl rollout status of the core deployment",
];

/** The tokenizer of the FTS tables of state.db (`knowledge_facts_fts`): the store is given the very terms it makes. */
export const FTS_TOKENIZE = 'porter unicode61 remove_diacritics 2';

/** SQLite FTS5's own tokenizer on a text (an in-memory table of the same configuration). */
export class FtsTerms {
  private readonly db = openSqlite(':memory:');
  private readonly ins; private readonly sel; private readonly del;
  constructor() {
    this.db.exec(`CREATE VIRTUAL TABLE t USING fts5(x, tokenize = '${FTS_TOKENIZE}'); CREATE VIRTUAL TABLE v USING fts5vocab(t, 'instance')`);
    this.ins = this.db.prepare('INSERT INTO t (rowid, x) VALUES (1, ?)');
    this.sel = this.db.prepare('SELECT term FROM v ORDER BY offset');
    this.del = this.db.prepare('DELETE FROM t');
  }
  /** Every term of the text in order, repeats kept: what FTS5 indexes for it. */
  terms(text: string): string[] {
    this.ins.run(text);
    try { return this.sel.all().map((r) => String((r as Row).term)); } finally { this.del.run(); }
  }
  /** The terms of a search: those of each word SQLite is asked (a word of two terms gives both). */
  query(text: string): string[] { return searchWords(text).flatMap((w) => this.terms(w)); }
  close(): void { this.db.close(); }
}

export interface EvalQuery { q: string; from: 'fixed' | 'task' | 'step' | 'work' | 'chat'; cited: number[] }

/** The fixed set and the profile's own task contexts, each with the facts its result or answer named (F12). */
export function evalQueries(db: DatabaseSync, ws: string): EvalQuery[] {
  const all = (sql: string, ...a: (string | number)[]) => { try { return db.prepare(sql).all(...a) as Row[]; } catch { return []; } };
  const cites = (t: unknown) => [...new Set([...String(t ?? '').matchAll(/\bF(\d+)\b/g)].map((m) => Number(m[1])))];
  const out: EvalQuery[] = [];
  const add = (q: string, from: EvalQuery['from'], cited: number[] = []) => { if (searchWords(q).length) out.push({ q: q.slice(0, 400), from, cited }); };
  for (const q of SEARCH_EVAL_QUERIES) add(q, 'fixed');
  for (const t of all('SELECT key, title FROM tasks WHERE workspace = ?', ws)) {
    const steps = all('SELECT step, result FROM steps WHERE task = ?', String(t.key));
    add(String(t.title), 'task', steps.flatMap((s) => cites(s.result)));
    for (const s of steps) add(`${String(t.title)} ${String(s.step)}`, 'step', cites(s.result));
  }
  for (const w of all('SELECT title FROM work_items WHERE workspace = ?', ws)) add(String(w.title), 'work');
  const chat = all('SELECT chat, role, text FROM chat WHERE workspace = ? ORDER BY id', ws);
  chat.forEach((m, i) => {
    if (m.role !== 'person' && m.role !== 'user') return;
    const next = chat.slice(i + 1).find((x) => x.chat === m.chat && x.role !== 'user' && x.role !== 'person');
    add(String(m.text), 'chat', cites(next?.text));
  });
  return out;
}

export interface SearchEval {
  at: number;
  k: number;
  /** Queries asked, and those SQLite found anything for (recall is over these). */
  queries: number;
  scored: number;
  /** Mean over the scored queries of |store top k ∩ SQLite top k| / |SQLite top k|. */
  recall: number;
  /** Scored queries below 0.9, and the lowest. */
  below: number;
  worst: number;
  /** Facts named by a past task's result or a chat answer: in SQLite's top k for that query, and kept by the store's. */
  cited: { total: number; inSqlite: number; kept: number };
  /** Cited facts SQLite has in its top k and the store does not (ids only). */
  dropped: { query: number; fact: number }[];
  /** recall at least 0.9 and no cited fact dropped: searches may move to the store. */
  ok: boolean;
}

/** Compares two rankings of the confirmed facts of a workspace over the evaluation queries. */
export function searchEval(qs: EvalQuery[], sqlite: (q: string, k: number) => number[], store: (q: string, k: number) => number[], now: number, k = 10): SearchEval {
  let sum = 0, scored = 0, below = 0, worst = 1;
  const cited = { total: 0, inSqlite: 0, kept: 0 };
  const dropped: SearchEval['dropped'] = [];
  qs.forEach((x, i) => {
    const a = sqlite(x.q, k);
    const b = new Set(store(x.q, k));
    if (a.length) {
      const r = a.filter((id) => b.has(id)).length / a.length;
      sum += r; scored++; worst = Math.min(worst, r); if (r < 0.9) below++;
    }
    for (const f of x.cited) {
      cited.total++;
      if (!a.includes(f)) continue;
      cited.inSqlite++;
      if (b.has(f)) cited.kept++; else dropped.push({ query: i, fact: f });
    }
  });
  const recall = scored ? Math.round((sum / scored) * 1000) / 1000 : 1;
  return { at: now, k, queries: qs.length, scored, recall, below, worst: Math.round(worst * 1000) / 1000, cited, dropped: dropped.slice(0, 20), ok: recall >= 0.9 && dropped.length === 0 };
}
