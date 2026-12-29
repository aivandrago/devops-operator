/**
 * SQLite implementation of StateStore (SPEC §5.7.1), on node:sqlite (Node 22+): no native build, no server, no port.
 * One writer: core is the only process that opens the file. Every write goes through `synchronous=FULL`
 * (claims, approvals, deny and audit must survive a power cut; the measured 72 commits/s are far above the need).
 * Fail closed: an I/O error is thrown to the caller and never read as "not seen".
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { openSqlite } from './sqlite-load.js';
import { GENESIS_HASH, auditRowHash } from './record-util.js';
import { canonicalJson, sha256 } from './hash.js';
import { KnowledgeStore } from './knowledge.js';
import { KurwaKnowledgeStore, kurwaOn, openKurwaFor, type KurwaChainRow, type KurwaStore } from './kurwa.js';
import { DualKnowledgeStore } from './knowledge-dual.js';
import { StoreMirror, chainKeys, clusterChainKeys, dualParts, readParts, removeDual, type MigrationReport, type StorePart } from './store-mirror.js';
import { clusterDual, openClusterFor, type MirrorCluster } from './kurwa-cluster.js';
import { RowMirror, dirKey, registerRowsHost, removeRows, rowParts, unregisterRowsHost, type RowsReport } from './store-rows.js';
import {
  StateError, TTL,
  type Approval, type AuditInput, type AuditRow, type AuditVerify, type ClaimResult, type Plan, type PlanStep,
  type Ask, type AskDraft, type OutboxDraft, type OutboxInput, type OutboxStatus, type Finding, type FindingInput, type FindingMute, type FindingLink, type ChatMessage, type ChatSummary, type ChatTags, type FindingStatus, type AskReply, type AskStatus, type Lease, type LeaseStatus, type PollerBucket, type PollerRunInput, type PollerRunRow, type PollerStats, type SessionEvent, type SessionEventInput, type SessionSummary, type StateStore, type StepRecord, type Task, type TaskState, type TaskTimes, type TaskEstimateRecord, type Watch, type WatchStatus,
  type DecisionRecord, type DecisionEvent, type DecisionInput, type DecisionStatus, type StoreHealthView, type StoreMetricsView,
  type WorkItem, type WorkInput, type WorkChange, type WorkEvent, type WorkLink, type WorkStatus, type WorkLogInput, type WorkLogLine, type WorkLogStream, type WorkMessage, WORK_FINISHED, mergeLinks,
} from './store.js';

export const GENESIS = GENESIS_HASH;

/** The store module keeps bodies on disk (`coldBodies`, newer than step 0): the rows parts keep theirs there. */
function cold(kv: KurwaStore): boolean {
  const lean = (kv as { leanSessions?: unknown }).leanSessions;
  if (typeof lean === 'boolean') return lean;
  return typeof kv.chainCheckpoint === 'function';
}

