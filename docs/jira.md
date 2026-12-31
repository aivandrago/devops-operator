# Jira as a ticket intake

A Jira intake (`kind: Intake`, `type: jira`) turns the issues its JQL selects into dop tasks. dop signs in with an
Atlassian API token that stays in core: no agent and no worker ever sees it.

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: platform-jira, workspace: acme }
spec:
  type: jira
  site: https://example.atlassian.net
  jql: 'project = PLAT AND labels = devops-operator AND statusCategory != Done'
  pollEvery: 60s
  webhookSecret: platform-jira-hook   # optional: the Jira webhook below
  coordinator: coordinator
```

## What dop reads

- **The poll** (every `pollEvery`): the JQL, 50 issues a page (`POST /rest/api/3/search/jql`). A new key becomes a task
  once. The poll also looks for new and edited comments on the tickets whose task is still open: one search tells
  which of them changed, and only those are read.
- **The whole ticket**: when a ticket comes in, when a new comment is heard, after a restart, and whenever the webhook
  says so, core reads that one ticket in full for its task page:
  - the description and every comment as **Markdown**: headings, bold and italic, inline code and code blocks with
    their language, lists and task lists, quotes and panels, tables, links (http, https and mailto only), mentions;
  - **every comment page** (100 a page, `GET /rest/api/3/issue/{key}/comment?orderBy=created&startAt=…`), not only the
    newest 50;
  - the **files** of the issue (`fields.attachment`), with the pictures of the description and of comments (they are
    files of the issue too).
- A text is kept up to **64 KB**; a longer one ends with *… (truncated: the rest is in the ticket)*. What the model
  reads of the comments stays short (the newest 20, 1,000 characters each).
- dop's own comments (they carry the entity property `devops-operator`) are never read back as a person's.
- A comment deleted in Jira is marked deleted and leaves the task page.

### Files

| | |
|---|---|
| Read with | `GET /rest/api/3/attachment/content/{id}` (Jira answers with a redirect to the file) |
| A file | at most **10 MB**; a larger one is listed with the reason and a link to the ticket, never downloaded |
| A task | at most **50 MB** of files; the rest are listed the same way |
| Shown in the page | PNG, JPEG, GIF, WebP, in place in the text and as thumbnails in the task's timeline, with **Jira** beside them (files posted in the task's Slack thread are there too, with **Slack**; the **Files** chip lists them all) |
| Everything else | a download only (`Content-Disposition: attachment`, `nosniff`, a sandboxing CSP); an SVG too |

The files are a cache beside the profile (`<data>/<profile>/ticket-media/`, mode 0600, folders named by a hash of the
task's key); the audit row `ticket.attachment` says what was kept or left out and why. Jira keeps the original: a
cache that is lost is read again when the ticket changes next. A download that fails (Jira down, a network error) is
tried again at the next read; a `429` waits for its `Retry-After` (at most 5 minutes), as every Jira call does.

## Comments as yourself

A comment a person sends from dop (their reply, or Send on a draft) is posted under their own Atlassian account when
they have connected it in **Connections → My sign-ins** (OAuth 2.0 3LO, scopes `write:jira-work`, `read:jira-user`,
`offline_access`); without it, by the intake's service account as before, and the card says "as dop". Such a comment
goes to `https://api.atlassian.com/ex/jira/<cloud id>/rest/api/3/issue/<key>/comment` with the person's token; the look
for a comment posted before a crash stays with the service account. It carries the same `devops-operator` property as
every comment of dop, and its id is kept with the message sent, so neither the comment reader nor the full read hears
it back as new input. The admin's setup (the OAuth app, its callback `<dashboard address>/signin-callback/jira`) is in
[settings](settings.md#send-as-yourself-my-sign-ins); the design is SPEC §7.2.4.

## The webhook: Jira says what changed

Without a webhook a new comment reaches the task at the next poll. With one, Jira calls dop when a comment is written,
edited or deleted, or the issue changes, and core reads that ticket at once. The poll stays as the fallback: while
signed webhooks arrive (one in the last 24 hours) the comment poll runs every **15 minutes** instead of every
`pollEvery`; new tickets are still found at the poll's own pace.

The webhook is only a doorbell. Of its body dop takes the event name and the issue key; everything else is read again
with dop's own token. A key that is no open task of this intake changes nothing.

### Set it up

1. **A secret in dop.** Connections → All sign-ins → **+ Add** → **Webhook secret**, e.g. `platform-jira-hook`, a long
   random value (at least 16 characters; `openssl rand -hex 32`).
2. **Name it in the intake**: `spec.webhookSecret: platform-jira-hook`. An intake without it refuses every webhook
   (409).
3. **In Jira** (an administrator): Settings → System → **WebHooks** → **Create a WebHook**:
   - **URL**: `https://<dop>/api/sources/<intake name>/jira`, e.g. `https://dop.example.com/w/acme/api/sources/platform-jira/jira`.
     With the receiver (`dop server receiver`), its public address instead: same path.
   - **Secret**: the same value as in step 1. Jira then signs every call: `X-Hub-Signature: sha256=<HMAC-SHA256 of the
     body>`.
   - **Issue related events → JQL**: the intake's JQL (or a wider one; dop ignores the rest), e.g.
     `project = PLAT AND labels = devops-operator`.
   - **Events**: Issue **updated**; Comment **created**, **updated**, **deleted**. Nothing else is needed (an
     issue *created* is found by the poll).
   - **Exclude body**: leave it off (dop needs the issue key from the body).
4. Write a comment on a ticket that has a task. The task page shows it within seconds; Activity has an
   `intake.webhook` row (at most one a minute).

A **Jira Automation** rule can call the same address instead (action *Send web request*, method POST, the issue as the
body: `{"webhookEvent": "comment_created", "issue": {"key": "{{issue.key}}"}}`) with the header
`Authorization: Bearer <the secret>`.

### Answers

| Status | Why |
|---|---|
| 200 `{"ok":true,"sync":true}` | signed; the ticket is read now |
| 200 `{"ok":true,"sync":false,"why":…}` | signed, but nothing to do (another event, no task, the task ended) |
| 401 | not signed, or signed with another secret (an audit row `intake.webhook.refused`, at most one a minute) |
| 404 | no Jira intake of that name in this profile |
| 409 | the intake has no `webhookSecret`, or that connection is not stored yet |
| 413 | a body over 1 MiB |
| 429 | more than 60 at once or 1 a second for this intake (`Retry-After: 5`) |
