# Supervise your own AI agents in dop: `dop watch`

Coding agents (Claude Code today; others through the same adapter interface) work on your machines, not in dop's
workers. `dop watch` follows what they do and ships it, as metadata, to the log of a **work item** on dop's board
"Our development". In the dashboard, Inbox → Tasks → the item shows its progress Timeline and, under it, a live
**Terminal**: each command an agent runs, its exit status, the agent's own short notes, and the steps it reports.

No model is called: `dop watch` is plain code, and so is dop's side.

## What is sent, and what never is

| From a transcript | Sent | Example of what appears |
|---|---|---|
| The tool an agent calls | its name | `$ Read`, `$ Edit` |
| A shell command | its description and the **first line** of the command, cut at 200 characters | `$ Run the unit tests · npm test -- cart` |
| A shell command that names a secret file or a credential (`token`, `secret`, `.key`, `.pem`, `.env`, `kubeconfig`, …) | only that a command ran | `$ Read the token file · [command not shown: it names a secret or a credential]` |
| The result of a shell command | the exit status only (`exit 0`, `exit 1`, `failed`) | `↳ exit 1` |
| The result of any other tool | only `failed` when it failed | |
| The agent's own text | its first three short lines (a long report: its first line), each cut at 200 characters | `• Fixing it with integer cents.` |
| a `work.py update <key> --progress "…"` line (any command named `work` or `work.py` with `update`) | the progress line, as a step (the Terminal folds by steps) | `━━ Tests red: rounding in the total` |
| Tool output, file contents, diffs | **never** | |
| Prompts, the person's messages, the agent's thinking | **never** | |
| The environment, attachments, request records | **never** | |

Every line is redacted on your machine with the same patterns as dop's redactor (cloud keys, tokens, JWTs, private
keys, passwords in URLs, `password=…` and the like), and again by dop before it is stored. Terminal colour codes are
dropped. A file whose name looks like a secret is never opened.

`dop watch file` and `dop watch run` are different on purpose: there **you** choose a log file or a command whose
lines are sent (redacted). Use them for your own build or deploy logs, not for anything that prints secrets.

## Set it up

1. In the dashboard, Settings → MCP: make a token with the scope **work:report** only. It can report work and write
   the log of the items it started; it approves, answers and runs nothing.
2. Keep it for `dop watch` (it is read from stdin or a file, never from the command line):

   ```sh
   dop watch token set https://dop.example.com < ~/Downloads/work-token.txt
   dop watch token check
   ```

   It goes to the macOS Keychain, elsewhere to `~/.config/dop/watch-tokens.json` (mode 600). A token that can do more
   than report work is refused. A service may instead point `DOP_WATCH_TOKEN_FILE` at a file of mode 600.
3. Run it, or install it as a service:

   ```sh
   dop watch claude --dry-run                 # see what would be sent; nothing leaves the machine
   dop watch claude                           # follow ~/.claude/projects
   dop watch install --now -- claude          # a systemd user unit (Linux) or a LaunchAgent (macOS)
   sudo dop watch install --system --now -- claude --projects /home/dev/.claude/projects
   ```

## Which work item

- `--map work` (the default): the item a transcript names. An agent reports its work with
  a command named `work` or `work.py` with `start <key> "<title>"` / `update <key> --progress "…"` (a script of your
  own, e.g. `work.py start <key> …`); the first such line ties the transcript to that key, and what the agent
  did before it is sent too. An item that is not on the board yet is made with that key and title.
- `--map session`: one item per agent session (`session-<id>`).
- `--map project`: one item per project folder (`project-<name>`).

Keys belong to the token that started an item: use the same token for `dop watch` as for the script that reports
the work, or the items will be two.

## The commands

```
dop watch claude [--projects DIR] [--tasks DIR]... [--map work|session|project] [--backfill MIN] [--since-hours H] [--inbox FILE]
dop watch file <path> --item <key> [--steps <regex>] [--stream out|note|cmd] [--from-start]
dop watch run <key> [--title <title>] -- <command…>
dop watch token set [<address>] [--from-file F] | check | remove
dop watch install [--system] [--now] [--name N] -- <watch arguments…>
```

- `--projects` (default `~/.claude/projects`): session transcripts and their sub-agents' transcripts.
  `--tasks DIR`: a folder of background-task outputs; only entries that link to an agent's JSONL transcript are read,
  a background shell's output file never is.
- Transcripts are read incrementally (byte offsets in `~/.local/state/dop/watch-claude.json`). A transcript seen for
  the first time sends what happened in the last `--backfill` minutes (default 10) and learns its item from the rest.
  Only transcripts written in the last `--since-hours` (default 24) are followed.
- `--every <seconds>` (default 5): how often lines are sent; at most 200 lines a call.
- `--to <address>` or `--context <name>`: which dop (default: the current context of `dop login`).
- `--dry-run [--out FILE]`: nothing is sent; the lines are written as JSON to stdout or the file.

## Messages from people

What a person writes in the chat of a work item (Inbox → Tasks → the item → Task chat) goes to the agent working on it.
With `--inbox FILE`, `dop watch claude` asks dop every 30 seconds for new messages on the items it ships to and appends
them to the file as JSON lines `{ "item", "id", "at", "by", "text" }`, for the agent or the person coordinating the
agents to read (`tail -f`). A message is a note: in dop it approves, answers and decides nothing; decisions and
approvals stay buttons in the dashboard.

## Stop it

- `systemctl --user disable --now dop-watch` (or `sudo systemctl disable --now dop-watch` for `--system`);
  on macOS `launchctl unload -w ~/Library/LaunchAgents/dev.hypersurgery.dop-watch.plist`.
- `dop watch token remove`, and revoke the token in Settings → MCP: dop then refuses anything it would send.
- In dop, a log is kept for its item: the newest 5,000 lines and 2 MB, deleted 30 days after the item ended.

## Other agents

An adapter turns one line of a transcript into log lines (`WatchAdapter` in `packages/cli/src/watch-claude.ts`). The
rules above are the contract every adapter keeps: names, descriptions, first command lines, statuses, short notes and
steps; never outputs, contents, prompts or the environment; redaction before anything leaves the machine.
