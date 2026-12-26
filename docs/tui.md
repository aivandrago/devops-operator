# dop in a terminal: `dop login` and `dop tui`

`dop` is the terminal client of a DOP Operator that runs somewhere else, for example on a server you reach at
`https://dop.example.com`. It shows the Inbox, the work, the tasks with their live log, the sources, the fleet, the
settings proposals, the audit and the knowledge questions. You answer decisions and knowledge questions, approve or
reject steps and proposals, and stop tasks from it.
It works well over a slow link. You need no mouse.

It signs in **as you, never as a bot**. You confirm the terminal once in the dashboard, signed in with your name and
one-time code. After that it acts with your name and your roles, under the same rules as the dashboard.

## Install

macOS (Apple Silicon or Intel) and Linux, one self-contained binary:

```sh
curl -fsSL https://registry.hypersurgery.dev/dop/install.sh | sh
```

The script downloads `dop-<os>-<arch>` and checks it against `SHA256SUMS`. It installs the binary as
`~/.local/bin/dop` (`DOP_BIN_DIR` changes the folder, `DOP_VERSION` picks a version). The files are listed under
`https://registry.hypersurgery.dev/dop/releases/download/v<version>/`.

The macOS binary has an ad-hoc signature, but Apple has not notarized it. A copy downloaded with a browser carries a
quarantine flag, and Gatekeeper then refuses to open it. Remove the flag once (the install script already does this):

```sh
xattr -d com.apple.quarantine ~/.local/bin/dop
```

From source, the full CLI has the same commands: `dop login | tui | whoami | logout | contexts | use | profile`.

## Sign in

```sh
dop login https://dop.example.com            # --device "work laptop" to name it; --no-browser
```

1. The terminal shows a code, `BCDF-GHJK`, and opens `https://dop.example.com/#device/BCDF-GHJK`.
2. Sign in there with your name and the 6-digit code from your authenticator app.
3. Check that the page shows the same code and your device's name, then click **Confirm: sign in as \<you\>**.
   If you did not start the request yourself, click **Deny**.
4. The terminal continues by itself: `Signed in to … as <you> on <device>`.

The code ends after 10 minutes. `dop login` takes no token. An API token or `DOP_TOKEN` belongs to a script, not to
you, so the command refuses `--token`.

**Where the session is kept:** on macOS, in the login Keychain (service `dop`, the address as the account). Elsewhere,
or with `DOP_KEYCHAIN=off`, in `~/.config/dop/credentials.json` (mode 600, in a 700 folder). `DOP_CONFIG_DIR` moves
that folder.

**How long it lasts:** the access token lives one hour and the terminal refreshes it by itself. The session stays
valid until 30 days after its last use, and 90 days at most. Then run `dop login` again.

**Ending it:** run `dop logout`, which ends the session on the server too. You can also click **Revoke** in the
dashboard, under **Settings → Devices**. A person who approves W1 changes sees there, and can end, everybody's
devices (a lost laptop). Removing a person (`api user rm`) ends all of their devices.

```sh
dop whoami        # anna (platform-lead) on https://dop.example.com (context dop.example.com), profile acme, device anna@mac
```

## Several dops: contexts

Every address you sign in to is a context, as in kubectl. The one you signed in to last, or picked with `dop use`, is
the current one: `dop tui`, `dop whoami`, `dop logout` and `dop profile` work on it.

```sh
dop login https://dop.example.com --name prod        # default name: the host (dop.example.com)
dop login https://dop.example.com/w/staging           # default name: dop.example.com-staging
dop contexts
#    NAME                     ADDRESS                            PERSON  DEVICE    KEPT IN
# *  dop.example.com-staging  https://dop.example.com/w/staging  anna    anna@mac  Keychain
#    prod                     https://dop.example.com            anna    anna@mac  Keychain
dop use prod                                          # now using prod: https://dop.example.com as anna
dop tui --context dop.example.com-staging             # one command against another context
DOP_CONTEXT=prod dop whoami                           # the same for scripts
dop logout prod                                       # ends that session (on the server too) and forgets it
```

Each context has its own session, kept as before: in the Keychain on macOS (the address as the account), else in
`credentials.json` (mode 600). `config.json` holds only the names, addresses, people and devices, never a token. A
`config.json` of dop 1.2 and older has no names: they are made from the addresses when it is read and written at the
next sign-in or refresh, so nothing has to be done. The `?` help of the app shows the context in use.

## Preferences

The dashboard keeps each person's choices on the server (theme, Canvas, folded sections, filters…, per profile and
for all profiles), so they follow you to another browser. The app reads the ones it has: `tui.start` (the first
screen when `--screen` is not given), `tui.numbers` (the exact numbers of `i`; pressing `i` saves it) and `tui.ascii`
(ASCII when `DOP_ASCII` is not set). An older dop without them: the defaults. API and MCP tokens have no preferences.

