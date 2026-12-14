// Rollout, snapshot and recovery fixes for the default architecture (validators behind the NLB).
import { Template } from 'aws-cdk-lib/assertions';
import { synthValidatorTemplate } from './synth-helper';

const CLEAN_ENV = {
  TARGET_GAS_LIMIT: undefined,
  TX_POOL_MAX_PRIORITIZED: undefined,
  BONSAI_PARALLEL_TX: undefined,
  ALLOWED_RPC_APIS: undefined,
  FIRST_DEPLOY: undefined,
};

type Resources = Record<string, any>;

// All resources `id` waits on in CloudFormation (DependsOn plus Ref/GetAtt), transitively.
function transitiveDeps(r: Resources, id: string): Set<string> {
  const refs = (o: any): string[] => {
    if (Array.isArray(o)) return o.flatMap(refs);
    if (o && typeof o === 'object') {
      return Object.entries(o).flatMap(([k, v]: [string, any]) =>
        k === 'Ref' && typeof v === 'string' ? [v] : k === 'Fn::GetAtt' ? [Array.isArray(v) ? v[0] : String(v).split('.')[0]] : refs(v),
      );
    }
    return [];
  };
  const seen = new Set<string>();
  const todo = [id];
  while (todo.length) {
    const k = todo.pop()!;
    const dependsOn = r[k].DependsOn ? [].concat(r[k].DependsOn) : [];
    for (const d of [...dependsOn, ...refs(r[k].Properties ?? {})]) {
      if (r[d] && !seen.has(d)) { seen.add(d); todo.push(d); }
    }
  }
  return seen;
}
const resourcesOf = (t: Template): Resources => t.toJSON().Resources;
const ofType = (r: Resources, type: string) => Object.entries(r).filter(([, v]) => v.Type === type);

describe('shared fixes (default mode)', () => {
  const r = resourcesOf(synthValidatorTemplate(CLEAN_ENV));
  const nlbId = ofType(r, 'AWS::ElasticLoadBalancingV2::LoadBalancer')[0][0];

  test('NLB: 30 s deregistration delay with connection termination, cross-zone on', () => {
    expect(r.blockchainserviceLBPublicListenerECSGroup828EB9C2.Properties.TargetGroupAttributes).toEqual(
      expect.arrayContaining([
        { Key: 'deregistration_delay.timeout_seconds', Value: '30' },
        { Key: 'deregistration_delay.connection_termination.enabled', Value: 'true' },
      ]),
    );
    expect(r[nlbId].Properties.LoadBalancerAttributes).toEqual(
      expect.arrayContaining([{ Key: 'load_balancing.cross_zone.enabled', Value: 'true' }]),
    );
  });

  test('termination hook waits longer than the deregistration delay', () => {
    const fns = ofType(r, 'AWS::Lambda::Function').filter(([, f]) => f.Properties.Environment?.Variables?.DRAIN_TIMEOUT_SECONDS);
    expect(fns).toHaveLength(1);
    expect(Number(fns[0][1].Properties.Environment.Variables.DRAIN_TIMEOUT_SECONDS)).toBeGreaterThan(30);
  });

  test('DLM snapshots target the Name tag validator instances actually carry', () => {
    const dlm = ofType(r, 'AWS::DLM::LifecyclePolicy')[0][1];
    const targetValues = dlm.Properties.PolicyDetails.TargetTags.map((t: any) => t.Value);
    const lt = ofType(r, 'AWS::EC2::LaunchTemplate').find(([id]) => id.startsWith('validatorfleetasg'));
    expect(lt).toBeDefined();
    const instanceSpec = lt![1].Properties.LaunchTemplateData.TagSpecifications.find(
      (s: any) => s.ResourceType === 'instance',
    );
    expect(targetValues).toContain(instanceSpec.Tags.find((t: any) => t.Key === 'Name').Value);
  });

  test('validator ASG waits for genesis and static-nodes before launching nodes', () => {
    const generators = ofType(r, 'Custom::AWS').map(([id]) => id).filter((id) => /^(GenesisGenerator|BootNodeArtifactGenerator)/.test(id));
    expect(generators).toHaveLength(2);
    const deps = transitiveDeps(r, 'validatorasg123');
    for (const g of generators) expect(deps.has(g)).toBe(true);
  });

  test('launch hook may tag the data volumes it creates', () => {
    const policies = ofType(r, 'AWS::IAM::Policy').filter(([id]) => id.startsWith('ValidatorInstanceLaunchHook'));
    expect(JSON.stringify(policies)).toContain('ec2:CreateTags');
  });
});
