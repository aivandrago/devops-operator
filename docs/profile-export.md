# Profile export and import

A profile can leave dop as one file and come back, on the same server or another one:

| File | What is in it | Who may make it |
|---|---|---|
| YAML (`hs.dop.yaml`) | The profile's own resources (Workspace, Policy, models, credentials, tool servers, agents, playbooks, intakes, sources), its stored connections with their public fields, and optionally the confirmed knowledge facts. Every secret field is the placeholder `<fill in>`. | Any person of the profile (dashboard or `dop`), never an API token, an MCP token or a seat. |
| Encrypted (`hs.dop.age`) | The same, with every secret field filled, encrypted in the [age](https://age-encryption.org/v1) format for a passphrase or an age public key. | A person who types a **fresh one-time code** for the export, in the dashboard or in `dop`. Never a token, never a terminal on its old sign-in alone. |

Shared resources (no `metadata.workspace`) are not in the file; their names are listed under `metadata.shared`, so
the other side knows what it must have.

## Use it

Dashboard: **Settings → Profiles → Export and import**.

Terminal (`dop` 1.3 and later):

```sh
dop profile export hs > hs.dop.yaml                      # no secrets
dop profile export hs --facts > hs.dop.yaml              # with the confirmed knowledge facts
dop profile export hs --encrypt > hs.dop.age             # asks a passphrase twice and your one-time code
dop profile export hs --encrypt --recipient age1… > hs.dop.age   # for an age key instead of a passphrase
dop profile import hs hs.dop.age                         # asks the passphrase; --identity key.txt for an age key
```

The encrypted file is a normal age file: `age -d hs.dop.age` (passphrase) or `age -d -i key.txt hs.dop.age` opens it,
and a file made by `age -p` or `age -r` from such a YAML imports.

## What an import does

1. **The plan, first.** The file is read (and decrypted, with integrity checks) and compared with the profile: each
   resource is *new*, *changed*, *the same* or *invalid*, with its tier and a line-by-line diff; each connection is
   *with its secret*, *placeholder* or *no secret fields*; the number of facts. A file edited by hand after the export
   shows as such (its digest does not match). Nothing is stored.
2. **Proposals, never in force.** On "Propose these changes" (`dop profile import` asks `y/N`):
   - every new or changed resource is a **config proposal** in the Inbox, approved as any change is: a `now` one by
     any person, its author too; a W1 one by a second person who may approve W1 (or the solo owner, or anyone when the
     two-person rule is off);
   - facts come in as **proposed** facts on Knowledge → Review;
   - connections whose secrets are filled wait in **one import request** (W1, always): their secrets are kept, encrypted
     under this install's credential key, as hidden rows of the encrypted store, until a second person approves the
     request in Settings → Profiles (the solo owner with the button "Approve my own import"; with the two-person rule off any person
     signed in with a code). Approve stores them as connections; Reject deletes the hidden rows.
   - a connection still `<fill in>` is only listed: enter it in Connections → Every sign-in.
3. The workspace name in the file is replaced by the profile's own name; `spec.aliases` of the Workspace is dropped.

## Threat model

What it protects against:

- **A file at rest** (a laptop, a backup folder, a mail attachment): the YAML has no secret; the encrypted file is
  age with scrypt (work factor 2^18) or X25519, ChaCha20-Poly1305 in 64 KiB chunks and an authenticated header. A
  changed, cut or reordered file does not open. The strength of a passphrase file is the strength of the passphrase:
  dop asks for at least 12 characters; use several words, or an age key.
- **Someone with an API token, an MCP token or the Hyperhands seat**: they cannot export with secrets, nor import, nor
  approve an import. A script with `DOP_TOKEN` gets 403.
- **A stolen laptop with a signed-in `dop`** or an unattended browser: an export with secrets needs a one-time code
  typed for it (like a self-approval); a wrong code counts as a wrong sign-in (lock after five).
- **An import that slips something in**: nothing is in force before approval, the diff is shown first, secrets need a
  second person, and the normal tiers apply (a new Credential, a wider Policy or a new source is W1).
- **Guessing a passphrase through dop**: at most ten attempts to open encrypted files per person in ten minutes, each
  one a scrypt run. The run (about a second, 256 MiB) is off the server's main thread, so the rest of dop keeps
  answering; a work factor above 2^18 in an uploaded file is refused before any work.
- **Logs**: no decrypted value, passphrase or identity is logged or audited. The audit has `profile.exported` (who,
  how it was encrypted, the recipient key if any, connection names, counts, the file's sha256),
  `profile.import.proposed`, `profile.import.approved` and `profile.import.rejected`.

What it does not protect against:

- **The person themselves**: who may export with secrets can read every credential of the profile; this is the same
  power as entering them. Remove a person (`api user rm`) to take it away.
- **The server**: core decrypts on import and encrypts on export, so the passphrase (or the age identity, on import)
  travels to it over HTTPS and is used in memory for that request only, never stored. A compromised core already
  holds every secret; the passphrase adds nothing it did not have, but do not reuse a passphrase from elsewhere. For
  a file core may not open later, encrypt to an age key whose identity stays offline, and import by typing it only on
  the server that should receive the secrets.
- **The browser**: the dashboard downloads the file through the page; a malicious browser extension sees what the page
  sees.
- **The YAML with filled values**: if you fill `<fill in>` by hand in a plain YAML, that file holds secrets in clear.
  The import treats them as secrets (a W1 request), but protecting the file is up to you: prefer the encrypted export.

## The API

All under the profile's base (`/` or `/w/<profile>`), for a person (dashboard session made with a code, or a device
session):

| | |
|---|---|
| `GET /api/profile/export?facts=1` | `{ name, yaml, placeholders, facts }` |
| `POST /api/profile/export/encrypted` | `{ passphrase \| recipient, facts?, totp }` → `{ name, file (base64), bytes, sha256 }` |
| `POST /api/profile/import/plan` | `{ yaml }` or `{ file (base64), passphrase \| identity }` → the plan |
| `POST /api/profile/import` | the same body (+ `why`) → `{ proposals, request, facts, placeholders, failed }` |
| `GET /api/profile/imports` | the import requests |
| `POST /api/profile/imports/<id>/approve` | `{ comment?, solo?, confirm? }` |
| `POST /api/profile/imports/<id>/reject` | `{ comment? }` |
