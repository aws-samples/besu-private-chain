// Fast parallel signing of legacy (type 0, EIP-155) transactions.
//
// ethers' Transaction/SigningKey path manages roughly 0.5-1k signatures/s per core, which can't
// pre-sign a 60 s step at thousands of TPS in reasonable time. This signs with @noble/curves
// directly, hand-encodes the RLP, and fans out across worker threads.
//
// Main thread:  await signAll({ seed, step, nSenders, total, chainId, gasLimit, to })
// Worker:       this same file, started with workerData.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256, encodeRlp, toBeArray, getBytes, toUtf8Bytes, computeAddress } from 'ethers';

export const senderPrivateKey = (seed, step, i) => keccak256(toUtf8Bytes(`besu-bench-${seed}-${step}-${i}`));

// Legacy EIP-155 tx: rlp([nonce, gasPrice, gasLimit, to, value, data, v, r, s]),
// signing hash keccak(rlp([nonce, gasPrice, gasLimit, to, value, data, chainId, 0, 0])).
// `to` may be '0x' for contract creation. gasPrice and value are always 0 here.
export function signLegacy(privKeyBytes, { nonce, gasLimit, to, data, chainId }) {
  const base = [toBeArray(nonce), '0x', toBeArray(gasLimit), to, '0x', data];
  const digest = getBytes(keccak256(encodeRlp([...base, toBeArray(chainId), '0x', '0x'])));
  const sig = secp256k1.sign(digest, privKeyBytes, { lowS: true });
  const v = BigInt(chainId) * 2n + 35n + BigInt(sig.recovery);
  const raw = encodeRlp([...base, toBeArray(v), toBeArray(sig.r), toBeArray(sig.s)]);
  return { raw, hash: keccak256(raw) };
}

// Tx i is sent by sender (i % nSenders) with nonce floor(i / nSenders). With `to` unset, each
// sender transfers to the next sender's address. Worker w signs every tx whose sender % W == w.
function signShard({ seed, step, nSenders, total, chainId, gasLimit, to, data, w, W }) {
  const out = [];
  for (let s = w; s < nSenders; s += W) {
    const pk = getBytes(senderPrivateKey(seed, step, s));
    const dest = to ?? computeAddress(senderPrivateKey(seed, step, (s + 1) % nSenders));
    for (let i = s, nonce = 0; i < total; i += nSenders, nonce++) {
      const { raw, hash } = signLegacy(pk, { nonce, gasLimit, to: dest, data: data ?? '0x', chainId });
      out.push(i, raw, hash);
    }
  }
  return out;
}

export async function signAll(job) {
  const W = Math.max(1, Math.min(availableParallelism(), job.nSenders));
  const shards = await Promise.all(
    Array.from({ length: W }, (_, w) =>
      new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { ...job, chainId: job.chainId.toString(), w, W } });
        worker.once('message', resolve);
        worker.once('error', reject);
      }),
    ),
  );
  const txs = new Array(job.total);
  for (const flat of shards) for (let k = 0; k < flat.length; k += 3) txs[flat[k]] = { raw: flat[k + 1], hash: flat[k + 2] };
  return txs;
}

if (!isMainThread) {
  parentPort.postMessage(signShard({ ...workerData, chainId: BigInt(workerData.chainId) }));
}
