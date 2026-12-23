# Core profile, December 2026

What core spends its CPU, memory and time on with a real profile's data, and what was changed. Measured first, then
fixed; every number below comes from the harness in `bench/core-profile/` and can be produced again.

## How it was measured

- **Data**: a copy of a live profile's `state.db` (about 14 MB: 7 500 audit rows, 28 tasks, 41 findings, 570 knowledge
  chunks, 29 000 `seen` rows) and its `config.db`, taken from a pre-deploy backup copy (never the live files). The store
  key was not copied, so stored credentials do not open: nothing can sign in anywhere.
- **Isolation**: core in a container with `--network none` (loopback only), the same limits as the live pod (1 CPU,
  768 MiB), low CPU weight on a shared build host (so absolute numbers are pessimistic; before and after ran under the
  same conditions). Model: the scripted test fixture `scripted:` (no model call). `DOP_CLOUD_POLLER=off`. `DOP_POLLERS=external` with three fake
  poller pods that only send heartbeats (`pods.mjs`), so core runs no poller itself, as on the cluster.
- **Traffic** (`load.mjs`): 5 requests a second for 5 minutes, a weighted mix of the dashboard's calls with the weights
  of 36 hours of the live access log (`/api/profiles` 110, `/api/fleet` 34, `/api/inbox` 34, `/api/pollers` 26, …), plus
  the views asked for by name (Knowledge map, Ward and FinOps dashboards, chat with a POST now and then, the audit tail).
- **×10**: `times10.mjs` copies every row of every table ten times (keys suffixed, ids shifted, the audit chain
  appended and re-hashed so it still verifies): 75 000 audit rows, 280 tasks, 410 findings, 290 000 `seen` rows.
- **Probes**: `node --cpu-prof --heap-prof`, a heap snapshot at the end (SIGUSR2), and `probe.mjs` preloaded: RSS, heap
  and event-loop delay (`monitorEventLoopDelay`, 10 ms resolution) every 5 s; startup = process start to the first
  200 of `/api/me`. `analyze.mjs` turns a run into the tables below.

Run it: `bench/core-profile/run.sh <name> x1|x10 <idle-min> <load-min> <image> <dir with state.db, config.db,
profiles.json, agents/>`, then `node analyze.mjs /root/dop-perf/<name>/prof`.

## Summary

| | before (main 08614fe) | after (this change, without the index) |
|---|---:|---:|
| live size: busy CPU in 5 min at 5 req/s | 73.8 s (25 % of 1 CPU) | 18.0 s (6 %), 1.7 s of it the final heap snapshot |
| live size: GC | 15.4 s | 1.1 s |
| live size: all requests p50 / p95 / p99 | 26 / 121 / 142 ms | 5 / 30 / 49 ms |
| live size: event-loop delay p99 (median of 5 s windows) | 91 ms | 20 ms |
| ×10: busy CPU in 5 min | 622 s of 631 s: **saturated** (260 s GC) | 92.7 s (29 %) |
| ×10: all requests p50 / p95 / p99 | 10.3 s / 300 s (timeouts) / 305 s | 22 / 317 / 831 ms |
| ×10: event-loop delay p99 (median / max) | 1.4 s / 9.7 s | 98 ms / 1.0 s |
| RSS at the end, live size / ×10 | 162 / 367 MiB | 241 / 345 MiB (the kind cache holds the rows it serves) |
| startup to the first answer, live size / ×10 | 2.2 / 3.4 s | 2.4 / 3.4 s |

The change: no request reads the whole audit chain any more (Inbox, Fleet, task page, events cursor, ticket text, task
errors, credential health, Slack similar tasks); `AuditKindCache` keeps the rows of the kinds asked for from the chain's
tail; the profile switcher's need count is kept 3 s and counted again after any write request; and an index
`audit(kind, seq)`, made at every open with `IF NOT EXISTS` (no new schema version, an older image opens the file as
before), for the remaining `auditOf(kinds)` reads. The "after" runs were measured before the index was added.

## Top hot paths (before), by CPU

