import { Construct } from 'constructs';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Key } from 'aws-cdk-lib/aws-kms';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import { marshall } from '@aws-sdk/util-dynamodb';
import { KeyStatus } from '../constants/key-status';
import { ResourceName } from '../constants/resource-names';

export interface NodeSlotTableEntriesProps {
  numSlots: number;
  tableArn: string;
  tableName: string;
  tableEncryptionKey: Key;
}

/**
 * One row per RPC node slot (KeyArn = rpc-slot-<n>), in the same shape as validator key rows so
 * the launch/termination hooks and dynamodbClient work unchanged. A slot pins a node's EBS volume
 * (VolumeId + AvailabilityZone) across instance replacements, like a validator key does.
 *
 * Rows are only created if absent (or revived if INACTIVE): redeploys never clobber a VolumeId. Removing
 * a slot (lowering NUM_RPC_NODES) marks it INACTIVE; its volume is left in place (see README).
 */
export class NodeSlotTableEntries extends Construct {
  constructor(scope: Construct, id: string, props: NodeSlotTableEntriesProps) {
    super(scope, id);

    const policy = AwsCustomResourcePolicy.fromStatements([
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'kms:DescribeKey',
          'kms:Encrypt',
          'kms:Decrypt',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey',
          'kms:GenerateDataKeyWithoutPlaintext',
          'dynamodb:UpdateItem',
        ],
        resources: [props.tableArn, props.tableEncryptionKey.keyArn],
      }),
    ]);

    for (let slot = 0; slot < props.numSlots; slot++) {
      const slotId = `${ResourceName.RpcSlotPrefix}${slot}`;
      const physicalResourceId = PhysicalResourceId.of(`${props.tableName}-${slotId}`);
      // Create the row if absent, or revive it if a previous scale-down marked it INACTIVE.
      // AVAILABLE / IN_USE rows fail the condition and are left untouched (VolumeId preserved).
      const createOrRevive = {
        service: 'DynamoDB',
        action: 'updateItem',
        parameters: {
          TableName: props.tableName,
          Key: marshall({ KeyArn: slotId }),
          UpdateExpression:
            'SET KeyNumber = :n, KeyStatus = :available, AvailabilityZone = if_not_exists(AvailabilityZone, :empty), ' +
            'PublicKey = if_not_exists(PublicKey, :empty), AccessRole = if_not_exists(AccessRole, :empty)',
          ConditionExpression: 'attribute_not_exists(KeyArn) OR KeyStatus = :inactive',
          ExpressionAttributeValues: marshall({
            ':n': slot,
            ':available': KeyStatus.AVAILABLE,
            ':inactive': KeyStatus.INACTIVE,
            ':empty': '',
          }),
        },
        physicalResourceId,
        ignoreErrorCodesMatching: 'ConditionalCheckFailedException',
      };
      new AwsCustomResource(this, `slot${slot}`, {
        onCreate: createOrRevive,
        onUpdate: createOrRevive,
        onDelete: {
          service: 'DynamoDB',
          action: 'updateItem',
          parameters: {
            TableName: props.tableName,
            Key: marshall({ KeyArn: slotId }),
            UpdateExpression: 'SET KeyStatus = :s',
            ExpressionAttributeValues: marshall({ ':s': KeyStatus.INACTIVE }),
          },
          physicalResourceId,
          ignoreErrorCodesMatching: 'ResourceNotFoundException',
        },
        policy,
      });
    }
  }
}
