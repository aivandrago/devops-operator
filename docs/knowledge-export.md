# Knowledge export and import

The knowledge base of a profile, or one branch of its tree, can leave dop as one file and come back, into the same
profile or another one. This is **knowledge only**: no settings, no connections, no secrets. To move a whole profile
with its resources, use [profile export](profile-export.md).

| What | In the file |
|---|---|
| Facts | text, node, status (confirmed, proposed; retired too with the history), always-on, expiry, confidence, who wrote it, who confirmed it and when, the source (note, task, topic, evidence, origin, facts merged into it), the last check |
| Learned items | the nodes and links the learn step found (`billing runs-on edge-1`), with status, confidence, evidence and where they came from |
| Nodes | every node of the exported part of the tree, with its path (company › department › team › service › …) |
| History (optional) | each fact's and learned item's history; retired facts and rejected items |

Task scratchpads (`task:<key>`) stay with their tasks and are never exported.

## Use it

Dashboard: **Knowledge → Export / Import** (the menu next to **+ Add**). A node's page has the same menu for its branch:
**Export this branch** and **Import into this branch** (the top of the file's branch goes under that node).

Terminal (`dop` 1.4 and later):

```sh
dop knowledge export hs > hs.knowledge.json                        # JSON, lossless
dop knowledge export hs --node payments --format md > payments.zip  # one branch as Markdown files
dop knowledge export hs --format md --out ./kb                      # the same files in a new folder, to edit
dop knowledge export hs --history > hs.full.json                    # with the history and retired facts
dop knowledge export hs --encrypt > hs.knowledge.json.age           # asks a passphrase twice
dop knowledge export hs --encrypt --recipient age1… > hs.knowledge.json.age
dop knowledge import hs ./kb                                        # a file or a folder; the plan, then y/N
dop knowledge import hs hs.knowledge.json --keep-status             # your own export of this profile
dop knowledge imports hs                                            # the imports, newest first
dop knowledge undo hs I3                                            # take one back
```

`--node` takes a node id (`org:payments`, `service:billing`), a path of names (`acme/platform/payments`) or a name only
one node has (`payments`).

## Formats

**JSON** (`*.knowledge.json`): one document, schema `dop.knowledge/v1`, lossless. Its `digest` is the sha256 of the
canonical JSON of `nodes`, `facts` and `learned`: a file changed after export shows as *edited* in the plan.

**Markdown** (`*.knowledge.zip`, or a folder with `--out`): `README.md` with the export's stamps, then one file a node,
in folders as the tree (`acme-co/platform/payments/billing.md`, `…/billing/env-prod.md`). A node file:

```markdown
---
node: "service:billing"
kind: "service"
title: "Billing API"
path: ["acme-co","platform","payments","billing"]
---
# Billing API

## Facts

### F12 · confirmed · anna, confirmed by anna 2026-12-25
<!-- dop {"id":12,"status":"confirmed","author":"anna",…} -->
Billing deploys through Argo CD.

### New
Billing has a canary in staging.

## Links

- L7 · runs-on → host:edge-1 · accepted <!-- dop {…} -->
```

Edit the text under a heading to change a fact; add a heading `### New` (or any heading without an `F` number) with
the text below it for a new fact; delete a block to leave a fact out of the import. A link written by hand as
`- calls → service:ledger` is a new learned link. Keep the front-matter and the `<!-- dop … -->` lines: they carry the
ids and stamps, so an unedited folder imports as *the same*. A line of a fact that starts with `#`, `---` or `<!--` is
written with a `\` in front; the import takes it off.

**Encrypted**: either format inside an [age](https://age-encryption.org/v1) file, for a passphrase (at least 12
characters) or an age public key, as profile export makes them. `age -d` opens it too.

## Secrets

Knowledge never holds secrets, and an export makes sure of it: every text (fact, note, evidence, history, titles) goes
through the same redactor as everything else dop shows. What looks like a secret is replaced by `[REDACTED:<kind>]`
and listed in the file's `masked` (which item, which field, which kind: never the value), in the answer and in the
audit's count. An import runs the guard again, so a secret typed into a file by hand is masked before it is stored,
and the plan says so.

## What an import does

1. **The plan, first.** The file is read (decrypted, unzipped) and compared with this profile. Nothing is stored.
   - Each **node** is *known* (the same id here), *mapped* (the same path, or the only node of that kind and name, or
     the one you chose), or *unknown*. An unknown node is offered to be **created** (an accepted learned node, under
     its mapped parent); you may instead **leave it out** or **put it on** a node of this tree. An unknown environment
     or cloud account goes on its service (they are part of a Service resource).
   - Each **fact** is *new*, *changed* (the same fact by its id: one imported from it before, or in the same profile
     the fact itself; its text differs), *the same* (the same text on that node), a *duplicate* (at least 60% of its
     words alike a fact on that node, or twice in the file), a *conflict* (changed here too since the export), *invalid*
     or *left out*. Duplicates and conflicts are left out unless you tick **bring it in anyway**.
2. **Import.** One batch (`I1`, `I2`, …):
   - new and changed facts come in as **proposed**, on Knowledge → To review, where review help, quick answers and
     auto-apply take them as any proposal. A changed fact *replaces* the one here when it is confirmed (the old one is
     retired then, kept in its history);
   - **keep their status** (`--keep-status`, a tick in the dashboard): only for a person importing **their own export
     of this same profile** (the file's profile and exporter are checked); confirmed facts stay confirmed at once, and
     the audit lists them;
   - created nodes are accepted learned nodes (your choice in the plan); other learned nodes and links come in to
     review (or with their status, with keep-status);
   - each fact keeps where it came from: the file's author, who confirmed it and when, its created and updated times
     (`source.imported`), so a later export gives them back. In this profile's own history the import added it.
3. **Undo** (the import's row, or `dop knowledge undo`): the whole batch in one transaction. Its facts are retired, its
   learned nodes and links rejected, the facts it replaced back as they were. A fact edited since the import is left
   as it is and named. An import is undone once; the record is kept (90 days on the embedded store).

The history in a file is for reading and archiving: an import does not rewrite this profile's history.

## Who may

Export and import are for **a person of the profile**: signed in to the dashboard with their one-time code, or a
terminal signed in as them (`dop login`). Never an API token, a dashboard session opened with a token, an MCP token or
the Hyperhands seat (403), as for profile export. An export has no secret in it, so no fresh code is asked; opening an
encrypted upload counts against the same ten tries in ten minutes as profile import.

The audit has `knowledge.exported` (who, format, encrypted for what, the node, counts, masked, sha256),
`knowledge.import.applied` (the batch, the file's profile and exporter, keep-status and the facts it kept confirmed,
counts) and `knowledge.import.undone`.

## The API

All under the profile's base (`/` or `/w/<profile>`), for a person:

| | |
|---|---|
| `POST /api/knowledge/export` | `{ node?, format?: json\|md, history?, passphrase? \| recipient?, layout?: files }` → `{ filename, file (base64), bytes, sha256, counts, masked, files? }` |
| `POST /api/knowledge/import/plan` | `{ text \| file (base64) \| files: [{ path, text }], passphrase? \| identity?, keepStatus?, map?, include? }` → the plan |
| `POST /api/knowledge/import` | the same body → `{ batch, counts, failed }` |
| `GET /api/knowledge/imports` | `{ imports }`, newest first |
| `POST /api/knowledge/imports/<id>/undo` | the batch, with `undone` |

`map` is `{ "<node id in the file>": "create" \| "skip" \| "<node id here>" }`; `include` lists the refs (`F12`,
`new-3`) of duplicates and conflicts to bring in anyway.
