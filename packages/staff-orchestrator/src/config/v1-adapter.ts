import {
  FactoryConfigSchema,
  STAFF_PIPELINE_ORDER,
  WorkflowDefinitionSchema,
  type AgentManifestInput,
  type FactoryConfig,
  type StaffConfig,
  type StaffRole,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@hro-kit/schemas';

/**
 * Seamlessly maps an existing v1 `.sdlc/staff.config.json` (`StaffConfig`)
 * into a v2 `FactoryConfig` + equivalent `legacy-4-stage` `WorkflowDefinition`,
 * honoring per-role models/timeouts/enabled flags and v1 `governance` booleans.
 */
export function adaptV1StaffConfig(v1: StaffConfig): {
  factoryConfig: FactoryConfig;
  adaptedWorkflow: WorkflowDefinition;
} {
  const agents: Record<string, AgentManifestInput> = {};

  for (const role of STAFF_PIPELINE_ORDER) {
    const roleCfg = v1.roles[role];
    agents[role] = {
      id: role,
      extends: role,
      model: roleCfg.model,
      reasoningEffort: roleCfg.reasoningEffort,
      executionMode: roleCfg.executionMode,
      canMutateWorkspace: roleCfg.canMutateWorkspace,
      maxTurns: roleCfg.maxTurns,
      timeoutSeconds: roleCfg.timeoutSeconds,
    };
  }

  const enabledRoles: StaffRole[] = STAFF_PIPELINE_ORDER.filter(
    (role) => v1.roles[role].enabled
  );

  if (enabledRoles.length === 0) {
    throw new Error('No staff roles are enabled in staff.config.json.');
  }

  const nodes: WorkflowNode[] = [];
  for (let i = 0; i < enabledRoles.length; i++) {
    const role = enabledRoles[i]!;
    const prevRole = i > 0 ? enabledRoles[i - 1] : undefined;
    const upstreamInputs = enabledRoles.slice(0, i);
    const isFinalStage = i === enabledRoles.length - 1;
    const requiresGate = isFinalStage
      ? v1.governance.requireHumanSignoffAfterExecution
      : v1.governance.requireHumanApprovalBeforeEachStage;

    nodes.push({
      id: role,
      kind: 'agent',
      label: role,
      agentId: role,
      dependsOn: prevRole ? [prevRole] : [],
      ...(upstreamInputs.length > 0 ? { inputs: upstreamInputs } : {}),
      gate: { mode: requiresGate ? 'always' : 'never' },
    });
  }

  const allGatesAlways =
    v1.governance.requireHumanApprovalBeforeEachStage &&
    v1.governance.requireHumanSignoffAfterExecution;
  const allGatesNever =
    !v1.governance.requireHumanApprovalBeforeEachStage &&
    !v1.governance.requireHumanSignoffAfterExecution &&
    !v1.governance.requireHumanApprovalBeforeStart;

  const defaultAutonomy = allGatesAlways
    ? 'supervised'
    : allGatesNever
      ? 'autonomous'
      : 'risk-gated';

  const adaptedWorkflow = WorkflowDefinitionSchema.parse({
    version: '2',
    id: 'legacy-4-stage',
    name: 'Adapted v1 Staff Pipeline',
    description: `Auto-adapted from v1 staff.config.json (${enabledRoles.join(' -> ')})`,
    defaultAutonomy,
    defaultGate: {
      mode: v1.governance.requireHumanApprovalBeforeEachStage ? 'always' : 'never',
    },
    requireStartApproval: v1.governance.requireHumanApprovalBeforeStart,
    maxConcurrency: 1,
    nodes,
  });

  const factoryConfig = FactoryConfigSchema.parse({
    version: '2',
    projectName: v1.projectName,
    defaultWorkflow: 'legacy-4-stage',
    defaultAutonomy,
    sandbox: v1.sandbox,
    auth: v1.auth,
    agents,
    workflows: {
      'legacy-4-stage': adaptedWorkflow,
    },
  });

  return { factoryConfig, adaptedWorkflow };
}
