# Load test harness

An open-loop JSON-RPC load generator for the private chain. It sends pre-signed transactions at a
fixed offered rate, independent of how fast the chain responds, and steps the rate up until the
chain saturates. For each step it reports:

- how many transactions RPC accepted;
- how many were included in blocks;
- inclusion latency;
- how full the blocks were.

Results are written as JSON.

The chain runs with `--min-gas-price=0`, so transactions are legacy (EIP-155) transactions with
gas price 0, and the sender accounts need no funding. Each step uses new sender accounts, so a
rejected transaction can't leave nonce gaps that affect later steps.

## Where to run it

Run it from an instance in a consumer VPC that has an interface endpoint to the chain's endpoint
service (see [Querying the Private Besu Network](../README.md#querying-the-private-besu-network)).
Give that instance no inbound rules and connect with SSM Session Manager. The endpoint
DNS name is the `--rpc` URL, for example `http://vpce-...vpce.amazonaws.com`.

A newly created interface endpoint can drop a share of requests for a few minutes after it shows
`available`. Wait until a quick `eth_blockNumber` loop succeeds consistently before you start.

Requires Node.js 20 or later.

```bash
cd loadtest
npm ci
node selftest.mjs     # offline check of the signer, plus signing throughput
```

## Modes

| Mode | What it sends |
|---|---|
| `transfer` | 0-value transfers (21,000 gas). Measures consensus and execution throughput. |
| `contract` | Calls to a small counter contract that does one `SLOAD` and one `SSTORE` per call (60,000 gas limit), as a stand-in for state-writing workloads. The contract is deployed at the start of the run. |
| `read` | Closed-loop `eth_getBalance` / `eth_blockNumber` requests at a fixed concurrency. |

## Examples

Use one process for small rates:

```bash
node bench.mjs --rpc http://<vpce-dns> --mode transfer --rates 100,250,500,1000 --duration 60
```

For high rates, run several processes, so a single Node event loop isn't the bottleneck. Totals are
summed per step:

```bash
node parallel.mjs --procs 4 --rpc http://<vpce-dns> --mode transfer \
  --rates 2000,3000,4000,6000,8000 --duration 60 --batch 50 --max-inflight 48
node parallel.mjs --procs 4 --rpc http://<vpce-dns> --mode contract \
  --rates 2000,3000,4000 --duration 60 --batch 50 --max-inflight 48
node parallel.mjs --procs 8 --rpc http://<vpce-dns> --mode read --concurrency 32,64 --duration 30
```

Main options:

| Option | Default | Meaning |
|---|---|---|
| `--duration` | 60 | Seconds per step |
| `--batch` | 20 | Transactions per JSON-RPC batch request |
| `--max-inflight` | 256 | Concurrent HTTP requests per process |
| `--drain` | 45 | Maximum seconds to wait for stragglers after a step |
| `--senders` | about 1 tx/s per sender | Sender accounts per step |
| `--no-stop` | | Keep stepping after saturation |
| `--out` | `results-<mode>-<time>.json` | Results file |

## Reference results

These are single runs, measured in December 2026. Treat them as indicative, not as guarantees.

**Setup**
- 4 × `c7g.2xlarge` validators, IBFT 2.0 with 2 s blocks, Besu 26.11.3.
- The load generator ran in a consumer VPC in the same Region and connected through PrivateLink.
- About 25 minutes of load in total. No long-running soak test was done.

**Throughput**

| Setup | Transfers | Contract calls | Reads | RPC p99 under write load |
|---|---|---|---|---|
| Default (`NUM_RPC_NODES=0`) | ~3,850 TPS | ~3,700 TPS | ~17.7k req/s | ~3 s |
| RPC tier (`NUM_RPC_NODES=2`, `c7g.2xlarge`) | ~3,950 TPS | ~3,300 TPS | ~16.7k req/s | 0.3–0.8 s |
| RPC tier + `TX_POOL_MAX_PRIORITIZED=30000`, `BONSAI_PARALLEL_TX=true` | ~3,800 TPS peak | not measured | not measured | — |

**Observations**
- Under these conditions throughput levelled off at about 3,900 TPS in every configuration.
  Validator CPU stayed below 60%, and blocks were not limited by the transaction count. The limit
  matched the time Besu takes to build and import a block at a 2 s block time.
- The RPC tier mainly improves client latency and isolates consensus from client load:
  - validators no longer serve client connections;
  - reads come from nodes that are in sync, because routing follows `/readiness`.

  It doesn't raise peak throughput.
- With the tuning flags, throughput dropped much less under overload. At 8,000 TPS offered,
  3,388 TPS were included, compared with 1,880 TPS without the flags. Blocks held up to about
  14,800 transactions. The default `--tx-pool-max-prioritized` limit is 10,000 per block.

Your results depend on:
- the transaction mix;
- instance types;
- block time;
- the number of validators;
- where the load generator runs.
