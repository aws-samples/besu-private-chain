import { BlockchainNodeASG } from './constructs/blockchain-node-asg';
import { CertificateValidation, DnsValidatedCertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import { ArnPrincipal, Effect, ManagedPolicy, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  AsgCapacityProvider,
  CfnService,
  CfnTaskDefinition,
  Cluster,
  ContainerDefinitionOptions,
  ContainerImage,
  Ec2Service,
  Ec2TaskDefinition,
  UlimitName,
  LogDriver,
  NetworkMode,
  PlacementConstraint,
  Protocol as ECSProtocol,
} from 'aws-cdk-lib/aws-ecs';
import { NetworkLoadBalancedEc2Service } from 'aws-cdk-lib/aws-ecs-patterns';
import {
  CfnSubnet,
  FlowLog,
  FlowLogDestination,
  FlowLogResourceType,
  IInterfaceVpcEndpointService,
  InterfaceVpcEndpoint,
  InterfaceVpcEndpointAwsService,
  ISecurityGroup,
  InstanceClass,
  InstanceSize,
  InstanceType,
  IVpc,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  Vpc,
  VpcEndpointService,
  Instance,
} from 'aws-cdk-lib/aws-ec2';
import {
  CfnListener,
  CfnLoadBalancer,
  NetworkListener,
  NetworkLoadBalancer,
  NetworkTargetGroup,
  Protocol,
  Protocol as ELBProtocol,
  SslPolicy,
  TargetType,
} from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Rule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import { Key } from 'aws-cdk-lib/aws-kms';
import { App, aws_ec2, CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Environment } from 'aws-cdk-lib';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { ARecord, PrivateHostedZone, RecordTarget, VpcEndpointServiceDomainName } from 'aws-cdk-lib/aws-route53';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { Fn } from 'aws-cdk-lib';
import {
  getAutoscalingGroupName,
  getRpcClusterName,
  getShardZoneName,
  getValidatorClusterName,
  getValidatorFleetClusterName,
  getValidatorHostName,
  ResourceName,
} from './constants/resource-names';
import { NETWORK_CONFIG } from './constants/network';
import { PUBLIC_KEYS_BASE64 } from './constants/keys';

import { BootNodeArtifactGenerator } from './constructs/bootnode-artifact-generator';
import { DLMPolicy } from './constructs/dlm-policy';
import { GenesisGenerator } from './constructs/genesis-generator';
import { InstanceLaunchHook } from './constructs/instance-launch-hook';
import { InstanceTerminationHook } from './constructs/instance-termination-hook';
import { ValidatorInfoTable } from './constructs/validator-info-table';
import { ValidatorInfoTableEntries } from './constructs/validator-info-table-entries';
import { ValidatorECCKeySet } from './constructs/validator-ecc-keyset';

import { getASGAvailabilityZonesCount } from './constants/availability-zones';
import {
  BESU_IMAGE_TAG,
  CHAIN_CONFIG,
  CLIENT_CONFIG,
} from './constants/besu';
import {
  EC2_DATA_DIR,
  NLB_HEALTH_CHECK_GRACE_PERIOD,
  NLB_HEALTH_CHECK_INTERVAL,
} from './constants/ecs';
import { EC2DefaultPolicy } from './constants/iam-utils';
import { NodeType } from './constants/node-type';
import { DEFAULT_VALIDATOR_RPC_APIS, getRpcTierConfig, RpcTierConfig, rpcMinHealthyPercent } from './constants/rpc';
import { NodeSlotTableEntries } from './constructs/node-slot-table-entries';
import { Alarm, ComparisonOperator as CwComparison, TreatMissingData as CwMissing } from 'aws-cdk-lib/aws-cloudwatch';

import { getUserData } from './helper/ec2-helper';
import { getBootnodesFileName, getGenesisFileName } from './helper/genesis-helper';
import { NagSuppressions } from 'cdk-nag';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as path from 'path';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { MonitoringFacade } from 'cdk-monitoring-constructs';
import { BesuMonitoring } from './constructs/besu-monitoring';
import { BlockchainNodeDiskMonitoring } from './constructs/blockchain-node-disk-monitoring';
import { PrivateChainMetricsNameSpace } from './constants/metrics';

export interface ValidatorFleetInfrastructureProps extends StackProps {
  readonly stage: string;
  readonly shardId: string;
  readonly allowedPrincipals: ArnPrincipal[];
  readonly imageProviderAccount: string;
  readonly fleetVpc: IVpc;
  readonly fleetSecurityGroup: SecurityGroup;
  readonly fleetConfigBucket: Bucket;
  readonly env: Environment;
}

/**
 * Lowest ECS minimumHealthyPercent that keeps IBFT/QBFT live during a rolling deploy:
 * with n validators the network tolerates f = floor((n-1)/3) offline, so at least n-f must
 * stay healthy. ECS rounds the healthy-task minimum up, so this errs toward one-at-a-time.
 */
export function ibftSafeMinHealthyPercent(n: number): number {
  if (n <= 0) return 0;
  const f = Math.floor((n - 1) / 3);
  return Math.ceil((100 * (n - f)) / n);
}

/**
 * Container health check against Besu's /readiness (peered and within 2 blocks of the best known
 * head). The Besu image has no curl/wget, so speak HTTP over bash's /dev/tcp.
 */
const BESU_READINESS_PROBE =
  `exec 3<>/dev/tcp/127.0.0.1/${CLIENT_CONFIG.HTTP_RPC_PORT} && ` +
  `printf 'GET /readiness HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3 && ` +
  `timeout 5 head -n1 <&3 | grep -q ' 200 '`;
// Logical IDs the default-mode NetworkLoadBalancedEc2Service gives the validator service and the
// endpoint NLB. RPC-tier mode keeps them so switching modes updates these resources in place.
export const VALIDATOR_SERVICE_LOGICAL_ID = 'blockchainserviceService21153F1F';
export const CLIENT_NLB_LOGICAL_ID = 'blockchainserviceLBF6D2066C';
export const CLIENT_LISTENER_LOGICAL_ID = 'blockchainserviceLBPublicListener9ABD1934';
const CLIENT_LISTENER_PORT = 80;

export const BESU_READINESS_HEALTH_CHECK = {
  command: ['CMD', 'bash', '-c', BESU_READINESS_PROBE],
  interval: Duration.seconds(30),
  timeout: Duration.seconds(10),
  retries: 10,
  // A restarted validator replays from its own volume and catches up within minutes.
  startPeriod: Duration.seconds(300),
};

export class ValidatorFleetInfrastructure extends Stack {
  public static readonly STACK_NAME = 'PrivateChainValidatorFleet';
  private validatorKeyTable: ValidatorInfoTable;
  private ValidatorECCKeySet: ValidatorECCKeySet;
  // Upload genesis.json / static-nodes.json, which every node's launch hook fetches.
  private genesisGenerator: GenesisGenerator;
  private bootNodeArtifactGenerator: BootNodeArtifactGenerator;
  public readonly shardId: string;

  private vpc: IVpc;

  private ecsCluster: Cluster;

  private validatorSecurityGroup: SecurityGroup;
  private validatorVPCEService: VpcEndpointService;

  private vpcEndpointSecurityGroup: ISecurityGroup;

  private validatorEc2TaskDefinition: Ec2TaskDefinition;

  private ddbEntries: ValidatorInfoTableEntries;

  private asgCapacityProvider: AsgCapacityProvider;

  private launchHookEventRule: Rule;

  private terminationHookEventRule: Rule;

  private validatorHostedZone: PrivateHostedZone;

  private configBucket: Bucket;

  private stage: string;

  private validatorServiceDomainName: string;

  // Default mode: validators behind the PrivateLink NLB. Undefined when the RPC tier is enabled.
  private ecsService?: NetworkLoadBalancedEc2Service;
  // RPC-tier mode: validators run without a load balancer.
  private validatorService?: Ec2Service;

  private dlmPolicy: DLMPolicy;

  private validatorASG: BlockchainNodeASG;

  private dlmPolicyResource: AwsCustomResource;

  private privateChainValidatorInfoTableKey: Key;
  private ebsVolumeEncryptionKey: Key;
  private numValidators: number;

  // -------- Dedicated RPC tier (NUM_RPC_NODES >= 1) --------
  private rpc: RpcTierConfig;
  private rpcEnabled: boolean;
  private taskExecutionRole: Role;
  private besuLogGroup: LogGroup;
  private besuImage: ContainerImage;
  private rpcCluster?: Cluster;
  private rpcTaskDefinition?: Ec2TaskDefinition;
  private rpcNodeTable?: ValidatorInfoTable;
  private rpcSlotEntries?: NodeSlotTableEntries;
  private rpcSecurityGroup?: SecurityGroup;
  private rpcASG?: BlockchainNodeASG;
  private rpcService?: Ec2Service;
  private rpcTargetGroup?: NetworkTargetGroup;

  region: string;

  constructor(scope: App, id: string, props: ValidatorFleetInfrastructureProps) {
    super(scope, id, props);
    this.shardId = props.shardId;
    this.stage = props.stage;
    this.region = props.env.region ?? 'us-east-1';
    const stackAccount = props.env.account ?? '';

    this.vpc = props.fleetVpc;
    this.configBucket = props.fleetConfigBucket;
    this.validatorSecurityGroup = props.fleetSecurityGroup;

    this.numValidators = process.env.NUM_VALIDATORS ? parseInt(process.env.NUM_VALIDATORS) : PUBLIC_KEYS_BASE64.length;
    if (this.numValidators != PUBLIC_KEYS_BASE64.length && !process.env.FIRST_DEPLOY) {
      console.error('Number of Public Keys does not match desired Number of Validators.');
      console.error('Please correct this by adding or removing public keys in the file /lib/constants/keys.ts');
      throw new Error('Invalid Configuration.');
    }

    this.rpc = getRpcTierConfig();
    this.rpcEnabled = this.rpc.numNodes > 0;

    this.createEncryptionKeys();

    this.createDDB();
    this.createKMSKeysAndRoles();
    this.createGenesis(stackAccount);

    this.createBootNodeArtifacts(stackAccount);

    this.createSnapshotManagement();

    this.createValidatorDNS();

    this.createECSCluster(props.imageProviderAccount);

    this.createASGInstanceLaunchHook(stackAccount);
    this.createASGInstanceTerminationHook(stackAccount);
    this.createASG();
    if (this.rpcEnabled) {
      this.createRpcTier(stackAccount);
    }
    this.createVPCEndpointService(props.allowedPrincipals);

    // -------------------- Monitoring --------------------
    const monitoring = new MonitoringFacade(this, 'BesuPrivateChain');

    new BesuMonitoring(this, 'BesuMon', {
      monitoringFacade: monitoring,
      stage: this.stage,
      alarmNamePrefix: `${this.stage}-besu`,
      region: this.region,
      clusterName: this.ecsCluster.clusterName,
    });

    new BlockchainNodeDiskMonitoring(this, 'DiskMon', {
      monitoringFacade: monitoring,
      stage: this.stage,
      alarmNamePrefix: `${this.stage}-disk`,
      region: this.region,
      blockchainASGName: this.validatorASG.asg.autoScalingGroupName,
      diskMetricsNamespace: PrivateChainMetricsNameSpace,
      blockchainNodeDisks: [
        { diskName: 'root', diskMountPoint: '/' },
        // Chain data lives on the separate per-validator EBS volume, not the root volume.
        { diskName: 'data', diskMountPoint: EC2_DATA_DIR },
      ],
    });

    if (this.rpcEnabled) {
      this.createRpcMonitoring(monitoring);
    }
    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'AwsSolutions-SMG4',
        reason: 'The validator to key mapping will remain constant throughout the life of the blockchain unless the customer chooses to rotate keys/validators, which is possible with manual work on the customer’s side but is beyond the scope of this node runners project.',
      },
      {
        id: 'AwsSolutions-ELB2',
        reason: 'Access logs are configured to be stored in an S3 bucket.',
      },
      {
        id: 'AwsSolutions-AS3',
        reason: 'When the ASG launches a new validator, an ASG lifecycle hook will make a call to an AWS Lambda function which will assign one of the available keys to this new validator. The Lambda function will also assign the IAM role required to make use of this key to this new validator. The Auto Scaling group is configured to run a maximum of 3 instances, but it is possible to increase this and extend the Lambdas functionality to incorporate a notification.',
      },
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AWS managed policies are used to provide the necessary permissions for the validator nodes to interact with other AWS services within the isolated VPC environment.',
      },
      {
        id: 'AwsSolutions-ECS2',
        reason: 'The environment variables in the task definition are used to configure the Besu client running in the validator nodes. These variables do not contain sensitive information and are necessary for the proper operation of the private blockchain.',
      },
      {
        id: 'AwsSolutions-L1',
        reason: 'The Lambda function is used for a specific purpose within the deployment and has been tested with the current runtime version. Upgrading to the latest runtime may introduce compatibility issues and is not recommended for this deployment.',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'Wildcard permissions are required to provide flexibility for managing dynamically created resources during Auto Scaling operations, encryption key re-encryption across multiple KMS keys, and interaction with S3 buckets for artifact management, while IAM roles are scoped to specific principals and resource tags to mitigate potential security risks.',
      },
      {
        id: 'AwsSolutions-EC23',
        reason: 'This security group rule is intentionally permissive to allow essential peer-to-peer communication within the validator node fleet. It enables necessary data synchronization, consensus mechanisms, and other critical operations for the blockchain network. The rule is restricted to internal communication between validator nodes and does not expose the system to external threats.',
      },
      {
        id: 'AwsSolutions-SNS2',
        reason: 'Encryption not required for this SNS topic'
      },
      {
        id: 'AwsSolutions-SNS3',
        reason: 'SSL not required for this SNS topic'
      }
    ]);
  }

  private createEncryptionKeys(): void {
    // DynamoDB keys
    this.privateChainValidatorInfoTableKey = new Key(this, 'PrivateChainValidatorInfoTableKey', {
      alias: 'PrivateChainValidatorInfoTableKey',
      description: 'KMS Key for Private Chain validator key DynamoDB table.',
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });


    // S3 keys
    const privateChainValidatorInfrastructureS3BucketKey = new Key(
      this,
      'PrivateChainValidatorInfrastructureS3BucketKey',
      {
        alias: 'PrivateChainValidatorInfrastructureS3BucketKey',
        description: 'KMS Key for Private Chain validator node infrastructure buckets',
        enableKeyRotation: true,
        removalPolicy: RemovalPolicy.DESTROY,
      },
    );

    // EBS volume keys
    this.ebsVolumeEncryptionKey = new Key(this, 'PrivateChainEbsVolumeEncryptionKey', {
      alias: 'PrivateChainEbsVolumeEncryptionKey',
      description: 'KMS Key for Private Chain EBS volume encryption.',
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }

  private createDDB(): void {
    this.validatorKeyTable = new ValidatorInfoTable(this, ResourceName.Table.ValidatorKeys, {
      shardId: this.shardId,
      encryptionKey: this.privateChainValidatorInfoTableKey,
    });
    if (this.rpcEnabled) {
      // RPC slot table: same shape as the validator key table, so the lifecycle hooks are shared.
      this.rpcNodeTable = new ValidatorInfoTable(this, ResourceName.Table.RpcNodes, {
        shardId: this.shardId,
        encryptionKey: this.privateChainValidatorInfoTableKey,
        tableNamePrefix: ResourceName.Table.RpcNodes,
      });
    }
  }

  private createGenesis(serviceAccount: string): void {
    this.genesisGenerator = new GenesisGenerator(this, 'GenesisGenerator', {
      resourcePrefix: 'Validator',
      serviceAccount: serviceAccount,
      region: this.region,
      shardId: this.shardId,
      configBucket: this.configBucket,
      validatorKeySet: this.ValidatorECCKeySet,
      version: process.env.FIRST_DEPLOY ? 0 : 1
    });
  }

  private createBootNodeArtifacts(serviceAccount: string): void {
    this.bootNodeArtifactGenerator = new BootNodeArtifactGenerator(this, 'BootNodeArtifactGenerator', {
      resourcePrefix: 'Validator',
      serviceAccount: serviceAccount,
      region: this.region,
      shardId: this.shardId,
      configBucket: this.configBucket,
      validatorKeySet: this.ValidatorECCKeySet,
      version: process.env.FIRST_DEPLOY ? 0 : 1
    });
  }

  private createKMSKeysAndRoles() {
    // Create KMS Keys and associated Roles.
    this.ValidatorECCKeySet = new ValidatorECCKeySet(this, `kms-keyset`, {
      numberOfKeys: this.numValidators,
      region: this.region,
      stage: this.stage,
      namePrefix: `Shard-${this.shardId}-`,
      retainRoles: false,
    });

    for (const role of this.ValidatorECCKeySet.getAllRoles()) {
      // Grant all roles DDB read access.
      this.validatorKeyTable.table.grantReadData(role);
      this.grantAccessToDeploymentBucket(role);
    }
    // Sync all roles and kms keys with entries in the DDB table.
    this.ddbEntries = new ValidatorInfoTableEntries(this, `key-ddb-rows`, {
      ValidatorECCKeys: this.ValidatorECCKeySet,
      tableArn: this.validatorKeyTable.table.tableArn,
      tableName: this.validatorKeyTable.tableName,
      safeDelete: false,
      validatorKeyTableEncryptionKey: this.privateChainValidatorInfoTableKey,
    });
  }

  private createValidatorDNS() {
    const zoneName = getShardZoneName(this.shardId);
    this.validatorHostedZone = new PrivateHostedZone(this, 'ValidatorDNSHostedZone', {
      zoneName: zoneName,
      vpc: this.vpc,
    });

    for (const keyNumber of this.ValidatorECCKeySet.eccKeys.keys()) {
      new ARecord(this, 'AliasRecord' + keyNumber, {
        zone: this.validatorHostedZone,
        // Format has to match lifecycle hook.
        recordName: getValidatorHostName(this.shardId, keyNumber),
        // Target cannot be empty. LifeCycle Launch Hook will UPSERT into this target
        // with a value corresponding to the IP address of the instance.
        target: RecordTarget.fromIpAddresses('127.0.0.1'),
      });
    }
    // Lambda function to delete Route 53 records in the hosted zone
    const cleanupFunction = new lambda.Function(this, 'HostedZoneCleanupFunction', {
      runtime: lambda.Runtime.PYTHON_3_9,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, './lambda-functions/cleanup')),  // Path to Lambda code
      environment: {
        HOSTED_ZONE_ID: this.validatorHostedZone.hostedZoneId,
      },
    });

    // Add IAM policy for Route 53 access
    cleanupFunction.addToRolePolicy(new PolicyStatement({
      actions: ['route53:ListResourceRecordSets', 'route53:ChangeResourceRecordSets'],
      resources: [`arn:aws:route53:::hostedzone/${this.validatorHostedZone.hostedZoneId}`],
    }));

    // Custom resource to trigger the cleanup function during stack deletion
    new AwsCustomResource(this, 'HostedZoneCleanupResource', {
      policy: AwsCustomResourcePolicy.fromStatements([
        new PolicyStatement({
          actions: ['lambda:InvokeFunction'],
          resources: [cleanupFunction.functionArn],
        }),
      ]),
      onDelete: {
        service: 'Lambda',
        action: 'invoke',
        parameters: {
          FunctionName: cleanupFunction.functionName,
          Payload: JSON.stringify({}),
        },
        physicalResourceId: PhysicalResourceId.of('HostedZoneCleanupTrigger'),
      },
    });
  }

  private createECSCluster(imageProviderAccount: string): void {
    // ECS Cluster
    this.ecsCluster = new Cluster(this, `ecs-cluster`, {
      vpc: this.vpc,
      clusterName: getValidatorClusterName(this.shardId),
      containerInsights: true,
    });
    // Makes it easier to destroy / recreate stack.
    this.ecsCluster.applyRemovalPolicy(RemovalPolicy.DESTROY);

    this.taskExecutionRole = new Role(this, `Shard-${this.shardId}-taskExecutionRole`, {
      assumedBy: new ServicePrincipal('ecs-tasks.amazonaws.com'),
      roleName: `Shard-${this.shardId}-taskExecutionRole`,
    });

    this.taskExecutionRole.addManagedPolicy(
      ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
    );

    this.besuLogGroup = new LogGroup(this, `Shard-${this.shardId}-Besu-LogGroup`, {
      logGroupName: `Shard-${this.shardId}-Besu-LogGroup`,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.besuImage = ContainerImage.fromRegistry(
      `${imageProviderAccount}.dkr.ecr.${this.region}.amazonaws.com/besu:${BESU_IMAGE_TAG}`,
    );

    this.validatorEc2TaskDefinition = this.createBesuTaskDefinition(NodeType.VALIDATOR);

    if (this.rpcEnabled) {
      // Separate cluster: a DAEMON service places one task on every instance in its cluster.
      this.rpcCluster = new Cluster(this, `rpc-ecs-cluster`, {
        vpc: this.vpc,
        clusterName: getRpcClusterName(this.shardId),
        containerInsights: true,
      });
      this.rpcCluster.applyRemovalPolicy(RemovalPolicy.DESTROY);
      this.rpcTaskDefinition = this.createBesuTaskDefinition(NodeType.RPC);
    }
  }

  private createBesuTaskDefinition(role: NodeType): Ec2TaskDefinition {
    const isValidator = role === NodeType.VALIDATOR;
    const mountVolumeName = 'data-volume-0';

    const taskDefinition = new Ec2TaskDefinition(this, isValidator ? 'ecstask' : 'rpctask', {
      networkMode: NetworkMode.HOST,
      executionRole: this.taskExecutionRole,
      volumes: [{ name: mountVolumeName, host: { sourcePath: EC2_DATA_DIR } }],
    });

    //Ec2TaskDefinition layer 2 construct automatically creates a role if no role is provided
    //This modifies the underlying layer 1 construct to set taskRole = none so task can use ec2 instance role
    const cfnTaskDef = taskDefinition.node.defaultChild as CfnTaskDefinition;
    cfnTaskDef.taskRoleArn = '';

    const baseCommand = this.getBesuCommand(role);
    const command = this.addApplicableDebugFlags(baseCommand);

    // With the RPC tier enabled, validators serve RPC on localhost only (operators via SSM).
    const rpcHost = isValidator && this.rpcEnabled ? '127.0.0.1' : '0.0.0.0';

    const options: ContainerDefinitionOptions = {
      image: this.besuImage,
      memoryLimitMiB: process.env.BESU_MEMORY_LIMIT_GB ? parseInt(process.env.BESU_MEMORY_LIMIT_GB) * 1000 : 12000,
      containerName: isValidator ? `blockchain-service-shard-${this.shardId}` : `rpc-service-shard-${this.shardId}`,
      command: command,
      environment: {
        BESU_NETWORK_ID: '' + (CHAIN_CONFIG.DEFAULT_NETWORK_ID + parseInt(this.shardId) - 1),
        BESU_RPC_HTTP_CORS_ORIGINS: 'all',
        BESU_RPC_HTTP_ENABLED: 'true',
        BESU_RPC_HTTP_HOST: rpcHost,
        BESU_HOST_ALLOWLIST: '*',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://localhost:${CLIENT_CONFIG.OTEL_PORT}`,
        // CloudWatch does not provide an HTTPS endpoint for OTEL.
        OTEL_EXPORTER_OTLP_INSECURE: 'true',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
        OTEL_METRIC_EXPORT_INTERVAL: '15000',
        OTEL_TRACES_SAMPLER: 'always_off',
      },
      logging: LogDriver.awsLogs({
        logGroup: this.besuLogGroup,
        streamPrefix: isValidator ? 'ChainLogs' : 'RpcLogs',
      }),
      portMappings: [
        {
          containerPort: CLIENT_CONFIG.HTTP_RPC_PORT,
          hostPort: CLIENT_CONFIG.HTTP_RPC_PORT,
          protocol: ECSProtocol.TCP,
        },
        {
          containerPort: CLIENT_CONFIG.DISCOVERY_PORT,
          hostPort: CLIENT_CONFIG.DISCOVERY_PORT,
          protocol: ECSProtocol.TCP,
        },
        {
          containerPort: CLIENT_CONFIG.DISCOVERY_PORT,
          hostPort: CLIENT_CONFIG.DISCOVERY_PORT,
          protocol: ECSProtocol.UDP,
        },
      ],
      // Validators without an NLB: a container health check makes ECS rolling deploys wait for
      // each restarted validator to be synced and peered before stopping the next one.
      ...(isValidator && this.rpcEnabled ? { healthCheck: BESU_READINESS_HEALTH_CHECK } : {}),
      // RPC nodes hold thousands of client sockets.
      ...(isValidator ? {} : { ulimits: [{ name: UlimitName.NOFILE, softLimit: 65536, hardLimit: 65536 }] }),
    };
    const container = taskDefinition.addContainer('container', options);
    container.addMountPoints({
      containerPath: CLIENT_CONFIG.DATA_DIR,
      sourceVolume: mountVolumeName,
      readOnly: false,
    });
    return taskDefinition;
  }

  private getBesuCommand(role: NodeType): string[] {
    const isValidator = role === NodeType.VALIDATOR;
    const clientApis = process.env.ALLOWED_RPC_APIS ?? CLIENT_CONFIG.DEFAULT_ALLOWED_RPCS;
    // A validator's RPC port only faces clients when there is no RPC tier.
    const rpcApis = isValidator && this.rpcEnabled ? process.env.VALIDATOR_RPC_APIS ?? DEFAULT_VALIDATOR_RPC_APIS : clientApis;
    const maxConnections = isValidator ? CLIENT_CONFIG.MAX_CONNECTIONS : this.rpc.maxConnections;
    return [
      `--data-path=${CLIENT_CONFIG.DATA_DIR}`,
      `--genesis-file=${CLIENT_CONFIG.CONFIG_DIR}/${CLIENT_CONFIG.GENESIS_FILE_NAME}`,
      `--static-nodes-file=${CLIENT_CONFIG.CONFIG_DIR}/${CLIENT_CONFIG.BOOTNODES_FILE_NAME}`,
      '--Xdns-enabled=true',
      `--p2p-port=${CLIENT_CONFIG.DISCOVERY_PORT}`,
      '--rpc-http-enabled=true',
      `--rpc-http-port=${CLIENT_CONFIG.HTTP_RPC_PORT}`,
      `--rpc-http-api=${rpcApis}`,
      '--rpc-http-cors-origins=all',
      '--logging=INFO',
      '--min-gas-price=0',
      // RPC nodes have no validator key: Besu generates a node key in --data-path (on the node's
      // persistent EBS volume), so its enode ID survives instance replacement.
      ...(isValidator ? [`--node-private-key-file=${CLIENT_CONFIG.CONFIG_DIR}/${CLIENT_CONFIG.PRIVATE_KEY_FILE_NAME}`] : []),
      '--metrics-enabled',
      '--metrics-protocol=opentelemetry',
      `--rpc-http-max-active-connections=${maxConnections}`,
      // Block producers move each block's gas limit toward this target (by at most 1/1024 per
      // block), so capacity can be raised on a running chain without a new genesis.
      ...(isValidator && process.env.TARGET_GAS_LIMIT ? [`--target-gas-limit=${parseInt(process.env.TARGET_GAS_LIMIT)}`] : []),
      // With an RPC tier, client txs reach validators by gossip, i.e. as remote txs. Accept the
      // chain's zero gas price for those explicitly instead of relying on defaults.
      ...(this.rpcEnabled ? ['--tx-pool-min-gas-price=0'] : []),
      ...(isValidator ? [] : ['--sync-mode=FULL']),
      // Optional tuning (verified against the 26.11.3 CLI). Blocks hold at most this many txs
      // from the layered pool (default 10000).
      ...(process.env.TX_POOL_MAX_PRIORITIZED ? [`--tx-pool-max-prioritized=${parseInt(process.env.TX_POOL_MAX_PRIORITIZED)}`] : []),
      ...(process.env.BONSAI_PARALLEL_TX === 'true' ? ['--bonsai-parallel-tx-processing-enabled=true'] : []),
    ];
  }

  private addApplicableDebugFlags(command: string[]): string[] {
    return [...command, '--revert-reason-enabled=true'];
  }

  private grantAccessToDeploymentBucket(role: Role): void {
    const fleetConfigBucketArn = Fn.importValue('FleetConfigBucketArn');
    const kmsKeyArn = Fn.importValue('S3BucketKeyArn');
    // Grant access to deployment bucket to get assets (e.g. lambdas)
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetObject', 's3:ListBucket'],
        resources: [
          // Scoped down to deployment bucket only.
          fleetConfigBucketArn,
        ],
      }),
    );

    // Grant access to decrypt kms key for deployment bucket
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'kms:DescribeKey',
          'kms:Encrypt',
          'kms:Decrypt',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey',
          'kms:GenerateDataKeyWithoutPlaintext',
        ],
        // Scoped down to deployment-bucket KMS key only.
        resources: [kmsKeyArn],
      }),
    );
  }

  private createASG(): void {
    const asgName = getAutoscalingGroupName(this.shardId);
    const defaultInstanceRole = new Role(this, `validator-instance-role`, {
      assumedBy: new ServicePrincipal('ec2.amazonaws.com'),
      roleName: `${asgName}-ValidatorDefaultRole`,
      inlinePolicies: EC2DefaultPolicy,
    });

    defaultInstanceRole.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('CloudWatchLogsFullAccess'));
    defaultInstanceRole.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'));
    defaultInstanceRole.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy'));

    this.grantAccessToDeploymentBucket(defaultInstanceRole);
    const validatorNumber = process.env.FIRST_DEPLOY ? 0 : PUBLIC_KEYS_BASE64.length;

    const validatorASG = new BlockchainNodeASG(this, ResourceName.ASG.Validators, {
      resourcePrefix: ResourceName.ASG.Validators,
      userData: getUserData(
        this.ecsCluster.clusterName,
        this.stackName,
        this.region,
        ResourceName.ASG.ValidatorASGLogicalId,
        NodeType.VALIDATOR,
      ),
      asgSizeConfiguration: {
        minCapacity: validatorNumber,
        desiredCapacity: validatorNumber,
        maxCapacity: validatorNumber,
      },
      deploymentProps: {
        CFN_SIGNAL_MIN_SUCCESS_PERCENTAGE: 100,
        CFN_SIGNAL_TIMEOUT_DURATION: Duration.minutes(15),
        MIN_INSTANCES_IN_SERVICE_DURING_DEPLOYMENT: 0,
        ROLLING_UPDATE_MAX_BATCH_SIZE: 1,
      },
      vpc: this.vpc,
      name: asgName,
      securityGroup: this.validatorSecurityGroup,
      availabilityZones: this.availabilityZones,
      blockchainNodeProps: {
        instanceType: process.env.VALIDATOR_INSTANCE_TYPE ?
          new InstanceType(process.env.VALIDATOR_INSTANCE_TYPE) :
          InstanceType.of(InstanceClass.C7G, InstanceSize.XLARGE2),
        rootVolumeSizeInGB: 42,
        defaultInstanceRole: defaultInstanceRole,
      },
      asgLogicalId: ResourceName.ASG.ValidatorASGLogicalId,
    });

    // Update the KMS keys in DDB before manipulating the ASG.
    validatorASG.node.addDependency(this.ddbEntries);
    validatorASG.node.addDependency(this.ValidatorECCKeySet);
    validatorASG.node.addDependency(this.genesisGenerator, this.bootNodeArtifactGenerator);
    // Hooks need to be ready before instance launch/termination during Asg creation
    validatorASG.node.addDependency(this.launchHookEventRule);
    validatorASG.node.addDependency(this.terminationHookEventRule);

    // TODO : cfn-signal permissions?
    defaultInstanceRole.addToPolicy(
      new PolicyStatement({
        actions: ['cloudformation:Describe*', 'cloudformation:SignalResource'],
        effect: Effect.ALLOW,
        resources: [this.stackId],
      })
    );

    this.asgCapacityProvider = new AsgCapacityProvider(this, 'capacity-provider', {
      autoScalingGroup: validatorASG.asg,
      canContainersAccessInstanceRole: true,
      enableManagedScaling: false, // Managed Scaling disabled as each daemon task runs on its own EC2 instance. ASG is set to a fixed capacity of 4 (min/max), but this can be adjusted for scalability.
      enableManagedTerminationProtection: false
    });
    this.ecsCluster.addAsgCapacityProvider(this.asgCapacityProvider, {
      canContainersAccessInstanceRole: true,
    });
    this.validatorASG = validatorASG;

    // Install OTel Collector via SSM State Manager (uses existing SSM VPC endpoint)
    new ssm.CfnAssociation(this, 'OTelCollectorAssociation', {
      name: 'AWS-ConfigureAWSPackage',
      associationName: `Shard-${this.shardId}-OTelCollector`,
      parameters: {
        action: ['Install'],
        name: ['AWSDistroOTel-Collector'],
      },
      targets: [{
        key: 'tag:aws:autoscaling:groupName',
        values: [getAutoscalingGroupName(this.shardId)],
      }],
      applyOnlyAtCronInterval: false,
    });
  }


  /**
   * Dedicated RPC tier: non-signing Besu nodes that serve all client JSON-RPC behind the
   * endpoint service. Each node owns a slot (persistent EBS volume pinned to an AZ), mirroring how
   * validators own keys, so a replaced node resumes from its volume instead of resyncing.
   */
  private createRpcTier(serviceAccount: string): void {
    const rpcCluster = this.rpcCluster!;
    const rpcTable = this.rpcNodeTable!;
    const asgName = getAutoscalingGroupName(this.shardId, ResourceName.ASG.Rpc);
    const tableKeyArn = this.privateChainValidatorInfoTableKey.keyArn;

    this.rpcSlotEntries = new NodeSlotTableEntries(this, 'rpc-slot-rows', {
      numSlots: this.rpc.numNodes,
      tableArn: rpcTable.table.tableArn,
      tableName: rpcTable.tableName,
      tableEncryptionKey: this.privateChainValidatorInfoTableKey,
    });

    // Lifecycle hooks (same functions as validators, NODE_ROLE=RPC: no key, role or DNS).
    const launchHook = new InstanceLaunchHook(this, 'RpcInstanceLaunchHook', {
      resourcePrefix: 'Rpc',
      region: this.region,
      serviceAccount,
      tableName: rpcTable.tableName,
      shardId: this.shardId,
      autoScalingGroupName: asgName,
      s3BucketName: this.configBucket.bucketName,
      genesisFileName: getGenesisFileName(this.ValidatorECCKeySet.keys().map(String)),
      bootnodesFileName: getBootnodesFileName(this.ValidatorECCKeySet.keys().map(String)),
      ebsEncryptionKeyArn: this.ebsVolumeEncryptionKey.keyArn,
      nodeRole: NodeType.RPC,
      ebsSizeGb: this.rpc.ebsSizeGb,
      // EBS key (volumes), table key (slots), config bucket key (genesis / static-nodes objects).
      kmsKeyArns: [this.ebsVolumeEncryptionKey.keyArn, tableKeyArn, Fn.importValue('S3BucketKeyArn')],
    });
    const launchRule = new Rule(this, 'RpcLaunchEventRule', {
      ruleName: 'RpcLaunchEventRule' + this.shardId,
      eventPattern: {
        source: ['aws.autoscaling'],
        detail: { LifecycleTransition: ['autoscaling:EC2_INSTANCE_LAUNCHING'], AutoScalingGroupName: [asgName] },
      },
    });
    launchRule.addTarget(new LambdaFunction(launchHook.lambda));

    const terminationHook = new InstanceTerminationHook(this, 'RpcInstanceTerminationHook', {
      resourcePrefix: 'Rpc',
      region: this.region,
      serviceAccount,
      tableName: rpcTable.tableName,
      shardId: this.shardId,
      autoScalingGroupName: asgName,
      ecsClusterName: getRpcClusterName(this.shardId),
      // Longer than the 30 s NLB deregistration delay.
      drainTimeoutSeconds: 60,
      kmsKeyArns: [tableKeyArn],
    });
    const terminationRule = new Rule(this, 'RpcTerminationEventRule', {
      ruleName: 'RpcTerminationEventRule' + this.shardId,
      eventPattern: {
        source: ['aws.autoscaling'],
        detail: { LifecycleTransition: ['autoscaling:EC2_INSTANCE_TERMINATING'], AutoScalingGroupName: [asgName] },
      },
    });
    terminationRule.addTarget(new LambdaFunction(terminationHook.lambda));

    // Client RPC reaches RPC nodes only via the NLB (PrivateLink traffic arrives from NLB IPs).
    this.rpcSecurityGroup = new SecurityGroup(this, 'rpc-sg', {
      vpc: this.vpc,
      allowAllOutbound: false,
      description: 'Besu RPC tier: JSON-RPC from the NLB',
    });
    this.rpcSecurityGroup.addIngressRule(
      Peer.ipv4(this.vpc.vpcCidrBlock),
      Port.tcp(CLIENT_CONFIG.HTTP_RPC_PORT),
      'JSON-RPC from the PrivateLink NLB and its health checks',
    );

    // Instance role: no Secrets Manager access (RPC nodes never hold a validator key).
    const instanceRole = new Role(this, 'rpc-instance-role', {
      assumedBy: new ServicePrincipal('ec2.amazonaws.com'),
      roleName: `${asgName}-RpcDefaultRole`,
      inlinePolicies: EC2DefaultPolicy,
    });
    instanceRole.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('CloudWatchLogsFullAccess'));
    instanceRole.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'));
    instanceRole.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy'));
    this.grantAccessToDeploymentBucket(instanceRole);
    instanceRole.addToPolicy(
      new PolicyStatement({
        actions: ['cloudformation:Describe*', 'cloudformation:SignalResource'],
        effect: Effect.ALLOW,
        resources: [this.stackId],
      }),
    );

    // Size 0 during FIRST_DEPLOY, like validators: RPC nodes can only signal once validators
    // produce blocks, and validators are only scaled up in the second deploy.
    const size = process.env.FIRST_DEPLOY ? 0 : this.rpc.numNodes;
    const rpcASG = new BlockchainNodeASG(this, ResourceName.ASG.Rpc, {
      resourcePrefix: ResourceName.ASG.Rpc,
      userData: getUserData(rpcCluster.clusterName, this.stackName, this.region, ResourceName.ASG.RpcASGLogicalId, NodeType.RPC),
      asgSizeConfiguration: { minCapacity: size, desiredCapacity: size, maxCapacity: size },
      deploymentProps: {
        CFN_SIGNAL_MIN_SUCCESS_PERCENTAGE: 100,
        CFN_SIGNAL_TIMEOUT_DURATION: Duration.minutes(this.rpc.signalTimeoutMinutes),
        // Replace one node at a time and keep the rest serving.
        MIN_INSTANCES_IN_SERVICE_DURING_DEPLOYMENT: Math.max(0, size - 1),
        ROLLING_UPDATE_MAX_BATCH_SIZE: 1,
      },
      vpc: this.vpc,
      name: asgName,
      // Fleet SG for P2P with validators; RPC SG for client traffic.
      securityGroup: this.validatorSecurityGroup,
      additionalSecurityGroups: [this.rpcSecurityGroup],
      availabilityZones: this.availabilityZones,
      blockchainNodeProps: {
        instanceType: new InstanceType(this.rpc.instanceType),
        rootVolumeSizeInGB: 42,
        defaultInstanceRole: instanceRole,
      },
      asgLogicalId: ResourceName.ASG.RpcASGLogicalId,
    });
    rpcASG.node.addDependency(this.rpcSlotEntries);
    // On a fresh deploy the files are written in the same deploy that scales the ASG up.
    rpcASG.node.addDependency(this.genesisGenerator, this.bootNodeArtifactGenerator);
    rpcASG.node.addDependency(launchRule);
    rpcASG.node.addDependency(terminationRule);
    this.rpcASG = rpcASG;

    const capacityProvider = new AsgCapacityProvider(this, 'rpc-capacity-provider', {
      autoScalingGroup: rpcASG.asg,
      canContainersAccessInstanceRole: true,
      enableManagedScaling: false,
      enableManagedTerminationProtection: false,
    });
    rpcCluster.addAsgCapacityProvider(capacityProvider, { canContainersAccessInstanceRole: true });

    new ssm.CfnAssociation(this, 'RpcOTelCollectorAssociation', {
      name: 'AWS-ConfigureAWSPackage',
      associationName: `Shard-${this.shardId}-Rpc-OTelCollector`,
      parameters: { action: ['Install'], name: ['AWSDistroOTel-Collector'] },
      targets: [{ key: 'tag:aws:autoscaling:groupName', values: [asgName] }],
      applyOnlyAtCronInterval: false,
    });

    this.rpcService = new Ec2Service(this, 'rpc-service', {
      cluster: rpcCluster,
      taskDefinition: this.rpcTaskDefinition!,
      serviceName: `besu-rpc-shard-${this.shardId}`,
      daemon: true,
      placementConstraints: [PlacementConstraint.distinctInstances()],
      minHealthyPercent: rpcMinHealthyPercent(this.rpc.numNodes),
      maxHealthyPercent: 100,
      // A brand-new RPC node replays the chain before /readiness passes; don't let ECS kill it.
      healthCheckGracePeriod: Duration.minutes(this.rpc.signalTimeoutMinutes),
      circuitBreaker: { rollback: false },
    });
    // No dependency on the RPC ASG: the ASG only completes once its nodes signal "synced", which
    // needs this service to have started Besu on them. The client listener switch waits for both.
    // The service is attached to the endpoint NLB in createVPCEndpointService.
  }

  private createRpcMonitoring(monitoring: MonitoringFacade): void {
    new BesuMonitoring(this, 'BesuRpcMon', {
      monitoringFacade: monitoring,
      stage: this.stage,
      alarmNamePrefix: `${this.stage}-besu-rpc`,
      region: this.region,
      clusterName: this.rpcCluster!.clusterName,
      tierName: 'BesuRpc',
      // An RPC node peers with every validator (and other RPC nodes).
      minPeerCount: Math.min(2, this.numValidators),
      maxRpcConnections: this.rpc.maxConnections,
      alarmOnGasUtilization: false,
      behindValidators: { validatorClusterName: this.ecsCluster.clusterName, maxBlocksBehind: 10 },
    });

    new BlockchainNodeDiskMonitoring(this, 'RpcDiskMon', {
      monitoringFacade: monitoring,
      stage: this.stage,
      alarmNamePrefix: `${this.stage}-rpc-disk`,
      region: this.region,
      blockchainASGName: this.rpcASG!.asg.autoScalingGroupName,
      diskMetricsNamespace: PrivateChainMetricsNameSpace,
      blockchainNodeDisks: [
        { diskName: 'root', diskMountPoint: '/' },
        { diskName: 'data', diskMountPoint: EC2_DATA_DIR },
      ],
    });

    // Fewer healthy RPC targets than nodes: capacity is reduced (0 = endpoint down).
    new Alarm(this, 'RpcHealthyHostsAlarm', {
      alarmName: `${this.stage}-besu-rpc-healthyHostsLow-shard-${this.shardId}`,
      alarmDescription: 'Fewer RPC nodes are healthy behind the endpoint NLB than configured.',
      metric: this.rpcTargetGroup!.metrics.healthyHostCount({ period: Duration.minutes(1) }),
      comparisonOperator: CwComparison.LESS_THAN_THRESHOLD,
      threshold: this.rpc.numNodes,
      evaluationPeriods: 5,
      datapointsToAlarm: 5,
      treatMissingData: CwMissing.BREACHING,
    });
  }

  /**
   * Shared NLB settings for whichever tier sits behind the endpoint service.
   * - 30 s deregistration delay (default 300 s made each one-at-a-time rollout step take 5+ min).
   * - Cross-zone on: with fewer targets than AZs, an AZ's NLB node would otherwise have no target.
   */
  private configureClientFacingNlbService(service: NetworkLoadBalancedEc2Service, healthCheckPath: string) {
    service.targetGroup.healthCheck = {
      interval: Duration.seconds(NLB_HEALTH_CHECK_INTERVAL),
      // https://besu.hyperledger.org/stable/public-networks/how-to/use-besu-api/json-rpc?h=liveness#liveness
      path: healthCheckPath,
      port: CLIENT_CONFIG.HTTP_RPC_PORT + '',
      protocol: Protocol.HTTP,
      healthyHttpCodes: '200',
    };
    service.targetGroup.setAttribute('deregistration_delay.timeout_seconds', '30');
    service.targetGroup.setAttribute('deregistration_delay.connection_termination.enabled', 'true');
    service.loadBalancer.setAttribute('load_balancing.cross_zone.enabled', 'true');

    // NetworkLoadBalancedEc2Service doesn't provide a way to set the scheduling strategy to daemon,
    // so do it manually via escape hatches
    const cfnService = service.service.node.defaultChild as CfnService;
    cfnService.schedulingStrategy = 'DAEMON';

    // NetworkLoadBalancedEc2Service doesn't provide a way to remove the default listener.
    const cfnListener = service.listener.node.defaultChild as CfnListener;
    cfnListener.protocol = ELBProtocol.TCP;
    cfnListener.port = 80; // NETWORK_CONFIG.TLS_PORT;

    // TODO : Add cert, make it configurable.
    // cfnListener.sslPolicy = SslPolicy.RECOMMENDED_TLS;
    // cfnListener.certificates = [{ certificateArn: cert.certificateArn }];
  }

  /**
   * RPC-tier mode: the endpoint NLB (same logical ID as in default mode) forwards to the RPC nodes.
   *
   * An endpoint service can't drop an NLB that has endpoint connections, so switching modes keeps
   * the NLB and switches its listener's target group instead (AWS's recommended migration path).
   * Order on a running network:
   *   1. A port-8545 listener attaches the RPC target group to the NLB (ECS requires an attached
   *      target group before it registers tasks), and the RPC service registers its nodes.
   *   2. The RPC ASG completes once its nodes signal "synced".
   *   3. The client listener (port 80) switches to the RPC target group.
   *   4. Validators drop their load balancer; the old validator target group is deleted.
   */
  private createRpcClientNlb(): NetworkLoadBalancer {
    // Validators run without a load balancer. Same service, updated in place: the logical ID is
    // pinned to the default-mode one, because replacing the service would stop every validator at
    // once and halt the chain.
    this.validatorService = new Ec2Service(this, 'validator-service', {
      cluster: this.ecsCluster,
      taskDefinition: this.validatorEc2TaskDefinition,
      serviceName: `besu-privatechain-shard-${this.shardId}`,
      daemon: true,
      placementConstraints: [PlacementConstraint.distinctInstances()],
      minHealthyPercent: ibftSafeMinHealthyPercent(this.numValidators),
      maxHealthyPercent: 100,
      circuitBreaker: { rollback: false },
    });
    const cfnValidatorService = this.validatorService.node.defaultChild as CfnService;
    cfnValidatorService.overrideLogicalId(VALIDATOR_SERVICE_LOGICAL_ID);
    // An empty list (not an absent property) is what makes CloudFormation detach the old NLB.
    cfnValidatorService.loadBalancers = [];
    this.validatorService.node.addDependency(this.validatorASG);

    const nlb = new NetworkLoadBalancer(this, 'client-nlb', {
      vpc: this.vpc,
      internetFacing: false,
      // Cross-zone on: with fewer targets than AZs, an AZ's NLB node would otherwise have no target.
      crossZoneEnabled: true,
      deletionProtection: false,
    });
    (nlb.node.defaultChild as CfnLoadBalancer).overrideLogicalId(CLIENT_NLB_LOGICAL_ID);

    const tg = new NetworkTargetGroup(this, 'rpc-target-group', {
      vpc: this.vpc,
      port: CLIENT_CONFIG.HTTP_RPC_PORT,
      protocol: ELBProtocol.TCP,
      targetType: TargetType.INSTANCE,
      // 30 s instead of the default 300 s, so a one-at-a-time rollout step doesn't take 5+ min.
      deregistrationDelay: Duration.seconds(30),
      connectionTermination: true,
      healthCheck: {
        interval: Duration.seconds(NLB_HEALTH_CHECK_INTERVAL),
        // Only route to nodes that are peered and caught up (avoids stale reads).
        path: '/readiness',
        port: CLIENT_CONFIG.HTTP_RPC_PORT + '',
        protocol: Protocol.HTTP,
        healthyHttpCodes: '200',
      },
    });
    this.rpcTargetGroup = tg;

    // Step 1. Also exposes the RPC tier on its native port through the same endpoint.
    const rpcPortListener = new NetworkListener(this, 'client-nlb-rpc-port-listener', {
      loadBalancer: nlb,
      port: CLIENT_CONFIG.HTTP_RPC_PORT,
      protocol: ELBProtocol.TCP,
      defaultTargetGroups: [tg],
    });
    tg.addTarget(
      this.rpcService!.loadBalancerTarget({
        containerName: this.rpcTaskDefinition!.defaultContainer!.containerName,
        containerPort: CLIENT_CONFIG.HTTP_RPC_PORT,
      }),
    );
    this.rpcService!.node.addDependency(rpcPortListener);

    // Step 3. An L1 listener, so CDK doesn't make the RPC service depend on it (that would be a
    // cycle: this listener must wait for the RPC nodes).
    const clientListener = new CfnListener(this, 'client-nlb-listener', {
      loadBalancerArn: nlb.loadBalancerArn,
      port: CLIENT_LISTENER_PORT,
      protocol: ELBProtocol.TCP,
      defaultActions: [{ type: 'forward', targetGroupArn: tg.targetGroupArn }],
    });
    clientListener.overrideLogicalId(CLIENT_LISTENER_LOGICAL_ID);
    clientListener.node.addDependency(this.rpcService!);
    clientListener.node.addDependency(this.rpcASG!);

    // Step 4.
    this.validatorService.node.addDependency(clientListener);
    return nlb;
  }

  private createVPCEndpointService(allowedPrincipals: ArnPrincipal[]) {
    let clientNlb: NetworkLoadBalancer;
    if (!this.rpcEnabled) {
      // Default mode: clients reach the validators directly.
      this.ecsService = new NetworkLoadBalancedEc2Service(this, `blockchain-service`, {
        cluster: this.ecsCluster,
        taskDefinition: this.validatorEc2TaskDefinition,
        listenerPort: CLIENT_CONFIG.HTTP_RPC_PORT,
        serviceName: `besu-privatechain-shard-${this.shardId}`,
        placementConstraints: [PlacementConstraint.distinctInstances()],
        publicLoadBalancer: false,
        // Never take down more validators than IBFT can tolerate (f = floor((n-1)/3)). The default
        // of 50% lets ECS stop 2 of 4 validators at once, which halts block production.
        minHealthyPercent: ibftSafeMinHealthyPercent(this.numValidators),
        maxHealthyPercent: 100,
        // Max period NLB tolerates failed health checks during startup.
        // Note: this is not applicable after startup.
        healthCheckGracePeriod: Duration.seconds(NLB_HEALTH_CHECK_GRACE_PERIOD),
        circuitBreaker: { rollback: false },
      });
      this.ecsService.node.addDependency(this.validatorASG);
      this.configureClientFacingNlbService(this.ecsService, '/liveness');
      clientNlb = this.ecsService.loadBalancer as NetworkLoadBalancer;
    } else {
      clientNlb = this.createRpcClientNlb();
    }

    // Construct ID is fixed so the service name (what consumers' interface endpoints point at)
    // stays the same in both modes.
    const vpcEndpointService = new VpcEndpointService(this, 'VPCEndpointService', {
      vpcEndpointServiceLoadBalancers: [clientNlb],
      acceptanceRequired: false,
      allowedPrincipals: allowedPrincipals,
    });
    // CfnVPCEndpointService isn't taggable in this aws-cdk-lib version, so Tags.of() is
    // silently ignored. Set the CloudFormation Tags property directly. Revert to
    // Tags.of() after upgrading aws-cdk-lib, or this override will clobber aspect tags.
    // (The L1 child isn't registered as defaultChild here, so find it by type.)
    const cfnVpcEndpointService = vpcEndpointService.node.children
      .find((c): c is aws_ec2.CfnVPCEndpointService => c instanceof aws_ec2.CfnVPCEndpointService);
    if (!cfnVpcEndpointService) {
      throw new Error('CfnVPCEndpointService not found under VpcEndpointService');
    }
    cfnVpcEndpointService.addPropertyOverride('Tags', [{ Key: 'Name', Value: 'BesuPrivateChain' }]);
    this.validatorVPCEService = vpcEndpointService;

    // TODO : Integrate configurable DNS.
    /*
    const vpcEndpointServicePrivateDNS = new VpcEndpointServiceDomainName(this, 'EndpointDomain', {
      endpointService: this.vpcEndpointService,
      domainName: this.serviceDomainName,
      // TODO : Make Hosted Zone configurable.
      publicHostedZone: <TBD>,
    });
    */
  }

  private createASGInstanceLaunchHook(serviceAccount: string) {
    // Configure instance launch hook
    const instanceLaunchHook = new InstanceLaunchHook(this, `ValidatorInstanceLaunchHook`, {
      resourcePrefix: 'Validator',
      region: this.region,
      serviceAccount: serviceAccount,
      tableName: this.validatorKeyTable.tableName,
      shardId: this.shardId,
      autoScalingGroupName: getAutoscalingGroupName(this.shardId),
      hostedZone: this.validatorHostedZone,
      s3BucketName: this.configBucket.bucketName,
      genesisFileName: getGenesisFileName(this.ValidatorECCKeySet.keys().map(String)),
      bootnodesFileName: getBootnodesFileName(this.ValidatorECCKeySet.keys().map(String)),
      ebsEncryptionKeyArn: this.ebsVolumeEncryptionKey.keyArn,
    });

    this.launchHookEventRule = new Rule(this, 'LaunchEventRule', {
      ruleName: 'ValidatorLaunchEventRule' + this.shardId,
      eventPattern: {
        source: ['aws.autoscaling'],
        detail: {
          LifecycleTransition: ['autoscaling:EC2_INSTANCE_LAUNCHING'],
          AutoScalingGroupName: [getAutoscalingGroupName(this.shardId)],
        },
      },
    });

    this.launchHookEventRule.addTarget(new LambdaFunction(instanceLaunchHook.lambda));
    instanceLaunchHook.lambda.grantInvoke(new ServicePrincipal('events.amazonaws.com'));
  }

  private createASGInstanceTerminationHook(serviceAccount: string) {
    // Configure instance termination hook
    const instanceTerminationHook = new InstanceTerminationHook(this, `ValidatorInstanceTerminationHook`, {
      resourcePrefix: 'Validator',
      region: this.region,
      serviceAccount: serviceAccount,
      tableName: this.validatorKeyTable.tableName,
      shardId: this.shardId,
      autoScalingGroupName: getAutoscalingGroupName(this.shardId),
      // Longer than the 30 s NLB deregistration delay (default mode), so the task stops cleanly.
      drainTimeoutSeconds: 45,
    });

    this.terminationHookEventRule = new Rule(this, 'TerminationEventRule', {
      ruleName: 'ValidatorTerminationEventRule' + this.shardId,
      eventPattern: {
        source: ['aws.autoscaling'],
        detail: {
          LifecycleTransition: ['autoscaling:EC2_INSTANCE_TERMINATING'],
          AutoScalingGroupName: [getAutoscalingGroupName(this.shardId)],
        },
      },
    });

    this.terminationHookEventRule.addTarget(new LambdaFunction(instanceTerminationHook.lambda));
    instanceTerminationHook.lambda.grantInvoke(new ServicePrincipal('events.amazonaws.com'));
  }

  private createSnapshotManagement() {
    // CDK tags instances with Name = <launch template construct path> (BlockchainNodeASG
    // .instanceNameTag). The ASGs are created later, so derive the same paths here; a test checks
    // they match. (The original value pointed at a name no instance carried, so no snapshots ran.)
    const instanceNameTag = (tier: string) => `${this.node.path}/${tier}/${tier}-launch-template`;
    const targetTag = { key: ResourceName.ASG.NameTagKey, value: instanceNameTag(ResourceName.ASG.Validators) };
    const targetTags = [targetTag];
    if (this.rpcEnabled) {
      targetTags.push({ key: ResourceName.ASG.NameTagKey, value: instanceNameTag(ResourceName.ASG.Rpc) });
    }

    // Policy that takes snapshots every so often.
    this.dlmPolicy = new DLMPolicy(this, 'validatorDLMPolicyAndRoles', {
      targetTags: targetTags,
      stage: this.stage,
      region: this.region as string,
      shardId: this.shardId,
    });

    const targetTagSearch = `${targetTag.key}=${targetTag.value}`;
    const physicalResourceId = 'dlmPolicyIdFetcher';

    this.dlmPolicyResource = new AwsCustomResource(this, 'policyIdFetch', {
      policy: AwsCustomResourcePolicy.fromStatements([
        new PolicyStatement({
          actions: ['dlm:GetLifecyclePolicies'],
          effect: Effect.ALLOW,
          resources: ['*'],
        }),
      ]),
      onCreate: {
        service: 'DLM',
        action: 'getLifecyclePolicies',
        parameters: {
          TargetTags: [targetTagSearch],
        },
        physicalResourceId: PhysicalResourceId.of(physicalResourceId),
      },
      onUpdate: {
        service: 'DLM',
        action: 'getLifecyclePolicies',
        parameters: {
          TargetTags: [targetTagSearch],
        },
        physicalResourceId: PhysicalResourceId.of(physicalResourceId),
      },
    });

    this.dlmPolicyResource.node.addDependency(this.dlmPolicy);
  }

  /**
   * Return the policyId from the response within the dlmPolicyResource custom resource
   */
  public getDlmPolicyId(): string {
    return this.dlmPolicyResource.getResponseField('Policies.0.PolicyId');
  }

  /**
   * Use the region's real availability zones (from CDK's AZ context provider),
   * capped to the desired count for the stage. Deriving AZs from the region
   * instead of fabricating `region + letter` keeps this portable across regions
   * whose AZ letters aren't a/b/c (e.g. us-west-1 only exposes a and c).
   */
  public get availabilityZones(): string[] {
    return super.availabilityZones.slice(0, getASGAvailabilityZonesCount(this.stage));
  }

  public getServiceName(): string {
    return this.validatorVPCEService.vpcEndpointServiceName;
  }

  public getServiceEndpoint(): string {
    return `https://${this.validatorServiceDomainName}`;
  }

  public getServicePort(): number {
    return NETWORK_CONFIG.TLS_PORT;
  }

  /** The ECS service behind the endpoint service (validators, or the RPC tier). */
  public getEcsService(): Ec2Service {
    return (this.rpcEnabled ? this.rpcService : this.ecsService!.service)!;
  }

  public isRpcTierEnabled(): boolean {
    return this.rpcEnabled;
  }
}
