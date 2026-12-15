import {
  AssociateIamInstanceProfileCommand,
  AttachVolumeCommand,
  CreateTagsCommand,
  CreateVolumeCommand,
  AttachVolumeCommandOutput,
  CreateVolumeCommandOutput,
  ReplaceIamInstanceProfileAssociationCommand,
  DisassociateIamInstanceProfileCommand,
  DescribeIamInstanceProfileAssociationsCommand,
  DescribeInstancesCommand,
  DescribeInstancesResult,
  DescribeSnapshotsCommand,
  DescribeVolumesCommand,
  EC2Client,
  VolumeType
} from '@aws-sdk/client-ec2';
import { SnapshotCandidate, pickLatestSnapshot } from '../helper/volume-helper';

// Export for unit testing.
export const ec2Client = new EC2Client({});
export const EC2_INSTANCE_STATE_CODE_TERMINATED = 48;

export async function assignRoleToInstance(instanceProfileArn: string, instanceId: string) {
  const existingRoleAssociationId = await getExistingRoleAssociation(instanceId);
  const ec2Response = existingRoleAssociationId
    ? await replaceInstanceProfile(existingRoleAssociationId, instanceProfileArn, instanceId)
    : await associateInstanceProfile(instanceProfileArn, instanceId);
  if (ec2Response.IamInstanceProfileAssociation && ec2Response.IamInstanceProfileAssociation.AssociationId) {
    return ec2Response.IamInstanceProfileAssociation.AssociationId;
  } else {
    throw new Error(`Cannot assign role ${instanceProfileArn} to instance ${instanceId}`);
  }
}

/**
 * Replace existing role-instance association with new instance profile
 * @param existingAssociationId
 * @param instanceProfileArn
 * @param instanceId
 */
async function replaceInstanceProfile(
  existingAssociationId: string,
  instanceProfileArn: string,
  instanceId: string,
): Promise<any> {
  const replaceProfileCommand = new ReplaceIamInstanceProfileAssociationCommand({
    AssociationId: existingAssociationId,
    IamInstanceProfile: {
      Arn: instanceProfileArn,
    },
  });
  return await ec2Client.send(replaceProfileCommand);
}

/**
 * Associate an instance profile to an ec2 instance
 * @param instanceProfileArn
 * @param instanceId
 */
export async function associateInstanceProfile(instanceProfileArn: string, instanceId: string): Promise<any> {
  const associateProfileCommand = new AssociateIamInstanceProfileCommand({
    IamInstanceProfile: {
      Arn: instanceProfileArn,
    },
    InstanceId: instanceId,
  });
  return await ec2Client.send(associateProfileCommand);
}

/**
 * Get existing role - instance association
 * @param instanceId
 */
async function getExistingRoleAssociation(instanceId: string): Promise<string> {
  const describeInstanceProfileCommand = new DescribeIamInstanceProfileAssociationsCommand({
    Filters: [
      {
        Name: 'instance-id',
        Values: [instanceId],
      },
      {
        Name: 'state',
        Values: ['Associated'],
      },
    ],
  });

  const describeInstanceProfileResponse = await ec2Client.send(describeInstanceProfileCommand);
  if (
    !describeInstanceProfileResponse.IamInstanceProfileAssociations ||
    describeInstanceProfileResponse.IamInstanceProfileAssociations.length == 0
  ) {
    return '';
  }
  return describeInstanceProfileResponse.IamInstanceProfileAssociations[0].AssociationId as string;
}

export async function disassociateInstanceProfile(associationId: string) {
  const disassociateIamProfileCommand = new DisassociateIamInstanceProfileCommand({
    AssociationId: associationId,
  });
  await ec2Client.send(disassociateIamProfileCommand);
}

export async function getInstancePrivateIP(instanceId: string): Promise<string> {
  const describeInstancesResult = await describeInstances([instanceId]);
  if (!describeInstancesResult?.Reservations?.[0].Instances?.[0].NetworkInterfaces) {
    throw new Error(`DescribeInstances returns empty response: ${JSON.stringify(describeInstancesResult)}`);
  }
  return describeInstancesResult.Reservations[0].Instances[0].NetworkInterfaces[0].PrivateIpAddress as string;
}

export async function getInstanceAZ(instanceId: string): Promise<string> {
  const describeInstancesResult = await describeInstances([instanceId]);
  if (!describeInstancesResult?.Reservations?.[0].Instances?.[0].Placement) {
    throw new Error(`DescribeInstances returns empty response: ${JSON.stringify(describeInstancesResult)}`);
  }
  return describeInstancesResult.Reservations[0].Instances[0].Placement.AvailabilityZone as string;
}