## Export and import a profile

```sh
dop profile export hs > hs.yaml                       # YAML, no secrets: each secret is a placeholder "<fill in>"
dop profile export hs --facts > hs.yaml               # with the knowledge facts
dop profile export hs --encrypt > hs.dop.age          # an age file WITH the secrets: asks a passphrase twice
dop profile export hs --encrypt --recipient age1… > hs.dop.age   # for an age public key instead of a passphrase
dop profile import hs hs.dop.age                      # asks the passphrase; or --identity key.txt
dop profile import hs hs.yaml                         # shows the diff, asks "Propose these changes?"; --yes for scripts
```

- `<profile>` is the profile's name. When the context is another profile of the same address, the terminal uses
  `/w/<profile>`; a context of the form `…/w/<other>` is refused (sign in to that profile, or pick its context).
- An encrypted export needs a fresh one-time code as well (the terminal asks for it) and a passphrase of at least 12
  characters. The file goes to stdout, so the command refuses to write it to a terminal. The server makes the file;
  the passphrase travels once, in the request, over the session's HTTPS, and is never printed or written down.
- An import never counts at once: the terminal shows what would change (resource by resource, with the changed lines,
  the connections with a secret given or a placeholder, the facts), then each change becomes a proposal in the Inbox.
  Secrets wait in an import request for a W1 approval in the dashboard.
- Scripts: `DOP_PASSPHRASE_FILE=<file>` (the passphrase on its first line) and `DOP_TOTP=<code>` instead of questions.

## Export and import knowledge

```sh
dop knowledge export hs > hs.knowledge.json                        # the knowledge only, JSON (no settings, no secrets)
dop knowledge export hs --node payments --format md --out ./kb      # one branch as Markdown files to edit
dop knowledge import hs ./kb                                        # the plan, then "Import this?"; --yes for scripts
dop knowledge undo hs I3                                            # the whole import back
```

See [knowledge-export.md](knowledge-export.md): the formats, the plan, keep-status and undo.

## The app

```sh
dop               # or: dop tui [address] [--screen tasks]
```

| Key | |
|---|---|
| `1`…`8` | Inbox · Our development · Tasks · Sources · Fleet · Proposals · Audit · Knowledge |
| `←` `→` | previous / next screen |
| `↑` `↓` `j` `k`, `PgUp` `PgDn` `Space`, `g` `G` | move |
| `Enter` | open the row; `Esc` back |
| `/` | search the screen (`Enter` keeps it, `Esc` clears it) |
| `Tab` | Fleet: clusters, servers, findings |
| `r` | load again (screens also follow live events) |
| `i` | Inbox and Sources: the exact numbers of the bars |
| `!` | stop everything in this workspace (asks a reason); while it is stopped, turn it off |
| `P` | switch the profile (the screen in view stays) |
| `?` | help (`↑` `↓` `Space` scroll it) · `q` quit · `Ctrl-L` redraw |

The dashboard's Inbox → Findings tab (Knowledge → Patterns until 2026-12-22, the Improve page before: findings by problem, proposals, Scan now)
has no screen here; Fleet's `Tab` still lists the findings. Open Findings in the browser.

**The Inbox** starts with one line: `3 need you →`, or `✓ All clear` when nothing waits for you. Thin bars sit on the
same line when there is room: **Spend** (today against the daily budget; ochre above 70 %, lingonberry at 100 %; no
budget, no bar), **Sources** (all feeds in one bar: pine flowing, fog silent or off, lingonberry failing; the label
reads `1 failing` when one fails) and **Jobs** (running against the parallel limit; only while jobs run). The numbers
are not printed until you press `i`. The count of what needs you is shown there and on the tab, nowhere else. It
counts what the dashboard counts; the knowledge questions count as one, whatever their number. They are one line,
`Knowledge: 6 quick questions →`, and `Enter` on it opens screen 8.

**Knowledge** (screen 8) asks the review questions of the shared memory one at a time, as the dashboard's Knowledge →
To review does: "Which is current: CI runs on runner ci-old or on ci-new?". Under the question are 2–4 answers that dop
prepared, its recommended one first with a line on why, then **Not sure — skip** and **Edit in the web…**.

| Key | |
|---|---|
| `1`…`9` | answer with that answer; the next question comes at once |
| `u` | undo the last answer (for 10 s) |
| `A` | Accept all recommended: a list of what dop recommends; `y` applies it as your answers, `n` cancels, `U` undoes that batch (SPEC §5.6.9) |
| `s` | skip: the question comes back in 7 days, or when the item changes |
| `e` | the item's address in the dashboard's Details; on your own computer it also opens there (not over SSH) |
| `←` `→` `Esc` | other screens; `Esc` goes back to the Inbox |

