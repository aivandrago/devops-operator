# The dashboard at scale: 5, 50 and 500 servers

Every view of the web dashboard and the terminal UI that lists servers, clusters, nodes, hosts, workers, sources,
findings, jobs or knowledge nodes, and how it behaves when there are many. The numbers come from a generated sample
(500 servers in 5 clusters, 5,000 Ward findings, 3,000 workloads; no real data) drawn by
`packages/cli/test/ui.scale.browser.test.ts`.

## Shared parts

- `packages/cli/ui/grouped.js` (`GK`): the grouped pages (Ward, FinOps). Filters in the address, one-line group
  headers with pills and a coloured edge, Expand all / Collapse all, bulk actions inside a group, filter chips that fold
  past 12 behind "+N more", rows 50 at a time with "Show more" (`GK.rows`), and any list or table body a page at a time
  (`GK.list`, `pagedTable`).
- API paging: `?limit=N&cursor=C` (N from 1 to 1000) on `GET /api/findings`, `GET /api/tasks`, `GET /api/prod` and `GET /api/fleet/servers` (which also takes `?q=`).
  Without `limit` every endpoint answers in full, as before. The answer carries `total` and `next` (findings, tasks) or
  `more` (the bell).

## Measured (sample: 500 servers, 5,000 findings, 3,000 workloads)

First render: from the address to the page drawn and the network idle. Redraw: a search typed, drawn (the pages wait
150 ms for the typing to stop; that wait is not counted). DOM: elements in the page. Read: bytes of the API answers.

Measured in a Playwright Chromium container (6 CPUs, arm64), same sample, the page before this change (main at the
Ward grouping) and after. Budgets in the test: first render under 8 s, under 20,000 elements, a search under 0.8 s
(Fleet) or 1.5 s (Ward, FinOps).

| Page | First render before → after | Search redraw before → after | DOM elements before → after | Read (KiB) before → after |
|---|---|---|---|---|
| Fleet (500 servers) | 277 ms → 102 ms | 26 ms → 29 ms | 22,665 → 3,475 | 445 → 387 |
| Ward (5,000 findings, 2,500 sent) | 222 ms → 96 ms | 11 ms → 4 ms | 23,220 → 8,701 | 2,484 → 2,484 |
| FinOps (3,000 workloads) | 95 ms → 192 ms | no search → 5 ms | 8,199 → 12,640 | 1,435 → 862 |
| Sources | 167 ms → 119 ms | – | 1,061 → 1,062 | 59 → 2 |

FinOps before drew three flat tables per cluster and no workloads; after it draws the workloads (50 a group) and the
tiles, so it has more elements, well under the budget. "Read" counts the answers seen while the page was drawn; the
bell's own poll falls in or out of that window.

## Views

