#!/usr/bin/env node
// Sign a licence for a client (docs/licence.md). Runs where the private key is; the key never goes anywhere else.
//
//   node hack/licence-sign.mjs <private key .pem> --id L-2027-001 --customer "Acme GmbH" --expires 2027-12-31 \
//     [--issued 2027-01-01] [--profiles 3] [--seats 10] [--features a,b] > acme.licence.json
//
// The key pair: openssl genpkey -algorithm ed25519 -out licence-signing.pem (mode 600, kept offline); its public
// half goes into LICENCE_KEYS in packages/core/src/licence.ts:
//   openssl pkey -in licence-signing.pem -pubout -outform DER | base64 -w0
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [keyFile, ...rest] = process.argv.slice(2);
const a = {};
for (let i = 0; i < rest.length; i += 2) a[rest[i].replace(/^--/, '')] = rest[i + 1];
if (!keyFile || !a.id || !a.customer || !a.expires) {
  console.error('usage: licence-sign.mjs <key.pem> --id <id> --customer <name> --expires YYYY-MM-DD [--issued YYYY-MM-DD] [--profiles n] [--seats n] [--features a,b]');
  process.exit(2);
}
const terms = { id: a.id, customer: a.customer, issued: a.issued ?? new Date().toISOString().slice(0, 10), expires: a.expires };
if (a.profiles) terms.profiles = Number(a.profiles);
if (a.seats) terms.seats = Number(a.seats);
if (a.features) terms.features = a.features.split(',').map((x) => x.trim()).filter(Boolean);
// the same canonical form as licenceBytes() in core: keys sorted at every level, no spaces
const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
const sig = sign(null, Buffer.from(JSON.stringify(sort(terms))), createPrivateKey(readFileSync(keyFile)));
process.stdout.write(`${JSON.stringify({ licence: terms, sig: sig.toString('base64') }, null, 2)}\n`);
