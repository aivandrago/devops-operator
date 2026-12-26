import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The record mode never loads node:sqlite (ADR 0001 §2.3): a process opens a profile in it, writes, reads, and a
// hook on the module loader fails the run if node:sqlite was asked for. The same script without the record mode
// loads it (the check itself works).
const ADDON = process.env.DOP_KURWA_ADDON;
const STATE = join(__dirname, '..', 'dist', 'index.js');

describe.skipIf(!ADDON)('the record mode without SQLite', () => {
  const run = (mode: string) => {
    const d = mkdtempSync(join(tmpdir(), 'dop-nosql-'));
    const script = join(d, 'run.mjs');
    writeFileSync(script, `
      import Module from 'node:module';
      const seen = [];
      const orig = Module._load;
      Module._load = function (req, ...a) { if (req === 'node:sqlite' || req === 'sqlite') seen.push(req); return orig.call(this, req, ...a); };
      // ESM imports too (import 'node:sqlite' / import('node:sqlite')), where the loader has synchronous hooks
      if (Module.registerHooks) Module.registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') seen.push('esm:' + spec); return next(spec, ctx); } });
      const st = await import(${JSON.stringify(STATE)});
      const s = st.openProfileState(${JSON.stringify(d)}, 'acme', { env: { ...process.env, DOP_STORE: ${JSON.stringify(mode)}, DOP_STORE_RECORD_NO_BACKUP: 'accept' }, log: () => {} });
      s.upsertTask({ key: 'K-1', workspace: 'acme', title: 't', state: 'New' });
      s.audit({ actor: 'core', kind: 'start' });
      s.markSeen('jira', 'x');
      if (!s.getTask('K-1')) throw new Error('no task');
      s.close();
      console.log(JSON.stringify({ seen }));
    `);
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').pop()!) as { seen: string[] };
  };
  it('is never loaded in DOP_STORE=kurwa-embedded', () => { expect(run('kurwa-embedded').seen).toEqual([]); });
  it('is loaded with SQLite as the record (the hook sees it)', () => { expect(run('').seen).toContain('node:sqlite'); });
});
