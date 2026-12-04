// One driver for every networked store, so client overhead is the same for all.
// usage: node drv.mjs <target> <load N | exists | claim> [concurrency] [seconds]
//   target: redis:<host> | nats:<host> | restate:<host>
import Redis from "ioredis";
import { connect, StringCodec } from "nats";

const [target, mode, concArg, secArg] = process.argv.slice(2);
const [kind, host] = target.split(":");
const conc = Number(concArg ?? 8);
const seconds = Number(secArg ?? 10);
const TTL = 2592000;
const key = (n) => `seen.slack.C02PLAT.1733318281.${n}`; // dots only: valid for NATS KV, Redis and URLs

async function client() {
  if (kind === "redis") {
    const r = new Redis({ host, port: 6379, enableReadyCheck: false, maxRetriesPerRequest: 1 });
    return {
      has: async (k) => (await r.exists(k)) === 1,
      claim: async (k) => (await r.set(k, "1", "EX", TTL, "NX")) === "OK",
      close: () => r.quit(),
    };
  }
  if (kind === "nats") {
    const nc = await connect({ servers: `${host}:4222` });
    const kv = await nc.jetstream().views.kv("seen", { history: 1, ttl: TTL * 1000 });
    const one = StringCodec().encode("1");
    return {
      has: async (k) => (await kv.get(k)) != null,
      claim: async (k) => {
        try { await kv.create(k, one); return true; }
        catch (e) { if (String(e.message).includes("wrong last sequence") || e.api_error?.err_code === 10071) return false; throw e; }
      },
      close: () => nc.close(),
    };
  }
  if (kind === "restate") {
    const base = `http://${host}:8080/claim`;
    const call = async (k, h) => {
      const res = await fetch(`${base}/${encodeURIComponent(k)}/${h}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify("w"),
      });
      if (!res.ok) throw new Error(`restate ${res.status} ${await res.text()}`);
      return res.json();
    };
    return { has: (k) => call(k, "has"), claim: (k) => call(k, "claim"), close: () => {} };
  }
  throw new Error(`unknown target ${target}`);
}

const pct = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];

const c = await client();
if (mode === "load") {
  const total = Number(concArg);
  const workers = 64;
  let next = 0, errs = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: workers }, async () => {
    for (let n = next++; n < total; n = next++) { try { await c.claim(key(n)); } catch { errs++; } }
  }));
  console.log(`${target} load ${total} keys in ${((performance.now() - t0) / 1000).toFixed(1)} s, errors ${errs}`);
} else {
  if (mode === "exists" && !(await c.has(key(12345)))) throw new Error("key 12345 not loaded");
  const lat = [];
  let errs = 0, seq = 0;
  const run = `${process.pid}.${Date.now()}`;
  const deadline = performance.now() + seconds * 1000;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (performance.now() < deadline) {
      const t = performance.now();
      try {
        if (mode === "exists") await c.has(key(12345));
        else await c.claim(`once.step.${run}.${seq++}`);
        lat.push(performance.now() - t);
      } catch { errs++; }
    }
  }));
  lat.sort((a, b) => a - b);
  console.log(`${target} ${mode} c=${conc}: ${(lat.length / seconds).toFixed(0)} ops/s p50 ${pct(lat, 0.5).toFixed(3)} ms p99 ${pct(lat, 0.99).toFixed(3)} ms max ${lat[lat.length - 1].toFixed(1)} ms errors ${errs}`);
}
await c.close();
process.exit(0);
