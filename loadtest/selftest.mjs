// Offline check of the fast signer against ethers' decoder, plus a signing-throughput number.
// Run: node selftest.mjs
import { signAll, signLegacy, senderPrivateKey } from './signer.mjs';
import { Transaction, computeAddress, keccak256, getBytes } from 'ethers';

const N_SENDERS = 200;
const TOTAL = 20000;
const CHAIN_ID = 70927n;

const t = Date.now();
const txs = await signAll({ seed: 's', step: 0, nSenders: N_SENDERS, total: TOTAL, chainId: CHAIN_ID, gasLimit: 21000 });
const ms = Date.now() - t;
console.log(`signed ${txs.length} txs in ${ms} ms => ${Math.round((txs.length / ms) * 1000)}/s`);

let bad = 0;
for (let i = 0; i < TOTAL; i += 97) {
  const d = Transaction.from(txs[i].raw);
  const s = i % N_SENDERS;
  const ok =
    d.from === computeAddress(senderPrivateKey('s', 0, s)) &&
    d.to === computeAddress(senderPrivateKey('s', 0, (s + 1) % N_SENDERS)) &&
    d.nonce === Math.floor(i / N_SENDERS) &&
    d.hash === txs[i].hash &&
    d.chainId === CHAIN_ID &&
    d.gasLimit === 21000n &&
    d.gasPrice === 0n &&
    d.type === 0;
  if (!ok) bad++;
}
console.log(`spot-check mismatches: ${bad}`);

const INIT = '0x6008600c60003960086000f33354600101335500';
const c = Transaction.from(signLegacy(getBytes(keccak256('0x01')), { chainId: CHAIN_ID, nonce: 0, gasLimit: 200000, to: '0x', data: INIT }).raw);
const createOk = c.to === null && c.data === INIT;
console.log(`contract-creation tx encodes correctly: ${createOk}`);
process.exit(bad === 0 && createOk ? 0 : 1);
