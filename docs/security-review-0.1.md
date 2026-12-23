# Security review before the first outside install (0.1)

Date: 2026-12-18. Scope: the whole repository at the 0.1 release candidate: the HTTP API and dashboard, sign-in,
the credential store, SSH / SQL / Terraform / Kubernetes paths, intakes and webhooks, the worker isolation, the
Kubernetes and compose kits. Method: a full read of the code, route by route, with file and line evidence; each
fixed finding has a regression test.

Severity: **high** = an attacker without approval gets code execution, credentials, or stops the service;
**medium** = needs a signed-in user, a prompt injection, or a weak default; **low** = defence in depth.

## Summary

| Severity | Found | Fixed in 0.1 | Open (with a decision) |
|---|---|---|---|
| High | 4 | 4 | 0 |
| Medium | 9 | 4 (+2 in part) | 3 (M4, M7, M8) |
| Low | 15 | 3 (L1, L3, L8) | 12 |

## High: all fixed

| # | Finding | Fix | Test |
|---|---|---|---|
| H1 | A Playbook change was saved at once by anyone signed in, and a `runBy: core` step runs its fixed commands with its credential at the step's own tier: a new playbook with an R step `terraform apply` ran without approval. | Adding a step that core runs (`run`, `credential`, `change`, `runBy: core`), changing such a step, lowering a step's tier, or handing the playbook to another agent is now W1: a second person approves the exact commands. | `editor.test.ts` "a Playbook step that core runs…" |
| H2 | ToolServer changes that widen power were saved at once: a new `url` of an MCP server with a credential (the credential's header goes to the new address), the whole `ssh` block (rules, sudo, paths, `production`, host keys), `db.production`, `egress`. | Any change of `url`, `egress`, `ssh`, `db`, `shell`, `type` or `workdir` of an existing server is W1. | `editor.test.ts` "a ToolServer that connects elsewhere…" |
| H3 | `GET /%ff` (any broken percent escape) threw in the request handler and ended the process, without sign-in. | The UI file lookup treats a broken escape as a missing file; every request is wrapped, an exception is a 400/500 for that request only. | `serve.test.ts`, `api.test.ts` |
| H4 | SSH reads at tier R could reach secrets: `cat /etc//shadow` (the secret-path check saw the raw argument), `/proc/1/root/...`, files not on the list (k3s and kubelet configs, MySQL maintenance credentials), and `sudo -n cat <path>` read anything as root without approval. | Slashes are folded before the secret check; `/proc/<pid>/(root|cwd|fd|map_files|mem|environ|task)` is outside every allowed path; the secret list covers k3s/rancher, kubernetes, kubelet, mysql, `/root`, and names with credentials/secret/token/password; reading file content as root (`cat`, `head`, `tail`, `grep`… under sudo) is W1. | `policy/test/ssh.test.ts` "security review 0.1" |

## Medium

| # | Finding | State |
|---|---|---|
| M1 | cli tools match by prefix, so option injection can run code at tier R in the worker (`git clone … --config core.fsmonitor=…`, `terraform plan` running `external` data sources from an agent-edited checkout). Contained to the worker pod (no service-account token, egress only through core's proxy), which holds the task's minted credentials. | **In part.** The shipped git servers deny `-c`, `--config`, `--upload-pack`, `--receive-pack`, `clone -u`, `--template`, `--ext-diff`, `--output`, `--exec`; whole-argv patterns for cli tools follow in 0.2. Clients are told: R in a worker means "inside the sandbox", not "harmless". |
| M2 | Weak defaults: anyone signed in may change connections (unless `approvers.connections`), make "now" changes, rotate source tokens, and turn the kill switch off; empty `approvers` lists mean anyone approves. | **In part.** Turning the kill switch off now needs a W1 approver when the Policy lists any (`api.test.ts`). The quick start sets `approvers` and `approvers.connections`; `doctor` should warn on empty lists (0.2). |
| M3 | Browser sessions lived 12 h whatever happened to their token or user; no sign-out. | **Fixed.** A session made with a token ends when the token is removed or rotated; one made with a code ends when the user is removed, and takes the user's current roles; `DELETE /api/session` signs out. |
| M4 | SSRF from core's own requests (MCP `url`, Jenkins/Alertmanager/Gitea connection URLs, `ssh/keyscan`, database hosts): core in Kubernetes has no egress NetworkPolicy and can reach cloud metadata and in-cluster services. Mostly blind (status only), except MCP answers. | **Open.** Changing an MCP `url` is now W1 (H2). Next: an address check for core's fetches (metadata, loopback, link-local always refused; private ranges only when allowed) and an egress NetworkPolicy example for core (0.2). Clients: run core in its own namespace; block `169.254.169.254` at the node. |
| M5 | `--no-auth` trusted the Host header only; in compose, a worker on the shared network could send `Host: localhost` and act as the local user. | **Fixed.** Without sign-in the API answers only connections whose socket address is loopback. |
| M6 | Unauthenticated calls with a bad token wrote an audit row each time (`/api/skt/report`). | **Fixed** for machine reports (one row a minute); sign-in refusals stay audited (20 per address per 10 min). |
| M7 | Sign-in with a name and a 6-digit code only; five wrong codes lock the name for 10 minutes (lock-out by anyone who knows a name); behind a proxy all callers share one address bucket. | **Open.** Decision: for 0.1 the client signs in with tokens or codes behind its own SSO proxy (documented); OIDC sign-in is the 0.2 item. A right token always gets in, so the owner is never locked out. |
| M8 | Four-eyes compares the ticket's requester (a tracker user name) with the dop user name; one person with two different names could approve their own ticket's step. | **Open.** Decision: document that tracker and dop user names must match for four-eyes on production; identity mapping in 0.2. |
| M9 | SSH R defaults that reveal secrets: `docker inspect` (env), `systemctl show|cat` (Environment=), `nginx -T`, `kubectl get Secret` (capital S), `--output=yaml`. | **Fixed.** All W1 now. `curl http://localhost/...` stays R (health checks); a server may move it to W1 with its own rules. |

## Low

| # | Finding | State |
|---|---|---|
| L1 | CSP allows inline script (the dashboard is one file); no HSTS. | HSTS and `X-Frame-Options: DENY` added; inline script stays (`frame-ancestors 'none'`, no `innerHTML` with outside data). |
| L2 | The cookie gets `Secure` only behind a proxy that sends `X-Forwarded-Proto: https`. | Open; documented: put TLS in front and forward the header. |
| L3 | `DOP_TOKEN` compared with `===` in the profile manager. | Fixed: constant-time. |
| L4 | In-memory maps (expired sessions, miss counters, refused source names) are not pruned. | Open (0.2); bounded by the rate limits in practice. |
| L5 | Inbox, task view and every SSE connect read the whole audit; no cap on SSE streams per person. | Open (0.2): a signed-in user could load the CPU. |
| L6 | With nobody set up, the generated sign-in token is printed to the log; `DOP_TOKEN` stays in the process environment. | Open; documented: set `DOP_TOKEN` from a Secret, restrict log access. |
| L7 | The audit hash chain has no key: whoever can write `state.db` can rewrite it consistently. | Open; documented (`audit export` to an outside store). |
| L8 | Kits used `:latest`; toolbox and db-runner not pinned by digest. | Fixed with the private registry and signed digests (release 0.1). |
| L9 | The docker-proxy does not refuse `PortBindings`, `Sysctls`, `Runtime`, `CgroupParent` in a create request. | Open: only core talks to it; add the checks (0.2). |
| L10 | The egress proxy's always-blocked list misses some IPv6 forms and private ranges; it relies on allow-listed host names. | Open (0.2). |
| L11 | A new profile is granted to every session of the source profile. | Open, to verify intent. |
| L12 | The SQL tokenizer assumes `standard_conforming_strings=on`. | Open; reads run in a read-only transaction. |
| L13 | A user's name counts as a role. | Open: do not name users like roles (documented). |
| L14 | The approve call takes any step id of the current plan. | Open, harmless with per-step tiers. |
| L15 | Two dashboard links are not checked as http(s) in the page. | Open, to verify: the server builds both. |

## Checked and in good shape

- Credential store: AES-256-GCM, random nonce per write, per-profile key from HKDF, associated data binds profile,
  name, provider, version and public fields; master key outside the data folder (a backup holds no usable secret);
  listing never decrypts; `secure_delete`.
- API tokens: 192-bit random, SHA-256 hashes in a 0600 file, constant-time compare.
- SSH: host keys pinned, `StrictHostKeyChecking yes`, a fresh agent per command, no forwarding, argv quoted, shell
  syntax refused.
- SQL: reads in `BEGIN READ ONLY` with the read login; approved writes re-classified and bounded; logins reach the
  db-runner on stdin only.
- Workers: Pod Security restricted, no service-account token, read-only root, no capabilities, egress only to core's
  proxy and DNS.
- CSRF: `HttpOnly`, `SameSite=Strict` cookie, writes need the `X-DOP` header; no CORS headers.
- Body limits: 64 KiB API, 1 MiB webhooks, 16 MiB poller push. AI cost: one chat run per person, per-question budget,
  daily budget and kill switch.
- Audit: nearly every state change writes a row; gaps: `POST /api/chat/stop`, accepted Alertmanager pushes (their
  findings are recorded).

## What a client should know (also in the quick start)

- Put TLS in front of the dashboard and forward `X-Forwarded-Proto`.
- Fill `approvers` (W0, W1, connections) in the Policy before connecting anything.
- Keep the store key apart from backups.
- Steps at tier R inside a worker run in a sandbox with the task's credentials: grant agents only what the task needs.
