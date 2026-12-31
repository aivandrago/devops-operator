# Knowledge bases in git

A company keeps much of what it knows in a git repository: a handbook, a wiki in git, an Obsidian vault, runbooks,
architecture decision records, team pages, plain Markdown with front matter and `[[wiki links]]`. dop reads such a
repository into its knowledge tree and keeps it current as the repository changes. It never writes to it.

## Connect one

A knowledge base is a repository of a gitea (or github, see below) Intake's list with the role `knowledge-base` (shown as **Knowledge base**:
the whole repo is your team's knowledge, such as a handbook, runbooks or a wiki). It is not the role `knowledge`, shown
as **Docs**: that one is for a service's own repository, whose docs/ dop reads into that service's knowledge
([settings.md](settings.md)). Its settings are under
`knowledge` (all optional):

```yaml
kind: Intake
metadata: { name: gitea }
spec:
  type: gitea
  credential: gitea-read          # a read-only token is enough: nothing is written to this repository
  repositories:
    - repository: example-org/handbook
      as: handbook                # the name it is read as (default <intake>-<repository name>)
      roles: [knowledge-base]
      owner: "org:example-co"     # where a file goes when nothing else places it (default: the company)
      knowledge:
        ref: main                 # the branch read; default the default branch
        include: ["**/*.md"]      # default **/*.md and **/*.markdown
        exclude: ["drafts/**", "templates/**"]
        node: "org:example-co"    # the default node; default the owner
        folders:                  # folder → node; the longest folder wins
          - { path: teams/payments/, node: "org:payments" }
          - { path: runbooks/billing/, node: "service:billing" }
        label: team               # team (default) or internal: every file of the repository is internal
        internal: ["internal/**"] # files labelled internal
        maxFiles: 2000            # default 2000
        maxFileKb: 256            # a larger file is skipped; default 256 KiB
```

The quickest way is **Knowledge → From git → Connect a repository**: pick one of the repositories dop can already read
(what each Gitea and GitHub sign-in sees, grouped by host with its icon; for Gitea the same list as **Add
repositories**; with no GitHub sign-in yet the box links **Connect GitHub**), optionally a folder (the whole
repository by default; a folder becomes `knowledge.include: ["<folder>/**/*.md", "<folder>/**/*.markdown"]`), and
**Save**. The repository's entry in that intake gets the role `knowledge-base` (a new entry only that role); with no
Gitea intake yet, a new one is made, as **Add repositories** does. A GitHub repository goes into the `github` Intake
of its credential (a new one named `github` when there is none).

It is a normal resource change: **Config → check**, **Save**, or a proposal when the Policy wants a second person
(the page then says it waits for approval).
The repository is then listed in **Connections → Code & repositories** with the mark **Knowledge base** and a sync card.
The role can also be ticked under **Edit** on its row there (the checkbox **Knowledge base**, with its hint under it).

## GitHub

A GitHub repository is read as a knowledge base only (no tickets, docs or skills roles from GitHub here). It is listed
in an Intake of type `github`:

```yaml
kind: Intake
metadata: { name: github }
spec:
  type: github
  credential: github-read        # a github-token or github-app Credential
  coordinator: coordinator
  repositories:
    - repository: example-org/handbook
      as: handbook
      roles: [knowledge-base]    # the only role a github repository takes
      knowledge:
        webhookSecret: handbook-hook   # optional: only signed push webhooks are taken (see Webhook)
```

**What to grant: Contents: read, nothing else.** dop never writes to a knowledge base and never asks for a write
permission.

- **A fine-grained personal access token** (GitHub → Settings → Developer settings → Fine-grained tokens): Repository
  access *Only select repositories* (the knowledge bases), Repository permissions **Contents: Read-only** (Metadata:
  Read-only comes with it). Store it in Connections → Add → GitHub as **GitHub (token)** and make a `github-token`
  Credential that names it. A classic token works too, but its `repo` scope also writes: prefer a fine-grained one.
- **A GitHub App** (safer: tokens of one hour): permissions **Contents: Read-only** and **Metadata: Read-only**, installed
  on the repositories. Store its App ID and private key as **GitHub App**, and a `github-app` Credential (its
  `repositories` must list the knowledge base, by name or `owner/name`). For each read dop makes an installation token
  for that one repository with `contents: read` and `metadata: read` only, kept until shortly before it expires; a
  token GitHub gives with any other permission is deleted at once and the read fails.

How it reads GitHub, for the rate limit (5 000 requests an hour for a token, more for an App):

- The branch head with `If-None-Match`: a branch that did not move is answered 304, which GitHub does not count.
- A moved branch: the compare API from the commit read last (only the files that changed, with renames, also a rename
  with an edit, and deletes); when the old commit is gone (a force push), the comparison is not a fast-forward, or it
  lists 300 files or more, the tree of the new commit instead (`git/trees?recursive=1`, folder by folder when GitHub
  cuts it). After a restart of dop the first read lists the tree.