/** A migration is SQL, or a function for a step that must look first (a column that may be there already). */
const MIGRATIONS: (string | ((db: DatabaseSync) => void))[] = [
  `
  CREATE TABLE seen (source TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (source, id)) WITHOUT ROWID;
  CREATE INDEX seen_expires ON seen (expires);
  CREATE TABLE once_post (key TEXT PRIMARY KEY, at INTEGER NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE once_step (
    key TEXT PRIMARY KEY, owner TEXT NOT NULL, fence INTEGER NOT NULL, lease_until INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('claimed','done','failed')), result TEXT, at INTEGER NOT NULL, expires INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE deny (key TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE tasks (
    key TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
    playbook TEXT, env TEXT, tier TEXT, epic TEXT, requester TEXT, pins TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL
  );
  CREATE INDEX tasks_ws_state ON tasks (workspace, state);
  CREATE TABLE plans (task TEXT NOT NULL REFERENCES tasks(key), version INTEGER NOT NULL, hash TEXT NOT NULL, steps TEXT NOT NULL,
    created INTEGER NOT NULL, PRIMARY KEY (task, version));
  CREATE TABLE steps (task TEXT NOT NULL, step TEXT NOT NULL, plan_version INTEGER NOT NULL, tier TEXT NOT NULL, state TEXT NOT NULL,
    result TEXT, updated INTEGER NOT NULL, PRIMARY KEY (task, step, plan_version), FOREIGN KEY (task, plan_version) REFERENCES plans(task, version));
  CREATE TABLE approvals (task TEXT NOT NULL, step TEXT NOT NULL, plan_version INTEGER NOT NULL, decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
    by_whom TEXT NOT NULL, at INTEGER NOT NULL, comment TEXT, PRIMARY KEY (task, step, plan_version));
  CREATE TABLE audit (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, task TEXT, actor TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL,
    prev TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE INDEX audit_task ON audit (task);
  CREATE TABLE quota (name TEXT PRIMARY KEY, tokens REAL NOT NULL, updated INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE task_tags (task TEXT NOT NULL, tag TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (task, tag)) WITHOUT ROWID;
  CREATE TABLE checkpoints (task TEXT PRIMARY KEY, path TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER) WITHOUT ROWID;
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  `,
  `
  CREATE TABLE spend (task TEXT NOT NULL, day TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (task, day)) WITHOUT ROWID;
  CREATE INDEX spend_day ON spend (day);
  `,
  `
  CREATE TABLE watches (
    id INTEGER PRIMARY KEY,
    task TEXT NOT NULL,
    step TEXT,
    kind TEXT NOT NULL,
    spec TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    next_at INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    created INTEGER NOT NULL,
    ended INTEGER
  );
  CREATE INDEX watches_due ON watches (status, next_at);
  CREATE INDEX watches_task ON watches (task);
  `,
  `
  CREATE TABLE leases (
    id INTEGER PRIMARY KEY,
    task TEXT NOT NULL,
    workspace TEXT NOT NULL,
    credential TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    expires INTEGER NOT NULL,
    revoke TEXT,
    created INTEGER NOT NULL,
    ended INTEGER,
    note TEXT
  );
  CREATE INDEX leases_task ON leases (task, status);
  `,
  `
  CREATE TABLE asks (
    id INTEGER PRIMARY KEY,
    workspace TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread TEXT NOT NULL,
    ts TEXT NOT NULL,
    user TEXT NOT NULL,
    groups TEXT NOT NULL,
    text TEXT NOT NULL,
    link TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    messages INTEGER NOT NULL DEFAULT 1,
    ticket TEXT,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    UNIQUE (workspace, channel, thread)
  );
  CREATE INDEX asks_status ON asks (workspace, status);
  `,
  // 4: reply drafts and replies for Slack asks (suggest / auto, SPEC §7.1)
  `
  ALTER TABLE asks ADD COLUMN draft TEXT;
  ALTER TABLE asks ADD COLUMN reply TEXT;
  `,
  // 5: flow-scan findings and their proposals (SPEC §5.11.1)
  `
  CREATE TABLE findings (
    id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    figure REAL NOT NULL, data TEXT NOT NULL, proposal TEXT NOT NULL, hours REAL,
    first INTEGER NOT NULL, last INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('open','dismissed','ticketed')),
    dismissed_at INTEGER, dismissed_by TEXT, dismissed_figure REAL, ticket TEXT,
    UNIQUE (workspace, key)
  );
  `,
  // 6: the chat (SPEC §5.10.8)
  `
  CREATE TABLE chat (
    id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, chat TEXT NOT NULL, by TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('person','agent')),
    at INTEGER NOT NULL, text TEXT NOT NULL, data TEXT
  );
  CREATE INDEX chat_by ON chat (workspace, by, chat);
  `,
  // 7: reports of skt-agent on plain machines: the last one, the history of its changes, its gauge per quarter hour
  `
  CREATE TABLE machines (workspace TEXT NOT NULL, source TEXT NOT NULL, node TEXT NOT NULL, at INTEGER NOT NULL, report TEXT NOT NULL,
    PRIMARY KEY (workspace, source, node)) WITHOUT ROWID;
  CREATE TABLE machine_events (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, source TEXT NOT NULL, node TEXT NOT NULL, at INTEGER NOT NULL,
    reason TEXT NOT NULL, message TEXT NOT NULL, UNIQUE (workspace, source, node, at, reason, message));
  CREATE TABLE machine_gauge (workspace TEXT NOT NULL, source TEXT NOT NULL, node TEXT NOT NULL, slot INTEGER NOT NULL, improvement REAL NOT NULL,
    PRIMARY KEY (workspace, source, node, slot)) WITHOUT ROWID;
  `,
  // 8: the link of a finding's ticket (SPEC §5.11), so Improve shows "Ticket KEY-12" as a link
  `
  ALTER TABLE findings ADD COLUMN ticket_url TEXT;
  `,
  // 9: a finding's ticket being filed (SPEC §5.11.3): taken before the tracker is asked, so a crash in between never
  // files a second ticket for it, by hand or by the auto-filing rule
  `
  ALTER TABLE findings ADD COLUMN filing TEXT;
  ALTER TABLE findings ADD COLUMN filing_at INTEGER;
  ALTER TABLE findings ADD COLUMN ticket_by TEXT;
  `,
  // 10: what the code-only components (pollers: intakes, Slack sorting, watches, operator reads, scans) did, per UTC day.
  // Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge without harm.
  `
  CREATE TABLE IF NOT EXISTS poller_day (component TEXT NOT NULL, day TEXT NOT NULL, runs INTEGER NOT NULL, errors INTEGER NOT NULL,
    read INTEGER NOT NULL, by_code INTEGER NOT NULL, by_model INTEGER NOT NULL,
    last_at INTEGER NOT NULL, last_ok INTEGER NOT NULL, last_error TEXT, last_read INTEGER NOT NULL,
    PRIMARY KEY (component, day)) WITHOUT ROWID;
  `,
  // 11: resolved findings (an Alertmanager alert that stopped firing is kept, and reopens when it fires again).
  // The rebuild keeps every column added since 5: ticket_url (8), filing, filing_at, ticket_by (9).
  `
  CREATE TABLE findings_new (
    id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    figure REAL NOT NULL, data TEXT NOT NULL, proposal TEXT NOT NULL, hours REAL,
    first INTEGER NOT NULL, last INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('open','dismissed','ticketed','resolved')),
    dismissed_at INTEGER, dismissed_by TEXT, dismissed_figure REAL, ticket TEXT, ticket_url TEXT,
    filing TEXT, filing_at INTEGER, ticket_by TEXT,
    UNIQUE (workspace, key)
  );
  INSERT INTO findings_new (id, workspace, key, kind, title, figure, data, proposal, hours, first, last, seen, status, dismissed_at, dismissed_by, dismissed_figure, ticket, ticket_url, filing, filing_at, ticket_by)
    SELECT id, workspace, key, kind, title, figure, data, proposal, hours, first, last, seen, status, dismissed_at, dismissed_by, dismissed_figure, ticket, ticket_url, filing, filing_at, ticket_by FROM findings;
  DROP TABLE findings;
  ALTER TABLE findings_new RENAME TO findings;
  `,
  // 12: the pollers per hour (the 24 h chart, kept 7 days) and the last runs of each component (its detail page, 50 each).
  // Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge without harm.
  `
  CREATE TABLE IF NOT EXISTS poller_hour (component TEXT NOT NULL, hour INTEGER NOT NULL, runs INTEGER NOT NULL, errors INTEGER NOT NULL,
    read INTEGER NOT NULL, by_code INTEGER NOT NULL, by_model INTEGER NOT NULL, PRIMARY KEY (component, hour)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS poller_run (id INTEGER PRIMARY KEY, component TEXT NOT NULL, at INTEGER NOT NULL, ms INTEGER, ok INTEGER NOT NULL,
    error TEXT, read INTEGER NOT NULL, by_code INTEGER NOT NULL, by_model INTEGER NOT NULL, run INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS poller_run_component ON poller_run (component, id);
  `,
  // 13: what a conversation of the chat is about (a task, a finding, a Slack ask, or a free question) and how far its
  // person has read it (SPEC §5.10.8). One conversation per person and context, any number of questions. A chat made
  // before has no row: a question, read. Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS chat_about (workspace TEXT NOT NULL, chat TEXT NOT NULL, by TEXT NOT NULL, context TEXT NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace, chat)) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS chat_about_context ON chat_about (workspace, by, context) WHERE context <> 'question';
  `,
  // 14 (the 16th, user_version 16): topic tags of a conversation (SPEC §5.10.8): the ones found in what the person wrote, the ones the model named
  // when nothing else did, and a person's own added and removed ones (they win). JSON arrays of topic slugs. A chat
  // without a row has only the tags of its context. Self-contained (IF NOT EXISTS, no other table): it can be
  // renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS chat_tags (workspace TEXT NOT NULL, chat TEXT NOT NULL, text TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '[]',
    added TEXT NOT NULL DEFAULT '[]', removed TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, PRIMARY KEY (workspace, chat)) WITHOUT ROWID;
  `,
  // 15 (the 17th, user_version 17): the outbox (SPEC §7.2): every message core writes outside is a draft first, sent
  // once by a person (or alone, for the kinds a workspace allows). Self-contained (IF NOT EXISTS, no other table): it
  // can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, once TEXT NOT NULL UNIQUE, target TEXT NOT NULL,
    place TEXT NOT NULL, kind TEXT NOT NULL, task TEXT, finding INTEGER, facts TEXT NOT NULL, text TEXT NOT NULL, lang TEXT NOT NULL,
    versions TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('draft','sending','sent','discarded')),
    author TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, sent_at INTEGER, sent_by TEXT, sent_text TEXT, discarded_by TEXT, error TEXT);
  CREATE INDEX IF NOT EXISTS outbox_status ON outbox (workspace, status, id);
  CREATE INDEX IF NOT EXISTS outbox_task ON outbox (task, id);
  `,
  // 16 (the 18th, user_version 18): the knowledge tree's facts and document chunks (SPEC §5.6), with their FTS5 indexes.
  // Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS knowledge_facts (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, node TEXT NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('proposed','confirmed','retired')), always INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL, expires INTEGER,
    reads INTEGER NOT NULL DEFAULT 0, last_read INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL, by TEXT NOT NULL, decided_by TEXT, replaces INTEGER);
  CREATE INDEX IF NOT EXISTS knowledge_facts_node ON knowledge_facts (workspace, node, status);
  CREATE INDEX IF NOT EXISTS knowledge_facts_hash ON knowledge_facts (workspace, hash);
  CREATE TABLE IF NOT EXISTS knowledge_facts_hist (id INTEGER PRIMARY KEY, fact INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, action TEXT NOT NULL,
    text TEXT NOT NULL, node TEXT NOT NULL, status TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS knowledge_facts_hist_fact ON knowledge_facts_hist (fact, id);
  CREATE TABLE IF NOT EXISTS knowledge_chunks (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, node TEXT NOT NULL, service TEXT NOT NULL, repo TEXT NOT NULL,
    path TEXT NOT NULL, commit_sha TEXT NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL, tokens INTEGER NOT NULL, ord INTEGER NOT NULL,
    reads INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS knowledge_chunks_file ON knowledge_chunks (workspace, service, repo, path, ord);
  CREATE INDEX IF NOT EXISTS knowledge_chunks_node ON knowledge_chunks (workspace, node);
  CREATE TABLE IF NOT EXISTS knowledge_files (workspace TEXT NOT NULL, service TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL,
    commit_sha TEXT NOT NULL, bytes INTEGER NOT NULL, chunks INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (workspace, service, repo, path)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS knowledge_repos (workspace TEXT NOT NULL, service TEXT NOT NULL, repo TEXT NOT NULL, commit_sha TEXT, at INTEGER NOT NULL,
    ok INTEGER NOT NULL, files INTEGER NOT NULL, chunks INTEGER NOT NULL, skipped TEXT NOT NULL, errors TEXT NOT NULL, PRIMARY KEY (workspace, service, repo)) WITHOUT ROWID;
  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_facts_fts USING fts5(text, tokenize = 'porter unicode61 remove_diacritics 2');
  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(heading, text, tokenize = 'porter unicode61 remove_diacritics 2');
  `,
  // 17 (the 19th, user_version 19): worker sessions (SPEC §5.13): what a task's worker and its agent did, in order, for
  // the screen in the dashboard; redacted by core before it is written. Self-contained (IF NOT EXISTS, no other table):
  // it can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS sessions (task TEXT PRIMARY KEY, workspace TEXT NOT NULL, started INTEGER NOT NULL, updated INTEGER NOT NULL,
    ended INTEGER, outcome TEXT, worker TEXT, steps TEXT NOT NULL DEFAULT '[]', step TEXT, agent TEXT, model TEXT,
    events INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, trimmed INTEGER NOT NULL DEFAULT 0,
    commands INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS sessions_ws ON sessions (workspace, updated);
  CREATE TABLE IF NOT EXISTS session_events (seq INTEGER PRIMARY KEY, task TEXT NOT NULL, at INTEGER NOT NULL, step TEXT, kind TEXT NOT NULL,
    stream TEXT, ref INTEGER, text TEXT NOT NULL, data TEXT, bytes INTEGER NOT NULL, trimmed INTEGER);
  CREATE INDEX IF NOT EXISTS session_events_task ON session_events (task, seq);
  `,
  // 18 (the 20th, user_version 20): decisions (SPEC §5.15): questions for the profile's people, asked through MCP and
  // answered in the dashboard. Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, once TEXT UNIQUE, title TEXT NOT NULL, question TEXT NOT NULL,
    context TEXT, options TEXT NOT NULL, allow_text INTEGER NOT NULL, urgency TEXT NOT NULL, answerers TEXT NOT NULL, created_by TEXT NOT NULL,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, due INTEGER, tags TEXT NOT NULL, product TEXT,
    status TEXT NOT NULL CHECK (status IN ('open','answered','cancelled')), answer TEXT, answered_by TEXT, answered_at INTEGER,
    cancelled_by TEXT, cancelled_at INTEGER, cancel_reason TEXT);
  CREATE INDEX IF NOT EXISTS decisions_ws ON decisions (workspace, status, updated);
  `,
  // 19 (the 21st, user_version 21): a decision's answer can be changed or reopened (SPEC §5.15): its revision, when it
  // changed, and every outcome; the outcomes made before are written into the history. Safe to run again (a file whose
  // version was set back already has the columns).
  (db) => {
    const has = new Set((db.prepare('PRAGMA table_info(decisions)').all() as { name: string }[]).map((c) => c.name));
    if (!has.has('revision')) db.exec('ALTER TABLE decisions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    if (!has.has('changed_at')) db.exec('ALTER TABLE decisions ADD COLUMN changed_at INTEGER');
    if (!has.has('history')) db.exec("ALTER TABLE decisions ADD COLUMN history TEXT NOT NULL DEFAULT '[]'");
    db.exec(`
  UPDATE decisions SET revision = 1, history = json_array(json_object('revision', 1, 'action', 'answered', 'by', answered_by, 'at', answered_at,
    'option', json_extract(answer, '$.option'), 'text', json_extract(answer, '$.text'))) WHERE status = 'answered' AND revision = 0;
  UPDATE decisions SET revision = 1, history = json_array(json_object('revision', 1, 'action', 'cancelled', 'by', cancelled_by, 'at', cancelled_at,
    'reason', cancel_reason)) WHERE status = 'cancelled' AND revision = 0;
  `);
  },
  // 20 (the 22nd, user_version 22): the work board (SPEC §5.16): what the team's own helpers are working on, reported through MCP
  // (`work:report`), with every change kept. Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS work_items (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, once TEXT UNIQUE, title TEXT NOT NULL, kind TEXT,
    repo TEXT, product TEXT, parent INTEGER, links TEXT NOT NULL, status TEXT NOT NULL, progress TEXT, decision INTEGER,
    created_by TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, finished INTEGER);
  CREATE INDEX IF NOT EXISTS work_items_ws ON work_items (workspace, updated);
  CREATE TABLE IF NOT EXISTS work_events (id INTEGER PRIMARY KEY, item INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL,
    status TEXT, progress TEXT, links TEXT);
  CREATE INDEX IF NOT EXISTS work_events_item ON work_events (item, id);
  `,
  // 21 (the 23rd, user_version 23): the learned graph (SPEC §5.6.5): nodes and edges the learn step found in finished work,
  // each with its sources, confidence and versions. Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS knowledge_learned (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('node','edge')), key TEXT NOT NULL,
    type TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL, node TEXT NOT NULL, target TEXT, rel TEXT, parent TEXT, attrs TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('accepted','review','rejected')), confidence REAL NOT NULL, why TEXT, sources TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER NOT NULL, by TEXT NOT NULL, decided_by TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_learned_key ON knowledge_learned (workspace, key);
  CREATE INDEX IF NOT EXISTS knowledge_learned_status ON knowledge_learned (workspace, status, updated);
  CREATE TABLE IF NOT EXISTS knowledge_learned_hist (id INTEGER PRIMARY KEY, item INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, action TEXT NOT NULL,
    version INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS knowledge_learned_hist_item ON knowledge_learned_hist (item, id);
  `,
  // 22 (the 24th, user_version 24): review help (SPEC §5.6.6): drafts dop made for review items, pairs a person said are
  // distinct, and combines (merge, keep one, archive) with the state before and after, so each can be undone; a vacuum run
  // groups its combines. Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge.
  `
  CREATE TABLE IF NOT EXISTS knowledge_drafts (workspace TEXT NOT NULL, item TEXT NOT NULL, draft TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (workspace, item));
  CREATE TABLE IF NOT EXISTS knowledge_distinct (workspace TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, PRIMARY KEY (workspace, a, b));
  CREATE TABLE IF NOT EXISTS knowledge_combines (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, run TEXT, action TEXT NOT NULL, keep TEXT, items TEXT NOT NULL,
    note TEXT, before TEXT NOT NULL, after TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, undone INTEGER, undone_by TEXT);
  CREATE INDEX IF NOT EXISTS knowledge_combines_run ON knowledge_combines (workspace, run, id);
  `,
  // 23 (the 25th, user_version 25): finding actions (SPEC §5.11.5): a person's mute of a finding (why, by whom, until when,
  // or until it changes) and the ticket and task a finding got, both by the finding's key, so they outlive a finding that
  // closes and comes back. Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge. Rollback: an
  // older image ignores both tables; drop them by hand only if wanted.
  `
  CREATE TABLE IF NOT EXISTS finding_mutes (workspace TEXT NOT NULL, key TEXT NOT NULL, reason TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL,
    until INTEGER, mode TEXT NOT NULL, fp TEXT, PRIMARY KEY (workspace, key));
  CREATE TABLE IF NOT EXISTS finding_links (workspace TEXT NOT NULL, key TEXT NOT NULL, ticket TEXT, ticket_url TEXT, repo TEXT, task TEXT,
    by TEXT NOT NULL, at INTEGER NOT NULL, state TEXT, state_at INTEGER, cluster_task TEXT, PRIMARY KEY (workspace, key));
  `,
  // 24 (the 26th, user_version 26): time per state of each task, for the estimates (SPEC §5.10.18): kept as the task
  // moves, filled once from the audit's task.state rows for the tasks there are. Self-contained (IF NOT EXISTS, no other
  // table changes): it can be renumbered on a merge. Rollback: an older image refuses the newer schema; restore the state
  // backup, or set user_version back by one (the table is then ignored).
  addTaskTimes,
  // 25 (the 27th, user_version 27): the log of a work item (SPEC §5.16.1): append-only lines its reporter ships (a command,
  // its exit, a note, a step), redacted before they are stored, capped per item, swept 30 days after the item ended.
  // Self-contained (IF NOT EXISTS, no other table): it can be renumbered on a merge. Rollback: an older image ignores it.
  `
  CREATE TABLE IF NOT EXISTS work_log (id INTEGER PRIMARY KEY, item INTEGER NOT NULL, at INTEGER NOT NULL, stream TEXT NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS work_log_item ON work_log (item, id);
  `,
  // 26 (the 28th, user_version 28): messages of people to the reporter of a work item (SPEC §5.16.2), written in the
  // item's chat; the reporter reads them through MCP. A note, never an approval. Self-contained (IF NOT EXISTS, no other
  // table): it can be renumbered on a merge. Rollback: an older image ignores it.
  `
  CREATE TABLE IF NOT EXISTS work_messages (id INTEGER PRIMARY KEY, item INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, text TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS work_messages_item ON work_messages (item, id);
  `,
];
/** task_times, and the times of the tasks there are from their task.state audit rows (migration 24). */
function addTaskTimes(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS task_times (task TEXT PRIMARY KEY, workspace TEXT NOT NULL, service TEXT, started INTEGER NOT NULL,
    state TEXT NOT NULL, state_at INTEGER NOT NULL, ms TEXT NOT NULL DEFAULT '{}', ended INTEGER, outcome TEXT, stopped INTEGER, estimate TEXT);
  CREATE INDEX IF NOT EXISTS task_times_ended ON task_times (workspace, ended);`);
  if (db.prepare('SELECT 1 FROM task_times LIMIT 1').get()) return;
  const tasks = new Map((db.prepare('SELECT key, workspace, created FROM tasks').all() as Row[]).map((r) => [String(r.key), r]));
  const stopped = new Set((db.prepare("SELECT DISTINCT task FROM audit WHERE kind = 'task.stopped'").all() as Row[]).map((r) => String(r.task)));
  const cur = new Map<string, { state: string; at: number; ms: Record<string, number> }>();
  for (const r of db.prepare("SELECT task, at, data FROM audit WHERE kind = 'task.state' AND task IS NOT NULL ORDER BY seq").all() as Row[]) {
    const key = String(r.task);
    const t = tasks.get(key);
    if (!t) continue;
    let d: { from?: string; to?: string };
    try { d = JSON.parse(String(r.data)) as { from?: string; to?: string }; } catch { continue; }
    if (!d.from || !d.to) continue;
    const c = cur.get(key) ?? { state: d.from, at: Number(t.created), ms: {} };
    const at = Number(r.at);
    c.ms[c.state] = (c.ms[c.state] ?? 0) + Math.max(0, at - c.at);
    c.state = d.to; c.at = at;
    cur.set(key, c);
  }
  const ins = db.prepare('INSERT OR IGNORE INTO task_times (task, workspace, started, state, state_at, ms, ended, outcome, stopped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const [key, c] of cur) {
    const t = tasks.get(key)!;
    const end = c.state === 'Done' || c.state === 'Failed';
    ins.run(key, String(t.workspace), Number(t.created), c.state, c.at, canonicalJson(c.ms), end ? c.at : null, end ? c.state : null, stopped.has(key) ? 1 : null);
  }
}

const QUARTER = 15 * 60_000;
const HOUR = 3_600_000;
/** Runs kept per poller for its detail page. */
const POLLER_RUNS = 50;
const YEAR = 365 * 86_400_000;

export interface SqliteOptions {
  /** Clock in ms; tests inject a fake one. */
  now?: () => number;
  /** Environment for the store switches (DOP_STORE, DOP_STORE_DUAL, DOP_KURWA_ADDON, DOP_EMBED_MODEL); process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** Double write: how often a kind of read is compared at most (ms; 0: every read). Default 2000. */
  shadowMs?: number;
  /** Where the double write reports (a failure of the store, a difference); stderr by default. */
  log?: (s: string) => void;
  /** false: open the embedded store but do not copy or follow (`migrate-store` decides, a dry run writes nothing). */
  dualStart?: boolean;
  /** Cluster mode: how long a pause of the mirror lasts before the next try (ms; default 30 000). */
  resumeMs?: number;
  /** Cluster mode: opens the cluster for this file (tests: an in-process stand-in); default the cluster client. */
  clusterOpen?: (statePath: string) => { kv: MirrorCluster; vectors: boolean };
}

type Row = Record<string, SQLInputValue>;
const v = (x: unknown): SQLInputValue => (x === undefined ? null : (x as SQLInputValue));
const json = (x: unknown): string | null => (x === undefined ? null : canonicalJson(x));
const parse = (s: unknown): unknown => (typeof s === 'string' ? JSON.parse(s) : undefined);
// work_items.once is `<workspace>\0<asker>\0<key>`: read as bytes too, since some Node versions (22) stop a text value at the NUL
const WORK_COLS = '*, CAST(once AS BLOB) AS once_bytes';
const onceText = (r: Row): string => (r.once_bytes instanceof Uint8Array ? Buffer.from(r.once_bytes).toString('utf8') : String(r.once));

export class SqliteStateStore implements StateStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;

  private readonly env: NodeJS.ProcessEnv;

  constructor(readonly path: string, opts: SqliteOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.env = opts.env ?? process.env;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = openSqlite(path);
    this.db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.refuseNewer(); // before anything that writes, the journal mode included
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.migrate();
    this.indexes();
    this.openDual(opts);
  }

  /**
   * Indexes that change no row and no schema version, made at every open (IF NOT EXISTS): an older build opens the file
   * as before and simply does not use them. audit_kind: every auditOf(kinds) without a task scanned the audit table.
   */
  private indexes(): void {
    this.db.exec('CREATE INDEX IF NOT EXISTS audit_kind ON audit (kind, seq)');
  }

  /** The embedded store beside SQLite (DOP_STORE=kurwa-dual); undefined: off, or not available in this process. */
  private mirror?: StoreMirror;
  private dual?: { parts: Set<StorePart>; error?: string };
  /** What copying each part reported when this process opened the file. */
  migrations: MigrationReport[] = [];
  /** The same for the parts rows and config. */
  rowMigrations: RowsReport[] = [];

  private openDual(opts: SqliteOptions): void {
    if (this.path === ':memory:') return;
    const parts = dualParts(this.env);
    const log = opts.log ?? ((x: string) => { process.stderr.write(`${x}\n`); });
    if (!parts) {
      // the switch is off: no trigger may keep filling the outbox, and the next switch-on copies again
      if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'store_sync'")) removeDual(this.db);
      return;
    }
    this.dual = { parts };
    removeDual(this.db, parts);
    const rows = rowParts(this.env);
    if (!rows.has('rows') && this.get("SELECT 1 FROM sqlite_master WHERE name = 'rec_outbox'")) removeRows(this.db, 'rows');
    const cluster = clusterDual(this.env);
    try {
      const rss = process.memoryUsage().rss;
      // the cluster (DOP_STORE=kurwa-cluster-dual): the same mirror over the network, written under its lease
      const kv: { kv: KurwaStore; vectors: boolean } | undefined = cluster ? (opts.clusterOpen ?? ((p: string) => openClusterFor(p, this.env)))(this.path) : openKurwaFor(join(dirname(this.path), 'kurwa'), this.env);
      if (!kv) { this.dual.error = 'the embedded store is held by another dop process: this one reads and writes SQLite only (its changes reach the store through the outbox)'; return; }
      this.mirror = new StoreMirror(this.db, kv.kv, parts, { dir: cluster ? '' : join(dirname(this.path), 'kurwa'), vectors: kv.vectors, now: this.now, log, read: readParts(this.env, parts), statePath: this.path, env: this.env, ...(cluster ? { cluster: kv.kv as MirrorCluster, ...(opts.resumeMs !== undefined ? { resumeMs: opts.resumeMs } : {}) } : {}), ...(parts.has('sessions') ? { chainKeys: cluster ? clusterChainKeys(kv.kv as MirrorCluster) : chainKeys(this.env), ...(Number(this.env.DOP_STORE_CHAIN_KEEP) > 0 ? { chainKeep: Number(this.env.DOP_STORE_CHAIN_KEEP) } : {}) } : {}), ...(opts.shadowMs !== undefined ? { shadowMs: opts.shadowMs } : {}) });
      if (rows.size) {
        // parts rows and config: every table of this file and of config.db as rows (store-rows.ts), over the same store
        const ro = { now: this.now, log, cluster: cluster, cold: !!kv.kv.schemaSet && cold(kv.kv), ...(opts.resumeMs !== undefined ? { resumeMs: opts.resumeMs } : {}) };
        if (rows.has('rows')) this.mirror.attachRows(new RowMirror(this.db, this.mirror.kv, 'rows', ro));
        registerRowsHost(dirKey(this.path), this.mirror, rows, ro);
      }
      if (opts.dualStart === false) return;
      this.migrations = this.mirror.start();
      this.rowMigrations = this.mirror.rowReports;
      // a copy pages in much of the model and leaves free heap behind: give both back before measuring
      kv.kv.trim?.();
      this.mirror.setAddedAtOpen(Math.round(((process.memoryUsage().rss - rss) / 1048576) * 10) / 10);
      for (const m of [...this.migrations, ...this.rowMigrations]) {
        if (m.result === 'already') continue;
        this.audit({ actor: 'core', kind: 'store.migrate', data: { part: m.part, result: m.result, ok: m.ok, counts: m.counts, ms: m.ms, ...('searches' in m && m.searches ? { searches: { compared: m.searches.compared, same: m.searches.same } } : {}), ...(m.problems.length ? { problems: m.problems } : {}) } });
      }
    } catch (e) {
      this.dual.error = `the ${cluster ? 'store cluster' : 'embedded store'} cannot be opened: ${String((e as Error).message).split('\n')[0]}; dop runs on SQLite alone`;
      log(`dop: ${this.dual.error}`);
    }
  }

  /** The mirror of the double write (the seed check and core's placement look use it); undefined when off. */
  storeMirror(): StoreMirror | undefined { return this.mirror; }

  setStorePlacement(p: { pods: number; ready: number; nodes: number; error?: string }): void { if (this.mirror) this.mirror.placement = p; }

  /** The double write in Health: undefined when the switch is off. */
  storeHealth(): StoreHealthView | undefined {
    if (!this.dual) return undefined;
    if (this.mirror) return this.mirror.health();
    return { mode: 'dual', parts: [...this.dual.parts], open: false, error: this.dual.error ?? 'not open' };
  }

  /** The KurwaDB page (GET /api/store/metrics): undefined when the double write is off. */
  storeMetrics(range: '24h' | '7d' = '24h', o: { series?: boolean } = {}): StoreMetricsView | undefined {
    if (!this.dual) return undefined;
    if (this.mirror) return this.mirror.metrics(range, o);
    return { mode: 'dual', parts: [...this.dual.parts], open: false, status: 'off', error: this.dual.error ?? 'not open', why: this.dual.error ?? 'not open' };
  }

  /** `dop admin migrate-store`: copy (or with dryRun only look at) the parts again, verify, record in audit. */
  migrateStore(o: { dryRun?: boolean; parts?: StorePart[]; force?: boolean } = {}): MigrationReport[] {
    if (!this.mirror) throw new StateError(this.dual ? this.dual.error ?? 'the embedded store is not open' : 'the double write is off: set DOP_STORE=kurwa-dual or kurwa-cluster-dual (and DOP_STORE_DUAL)', 'invalid');
    const out: MigrationReport[] = [];
    for (const p of o.parts ?? [...this.mirror.parts]) {
      const m = this.mirror.migrate(p, { ...(o.dryRun ? { dryRun: true } : {}), ...(o.force ? { force: true } : {}) });
      out.push(m);
      if (!m.dryRun) this.audit({ actor: 'core', kind: 'store.migrate', data: { part: m.part, result: m.result, ok: m.ok, counts: m.counts, ms: m.ms, ...(m.problems.length ? { problems: m.problems } : {}) } });
    }
    return out;
  }

  private know?: KnowledgeStore;
  /** The embedded index and answer cache next to this file (DOP_STORE=kurwa); null: not available in this process. */
  private kurwa?: { kv: KurwaStore; vectors: boolean } | null;
  /**
   * The knowledge of this profile (SPEC §5.6): facts and document chunks in this file, never in another profile's.
   * With DOP_STORE=kurwa its search and drafts go through the embedded store in `<dir>/kurwa` (see kurwa.ts).
   */
  knowledge(workspace: string): KnowledgeStore {
    if (this.know && this.know.workspace === workspace) return this.know;
    if (this.mirror) return (this.know = new DualKnowledgeStore(this.db, workspace, this.mirror, { now: this.now }));
    if (kurwaOn(this.env) && this.path !== ':memory:') {
      if (this.kurwa === undefined) this.kurwa = openKurwaFor(join(dirname(this.path), 'kurwa'), this.env) ?? null;
      if (this.kurwa) return (this.know = new KurwaKnowledgeStore(this.db, workspace, this.kurwa.kv, { now: this.now, vectors: this.kurwa.vectors }));
    }
    return (this.know = new KnowledgeStore(this.db, workspace, { now: this.now }));
  }

  /** An older build on a newer file: its migrations are unknown here, so nothing may be read or written with it. */
  private refuseNewer(): void {
    const cur = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
    if (cur > MIGRATIONS.length) {
      this.db.close();
      throw new StateError(newerSchema(this.path, 'state', cur, MIGRATIONS.length), 'invalid');
    }
  }

  private migrate(): void {
    const cur = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
    for (let i = cur; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        const m = MIGRATIONS[i]!;
        if (typeof m === 'string') this.db.exec(m); else m(this.db);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  /** BEGIN IMMEDIATE: takes the write lock first, so read-then-write decisions are made by exactly one writer. */
  private tx<T>(fn: () => T): T {
    const t0 = this.mirror ? process.hrtime.bigint() : 0n;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      // SQLite's write against the store's (the KurwaDB page): the whole transaction, its outbox rows included
      if (this.mirror) { this.mirror.sqliteWrite(Number(process.hrtime.bigint() - t0) / 1000); this.mirror.afterWrite(); }
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
      throw e;
    }
  }

  private run(sql: string, ...p: unknown[]) {
    return this.db.prepare(sql).run(...p.map(v));
  }
  private get(sql: string, ...p: unknown[]): Row | undefined {
    return this.db.prepare(sql).get(...p.map(v)) as Row | undefined;
  }
  private all(sql: string, ...p: unknown[]): Row[] {
    return this.db.prepare(sql).all(...p.map(v)) as Row[];
  }

  // ------------------------------------------------------------------ dedup
  markSeen(source: string, id: string, ttlMs: number = TTL.seen): boolean {
    const now = this.now();
    // a row whose TTL has passed counts as never seen: the upsert revives it and reports a change
    const r = this.run(
      `INSERT INTO seen (source, id, at, expires) VALUES (?, ?, ?, ?)
       ON CONFLICT (source, id) DO UPDATE SET at = excluded.at, expires = excluded.expires WHERE seen.expires <= excluded.at`,
      source, id, now, now + ttlMs,
    );
    return Number(r.changes) === 1;
  }

  hasSeen(source: string, id: string): boolean {
    const now = this.now();
    const sqlite = () => !!this.get('SELECT 1 AS x FROM seen WHERE source = ? AND id = ? AND expires > ?', source, id, now);
    const m = this.mirror;
    if (!m?.liveRead('dedup')) return sqlite();
    return m.serve('dedup', 'seen', `${source}/${id}`, sqlite, () => m.seenAt(source, id, now));
  }

  markPosted(key: string, ttlMs: number = TTL.oncePost): boolean {
    const now = this.now();
    const r = this.run(
      `INSERT INTO once_post (key, at, expires) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET at = excluded.at, expires = excluded.expires WHERE once_post.expires <= excluded.at`,
      key, now, now + ttlMs,
    );
    return Number(r.changes) === 1;
  }

  // ------------------------------------------------------------------ exactly-once steps
  claimStep(key: string, owner: string, leaseMs: number): ClaimResult {
    return this.tx(() => {
      const now = this.now();
      const row = this.get('SELECT owner, fence, lease_until, state FROM once_step WHERE key = ?', key);
      if (!row) {
        this.run('INSERT INTO once_step (key, owner, fence, lease_until, state, at, expires) VALUES (?, ?, 1, ?, ?, ?, ?)',
          key, owner, now + leaseMs, 'claimed', now, now + TTL.onceStep);
        return { won: true, fence: 1, owner, state: 'claimed' };
      }
      const cur = { owner: String(row.owner), fence: Number(row.fence), state: String(row.state) as ClaimResult['state'] };
      if (cur.state !== 'claimed') return { won: false, ...cur };
      if (Number(row.lease_until) > now) {
        // re-entrant for the same owner (a retry inside one worker), refused for anyone else
        if (cur.owner === owner) {
          this.run('UPDATE once_step SET lease_until = ? WHERE key = ?', now + leaseMs, key);
          return { won: true, ...cur };
        }
        return { won: false, ...cur };
      }
      // the lease expired: the previous owner is presumed dead; take over with a new fence
      const fence = cur.fence + 1;
      this.run('UPDATE once_step SET owner = ?, fence = ?, lease_until = ? WHERE key = ?', owner, fence, now + leaseMs, key);
      return { won: true, fence, owner, state: 'claimed' };
    });
  }

  renewStep(key: string, owner: string, fence: number, leaseMs: number): boolean {
    const r = this.run(`UPDATE once_step SET lease_until = ? WHERE key = ? AND owner = ? AND fence = ? AND state = 'claimed'`,
      this.now() + leaseMs, key, owner, fence);
    return Number(r.changes) === 1;
  }

  completeStep(key: string, owner: string, fence: number, ok: boolean, result?: unknown): boolean {
    const r = this.run(`UPDATE once_step SET state = ?, result = ?, lease_until = 0 WHERE key = ? AND owner = ? AND fence = ? AND state = 'claimed'`,
      ok ? 'done' : 'failed', json(result), key, owner, fence);
    return Number(r.changes) === 1;
  }

  reopenStep(key: string): boolean {
    const r = this.run(`UPDATE once_step SET state = 'claimed', lease_until = 0, fence = fence + 1, result = NULL WHERE key = ? AND state = 'failed'`, key);
    return Number(r.changes) === 1;
  }

  reopenPlanStep(key: string): boolean {
    const r = this.run(`UPDATE once_step SET state = 'claimed', lease_until = 0, fence = fence + 1, result = NULL WHERE key = ? AND state IN ('done','failed')`, key);
    return Number(r.changes) === 1;
  }

  getClaim(key: string) {
    const r = this.get('SELECT owner, fence, lease_until, state, result FROM once_step WHERE key = ?', key);
    if (!r) return undefined;
    return {
      won: false, owner: String(r.owner), fence: Number(r.fence), state: String(r.state) as ClaimResult['state'],
      leaseUntil: Number(r.lease_until), result: parse(r.result),
    };
  }

  // ------------------------------------------------------------------ deny
  addDeny(key: string, reason: string): void {
    this.run('INSERT INTO deny (key, reason, at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET reason = excluded.reason', key, reason, this.now());
  }
  removeDeny(key: string): void {
    this.run('DELETE FROM deny WHERE key = ?', key);
  }
  isDenied(keys: string[]) {
    if (!keys.length) return undefined;
    const sqlite = () => {
      const r = this.get(`SELECT key, reason FROM deny WHERE key IN (${keys.map(() => '?').join(',')}) ORDER BY key LIMIT 1`, ...keys);
      return r ? { key: String(r.key), reason: String(r.reason) } : undefined;
    };
    const m = this.mirror;
    if (!m?.liveRead('dedup')) return sqlite();
    return m.serve('dedup', 'deny', keys.join(',').slice(0, 120), sqlite, () => m.deniedOf(keys));
  }

  // ------------------------------------------------------------------ tasks, plans, steps
  private toTask(r: Row): Task {
    const t: Task = {
      key: String(r.key), workspace: String(r.workspace), title: String(r.title), state: String(r.state) as TaskState,
      created: Number(r.created), updated: Number(r.updated),
    };
    for (const f of ['playbook', 'env', 'tier', 'epic', 'requester'] as const) if (r[f] !== null && r[f] !== undefined) (t as unknown as Record<string, unknown>)[f] = String(r[f]);
    if (r.pins) t.pins = parse(r.pins) as Record<string, string>;
    return t;
  }

  upsertTask(t: Omit<Task, 'created' | 'updated'> & Partial<Pick<Task, 'created'>>): Task {
    const now = this.now();
    this.run(
      `INSERT INTO tasks (key, workspace, title, state, playbook, env, tier, epic, requester, pins, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET title = excluded.title, state = excluded.state, playbook = excluded.playbook, env = excluded.env,
         tier = excluded.tier, epic = excluded.epic, requester = excluded.requester, pins = COALESCE(tasks.pins, excluded.pins), updated = excluded.updated
       WHERE tasks.workspace = excluded.workspace`,
      t.key, t.workspace, t.title, t.state, t.playbook, t.env, t.tier, t.epic, t.requester, json(t.pins), t.created ?? now, now,
    );
    const out = this.getTask(t.key)!;
    if (out.workspace !== t.workspace) throw new StateError(`task ${t.key} belongs to workspace ${out.workspace}`, 'forbidden');
    return out;
  }

  getTask(key: string): Task | undefined {
    const r = this.get('SELECT * FROM tasks WHERE key = ?', key);
    return r ? this.toTask(r) : undefined;
  }

  listTasks(filter: { workspace?: string; states?: TaskState[] } = {}): Task[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.states?.length) { where.push(`state IN (${filter.states.map(() => '?').join(',')})`); p.push(...filter.states); }
    return this.all(`SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created, key`, ...p).map((r) => this.toTask(r));
  }

  setTaskState(key: string, state: TaskState): Task {
    const r = this.run('UPDATE tasks SET state = ?, updated = ? WHERE key = ?', state, this.now(), key);
    if (Number(r.changes) !== 1) throw new StateError(`task ${key} not found`, 'not-found');
    return this.getTask(key)!;
  }

  // ---------------------------------------------------------------- time per state (SPEC §5.10.18)
  taskTimeMove(key: string, from: TaskState, to: TaskState, o: { stopped?: boolean } = {}): void {
    const now = this.now();
    this.tx(() => {
      let r = this.get('SELECT * FROM task_times WHERE task = ?', key);
      if (!r) {
        const t = this.getTask(key);
        if (!t) return;
        this.run('INSERT INTO task_times (task, workspace, started, state, state_at) VALUES (?, ?, ?, ?, ?)', key, t.workspace, t.created, from, t.created);
        r = this.get('SELECT * FROM task_times WHERE task = ?', key)!;
      }
      if (r.ended !== null && r.ended !== undefined) return;
      const ms = (parse(r.ms) ?? {}) as Record<string, number>;
      const was = String(r.state);
      ms[was] = (ms[was] ?? 0) + Math.max(0, now - Number(r.state_at));
      const end = to === 'Done' || to === 'Failed';
      this.run('UPDATE task_times SET state = ?, state_at = ?, ms = ?, ended = ?, outcome = ?, stopped = COALESCE(?, stopped) WHERE task = ?',
        to, now, canonicalJson(ms), end ? now : null, end ? to : null, o.stopped ? 1 : null, key);
    });
  }

  setTaskEstimate(key: string, est: TaskEstimateRecord, service?: string): void {
    const t = this.getTask(key);
    if (!t) throw new StateError(`task ${key} not found`, 'not-found');
    this.run(`INSERT INTO task_times (task, workspace, started, state, state_at, estimate, service) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (task) DO UPDATE SET estimate = excluded.estimate, service = COALESCE(excluded.service, task_times.service)`,
      key, t.workspace, t.created, t.state, t.updated, canonicalJson(est), service ?? null);
  }

  private toTimes(r: Row): TaskTimes {
    const out: TaskTimes = { task: String(r.task), workspace: String(r.workspace), started: Number(r.started), state: String(r.state) as TaskState,
      stateAt: Number(r.state_at), ms: (parse(r.ms) ?? {}) as TaskTimes['ms'] };
    if (r.playbook !== null && r.playbook !== undefined) out.playbook = String(r.playbook);
    if (r.service !== null && r.service !== undefined) out.service = String(r.service);
    if (r.ended !== null && r.ended !== undefined) out.ended = Number(r.ended);
    if (r.outcome !== null && r.outcome !== undefined) out.outcome = String(r.outcome) as 'Done' | 'Failed';
    if (r.stopped) out.stopped = true;
    if (r.estimate) out.estimate = parse(r.estimate) as TaskEstimateRecord;
    return out;
  }

  getTaskTimes(key: string): TaskTimes | undefined {
    const r = this.get('SELECT x.*, t.playbook FROM task_times x LEFT JOIN tasks t ON t.key = x.task WHERE x.task = ?', key);
    return r ? this.toTimes(r) : undefined;
  }

  taskTimes(o: { workspace: string; ended?: boolean; playbook?: string; limit?: number }): TaskTimes[] {
    const where = ['x.workspace = ?'];
    const p: unknown[] = [o.workspace];
    if (o.ended) where.push('x.ended IS NOT NULL');
    if (o.playbook) { where.push('t.playbook = ?'); p.push(o.playbook); }
    const lim = o.limit ? ` LIMIT ${Math.max(1, Math.floor(o.limit))}` : '';
    return this.all(`SELECT x.*, t.playbook FROM task_times x LEFT JOIN tasks t ON t.key = x.task WHERE ${where.join(' AND ')} ORDER BY ${o.ended ? 'x.ended DESC' : 'x.started DESC'}${lim}`, ...p).map((r) => this.toTimes(r));
  }

  addPlan(task: string, steps: PlanStep[]): Plan {
    return this.tx(() => {
      if (!this.getTask(task)) throw new StateError(`task ${task} not found`, 'not-found');
      const ids = steps.map((s) => s.id);
      if (new Set(ids).size !== ids.length) throw new StateError('duplicate step ids in plan', 'invalid');
      const last = this.get('SELECT MAX(version) AS v FROM plans WHERE task = ?', task);
      const version = Number(last?.v ?? 0) + 1;
      const hash = sha256(canonicalJson(steps));
      const created = this.now();
      this.run('INSERT INTO plans (task, version, hash, steps, created) VALUES (?, ?, ?, ?, ?)', task, version, hash, canonicalJson(steps), created);
      for (const s of steps) {
        this.run('INSERT INTO steps (task, step, plan_version, tier, state, updated) VALUES (?, ?, ?, ?, ?, ?)', task, s.id, version, s.tier, 'pending', created);
      }
      return { task, version, hash, steps, created };
    });
  }

  getPlan(task: string, version?: number): Plan | undefined {
    const r = version === undefined
      ? this.get('SELECT * FROM plans WHERE task = ? ORDER BY version DESC LIMIT 1', task)
      : this.get('SELECT * FROM plans WHERE task = ? AND version = ?', task, version);
    if (!r) return undefined;
    return { task, version: Number(r.version), hash: String(r.hash), steps: parse(r.steps) as PlanStep[], created: Number(r.created) };
  }

  setStep(rec: Omit<StepRecord, 'updated'>): StepRecord {
    const updated = this.now();
    const r = this.run('UPDATE steps SET state = ?, result = ?, updated = ? WHERE task = ? AND step = ? AND plan_version = ?',
      rec.state, json(rec.result), updated, rec.task, rec.step, rec.planVersion);
    if (Number(r.changes) !== 1) throw new StateError(`step ${rec.task}/${rec.step} (plan ${rec.planVersion}) not found`, 'not-found');
    return { ...rec, updated };
  }

  getSteps(task: string, planVersion?: number): StepRecord[] {
    const ver = planVersion ?? this.getPlan(task)?.version;
    if (ver === undefined) return [];
    return this.all('SELECT * FROM steps WHERE task = ? AND plan_version = ? ORDER BY rowid', task, ver).map((r) => ({
      task, step: String(r.step), planVersion: ver, tier: String(r.tier) as StepRecord['tier'], state: String(r.state) as StepRecord['state'],
      result: parse(r.result), updated: Number(r.updated),
    }));
  }

  // ------------------------------------------------------------------ approvals
  approve(a: Omit<Approval, 'at'> & { fourEyes?: boolean; self?: boolean }): Approval {
    return this.tx(() => {
      const task = this.getTask(a.task);
      if (!task) throw new StateError(`task ${a.task} not found`, 'not-found');
      const step = this.get('SELECT tier FROM steps WHERE task = ? AND step = ? AND plan_version = ?', a.task, a.step, a.planVersion);
      if (!step) throw new StateError(`step ${a.step} is not in plan ${a.planVersion} of ${a.task}`, 'not-found');
      if (String(step.tier) === 'X') throw new StateError('an X step can never be approved', 'forbidden');
      if (a.self && task.requester !== a.by) throw new StateError(`${a.task} was requested by ${task.requester ?? 'nobody'}, not ${a.by}: approve it the usual way`, 'invalid');
      if (a.fourEyes && !a.self && task.requester && task.requester === a.by) throw new StateError(`${a.by} requested ${a.task} and cannot approve its steps (four eyes)`, 'forbidden');
      const prev = this.getApproval(a.task, a.step, a.planVersion);
      if (prev) throw new StateError(`${a.task}/${a.step} was already ${prev.decision} by ${prev.by}`, 'conflict');
      const at = this.now();
      this.run('INSERT INTO approvals (task, step, plan_version, decision, by_whom, at, comment) VALUES (?, ?, ?, ?, ?, ?, ?)',
        a.task, a.step, a.planVersion, a.decision, a.by, at, a.comment);
      return { task: a.task, step: a.step, planVersion: a.planVersion, decision: a.decision, by: a.by, at, ...(a.comment ? { comment: a.comment } : {}) };
    });
  }

  getApproval(task: string, step: string, planVersion: number): Approval | undefined {
    const r = this.get('SELECT * FROM approvals WHERE task = ? AND step = ? AND plan_version = ?', task, step, planVersion);
    if (!r) return undefined;
    return {
      task, step, planVersion, decision: String(r.decision) as Approval['decision'], by: String(r.by_whom), at: Number(r.at),
      ...(r.comment ? { comment: String(r.comment) } : {}),
    };
  }

  withdrawApproval(task: string, step: string, planVersion: number): boolean {
    const r = this.run('DELETE FROM approvals WHERE task = ? AND step = ? AND plan_version = ?', task, step, planVersion);
    return Number(r.changes) === 1;
  }

  // ------------------------------------------------------------------ audit (hash chain)
  static rowHash(r: Omit<AuditRow, 'hash'>): string {
    return auditRowHash(r);
  }

  audit(e: AuditInput): AuditRow {
    const out = this.tx(() => {
      const last = this.get('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1');
      const base = {
        seq: Number(last?.seq ?? 0) + 1, at: this.now(), task: e.task ?? null, actor: e.actor, kind: e.kind,
        data: e.data === undefined ? null : JSON.parse(canonicalJson(e.data)), prev: last ? String(last.hash) : GENESIS,
      };
      const row: AuditRow = { ...base, hash: SqliteStateStore.rowHash(base) };
      this.run('INSERT INTO audit (seq, at, task, actor, kind, data, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        row.seq, row.at, row.task, row.actor, row.kind, canonicalJson(row.data), row.prev, row.hash);
      return row;
    });
    if (this.mirror?.live('audit')) this.mirror.drain();
    return out;
  }

  private chainAudit(r: KurwaChainRow): AuditRow {
    return { seq: r.seq, at: r.at, task: r.task ?? null, actor: r.actor, kind: r.kind, data: JSON.parse(r.data), prev: r.prev, hash: r.hash };
  }

  /** The newest n rows, oldest first: read from the end, not by walking the chain. */
  auditTail(n: number): AuditRow[] {
    const sqlite = () => this.all('SELECT * FROM audit ORDER BY seq DESC LIMIT ?', n).reverse().map((r) => this.toAudit(r));
    const m = this.mirror;
    if (!m?.liveRead('audit')) return sqlite();
    return m.serve('audit', 'audit-tail', String(n), sqlite, () => m.auditTail(n).map((r) => this.chainAudit(r)));
  }

  private toAudit(r: Row): AuditRow {
    return {
      seq: Number(r.seq), at: Number(r.at), task: r.task === null ? null : String(r.task), actor: String(r.actor), kind: String(r.kind),
      data: JSON.parse(String(r.data)), prev: String(r.prev), hash: String(r.hash),
    };
  }

  lastActivity(): number | undefined {
    const r = this.get("SELECT max(at) AS at FROM audit WHERE kind NOT LIKE 'api.signin%'");
    return r && r.at !== null && r.at !== undefined ? Number(r.at) : undefined;
  }

  auditRows(fromSeq = 1, limit = 1000): AuditRow[] {
    const sqlite = () => this.all('SELECT * FROM audit WHERE seq >= ? ORDER BY seq LIMIT ?', fromSeq, limit).map((r) => this.toAudit(r));
    // pages are compared (and, switched, answered by the store); a read of the whole chain is not: costly twice
    const m = this.mirror;
    if (!m?.liveRead('audit') || limit > 1000) return sqlite();
    return m.serve('audit', 'audit-rows', `${fromSeq}+${limit}`, sqlite, () => m.auditFrom(Math.max(1, fromSeq), limit).map((r) => this.chainAudit(r)));
  }

  auditOf(kinds: string[], o: { sinceMs?: number; task?: string } = {}): AuditRow[] {
    if (!kinds.length) return [];
    const p: SQLInputValue[] = [...kinds, o.sinceMs ?? 0];
    if (o.task) p.push(o.task);
    return this.all(`SELECT * FROM audit WHERE kind IN (${kinds.map(() => '?').join(', ')}) AND at >= ?${o.task ? ' AND task = ?' : ''} ORDER BY seq`, ...p).map((r) => this.toAudit(r));
  }

  verifyAudit(): AuditVerify {
    let prev = GENESIS;
    let expect = 1;
    let n = 0;
    for (const raw of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
      const r = this.toAudit(raw as Row);
      n++;
      if (r.seq !== expect) return { ok: false, rows: n, brokenAt: r.seq, reason: `missing row ${expect}` };
      if (r.prev !== prev) return { ok: false, rows: n, brokenAt: r.seq, reason: 'prev does not match the hash of the row before' };
      if (SqliteStateStore.rowHash(r) !== r.hash) return { ok: false, rows: n, brokenAt: r.seq, reason: 'row content does not match its hash' };
      prev = r.hash;
      expect++;
    }
    return { ok: true, rows: n };
  }

  exportAudit(): string {
    const lines: string[] = [];
    for (const raw of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) lines.push(canonicalJson(this.toAudit(raw as Row)));
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  // ------------------------------------------------------------------ quota, tags, checkpoints
  takeQuota(name: string, cost: number, capacity: number, refillPerSec: number): boolean {
    const ok = this.takeQuotaSql(name, cost, capacity, refillPerSec);
    if (this.mirror?.live('spend')) {
      this.mirror.drain();
      const m = this.mirror;
      m.compare('spend', 'quota', name, () => {
        const r = this.get('SELECT tokens, updated FROM quota WHERE name = ?', name);
        return r ? { tokens: Math.round(Number(r.tokens) * 1e6), at: Number(r.updated) } : null;
      }, () => (m.counter(`quota:${name}:at`) ? { tokens: m.counter(`quota:${name}:tokens`), at: m.counter(`quota:${name}:at`) } : null));
    }
    return ok;
  }

  private takeQuotaSql(name: string, cost: number, capacity: number, refillPerSec: number): boolean {
    return this.tx(() => {
      const now = this.now();
      const r = this.get('SELECT tokens, updated FROM quota WHERE name = ?', name);
      let tokens = r ? Math.min(capacity, Number(r.tokens) + ((now - Number(r.updated)) / 1000) * refillPerSec) : capacity;
      const ok = tokens >= cost;
      if (ok) tokens -= cost;
      this.run('INSERT INTO quota (name, tokens, updated) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET tokens = excluded.tokens, updated = excluded.updated', name, tokens, now);
      return ok;
    });
  }

  tagTask(task: string, tag: string, source = 'triage'): void {
    this.run('INSERT INTO task_tags (task, tag, source, at) VALUES (?, ?, ?, ?) ON CONFLICT (task, tag) DO NOTHING', task, tag, source, this.now());
  }

  tagCounts(sinceMs?: number): { tag: string; tasks: number }[] {
    const since = sinceMs === undefined ? 0 : this.now() - sinceMs;
    return this.all('SELECT tag, COUNT(DISTINCT task) AS n FROM task_tags WHERE at >= ? GROUP BY tag ORDER BY n DESC, tag', since)
      .map((r) => ({ tag: String(r.tag), tasks: Number(r.n) }));
  }

  taskTags(from = 0): { task: string; tag: string; source: string; at: number }[] {
    return this.all('SELECT task, tag, source, at FROM task_tags WHERE at >= ? ORDER BY at, task, tag', from)
      .map((r) => ({ task: String(r.task), tag: String(r.tag), source: String(r.source), at: Number(r.at) }));
  }

  setCheckpoint(task: string, path: string, hash: string, ttlMs?: number): void {
    const now = this.now();
    this.run('INSERT INTO checkpoints (task, path, hash, at, expires) VALUES (?, ?, ?, ?, ?) ON CONFLICT (task) DO UPDATE SET path = excluded.path, hash = excluded.hash, at = excluded.at, expires = excluded.expires',
      task, path, hash, now, ttlMs === undefined ? null : now + ttlMs);
  }

  getCheckpoint(task: string) {
    const r = this.get('SELECT path, hash, at FROM checkpoints WHERE task = ?', task);
    return r ? { path: String(r.path), hash: String(r.hash), at: Number(r.at) } : undefined;
  }

  // ------------------------------------------------------------------ spend (model cost, SPEC §5.4)
  private day(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  addSpend(task: string, usd: number): void {
    if (!(usd >= 0) || !Number.isFinite(usd)) throw new StateError(`bad spend ${usd}`, 'invalid');
    this.run('INSERT INTO spend (task, day, usd) VALUES (?, ?, ?) ON CONFLICT (task, day) DO UPDATE SET usd = spend.usd + excluded.usd', task, this.day(), usd);
    if (this.mirror?.live('spend')) this.mirror.drain();
  }

  spent(task?: string): { task: number; day: number } {
    const m = this.mirror;
    if (m?.reading('spend')) {
      // the store answers: counters in micro-dollars, each (task, day) row rounded as the counters add it
      const d = this.day();
      const micro = (sql: string, k: string) => this.all(sql, k).reduce((a, r) => a + Math.round(Number(r.usd) * 1e6), 0);
      const r = m.serve('spend', 'spent', `${task ?? ''}@${d}`, () => ({ day: micro('SELECT usd FROM spend WHERE day = ?', d), ...(task === undefined ? {} : { task: micro('SELECT usd FROM spend WHERE task = ?', task) }) }),
        () => ({ day: m.counter(`spend:day:${d}`), ...(task === undefined ? {} : { task: m.counter(`spend:task:${task}`) }) }));
      return { task: (r.task ?? 0) / 1e6, day: r.day / 1e6 };
    }
    m?.liveRead('spend');
    const day = Number(this.get('SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE day = ?', this.day())?.s ?? 0);
    const t = task === undefined ? 0 : Number(this.get('SELECT COALESCE(SUM(usd), 0) AS s FROM spend WHERE task = ?', task)?.s ?? 0);
    if (this.mirror?.live('spend')) {
      // compared in micro-dollars, each (task, day) row rounded as the counters add it
      const m = this.mirror;
      const d = this.day();
      const micro = (sql: string, k: string) => this.all(sql, k).reduce((a, r) => a + Math.round(Number(r.usd) * 1e6), 0);
      m.compare('spend', 'spent', `${task ?? ''}@${d}`, () => ({ day: micro('SELECT usd FROM spend WHERE day = ?', d), ...(task === undefined ? {} : { task: micro('SELECT usd FROM spend WHERE task = ?', task) }) }),
        () => ({ day: m.counter(`spend:day:${d}`), ...(task === undefined ? {} : { task: m.counter(`spend:task:${task}`) }) }));
    }
    return { task: t, day };
  }

  // ------------------------------------------------------------------ watches (SPEC §5.12)
  private toWatch(r: Row): Watch {
    return {
      id: Number(r.id), task: String(r.task), ...(r.step ? { step: String(r.step) } : {}), kind: String(r.kind), spec: parse(r.spec),
      status: String(r.status) as WatchStatus, nextAt: Number(r.next_at), deadline: Number(r.deadline), attempts: Number(r.attempts),
      errors: Number(r.errors), ...(r.result ? { result: parse(r.result) } : {}), created: Number(r.created), ...(r.ended ? { ended: Number(r.ended) } : {}),
    };
  }

  addWatch(w: { task: string; step?: string; kind: string; spec: unknown; deadline: number; nextAt?: number }): Watch {
    if (!this.getTask(w.task)) throw new StateError(`task ${w.task} not found`, 'not-found');
    const now = this.now();
    if (!(w.deadline > now)) throw new StateError('a watch needs a deadline in the future', 'invalid');
    const r = this.run('INSERT INTO watches (task, step, kind, spec, next_at, deadline, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      w.task, w.step, w.kind, json(w.spec), w.nextAt ?? now, w.deadline, now);
    return this.toWatch(this.get('SELECT * FROM watches WHERE id = ?', Number(r.lastInsertRowid))!);
  }

  getWatch(id: number): Watch | undefined {
    const r = this.get('SELECT * FROM watches WHERE id = ?', id);
    return r ? this.toWatch(r) : undefined;
  }

  listWatches(filter: { task?: string; status?: WatchStatus } = {}): Watch[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.task) { where.push('task = ?'); p.push(filter.task); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM watches ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...p).map((r) => this.toWatch(r));
  }

  dueWatches(limit = 50): Watch[] {
    return this.all("SELECT * FROM watches WHERE status = 'active' AND next_at <= ? ORDER BY next_at, id LIMIT ?", this.now(), limit).map((r) => this.toWatch(r));
  }

  /** Record a probe result. Only an active watch changes; ending it sets `ended`. Returns undefined if it was not active. */
  updateWatch(id: number, patch: { status?: WatchStatus; nextAt?: number; result?: unknown; attempt?: boolean; error?: boolean }): Watch | undefined {
    return this.tx(() => {
      const cur = this.getWatch(id);
      if (!cur || cur.status !== 'active') return undefined;
      const status = patch.status ?? 'active';
      this.run('UPDATE watches SET status = ?, next_at = ?, result = COALESCE(?, result), attempts = attempts + ?, errors = CASE WHEN ? THEN errors + 1 ELSE 0 END, ended = ? WHERE id = ?',
        status, patch.nextAt ?? cur.nextAt, json(patch.result), patch.attempt ? 1 : 0, patch.error ? 1 : 0, status === 'active' ? null : this.now(), id);
      return this.getWatch(id);
    });
  }

  // ------------------------------------------------------------------ credential leases (SPEC §9.1.2): never values
  private toLease(r: Row): Lease {
    return {
      id: Number(r.id), task: String(r.task), workspace: String(r.workspace), credential: String(r.credential), type: String(r.type),
      status: String(r.status) as LeaseStatus, expires: Number(r.expires), ...(r.revoke ? { revoke: parse(r.revoke) } : {}),
      created: Number(r.created), ...(r.ended ? { ended: Number(r.ended) } : {}), ...(r.note ? { note: String(r.note) } : {}),
    };
  }

  addLease(l: { task: string; workspace: string; credential: string; type: string; expires: number; revoke?: unknown }): Lease {
    const r = this.run('INSERT INTO leases (task, workspace, credential, type, expires, revoke, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      l.task, l.workspace, l.credential, l.type, l.expires, json(l.revoke), this.now());
    return this.toLease(this.get('SELECT * FROM leases WHERE id = ?', Number(r.lastInsertRowid))!);
  }

  listLeases(filter: { task?: string; workspace?: string; status?: LeaseStatus } = {}): Lease[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.task) { where.push('task = ?'); p.push(filter.task); }
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM leases ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...p).map((r) => this.toLease(r));
  }

  /** End an active lease once; returns undefined if it had already ended. */
  endLease(id: number, status: Exclude<LeaseStatus, 'active'>, note?: string): Lease | undefined {
    const r = this.run("UPDATE leases SET status = ?, ended = ?, note = ? WHERE id = ? AND status = 'active'", status, this.now(), note, id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toLease(this.get('SELECT * FROM leases WHERE id = ?', id)!);
  }

  // ------------------------------------------------------------------ Slack asks (SPEC §7.1)
  private toAsk(r: Row): Ask {
    return {
      id: Number(r.id), workspace: String(r.workspace), channel: String(r.channel), thread: String(r.thread), ts: String(r.ts),
      user: String(r.user), groups: parse(r.groups) as string[], text: String(r.text), ...(r.link ? { link: String(r.link) } : {}),
      status: String(r.status) as AskStatus, messages: Number(r.messages), ...(r.ticket ? { ticket: String(r.ticket) } : {}),
      created: Number(r.created), updated: Number(r.updated),
      ...(r.draft ? { draft: parse(r.draft) as AskDraft } : {}), ...(r.reply ? { reply: parse(r.reply) as AskReply } : {}),
    };
  }

  setAskDraft(id: number, draft: AskDraft): Ask | undefined {
    const r = this.run("UPDATE asks SET draft = ?, updated = ? WHERE id = ? AND status = 'open'", json(draft), this.now(), id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', id)!);
  }

  /** Record the reply posted to the thread and close the ask as replied (once; an auto reply can be corrected later). */
  setAskReply(id: number, reply: AskReply): Ask | undefined {
    const r = this.run("UPDATE asks SET reply = ?, status = 'replied', updated = ? WHERE id = ? AND (status = 'open' OR (status = 'replied' AND reply IS NOT NULL))", json(reply), this.now(), id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', id)!);
  }

  upsertFinding(f: FindingInput): { finding: Finding; change: 'new' | 'updated' | 'quiet' | 'reopened' } {
    const now = this.now();
    const cur = this.get('SELECT * FROM findings WHERE workspace = ? AND key = ?', f.workspace, f.key);
    if (!cur) {
      const r = this.get('INSERT INTO findings (workspace, key, kind, title, figure, data, proposal, hours, first, last, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'open\') RETURNING *',
        f.workspace, f.key, f.kind, f.title, f.figure, JSON.stringify(f.data), f.proposal, f.hours, now, now)!;
      return { finding: this.toFinding(r), change: 'new' };
    }
    let status = String(cur.status);
    let change: 'updated' | 'quiet' | 'reopened' = 'updated';
    if (status === 'resolved') { status = 'open'; change = 'reopened'; }
    if (status === 'dismissed') {
      const quietUntil = Number(cur.dismissed_at) + 30 * 86_400_000;
      const worse = f.figure >= 2 * Number(cur.dismissed_figure ?? cur.figure);
      if (now < quietUntil && !worse) change = 'quiet';
      else { status = 'open'; change = 'reopened'; }
    }
    const r = this.get('UPDATE findings SET title = ?, figure = ?, data = ?, proposal = ?, hours = ?, last = ?, seen = seen + 1, status = ? WHERE id = ? RETURNING *',
      f.title, f.figure, JSON.stringify(f.data), f.proposal, f.hours, now, status, Number(cur.id))!;
    return { finding: this.toFinding(r), change };
  }

  private toChat(r: Row): ChatMessage {
    return { id: Number(r.id), chat: String(r.chat), by: String(r.by), role: r.role as 'person' | 'agent', at: Number(r.at), text: String(r.text), ...(r.data ? { data: parse(r.data) as Record<string, unknown> } : {}) };
  }
  addChatMessage(m: { workspace: string; chat: string; by: string; role: 'person' | 'agent'; text: string; data?: Record<string, unknown> }): ChatMessage {
    return this.toChat(this.get('INSERT INTO chat (workspace, chat, by, role, at, text, data) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *', m.workspace, m.chat, m.by, m.role, this.now(), m.text, m.data ? JSON.stringify(m.data) : null)!);
  }
  chatMessages(workspace: string, chat: string): ChatMessage[] {
    return this.all('SELECT * FROM chat WHERE workspace = ? AND chat = ? ORDER BY id', workspace, chat).map((r) => this.toChat(r));
  }
  listChats(workspace: string, by: string): ChatSummary[] {
    return this.all(`SELECT chat, MAX(at) AS last, (SELECT text FROM chat c WHERE c.workspace = chat.workspace AND c.chat = chat.chat ORDER BY id LIMIT 1) AS title,
        (SELECT context FROM chat_about a WHERE a.workspace = chat.workspace AND a.chat = chat.chat) AS context,
        (SELECT COUNT(*) FROM chat c JOIN chat_about a ON a.workspace = c.workspace AND a.chat = c.chat WHERE c.workspace = chat.workspace AND c.chat = chat.chat AND c.role = 'agent' AND c.id > a.seen) AS unread
      FROM chat WHERE workspace = ? AND by = ? GROUP BY chat ORDER BY MAX(id) DESC LIMIT 100`, workspace, by)
      .map((r) => ({ id: String(r.chat), title: String(r.title).slice(0, 120), at: Number(r.last), context: r.context ? String(r.context) : 'question', unread: Number(r.unread) }));
  }
  setChatContext(workspace: string, chat: string, by: string, context: string): void {
    this.run('INSERT INTO chat_about (workspace, chat, by, context) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', workspace, chat, by, context);
  }
  chatContext(workspace: string, chat: string): string | undefined {
    const r = this.get('SELECT context FROM chat_about WHERE workspace = ? AND chat = ?', workspace, chat);
    return r ? String(r.context) : undefined;
  }
  moveChat(workspace: string, chat: string, by: string, context: string): boolean {
    if (context === 'question' || this.chatAbout(workspace, by, context)) return false;
    const now = this.chatContext(workspace, chat);
    if (now !== undefined && now !== 'question') return false;
    try {
      this.run('INSERT INTO chat_about (workspace, chat, by, context) VALUES (?, ?, ?, ?) ON CONFLICT (workspace, chat) DO UPDATE SET context = excluded.context WHERE chat_about.context = \'question\'', workspace, chat, by, context);
    } catch { return false; } // another conversation took the context meanwhile
    return this.chatContext(workspace, chat) === context;
  }
  chatAbout(workspace: string, by: string, context: string): string | undefined {
    const r = this.get('SELECT chat FROM chat_about WHERE workspace = ? AND by = ? AND context = ?', workspace, by, context);
    return r ? String(r.chat) : undefined;
  }
  chatTags(workspace: string, chat: string): ChatTags | undefined {
    const r = this.get('SELECT text, model, added, removed, at FROM chat_tags WHERE workspace = ? AND chat = ?', workspace, chat);
    return r ? { text: parse(r.text) as string[], model: parse(r.model) as string[], added: parse(r.added) as string[], removed: parse(r.removed) as string[], at: Number(r.at) } : undefined;
  }
  setChatTags(workspace: string, chat: string, t: Partial<Omit<ChatTags, 'at'>>): void {
    const cur = this.chatTags(workspace, chat) ?? { text: [], model: [], added: [], removed: [], at: 0 };
    const n = { ...cur, ...t };
    this.run(`INSERT INTO chat_tags (workspace, chat, text, model, added, removed, at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace, chat) DO UPDATE SET text = excluded.text, model = excluded.model, added = excluded.added, removed = excluded.removed, at = excluded.at`,
    workspace, chat, JSON.stringify(n.text), JSON.stringify(n.model), JSON.stringify(n.added), JSON.stringify(n.removed), this.now());
  }
  tagsOfTask(task: string): string[] {
    return this.all('SELECT tag FROM task_tags WHERE task = ? ORDER BY at, tag', task).map((r) => String(r.tag));
  }
  markChatSeen(workspace: string, chat: string, upTo: number): void {
    this.run('UPDATE chat_about SET seen = MAX(seen, ?) WHERE workspace = ? AND chat = ?', upTo, workspace, chat);
  }

  closeFinding(id: number): void {
    this.get("DELETE FROM findings WHERE id = ? AND status IN ('open','resolved') RETURNING id", id);
  }

  resolveFinding(id: number, data: Record<string, unknown>): Finding | undefined {
    const r = this.get("UPDATE findings SET data = ?, status = CASE status WHEN 'open' THEN 'resolved' ELSE status END WHERE id = ? RETURNING *", JSON.stringify(data), id);
    return r ? this.toFinding(r) : undefined;
  }

  /** The last report of a machine replaces the one before; its events are kept a year, its gauge per quarter hour 90 days. */
  putMachineReport(r: { workspace: string; source: string; node: string; report: Record<string, unknown>; improvement: number; events: { at: number; reason: string; message: string }[] }): { newEvents: number } {
    const at = this.now();
    return this.tx(() => {
      this.db.prepare('INSERT INTO machines (workspace, source, node, at, report) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace, source, node) DO UPDATE SET at = excluded.at, report = excluded.report')
        .run(r.workspace, r.source, r.node, at, JSON.stringify(r.report));
      this.db.prepare('INSERT INTO machine_gauge (workspace, source, node, slot, improvement) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET improvement = excluded.improvement')
        .run(r.workspace, r.source, r.node, Math.floor(at / QUARTER) * QUARTER, r.improvement);
      const ins = this.db.prepare('INSERT OR IGNORE INTO machine_events (workspace, source, node, at, reason, message) VALUES (?, ?, ?, ?, ?, ?)');
      let newEvents = 0;
      for (const e of r.events) newEvents += Number(ins.run(r.workspace, r.source, r.node, e.at, e.reason.slice(0, 40), e.message.slice(0, 400)).changes);
      this.db.prepare('DELETE FROM machine_events WHERE workspace = ? AND at < ?').run(r.workspace, at - YEAR);
      this.db.prepare('DELETE FROM machine_gauge WHERE workspace = ? AND slot < ?').run(r.workspace, at - 90 * 86_400_000);
      return { newEvents };
    });
  }

  listMachines(workspace: string, source: string): { node: string; at: number; report: Record<string, unknown> }[] {
    const out = (rows: Row[]) => rows.map((x) => ({ node: String(x.node), at: Number(x.at), report: JSON.parse(String(x.report)) as Record<string, unknown> }));
    const sqlite = () => out(this.db.prepare('SELECT * FROM machines WHERE workspace = ? AND source = ? ORDER BY node').all(workspace, source) as Row[]);
    const m = this.mirror;
    if (!m?.liveRead('fleet')) return sqlite();
    return m.serve('fleet', 'machines', `${workspace}/${source}`, sqlite, () => out(m.machineRows(workspace, source)));
  }

  machineHistory(workspace: string, source: string, node: string, since: number): { events: { at: number; reason: string; message: string }[]; gauge: { at: number; improvement: number }[] } {
    const out = (events: Row[], gauge: Row[]) => ({
      events: events.map((x) => ({ at: Number(x.at), reason: String(x.reason), message: String(x.message) })),
      gauge: gauge.map((x) => ({ at: Number(x.slot), improvement: Number(x.improvement) })),
    });
    // the newest 200 events; events of one time in the order they came (by id)
    const sqlite = () => out(this.db.prepare('SELECT * FROM machine_events WHERE workspace = ? AND source = ? AND node = ? AND at >= ? ORDER BY at DESC, id DESC LIMIT 200').all(workspace, source, node, since) as Row[],
      this.db.prepare('SELECT * FROM machine_gauge WHERE workspace = ? AND source = ? AND node = ? AND slot >= ? ORDER BY slot').all(workspace, source, node, since) as Row[]);
    const m = this.mirror;
    if (!m?.liveRead('fleet')) return sqlite();
    return m.serve('fleet', 'machine-history', `${workspace}/${source}/${node}@${since}`, sqlite, () => out(m.machineEventRows(workspace, source, node, since, 200), m.machineGaugeRows(workspace, source, node, since)));
  }

  forgetMachine(workspace: string, source: string, node: string): void {
    this.tx(() => { for (const t of ['machines', 'machine_events', 'machine_gauge']) this.db.prepare(`DELETE FROM ${t} WHERE workspace = ? AND source = ? AND node = ?`).run(workspace, source, node); });
  }

  listFindings(filter: { workspace?: string; status?: FindingStatus } = {}): Finding[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM findings ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY COALESCE(hours, -1) DESC, figure DESC, id`, ...p).map((r) => this.toFinding(r));
  }

  getFinding(id: number): Finding | undefined {
    const r = this.get('SELECT * FROM findings WHERE id = ?', id);
    return r ? this.toFinding(r) : undefined;
  }

  dismissFinding(id: number, by: string): Finding | undefined {
    const r = this.get("UPDATE findings SET status = 'dismissed', dismissed_at = ?, dismissed_by = ?, dismissed_figure = figure, filing = NULL, filing_at = NULL WHERE id = ? AND status = 'open' RETURNING *", this.now(), by, id);
    return r ? this.toFinding(r) : undefined;
  }

  ticketFinding(id: number, ticket: string, url?: string, by?: string): Finding | undefined {
    // also a resolved one: an alert that stopped firing while its ticket was being filed keeps the ticket it got
    const r = this.get("UPDATE findings SET status = 'ticketed', ticket = ?, ticket_url = ?, ticket_by = ?, filing = NULL, filing_at = NULL WHERE id = ? AND status IN ('open','resolved') RETURNING *", ticket, url ?? null, by ?? null, id);
    return r ? this.toFinding(r) : undefined;
  }

  claimFindingTicket(id: number, owner: string): boolean {
    return Number(this.run("UPDATE findings SET filing = ?, filing_at = ? WHERE id = ? AND status = 'open' AND filing IS NULL", owner, this.now(), id).changes) === 1;
  }

  releaseFindingTicket(id: number, owner?: string): boolean {
    return owner === undefined
      ? Number(this.run('UPDATE findings SET filing = NULL, filing_at = NULL WHERE id = ? AND filing IS NOT NULL', id).changes) === 1
      : Number(this.run('UPDATE findings SET filing = NULL, filing_at = NULL WHERE id = ? AND filing = ?', id, owner).changes) === 1;
  }

  muteFinding(m: FindingMute): FindingMute {
    this.run(`INSERT INTO finding_mutes (workspace, key, reason, by, at, until, mode, fp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace, key) DO UPDATE SET reason = excluded.reason, by = excluded.by, at = excluded.at, until = excluded.until, mode = excluded.mode, fp = excluded.fp`,
    m.workspace, m.key, m.reason, m.by, m.at, m.until, m.mode, m.fp ?? null);
    return this.getMute(m.workspace, m.key)!;
  }

  unmuteFinding(workspace: string, key: string): boolean {
    return Number(this.run('DELETE FROM finding_mutes WHERE workspace = ? AND key = ?', workspace, key).changes) === 1;
  }

  getMute(workspace: string, key: string): FindingMute | undefined {
    const r = this.get('SELECT * FROM finding_mutes WHERE workspace = ? AND key = ?', workspace, key);
    return r ? this.toMute(r) : undefined;
  }

  listMutes(workspace: string): FindingMute[] {
    return this.all('SELECT * FROM finding_mutes WHERE workspace = ? ORDER BY at DESC', workspace).map((r) => this.toMute(r));
  }

  private toMute(r: Row): FindingMute {
    return { workspace: String(r.workspace), key: String(r.key), reason: String(r.reason), by: String(r.by), at: Number(r.at), until: r.until === null || r.until === undefined ? null : Number(r.until),
      mode: String(r.mode) as FindingMute['mode'], ...(r.fp !== null && r.fp !== undefined ? { fp: String(r.fp) } : {}) };
  }

  setFindingLink(workspace: string, key: string, by: string, patch: Partial<Omit<FindingLink, 'workspace' | 'key' | 'by' | 'at'>>): FindingLink {
    const cur = this.getFindingLink(workspace, key);
    const n = { ticket: null, ticketUrl: null, repo: null, task: null, state: null, stateAt: null, clusterTask: null, ...(cur ?? {}), ...patch } as Record<string, unknown>;
    this.run(`INSERT INTO finding_links (workspace, key, ticket, ticket_url, repo, task, by, at, state, state_at, cluster_task) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace, key) DO UPDATE SET ticket = excluded.ticket, ticket_url = excluded.ticket_url, repo = excluded.repo, task = excluded.task,
        state = excluded.state, state_at = excluded.state_at, cluster_task = excluded.cluster_task`,
    workspace, key, v(n.ticket), v(n.ticketUrl), v(n.repo), v(n.task), cur?.by ?? by, cur?.at ?? this.now(), v(n.state), v(n.stateAt), v(n.clusterTask));
    return this.getFindingLink(workspace, key)!;
  }

  getFindingLink(workspace: string, key: string): FindingLink | undefined {
    const r = this.get('SELECT * FROM finding_links WHERE workspace = ? AND key = ?', workspace, key);
    return r ? this.toLink(r) : undefined;
  }

  listFindingLinks(workspace: string): FindingLink[] {
    return this.all('SELECT * FROM finding_links WHERE workspace = ? ORDER BY at DESC', workspace).map((r) => this.toLink(r));
  }

  private toLink(r: Row): FindingLink {
    const o = (x: unknown) => (x === null || x === undefined ? undefined : String(x));
    const out: FindingLink = { workspace: String(r.workspace), key: String(r.key), by: String(r.by), at: Number(r.at) };
    if (o(r.ticket)) out.ticket = o(r.ticket)!;
    if (o(r.ticket_url)) out.ticketUrl = o(r.ticket_url)!;
    if (o(r.repo)) out.repo = o(r.repo)!;
    if (o(r.task)) out.task = o(r.task)!;
    if (o(r.state)) out.state = o(r.state) as FindingLink['state'];
    if (r.state_at !== null && r.state_at !== undefined) out.stateAt = Number(r.state_at);
    if (o(r.cluster_task)) out.clusterTask = o(r.cluster_task)!;
    return out;
  }

  private toFinding(r: Row): Finding {
    return {
      id: Number(r.id), workspace: String(r.workspace), key: String(r.key), kind: String(r.kind) as Finding['kind'], title: String(r.title),
      figure: Number(r.figure), data: JSON.parse(String(r.data)) as Record<string, unknown>, proposal: String(r.proposal),
      hours: r.hours === null || r.hours === undefined ? null : Number(r.hours),
      first: Number(r.first), last: Number(r.last), seen: Number(r.seen), status: String(r.status) as FindingStatus,
      ...(r.dismissed_at !== null && r.dismissed_at !== undefined ? { dismissedAt: Number(r.dismissed_at) } : {}),
      ...(r.dismissed_by !== null && r.dismissed_by !== undefined ? { dismissedBy: String(r.dismissed_by) } : {}),
      ...(r.ticket !== null && r.ticket !== undefined ? { ticket: String(r.ticket) } : {}),
      ...(r.ticket_url !== null && r.ticket_url !== undefined ? { ticketUrl: String(r.ticket_url) } : {}),
      ...(r.ticket_by !== null && r.ticket_by !== undefined ? { ticketBy: String(r.ticket_by) as 'auto' } : {}),
      ...(r.filing !== null && r.filing !== undefined ? { filing: { by: String(r.filing), at: Number(r.filing_at) } } : {}),
    };
  }

  // ---------------------------------------------------------------- outbox

  // ---------------------------------------------------------------- decisions (SPEC §5.15)
  private toDecision(r: Row): DecisionRecord {
    const n = (x: unknown) => (x === null || x === undefined ? undefined : Number(x));
    const t = (x: unknown) => (x === null || x === undefined ? undefined : String(x));
    const d: DecisionRecord = {
      id: Number(r.id), workspace: String(r.workspace), title: String(r.title), question: String(r.question),
      options: parse(r.options) as DecisionRecord['options'], allowText: Number(r.allow_text) === 1, urgency: String(r.urgency) as DecisionRecord['urgency'],
      answerers: parse(r.answerers) as string[], createdBy: String(r.created_by), created: Number(r.created), updated: Number(r.updated),
      tags: parse(r.tags) as string[], status: String(r.status) as DecisionStatus, revision: Number(r.revision ?? 0),
      // the migration writes JSON nulls for what an outcome did not have
      history: ((parse(r.history ?? '[]') ?? []) as Record<string, unknown>[]).map((e) => Object.fromEntries(Object.entries(e).filter(([, x]) => x !== null && x !== undefined)) as unknown as DecisionEvent),
    };
    const extra: Partial<DecisionRecord> = {
      context: t(r.context), due: n(r.due), product: t(r.product), answer: r.answer ? parse(r.answer) as DecisionRecord['answer'] : undefined,
      changedAt: n(r.changed_at), answeredBy: t(r.answered_by), answeredAt: n(r.answered_at), cancelledBy: t(r.cancelled_by), cancelledAt: n(r.cancelled_at), cancelReason: t(r.cancel_reason),
    };
    for (const [k, x] of Object.entries(extra)) if (x !== undefined) (d as unknown as Record<string, unknown>)[k] = x;
    return d;
  }

  addDecision(d: DecisionInput): { decision: DecisionRecord; created: boolean } {
    return this.tx(() => {
      if (d.once) {
        const prev = this.get('SELECT * FROM decisions WHERE once = ?', `${d.workspace}\0${d.createdBy}\0${d.once}`);
        if (prev) return { decision: this.toDecision(prev), created: false };
      }
      const now = this.now();
      const r = this.run(`INSERT INTO decisions (workspace, once, title, question, context, options, allow_text, urgency, answerers, created_by, created, updated, due, tags, product, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      d.workspace, d.once ? `${d.workspace}\0${d.createdBy}\0${d.once}` : null, d.title, d.question, d.context ?? null, JSON.stringify(d.options), d.allowText ? 1 : 0,
      d.urgency, JSON.stringify(d.answerers), d.createdBy, now, Math.max(now, this.lastDecisionChange() + 1), d.due ?? null, JSON.stringify(d.tags), d.product ?? null);
      return { decision: this.toDecision(this.get('SELECT * FROM decisions WHERE id = ?', Number(r.lastInsertRowid))!), created: true };
    });
  }

  getDecision(id: number): DecisionRecord | undefined {
    const r = this.get('SELECT * FROM decisions WHERE id = ?', id);
    return r ? this.toDecision(r) : undefined;
  }

  listDecisions(filter: { workspace: string; status?: DecisionStatus; since?: number; createdBy?: string; limit?: number }): DecisionRecord[] {
    const where = ['workspace = ?'];
    const p: unknown[] = [filter.workspace];
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    if (filter.since !== undefined) { where.push('updated > ?'); p.push(filter.since); }
    if (filter.createdBy) { where.push('created_by = ?'); p.push(filter.createdBy); }
    p.push(Math.max(1, Math.min(filter.limit ?? 200, 1000)));
    return this.all(`SELECT * FROM decisions WHERE ${where.join(' AND ')} ORDER BY updated DESC, id DESC LIMIT ?`, ...p).map((r) => this.toDecision(r));
  }

  /** One outcome: checked against the status and the revision read, so two people at once never both win. */
  private decide(id: number, from: DecisionStatus[], f: (d: DecisionRecord, now: number, ev: DecisionEvent) => { status: DecisionStatus; set: Record<string, unknown>; ev: DecisionEvent }): DecisionRecord | undefined {
    return this.tx(() => {
      const d = this.getDecision(id);
      if (!d || !from.includes(d.status)) return undefined;
      const now = this.now();
      const r = f(d, now, { revision: d.revision + 1, action: 'answered', by: '', at: now });
      const set = { ...r.set, status: r.status, revision: d.revision + 1, history: JSON.stringify([...d.history, r.ev]), updated: Math.max(now, this.lastDecisionChange() + 1),
        // a change of an earlier outcome (not the first answer or cancel) is shown as "changed"
        ...(d.revision > 0 ? { changed_at: now } : {}) };
      const keys = Object.keys(set);
      const done = this.run(`UPDATE decisions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND revision = ?`, ...keys.map((k) => set[k as keyof typeof set] ?? null), id, d.revision);
      return Number(done.changes) ? this.getDecision(id) : undefined;
    });
  }

  answerDecision(id: number, a: { by: string; option?: string; text?: string }, o: { change?: boolean } = {}): DecisionRecord | undefined {
    const answer = { ...(a.option ? { option: a.option } : {}), ...(a.text ? { text: a.text } : {}) };
    return this.decide(id, [o.change ? 'answered' : 'open'], (_d, now, ev) => ({
      status: 'answered', set: { answer: JSON.stringify(answer), answered_by: a.by, answered_at: now, cancelled_by: null, cancelled_at: null, cancel_reason: null },
      ev: { ...ev, action: 'answered', by: a.by, ...answer },
    }));
  }

  cancelDecision(id: number, c: { by: string; reason?: string }): DecisionRecord | undefined {
    return this.decide(id, ['open'], (_d, now, ev) => ({
      status: 'cancelled', set: { cancelled_by: c.by, cancelled_at: now, cancel_reason: c.reason ?? null },
      ev: { ...ev, action: 'cancelled', by: c.by, ...(c.reason ? { reason: c.reason } : {}) },
    }));
  }

  reopenDecision(id: number, r: { by: string; reason: string }): DecisionRecord | undefined {
    return this.decide(id, ['answered', 'cancelled'], (_d, _now, ev) => ({
      status: 'open', set: { answer: null, answered_by: null, answered_at: null, cancelled_by: null, cancelled_at: null, cancel_reason: null },
      ev: { ...ev, action: 'reopened', by: r.by, reason: r.reason },
    }));
  }

  /** The newest `updated` of all decisions: a change is always later, so `since` never misses one made in the same ms. */
  private lastDecisionChange(): number {
    return Number((this.get('SELECT COALESCE(MAX(updated), 0) AS m FROM decisions') as Row).m);
  }

  // ---------------------------------------------------------------- the work board (SPEC §5.16)
  private toWork(r: Row): WorkItem {
    const w: WorkItem = {
      id: Number(r.id), workspace: String(r.workspace), title: String(r.title), links: parse(r.links) as WorkLink[], status: String(r.status) as WorkStatus,
      createdBy: String(r.created_by), created: Number(r.created), updated: Number(r.updated),
    };
    for (const [k, c] of [['kind', 'kind'], ['repo', 'repo'], ['product', 'product'], ['progress', 'progress'], ['key', 'once']] as const) {
      if (r[c] !== null && r[c] !== undefined) (w as unknown as Record<string, unknown>)[k] = k === 'key' ? onceText(r).split('\0').slice(2).join('\0') : String(r[c]);
    }
    for (const k of ['parent', 'decision', 'finished'] as const) if (r[k] !== null && r[k] !== undefined) w[k] = Number(r[k]);
    return w;
  }

  private workOnce(ws: string, by: string, key: string): string { return `${ws}\0${by}\0${key}`; }

  addWork(d: WorkInput): { item: WorkItem; created: boolean } {
    return this.tx(() => {
      if (d.key) {
        const prev = this.get(`SELECT ${WORK_COLS} FROM work_items WHERE once = ?`, this.workOnce(d.workspace, d.createdBy, d.key));
        if (prev) return { item: this.toWork(prev), created: false };
      }
      const now = this.now();
      const at = Math.max(now, this.lastWorkChange() + 1);
      const r = this.run(`INSERT INTO work_items (workspace, once, title, kind, repo, product, parent, links, status, progress, decision, created_by, created, updated, finished)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      d.workspace, d.key ? this.workOnce(d.workspace, d.createdBy, d.key) : null, d.title, d.kind ?? null, d.repo ?? null, d.product ?? null, d.parent ?? null,
      JSON.stringify(d.links), d.status, d.progress ?? null, d.decision ?? null, d.createdBy, now, at, WORK_FINISHED.includes(d.status) ? now : null);
      const id = Number(r.lastInsertRowid);
      this.run('INSERT INTO work_events (item, at, by, status, progress, links) VALUES (?, ?, ?, ?, ?, ?)', id, now, d.createdBy, d.status, d.progress ?? null, d.links.length ? JSON.stringify(d.links) : null);
      return { item: this.toWork(this.get(`SELECT ${WORK_COLS} FROM work_items WHERE id = ?`, id)!), created: true };
    });
  }

  getWork(id: number): WorkItem | undefined {
    const r = this.get(`SELECT ${WORK_COLS} FROM work_items WHERE id = ?`, id);
    return r ? this.toWork(r) : undefined;
  }

  findWork(workspace: string, createdBy: string, key: string): WorkItem | undefined {
    const r = this.get(`SELECT ${WORK_COLS} FROM work_items WHERE once = ?`, this.workOnce(workspace, createdBy, key));
    return r ? this.toWork(r) : undefined;
  }

  updateWork(id: number, u: WorkChange): WorkItem | undefined {
    return this.tx(() => {
      const cur = this.getWork(id);
      if (!cur) return undefined;
      const now = this.now();
      const status = u.status ?? cur.status;
      const links = u.links ? mergeLinks(cur.links, u.links) : cur.links;
      const finished = WORK_FINISHED.includes(status) ? (WORK_FINISHED.includes(cur.status) && cur.finished ? cur.finished : now) : null;
      const decision = u.decision === null ? null : u.decision ?? cur.decision ?? null;
      this.run('UPDATE work_items SET status = ?, progress = ?, links = ?, decision = ?, finished = ?, updated = ?, title = ? WHERE id = ?',
        status, u.progress ?? cur.progress ?? null, JSON.stringify(links), decision, finished, Math.max(now, this.lastWorkChange() + 1), u.title ?? cur.title, id);
      const added = u.links ? links.filter((l) => !cur.links.some((c) => c.url === l.url && c.label === l.label && c.kind === l.kind)) : [];
      this.run('INSERT INTO work_events (item, at, by, status, progress, links) VALUES (?, ?, ?, ?, ?, ?)', id, now, u.by,
        status !== cur.status ? status : null, u.progress ?? null, added.length ? JSON.stringify(added) : null);
      return this.getWork(id);
    });
  }

  listWork(filter: { workspace: string; statuses?: WorkStatus[]; product?: string; since?: number; createdBy?: string; limit?: number }): WorkItem[] {
    const where = ['workspace = ?'];
    const p: unknown[] = [filter.workspace];
    if (filter.statuses?.length) { where.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`); p.push(...filter.statuses); }
    if (filter.product) { where.push('product = ?'); p.push(filter.product); }
    if (filter.since !== undefined) { where.push('updated > ?'); p.push(filter.since); }
    if (filter.createdBy) { where.push('created_by = ?'); p.push(filter.createdBy); }
    p.push(Math.max(1, Math.min(filter.limit ?? 200, 1000)));
    return this.all(`SELECT ${WORK_COLS} FROM work_items WHERE ${where.join(' AND ')} ORDER BY updated DESC, id DESC LIMIT ?`, ...p).map((r) => this.toWork(r));
  }

  workHistory(id: number, limit = 200): WorkEvent[] {
    return this.all('SELECT * FROM (SELECT * FROM work_events WHERE item = ? ORDER BY id DESC LIMIT ?) ORDER BY id', id, Math.max(1, Math.min(limit, 1000))).map((r) => ({
      id: Number(r.id), at: Number(r.at), by: String(r.by),
      ...(r.status !== null && r.status !== undefined ? { status: String(r.status) as WorkStatus } : {}),
      ...(r.progress !== null && r.progress !== undefined ? { progress: String(r.progress) } : {}),
      ...(r.links ? { links: parse(r.links) as WorkLink[] } : {}),
    }));
  }

  appendWorkLog(item: number, lines: WorkLogInput[], cap: { lines: number; bytes: number }): { added: number; last: number; dropped: number } {
    return this.tx(() => {
      let last = 0;
      for (const l of lines) {
        const r = this.run('INSERT INTO work_log (item, at, stream, text, bytes) VALUES (?, ?, ?, ?, ?)', item, l.at, l.stream, l.text, Buffer.byteLength(l.text) + 16);
        last = Number(r.lastInsertRowid);
      }
      // rotation: the oldest lines go once the item holds more than its cap of lines or bytes
      let dropped = 0;
      const c = this.get('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM work_log WHERE item = ?', item) as Row;
      let n = Number(c.n), b = Number(c.b);
      if (n > cap.lines) {
        dropped += Number(this.run('DELETE FROM work_log WHERE item = ? AND id IN (SELECT id FROM work_log WHERE item = ? ORDER BY id LIMIT ?)', item, item, n - cap.lines).changes);
        const c2 = this.get('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM work_log WHERE item = ?', item) as Row;
        n = Number(c2.n); b = Number(c2.b);
      }
      if (b > cap.bytes) {
        // the newest lines that fit stay
        let keep = 0, from = 0;
        for (const r of this.all('SELECT id, bytes FROM work_log WHERE item = ? ORDER BY id DESC', item)) {
          if (keep + Number(r.bytes) > cap.bytes) break;
          keep += Number(r.bytes); from = Number(r.id);
        }
        dropped += Number(this.run('DELETE FROM work_log WHERE item = ? AND id < ?', item, from || last + 1).changes);
      }
      return { added: lines.length, last, dropped };
    });
  }

  workLog(item: number, o: { after?: number; limit?: number } = {}): { lines: WorkLogLine[]; first: number; last: number; total: number } {
    const limit = Math.max(1, Math.min(o.limit ?? 5000, 5000));
    const rows = o.after !== undefined
      ? this.all('SELECT * FROM work_log WHERE item = ? AND id > ? ORDER BY id LIMIT ?', item, o.after, limit)
      : this.all('SELECT * FROM (SELECT * FROM work_log WHERE item = ? ORDER BY id DESC LIMIT ?) ORDER BY id', item, limit);
    const c = this.get('SELECT COUNT(*) AS n, COALESCE(MIN(id), 0) AS f, COALESCE(MAX(id), 0) AS l FROM work_log WHERE item = ?', item) as Row;
    return { lines: rows.map((r) => this.toLogLine(r)), first: Number(c.f), last: Number(c.l), total: Number(c.n) };
  }

  addWorkMessage(item: number, by: string, text: string): WorkMessage {
    return this.tx(() => {
      const at = this.now();
      const r = this.run('INSERT INTO work_messages (item, at, by, text) VALUES (?, ?, ?, ?)', item, at, by, text);
      // in the item's history under the person's name; the item's own progress line stays the reporter's
      this.run('INSERT INTO work_events (item, at, by, status, progress, links) VALUES (?, ?, ?, NULL, ?, NULL)', item, at, by, `Message from ${by}: ${text}`);
      return { id: Number(r.lastInsertRowid), item, at, by, text };
    });
  }

  workMessages(item: number, since = 0, limit = 100): WorkMessage[] {
    return this.all('SELECT * FROM work_messages WHERE item = ? AND id > ? ORDER BY id LIMIT ?', item, since, Math.max(1, Math.min(limit, 500)))
      .map((r) => ({ id: Number(r.id), item: Number(r.item), at: Number(r.at), by: String(r.by), text: String(r.text) }));
  }

  workLogTail(item: number): WorkLogLine | undefined {
    const r = this.get('SELECT * FROM work_log WHERE item = ? ORDER BY id DESC LIMIT 1', item);
    return r ? this.toLogLine(r) : undefined;
  }

  workLogHeads(after: number): { item: number; seq: number }[] {
    return this.all('SELECT item, MAX(id) AS seq FROM work_log WHERE id > ? GROUP BY item', after).map((r) => ({ item: Number(r.item), seq: Number(r.seq) }));
  }

  lastWorkLogSeq(): number {
    return Number((this.get('SELECT COALESCE(MAX(id), 0) AS m FROM work_log') as Row).m);
  }

  private toLogLine(r: Row): WorkLogLine {
    return { seq: Number(r.id), at: Number(r.at), stream: String(r.stream) as WorkLogStream, text: String(r.text) };
  }

  private lastWorkChange(): number {
    return Number((this.get('SELECT COALESCE(MAX(updated), 0) AS m FROM work_items') as Row).m);
  }

  private toOutbox(r: Row): OutboxDraft {
    const opt = <T>(k: string, f: (x: SQLInputValue) => T) => (r[k] !== null && r[k] !== undefined ? f(r[k]!) : undefined);
    const sentAt = opt('sent_at', Number), sentBy = opt('sent_by', String), sentText = opt('sent_text', String), discardedBy = opt('discarded_by', String), error = opt('error', String);
    const task = opt('task', String), finding = opt('finding', Number);
    return {
      id: Number(r.id), workspace: String(r.workspace), once: String(r.once), target: String(r.target), where: parse(r.place) as OutboxDraft['where'],
      kind: String(r.kind) as OutboxDraft['kind'], ...(task !== undefined ? { task } : {}), ...(finding !== undefined ? { finding } : {}),
      facts: parse(r.facts) as Record<string, unknown>, text: String(r.text), lang: String(r.lang), versions: parse(r.versions) as OutboxDraft['versions'],
      source: String(r.source) as OutboxDraft['source'], status: String(r.status) as OutboxStatus, author: String(r.author), created: Number(r.created), updated: Number(r.updated),
      ...(sentAt !== undefined ? { sentAt } : {}), ...(sentBy !== undefined ? { sentBy } : {}), ...(sentText !== undefined ? { sentText } : {}),
      ...(discardedBy !== undefined ? { discardedBy } : {}), ...(error !== undefined ? { error } : {}),
    };
  }

  addOutbox(d: OutboxInput): { draft: OutboxDraft; created: boolean } {
    return this.tx(() => {
      const prev = this.get('SELECT * FROM outbox WHERE once = ?', d.once);
      if (prev) return { draft: this.toOutbox(prev), created: false };
      const now = this.now();
      const r = this.run(`INSERT INTO outbox (workspace, once, target, place, kind, task, finding, facts, text, lang, versions, source, status, author, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
      d.workspace, d.once, d.target, JSON.stringify(d.where), d.kind, d.task, d.finding, JSON.stringify(d.facts), d.text, d.lang,
      JSON.stringify([{ text: d.text, by: d.author, source: d.source, at: now }]), d.source, d.author, now, now);
      return { draft: this.toOutbox(this.get('SELECT * FROM outbox WHERE id = ?', Number(r.lastInsertRowid))!), created: true };
    });
  }

  getOutbox(id: number): OutboxDraft | undefined {
    const r = this.get('SELECT * FROM outbox WHERE id = ?', id);
    return r ? this.toOutbox(r) : undefined;
  }

  outboxByOnce(once: string): OutboxDraft | undefined {
    const r = this.get('SELECT * FROM outbox WHERE once = ?', once);
    return r ? this.toOutbox(r) : undefined;
  }

  listOutbox(filter: { workspace?: string; status?: OutboxStatus; task?: string } = {}): OutboxDraft[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    if (filter.task) { where.push('task = ?'); p.push(filter.task); }
    return this.all(`SELECT * FROM outbox ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...p).map((r) => this.toOutbox(r));
  }

  setOutboxText(id: number, t: Pick<OutboxDraft, 'text' | 'source' | 'versions'> & Partial<Pick<OutboxDraft, 'lang' | 'facts'>>): OutboxDraft | undefined {
    const r = this.run("UPDATE outbox SET text = ?, source = ?, versions = ?, lang = COALESCE(?, lang), facts = COALESCE(?, facts), updated = ? WHERE id = ? AND status = 'draft'",
      t.text, t.source, JSON.stringify(t.versions), t.lang, t.facts ? JSON.stringify(t.facts) : null, this.now(), id);
    return Number(r.changes) ? this.getOutbox(id) : undefined;
  }

  claimOutbox(id: number, staleMs = 10 * 60_000): boolean {
    const now = this.now();
    const r = this.run("UPDATE outbox SET status = 'sending', updated = ? WHERE id = ? AND (status = 'draft' OR (status = 'sending' AND updated < ?))", now, id, now - staleMs);
    return Number(r.changes) === 1;
  }

  settleOutbox(id: number, s: { status: 'sent'; by: string; text: string } | { status: 'draft'; error: string } | { status: 'discarded'; by: string }): OutboxDraft | undefined {
    const now = this.now();
    const r = s.status === 'sent'
      ? this.run("UPDATE outbox SET status = 'sent', sent_at = ?, sent_by = ?, sent_text = ?, error = NULL, updated = ? WHERE id = ? AND status = 'sending'", now, s.by, s.text, now, id)
      : s.status === 'draft'
        ? this.run("UPDATE outbox SET status = 'draft', error = ?, updated = ? WHERE id = ? AND status = 'sending'", s.error.slice(0, 500), now, id)
        : this.run("UPDATE outbox SET status = 'discarded', discarded_by = ?, updated = ? WHERE id = ? AND status = 'draft'", s.by, now, id);
    return Number(r.changes) ? this.getOutbox(id) : undefined;
  }

  getAsk(id: number): Ask | undefined {
    const r = this.get('SELECT * FROM asks WHERE id = ?', id);
    return r ? this.toAsk(r) : undefined;
  }

  addAsk(a: { workspace: string; channel: string; thread: string; ts: string; user: string; groups: string[]; text: string; link?: string }): { ask: Ask; created: boolean } {
    return this.tx(() => {
      const now = this.now();
      const prev = this.get('SELECT * FROM asks WHERE workspace = ? AND channel = ? AND thread = ?', a.workspace, a.channel, a.thread);
      if (prev) {
        this.run('UPDATE asks SET messages = messages + 1, updated = ? WHERE id = ?', now, Number(prev.id));
        return { ask: this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', Number(prev.id))!), created: false };
      }
      const r = this.run('INSERT INTO asks (workspace, channel, thread, ts, user, groups, text, link, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        a.workspace, a.channel, a.thread, a.ts, a.user, JSON.stringify(a.groups), a.text, a.link, now, now);
      return { ask: this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', Number(r.lastInsertRowid))!), created: true };
    });
  }

  listAsks(filter: { workspace?: string; status?: AskStatus } = {}): Ask[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (filter.workspace) { where.push('workspace = ?'); p.push(filter.workspace); }
    if (filter.status) { where.push('status = ?'); p.push(filter.status); }
    return this.all(`SELECT * FROM asks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...p).map((r) => this.toAsk(r));
  }

  /** Close an open ask once: a ticket was made, a reply was posted, or it is not ours. */
  closeAsk(id: number, status: Exclude<AskStatus, 'open'>, ticket?: string): Ask | undefined {
    const r = this.run("UPDATE asks SET status = ?, ticket = ?, updated = ? WHERE id = ? AND status = 'open'", status, ticket, this.now(), id);
    if (Number(r.changes) !== 1) return undefined;
    return this.toAsk(this.get('SELECT * FROM asks WHERE id = ?', id)!);
  }

  // ------------------------------------------------------------------ worker sessions (SPEC §5.13)
  appendSession(e: SessionEventInput, o: { maxBytes?: number } = {}): SessionEvent {
    const max = o.maxBytes ?? 5 * 1024 * 1024;
    const out = this.tx(() => {
      const now = this.now();
      const bytes = Buffer.byteLength(e.text);
      const cur = this.get('SELECT steps FROM sessions WHERE task = ?', e.task);
      if (!cur) {
        this.run('INSERT INTO sessions (task, workspace, started, updated) VALUES (?, ?, ?, ?)', e.task, e.workspace, now, now);
      }
      const r = this.run('INSERT INTO session_events (task, at, step, kind, stream, ref, text, data, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        e.task, now, e.step, e.kind, e.stream, e.ref, e.text, json(e.data), bytes);
      const seq = Number(r.lastInsertRowid);
      const d = e.data ?? {};
      let steps: string[] = cur ? (parse(cur.steps) as string[]) : [];
      const starts = e.kind === 'step' && d.phase === 'start' && !!e.step;
      if (starts && !steps.includes(e.step!)) steps = [...steps, e.step!];
      const failed = e.kind === 'exit' && (d.code !== 0 || d.timedOut === true) ? 1 : 0;
      // a step that starts (a retry, a resume) or a new worker opens an ended session again; late output of a stopped one does not
      const reopen = starts || e.kind === 'worker' ? 1 : 0;
      this.run(`UPDATE sessions SET updated = ?, ended = CASE WHEN ? THEN NULL ELSE ended END, outcome = CASE WHEN ? THEN NULL ELSE outcome END, events = events + 1, bytes = bytes + ?, steps = ?,
        commands = commands + ?, failed = failed + ?, worker = COALESCE(?, worker), step = COALESCE(?, step), agent = CASE WHEN ? THEN ? ELSE agent END,
        model = CASE WHEN ? THEN ? ELSE model END WHERE task = ?`,
        now, reopen, reopen, bytes, JSON.stringify(steps), e.kind === 'cmd' ? 1 : 0, failed, e.kind === 'worker' ? e.text : null, starts ? e.step : null,
        starts ? 1 : 0, typeof d.agent === 'string' ? d.agent : null, starts ? 1 : 0, typeof d.model === 'string' ? d.model : null, e.task);
      // over the limit: the oldest output chunks lose their text; commands, exit codes and the rest are never dropped
      let total = Number(this.get('SELECT bytes FROM sessions WHERE task = ?', e.task)!.bytes);
      if (total > max) {
        let freed = 0;
        for (const x of this.all("SELECT seq, bytes FROM session_events WHERE task = ? AND kind = 'out' AND trimmed IS NULL AND bytes > 0 ORDER BY seq LIMIT 1000", e.task)) {
          if (total - freed <= max) break;
          this.run("UPDATE session_events SET text = '', trimmed = bytes, bytes = 0 WHERE seq = ?", x.seq);
          freed += Number(x.bytes);
        }
        if (freed) this.run('UPDATE sessions SET bytes = bytes - ?, trimmed = trimmed + ? WHERE task = ?', freed, freed, e.task);
        total -= freed;
      }
      const row = this.get('SELECT * FROM session_events WHERE seq = ?', seq)!;
      return this.sessionEvent(row);
    });
    // the event goes into the store's chain now, while it has its text (old output is trimmed later)
    if (this.mirror?.live('sessions')) this.mirror.drain();
    return out;
  }

  private sessionEvent(r: Row): SessionEvent {
    return {
      seq: Number(r.seq), task: String(r.task), at: Number(r.at), kind: String(r.kind) as SessionEvent['kind'], text: String(r.text),
      ...(r.step !== null ? { step: String(r.step) } : {}), ...(r.stream !== null ? { stream: String(r.stream) as 'stdout' | 'stderr' } : {}),
      ...(r.ref !== null ? { ref: Number(r.ref) } : {}), ...(r.data !== null ? { data: parse(r.data) as Record<string, unknown> } : {}),
      ...(r.trimmed !== null ? { trimmed: Number(r.trimmed) } : {}),
    };
  }

  private sessionSummary(r: Row): SessionSummary {
    return {
      task: String(r.task), workspace: String(r.workspace), started: Number(r.started), updated: Number(r.updated),
      ...(r.ended !== null ? { ended: Number(r.ended) } : {}), ...(r.outcome !== null ? { outcome: String(r.outcome) } : {}),
      ...(r.worker !== null ? { worker: String(r.worker) } : {}), steps: parse(r.steps) as string[],
      ...(r.step !== null ? { step: String(r.step) } : {}), ...(r.agent !== null ? { agent: String(r.agent) } : {}), ...(r.model !== null ? { model: String(r.model) } : {}),
      events: Number(r.events), bytes: Number(r.bytes), trimmed: Number(r.trimmed), commands: Number(r.commands), failed: Number(r.failed),
    };
  }

  endSession(task: string, outcome: string): void {
    this.run('UPDATE sessions SET ended = ?, outcome = ? WHERE task = ? AND ended IS NULL', this.now(), outcome.slice(0, 500), task);
  }

  getSession(task: string): SessionSummary | undefined {
    const r = this.get('SELECT * FROM sessions WHERE task = ?', task);
    return r ? this.sessionSummary(r) : undefined;
  }

  listSessions(f: { workspace: string; running?: boolean; limit?: number; before?: number }): SessionSummary[] {
    const where = ['workspace = ?'];
    const p: unknown[] = [f.workspace];
    if (f.running === true) where.push('ended IS NULL');
    if (f.running === false) where.push('ended IS NOT NULL');
    if (f.before !== undefined) { where.push('updated < ?'); p.push(f.before); }
    p.push(Math.max(1, Math.min(f.limit ?? 100, 1000)));
    return this.all(`SELECT * FROM sessions WHERE ${where.join(' AND ')} ORDER BY updated DESC LIMIT ?`, ...p).map((r) => this.sessionSummary(r));
  }

  sessionEvents(task: string, o: { after?: number; limit?: number; step?: string } = {}): SessionEvent[] {
    const limit = Math.max(1, Math.min(o.limit ?? 2000, 10_000));
    const after = o.after ?? 0;
    const sqlite = () => (o.step !== undefined
      ? this.all('SELECT * FROM session_events WHERE task = ? AND seq > ? AND step = ? ORDER BY seq LIMIT ?', task, after, o.step, limit)
      : this.all('SELECT * FROM session_events WHERE task = ? AND seq > ? ORDER BY seq LIMIT ?', task, after, limit)).map((r) => this.sessionEvent(r));
    const m = this.mirror;
    if (!m?.liveRead('sessions')) return sqlite();
    return m.serve('sessions', 'session-events', `${task}@${after}${o.step !== undefined ? `/${o.step}` : ''}`, sqlite, () => m.sessionEventRows(task, after, limit, o.step).map((r) => this.sessionEvent(r)));
  }

  sessionHeads(after: number): { task: string; seq: number }[] {
    const sqlite = () => this.all('SELECT task, MAX(seq) AS seq FROM session_events WHERE seq > ? GROUP BY task ORDER BY task LIMIT 500', after).map((r) => ({ task: String(r.task), seq: Number(r.seq) }));
    const m = this.mirror;
    if (!m?.liveRead('sessions')) return sqlite();
    return m.serve('sessions', 'session-heads', String(after), sqlite, () => m.sessionHeadRows(after));
  }

  lastSessionSeq(): number {
    const sqlite = () => Number(this.get('SELECT MAX(seq) AS seq FROM session_events')?.seq ?? 0);
    const m = this.mirror;
    if (!m?.liveRead('sessions')) return sqlite();
    return m.serve('sessions', 'session-last', '', sqlite, () => m.sessionLastSeq());
  }

  sweepSessions(before: number, staleBefore?: number): number {
    return this.tx(() => {
      const gone = this.all('SELECT task FROM sessions WHERE (ended IS NOT NULL AND ended < ?) OR (ended IS NULL AND updated < ?)', before, staleBefore ?? -1).map((r) => String(r.task));
      for (const t of gone) {
        this.run('DELETE FROM session_events WHERE task = ?', t);
        this.run('DELETE FROM sessions WHERE task = ?', t);
      }
      return gone.length;
    });
  }

  // ------------------------------------------------------------------ housekeeping
  addPollerRun(r: PollerRunInput): void {
    const at = r.at ?? this.now();
    const day = new Date(at).toISOString().slice(0, 10);
    const [read, byCode, byModel] = [r.read ?? 0, r.byCode ?? 0, r.byModel ?? 0].map((x) => Math.max(0, Math.round(x)));
    const runs = r.count === false ? 0 : 1;
    const error = r.ok ? null : (r.error ?? 'failed').slice(0, 500);
    this.tx(() => {
      this.run(`INSERT INTO poller_day (component, day, runs, errors, read, by_code, by_model, last_at, last_ok, last_error, last_read)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (component, day) DO UPDATE SET runs = runs + excluded.runs, errors = errors + excluded.errors, read = read + excluded.read,
          by_code = by_code + excluded.by_code, by_model = by_model + excluded.by_model,
          last_at = excluded.last_at, last_ok = excluded.last_ok, last_error = excluded.last_error, last_read = excluded.last_read`,
      r.component, day, runs, r.ok ? 0 : 1, read, byCode, byModel, at, r.ok ? 1 : 0, error, read);
      this.run(`INSERT INTO poller_hour (component, hour, runs, errors, read, by_code, by_model) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (component, hour) DO UPDATE SET runs = runs + excluded.runs, errors = errors + excluded.errors, read = read + excluded.read,
          by_code = by_code + excluded.by_code, by_model = by_model + excluded.by_model`,
      r.component, at - (at % HOUR), runs, r.ok ? 0 : 1, read, byCode, byModel);
      this.run('INSERT INTO poller_run (component, at, ms, ok, error, read, by_code, by_model, run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        r.component, at, r.ms === undefined ? null : Math.max(0, Math.round(r.ms)), r.ok ? 1 : 0, error, read, byCode, byModel, runs);
      // a ring of the last POLLER_RUNS per component: one indexed look, a delete only when it overflows
      const cut = this.get('SELECT id FROM poller_run WHERE component = ? ORDER BY id DESC LIMIT 1 OFFSET ?', r.component, POLLER_RUNS);
      if (cut) this.run('DELETE FROM poller_run WHERE component = ? AND id <= ?', r.component, cut.id);
    });
  }

  pollerSeries(o: { from: number; step: 'hour' | 'day'; component?: string }): PollerBucket[] {
    const one = o.component !== undefined;
    const from: string | number = o.step === 'hour' ? o.from - (o.from % HOUR) : new Date(o.from).toISOString().slice(0, 10);
    const out = (rows: Row[]) => rows.map((x) => ({
      component: String(x.component), at: o.step === 'hour' ? Number(x.hour) : Date.parse(`${String(x.day)}T00:00:00Z`),
      runs: Number(x.runs), errors: Number(x.errors), read: Number(x.read), byCode: Number(x.by_code), byModel: Number(x.by_model),
    }));
    const sqlite = () => out(o.step === 'hour'
      ? this.all(`SELECT * FROM poller_hour WHERE hour >= ?${one ? ' AND component = ?' : ''} ORDER BY hour, component`, from, ...(one ? [o.component!] : []))
      : this.all(`SELECT * FROM poller_day WHERE day >= ?${one ? ' AND component = ?' : ''} ORDER BY day, component`, from, ...(one ? [o.component!] : [])));
    const m = this.mirror;
    if (!m?.liveRead('pollers')) return sqlite();
    return m.serve('pollers', `poller-${o.step}s`, `${o.component ?? '*'}@${from}`, sqlite, () => out(m.pollerKeyRows(o.step, from, o.component)));
  }

  pollerRuns(component: string, limit = POLLER_RUNS): PollerRunRow[] {
    const n = Math.min(limit, POLLER_RUNS);
    const out = (rows: Row[]) => rows.map((x) => ({
      at: Number(x.at), ...(x.ms === null ? {} : { ms: Number(x.ms) }), ok: Number(x.ok) === 1, ...(x.error ? { error: String(x.error) } : {}),
      read: Number(x.read), byCode: Number(x.by_code), byModel: Number(x.by_model), run: Number(x.run) === 1,
    }));
    const sqlite = () => out(this.all('SELECT * FROM poller_run WHERE component = ? ORDER BY id DESC LIMIT ?', component, n));
    const m = this.mirror;
    if (!m?.liveRead('pollers')) return sqlite();
    return m.serve('pollers', 'poller-runs', component, sqlite, () => out(m.pollerRunRows(component, n)));
  }

  pollerStats(day: string): PollerStats[] {
    // the newest day of each component (by its last run), with today's counts; sorted by component
    const out = (todayRows: Row[], all: Row[]) => {
      const today = new Map(todayRows.map((x) => [String(x.component), x]));
      const last = new Map<string, Row>();
      for (const x of all) { const c = String(x.component); const l = last.get(c); if (!l || Number(x.last_at) > Number(l.last_at) || (Number(x.last_at) === Number(l.last_at) && String(x.day) > String(l.day))) last.set(c, x); }
      return [...last.keys()].sort().map((c) => {
        const l = last.get(c)!;
        const t = today.get(c);
        return {
          component: c,
          today: { runs: Number(t?.runs ?? 0), errors: Number(t?.errors ?? 0), read: Number(t?.read ?? 0), byCode: Number(t?.by_code ?? 0), byModel: Number(t?.by_model ?? 0) },
          last: { at: Number(l.last_at), ok: Number(l.last_ok) === 1, read: Number(l.last_read), ...(l.last_error ? { error: String(l.last_error) } : {}) },
        };
      });
    };
    const sqlite = () => out(this.all('SELECT * FROM poller_day WHERE day = ?', day),
      this.all('SELECT p.* FROM poller_day p JOIN (SELECT component, MAX(last_at) AS m FROM poller_day GROUP BY component) q ON p.component = q.component AND p.last_at = q.m'));
    const m = this.mirror;
    if (!m?.liveRead('pollers')) return sqlite();
    return m.serve('pollers', 'poller-stats', day, sqlite, () => out(m.pollerDayRows(day), m.pollerLastRows()));
  }

  sweep(): number {
    const now = this.now();
    return this.tx(() => {
      let n = 0;
      n += Number(this.run('DELETE FROM poller_day WHERE day < ?', new Date(now - 90 * 86_400_000).toISOString().slice(0, 10)).changes);
      n += Number(this.run('DELETE FROM poller_hour WHERE hour < ?', now - 7 * 86_400_000).changes);
      // the run ring of a component that is gone (a deleted intake) goes with its last week of hours
      n += Number(this.run('DELETE FROM poller_run WHERE at < ? AND component NOT IN (SELECT DISTINCT component FROM poller_hour)', now - 7 * 86_400_000).changes);
      n += Number(this.run('DELETE FROM seen WHERE expires <= ?', now).changes);
      n += Number(this.run('DELETE FROM once_post WHERE expires <= ?', now).changes);
      // a claimed step is never swept, whatever its age: that is someone's running W0/W1 work
      n += Number(this.run(`DELETE FROM once_step WHERE expires <= ? AND state <> 'claimed'`, now).changes);
      n += Number(this.run('DELETE FROM checkpoints WHERE expires IS NOT NULL AND expires <= ?', now).changes);
      // the log of a work item stays 30 days after the item ended
      n += Number(this.run('DELETE FROM work_log WHERE item IN (SELECT id FROM work_items WHERE finished IS NOT NULL AND finished < ?)', now - 30 * 86_400_000).changes);
      return n;
    });
  }

  backup(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    this.db.prepare('VACUUM INTO ?').run(path);
  }

  close(): void {
    this.kurwa?.kv.close();
    this.kurwa = undefined;
    if (this.mirror) { unregisterRowsHost(dirKey(this.path), this.mirror); this.mirror.close(); this.mirror.kv.close(); this.mirror = undefined; }
    this.db.close();
  }
}

/** The schema version this build writes into a state file (`PRAGMA user_version`). */
export const STATE_SCHEMA = MIGRATIONS.length;
/** The user_version before task_times came (SPEC §5.10.18): a test sets a file back there to see the fill from the audit. */
export const TASK_TIMES_FROM = MIGRATIONS.indexOf(addTaskTimes);

/** The refusal when a file was written by a newer build. */
export function newerSchema(path: string, what: string, found: number, known: number): string {
  return `${path} was written by a newer version of devops-operator (${what} schema ${found}; this build knows up to ${known}). ` +
    'Downgrades are not supported: run the newer image again, or restore a backup taken with this version (dop admin restore).';
}

/** Open the state file of one workspace: `<dataDir>/<workspace>/state.db` (SPEC §5.7.1). */
export function openWorkspaceState(dataDir: string, workspace: string, opts?: SqliteOptions): SqliteStateStore {
  if (!/^[a-z0-9-]+$/.test(workspace)) throw new StateError(`bad workspace name "${workspace}"`, 'invalid');
  return new SqliteStateStore(`${dataDir}/${workspace}/state.db`, opts);
}
