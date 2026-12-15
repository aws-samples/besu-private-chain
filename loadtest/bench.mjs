#!/usr/bin/env node
// Open-loop load generator for the Besu private chain.
//
// Sends pre-signed transactions at a fixed offered rate (independent of how fast the chain
// responds), then measures what the chain actually did: how many were accepted by RPC, how
// many were included in blocks, how long inclusion took, and how full the blocks were.
// Steps through increasing rates until the chain saturates.
//
// Usage:
//   node bench.mjs --rpc http://<vpce-dns> --mode transfer --rates 100,250,500,1000 --duration 60
//   node bench.mjs --rpc http://<vpce-dns> --mode read --concurrency 8,32,128 --duration 30
//
// Modes:
//   transfer  0-value legacy transfers (21k gas). Measures raw consensus/execution throughput.
//   contract  calls to a tiny counter contract (SLOAD + SSTORE per call, one slot per sender),
//             a stand-in for state-writing workloads like token transfers.
//   read      closed-loop eth_getBalance / eth_blockNumber at fixed concurrency (RPC read path).
//
// Each write step uses brand-new sender accounts (nonce 0), so a rejected tx in one step can't
// leave nonce gaps that poison later steps. The chain runs with min-gas-price=0 and an
// Istanbul-only genesis, so txs are legacy (type 0, EIP-155) with gasPrice 0 and need no funding.

