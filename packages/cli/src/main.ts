#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HELP, audit, get, schema, validate, type Io } from './commands.js';
import { task } from './task.js';
import { secret } from './secret.js';
import { dockerProxy } from './docker-proxy.js';
import { egressRelay } from './egress-relay.js';
import { api, serve } from './serve.js';
import { operators } from './operators.js';
import { config } from './config.js';
import { doctor } from './doctor.js';
import { findings } from './findings.js';

export async function run(argv: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'validate': return validate(rest, io);
    case 'get': return get(rest, io);
    case 'schema': return schema(rest, io);
    case 'audit': return audit(rest, io);
    case 'task': return task(rest, io);
    case 'secret': return secret(rest, io);
    case 'docker-proxy': return dockerProxy(rest, io);
    case 'egress-relay': return egressRelay(rest, io);
    case 'serve': return serve(rest, io);
    case 'api': return api(rest, io);
    case 'operators': return operators(rest, io);
    case 'config': return config(rest, io);
    case 'doctor': return doctor(rest, io);
    case 'findings': return findings(rest, io);
    case undefined: case 'help': case '--help': case '-h': io.out(HELP); return 0;
    default: io.err(`unknown command "${cmd}"\n\n${HELP}`); return 2;
  }
}

const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const io: Io = { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') };
  run(process.argv.slice(2), io).then(
    (code) => { process.exitCode = code; },
    (e: unknown) => { io.err(e instanceof Error ? e.message : String(e)); process.exitCode = 2; },
  );
}
