// Three poller pods that only say hello (heartbeat every 15 s) and never push: core behaves as on a cluster with
// external pollers, so it runs none itself and makes no outbound call for them.
//   node pods.mjs <internal base, e.g. http://127.0.0.1:8771/w/hs> <tokens dir>
import { readFileSync } from 'node:fs';
const [base, dir] = process.argv.slice(2);
const beat = async (g) => {
  try {
    const r = await fetch(`${base}/api/internal/pollers/beat`, { method: 'POST', headers: { Authorization: `Bearer ${readFileSync(`${dir}/${g}`, 'utf8').trim()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ pod: `perf-${g}`, groups: [g], version: 'perf' }) });
    await r.arrayBuffer();
  } catch { /* core not up yet */ }
};
const all = () => Promise.all(['intakes', 'sources', 'checks'].map(beat));
await all();
setInterval(all, 15_000);
