#!/usr/bin/env node
// The store module (a Node package with its native addon) for one platform, into a node_modules folder:
//   node hack/fetch-store-module.mjs <os>-<arch> <node_modules>
// hack/store-module.json names the release and the SHA-256 of each platform's archive; an archive that differs is
// refused, wherever it came from. DOP_STORE_MODULE_URL replaces the address: another https address or a local folder.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [platform, modules] = process.argv.slice(2);
const lock = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'store-module.json'), 'utf8'));
const want = platform && Object.hasOwn(lock.sha256, platform) ? lock.sha256[platform] : undefined;
if (!modules || want === undefined) { console.error(`usage: fetch-store-module.mjs <${Object.keys(lock.sha256).join('|')}> <node_modules>`); process.exit(2); }
const name = `kurwa-node-${lock.version}-${platform}.tar.gz`;
const from = (process.env.DOP_STORE_MODULE_URL?.trim() || lock.url).replace(/\/+$/, '');

async function get() {
  if (!/^https?:\/\//.test(from)) return readFileSync(join(from.replace(/^file:\/\//, ''), name));
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`${from}/${name}`, { signal: AbortSignal.timeout(120_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (i >= 4) throw new Error(`${from}/${name}: ${e.message}`);
      await new Promise((done) => setTimeout(done, i * 3000));
    }
  }
}

const body = await get();
const got = createHash('sha256').update(body).digest('hex');
if (got !== want) { console.error(`${name}: checksum mismatch (${got}, hack/store-module.json has ${want || 'none'}): nothing installed`); process.exit(1); }
const scope = join(modules, '@kurwa');
mkdirSync(scope, { recursive: true });
const tmp = mkdtempSync(join(scope, '.tmp-'));
try {
  writeFileSync(join(tmp, name), body);
  execFileSync('tar', ['-xzf', join(tmp, name), '-C', tmp, '--no-same-owner']);
  if (!existsSync(join(tmp, 'kurwa-node', `kurwa.${platform}.node`))) throw new Error(`${name} holds no addon for ${platform}`);
  rmSync(join(scope, 'core'), { recursive: true, force: true });
  renameSync(join(tmp, 'kurwa-node'), join(scope, 'core'));
} finally { rmSync(tmp, { recursive: true, force: true }); }
console.log(`store module ${lock.version} (${platform}) in ${join(scope, 'core')}`);
