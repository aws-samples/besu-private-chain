// Role a Besu node plays. String values so they can be passed to Lambdas as env vars.
export enum NodeType {
  // Signs blocks (IBFT2). Holds a validator key from Secrets Manager.
  VALIDATOR = 'VALIDATOR',
  // Non-signing full node that serves client JSON-RPC (dedicated RPC tier, see NUM_RPC_NODES).
  RPC = 'RPC',
}