- A changed file by its blob id, raw. Then the same steps as for Gitea: placement, links, secret scan, internal
  labels, chunks and the change event.
- When GitHub answers with a rate limit (403 or 429 with `x-ratelimit-remaining: 0` or `retry-after`), every read of
  that sign-in stops until the time GitHub names; the card shows the error with that time.

**Edit** on a GitHub repository (Connections → Code & repositories) offers the role **Knowledge base** (a repository a
Service lists for its docs too, with that Service's credential).

## In the dashboard

- **Connections → Code & repositories**: under the list, one sync card per knowledge base: the last commit and when, files
  taken, chunks, skipped, flagged, errors, links resolved and open, the relations its links make between nodes, its
  internal files, the push webhook's last ring and the polling interval, and **Read now**. Skipped, flagged and errors
  open to the list of files and why.
- **Knowledge → From git** (`#knowledge/kb`): one line on top and **How it works** folded. With no knowledge base,
  **Connect a repository** (above). Otherwise one small card per knowledge base (last read, files taken and flagged,
  **Read now**), then **Needs a place (N)** when a file waits: every file nothing placed with dop's suggestion
  (**Place there**, or pick a node and **Place**), then the **Source** filter; with one source picked, its files with
  the node each sits on, its chunks and commit. A person who may not read internal files sees neither them nor their
  place in the queue.

## What is read

- The files `include` names and `exclude` does not; files in dot folders (`.obsidian/`, `.git/`, `.github/`) never.
- Credential-looking file names (`.env`, `*.pem`, `credentials.json`, …) are skipped; so is a file larger than
  `maxFileKb`, and any file past `maxFiles`.
- **Secrets.** Every file is scanned with dop's own secret patterns (the ones that redact a task's output) before it
  is stored. A file that holds a secret-looking string (an access key, a token, a private key, a password in a URL,
  `password: <value>`) is **not stored at all**. It is listed as **flagged** on the card with the kind of secret and
  the line, never the value. A placeholder (`password: <your-password>`, `${TOKEN}`, `xxxx`) is not a secret. Remove
  the secret from the file (and rotate it): the next read takes the file.
- Each file is cut by its headings into chunks of about 1 400 characters; the first chunk names the file's title and
  its tags. Chunks are found like the docs of a Service: in the knowledge a task's triage, plan and agent steps are given
  and the steps' `search_knowledge`; in a task's chat (given and searched; a chat without a task only what sits on the company node itself)
  and in Suggest answers; and by people on the Knowledge page.

## Where a file goes

In this order:

1. Its **front matter**: `node: org:<unit>` or `service:<name>`, `service: <name>`, `team: <unit>`,
   `department: <unit>`, or `owner: <unit or service>` when that is a node of the tree.
2. The longest **folder rule** (`knowledge.folders`) its path is under.
3. What a person picked for it in **Needs a place** (it follows the file when it is renamed).
4. The **default node**, and the file waits in **Needs a place**.

**Needs a place** (Knowledge → Needs a place) lists every file nothing placed, with a suggestion: the org unit or
service whose name its folders, tags, title and words share, and where the files it links to sit. A person picks a
node (the suggestion or another); the file's chunks move there at once. dop never places a file by itself. Front
matter that names a node the tree does not have is shown with the file, so the tree or the file can be fixed.

## Links

