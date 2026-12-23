#!/usr/bin/env node
/**
 * `devops-operator`: the old name of the full `dop` (docs/cli.md). The same commands, with a one-line note on stderr;
 * it goes away two releases after the rename.
 */
import { run } from './main.js';

const io = { out: (s: string) => process.stdout.write(s + '\n'), err: (s: string) => process.stderr.write(s + '\n') };
run(process.argv.slice(2), io, { legacy: true }).then(
  (code) => { process.exitCode = code; },
  (e: unknown) => { io.err(e instanceof Error ? e.message : String(e)); process.exitCode = 2; },
);