import { Transaction, computeAddress, keccak256, toUtf8Bytes, getBytes, getCreateAddress } from 'ethers';
import { signAll, signLegacy, senderPrivateKey } from './signer.mjs';
import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------- args
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
  }, []),
);
const RPC = args.rpc ?? process.env.RPC_URL;
if (!RPC) {
  console.error('Missing --rpc <url>');
  process.exit(2);
}
const MODE = args.mode ?? 'transfer';
const DURATION_S = Number(args.duration ?? 60);
const RATES = (args.rates ?? '50,100,250,500,1000,1500,2000,3000').split(',').map(Number);
const CONCURRENCY = (args.concurrency ?? '8,32,128,256').split(',').map(Number);
const BATCH = Number(args.batch ?? 20); // txs per JSON-RPC batch request
const MAX_INFLIGHT = Number(args['max-inflight'] ?? 256); // concurrent HTTP requests
const DRAIN_S = Number(args.drain ?? 45); // max wait for stragglers after a step
const SENDERS = args.senders ? Number(args.senders) : undefined; // default: ~1 tx/s/sender
const STOP_ON_SATURATION = args['no-stop'] !== 'true';
const SEED = args.seed ?? randomBytes(8).toString('hex');
const OUT = args.out ?? `results-${MODE}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
const POLL_MS = 200;

// ---------------------------------------------------------------- rpc
let rpcId = 1;
async function rpcRaw(body) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
async function rpc(method, params = []) {
  const r = await rpcRaw({ jsonrpc: '2.0', id: rpcId++, method, params });
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}

// ---------------------------------------------------------------- stats helpers
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);
const summarize = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: s.length ? s[s.length - 1] : null };
};
const normErr = (m) => String(m).replace(/0x[0-9a-fA-F]+/g, '0x…').replace(/\d+/g, 'N').slice(0, 120);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- block watcher
// Tracks every new block; maps included tx hashes back to their send time.
const pending = new Map(); // txHash -> { sentAt, step }
const blocks = []; // { number, ts, observedAt, txCount, gasUsed, gasLimit }
const inclusions = []; // { step, latencyMs, observedAt }
let head = null;
let lagHits = 0; // times a validator didn't have a block another validator reported
let watching = true;
async function watchBlocks() {
  head = parseInt(await rpc('eth_blockNumber'), 16);
  while (watching) {
    try {
      const latest = parseInt(await rpc('eth_blockNumber'), 16);
      for (let n = head + 1; n <= latest; n++) {
        const b = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), false]);
        // The NLB spreads calls across validators, which can be a block apart: eth_blockNumber
        // may come from a node that's ahead of the one answering this call. Retry next poll.
        if (!b) {
          lagHits++;
          break;
        }
        const observedAt = Date.now();
        blocks.push({
          number: n,
          ts: parseInt(b.timestamp, 16),
          observedAt,
          txCount: b.transactions.length,
          gasUsed: parseInt(b.gasUsed, 16),
          gasLimit: parseInt(b.gasLimit, 16),
        });
        for (const h of b.transactions) {
          const p = pending.get(h);
          if (p) {
            inclusions.push({ step: p.step, latencyMs: observedAt - p.sentAt, observedAt });
            pending.delete(h);
          }
        }
        head = n;
      }
    } catch (e) {
      console.error('block watcher:', e.message);
    }
    await sleep(POLL_MS);
  }
}

// ---------------------------------------------------------------- tx building
async function buildStepTxs(step, rate, chainId, target) {
  const total = Math.round(rate * DURATION_S);
  const nSenders = SENDERS ?? Math.min(Math.max(rate, 50), 5000);
  const txs = await signAll({
    seed: SEED,
    step,
    nSenders,
    total,
    chainId,
    gasLimit: MODE === 'contract' ? 60000 : 21000,
    to: target,
  });
  // Cross-check the fast signer against ethers' decoder on the first tx of every step.
  const d = Transaction.from(txs[0].raw);
  const expectedFrom = computeAddress(senderPrivateKey(SEED, step, 0));
  if (d.from !== expectedFrom || d.hash !== txs[0].hash || d.chainId !== chainId || d.nonce !== 0) {
    throw new Error(`signer self-check failed: from=${d.from} expected=${expectedFrom} hash=${d.hash} vs ${txs[0].hash}`);
  }
  return { txs, nSenders };
}

// Counter contract (Istanbul-compatible, no PUSH0): runtime = sstore(caller, sload(caller) + 1).
//   runtime  33 54 6001 01 33 55 00                         CALLER SLOAD PUSH1 1 ADD CALLER SSTORE STOP
//   initcode 6008 600c 6000 39 6008 6000 f3 ++ runtime     CODECOPY(0, 12, 8); RETURN(0, 8)
const COUNTER_INITCODE = '0x6008600c60003960086000f3' + '3354600101335500';
async function deployCounter(chainId) {
  const pk = keccak256(toUtf8Bytes(`besu-bench-${SEED}-deployer`));
  const from = computeAddress(pk);
  const { raw, hash } = signLegacy(getBytes(pk), { chainId, nonce: 0, gasLimit: 200000, to: '0x', data: COUNTER_INITCODE });
  await rpc('eth_sendRawTransaction', [raw]);
  for (let i = 0; i < 60; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error('counter deploy reverted');
      const addr = r.contractAddress ?? getCreateAddress({ from, nonce: 0 });
      const code = await rpc('eth_getCode', [addr, 'latest']);
      if (code !== '0x3354600101335500') throw new Error(`unexpected runtime code ${code}`);
      return addr;
    }
    await sleep(500);
  }
  throw new Error('counter deploy not mined within 30s');
}

// ---------------------------------------------------------------- write step
async function runWriteStep(step, rate, chainId, target) {
  const tSign = Date.now();
  const { txs, nSenders } = await buildStepTxs(step, rate, chainId, target);
  const signMs = Date.now() - tSign;

  const errors = {};
  const batchLatency = [];
  let accepted = 0;
  let rejected = 0;
  let sent = 0;
  let inflight = 0;
  let maxLagTx = 0;
  const startBlock = head;
  const start = Date.now();
  const endAt = start + DURATION_S * 1000;

  const sendBatch = async (slice) => {
    inflight++;
    const t0 = Date.now();
    for (const t of slice) pending.set(t.hash, { sentAt: t0, step });
    try {
      const body = slice.map((t) => ({ jsonrpc: '2.0', id: rpcId++, method: 'eth_sendRawTransaction', params: [t.raw] }));
      const res = await rpcRaw(body.length === 1 ? body[0] : body);
      const items = Array.isArray(res) ? res : [res];
      for (let i = 0; i < slice.length; i++) {
        const r = items[i];
        if (r && !r.error) accepted++;
        else {
          rejected++;
          pending.delete(slice[i].hash);
          const k = normErr(r?.error?.message ?? 'missing response');
          errors[k] = (errors[k] ?? 0) + 1;
        }
      }
    } catch (e) {
      rejected += slice.length;
      for (const t of slice) pending.delete(t.hash);
      const k = normErr(e.message);
      errors[k] = (errors[k] ?? 0) + slice.length;
    } finally {
      batchLatency.push(Date.now() - t0);
      inflight--;
    }
  };

  const inFlightPromises = new Set();
  while (sent < txs.length) {
    const now = Date.now();
    const due = Math.min(txs.length, Math.floor(((now - start) / 1000) * rate));
    maxLagTx = Math.max(maxLagTx, due - sent);
    while (sent < due && inflight < MAX_INFLIGHT) {
      const n = Math.min(BATCH, due - sent);
      const p = sendBatch(txs.slice(sent, sent + n));
      inFlightPromises.add(p);
      p.finally(() => inFlightPromises.delete(p));
      sent += n;
    }
    await sleep(sent >= due ? 5 : 0);
  }
  await Promise.all(inFlightPromises);
  const sendEnd = Date.now();

  // Drain: wait for accepted txs to be included.
  const drainDeadline = sendEnd + DRAIN_S * 1000;
  const stepPending = () => {
    let c = 0;
    for (const v of pending.values()) if (v.step === step) c++;
    return c;
  };
  while (stepPending() > 0 && Date.now() < drainDeadline) await sleep(POLL_MS);
  const drainMs = Date.now() - sendEnd;
  const stuck = stepPending();
  for (const [h, v] of pending) if (v.step === step) pending.delete(h);

  const inc = inclusions.filter((x) => x.step === step);
  const inWindow = inc.filter((x) => x.observedAt <= endAt + 2 * POLL_MS).length;
  const stepBlocks = blocks.filter((b) => b.number > startBlock && b.observedAt <= sendEnd + drainMs);
  const gasPct = stepBlocks.map((b) => (100 * b.gasUsed) / b.gasLimit);
  const intervals = stepBlocks.slice(1).map((b, i) => b.ts - stepBlocks[i].ts);

  return {
    step,
    mode: MODE,
    offeredTps: rate,
    durationS: DURATION_S,
    senders: nSenders,
    signMs,
    actualSendS: +((sendEnd - start) / 1000).toFixed(2),
    maxGeneratorLagTx: maxLagTx,
    sent: txs.length,
    accepted,
    rejected,
    errors,
    included: inc.length,
    stuckAfterDrain: stuck,
    inclusionRatio: accepted ? +(inc.length / accepted).toFixed(4) : 0,
    includedTpsDuringWindow: +(inWindow / DURATION_S).toFixed(1),
    includedTpsOverall: +(inc.length / ((sendEnd - start + drainMs) / 1000)).toFixed(1),
    drainMs,
    inclusionLatencyMs: summarize(inc.map((x) => x.latencyMs)),
    rpcBatchLatencyMs: summarize(batchLatency),
    blocks: {
      count: stepBlocks.length,
      avgIntervalS: intervals.length ? +(intervals.reduce((a, b) => a + b, 0) / intervals.length).toFixed(2) : null,
      maxIntervalS: intervals.length ? Math.max(...intervals) : null,
      maxTxPerBlock: stepBlocks.length ? Math.max(...stepBlocks.map((b) => b.txCount)) : 0,
      avgGasUsedPct: gasPct.length ? +(gasPct.reduce((a, b) => a + b, 0) / gasPct.length).toFixed(2) : 0,
      maxGasUsedPct: gasPct.length ? +Math.max(...gasPct).toFixed(2) : 0,
    },
  };
}

function saturated(r) {
  const reasons = [];
  if (r.inclusionRatio < 0.98) reasons.push(`inclusion ratio ${r.inclusionRatio}`);
  if (r.rejected > 0.02 * r.sent) reasons.push(`${r.rejected} rejected`);
  if ((r.inclusionLatencyMs.p95 ?? 0) > 10000) reasons.push(`p95 latency ${r.inclusionLatencyMs.p95}ms`);
  if (r.actualSendS > r.durationS * 1.1) reasons.push(`generator/RPC could not sustain rate (${r.actualSendS}s to send)`);
  if (r.includedTpsDuringWindow < 0.9 * r.offeredTps) reasons.push(`included ${r.includedTpsDuringWindow} < 90% of offered`);
  return reasons;
}

// ---------------------------------------------------------------- read step (closed loop)
async function runReadStep(step, concurrency) {
  const lat = [];
  const errors = {};
  let ok = 0;
  let fail = 0;
  const endAt = Date.now() + DURATION_S * 1000;
  const worker = async (w) => {
    let i = 0;
    while (Date.now() < endAt) {
      const t0 = Date.now();
      try {
        if (i++ % 2) await rpc('eth_blockNumber');
        else await rpc('eth_getBalance', ['0x' + keccak256(toUtf8Bytes(`r-${w}-${i}`)).slice(26), 'latest']);
        ok++;
        lat.push(Date.now() - t0);
      } catch (e) {
        fail++;
        const k = normErr(e.message);
        errors[k] = (errors[k] ?? 0) + 1;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, (_, w) => worker(w)));
  return { step, mode: 'read', concurrency, durationS: DURATION_S, ok, fail, errors, rps: +(ok / DURATION_S).toFixed(1), latencyMs: summarize(lat) };
}

// ---------------------------------------------------------------- main
const fmt = (r) =>
  r.mode === 'read'
    ? `conc ${String(r.concurrency).padStart(4)} | ${String(r.rps).padStart(8)} req/s | p50 ${r.latencyMs.p50}ms p99 ${r.latencyMs.p99}ms | fail ${r.fail}`
    : `offered ${String(r.offeredTps).padStart(5)} tps | included ${String(r.includedTpsDuringWindow).padStart(7)} tps | ratio ${r.inclusionRatio} | ` +
      `rej ${r.rejected} | lat p50 ${r.inclusionLatencyMs.p50}ms p95 ${r.inclusionLatencyMs.p95}ms p99 ${r.inclusionLatencyMs.p99}ms | ` +
      `rpc p99 ${r.rpcBatchLatencyMs.p99}ms | blk avg ${r.blocks.avgIntervalS}s max ${r.blocks.maxIntervalS}s | maxTx/blk ${r.blocks.maxTxPerBlock} | gas avg ${r.blocks.avgGasUsedPct}% max ${r.blocks.maxGasUsedPct}%`;

// Preflight: a freshly created interface endpoint can report "available" while still dropping
// some connections for a few minutes. Require N consecutive good calls before measuring anything.
{
  const NEED = Number(args.preflight ?? 20);
  let streak = 0;
  const deadline = Date.now() + 10 * 60 * 1000;
  while (streak < NEED) {
    if (Date.now() > deadline) throw new Error('preflight failed: endpoint not consistently reachable after 10 minutes');
    try {
      await Promise.race([rpc('eth_blockNumber'), sleep(3000).then(() => { throw new Error('timeout'); })]);
      streak++;
    } catch {
      if (streak) console.log(`preflight: failure after ${streak} good calls, retrying`);
      streak = 0;
      await sleep(1000);
    }
  }
  console.log(`preflight: ${NEED} consecutive good RPC calls`);
}

const chainId = BigInt(await rpc('eth_chainId'));
const clientVersion = await rpc('web3_clientVersion').catch(() => 'unknown');
const peerCount = parseInt(await rpc('net_peerCount'), 16);
const latestBlock = await rpc('eth_getBlockByNumber', ['latest', false]);
const meta = {
  rpc: RPC,
  mode: MODE,
  seed: SEED,
  chainId: chainId.toString(),
  clientVersion,
  peerCount,
  gasLimit: parseInt(latestBlock.gasLimit, 16),
  startBlock: parseInt(latestBlock.number, 16),
  startedAt: new Date().toISOString(),
  durationS: DURATION_S,
  batch: BATCH,
  maxInflight: MAX_INFLIGHT,
};
console.log(JSON.stringify(meta));

const results = [];
const save = () => writeFileSync(OUT, JSON.stringify({ meta, results }, null, 2));

if (MODE === 'read') {
  for (const [i, c] of CONCURRENCY.entries()) {
    const r = await runReadStep(i, c);
    results.push(r);
    save();
    console.log(fmt(r));
  }
} else {
  const watcher = watchBlocks();
  await sleep(POLL_MS * 2);
  const target = MODE === 'contract' ? await deployCounter(chainId) : undefined;
  if (target) console.log(`counter contract at ${target}`);
  for (const [i, rate] of RATES.entries()) {
    const r = await runWriteStep(i, rate, chainId, target);
    const sat = saturated(r);
    r.saturated = sat;
    results.push(r);
    save();
    console.log(fmt(r) + (sat.length ? `  << SATURATED: ${sat.join('; ')}` : ''));
    if (Object.keys(r.errors).length) console.log('   errors:', JSON.stringify(r.errors));
    if (sat.length && STOP_ON_SATURATION) break;
  }
  watching = false;
  await watcher;
}
meta.validatorLagHits = lagHits;
save();
if (lagHits) console.log(`note: ${lagHits} polls hit a validator that was behind another (NLB routes calls to different nodes)`);
console.log(`results written to ${OUT}`);
