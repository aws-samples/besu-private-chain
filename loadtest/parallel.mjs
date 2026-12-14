#!/usr/bin/env node
// Runs several bench.mjs processes side by side and sums their results per step, so a single
// Node event loop on the load generator isn't the bottleneck.
//
//   node parallel.mjs --procs 4 --rpc <url> --mode transfer --rates 4000,6000,8000 --duration 60
//   node parallel.mjs --procs 8 --rpc <url> --mode read --concurrency 32,64 --duration 30
//
// Write modes: each process gets rate/procs and its own random seed (disjoint sender accounts).
// Read mode: each process runs the full concurrency, so totals are procs x concurrency.
// Saturation stopping is disabled in children (they'd stop at different steps); judge totals here.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const get = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const PROCS = Number(get('procs', 4));
const MODE = get('mode', 'transfer');
const RATES = get('rates', '4000').split(',').map(Number);
const passthrough = [];
for (let i = 0; i < argv.length; i++) {
  if (['--procs', '--rates', '--out'].includes(argv[i])) { i++; continue; }
  passthrough.push(argv[i]);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outs = Array.from({ length: PROCS }, (_, p) => `par-${MODE}-${stamp}-p${p}.json`);
const childRates = RATES.map((r) => Math.round(r / PROCS)).join(',');

await Promise.all(
  outs.map(
    (out, p) =>
      new Promise((resolve, reject) => {
        const args = ['bench.mjs', ...passthrough, '--out', out, '--no-stop'];
        if (MODE !== 'read') args.push('--rates', childRates);
        const c = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
        c.stdout.on('data', (d) => process.stdout.write(String(d).split('\n').filter((l) => l && !l.startsWith('{')).map((l) => `[p${p}] ${l}`).join('\n') + '\n'));
        c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`p${p} exited ${code}`))));
      }),
  ),
);

const runs = outs.map((o) => JSON.parse(readFileSync(o, 'utf8')));
const steps = Math.min(...runs.map((r) => r.results.length));
const agg = [];
for (let s = 0; s < steps; s++) {
  const rs = runs.map((r) => r.results[s]);
  const sum = (f) => rs.reduce((a, r) => a + f(r), 0);
  const max = (f) => Math.max(...rs.map(f));
  if (MODE === 'read') {
    agg.push({ step: s, concurrencyTotal: sum((r) => r.concurrency), rps: +sum((r) => r.rps).toFixed(1), fail: sum((r) => r.fail), p50MsWorst: max((r) => r.latencyMs.p50), p99MsWorst: max((r) => r.latencyMs.p99) });
  } else {
    agg.push({
      step: s,
      offeredTps: sum((r) => r.offeredTps),
      includedTpsDuringWindow: +sum((r) => r.includedTpsDuringWindow).toFixed(1),
      accepted: sum((r) => r.accepted),
      rejected: sum((r) => r.rejected),
      included: sum((r) => r.included),
      inclusionRatio: +(sum((r) => r.included) / Math.max(1, sum((r) => r.accepted))).toFixed(4),
      latP50MsWorst: max((r) => r.inclusionLatencyMs.p50 ?? 0),
      latP99MsWorst: max((r) => r.inclusionLatencyMs.p99 ?? 0),
      rpcP99MsWorst: max((r) => r.rpcBatchLatencyMs.p99 ?? 0),
      maxSendS: max((r) => r.actualSendS),
      blockMaxIntervalS: max((r) => r.blocks.maxIntervalS ?? 0),
      maxTxPerBlock: max((r) => r.blocks.maxTxPerBlock),
      avgGasUsedPct: max((r) => r.blocks.avgGasUsedPct),
      maxGasUsedPct: max((r) => r.blocks.maxGasUsedPct),
    });
  }
}
const out = `par-${MODE}-${stamp}-total.json`;
writeFileSync(out, JSON.stringify({ procs: PROCS, mode: MODE, steps: agg }, null, 2));
for (const a of agg) console.log('TOTAL ' + JSON.stringify(a));
console.log(`aggregate written to ${out}`);
