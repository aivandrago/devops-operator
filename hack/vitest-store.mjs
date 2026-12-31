// Before the tests: the store module they run on. DOP_KURWA_ADDON names one; without it the pinned one of
// hack/store-module.json is put into node_modules once (its checksum is checked) and named for the tests: without the name
// those of the store itself would be skipped.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export default function setup() {
  if (process.env.DOP_KURWA_ADDON) return;
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const platform = `${process.platform}-${process.arch}`;
  const want = JSON.parse(readFileSync(join(root, 'hack/store-module.json'), 'utf8')).version;
  const at = join(root, 'node_modules/@kurwa/core');
  process.env.DOP_KURWA_ADDON = at;
  if (existsSync(join(at, `kurwa.${platform}.node`)) && JSON.parse(readFileSync(join(at, 'package.json'), 'utf8')).version === want) return;
  execFileSync(process.execPath, [join(root, 'hack/fetch-store-module.mjs'), platform, join(root, 'node_modules')], { stdio: 'inherit' });
}
