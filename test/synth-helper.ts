// Shared synth helpers for template tests. Not a test file (no .test suffix).
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ValidatorFleetInfrastructure } from '../lib/validator-fleet-stack';
import { CommonInfrastructure } from '../lib/common-infrastructure-stack';

export const TEST_ENV = { account: '123456789012', region: 'us-east-1' };
export const SHARD_ID = '1';

export const PINNED_LOGICAL_IDS = [
  'validatorasg123',
  'blockchainserviceService21153F1F',
  'VPCEndpointService89BDE6D3',
  'blockchainserviceLBF6D2066C',
  'blockchainserviceLBPublicListener9ABD1934',
];

export function synthValidatorTemplate(env: Record<string, string | undefined> = {}): Template {
  return synthTemplates(env).validator;
}

// Both stacks from one app, so cross-stack exports/imports reflect the given mode.
export function synthTemplates(env: Record<string, string | undefined> = {}): { validator: Template; common: Template } {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    const app = new App();
    const common = new CommonInfrastructure(app, 'Common', { shardId: SHARD_ID, stage: 'dev', env: TEST_ENV });
    const stack = new ValidatorFleetInfrastructure(app, 'Validators', {
      stage: 'dev',
      shardId: SHARD_ID,
      allowedPrincipals: [],
      imageProviderAccount: TEST_ENV.account,
      fleetVpc: common.getFleetVpc(),
      fleetSecurityGroup: common.getFleetSecurityGroup(),
      fleetConfigBucket: common.getFleetConfigBucket(),
      env: TEST_ENV,
    });
    const validator = Template.fromStack(stack);
    return { validator, common: Template.fromStack(common) };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Strip asset hashes / stack-name noise that change without a behavioral change.
export function validatorLaunchTemplateUserData(t: Template): unknown {
  const lts = t.findResources('AWS::EC2::LaunchTemplate');
  const entry = Object.entries(lts).find(([id]) => id.startsWith('validatorfleetasg'));
  expect(entry).toBeDefined();
  return (entry![1] as any).Properties.LaunchTemplateData.UserData;
}