`[[wiki links]]` (also `[[Note|alias]]`, `[[Note#Heading]]`, `![[embeds]]`) and relative Markdown links
(a link like `../runbooks/deploy.md` in round brackets after its text) are kept with their file. A wiki link with a bare name resolves as Obsidian does:
the file of that name in the same folder, else the one with the shortest path; a link with a path resolves from the
root or from the file's folder. Links inside code are not links. The card counts the links that resolve and the ones
that point nowhere (a page not written yet, a typo), and the relations they make between nodes ("Payments → Platform:
4 links"). A file's page (`GET /api/knowledge/kb/file`) lists its links out and the files that link to it.

## Watching the repository

- **Polling.** Every `knowledge.repoEvery` of the Policy (default 15 minutes, at least 1 minute) dop looks at the
  branch head: one request. When it did not move, nothing else happens.
- **Push webhook.** A push makes dop look at once instead of waiting (see "Webhook" below).
- **Read now** on the card does the same by hand.

When the commit moved, dop lists the tree of the new commit once and compares each file's blob id with the one it
keeps: only the files that changed are read. A file that went is dropped (its chunks and links); a file whose blob
now sits under another path is a **rename**, and what a person picked for it follows it. Each file is stored in one
transaction: its chunks, its links and its blob id change together, so a search never sees half a file. When the
settings (`knowledge`) or the tree's nodes change, every file is placed again at the next read.

dop keeps no history of old versions: chunks carry the commit they were read at, and a task that used a chunk records
it with that commit and the chunk's content hash ("knowledge as of <commit>"). The old text is in git at that commit.

## What a chunk keeps, and the change event

Every chunk keeps its repository, path, the commit it was read at, its heading, its exact text and a hash of that
text. Its stable reference is `kb:<name>/<path>#<hash>` (`kbChunkRef`): it stays the same when the file is read again
with the same text, and changes when the text does. A file's page lists each chunk with its `ref`.

Each read that changed files emits one event to the listeners of `KbSync.onChange`: the source, the commit before and
after, and per file `added`, `changed`, `removed` or `renamed` (with the old path), the chunk refs stored now and the
ones that went. Internal files are in it, marked `internal`; a listener that shows anything must hold to the same
readers.

**Future: claims (kurwadb ADR 0021).** Facts may become claims: who said it, what it rests on (a note and a quote that
must appear word for word in the source), valid from/to. A claim on a knowledge-base chunk would keep the chunk's ref
and commit; on a change event its quote is checked again in the new text, and a claim whose quote is gone is marked
"in doubt" for a person to decide (never retired by itself). Nothing of claims is built in dop yet.

## Internal files

A file labelled internal (`label: internal`, or a path in `knowledge.internal`) is stored under a key of its own, and
the store leaves it out of **every** search, page of chunks and read unless core asks for it on behalf of a reader the
Policy allows:

```yaml
kind: Policy
spec:
  knowledge:
    internal:
      readers: [platform-leads, anna]   # people (names or roles); default the W1 approvers
      agents: [sre-oncall]              # Agents whose tasks are given internal files; default none
```

- A person not in `readers` does not see internal files: not in the search, not on the card (only their number), not
  in Needs a place, not as a link target.
- A task's agent gets them (in its context, `search_knowledge`, `read_doc`) only when its Agent is in `agents`.
- MCP tokens and the Hyperhands service never get them, whatever the Policy says.
- Widening the list is a Policy change: it waits for approval like any Policy change.

## Search in other languages

The text index stems English only: a query in another language (Russian, German) does not find an English note by
the stems of its words, only by the words it shares (names, commands, error messages). With the embedding model
loaded (the store's vectors), the search also ranks by meaning across languages. Write the handbook in one language,
or keep the words people search for (service names, commands) in it.

## Webhook

Point the repository's push webhook at

```
POST https://<dop>/api/hooks/knowledge/<name>
```

(`<name>` is the name the repository is read as). Gitea and GitHub push payloads are understood (Content type `application/json`; events: push; on GitHub: Settings → Webhooks → Add webhook, "Just the push event"). A push to another
branch than the one read, or of a commit already read, changes nothing; a payload of another repository is refused
(404), and so is an unknown name. A ping event answers that the webhook reaches dop. The webhook is only a doorbell: dop never
takes content from it, it reads the repository itself with its read-only token, at most once every 30 seconds per
repository; a burst of webhooks is refused with 429. The card shows the last ring. Nothing of the body is trusted
beyond "read now", so no secret is needed; to take only webhooks from the repository itself, give it a **secret**:

1. Make a long random value (`openssl rand -hex 32`) and store it in Connections → Add as a connection of
   kind **Webhook secret** (for example `handbook-hook`).
2. Name it in the knowledge base: `knowledge.webhookSecret: handbook-hook`.
3. Put the same value in the webhook's **Secret** field (GitHub and Gitea both have one).

dop then checks the HMAC-SHA256 of the body: GitHub's `X-Hub-Signature-256: sha256=<hex>`, Gitea's
`X-Gitea-Signature: <hex>`, in constant time. An unsigned webhook, or one with another signature, is refused with
401 and the card says so (at most one audit row a minute). Without a webhook the polling interval applies.

## API

| Call | |
|---|---|
| `GET /api/knowledge/kb` | the cards and Needs a place, as the person may see them |
| `GET /api/knowledge/kb/files?source=` | the files of one knowledge base: node, chunks, commit, internal |
| `GET /api/knowledge/kb/file?source=&path=` | one file: its chunks (with the commit), links out and in |
| `POST /api/knowledge/kb/read {source}` | read now; answers counts |
| `POST /api/knowledge/kb/place {source, path, node}` | a person places a file |
| `POST /api/hooks/knowledge/<name>` | the push webhook (no sign-in; a doorbell; signed when `knowledge.webhookSecret` is set) |
| `GET /api/repositories/available?credential=` | what a gitea-token, github-token or github-app sign-in sees (`host`, names only) |
