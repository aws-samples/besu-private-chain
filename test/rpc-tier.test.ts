// Dedicated RPC tier (NUM_RPC_NODES). Default mode (0) is covered for "nothing new appears";
// mode 2 for the tier itself and the in-place migration invariants.
import { Match, Template } from 'aws-cdk-lib/assertions';
import { synthValidatorTemplate, synthTemplates, validatorLaunchTemplateUserData, PINNED_LOGICAL_IDS } from './synth-helper';
import { rpcMinHealthyPercent } from '../lib/constants/rpc';

const CLEAN_ENV = {
  NUM_RPC_NODES: undefined,
  TARGET_GAS_LIMIT: undefined,
  TX_POOL_MAX_PRIORITIZED: undefined,
  BONSAI_PARALLEL_TX: undefined,
  ALLOWED_RPC_APIS: undefined,
  VALIDATOR_RPC_APIS: undefined,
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
const containerByName = (r: Resources, prefix: string) =>
  ofType(r, 'AWS::ECS::TaskDefinition')
    .flatMap(([, td]) => td.Properties.ContainerDefinitions)
    .find((c: any) => c.Name.startsWith(prefix));
const envOf = (c: any) => Object.fromEntries(c.Environment.map((e: any) => [e.Name, e.Value]));

function expectSharedNlbFixes(r: Resources, targetGroupId: string) {
  const tg = r[targetGroupId].Properties;
  expect(tg.TargetGroupAttributes).toEqual(
    expect.arrayContaining([
      { Key: 'deregistration_delay.timeout_seconds', Value: '30' },
      { Key: 'deregistration_delay.connection_termination.enabled', Value: 'true' },
    ]),
  );
}

function expectDlmTargetsLaunchTemplates(r: Resources, launchTemplateIdPrefixes: string[]) {
  const dlm = ofType(r, 'AWS::DLM::LifecyclePolicy')[0][1];
  const targetValues = dlm.Properties.PolicyDetails.TargetTags.map((t: any) => t.Value);
  for (const prefix of launchTemplateIdPrefixes) {
    const lt = ofType(r, 'AWS::EC2::LaunchTemplate').find(([id]) => id.startsWith(prefix));
    expect(lt).toBeDefined();
    const instanceSpec = lt![1].Properties.LaunchTemplateData.TagSpecifications.find(
      (s: any) => s.ResourceType === 'instance',
    );
    const nameTag = instanceSpec.Tags.find((t: any) => t.Key === 'Name').Value;
    expect(targetValues).toContain(nameTag);
  }
}

describe('default mode (NUM_RPC_NODES unset)', () => {
  const r = resourcesOf(synthValidatorTemplate(CLEAN_ENV));
  const nlbId = ofType(r, 'AWS::ElasticLoadBalancingV2::LoadBalancer')[0][0];

  test('creates no RPC tier resources', () => {
    expect(ofType(r, 'AWS::ECS::Cluster')).toHaveLength(1);
    expect(ofType(r, 'AWS::ECS::Service')).toHaveLength(1);
    expect(ofType(r, 'AWS::AutoScaling::AutoScalingGroup')).toHaveLength(1);
    expect(ofType(r, 'AWS::DynamoDB::Table')).toHaveLength(1);
    expect(Object.keys(r).some((id) => /rpc/i.test(id))).toBe(false);
  });

  test('validators sit behind the endpoint NLB and listen on all interfaces', () => {
    const svc = r.blockchainserviceService21153F1F.Properties;
    expect(svc.LoadBalancers).toHaveLength(1);
    expect(envOf(containerByName(r, 'blockchain-service'))['BESU_RPC_HTTP_HOST']).toBe('0.0.0.0');
    const eps = r.VPCEndpointService89BDE6D3.Properties;
    expect(nlbId.startsWith('blockchainserviceLB')).toBe(true);
    expect(eps.NetworkLoadBalancerArns).toEqual([{ Ref: nlbId }]);
  });
});

describe('RPC tier mode (NUM_RPC_NODES=2)', () => {
  const t = synthValidatorTemplate({ ...CLEAN_ENV, NUM_RPC_NODES: '2' });
  const r = resourcesOf(t);
  const defaultMode = synthValidatorTemplate(CLEAN_ENV);
  const rpcContainer = containerByName(r, 'rpc-service');
  const validatorContainer = containerByName(r, 'blockchain-service');
  const rpcServiceEntry = ofType(r, 'AWS::ECS::Service').find(([id]) => id.startsWith('rpcservice'))!;
  const rpcNlbId = ofType(r, 'AWS::ElasticLoadBalancingV2::LoadBalancer')[0][0];
  const rpcTgId = ofType(r, 'AWS::ElasticLoadBalancingV2::TargetGroup')[0][0];

  test('keeps every pinned logical ID (updates in place, no replacement)', () => {
    for (const id of PINNED_LOGICAL_IDS) expect(r[id]).toBeDefined();
    expect(r.ecstaskBE6BF445).toBeDefined();
  });

  test('validator user data is identical to default mode (validators do not roll)', () => {
    expect(validatorLaunchTemplateUserData(t)).toEqual(validatorLaunchTemplateUserData(defaultMode));
  });

  test('two clusters, two DAEMON services', () => {
    expect(ofType(r, 'AWS::ECS::Cluster')).toHaveLength(2);
    t.hasResourceProperties('AWS::ECS::Cluster', { ClusterName: 'Shard1-RpcCluster' });
    const services = ofType(r, 'AWS::ECS::Service');
    expect(services).toHaveLength(2);
    for (const [, s] of services) expect(s.Properties.SchedulingStrategy).toBe('DAEMON');
  });

  test('validator service drops its NLB but keeps name, cluster and IBFT-safe rollout', () => {
    const svc = r.blockchainserviceService21153F1F;
    const before = resourcesOf(defaultMode).blockchainserviceService21153F1F.Properties;
    expect(svc.Properties.LoadBalancers).toEqual([]);
    expect(svc.Properties.HealthCheckGracePeriodSeconds).toBeUndefined();
    for (const k of ['ServiceName', 'Cluster', 'LaunchType', 'PlacementConstraints', 'DeploymentController', 'SchedulingStrategy']) {
      expect(svc.Properties[k]).toEqual(before[k]);
    }
    expect(svc.Properties.DeploymentConfiguration.MinimumHealthyPercent).toBe(75);
    expect(svc.Properties.DeploymentConfiguration.DeploymentCircuitBreaker).toEqual(
      before.DeploymentConfiguration.DeploymentCircuitBreaker,
    );
  });

  test('validators listen on localhost only, with a readiness health check', () => {
    expect(envOf(validatorContainer)['BESU_RPC_HTTP_HOST']).toBe('127.0.0.1');
    expect(validatorContainer.HealthCheck.Command.slice(0, 3)).toEqual(['CMD', 'bash', '-c']);
    expect(validatorContainer.HealthCheck.Command[3]).toContain('/readiness');
    const apis = validatorContainer.Command.find((c: string) => c.startsWith('--rpc-http-api='));
    expect(apis).toBe('--rpc-http-api=ETH,NET,TXPOOL,IBFT,ADMIN');
  });

  test('endpoint service and its NLB are unchanged; the client listener switches to the RPC nodes', () => {
    // An endpoint service can't drop an NLB that has endpoint connections, so the NLB stays.
    const before = resourcesOf(defaultMode);
    expect(rpcNlbId).toBe('blockchainserviceLBF6D2066C');
    expect(r[rpcNlbId].Properties).toEqual(before[rpcNlbId].Properties);
    expect(r.VPCEndpointService89BDE6D3.Properties).toEqual(before.VPCEndpointService89BDE6D3.Properties);
    expect(ofType(r, 'AWS::ElasticLoadBalancingV2::LoadBalancer')).toHaveLength(1);

    const listenerId = 'blockchainserviceLBPublicListener9ABD1934';
    const listener = r[listenerId];
    expect(listener.Properties).toMatchObject({ Port: 80, Protocol: 'TCP' });
    expect(listener.Properties.DefaultActions).toEqual([{ Type: 'forward', TargetGroupArn: { Ref: rpcTgId } }]);
    // Switch only once RPC nodes are synced (ASG signals) and registered (service).
    expect(listener.DependsOn).toEqual(expect.arrayContaining([rpcServiceEntry[0], 'rpcasg123']));
    // The RPC service must wait for neither: the ASG's signals need Besu running (deadlock).
    const rpcDeps = transitiveDeps(r, rpcServiceEntry[0]);
    expect(rpcDeps.has('rpcasg123')).toBe(false);
    expect(rpcDeps.has(listenerId)).toBe(false);
    // ECS needs the target group attached to the NLB before registering: the port-8545 listener.
    const portListener = ofType(r, 'AWS::ElasticLoadBalancingV2::Listener').find(([id]) => id !== listenerId)!;
    expect(portListener[1].Properties).toMatchObject({ Port: 8545, DefaultActions: [{ Type: 'forward', TargetGroupArn: { Ref: rpcTgId } }] });
    expect(rpcDeps.has(portListener[0])).toBe(true);
    expect(rpcServiceEntry[1].Properties.LoadBalancers).toEqual([
      expect.objectContaining({ ContainerPort: 8545, TargetGroupArn: { Ref: rpcTgId } }),
    ]);
    // Validators only drop the old target group once the listener has moved.
    expect(r.blockchainserviceService21153F1F.DependsOn).toEqual(expect.arrayContaining([listenerId]));
  });

  test('RPC NLB: readiness health check, 30 s deregistration, cross-zone on', () => {
    expectSharedNlbFixes(r, rpcTgId);
    expect(r[rpcTgId].Properties.HealthCheckPath).toBe('/readiness');
    expect(r[rpcNlbId].Properties.LoadBalancerAttributes).toEqual(
      expect.arrayContaining([{ Key: 'load_balancing.cross_zone.enabled', Value: 'true' }]),
    );
    expect(rpcServiceEntry[1].Properties.DeploymentConfiguration.MinimumHealthyPercent).toBe(rpcMinHealthyPercent(2));
    expect(rpcMinHealthyPercent(2)).toBe(50);
    expect(rpcMinHealthyPercent(3)).toBe(66);
  });

  test('RPC ASG: c7g.2xlarge, 2 nodes, one-at-a-time rolling update', () => {
    const asg = r.rpcasg123;
    expect(asg.Properties).toMatchObject({ MinSize: '2', MaxSize: '2', DesiredCapacity: '2' });
    expect(asg.UpdatePolicy.AutoScalingRollingUpdate).toMatchObject({ MaxBatchSize: 1, MinInstancesInService: 1 });
    t.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: Match.objectLike({ InstanceType: 'c7g.2xlarge' }),
    });
  });

  test('RPC Besu command: no validator key, client APIs only, full sync, high connection cap', () => {
    const cmd: string[] = rpcContainer.Command;
    expect(cmd.some((c) => c.startsWith('--node-private-key-file'))).toBe(false);
    expect(cmd).toContain('--rpc-http-api=ETH,NET,TXPOOL');
    expect(cmd).toContain('--sync-mode=FULL');
    expect(cmd).toContain('--tx-pool-min-gas-price=0');
    expect(cmd).toContain('--rpc-http-max-active-connections=4000');
    expect(envOf(rpcContainer)['BESU_RPC_HTTP_HOST']).toBe('0.0.0.0');
    expect(rpcContainer.Ulimits).toEqual([{ Name: 'nofile', SoftLimit: 65536, HardLimit: 65536 }]);
    expect(validatorContainer.Command).toContain('--tx-pool-min-gas-price=0');
  });

  test('optional tuning flags are env-gated', () => {
    const tuned = resourcesOf(
      synthValidatorTemplate({ ...CLEAN_ENV, NUM_RPC_NODES: '2', TX_POOL_MAX_PRIORITIZED: '20000', BONSAI_PARALLEL_TX: 'true', TARGET_GAS_LIMIT: '400000000' }),
    );
    const v: string[] = containerByName(tuned, 'blockchain-service').Command;
    const rp: string[] = containerByName(tuned, 'rpc-service').Command;
    for (const c of [v, rp]) {
      expect(c).toContain('--tx-pool-max-prioritized=20000');
      expect(c).toContain('--bonsai-parallel-tx-processing-enabled=true');
    }
    expect(v).toContain('--target-gas-limit=400000000');
    expect(rp.some((c) => c.startsWith('--target-gas-limit'))).toBe(false);
    expect(rpcContainer.Command.some((c: string) => c.startsWith('--tx-pool-max-prioritized'))).toBe(false);
  });

  test('RPC instance role and hooks get no secrets, PassRole or DNS access', () => {
    const rpcPolicies = ofType(r, 'AWS::IAM::Policy').filter(([id]) => /^(rpc|RpcInstance)/i.test(id));
    expect(rpcPolicies.length).toBeGreaterThan(0);
    const actions = JSON.stringify(rpcPolicies.map(([, p]) => p.Properties.PolicyDocument));
    expect(actions).not.toMatch(/secretsmanager:/);
    expect(actions).not.toMatch(/iam:PassRole/);
    expect(actions).not.toMatch(/route53:/);
    expect(actions).not.toMatch(/AssociateIamInstanceProfile/);
    const launchFn = Object.values(r).find((v: any) => v.Type === 'AWS::Lambda::Function' && v.Properties.FunctionName === 'Shard1-Rpc-LifecycleHook-Launch') as any;
    expect(launchFn.Properties.Environment.Variables.NODE_ROLE).toBe('RPC');
    expect(launchFn.Properties.Environment.Variables.HOSTED_ZONE_ID).toBeUndefined();
    // The hook reads genesis/static-nodes from the KMS-encrypted config bucket.
    const hookPolicy = ofType(r, 'AWS::IAM::Policy').find(([id]) => id.startsWith('RpcInstanceLaunchHook'))![1];
    expect(JSON.stringify(hookPolicy.Properties.PolicyDocument)).toContain('S3BucketKeyArn');
  });

  test('slot table with one row per RPC node', () => {
    t.hasResourceProperties('AWS::DynamoDB::Table', { TableName: 'BesuRpcNodes1' });
    const rows = ofType(r, 'Custom::AWS').filter(([id]) => id.startsWith('rpcslotrows'));
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows[0][1].Properties.Create)).toContain('attribute_not_exists(KeyArn)');
  });

  test('RPC security group: JSON-RPC from the VPC only, no open egress', () => {
    const sg = ofType(r, 'AWS::EC2::SecurityGroup').find(([id]) => id.startsWith('rpcsg'))![1];
    expect(sg.Properties.SecurityGroupIngress).toHaveLength(1);
    expect(sg.Properties.SecurityGroupIngress[0]).toMatchObject({ FromPort: 8545, ToPort: 8545, IpProtocol: 'tcp' });
    expect(JSON.stringify(sg.Properties.SecurityGroupIngress)).not.toContain('0.0.0.0/0');
    expect(JSON.stringify(sg.Properties.SecurityGroupEgress ?? [])).not.toContain('"0.0.0.0/0","IpProtocol":"-1"');
  });

  test('RPC alarms: lag behind validators, healthy hosts, data disk', () => {
    const names = ofType(r, 'AWS::CloudWatch::Alarm').map(([, a]) => JSON.stringify(a.Properties.AlarmName));
    expect(names.some((n) => n.includes('besu-rpc') && n.includes('behindValidatorsAlarm'))).toBe(true);
    expect(names.some((n) => n.includes('healthyHostsLow'))).toBe(true);
    expect(names.some((n) => n.includes('rpc-disk') && n.includes('DiskUsageAlarm-data'))).toBe(true);
  });

  test('DLM snapshots validators and RPC nodes', () => {
    expectDlmTargetsLaunchTemplates(r, ['validatorfleetasg', 'rpcfleetasg']);
  });

  test('both ASGs wait for genesis and static-nodes before launching nodes', () => {
    const generators = ofType(r, 'Custom::AWS').map(([id]) => id).filter((id) => /^(GenesisGenerator|BootNodeArtifactGenerator)/.test(id));
    expect(generators).toHaveLength(2);
    for (const asg of ['validatorasg123', 'rpcasg123']) {
      const deps = transitiveDeps(r, asg);
      for (const g of generators) expect(deps.has(g)).toBe(true);
    }
  });

  test('FIRST_DEPLOY keeps the RPC ASG at 0 like validators', () => {
    const first = resourcesOf(synthValidatorTemplate({ ...CLEAN_ENV, NUM_RPC_NODES: '2', FIRST_DEPLOY: 'true' }));
    expect(first.rpcasg123.Properties).toMatchObject({ MinSize: '0', MaxSize: '0' });
  });
});

describe('switching NUM_RPC_NODES between deploys', () => {
  test('the common stack exports the same values in both modes', () => {
    // CloudFormation refuses to delete an export that a deployed stack still imports, so an export
    // that exists only in one mode would make switching back fail before anything changes.
    const exportsOf = (t: ReturnType<typeof synthTemplates>['common']) =>
      Object.values<any>(t.toJSON().Outputs ?? {}).map((o) => JSON.stringify(o.Export?.Name)).filter((n) => n !== undefined).sort();
    const off = exportsOf(synthTemplates({ ...CLEAN_ENV }).common);
    const on = exportsOf(synthTemplates({ ...CLEAN_ENV, NUM_RPC_NODES: '2' }).common);
    expect(on).toEqual(off);
  });
});