export async function getInstanceVolumeId(instanceId: string, volumeName: string): Promise<string> {
  const describeInstancesResult = await describeInstances([instanceId]);
  const ebsVolumes = describeInstancesResult?.Reservations?.[0].Instances?.[0].BlockDeviceMappings;
  if (!ebsVolumes) {
    throw new Error(`DescribeInstances returns empty response: ${JSON.stringify(describeInstancesResult)}`);
  }
  return ebsVolumes.filter((ebsVolume) => ebsVolume.DeviceName == volumeName)[0].Ebs?.VolumeId as string;
}

/**
 * Return first found terminated instance if any
 * Else return first invisible instance if any
 * Else return an empty string
 * This function doesn't handle the case where ec2 return an error e.g. instanceId is invalid
 * Although it's possible that case can happen when for e.g. an instance is terminated for long time
 * This is because we should not let it happen in the first place as the key shouldn't be unassigned for too long
 * And so this requires manual intervention if it does happen
 *
 * @param instanceIds
 * @param instanceAZ
 */
export async function findTerminatedInstance(instanceIds: string[], instanceAZ: string): Promise<string> {
  const invisibleInstances = [];
  for (const instanceId of instanceIds) {
    const describeInstancesResult = await describeInstances([instanceId]);
    const firstInstance = describeInstancesResult?.Reservations?.[0]?.Instances?.[0];

    if (!firstInstance) {
      //Terminated instances are only visible for less than one hour and won't be included in the response after the interval
      invisibleInstances.push(instanceId);
    }
    //state code 48 = terminated: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_InstanceState.html
    else if (firstInstance.State?.Code === EC2_INSTANCE_STATE_CODE_TERMINATED) {
      return describeInstancesResult?.Reservations?.[0].Instances?.[0].InstanceId as string;
    }
  }

  return invisibleInstances.length > 0 ? invisibleInstances[0] : '';
}

export async function describeInstances(instanceIds: string[]): Promise<DescribeInstancesResult> {
  const describeInstancesCommand = new DescribeInstancesCommand({
    InstanceIds: instanceIds,
  });
  return await ec2Client.send(describeInstancesCommand);
}

/**
 * Newest completed snapshot of this account that carries every lineage tag (see
 * helper/volume-helper.ts), or undefined.
 */
export async function findLatestSnapshot(lineage: Record<string, string>): Promise<SnapshotCandidate | undefined> {
  const snapshots: SnapshotCandidate[] = [];
  let nextToken: string | undefined;
  do {
    const out = await ec2Client.send(
      new DescribeSnapshotsCommand({
        OwnerIds: ['self'],
        Filters: [
          ...Object.entries(lineage).map(([k, v]) => ({ Name: `tag:${k}`, Values: [v] })),
          { Name: 'status', Values: ['completed'] },
        ],
        NextToken: nextToken,
      }),
    );
    snapshots.push(...((out.Snapshots ?? []) as SnapshotCandidate[]));
    nextToken = out.NextToken;
  } while (nextToken);
  return pickLatestSnapshot(snapshots, lineage);
}

export async function tagResource(resourceId: string, tags: Record<string, string>): Promise<void> {
  await ec2Client.send(
    new CreateTagsCommand({
      Resources: [resourceId],
      Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
    }),
  );
}

export async function createVolume(
  availabilityZone: string,
  sizeInGB: number,
  volumeType: string,
  encryptionKeyArn: string,
  tags: Record<string, string> = {},
  // Restore from this snapshot (Size must be >= the snapshot's size).
  snapshotId?: string,
): Promise<string> {
  const createVolumeCommand = new CreateVolumeCommand({
    AvailabilityZone: availabilityZone,
    Encrypted: true,
    Size: sizeInGB,
    ...(snapshotId ? { SnapshotId: snapshotId } : {}),
    VolumeType: volumeType as VolumeType,
    KmsKeyId: encryptionKeyArn,
    // Data volumes outlive instances and stacks (by design); tag them so they can be traced.
    ...(Object.keys(tags).length
      ? { TagSpecifications: [{ ResourceType: 'volume', Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }] }
      : {}),
  });
  const output = await ec2Client.send(createVolumeCommand);
  return (output as CreateVolumeCommandOutput).VolumeId || '';
}

export async function attachVolume(
  instanceId: string,
  volumeId: string,
  volumeDevice: string,
): Promise<AttachVolumeCommandOutput> {
  const getVolumeCommand = new DescribeVolumesCommand({
    VolumeIds: [volumeId],
  });
  let output;
  let volState;
  // Assume volume should be available in 2 minutes. Need further research.
  let maxRetry = 12;
  do {
    maxRetry--;
    output = await ec2Client.send(getVolumeCommand);
    volState = output?.Volumes?.pop()?.State;
    console.log(`Attaching Volume ${volumeId}...  Volume State: ${volState}`);
    await delay(10000);
  } while (maxRetry > 0 && volState != 'available');

  const attachVolumeCommand = new AttachVolumeCommand({
    Device: volumeDevice,
    InstanceId: instanceId,
    VolumeId: volumeId,
  });
  return await ec2Client.send(attachVolumeCommand);
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
