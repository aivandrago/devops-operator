# ADR 0001: the store cluster as the record, SQLite off

Status: done. SQLite is removed (owner, 2026-12-30: the embedded store is the default, no migration, old installs start
empty). §2.2's double write, §2.4, §3 and the SQLite rows of §2.1 are history: none of their switches and commands exist
any more. What holds now: the record on the embedded store or the cluster (§2.3), backups (§2.5), schema upgrades (§2.6).

Accepted (owner, 2026-12-26; backups to an
S3-compatible object storage are a condition). Phases P1 (rows parts) built; P2 (record mode) designed here and built
area by area; P3 (backups) in the deployment kit.

## 1. Context

dop keeps its state in two SQLite files per profile (`state.db`: 61 tables; `config.db`: versions, meta,
connections, people, people_invites) and a few JSON files beside them (API, MCP, poller and source tokens, people
before the people table, preferences, the profile registry). Since §5.7.4 a KurwaDB cluster (three replicas, Raft,
mutual TLS, a client token, a fenced writer lease per profile) is written beside SQLite for seven parts (knowledge,
spend, audit, pollers, fleet, dedup; sessions off), and six of them are read from it. Everything else lives in
SQLite only, and SQLite is the record for all of it: a lost volume loses the profile.

The goal: the cluster is the only record. SQLite is not opened on the request path and, in the record mode, not at
all; it stays as a tool (`dop admin store export-sqlite`, an optional nightly export, off by default) for a rollback
and for reading a profile offline.

## 2. Decision

### 2.1 Modes

| `DOP_STORE` | Record | SQLite |
|---|---|---|
| unset | SQLite | the record |
| `kurwa-dual`, `kurwa-cluster-dual` | SQLite | the record; the store (embedded / cluster) a mirror compared side by side (parts, §5.7.4) |
| `kurwa` | the store cluster | not opened |
| `kurwa-embedded` | the embedded store (`<profile>/kurwa`, a laptop) | not opened |

`DOP_STORE=kurwa` used to name phase 1's knowledge-only adapter (never live); that meaning is retired: the record
mode replaces it, `kurwa-embedded` is its one-machine form.

### 2.2 One layout from the mirror to the record (P1)

Two new parts of the double write keep *every* table, not an area each: `rows` (state.db) and `config` (config.db),
named in `DOP_STORE_DUAL` as the others (`…,rows,config`). One collection per table, one record per row:

- collection `<profile>.row.t.<table>` (config: `<profile>.cfg.t.<table>`); the schema (every CREATE statement and
  `user_version`) in `<profile>.row.m` record 1, the outbox mark in record 2;
- record id: the row's INTEGER PRIMARY KEY; any other key (text, composite, WITHOUT ROWID): 52 bits of the SHA-256
  of the key as canonical JSON (a collision shows as a count that differs in every verify, never silently);
- body: the row as canonical JSON, every value typed exactly (text read as bytes, so a NUL in a text is kept;
  blobs `{"$b": base64}`; a whole REAL `{"$r": n}`); bodies on disk (`coldBodies`) where the store module has it;
- FTS5 tables are not kept: their rows are made again from the tables they index (`knowledge_facts`,
  `knowledge_chunks`, whose writers keep them equal) — in the record mode the store's own text index takes their
  place (§2.4).

These records are the record of P2: switching to it needs no second migration, only a last verify.

Following: SQLite triggers on every kept table write the key of each changed row into `rec_outbox` in the writing
transaction (whoever writes the file); core applies the outbox after its own transactions and every 30 s, each key's
row as it is now (put) or gone (delete), with the outbox id reached, in store transactions of at most 500
operations. Idempotent by construction: a row is written as it is, not as it changed. A table made later (another
build's migration, a store opened later) changes `PRAGMA schema_version`: the part copies again.

Compared side by side: every row at the copy and at every start; every 5 minutes three random rows of every table;
`dop admin store verify-rows` on demand. Differences are counted in Health (`store.rows[]`). There is no read switch
per table for these parts: their reads move with the record mode (§2.3); the gate is a clean verify.

### 2.3 The record mode (P2)

A `RecordStateStore` implements `StateStore`, the knowledge store and the config, people and connection stores on
the store's API alone (`txn` with conditions, unique keys, ordered indexes, sequences, counters, chains, key sets,
leases) over the rows layout of §2.2. `node:sqlite` is not imported in this mode (a test loads the module graph and
fails if it is).

