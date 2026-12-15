// Dedicated RPC tier configuration, parsed from the environment in one place.
//
// NUM_RPC_NODES=0 (default): no RPC tier. The PrivateLink NLB targets the validators, exactly as
// before. NUM_RPC_NODES>=1: non-signing RPC nodes serve all client traffic behind the same
// endpoint service, and validators only listen for RPC on localhost.

export interface RpcTierConfig {
  numNodes: number;
  instanceType: string;
  maxConnections: number;
  ebsSizeGb: number;
  signalTimeoutMinutes: number;
}

function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}, got '${raw}'`);
  }
  return value;
}

export function getRpcTierConfig(): RpcTierConfig {
  const numNodes = intFromEnv('NUM_RPC_NODES', 0, 0);
  if (numNodes === 1) {
    console.warn(
      'WARN: NUM_RPC_NODES=1 means every RPC-tier rolling update or instance replacement takes the ' +
        'endpoint offline. Use 2 or more for availability.',
    );
  }
  return {
    numNodes,
    instanceType: process.env.RPC_INSTANCE_TYPE || 'c7g.2xlarge',
    maxConnections: intFromEnv('RPC_MAX_CONNECTIONS', 4000, 1),
    ebsSizeGb: intFromEnv('RPC_EBS_SIZE_GB', 250, 1),
    // First sync of a new RPC node replays the chain from genesis; give it time before the ASG
    // rolling update gives up on the cfn-signal.
    signalTimeoutMinutes: intFromEnv('RPC_SIGNAL_TIMEOUT_MINUTES', 60, 5),
  };
}

// Validators keep the full API set in dedicated mode (operator use over SSM only, since RPC is
// bound to 127.0.0.1 there). IBFT is needed to vote validators in or out.
export const DEFAULT_VALIDATOR_RPC_APIS = 'ETH,NET,TXPOOL,IBFT,ADMIN';

// Minimum healthy percent for the RPC tier: allow one node down at a time.
export function rpcMinHealthyPercent(n: number): number {
  if (n <= 1) return 0;
  return Math.floor((100 * (n - 1)) / n);
}
