# Datadog as an alerts source

dop reads Datadog monitors that are in **Alert**, **Warn** or **No Data**. Each one becomes an alert in
Inbox → Findings. It is the same alert path an Alertmanager uses, so you get the same behaviour:

- one finding per monitor, and one per group of a multi-alert monitor (`host:web-1,env:prod`);
- the same group is never shown twice;
- a monitor that recovers resolves its finding, and the finding opens again when the monitor triggers again;
- "Create ticket" and the auto-filing rule work on these findings (kind `source:datadog`), and so do the production
  signals (by the `env` tag);
- hosts with alerts show up on the Fleet map.

Every finding links back to its monitor in Datadog.

**Read-only.** dop only sends `GET` requests to Datadog. In this version it never mutes, edits or resolves a monitor,
and it never creates a downtime. The keys stay in core: no agent and no worker sees them, and they never appear in a
finding, the map, a log or the audit.

There are two ways in. Use **polling** when dop can reach the Datadog API. Use the **webhook** when Datadog should
push to dop, or when you would rather not give dop keys at all.

## Polling: dop reads the monitors

### Keys and scopes

| What | Where in Datadog | Minimum |
|---|---|---|
| **API key** | Organization settings → API keys | any API key of the organization (API keys have no scopes) |
| **Application key** | Organization settings → Application keys → New key, **scoped** | the scope **`monitors_read`**, nothing else |
| **Site** | the address of your Datadog page | one of the sites below |

`monitors_read` is all dop needs. `events_read` is **not** needed in this version, because dop does not read the
event stream. An application key without scopes works too, but then it has every permission of the user who made it.
Use a scoped key.

| Site | Value | API host |
|---|---|---|
| US1 | `datadoghq.com` | api.datadoghq.com |
| US3 | `us3.datadoghq.com` | api.us3.datadoghq.com |
| US5 | `us5.datadoghq.com` | api.us5.datadoghq.com |
| EU1 | `datadoghq.eu` | api.datadoghq.eu |
| AP1 | `ap1.datadoghq.com` | api.ap1.datadoghq.com |
| AP2 | `ap2.datadoghq.com` | api.ap2.datadoghq.com |
| US1-FED | `ddog-gov.com` | api.ddog-gov.com |

In the Site field you can enter the value, the site's name (`EU1`, `US5`) or the address of your Datadog page
(`https://app.datadoghq.eu`).

### Connect

1. Go to **Connections → + Connect a system → Datadog** (under Monitoring). Choose **A new sign-in: Datadog** and enter
   the site, the API key and the application key. With **Read alerts** ticked, one save creates the Credential and
   the Source. A Source that has never been on needs approval before it is turned on (W1), like any new connection.
2. **Test** first calls `GET /api/v1/validate` with the API key, then reads one page of monitors with both keys. The
   result says which part failed: "refused the API key" means the API key or the site is wrong; "the application key
   cannot read monitors" means the application key is missing `monitors_read`.

You can also make it by hand:

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: datadog, workspace: acme }
spec:
  type: datadog-auth
  source: { store: datadog }                # the stored connection: site, API key, application key
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Source
metadata: { name: dd-prod, workspace: acme }
spec:
  type: datadog
  credential: datadog
  datadog:
    pollEvery: 60s                          # default; at least 30s
    states: [Alert, Warn, No Data]          # default; e.g. [Alert] for alerts only
    monitorTags: [team:platform]            # optional: only monitors with all of these monitor tags
    match: { env: prod }                    # optional, regular expressions of the whole value
    exclude: [{ service: canary }]          # optional
```

### What dop asks Datadog, and how often

On every look, dop calls
`GET https://api.<site>/api/v1/monitor?group_states=alert,warn,no data&with_downtimes=true&page=<n>&page_size=200`
and reads all pages, up to 5,000 alerts. It is polite to the API:

- **ETag.** If an answer fits on one page and has an ETag, the next look sends `If-None-Match`. A `304` keeps the
  last alerts.
- **Rate limits.** dop reads `X-RateLimit-Remaining` and `X-RateLimit-Reset`. If no calls are left, the next look
  waits for the reset. A `429` waits for the time Datadog gives, and nothing changes in the findings.
- **Backoff.** After a failed read, the next look waits twice as long each time, up to 15 minutes. Refused keys
  (`401`, `403`) wait 15 minutes. A failed read never resolves or opens a finding. Changing the Source makes dop read
  again at once.
- **Muted monitors are left out.** A monitor or group that is muted (`options.silenced`, or an active downtime that
  covers it) does not become an alert. This is the same as Alertmanager's silenced alerts.

