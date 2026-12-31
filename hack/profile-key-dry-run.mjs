#!/usr/bin/env node
// profile-key-dry-run.mjs: the first-start move to a key of its own per profile (issue 574), run on a COPY of a store,
// never on the store a dop serves. For each profile it moves the config record, seals the sign-in files again, then
// opens every connection and every person's seed with the new key, and prints the rows per profile and the time.
//
//   (build first: npx tsc -b)  DOP_STORE=… (the copy's store settings) \
//   node hack/profile-key-dry-run.mjs --copy --data <data dir of the copy> --store-key <key file> --ws a,b,c
//
// --copy is required: it says that the store this points at is a copy that may be changed. Prints no secret.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectionStoreFor, moveProfileKey, openProfileConfig, peopleStoreFor, profileKeyState, profileMaster } from '@devops-operator/state';
import { resealProfileFiles } from '@devops-operator/core';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
if (!process.argv.includes('--copy')) { console.error('refused: give --copy to say the store is a copy (never run this on a served store)'); process.exit(2); }
const data = arg('data'), keyFile = arg('store-key'), wss = (arg('ws') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (!data || !keyFile || !wss.length) { console.error('usage: --copy --data <dir> --store-key <file> --ws a,b,c'); process.exit(2); }
const key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
if (key.length !== 32) { console.error(`${keyFile} is not a key of the credential store`); process.exit(2); }
const master = () => key;

let bad = 0;
const total = process.hrtime.bigint();
for (const ws of wss) {
  const config = openProfileConfig(data, ws);
  try {
    const before = profileKeyState(config);
    const t0 = process.hrtime.bigint();
    const mv = moveProfileKey(config, ws, master);
    const files = resealProfileFiles(join(data, ws), config, key) ?? {};
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    // everything opens with the profile's key now, and nothing with the store key alone
    const k = profileMaster(config, master);
    const conns = connectionStoreFor(config, ws, k), people = peopleStoreFor(config, ws, k);
    let open = 0, failed = 0;
    for (const c of conns.list()) { try { conns.open(c.name); open++; } catch { failed++; } }
    for (const p of people.list()) { try { people.secret(p.name); open++; } catch { failed++; } }
    bad += failed;
    console.log(JSON.stringify({ profile: ws, before, after: profileKeyState(config), moved: mv.moved, connections: mv.connections, people: mv.people, roles: mv.roles, files, opened: open, failed, ms: Math.round(ms) }));
  } catch (e) {
    bad++;
    console.log(JSON.stringify({ profile: ws, error: String(e?.message ?? e) }));
  } finally { config.close(); }
}
console.log(JSON.stringify({ total_ms: Math.round(Number(process.hrtime.bigint() - total) / 1e6), failed: bad }));
process.exit(bad ? 1 : 0);