Live-sized data, 5 req/s for 5 min, image of main at the time (08614fe). Self = time in the function itself; total =
with everything it calls. Busy CPU 73.8 s of 300 s (25 % of the pod's one CPU), GC 15 s.

| # | Hot path (file:line in the source) | CPU (total) | What it is | Recommendation |
|---|---|---:|---|---|
| 1 | `inbox()` packages/core/src/api.ts:892 | 52 % | read **every audit row** (`auditRows(1, 1_000_000)`) and JSON-parsed it, to find each task's last move | **TS, fixed**: only `task.state` rows, a blocked task's rows by the task index |
| 2 | `profile()` packages/core/src/api.ts:1754 (`GET /api/profiles`) | 40 % | the profile switcher counts **the whole Inbox** of each profile; the dashboard's most frequent call | **TS, fixed**: the count kept 3 s, counted again after any write request |
| 3 | `SqliteStateStore.toAudit` / `all` packages/state/src/sqlite.ts:718, :478 | 55 % self | where 1, 2 and 4 spent it: row objects and `JSON.parse` of `data` for 7 500 rows per call | follows from 1, 2, 4 |
| 4 | `activity()` packages/core/src/views.ts:141 (`GET /api/fleet`) | 6 % | Fleet's 8-hour sparkline read the whole chain | **TS, fixed**: bisection on seq, then only the last 8 h |
| 5 | `auditOf()` packages/state/src/sqlite.ts:734 | 13 % (36 % after 1) | the audit table has **no index by kind**: every `auditOf(kinds)` without a task scans the table | **TS, fixed** for the hot callers: `AuditKindCache` (rows of the kinds asked for, kept from the tail). and the index `audit(kind, seq)`, made at every open (`IF NOT EXISTS`) |
| 6 | `securityInbox()` / `mutedView()` / `findingView()` api.ts:947, :1164, :1142 | 6 % (15 % at ×10) | per open finding: a mute lookup (`getMute`), service matching over the knowledge tree (`findingService`, finding-actions.ts:99) | TS: one `listMutes` per call instead of `getMute` per finding; cache the service match per finding version. Next PR |
| 7 | `ChatIssues.pending()` chat-issue.ts:383, `ChatService.sshPending()` chat.ts:758 | 8 % | two `auditOf` scans each per Inbox | **TS, fixed** with the kind cache |
| 8 | `Pollers.view()` / `rows()` pollers.ts:230, :279 | 2–5 % | per component day/hour counters from SQLite | leave (small, bounded by the number of components) |
| 9 | `usageView()` / `spendByDay()` usage.ts | 2 % | Fleet asks `usageView` twice for the same day, each scanning `model.usage` | **TS, fixed** with the kind cache; the second call could be dropped |
| 10 | catalogue load at start (`loadCatalogue`, resources loader.ts) | startup only | YAML + ajv compile of the resource folder, twice | leave; startup is 2.2 s |

Allocation (sampling heap profiler, bytes still held at the end): the TextDecoder of SQLite text columns (6–7 MiB, the
row strings of 1–5), the module code (3 MiB), ajv's compiled schemas (1–2 MiB), the catalogue (1–5 MiB). Nothing grows
with time: heap used stays at 31–51 MiB in every run.

Idle (10 min, no requests): 5.3 s CPU in 10 min (0.9 %), of which 1.1 s is the final heap snapshot; the daemon tick and
the knowledge learner's tick about 0.6 s together. RSS 112–125 MiB, heap 31–34 MiB. Nothing to fix.

## Endpoints, live-sized data (5 req/s, 5 min)

| Endpoint | calls | p50 ms | p95 ms | p99 ms | KiB | after: p50 | p95 | p99 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `/api/profiles` | 449 | 77 | 126 | 147 | 0.1 | 2.1 | 18 | 34 |
| `/api/inbox` | 125 | 102 | 139 | 163 | 28 | 22 | 50 | 90 |
| `/api/fleet` | 120 | 56 | 75 | 83 | 6.7 | 14 | 39 | 49 |
| `/api/services` | 18 | 78 | 138 | 138 | 8.8 | 28 | 44 | 44 |
| `/api/pollers` | 86 | 15 | 26 | 41 | 21 | 14 | 33 | 55 |
| `/api/prod` | 84 | 2.1 | 14 | 18 | 0.8 | 2.1 | 12 | 15 |
| `/api/knowledge/vacuum` | 10 | 14 | 67 | 67 | 4.7 | 12 | 21 | 21 |
| `/api/connections` | 40 | 11 | 16 | 18 | 16 | 11 | 20 | 26 |
| `/api/tasks/<key>` | 4 | 142 | 159 | 159 | 15 | 10 | 55 | 55 |
| `/api/findings` | 29 | 15 | 21 | 37 | 31 | 14 | 28 | 37 |
| `/api/knowledge/learned` | 14 | 32 | 40 | 40 | 36 | 33 | 45 | 47 |
| `/api/knowledge/review` | 13 | 26 | 42 | 42 | 20 | 29 | 62 | 62 |
| `/api/settings/operators` | 98 | 3.4 | 5.2 | 7.6 | 4.1 | 3.5 | 6.6 | 9.8 |
| `/api/chat` | 62 | 5.3 | 7.5 | 8.2 | 1.8 | 5.5 | 11 | 14 |
| `POST /api/chat` | 3 | 104 | 125 | 125 | 0.0 | 97 | 135 | 135 |
| `/api/config/drift` | 11 | 23 | 32 | 32 | 0.1 | 15 | 29 | 29 |
| `/api/credentials` | 3 | 49 | 117 | 117 | 1.6 | 4.2 | 4.5 | 4.5 |
| `/api/audit?after=<tail>&limit=1000` | 12 | 13 | 22 | 22 | 447 | 13 | 32 | 32 |
| `/api/knowledge/map` | 12 | 12 | 21 | 21 | 30 | 13 | 25 | 25 |
| `/api/knowledge/waiting` | 55 | 2.8 | 3.8 | 4.6 | 0.0 | 2.9 | 4.8 | 9.5 |
| `/api/config/resources` | 22 | 3.2 | 7.4 | 19 | 8.2 | 3.0 | 5.1 | 5.8 |
| `/api/tasks` | 21 | 5.4 | 7.4 | 8.6 | 131 | 7.6 | 14 | 14 |
| `/api/work` | 26 | 4.3 | 5.6 | 15 | 2.4 | 3.8 | 8.2 | 8.2 |
| `/api/fleet/clusters` | 9 | 5.6 | 12 | 12 | 0.8 | 5.6 | 7.5 | 7.5 |
| `/api/findings?status=open` | 4 | 16 | 26 | 26 | 31 |  |  |  |
| `/api/knowledge` | 15 | 4.6 | 6.8 | 6.8 | 11 | 4.8 | 6.4 | 6.4 |
| `/api/operators/ward-cluster/dashboard` | 8 | 10 | 12 | 12 | 22 | 11 | 13 | 13 |
| `/api/operators/catalog` | 13 | 3.3 | 7.0 | 7.0 | 6.3 | 3.2 | 5.1 | 5.1 |
| `/api/knowledge/proposals` | 17 | 3.6 | 5.3 | 5.3 | 0.0 | 3.6 | 9.5 | 9.5 |
| `/api/config/deleted` | 18 | 3.5 | 4.2 | 4.2 | 1.7 | 3.9 | 5.3 | 13 |
| `/api/usage?days=30` | 4 | 11 | 15 | 15 | 4.2 | 5.8 | 8.6 | 8.6 |
| `/api/me` | 14 | 2.5 | 3.5 | 3.5 | 0.3 | 2.0 | 4.2 | 4.2 |
| `/api/catalogue` | 15 | 2.3 | 3.1 | 3.1 | 34 | 2.5 | 4.5 | 4.5 |
| `/api/pollers?range=day` | 12 | 2.5 | 3.8 | 3.8 | 0.0 | 2.2 | 2.8 | 2.8 |
| `/api/fleet/servers` | 4 | 6.5 | 9.3 | 9.3 | 3.7 | 4.9 | 9.7 | 9.7 |
| `/api/config/proposals` | 11 | 2.0 | 3.3 | 3.3 | 0.0 | 2.2 | 5.1 | 5.1 |
| `/api/costs` | 4 | 3.0 | 9.1 | 9.1 | 0.1 | 4.6 | 5.1 | 5.1 |
| `/api/knowledge/suggestions` | 10 | 2.3 | 3.0 | 3.0 | 0.2 | 2.1 | 3.4 | 3.4 |
| `/api/audit?limit=200` | 6 | 3.4 | 4.8 | 4.8 | 64 |  |  |  |
| `/api/operators/finops-cluster/dashboard` | 3 | 7.3 | 9.4 | 9.4 | 2.9 | 6.2 | 6.2 | 6.2 |
| `/api/workers` | 6 | 2.6 | 3.6 | 3.6 | 0.1 | 2.2 | 2.8 | 2.8 |
| `/api/day?range=day` | 4 | 2.7 | 4.0 | 4.0 | 0.0 | 2.0 | 2.0 | 2.0 |
| `/api/cloud` | 4 | 2.8 | 3.8 | 3.8 | 0.1 | 1.9 | 2.1 | 2.1 |
| `/api/sessions?limit=20` | 2 | 4.2 | 4.2 | 4.2 | 4.0 | 4.6 | 17 | 17 |
| **all** | 1500 | 26 | 121 | 142 | | 5 | 30 | 49 |

## Endpoints, ×10 data (5 req/s, 5 min)

Before, core was saturated: most requests waited until the client gave up (300 s).

| Endpoint | calls | p50 ms | p95 ms | p99 ms | KiB | after: p50 | p95 | p99 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `/api/profiles` | 422 | 10323 | 300697 | 303914 | 0.0 | 2.1 | 214 | 595 |
| `/api/fleet` | 129 | 10193 | 300795 | 305683 | 11 | 40 | 232 | 845 |
| `/api/inbox` | 126 | 10318 | 300692 | 300698 | 125 | 215 | 835 | 937 |
| `/api/settings/operators` | 109 | 10199 | 300698 | 305676 | 1.7 | 3.8 | 194 | 1012 |
| `/api/pollers` | 101 | 10276 | 300687 | 300796 | 22 | 39 | 159 | 847 |
| `/api/knowledge/waiting` | 75 | 10164 | 300691 | 300797 | 0.0 | 7.0 | 247 | 851 |
| `/api/prod` | 65 | 10239 | 300690 | 300798 | 0.3 | 2.0 | 59 | 214 |
| `/api/chat` | 54 | 10311 | 300698 | 305854 | 0.7 | 21 | 82 | 277 |
| `/api/connections` | 33 | 10280 | 300697 | 300798 | 5.3 | 29 | 87 | 480 |
| `/api/config/drift` | 28 | 10226 | 300587 | 300689 | 0.0 | 17 | 640 | 640 |
| `/api/findings` | 27 | 86895 | 300796 | 302943 | 77 | 108 | 233 | 342 |
| `/api/me` | 26 | 10405 | 303542 | 307836 | 0.1 | 2.5 | 244 | 244 |
| `/api/config/resources` | 25 | 10218 | 300696 | 302459 | 3.3 | 2.9 | 305 | 634 |
| `/api/knowledge/learned` | 23 | 10399 | 300689 | 300696 | 16 | 280 | 401 | 411 |
| `/api/tasks` | 22 | 10171 | 300693 | 300698 | 656 | 60 | 113 | 204 |
| `/api/knowledge` | 21 | 10421 | 304925 | 307862 | 5.9 | 15 | 19 | 19 |
| `/api/config/proposals` | 17 | 10466 | 302597 | 302597 | 0.0 | 2.1 | 120 | 120 |
| `/api/work` | 16 | 41637 | 300597 | 300597 | 11 | 19 | 232 | 314 |
| `/api/services` | 15 | 171099 | 300797 | 300797 | 4.7 | 99 | 329 | 329 |
| `/api/catalogue` | 15 | 6995 | 300596 | 300596 | 14 | 9.6 | 329 | 329 |
| `/api/operators/catalog` | 12 | 10087 | 303675 | 303675 | 9.6 | 4.3 | 22 | 22 |
| `/api/config/deleted` | 10 | 300397 | 305914 | 305914 | 0.7 | 4.1 | 228 | 228 |
| `/api/fleet/clusters` | 10 | 10002 | 300796 | 300796 | 0.4 | 10 | 14 | 14 |
| `/api/knowledge/suggestions` | 10 | 8744 | 300588 | 300588 | 0.1 | 2.2 | 3.8 | 3.8 |
| `/api/audit?after=<tail>&limit=1000` | 9 | 9295 | 300696 | 300696 | 249 | 13 | 17 | 17 |
| `/api/knowledge/review` | 9 | 10233 | 300396 | 300396 | 186 | 501 | 626 | 626 |
| `/api/operators/ward-cluster/dashboard` | 8 | 10356 | 300596 | 300596 | 84 | 71 | 184 | 184 |
| `/api/operators/finops-cluster/dashboard` | 8 | 10422 | 300496 | 300496 | 9.8 | 83 | 83 | 83 |
| `/api/pollers?range=day` | 7 | 285566 | 300798 | 300798 | 0.0 | 2.2 | 486 | 486 |
| `/api/decisions?status=open` | 7 | 10347 | 300585 | 300585 | 0.1 | 14 | 81 | 81 |
| `/api/findings?status=open` | 7 | 300185 | 300584 | 300584 | 43 | 100 | 111 | 111 |
| `/api/knowledge/proposals` | 6 | 10410 | 304914 | 304914 | 0.0 | 11 | 137 | 137 |
| `/api/knowledge/map` | 6 | 300388 | 300588 | 300588 | 24 | 82 | 191 | 191 |
| `/api/fleet/servers` | 5 | 10431 | 300798 | 300798 | 0.0 | 15 | 384 | 384 |
| `/api/knowledge/vacuum` | 5 | 6743 | 296937 | 296937 | 5.1 | 78 | 237 | 237 |
| `/api/usage?days=30` | 4 | 10118 | 303925 | 303925 | 1.1 | 30 | 232 | 232 |
| `/api/sessions?limit=20` | 4 | 300289 | 300485 | 300485 | 0.0 | 5.0 | 9.3 | 9.3 |
| `/api/cloud` | 3 | 4860 | 300687 | 300687 | 0.1 | 194 | 194 | 194 |
| `/api/costs` | 3 | 300386 | 300597 | 300597 | 0.0 | 1.9 | 27 | 27 |
| `POST /api/chat` | 7 | 4556 | 10060 | 10060 | 0.0 | 105 | 121 | 121 |
| `/api/credentials` | 4 | 10230 | 10411 | 10411 | 0.4 | 13 | 51 | 51 |
| `/api/tasks/<key>` | 3 | 10131 | 10432 | 10432 | 5.1 | 14 | 405 | 405 |
| `/api/audit?limit=200` | 3 | 10300 | 10367 | 10367 | 21 | 4.0 | 5.5 | 5.5 |
| `/api/day?range=day` | 1 | 6051 | 6051 | 6051 | 0.0 | 2.2 | 2.2 | 2.2 |
| **all** | 1500 | 10274 | 300697 | 304925 | | 22 | 317 | 831 |

## Where the rest should go: TypeScript, Rust or Go

- **TypeScript (algorithm)**: everything in the top 10 was an algorithm problem: whole-table reads where a filter, an
  index or a tail-kept cache does. No hot path is a CPU-bound computation that another language would make
  meaningfully faster; the remaining cost is SQLite row materialisation, which is native code already.
- **Rust (napi addon)**: not for these. Worth it only if the audit chain itself moves into the embedded store (an
  append-only log with a kind index is a natural fit there); that is the embedded-store work's decision.
- **Go**: the poller pods (no state, I/O only, three Node processes of about 100 MB each): ported, see
  docs/pollers-go.md.
- **Leave**: startup (2–3 s), idle ticks, the Pollers page, knowledge views (10–40 ms at live size).

## Next, not done here

1. Findings views (6 above): one mute read per call, the service match cached.
2. `GET /api/tasks` returns 131 KiB at live size, 1.3 MiB at ×10, with one `spent()` (two queries) per task: page it
   or sum spend in one query.
3. `GET /api/knowledge/review` is 840 KiB at ×10: page it.
