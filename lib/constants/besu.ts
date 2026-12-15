export const CLIENT_CONFIG = {
  OTEL_PORT: 4317,
  DISCOVERY_PORT: 30303,
  HTTP_RPC_PORT: 8545,
  DATA_DIR: '/data',
  CONFIG_DIR: '/data/config',
  GENESIS_FILE_NAME: 'genesis.json',
  BOOTNODES_FILE_NAME: 'static-nodes.json',
  ECC_KEY_FILE_NAME: 'key.arn',
  PRIVATE_KEY_FILE_NAME: 'key.priv',
  MAX_CONNECTIONS: 800,
  // ADMIN and IBFT are deliberately excluded: the RPC endpoint is unauthenticated and load
  // balanced across all validators.
  // - admin_* (e.g. admin_removePeer) lets any caller alter a validator's peering.
  // - ibft_proposeValidatorVote lets any caller vote on every validator via the NLB, enough to
  //   add or remove validators. Validator votes are an operator action: send them to each node
  //   directly over SSM (curl localhost:8545 with --rpc-http-api including IBFT), not via PrivateLink.
  DEFAULT_ALLOWED_RPCS: 'ETH,NET,TXPOOL',
};

export const EBS_CONFIG = {
  DATA_VOLUME_NAME: '/dev/sdf',
  DEFAULT_SIZE_GB: 250,
  // gp3: 3,000 IOPS / 125 MB/s baseline regardless of size (a 250 GB gp2 volume gets 750 IOPS
  // baseline), at a lower $/GB. Only applies to newly created volumes; existing gp2 volumes
  // can be migrated in place with `aws ec2 modify-volume --volume-type gp3`.
  VOLUME_TYPE: 'gp3',
};

export const BESU_HEALTH_CHECK_PARAMS = {
  INTERVAL_SECONDS: 15,
  START_PERIOD_SECONDS: 40,
  RETRIES: 3,
};

export const CHAIN_CONFIG = {
  DEFAULT_CHAIN_ID: 70924,
  DEFAULT_NETWORK_ID: 70924,
};

// Pin the Besu version so every validator runs the same release. With 'latest', each
// instance replacement could pull a different version than the rest of the fleet.
// The image must exist in ECR under this tag (see README).
export const BESU_IMAGE_TAG = process.env.BESU_IMAGE_TAG ?? '26.11.3';
