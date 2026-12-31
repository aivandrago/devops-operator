# Changelog fragments

A pull request does not edit `CHANGELOG.md`. It adds one file here, `changelog.d/<short-name>.md` (the branch name
without its `feat/` or `fix/` is a good name; lower case, digits and `-`), with its entries in the style of
`CHANGELOG.md`: `- ` items with a bold title, optionally under `### Added`, `### Changed`, `### Deprecated`,
`### Removed`, `### Fixed` or `### Security`. Items without a heading join the plain list at the top of `Unreleased`.

```markdown
### Fixed

- **The Inbox opens at once.** What was slow, what changed, how it was measured.
```

An item a person must act on when updating starts with **Needs a step from you:** (docs/upgrade.md). A later pull
request that changes the same thing edits or extends that fragment, or adds its own.

At release time `node hack/changelog-fold.mjs --release <version>` folds every fragment into `CHANGELOG.md`, moves
`Unreleased` under the version and deletes the fragments (docs/release.md); `--dry-run` shows the result,
`--check` only checks the fragments (a test runs it too).