## Webhook: Datadog pushes

1. Make a Source that receives. It needs no Credential and no keys:

   ```yaml
   apiVersion: dop.hypersurgery.dev/v1alpha1
   kind: Source
   metadata: { name: dd-hook, workspace: acme }
   spec:
     type: datadog
     datadog:
       receive: true                        # push: no credential, pollEvery, states or monitorTags
       site: datadoghq.eu                   # optional: where monitor links point when $LINK is missing
       staleAfter: 7d                       # optional, see below
   ```

2. Once the Source is in force, make its token. The token is shown once, and only its hash is kept. Use
   Settings → Access → Tokens for dop → Webhooks, or run `dop source token dd-hook` (`--rotate`, `--revoke`).
3. In Datadog, go to **Integrations → Webhooks → New** and fill in:
   - **Name**: e.g. `dop`
   - **URL**: `https://<dashboard>/api/sources/dd-hook/datadog` (with several profiles:
     `/w/<profile>/api/sources/dd-hook/datadog`)
   - **Custom Headers**: `{"Authorization": "Bearer <the token>"}`
   - **Payload**:

     ```json
     {
       "alert_id": "$ALERT_ID",
       "alert_transition": "$ALERT_TRANSITION",
       "alert_type": "$ALERT_TYPE",
       "alert_priority": "$ALERT_PRIORITY",
       "alert_title": "$ALERT_TITLE",
       "alert_scope": "$ALERT_SCOPE",
       "alert_query": "$ALERT_QUERY",
       "hostname": "$HOSTNAME",
       "tags": "$TAGS",
       "body": "$EVENT_MSG",
       "link": "$LINK",
       "date": "$DATE",
       "event_id": "$ID"
     }
     ```

4. Add `@webhook-dop` to the message of each monitor that dop should see. Put it **outside**
   `{{#is_alert}}…{{/is_alert}}` blocks, so that recoveries are sent too.

How a webhook is handled:

- **Transitions.** `Triggered`, `Re-Triggered`, `Warn`, `No Data` and `Renotify` open the finding, or keep it open.
  `Recovered` (or `alert_type: success`) resolves it. Other transitions are ignored and counted as `left` in the
  answer.
- **Grouping.** The fingerprint is the monitor id plus `$ALERT_SCOPE`. It is the same one polling uses, so the same
  group is one finding however it arrives.
- **Answers.**
  - Without the source's token, or with any other token: `401`.
  - A body that is not JSON, or has no `alert_id`: `400`.
  - The Datadog path of an Alertmanager source, or the other way round: `404`.
  - Too many webhooks at once: `429` with `Retry-After`.
  - Success: `200 {"ok":true,"firing":1,"resolved":0,"left":0}`.
- **Separate receiver.** If you run `dop server receiver` on its own address, it forwards
  `/api/sources/<name>/datadog` the same way it forwards Alertmanager webhooks.
- **Staleness.** Datadog posts only when a monitor changes, so silence is normal. Without `staleAfter`, a pushed
  source is stale only until its first webhook arrives. With `staleAfter`, it also shows as stale when no webhook has
  arrived for that long. Being stale never resolves a finding.

## How a monitor becomes a finding

| Datadog | Finding |
|---|---|
| monitor name (`$ALERT_TITLE` without the `[Triggered on …]` prefix) | `alert`, the title |
| monitor id | `monitorId`, label `monitor_id`; the fingerprint is `dd<id>` plus a hash of the group |
| state: Alert / Warn / No Data | `ddState`, label `state`; severity: **Alert** is critical (warning at P4 and P5), **Warn** and **No Data** are warnings |
| priority P1–P5 | `priority`, label `priority` |
| group (`host:web-1,env:prod`) and monitor tags | labels: `host`, `service`, `env`, `team`, … (`key:value` tags; group tags win over monitor tags; tags without a value go into `tags`) |
| message (`$EVENT_MSG`) | the description, without `{{#…}}` blocks and `@` handles |
| the monitor's page | `link`: `https://<app host>/monitors/<id>` |

The title reads "`<monitor>` on `<host or service>` (`<env>`)". `match` and `exclude` filter on the labels above.

## Not in v1

- dop does not mute, unmute, edit or resolve monitors, and does not create downtimes.
- dop does not read the event stream (`events_read`), metrics or logs.
- `DD_API_KEY` and `DD_APP_KEY` in your environment are not discovered.
- Datadog sources are read by core itself, not by separate poller pods.