An answer is sent 10 s after the key, so `u` in that time changes nothing. The next answer, leaving the screen,
switching the profile or quitting sends it at once. Only a person answers: the terminal is signed in as you, and the
server refuses API and MCP tokens. Opening the screen lets dop word the questions in plain words with its small model,
as opening the page does (within the learn budget).

**Profiles:** `P` lists the profiles you are signed in to, with what needs you in each. `Enter` switches and keeps the
screen you are on, and `Esc` closes the list. Your name and the modes that apply (solo owner, anyone approves) are in
the help (`?`), not in the header.

**Production:** while something is wrong with production the title bar shows a red `PROD n` before the address
(an amber `STG n` when only staging has problems), the same count as the bell of the dashboard (`GET /api/prod`).
It follows the Inbox, which loads again every minute and on live events.

**Sources** has one bar of the feeds by state on top (pine flowing, ochre silent, fog paused or never on,
lingonberry failing). Below it each feed is one row: its name, its state, its last 24 hours as a sparkline (an hour
with errors in lingonberry) and one line: the last error, or the last look and today's count. `Enter` unfolds a feed:
what it is, the last look, who switched it last and why, what waits for it, a proposal that waits. `o` turns it on or
off.

**Stop everything** (`!`, on every screen) asks for a reason and then stops every command and every credential of
the workspace, as the dashboard's button does. While it is on, a lingonberry line under the tabs on every screen says
why, and `!` turns it off. The server's rules stand: anyone signed in stops everything, only the people who approve W1
changes turn it off again (the terminal shows the refusal).

In an open row:

- **A decision:** `1`–`4` answers with that option (with an optional note), `t` writes your own answer, `n` marks it
  as not needed. On an answered decision: `c` changes the answer, `o` reopens it.
- **An approval** (a task step): the tier and the environment are one chip, `W1 · staging` (production in
  lingonberry). `a` approves, with no comment. `x` rejects: it asks why, and the reject stays off until there is text
  (`Esc` cancels). A four-eyes step that you asked for yourself waits for a second person.
- **A settings proposal:** `a` approves as the second person, `x` rejects (it asks why, as for a step). The terminal does not send
  your own W1 proposal: it says that a second person approves it.
- **The solo owner** (`DOP_SOLO_OWNER`, the only person of the profile) approves their own W1 change or four-eyes step
  by typing its name, and also types a **fresh one-time code** (the dashboard needs neither: one button there, in a
  browser signed in with the code). A production command with the two-person rule off is confirmed in the terminal
  by typing the host name, as before (the dashboard has a button that names it). The terminal stays signed in for days, so the code shows that you are at the keyboard.
- **A task:** the plan, then the worker's log, live (the newest 200 lines first). `s` stops the task (with a reason)
  and `r` retries a blocked step.
- **A source or intake** (on Sources, the row itself): `o` turns it on or off, with a reason for the audit. Turning on
  a source that was never on makes a W1 proposal.

Everything you do is in the audit under your name, the same as in the dashboard.

**Slow links:** the screen redraws only the lines that changed. One event stream reports which screens changed. The
screen you are looking at loads again at most once a second, and the other screens load when you open them. The
audit and the task logs load only their newest rows, and a dropped stream reconnects by itself.

**Colours** follow dop's Nordic palette. The app uses truecolor where the terminal says it has it (iTerm2, WezTerm,
Ghostty, kitty, or `COLORTERM=truecolor`), 256 colours in Terminal.app, and 16 colours elsewhere. It sets no
background, so the screen reads in light and dark terminals. `DOP_THEME=light|dark` picks exact shades (by default
it reads `COLORFGBG`, else it uses mid tones), `DOP_COLOR=0|16|256|24` forces a depth, and `NO_COLOR=1` turns colour
off.

**Bars and signs** are Unicode blocks (`▏▎▍▌▋▊▉█`, sparklines `▁▂▃▄▅▆▇█`). A 16-colour terminal or the Linux console
gets ASCII bars (`[#####.....]`, sparklines `_.:-=+*#`). A locale that is not UTF-8 (`LANG=C`) gets the whole screen in
ASCII. `DOP_ASCII=1` forces ASCII, and `DOP_ASCII=0` forces Unicode.

## For the people who run dop

- The device sign-in needs people who sign in with a code (`dop admin api user add <name>`). Without them, and
  with `serve --no-auth`, `/api/device/…` answers 404.
- The API is described in [SPEC §11.3](SPEC.md). Sessions are kept as hashes in
  `data/<profile>/device-sessions.json` (600). Requests are rate-limited per address.
- Building the binaries: `hack/build-dop-binary.sh <out dir>` (Bun in a container; it checks the macOS code signature).
