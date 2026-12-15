// Safety net: pieces of the validator template that must not change by accident.
// - Validator user data: any change rolls every validator instance.
// - Validator task definition and service: a change triggers an ECS rolling deploy.
// - Pinned logical IDs: a change replaces the resource (new ASG, recreated service = chain halt,
//   new endpoint service name = every consumer's interface endpoint breaks).
// If a snapshot diff here is intentional, update with `npx jest -u` and say why in the change.
import { synthValidatorTemplate, validatorLaunchTemplateUserData, PINNED_LOGICAL_IDS } from './synth-helper';

describe('validator template safety net (NUM_RPC_NODES unset = default mode)', () => {
  const t = synthValidatorTemplate({
    NUM_RPC_NODES: undefined,
    TARGET_GAS_LIMIT: undefined,
    TX_POOL_MAX_PRIORITIZED: undefined,
    BONSAI_PARALLEL_TX: undefined,
    ALLOWED_RPC_APIS: undefined,
  });
  const resources = t.toJSON().Resources as Record<string, any>;

  test('pinned logical IDs exist', () => {
    for (const id of PINNED_LOGICAL_IDS) expect(resources[id]).toBeDefined();
  });

  test('validator user data is unchanged', () => {
    expect(validatorLaunchTemplateUserData(t)).toMatchSnapshot();
  });

  test('validator container definition is unchanged', () => {
    const tds = Object.entries(resources).filter(([, r]) => r.Type === 'AWS::ECS::TaskDefinition');
    expect(tds).toHaveLength(1);
    expect(tds[0][0]).toBe('ecstaskBE6BF445');
    expect(tds[0][1].Properties.ContainerDefinitions).toMatchSnapshot();
  });

  test('validator ECS service is unchanged', () => {
    expect(resources.blockchainserviceService21153F1F.Properties).toMatchSnapshot();
  });
});
