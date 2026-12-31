# Integration tests against real accounts

> **Status: blocked.** The real runs below wait for the test accounts and apps (issue #115). Until then the contract
> tests are what checks our requests: they pin every URL, method, header and body we send and parse answers in the
> shape each service documents, but only a run against the real service proves the service still agrees.

| Service | Contract tests (vitest, no network) | What only a real run proves |
|---|---|---|
| Slack | `packages/core/test/slack-contract.test.ts` | scopes of the bot and app tokens, Socket Mode delivery, message metadata kept and returned, rate tiers |
| Jira Cloud | `packages/core/test/jira-contract.test.ts` | the API token on the site, JQL of the intake, comment properties, the workflow's transitions, worklog permission |
| Linear | `packages/core/test/linear-contract.test.ts` | the GraphQL schema still has our fields and filters, a client-chosen comment id is taken once, label rights |
| GitHub App | `packages/core/test/github-app-contract.test.ts` | the App JWT is accepted, a token for named repositories only, the token is revoked |

Run the contract tests with the rest: `npm test`. The first run fetches the store module the tests run on
(`hack/store-module.json`, its checksum checked) into `node_modules`; `DOP_KURWA_ADDON` names another one.

## Before every run

You need Node 22.13 or later, `jq` and a checkout of this repository. Every run uses a scratch copy of the example
resources and a scratch data folder, so nothing of a real install is touched. Start every service's run with:

```sh
npm ci && npm run build
alias dop="node $PWD/packages/cli/dist/main.js"
export IT=$(mktemp -d)                       # the scratch folder; the cleanup deletes it
cp -R examples/agents "$IT/agents"
D="--agents $IT/agents --data $IT/data --ws acme"
export DOP_STORE_KEY_FILE="$IT/store.key"    # this run's connections are encrypted with a key of its own
# the example's intakes are not read; each script adds its own
perl -pi -e 's/^  intake: \[platform-jira, devops-slack\]/  intake: []/' "$IT/agents/workspaces.yaml"
# out of dry-run, so that what you send reaches the service; a step that waits for approval drafts a comment
perl -0pi -e 's/(metadata: \{ name: default \}\nspec:\n)/$1  autonomy: assisted\n  outbox: { notifyApprovals: draft }\n/' "$IT/agents/policy.yaml"
```

- Do the service's **Resources** step next, before any other command: the first command that opens the workspace
  copies the folder into its store, and later edits of the folder no longer count.
- `--by tester` is who the audit records; use your own name.
- Secrets are typed at a hidden prompt or piped. Never put them on the command line or in a file of the checkout.
- Every script ends with **Cleanup**. Do it even when a step fails.

## Slack

**Create the app.** At https://api.slack.com/apps choose *Create New App* → *From a manifest*, pick the test
workspace (a free workspace made for this, never the company's), and paste:

```yaml
display_information: { name: dop-integration-test }
features:
  bot_user: { display_name: dop-integration-test, always_online: true }
oauth_config:
  scopes:
    bot: [channels:read, groups:read, channels:history, groups:history, im:history, chat:write, usergroups:read]
settings:
  event_subscriptions:
    bot_events: [message.channels, message.groups, message.im]
  interactivity: { is_enabled: true }
  socket_mode_enabled: true
  org_deploy_enabled: false
  token_rotation_enabled: false
```

1. *Install to Workspace*; copy the **Bot User OAuth Token** (`xoxb-…`).
2. *Basic Information* → *App-Level Tokens* → *Generate*, scope `connections:write`; copy it (`xapp-…`).
3. In the workspace make a channel `#dop-it` and invite the bot (`/invite @dop-integration-test`). Make a user group
   with the handle `sre` that has you in it (user groups need a paid plan; without one, mention the bot instead in
   the Run step 3 and leave `mentions` out).

**Resources.** A Slack intake that reads only the test channel and never calls a model:

```sh
cat > "$IT/agents/it-slack.yaml" <<'EOF'
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: it-slack, workspace: acme }
spec:
  type: slack
  mode: socket
  channels: ["#dop-it"]
  mentions: ["@sre"]
  sort: mentions
  reply: manual
  coordinator: coordinator
EOF
dop admin validate "$IT/agents"        # must end with 0 invalid
```

**Run.**

```sh
dop connection set slack --provider slack --by tester $D      # both tokens at the hidden prompt
dop connection test slack --by tester $D
```

Expected: `slack: ok: dop-integration-test, <workspace name>`. That is `auth.test` with the bot token and
`apps.connections.open` with the app token. `invalid_auth` or `not_allowed_token_type` means a token in the wrong
field.

```sh
dop server serve --listen 127.0.0.1:18770 --no-auth --as tester --roles platform-lead $D
```

1. The output of `serve` shows `slack it-slack: reads 1 channel(s)`: `auth.test`, `users.conversations` (paged),
   `usergroups.list`, then the Socket Mode connection. `no such group: sre` means the user group is missing.
2. Open http://127.0.0.1:18770.
3. In `#dop-it`, as yourself, post `@sre is the staging VPN down?`. Within seconds the Inbox shows it as asked in
   Slack, with a link to the message (`chat.getPermalink`).
4. Type a reply on the card and send it. It appears in the message's thread in Slack (`chat.postMessage` with
   `thread_ts`).
5. Stop `serve` (Ctrl-C), then:

```sh
dop admin audit export "$IT/data/acme" | grep -E '"kind":"(slack.sorted|ask.replied)"'
```

Expected: a `slack.sorted` line with `"messages":1` or more and `"byModel":0`, and one `ask.replied`.

**Cleanup.**

```sh
dop connection rm slack --by tester $D
rm -rf "$IT"
```

Then delete the app (*Basic Information* → *Delete App*), which revokes both tokens, and delete `#dop-it`.

Not covered by this run: the task card in a thread, the approval buttons and `stop` typed in a thread (`SlackThreads`,
`handleAction`). `serve` does not post task cards to Slack yet, so only the contract tests check those requests.

## Jira Cloud

**Create the account.**
1. A Jira Cloud site made for tests (the free plan is enough), for example `https://dop-it.atlassian.net`.
2. A user of its own for the operator (not yours), for example `bot@example.com`.
3. A project with the key `PIT`, issue type `Task`, the default workflow (To Do, In Progress, Done). The operator's
   user may: browse projects, create issues, add comments, transition issues, work on issues.
4. Signed in as that user, make an API token at https://id.atlassian.com/manage-profile/security/api-tokens with
   *Create API token*, the classic one **without scopes**: a scoped token works only through `api.atlassian.com`,
   which the connector does not use.
5. One issue in `PIT`, with the label `devops-operator`.

**Resources.**

```sh
cat > "$IT/agents/it-jira.yaml" <<'EOF'
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: it-jira, workspace: acme }
spec:
  type: jira
  site: https://dop-it.atlassian.net
  jql: 'project = PIT AND labels = devops-operator AND statusCategory != Done'
  pollEvery: 30s
  doneStatus: Done
  coordinator: coordinator
EOF
dop admin validate "$IT/agents"
```

**Run.**

```sh
dop connection set jira --provider jira --by tester --field site=https://dop-it.atlassian.net --field email=bot@example.com $D
dop connection test jira --by tester $D
dop admin doctor --online $D
```

Expected: `jira: ok: <the display name of the operator's user>` (`GET /rest/api/3/myself`), and from `doctor` the
line `intake it-jira (jira): connection jira` with no `fail` for Jira. `401` means the e-mail and the token do not
belong together.

```sh
dop server serve --listen 127.0.0.1:18770 --no-auth --as tester --roles platform-lead --model scripted:packages/core/test/fixtures/scripted-model.json $D
```

1. Within a poll, `dop task list $D` in a second terminal lists `PIT-1`: `POST /rest/api/3/search/jql`
   with `nextPageToken` paging. Later polls do not take it again.
2. Open http://127.0.0.1:18770. Its first step waits for approval, and Inbox → **To send** has the note for
   `PIT-1`. Press **Send**: the comment appears on the issue, by the operator's user
   (`POST /rest/api/3/issue/PIT-1/comment`, ADF body, the hidden property `devops-operator`).
3. Restart `serve`: no second comment (the property is found on the issue).
4. Comment on the issue as yourself and wait a poll.
5. Optional, it needs terraform on this machine for the demo playbook: approve the steps until the task is Done. The
   issue moves to Done (`GET …/transitions`, `POST …/transitions` with the id). Without it, the move stays covered by
   the contract tests only; say so in the run's note.
6. Stop `serve`, then:

```sh
dop admin audit export "$IT/data/acme" | grep -E '"kind":"(outbox.sent|outbox.failed|ticket.comment)"'
```

Expected: one `outbox.sent`, no `outbox.failed`, and a `ticket.comment` with your text
(`GET /rest/api/3/issue/PIT-1/comment`).

**Cleanup.**

```sh
dop connection rm jira --by tester $D
rm -rf "$IT"
```

Revoke the API token, delete issue `PIT-1` (or the project), and remove the operator's user from the site.

## Linear

**Create the account.**
1. A Linear workspace made for tests, with a team whose key is `PIT` and the statuses Todo, In Progress, Done.
2. A member of its own for the operator. Signed in as that member: *Settings* → *Security & access* → *Personal API
   keys* → *New key*, with read and write (it creates comments, issues and labels).
3. One issue in team `PIT`, assigned to the operator's member, with the label `devops`.

**Resources.**

```sh
cat > "$IT/agents/it-linear.yaml" <<'EOF'
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: it-linear, workspace: acme }
spec:
  type: linear
  teams: [PIT]
  labels: [devops]
  assignee: me
  pollEvery: 30s
  doneStatus: Done
  coordinator: coordinator
EOF
dop admin validate "$IT/agents"
```

**Run.**

```sh
dop connection set linear --provider linear --by tester $D       # the lin_api_… key at the hidden prompt
dop connection test linear --by tester $D
```

Expected: `linear: ok: <member name>, <workspace name>`. A refused key prints `Linear: the credential was refused`.

Start `serve` as in the Jira script, then:

1. `dop task list $D` lists `PIT-1` (`query Intake`, paged by `endCursor`).
2. Send the note from Inbox → **To send**. The comment appears on the issue (`commentCreate` with an id made from
   the once key). Restart `serve`: nothing is posted again (`query Comment` finds it).
3. Comment on the issue as yourself and wait a poll (`query Said`).
4. Optional, as in the Jira script: when the task is Done, the issue moves to Done (`issueUpdate` with the team's
   state id).
5. `dop admin audit export "$IT/data/acme" | grep -E '"kind":"(outbox.sent|outbox.failed|ticket.comment)"'`:
   one `outbox.sent`, no `outbox.failed`, a `ticket.comment` with your text.

**Cleanup.**

```sh
dop connection rm linear --by tester $D
rm -rf "$IT"
```

Revoke the key in *Personal API keys*, delete the test issue, and remove the operator's member.

## GitHub App

**Create the app.**
1. A GitHub organisation or account made for tests, with three private repositories: `it-alpha`, `it-beta` and
   `other`.
2. https://github.com/settings/apps/new (or the organisation's *Developer settings*): webhook off; repository
   permissions Contents read and write, Pull requests read and write, Metadata read; *Only on this account*.
3. Note the **App ID**; *Generate a private key* (a `.pem` file is downloaded).
4. *Install App* on the test account, for *All repositories*. Note the installation id: the number at the end of the
   installation's settings URL.

**Resources.** The example credential `gh-app`, made to use this App's stored key and only the `it-*` repositories:

```sh
APP_ID=123456 INSTALLATION_ID=7654321        # yours
perl -0pi -e "s/  appId: 123456\n  source: \{ keychain: gh-app-key \}\n  repositories: \[\"platform-\*\", \"infra-\*\"\]/  appId: $APP_ID\n  installationId: $INSTALLATION_ID\n  source: { store: gh-app }\n  repositories: [\"it-*\"]/" "$IT/agents/credentials.yaml"
grep -A8 'name: gh-app' "$IT/agents/credentials.yaml"   # shows the new appId, installationId, source and repositories
dop admin validate "$IT/agents"
```

**Run.**

```sh
jq -n --arg appId "$APP_ID" --rawfile privateKey ~/Downloads/<app>.private-key.pem '{ appId: $appId, privateKey: $privateKey }' \
  | dop connection set gh-app --provider github-app --by tester --stdin $D
rm ~/Downloads/<app>.private-key.pem
dop connection test gh-app --by tester $D
```

Expected: `gh-app: ok: <app name>` (`GET /app` with the App JWT). `401` means the App ID and the key do not belong
together, or this machine's clock is off by more than a minute.

```sh
dop server serve --listen 127.0.0.1:18770 --no-auth --as tester --roles platform-lead $D
```

At start, `serve` test-mints every credential it can and revokes the token at once. Stop it after a minute, then:

```sh
dop admin audit export "$IT/data/acme" | grep -E '"kind":"cred.probe"' | grep '"credential":"gh-app"'
```

Expected: `"ok":true` and `"checked":"mint"`. Behind it: a listing token with `metadata: read`,
`GET /installation/repositories` (paged), that token deleted, `POST /app/installations/<id>/access_tokens` with
`{"repositories":["it-alpha","it-beta"]}`, and `DELETE /installation/token`.

Error paths, one try each (edit the credential with `dop admin config apply` or start again from a fresh
scratch folder): a wrong `installationId` gives `HTTP 404`; `repositories: ["missing"]` gives `HTTP 422`. Both show in
the `cred.probe` line as `"ok":false`.

That the token reaches `it-alpha` and `it-beta` and not `other` shows in a real task: the sandbox walk-through
([run-on-macos.md](run-on-macos.md)) with this App; a push to `other` with the task's token gets 403.

**Cleanup.**

```sh
dop connection rm gh-app --by tester $D
rm -rf "$IT"
```

Uninstall the App, delete it (*Advanced* → *Delete GitHub App*, which also invalidates its keys), and delete the
test repositories.

## Not provable with a test account

- Rate limits: Slack's tiers for apps outside the Marketplace (Tier 1 and at most 15 messages a page for
  `conversations.history`) and Linear's hourly budget. The clients wait on `Retry-After` and back off on
  `RATELIMITED` (contract tests), but these scripts do not hit the limits on purpose.
- GitHub installations with more than 100 repositories: the listing is paged; the contract test covers three pages.
- Jira with more than 100 open tickets of the operator at once: the comment search is split into groups of 100 keys.
