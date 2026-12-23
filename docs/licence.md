# Licence

dop is free to use: our releases need no licence file and run with the check below switched off. This page describes
the check that exists in the code (`DOP_LICENCE_CHECK=1`) for builds that turn it on.

A licence is an offline file signed by us. dop checks it against public keys built into the image and never phones
home: nothing about the install, its use or its licence leaves the machine.

The check is **off by default**. It is on only with `DOP_LICENCE_CHECK=1` in core's environment (and the pollers'
pods ignore it: they take no work of their own).

## What it does when on

| State | When | What works |
|---|---|---|
| trial | no licence file yet; 30 days from the first start with the check on | everything; the dashboard says how many days are left |
| licensed | a valid file, today between `issued` and `expires` | everything; the last 30 days are shown on the dashboard |
| read-only | the trial or the licence ended, the file is not ours, or it was changed | the dashboard, every read of the API, exports, `backup`, `audit verify`, the kill switch and the stop buttons; no ticket is taken, nothing is changed (the API answers `402`) |

Read-only never deletes or locks data: install a licence and work goes on at the next tick (within a minute).
The trial start is kept in `<data>/licence-trial.json`; a clock set back does not give days back.

## Install a licence

```sh
dop admin licence check acme.licence.json        # the signature and the dates, nothing installed
dop admin licence install acme.licence.json      # copies it to <data>/licence.json
dop admin licence show                           # trial, licensed until …, or read-only and why
```

In Kubernetes, put the file in a Secret, mount it, and set `DOP_LICENCE_FILE` to its path; in compose, put it into
the data volume with `licence install`. `doctor` shows the state as one line.

The file:

```json
{
  "licence": { "id": "L-2027-001", "customer": "Acme GmbH", "issued": "2027-01-01", "expires": "2027-12-31", "seats": 10 },
  "sig": "<ed25519 signature, base64>"
}
```

`seats` and `profiles` are shown, not enforced, in 0.1.

## Issuing (for us)

The signing key is an ed25519 key kept offline (mode 600, never in a repository). Its public half is in
`LICENCE_KEYS` in `packages/core/src/licence.ts`; a new key is added at the front and old ones stay, so licences
signed before keep working.

```sh
node hack/licence-sign.mjs licence-signing.pem --id L-2027-001 --customer "Acme GmbH" --expires 2027-12-31 --seats 10 > acme.licence.json
dop admin licence check acme.licence.json
```

The signature covers the `licence` object as JSON with its keys sorted and no spaces.
