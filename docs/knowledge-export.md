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

The same **Import** also takes **your own notes**: any Markdown or text file (`.md`, `.markdown`, `.txt`), or a zip of
them, that is not a dop export. See [Your own Markdown](#your-own-markdown) below.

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
dop knowledge import hs "DevOps KB.md"                              # your own notes: stored as documents
dop knowledge import hs ./notes --extract                          # a folder of them, facts read by the model
dop knowledge import hs notes.zip --one --node payments             # every file on one node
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

## Your own Markdown

A file that is not a dop export (no `dop.knowledge/v1` README, no node front-matter) is taken as **your own
documents**: one `.md`, `.markdown` or `.txt` file, or a zip (or folder, in the terminal) of them. The plan says
"Your own Markdown (not a dop export)" and shows:

- **Where they go.** By default **folders become nodes**: a folder named like a node under the one above it (or a node
  of that name) is that node; any other folder becomes a new node (an accepted learned node) under its parent folder's
  node, the top folders under the company node, or under the node you picked (**Import into this branch**, or the
  **Under** choice). Files outside any folder go on that node too. One top folder of a zip (a zipped folder) is left
  out of the paths. **All on one node** puts every file on the node you pick. Each folder can be put on another node
  or left out.
- **The files.** Each with its title (its first heading), sections (cut by headings), size and, when it was not UTF-8,
  what it was read as (UTF-16, Windows-1251 or -1252; Windows line ends are fine). System files (`__MACOSX`, dot files)
  are ignored; other kinds, empty files and files over 2 MB are listed under **Not taken**. At most 2000 files and
  8 MB of text in one import. One uploaded file (a zip, an export, a Markdown or text file) is at most 25 MB; the
  page says so beside the picker and refuses a larger one itself.
- **The knowledge model.** What reading them would cost, before anything is read: the parts (about 20 000 characters
  each), the most one part may cost (the learn step's `usdPerItem`), and the cap of **one import: at most 25 parts and
  $0.50**, never more than the learning budget left today. **Extract facts** reads them with the learn step's model
  (counted as `learn`), the way a source upload is read: the facts the text states, each with the exact words it rests
  on; code drops a fact whose quote is not in the file, that looks like a log, or that the quote does not say. The
  preview lists each fact as *new*, *the same* or a *duplicate* of a fact on its node (as in an export's plan, with
  **bring it in anyway**), with the file and heading it came from. Shown again, the plan does not read the file again.
- **Find services and teams in the text** (on by default). The same read also says which part of your systems each
  fact is about: a service, a team, a department, a host or a cluster. The model is given the nodes of the tree (their
  kinds, names, titles and a service's aliases; at most 60 of them and 2 400 characters, the ones the part names
  first), so it reuses their names; it is still one call per part, and the estimate does not change. A fact goes on the
  node it names (its name, title or an alias; case, spaces, punctuation and accents aside; a team and a department
  match each other, a service only a service), else on a **new part**, else on its file's node as before. **Facts on
  nodes here** says "+N facts" per node. **New parts found (N)** lists each new part with its number of facts, two of
  them and the `file#heading` they come from; before you import you can rename it, change its kind or where it hangs
  (a team goes under the department the text names, else the company; a service under the team it names, else the
  company), merge it into a node here, or leave it out (its facts stay on their file's node). A name that looks like a
  secret is never a part. Turned off, the import is as it was: every fact on its file's node (a read made with it on
  serves that too; turned on after a read without it, the files are read again).

Then **Import N facts and M documents** or **Store as documents only**, one batch either way:

- every file is kept as a **document** on its node (cut by its headings): searchable, and a task on that node is given
  the parts that fit its ticket; the node's **Docs** tab lists it as "(import I3)";
- the facts come in as **proposed** (Knowledge → To review), with the source `file#heading` and the quote;
- the folders' new nodes are made;
- the new parts are made as **learned nodes to review** (never accepted by an import), with the evidence `file#heading`:
  they wait in **Review learned knowledge** and are on the tree once accepted. Their facts stay proposed; renamed, the
  node keeps them, and merged into another node, they move with it (Undo of the merge moves them back). A second import
  that names a part still in review puts its facts on that part.

Without a model, with learning off or today's learning budget spent, the plan says why and offers **Store as
documents only**: an import never silently does nothing. Secrets are masked everywhere (the text sent to the model,
the facts, the documents). **Undo** retires the facts, removes the documents and rejects the new nodes and parts; a
node that has facts of its own since (not of this import) stays, and is listed as left.

A file that yields nothing says why: an empty file, a binary file ("not a text file"), a zip with no Markdown or text in
it; a dop export with nothing new says "Nothing new in this file" (or "No dop facts or nodes in this file") and Import
stays off.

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
| `POST /api/knowledge/import/plan` | `{ text \| file (base64) \| files: [{ path, text }], name?, passphrase? \| identity?, keepStatus?, map?, include? }` → the plan; your own documents: `{ …, name, layout?: folders\|one, root?, extract?, find? (default true), parts?: { "<kind>:<name>": { title?, kind?, parent?, to?, skip? } } }` → `{ kind: documents, files, nodes, skipped, ai, facts, find, parts, onNodes, counts, empty? }` |
| `POST /api/knowledge/import` | the same body → `{ batch, counts, failed }`; your own documents: `mode: documents\|facts` |
| `GET /api/knowledge/imports` | `{ imports, maxBytes }`, newest first; `maxBytes`: the largest file an import takes (25 MB) |
| `POST /api/knowledge/imports/<id>/undo` | the batch, with `undone` |

`map` is `{ "<node id in the file>": "create" \| "skip" \| "<node id here>" }`; `include` lists the refs (`F12`,
`new-3`) of duplicates and conflicts to bring in anyway. For your own documents `map` is keyed by folder (or file)
path, `include` by the preview's refs (`D3`); `name` is the file name (it tells a `.md` or `.txt` from JSON).

**Upload size.** The file travels in base64 inside the JSON body, so core reads an import body of up to about 34.4 MB
(25 MB × 4/3, plus 1 MB for the rest), as it comes, and stops reading past that. A file over 25 MB is answered `413`
with `maxBytes`. A reverse proxy in front of dop that limits body sizes needs room on these two paths. For nginx,
`client_max_body_size 35m;` in a `location ~ ^(/w/[a-z0-9-]+)?/api/knowledge/import(/plan)?$` (with the same
`proxy_pass` as the rest). The profile import (`/api/profile/import`, files up to 8 MB) needs `12m`, and a knowledge
source upload (`/api/knowledge/sources`, 256 KB of text) `1m`. When the proxy refuses first, the page says that the
server in front of dop refused it, not dop.