| View | Now (before this change) | At 500 servers | Fix | Done? |
|---|---|---|---|---|
| Fleet, one page | One flip card per server, cluster, pool and ssh host; search and chips only hide cards; grouping O(servers² × clusters) | 500 cards in one "On their own" group | Servers without a group of their own are grouped by the cluster they are a node of, else by environment (only past 24, a small fleet looks as before); at most 12 cards a group in the page, "Show more" adds 24; search and chips pick from all cards; the cluster → host lookup is built once | yes |
| Fleet map (sphere) | Redrawn every frame, turning by itself; labels only at ≤ 40 points; one button per place under it | Every point and hub line redrawn 60 times a second; 500 buttons | Its own tab (Overview), kept across redraws; over 200 points it does not turn by itself and a still frame is not drawn again; a group of more than 24 is one disc with its count until zoomed in; labels on hover or close up; the list folds by group, 24 at a time | yes |
| Server page | Alerts and findings of one host in full | Fine per host | — | n/a |
| Cluster page | Workloads capped at 300, warnings at 30; nodes and not-ready not capped | 100 node rows | Nodes (and the agent's workloads) 50 rows at a time, the ones in trouble first | yes |
| Production bell | Every problem and every muted one as a row; polled every 30 s | 5,000 rows when open | The bell reads `?limit=200` (the count stays whole); its lists and Needs you show 25, then "Show more" | yes |
| Sources | One row per feed; reads the full `/api/fleet` and `/api/tasks` | Scales with feeds, not servers | — | n/a |
| Settings → Permissions | Every ssh host is an option in each form's "Where" select | ~500 options, no search | Past 20 hosts a search narrows the tester's host list | yes |
| Cloud accounts | One card per account (totals only) | Scales with accounts | — | n/a |
| Knowledge map / sphere | Every node drawn; leaf labels only at ≤ 60 or on zoom; satellites off past 120; turns by itself | ~8k strokes a frame | Past 300 nodes it does not turn by itself (drawn on a move only); labels already only on hover or zoom | yes (clustering by group: not yet) |
| Knowledge tree | One row per node, no fold | ~500 rows | Past 80 nodes a node with more than 12 below it folds to one line; a search finds any node | yes |
| Knowledge node | Facts paged by the server; findings 30, docs 50 | Fine | — | n/a |
| History panels | Five rows, the rest in a fold, all built | Task activity and config history not capped | The earlier entries are put in the page when the fold opens, 50 at a time | yes |
| Health | One row per credential | Scales with credentials | — | n/a |
| Pollers | One row per component and per waiting watch | Scales with feeds | — | n/a |
| Ward page | Grouped cluster → node or namespace → workload (PR 204) | 1,000 findings a cluster | Rows 50 a group, then "Show more"; shared parts moved to `grouped.js` | yes |
| FinOps page | One block per cluster with full tables (namespaces, nodes, savings) | 100 node rows and every namespace a cluster | Grouped like Ward: tiles, cluster → namespace (or node → namespace) → workload, filters in the address, rows 50 at a time | yes |
| SKT page | Every node row with its parameters; one chart line per machine | 500 rows, 500 lines | Rows 50 at a time; the chart shows the 12 machines that gain least now | yes |
| Alert page | Rules capped at 500 | 500 rows with details | Rows 50 at a time | yes |
| Subnet page | Unmanaged capped at 500; targets and claims not capped | Scales with subnets | — | n/a |
| Alertmanager page | 500 firing rows; the tiles and By host counted only those 500 | 5,000 firing: tiles said 500 | Tiles and By host count every firing alert (`more` in the answer); rows 50 at a time; hosts 30 at a time | yes |
| Patterns (findings) | Every open and filed finding as a card; `/api/findings` in full | 5,000 cards, ~10 MB | Cards 50 at a time (a tag or group filter picks from all; a link to one far down draws it); Settings reads `?limit=1` for its auto-filing line | yes |
| Inbox | Capped lists by the server (decisions 500, work 100) | — | Left as it is (other work there) | n/a |
| Canvas | Infra areas capped at 24 nodes | Fine | — | n/a |
| TUI | Draws only the rows on screen, `/` searches; reads full lists every 60 s | Fine to draw, big reads | Servers and open findings read 500 at a time (`?limit`), the rest counted on a line | yes |

## Answers over ~1 MB at this scale

| Endpoint | Size at the sample | Now |
|---|---|---|
| `GET /api/findings` | 8–15 MB at 5,000 | `?limit&cursor`; the terminal reads 500, Settings 1 |
| `GET /api/fleet/servers` | ~3.5 MB | `?limit&cursor` and `?q=` (name or alias); the terminal reads 500 |
| `GET /api/operators/<skt>/dashboard` | ~5 MB of history | only the 12 machines the chart shows (`historyMachines` counts all) |
| `GET /api/prod` | ~2 MB at 5,000 problems | `?limit`; the bell reads 200 |
| `GET /api/fleet` | ~1–1.5 MB | not paged |
| `GET /api/tasks` | grows with history | `?limit&cursor` |
