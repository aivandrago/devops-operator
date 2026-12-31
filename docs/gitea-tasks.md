# Hand a task to dop through Gitea

dop takes work from Gitea issues: label an issue `dop` in a repository dop reads, and it becomes a dop task. dop
writes its plan and progress on the issue, does the work in a sandbox worker, and opens a pull request. A person
reviews and merges; dop never merges or deploys.

## 1. Once per repository (an admin)

1. A Gitea account for dop (for example `dop-bot`): not an admin, restricted, a collaborator with **Write** on only
   the repositories it works in. Its token has the scopes `write:repository` and `write:issue`, nothing else.
2. In dop: Connections → Every sign-in → Gitea, the server address and that token. Name the connection, for example
   `gitea-dop`. The token is stored encrypted and never reaches an agent or a worker.
3. Add from templates (Settings → Add):
   - a **Credential** `gitea-token` that names the connection and lists the repositories;
   - an **Intake** *Gitea issues* per repository, labels `[dop]`;
   - the playbook **Code change from an issue** with the agent **Developer (Gitea)**.
   A Credential, an Intake and a Playbook whose steps core does not run itself take effect at once. The Agent (it is
   granted tools and the credential) is W1: it takes effect when a second person (or the owner) approves it in the
   Inbox. Settings → Check shows the tier before you save.
4. Create the label `dop` in the repository.

## 2. Each task (anyone with access to the repository)

1. Open an issue. Write it as you would for a colleague:
   - **What** should change, in one or two sentences, in the title and the first lines.
   - **Where**: files, pages, commands, if you know them.
   - **Done when**: how you will check it (a test passes, the page shows X, the command prints Y).
   - **Not**: what must stay as it is.
2. Add the label `dop`. Within a minute dop takes it: the issue becomes the task `owner/repo#n` in the Inbox.
3. dop writes its plan on the issue. Answer its questions there; your comments are read as information for the task.
   Its notes on the issue (plan, progress, blocked) are drafts in Inbox → To send until a person sends them, unless
   the profile's Policy lets them go alone (`spec.outbox.auto: [status-note]`, a W1 change).
4. dop makes the change in its sandbox and opens a pull request that names the issue. The issue gets the link.
5. You review the pull request and merge it, or say on the issue what to change. Deploying stays a separate step,
   approved by a person.

## 3. Stop, change your mind

- **Close the issue** or **remove the label `dop`**: dop stops the task within a few minutes (the running step is
  aborted, its credentials revoked, its worker released). The pull request, if one was opened, stays for you to close.
- Edit the issue or comment on it: dop reads new comments while the task runs.

## 4. What dop can and cannot do here

- It reads the repository through core, works on a copy without `.git` and without any credential, and proposes the
  change as a pull request from its own branch. It never pushes to an existing branch, force-pushes, merges, tags,
  releases or deploys.
- Its steps follow the profile's Policy: W0 steps (a comment, a pull request) run by themselves, W1 steps wait for a
  person in the Inbox.
- At most the Policy's `wip` tasks run at once (two in a small install); the others wait their turn.
- Large files are fine: the agent finds the line (`find_in_files`), reads that part (`read_file` with `from_line`) and
  replaces one passage (`edit_file`), then puts the whole changed file into the pull request. A text file over 4 MiB
  it cannot change; a file it writes whole is at most 1 MiB.

## 5. Write issues dop can do

- Name the file and the exact passage (a heading, a sentence, a function). In a built or generated file, quote a few
  words that appear only there: the agent searches for them.
- One change per issue. "Done when" is what the agent checks before it opens the pull request; "Not" keeps it from
  touching more.
- If the work needs a command (tests, a build), say which one; the agent of the playbook may have no command server
  granted, and then it reports that it could not run it instead of guessing.
