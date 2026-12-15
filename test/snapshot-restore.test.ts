// Restoring new data volumes from the node's latest snapshot (launch hook).
import { Template } from 'aws-cdk-lib/assertions';
import { dataVolumeTags, networkIdFor, pickLatestSnapshot, snapshotLineageTags, SnapshotCandidate } from '../lib/helper/volume-helper';
import { synthValidatorTemplate } from './synth-helper';

const NET = networkIdFor('genesis-a-b-c-d.json');
const id = { shardId: '4', role: 'VALIDATOR', keyNumber: 2, networkId: NET };
const lineage = snapshotLineageTags(id);
const tagsOf = (o: Record<string, string>) => Object.entries(o).map(([Key, Value]) => ({ Key, Value }));
const snap = (snapshotId: string, iso: string, tags: Record<string, string>, state = 'completed'): SnapshotCandidate => ({
  SnapshotId: snapshotId,
  StartTime: new Date(iso),
  State: state,
  VolumeSize: 250,
  // DLM adds its own tags next to the copied volume tags.
  Tags: [...tagsOf(tags), { Key: 'dlm:managed', Value: 'true' }],
});

describe('snapshot selection', () => {
  test('network ID is stable per genesis and differs between networks', () => {
    expect(networkIdFor('genesis-a-b-c-d.json')).toBe(NET);
    expect(networkIdFor('genesis-e-f-g-h.json')).not.toBe(NET);
    expect(NET).toMatch(/^[0-9a-f]{16}$/);
  });

  test('volume tags name the node and its network', () => {
    expect(dataVolumeTags(id)).toEqual({
      Name: 'besu-shard-4-validator-2-data',
      Project: 'PrivateChain',
      Role: 'VALIDATOR',
      Shard: '4',
      Network: NET,
    });
    expect(dataVolumeTags({ ...id, role: 'RPC', keyNumber: 0 }).Name).toBe('besu-shard-4-rpc-0-data');
  });

  test('picks the newest completed snapshot of the same node and network', () => {
    const picked = pickLatestSnapshot(
      [
        snap('snap-old', '2026-12-10T06:55:00Z', lineage),
        snap('snap-new', '2026-12-12T06:55:00Z', lineage),
        snap('snap-pending', '2026-12-13T06:55:00Z', lineage, 'pending'),
      ],
      lineage,
    );
    expect(picked?.SnapshotId).toBe('snap-new');
  });

  test('never picks another network, node, role or shard', () => {
    const others = [
      snap('other-network', '2026-12-14T00:00:00Z', { ...lineage, Network: networkIdFor('genesis-old.json') }),
      snap('other-node', '2026-12-14T00:00:00Z', { ...lineage, Name: 'besu-shard-4-validator-3-data' }),
      snap('other-role', '2026-12-14T00:00:00Z', { ...lineage, Role: 'RPC' }),
      snap('other-shard', '2026-12-14T00:00:00Z', { ...lineage, Shard: '1' }),
    ];
    expect(pickLatestSnapshot(others, lineage)).toBeUndefined();
  });

  test('ignores snapshots without the Network tag (taken before this change)', () => {
    const { Network, ...legacy } = lineage;
    expect(pickLatestSnapshot([snap('legacy', '2026-12-14T00:00:00Z', legacy)], lineage)).toBeUndefined();
  });

  test('no snapshots means no restore', () => {
    expect(pickLatestSnapshot([], lineage)).toBeUndefined();
  });
});

describe('RESTORE_FROM_SNAPSHOT switch', () => {
  const launchHookEnvs = (t: Template) =>
    Object.values(t.findResources('AWS::Lambda::Function'))
      .map((f: any) => f.Properties.Environment?.Variables ?? {})
      .filter((v: any) => v.GENESIS_FILE_NAME && v.EBS_ENCRYPTION_KEY);
  const base = {
    NUM_RPC_NODES: '2',
    TARGET_GAS_LIMIT: undefined,
    TX_POOL_MAX_PRIORITIZED: undefined,
    BONSAI_PARALLEL_TX: undefined,
    ALLOWED_RPC_APIS: undefined,
    FIRST_DEPLOY: undefined,
  };

  test('on by default for both tiers (no env var set)', () => {
    const envs = launchHookEnvs(synthValidatorTemplate({ ...base, RESTORE_FROM_SNAPSHOT: undefined }));
    expect(envs).toHaveLength(2);
    for (const e of envs) expect(e.RESTORE_FROM_SNAPSHOT).toBeUndefined();
  });

  test('RESTORE_FROM_SNAPSHOT=false turns it off for both tiers', () => {
    const envs = launchHookEnvs(synthValidatorTemplate({ ...base, RESTORE_FROM_SNAPSHOT: 'false' }));
    expect(envs).toHaveLength(2);
    for (const e of envs) expect(e.RESTORE_FROM_SNAPSHOT).toBe('false');
  });
});
