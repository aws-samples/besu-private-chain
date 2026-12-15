// Data volume identity and snapshot selection for the instance launch hook.
import { createHash } from 'crypto';

/**
 * Identifies one chain (network), so snapshots from an earlier network that reused the same
 * shard number are never restored into this one (Besu would refuse a database with another
 * genesis). Derived from the genesis file name, which is unique per validator key set.
 */
export function networkIdFor(genesisFileName: string): string {
  return createHash('sha256').update(genesisFileName).digest('hex').slice(0, 16);
}

export interface DataVolumeIdentity {
  shardId: string;
  role: string; // NodeType value: 'VALIDATOR' | 'RPC'
  keyNumber: number;
  networkId: string;
}

/**
 * Tags on every data volume. DLM copies volume tags onto its snapshots, so these also identify a
 * node's snapshot lineage (same Name/Role/Shard/Network across re-homes and replacements).
 */
export function dataVolumeTags(id: DataVolumeIdentity): Record<string, string> {
  return {
    Name: `besu-shard-${id.shardId}-${id.role === 'VALIDATOR' ? 'validator' : 'rpc'}-${id.keyNumber}-data`,
    Project: 'PrivateChain',
    Role: id.role,
    Shard: id.shardId,
    Network: id.networkId,
  };
}

// The tags a snapshot must carry to be restored for this node.
export function snapshotLineageTags(id: DataVolumeIdentity): Record<string, string> {
  const { Name, Project, Role, Shard, Network } = dataVolumeTags(id);
  return { Name, Project, Role, Shard, Network };
}

export interface SnapshotCandidate {
  SnapshotId?: string;
  StartTime?: Date;
  State?: string;
  VolumeSize?: number;
  Tags?: { Key?: string; Value?: string }[];
}

/**
 * Newest completed snapshot carrying every lineage tag. Re-checks the tags client-side so a
 * filter mistake can never pick another node's or another network's snapshot.
 */
export function pickLatestSnapshot(
  snapshots: SnapshotCandidate[],
  lineage: Record<string, string>,
): SnapshotCandidate | undefined {
  const matches = (s: SnapshotCandidate) =>
    s.State === 'completed' &&
    !!s.SnapshotId &&
    !!s.StartTime &&
    Object.entries(lineage).every(([k, v]) => (s.Tags ?? []).some((t) => t.Key === k && t.Value === v));
  return snapshots
    .filter(matches)
    .sort((a, b) => b.StartTime!.getTime() - a.StartTime!.getTime())[0];
}
