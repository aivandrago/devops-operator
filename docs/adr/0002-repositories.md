# ADR 0002: repositories as a list under one connection, with roles and owners

Status: accepted (owner, 2026-12-27). Built in four slices (SPEC §5.20): (a) the list and the Repositories page,
(b) roles, owners and routing of findings by owner, (c) team memory and skills from `.dop/`, (d) learned facts as
pull requests to the team's repository.

## 1. Context

A Gitea `Intake` reads the issues of exactly one repository. A profile that works in two repositories has two
Intakes, each with its own copy of the sign-in, the labels, the coordinator and the poll interval. The auto-filing
rule (`Policy.spec.improve.autoFile.tracker`) names one Intake, so every finding becomes a ticket in that one
repository, whichever team owns the service it is about. The knowledge tree (§5.6) already knows who owns what
(company → department → team → service), but nothing used it for tickets.

Teams also keep their own memory and playbooks next to their code. If dop keeps a copy of a team's knowledge in its own
store only, the team cannot review it the way it reviews everything else, and two copies drift.

## 2. Decision

1. **One connection per server, a list of repositories.** A Gitea Intake gets `repositories: [{ repository, as, … }]`.
   Each entry may override what is per repository (credential, labels, playbooks, environment, coordinator,
   doneStatus, enabled). The one-repository form (`repository`) stays valid; the two forms together are refused.
2. **Expanded on load, not stored twice.** The `Catalogue` expands a listed Intake into one run-time Intake per entry,
   named by `as` (default `<intake>-<repository name>`). Everything that runs on Intakes (trackers, Pollers, the seen
   marks, comments, closing, stopping, autoFile, the chat's issue form) sees ordinary one-repository Intakes and does
   not change. People edit, save, approve, export and copy the one document; the expanded entries are never saved.
   References check each expanded entry and report a problem on the document, with the entry's index.
3. **Migration keeps names.** Moving two old Intakes into one list keeps each old name in `as`, so open tasks, the
   tickets' sources (`gitea:<name>`), `autoFile.tracker` and `Workspace.intake` keep working without a change.
4. **Roles and an owner per repository.** `roles` (tickets, knowledge, skills; several allowed) and `owner` (a node of
   the knowledge tree). A repository without the role tickets is not polled.
5. **Findings route by owner.** With `autoFile.route: owner` a finding goes to the Tickets repository of the nearest
   owner up the tree from the finding's service; `tracker` is the company default; explicit `rules` (kinds, words →
   an intake) are checked first. Each would-be ticket shows and records why it goes where it goes.
6. **The team's repository is the source of truth for its memory.** dop reads `.dop/memory/` and `.dop/skills/` from
   Knowledge/Skills repositories and gives them to that team's tasks. A new fact about a node whose owner has a
   writable Knowledge repository is proposed as a pull request there; elsewhere it goes into dop's store as before.

## 3. Consequences

- No state migration: tickets, tasks and seen-marks are keyed by the intake name, which `as` keeps.
- A listed Intake with one invalid entry is invalid as a whole (as any document with an error), so a broken entry is
  never half-used; hot reload keeps the last good version.
- Settings shows the document's rows; Pollers, Sources and Services show the expanded intakes (one row per
  repository), each linking to the document.
- Routing by owner needs a tree. Without OrgUnits and Services every finding goes to the default, as before.
- Facts read from a repository are not edited in dop; Edit becomes a pull request. A repository that is wrong is fixed
  where it lives.

## 4. Not chosen

- **A new kind (`Repository`).** It would split one server's settings over many documents again and need its own
  approval rules; the Intake already has the sign-in, labels and coordinator.
- **Rewriting stored documents.** Old Intakes are read as they are; nothing is converted in config.db, so a rollback
  of the image reads the same configuration.
- **Routing in the model.** Where a ticket goes is plain code over the tree, so it is the same every time and can be
  shown before anything is filed.
