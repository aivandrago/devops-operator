// Preloaded into core (node --import ./probe.mjs): every 5 s one line of RSS, heap and event-loop delay to $PROBE_OUT.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { appendFileSync } from 'node:fs';
const out = process.env.PROBE_OUT ?? '/prof/samples.jsonl';
const h = monitorEventLoopDelay({ resolution: 10 });
h.enable();
const ms = (ns) => Math.round(ns / 1e4) / 100;
const t0 = Date.now();
setInterval(() => {
  const m = process.memoryUsage();
  const c = process.cpuUsage();
  appendFileSync(out, JSON.stringify({ t: Date.now(), up: Date.now() - t0, rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, cpuUser: c.user, cpuSys: c.system,
    elp: { p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max), mean: ms(h.mean) } }) + '\n');
  h.reset();
}, 5000).unref();
