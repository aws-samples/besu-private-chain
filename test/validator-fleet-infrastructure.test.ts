// test/validator-fleet-stack.test.ts
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ValidatorFleetInfrastructure, ValidatorFleetInfrastructureProps, ibftSafeMinHealthyPercent } from '../lib/validator-fleet-stack';
import { CommonInfrastructure, CommonInfrastructureProps } from '../lib/common-infrastructure-stack';
import { BESU_IMAGE_TAG } from '../lib/constants/besu';

// Fixed, fake environment so results don't depend on the caller's shell or .env.
const TEST_ENV = { account: '123456789012', region: 'us-east-1' };
const SHARD_ID = '1';

describe('Validator Fleet Infrastructure Stack', () => {
    const app = new App();

    // Create CommonInfrastructure to provide dependencies for ValidatorFleetInfrastructure
    const commonProps: CommonInfrastructureProps = {
        shardId: SHARD_ID,
        stage: 'dev',
        env: TEST_ENV,
    };
    const commonStack = new CommonInfrastructure(app, 'CommonInfrastructureStack', commonProps);

    // Let synthesis errors fail the suite instead of silently skipping every test.
    const validatorProps: ValidatorFleetInfrastructureProps = {
        stage: 'dev',
        shardId: SHARD_ID,
        allowedPrincipals: [],
        imageProviderAccount: TEST_ENV.account,
        fleetVpc: commonStack.getFleetVpc(),
        fleetSecurityGroup: commonStack.getFleetSecurityGroup(),
        fleetConfigBucket: commonStack.getFleetConfigBucket(),
        env: TEST_ENV,
    };
    const validatorStack = new ValidatorFleetInfrastructure(app, 'ValidatorFleetInfrastructureStack', validatorProps);
    const validatorTemplate = Template.fromStack(validatorStack);

    {
        test('creates ECS Cluster with daemon scheduling strategy', () => {
            validatorTemplate.hasResourceProperties('AWS::ECS::Cluster', {
                ClusterName: `Shard${SHARD_ID}-ValidatorCluster`,
            });

            validatorTemplate.hasResourceProperties('AWS::ECS::Service', {
                LaunchType: 'EC2',
                SchedulingStrategy: 'DAEMON',
            });
        });

        test('creates Auto Scaling Group for validator instances', () => {
            // Determine expected values based on FIRST_DEPLOY
            const expectedSize = process.env.FIRST_DEPLOY ? '0' : '4';

            // Validate the Auto Scaling Group properties based on FIRST_DEPLOY
            validatorTemplate.hasResourceProperties('AWS::AutoScaling::AutoScalingGroup', {
                MinSize: expectedSize,
                MaxSize: expectedSize,
                DesiredCapacity: expectedSize,
            });

            // Validate the instance type through the Launch Template or Launch Configuration
            validatorTemplate.hasResourceProperties('AWS::EC2::LaunchTemplate', {
                LaunchTemplateData: {
                    InstanceType: process.env.VALIDATOR_INSTANCE_TYPE || 'c7g.2xlarge',
                },
            });
        });


        test('creates Network Load Balancer with listener on HTTP port', () => {
            validatorTemplate.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
                Port: 80,
                Protocol: 'TCP',
            });
        });

        test('creates KMS keys for DynamoDB and EBS volume encryption', () => {
            validatorTemplate.hasResourceProperties('AWS::KMS::Key', {
                Description: 'KMS Key for Private Chain validator key DynamoDB table.',
                EnableKeyRotation: true,
            });

            validatorTemplate.hasResourceProperties('AWS::KMS::Key', {
                Description: 'KMS Key for Private Chain EBS volume encryption.',
                EnableKeyRotation: true,
            });
        });

        test('pins the Besu image to a specific version', () => {
            expect(BESU_IMAGE_TAG).not.toEqual('latest');
            validatorTemplate.hasResourceProperties('AWS::ECS::TaskDefinition', {
                ContainerDefinitions: Match.arrayWith([
                    Match.objectLike({
                        Image: `${TEST_ENV.account}.dkr.ecr.${TEST_ENV.region}.amazonaws.com/besu:${BESU_IMAGE_TAG}`,
                    }),
                ]),
            });
        });

        test('does not enable the ADMIN or IBFT RPC APIs by default', () => {
            const taskDefs = validatorTemplate.findResources('AWS::ECS::TaskDefinition');
            const commands: string[] = Object.values(taskDefs)
                .flatMap((td: any) => td.Properties.ContainerDefinitions)
                .flatMap((cd: any) => cd.Command ?? []);
            const rpcApis = commands.find((c) => c.startsWith('--rpc-http-api='));
            expect(rpcApis).toBeDefined();
            if (!process.env.ALLOWED_RPC_APIS) {
                const apis = rpcApis!.split('=')[1].split(',');
                expect(apis).not.toContain('ADMIN');
                expect(apis).not.toContain('IBFT');
            }
        });

        test('rolling deploys never stop more validators than IBFT tolerates', () => {
            // n=4 tolerates 1 offline -> keep 3 (75%); n=7 tolerates 2 -> keep 5.
            expect(ibftSafeMinHealthyPercent(4)).toBe(75);
            expect(Math.ceil((ibftSafeMinHealthyPercent(7) / 100) * 7)).toBeGreaterThanOrEqual(5);
            expect(ibftSafeMinHealthyPercent(0)).toBe(0);
            const expected = ibftSafeMinHealthyPercent(Number(process.env.NUM_VALIDATORS ?? 4));
            validatorTemplate.hasResourceProperties('AWS::ECS::Service', {
                DeploymentConfiguration: Match.objectLike({ MinimumHealthyPercent: expected }),
            });
        });

        test('alarms on the chain data volume, not just the root volume', () => {
            const alarms = validatorTemplate.findResources('AWS::CloudWatch::Alarm');
            const names = Object.values(alarms).map((a: any) => JSON.stringify(a.Properties.AlarmName));
            expect(names.some((n) => n.includes('DiskUsageAlarm-data'))).toBe(true);
            expect(names.some((n) => n.includes('DiskInodeUsageAlarm-data'))).toBe(true);
        });
    }
});