- **One writer per profile.** At open core takes the profile's writer lease (`<profile>.mirror.writer`, as today)
  and waits for it up to its time to live; every write is fenced by it. A second core, or a CLI command while `serve`
  runs, opens read only (its writes are refused with who holds the lease).
- **Every state change is one transaction.** Each `StateStore` method that writes builds all of its puts, deletes,
  counter adds and conditions and sends them as one fenced `txn`: all or none, committed by a quorum before the call
  returns. What SQLite's transactions decided by reading first is decided by conditions on what was read:
  - read-modify-write (claimStep's fence, renew/complete, finding upserts and status steps, decisions' revisions,
    outbox claim/settle, watches, asks, leases): `{coll, id, version}` of every record read; a changed version fails
    the transaction (`cond`) and the method reads again and retries (at most 5 times, then `conflict`);
  - inserts that must be unique (`once`, `(workspace, key)`, `(workspace, channel, thread)`, `once_post`,
    `chat_about (workspace, by, context)`): a unique key in the collection's schema or `{absent: true}` on the
    hashed id; the loser gets the winner's record, as `INSERT … ON CONFLICT` gave it;
  - integer primary keys: a sequence per table (`<profile>.row.seq.<table>`), started at the copy from the largest
    id, taken inside the same transaction (`idFrom`);
  - spend and quota: counters (micro-dollars, micro-tokens) with a limit, as the spend part keeps them today;
  - audit: the row (with dop's own `prev`/`hash`) and the chain row in one transaction; the chain's head is the
    condition, so two writers can never fork it;
  - the effect ledger (`seen`, `once_post`, `deny`): key sets with their expiry (part dedup).
- **Reads** use the collections' ordered indexes (the SQLite indexes declared as schema indexes, a store migration
  per collection) and `listIndexJson`. The one writer keeps a write-through cache of the small tables it reads on
  every request (tasks, plans, steps, approvals, decisions, work items, findings and their links/mutes, chat_about,
  leases, watches, asks, config versions, people): loaded at open, changed only after its transaction committed, so
  it is never ahead of the record and never stale (there is no other writer). Large and append-only tables (audit,
  session events, work log, chat, seen, poller runs, machine events, chunks) are read from the cluster by index.
