import { App, aws_ec2, Duration, RemovalPolicy, Stack, StackProps, Environment, CfnOutput } from 'aws-cdk-lib';
import {
  FlowLog,
  FlowLogDestination,
  FlowLogResourceType,
  InterfaceVpcEndpointAwsService,
  ISecurityGroup,
  IVpc,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import { Key } from 'aws-cdk-lib/aws-kms';

import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { getASGAvailabilityZonesCount } from './constants/availability-zones';
import { NETWORK_CONFIG } from './constants/network';
import { CLIENT_CONFIG } from './constants/besu';
import { NagSuppressions } from 'cdk-nag';

export interface CommonInfrastructureProps extends StackProps {
  readonly shardId: string;
  readonly stage: string;
  readonly env: Environment;
}

export class CommonInfrastructure extends Stack {
  public static readonly STACK_NAME = 'PrivateChainCommonInfra';
  private stage: string;
  public readonly shardId: string;
  private fleetVpc: IVpc;
  private fleetSecurityGroup: SecurityGroup;
  private fleetConfigBucket: Bucket;
  private vpcEndpointSecurityGroup: ISecurityGroup;
  region: string;

  private privateChainCommonInfrastructureS3BucketKey: Key;

  constructor(scope: App, id: string, props: CommonInfrastructureProps) {
    super(scope, id, props);
    this.stage = props.stage;
    this.region = props.env.region ?? 'us-east-1';
    this.shardId = props.shardId;
    this.createVPCAndSG();
    this.createKeys();
    this.createS3Buckets(props.env.account ?? '');
    this.createVPCEndpoints();
    this.exportResources();
    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'CdkNagValidationFailure',
        reason: 'This security group rule is intentionally permissive to allow essential peer-to-peer communication within the validator node fleet. It enables necessary data synchronization, consensus mechanisms, and other critical operations for the blockchain network. The rule is restricted to internal communication between validator nodes and does not expose the system to external threats.',
      }
    ])
  }

  private createKeys() {
    this.privateChainCommonInfrastructureS3BucketKey = new Key(this, 'PrivateChainCommonInfrastructureS3BucketKey', {
      alias: 'PrivateChainCommonInfrastructureS3BucketKey',
      description: 'KMS Key for Private Chain common infrastructure buckets',
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }

  private createVPCAndSG() {
    this.fleetVpc = new Vpc(this, `Shard-${this.shardId}-Vpc`, {
      maxAzs: 99,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'private',
          subnetType: SubnetType.PRIVATE_ISOLATED,
        },
      ],
      gatewayEndpoints: {
        DynamoDB: {
          service: aws_ec2.GatewayVpcEndpointAwsService.DYNAMODB,
          subnets: [{ subnetType: aws_ec2.SubnetType.PRIVATE_ISOLATED }],
        },
        S3: {
          service: aws_ec2.GatewayVpcEndpointAwsService.S3,
          subnets: [{ subnetType: aws_ec2.SubnetType.PRIVATE_ISOLATED }],
        },
      },
    });

    new FlowLog(this, `Shard-${this.shardId}-VPCFlowLogs`, {
      resourceType: FlowLogResourceType.fromVpc(this.fleetVpc),
      destination: FlowLogDestination.toCloudWatchLogs(
        new LogGroup(this, 'LogGroup', {
          retention: RetentionDays.THREE_MONTHS,
        }),
      ),
    });

    // The validator fleet stack only references the VPC CIDR when the RPC tier is enabled. Export it
    // unconditionally so that disabling the tier (NUM_RPC_NODES=0) doesn't make CDK try to delete
    // an export the deployed fleet stack still imports, which CloudFormation rejects.
    this.exportValue(this.fleetVpc.vpcCidrBlock);

    this.fleetSecurityGroup = new SecurityGroup(this, `sg`, {
      vpc: this.fleetVpc,
      allowAllOutbound: false,
    });

    this.fleetSecurityGroup.addIngressRule(
      Peer.ipv4(this.fleetVpc.vpcCidrBlock),
      Port.tcp(CLIENT_CONFIG.HTTP_RPC_PORT),
      'HTTP port for AWS Auth Reverse Proxy',
    );

    this.fleetSecurityGroup.addIngressRule(
      this.fleetSecurityGroup,
      Port.tcp(CLIENT_CONFIG.DISCOVERY_PORT),
      'P2P Port for Besu Nodes',
    );
    this.fleetSecurityGroup.addIngressRule(
      this.fleetSecurityGroup,
      Port.udp(CLIENT_CONFIG.DISCOVERY_PORT),
      'P2P Port for Besu Nodes',
    );

    this.fleetSecurityGroup.addEgressRule(
      this.fleetSecurityGroup,
      Port.tcp(CLIENT_CONFIG.DISCOVERY_PORT),
      'P2P Port for Besu Nodes',
    );
    this.fleetSecurityGroup.addEgressRule(
      this.fleetSecurityGroup,
      Port.udp(CLIENT_CONFIG.DISCOVERY_PORT),
      'P2P Port for Besu Nodes',
    );

    this.fleetSecurityGroup.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(NETWORK_CONFIG.TLS_PORT),
      'HTTPS port will be used to contact ARPS or vpc endpoints',
    );

    this.fleetSecurityGroup.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(NETWORK_CONFIG.HTTP_PORT),
      'HTTP port will be used for patching',
    );
  }

  private createS3Buckets(serviceAccount: string): void {
    const logBucket = new Bucket(this, 'FleetAccessLogS3Bucket', {
      enforceSSL: true,
      encryption: BucketEncryption.S3_MANAGED,
      bucketName: `privatechain-${this.region}-${serviceAccount}-shard-${this.shardId}-access-log-bucket`,
      removalPolicy: this.stage == "dev" ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      autoDeleteObjects: this.stage == "dev",
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.OBJECT_WRITER,
      bucketKeyEnabled: false,
      versioned: true,
    });

    logBucket.addLifecycleRule({
      id: 'Delete old logs',
      enabled: true,
      expiration: Duration.days(3653),
    });

    this.fleetConfigBucket = new Bucket(this, 'FleetConfigS3Bucket', {
      enforceSSL: true,
      encryption: BucketEncryption.KMS,
      bucketName: `privatechain-${this.region}-${serviceAccount}-shard-${this.shardId}-config-bucket`,
      serverAccessLogsBucket: logBucket,
      serverAccessLogsPrefix: `Shard${this.shardId}AccessLogs`,
      removalPolicy: this.stage == "dev" ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      autoDeleteObjects: this.stage == "dev",
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.OBJECT_WRITER,
      bucketKeyEnabled: true,
      encryptionKey: this.privateChainCommonInfrastructureS3BucketKey,
      versioned: true,
    });
  }

  private createVPCEndpoints() {
    this.vpcEndpointSecurityGroup = this.createVPCEndPointSecurityGroup();

    const interfaceVpcEndpointAwsServices = [
      InterfaceVpcEndpointAwsService.CLOUDWATCH_MONITORING,
      InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      InterfaceVpcEndpointAwsService.ECS,
      InterfaceVpcEndpointAwsService.ECS_AGENT,
      InterfaceVpcEndpointAwsService.ECS_TELEMETRY,
      InterfaceVpcEndpointAwsService.ECR_DOCKER,
      InterfaceVpcEndpointAwsService.ECR,
      InterfaceVpcEndpointAwsService.EC2,
      InterfaceVpcEndpointAwsService.EC2_MESSAGES,
      InterfaceVpcEndpointAwsService.KMS,
      InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      InterfaceVpcEndpointAwsService.SSM,
      InterfaceVpcEndpointAwsService.SSM_MESSAGES,
      InterfaceVpcEndpointAwsService.CLOUDFORMATION
    ];

    for (const interfaceVpcEndpointAwsService of interfaceVpcEndpointAwsServices) {
      this.fleetVpc.addInterfaceEndpoint(`${interfaceVpcEndpointAwsService.shortName}`, {
        service: interfaceVpcEndpointAwsService,
        privateDnsEnabled: true,
        lookupSupportedAzs: false,
        securityGroups: [this.vpcEndpointSecurityGroup],
        subnets: {
          subnetType: SubnetType.PRIVATE_ISOLATED,
        },
      });
    }
  }

  private createVPCEndPointSecurityGroup(): ISecurityGroup {
    const vpcEndpointSecurityGroup = new SecurityGroup(this, `endpoint-sg`, {
      vpc: this.fleetVpc,
    });

    vpcEndpointSecurityGroup.addIngressRule(
      this.fleetSecurityGroup,
      Port.tcp(NETWORK_CONFIG.TLS_PORT),
      'All https traffic allowed from vals to vpc endpoints',
    );

    return vpcEndpointSecurityGroup;
  }

  private exportResources() {
    // Export Bucket ARN
    new CfnOutput(this, 'FleetConfigBucketArnOutput', {
      value: this.fleetConfigBucket.bucketArn,
      exportName: `FleetConfigBucketArn`,
      description: 'The ARN of the Fleet Config S3 Bucket',
    });

    // Export KMS Key ARN
    new CfnOutput(this, 'S3BucketKeyArnOutput', {
      value: this.privateChainCommonInfrastructureS3BucketKey.keyArn,
      exportName: `S3BucketKeyArn`,
      description: 'The ARN of the KMS Key for the S3 Bucket',
    });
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

  public getFleetVpc(): IVpc {
    return this.fleetVpc;
  }

  public getFleetSecurityGroup(): SecurityGroup {
    return this.fleetSecurityGroup;
  }

  public getFleetConfigBucket(): Bucket {
    return this.fleetConfigBucket;
  }
}