- **Text search** (knowledge facts and chunks): the store's text index with FTS5's own tokens (`terms`, the
  tokenizer of state.db's FTS tables: recall@10 0.997 against FTS5 on the real copy, KurwaDB #9/#11) and vectors
  where the embedding model is loaded, as the knowledge part reads today.
- **Fail closed.** The cluster away: every write fails with `io` (dop's API answers 503, W0/W1 steps stop, the UI
  says why), reads go on from the cache and fail for the rest. A transaction whose outcome is unknown (a timeout) is
  read back before anything else is written. No SQLite fallback exists in this mode.
- **Files.** The JSON files of a profile (tokens, users, preferences) become whole-file records
  (`<profile>.file.<name>`, replaced in one fenced write) behind one small interface; the data volume then holds
  nothing that is not a cache.

### 2.4 What SQLite still is

- `dop admin store export-sqlite <profile> --out <file> [--part rows|config]`: the file made from the record alone
  (schema as kept, every row, the FTS5 rows made again, `user_version`), written beside and renamed when complete,
  then verified row by row against the record. It works in every mode, with no lease (read only).
- `DOP_STORE_EXPORT=nightly` (off by default): the same at 02:30 UTC into `<profile>/export/state.db` and
  `config.db`, the previous one kept. For a rollback and for offline reading only; never opened by core.

### 2.5 Backups (P3) are a condition of the record mode

The record mode refuses to start (Health red, the reason named) unless the cluster reports a successful backup
younger than the bad threshold (`clusterStatus().lastBackup`), or `DOP_STORE_RECORD_NO_BACKUP=accept` is set on
purpose. The cluster is backed up once a day; the thresholds follow its period (`DOP_STORE_BACKUP_PERIOD_MS`, a day by
default; it was an hour before the backup became daily):

| Age of the newest good backup | Health, the store's card and page | The bell | A writer starting |
|---|---|---|---|
| up to warn (`DOP_STORE_BACKUP_WARN_HOURS`, default one period + 2 h = 26 h) | fresh, with the next one expected (last good + one period) | nothing | starts |
| up to bad (`DOP_STORE_BACKUP_BAD_HOURS`, default two periods + 2 h = 50 h, never below warn) | late (amber, degraded) | a warning | starts, says so in the log |
| older, or none | too old (red, degraded) | high | refuses |
 Either kind of backup counts: the cluster's own
schedule (`--backup-every`, to S3 or a directory), or one taken outside it — an operator's job that runs
`kurwa-server backup` on a replica and copies the result elsewhere — and records it with
`kurwa-server backup-mark --ok --at <unix s> --target <where> [--bytes N]` (command version 3). A failed attempt
(`--failed`) does not hide the last good one: the gate reads `lastOkAt`. The kit's README, "Backups",
has the encrypted schedule and the restore drill.

**The embedded store** (`kurwa-embedded`) is backed up by core itself: with `DOP_BACKUP_DIR` it makes
`dop admin backup` in a process of its own when the last good one is a day old (looked at every ten minutes: a laptop
sleeps), keeps the newest seven (`DOP_BACKUP_KEEP`) and writes how it went to `last.json` there. Health and the bell use
the thresholds above, but a writer always starts: after a week off, a dop that refused to start could not make the
backup it is missing. Without `DOP_BACKUP_DIR` a dop with `DOP_STORE` unset starts and Health says there is no backup;
with `kurwa-embedded` written out it starts only with `accept`. The copy is made by the store module
(`Store.backup`): one moment of the store beside its writer, opened and every chain verified.

Beside an old `state.db` and no store, `kurwa-embedded` starts empty, says so once and leaves the file (nothing is
moved: owner, 2026-12-30).

### 2.6 Schema upgrades inside the store

A build with a newer schema upgrades the record at its start, with no SQLite (`record-upgrade.ts`). Added tables and
columns leave the rows as they are: a column a row does not have reads as its default. Everything else, and every
row to fill, is the work of a step in `RECORD_STEPS`. **Each new version of `record-schema.ts` needs its step there**, also
one with nothing to do: a test fails without it, and a build without it refuses the record and changes nothing.

- The schema record is written last: a process stopped on the way does the upgrade again, so a step run twice gives
  the same.
- The embedded store is copied before (`<profile>-before-schema-<N>-<time>` in `DOP_BACKUP_DIR`, else in the profile's
  folder); a failed copy stops the upgrade. The cluster has its own backups: take one before an update with a new schema.
- **There is no way back by starting the older build**: it refuses a newer record.
  The way back is the copy, or the cluster's backup. An update that rolls itself back must know this.

## 3. Switch, verify, rollback

1. **P1 live.** `DOP_STORE_DUAL=…,rows,config` on the release that has it. Health shows `rows`/`config`: copied,
   backlog ~0, verify ok, sample diffs 0. At least 24 hours clean (the owner did not want the week of the read flip).
2. **Backups live** (§2.5): the first backup made, one drill passed.
3. **Last verify.** Stop core (scale to 0). `dop admin store verify-rows <profile>` for every profile (no writer:
   applies the outbox first, then every row); 0 differences. `dop admin store export-sqlite` once, kept beside the
   files as the rollback point; the SQLite files renamed `*.before-record.db`.
4. **Switch.** `DOP_STORE=kurwa` (`DOP_STORE_DUAL`, `DOP_STORE_READ` are ignored in this mode and dropped from the
   kit), start core. It takes the lease, checks the backup, loads its caches, serves.
5. **Rollback.** Stop core; `dop admin store export-sqlite` for every profile into `state.db` / `config.db` (or the
   files of step 3 if nothing was written since); `DOP_STORE=kurwa-cluster-dual` with the parts as before; start.
   The mirror finds its copy tokens and verifies (or copies again).

## 4. Consequences

- One copy of the state is a quorum of three replicas on separate volumes; with replicas on separate nodes the
  loss of a node loses nothing. Today all replicas run on one node: they protect from a crash and a bad volume, not
  from the node's loss — that is what the off-site backups are for.
- Every write costs a quorum round trip (measured on the 3-replica k3d cluster: add p99 1.9 ms) instead of an fsync
  (SQLite `FULL`: ~1–5 ms): no slower for dop's few writes per step.
- Core's memory: the caches of the small tables (a few MB at today's size) instead of SQLite's page cache.
- The replicas hold every row: sizing by the chart rule (1.8 × the snapshot) with the rows parts' bodies on disk.

## 5. Status of the phases

- P1 rows + config parts, `export-sqlite`, `verify-rows`: built (this ADR's first PR).
- P2 record mode: built. Every `StateStore` method, knowledge, config, people and connections natively on the
  record; the contract suite runs on the embedded store and on three `kurwa-server` processes, with the leader
  killed during writes; the same calls on SQLite and on the record leave identical rows, and `export-sqlite` gives
  them back. SQLite is not loaded in the record mode.
- P3: kit files proposed, applied by the coordinator.
