import {
  WorkflowDefinitionSchema,
  type AgentManifest,
  type AgentManifestInput,
  type AgentNodeOverrides,
  type AutonomyMode,
  type CommandWorkflowNode,
  type FanOutSpec,
  type GatePolicy,
  type HumanWorkflowNode,
  type RemediationSpec,
  type VerifyWorkflowNode,
  type WorkflowDefinition,
  type WorkflowGraphIR,
  type WorkflowNode,
} from '@hro-kit/schemas';
import { resolveAgentRegistry } from '../config/factory-config.js';
import {
  compileWorkflowGraph,
  type WorkflowSliceOptions,
} from '../ir/compiler.js';
import { BUILTIN_AGENT_PRESETS } from '../presets/agents.js';

export interface AddAgentNodeOptions {
  agentId: string;
  label?: string;
  dependsOn?: string[];
  inputs?: string[];
  fanOut?: {
    sourceNodeId: string;
    field?: 'workSlices';
    overlapPolicy?: FanOutSpec['overlapPolicy'];
    maxConcurrency?: number;
    isolation?: FanOutSpec['isolation'];
  };
  overrides?: AgentNodeOverrides;
  gate?: GatePolicy;
}

export type AddVerifyNodeOptions = Partial<
  Omit<VerifyWorkflowNode, 'id' | 'kind'>
>;

export type AddCommandNodeOptions = Partial<
  Omit<CommandWorkflowNode, 'id' | 'kind' | 'commands'>
> & {
  commands: string[];
};

export type AddHumanNodeOptions = Partial<
  Omit<HumanWorkflowNode, 'id' | 'kind'>
>;

/**
 * Programmatic TypeScript SDK builder (`StateGraph`-style fluent API) that compiles
 * through the exact same `compileWorkflowGraph` validator into a canonical `WorkflowGraphIR`.
 */
export class WorkflowBuilder {
  private readonly idValue: string;
  private nameValue: string;
  private descriptionValue = '';
  private defaultAutonomyValue: AutonomyMode = 'risk-gated';
  private defaultGateValue: GatePolicy = { mode: 'never' };
  private requireStartApprovalValue = false;
  private maxConcurrencyValue = 4;
  private readonly nodeMap = new Map<string, WorkflowNode>();
  private readonly inlineAgents: Record<string, AgentManifestInput> = {};

  constructor(id: string, name?: string) {
    this.idValue = id;
    this.nameValue = name ?? id;
  }

  static create(id: string, name?: string): WorkflowBuilder {
    return new WorkflowBuilder(id, name);
  }

  name(name: string): this {
    this.nameValue = name;
    return this;
  }

  describe(description: string): this {
    this.descriptionValue = description;
    return this;
  }

  autonomy(mode: AutonomyMode): this {
    this.defaultAutonomyValue = mode;
    return this;
  }

  defaultGate(policy: GatePolicy): this {
    this.defaultGateValue = policy;
    return this;
  }

  requireStartApproval(required = true): this {
    this.requireStartApprovalValue = required;
    return this;
  }

  maxConcurrency(max: number): this {
    this.maxConcurrencyValue = max;
    return this;
  }

  registerAgent(agent: AgentManifestInput | AgentManifest): this {
    this.inlineAgents[agent.id] = agent;
    return this;
  }

  addAgentNode(id: string, options: AddAgentNodeOptions): this {
    const fanOut: FanOutSpec | undefined = options.fanOut
      ? {
          sourceNodeId: options.fanOut.sourceNodeId,
          field: options.fanOut.field ?? 'workSlices',
          overlapPolicy: options.fanOut.overlapPolicy ?? 'serialize',
          ...(options.fanOut.maxConcurrency !== undefined
            ? { maxConcurrency: options.fanOut.maxConcurrency }
            : {}),
          ...(options.fanOut.isolation !== undefined
            ? { isolation: options.fanOut.isolation }
            : {}),
        }
      : undefined;

    this.nodeMap.set(id, {
      id,
      kind: 'agent',
      agentId: options.agentId,
      dependsOn: options.dependsOn ? [...options.dependsOn] : [],
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.inputs !== undefined ? { inputs: [...options.inputs] } : {}),
      ...(fanOut !== undefined ? { fanOut } : {}),
      ...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
      ...(options.gate !== undefined ? { gate: options.gate } : {}),
    });
    return this;
  }

  agent(id: string, options: AddAgentNodeOptions): this {
    return this.addAgentNode(id, options);
  }

  addVerifyNode(id: string, options: AddVerifyNodeOptions = {}): this {
    this.nodeMap.set(id, {
      id,
      kind: 'verify',
      dependsOn: options.dependsOn ? [...options.dependsOn] : [],
      verifier: options.verifier ?? 'verify-cli',
      testCommands: options.testCommands ? [...options.testCommands] : [],
      testTimeoutSeconds: options.testTimeoutSeconds ?? 300,
      requireAllIntentCriteriaMet: options.requireAllIntentCriteriaMet ?? false,
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
      ...(options.failOn !== undefined ? { failOn: options.failOn } : {}),
      ...(options.privacyMode !== undefined
        ? { privacyMode: options.privacyMode }
        : {}),
      ...(options.configPath !== undefined
        ? { configPath: options.configPath }
        : {}),
      ...(options.remediation !== undefined
        ? { remediation: options.remediation }
        : {}),
      ...(options.gate !== undefined ? { gate: options.gate } : {}),
    });
    return this;
  }

  verify(id: string, options: AddVerifyNodeOptions = {}): this {
    return this.addVerifyNode(id, options);
  }

  addCommandNode(id: string, options: AddCommandNodeOptions): this {
    this.nodeMap.set(id, {
      id,
      kind: 'command',
      commands: [...options.commands],
      dependsOn: options.dependsOn ? [...options.dependsOn] : [],
      timeoutSeconds: options.timeoutSeconds ?? 300,
      readOnlyWorkspace: options.readOnlyWorkspace ?? false,
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.remediation !== undefined
        ? { remediation: options.remediation }
        : {}),
      ...(options.gate !== undefined ? { gate: options.gate } : {}),
    });
    return this;
  }

  command(id: string, options: AddCommandNodeOptions): this {
    return this.addCommandNode(id, options);
  }

  addHumanNode(id: string, options: AddHumanNodeOptions = {}): this {
    this.nodeMap.set(id, {
      id,
      kind: 'human',
      dependsOn: options.dependsOn ? [...options.dependsOn] : [],
      prompt:
        options.prompt ??
        'Review upstream outputs and approve continuation.',
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.gate !== undefined ? { gate: options.gate } : {}),
    });
    return this;
  }

  human(id: string, options: AddHumanNodeOptions = {}): this {
    return this.addHumanNode(id, options);
  }

  /**
   * Adds a DAG dependency edge (`from` -> `to`) so `to` executes only after `from` succeeds.
   */
  addEdge(fromNodeId: string, toNodeId: string): this {
    const target = this.nodeMap.get(toNodeId);
    if (!target) {
      throw new Error(
        `Cannot add edge "${fromNodeId}" -> "${toNodeId}": target node "${toNodeId}" has not been added yet.`
      );
    }
    if (!target.dependsOn.includes(fromNodeId)) {
      target.dependsOn = [...target.dependsOn, fromNodeId];
    }
    return this;
  }

  /**
   * Attaches a bounded self-healing remediation loop from a `verify` or `command` node
   * back to an upstream `agent` node.
   */
  addRemediationEdge(
    fromNodeId: string,
    targetAgentNodeId: string,
    options: { maxRetries?: number; onExhausted?: RemediationSpec['onExhausted'] } = {}
  ): this {
    const source = this.nodeMap.get(fromNodeId);
    if (!source) {
      throw new Error(
        `Cannot add remediation edge from "${fromNodeId}": node "${fromNodeId}" does not exist.`
      );
    }
    if (source.kind !== 'verify' && source.kind !== 'command') {
      throw new Error(
        `Remediation edges can only originate from "verify" or "command" nodes (node "${fromNodeId}" has kind="${source.kind}").`
      );
    }
    source.remediation = {
      targetNodeId: targetAgentNodeId,
      maxRetries: options.maxRetries ?? 2,
      onExhausted: options.onExhausted ?? 'interrupt',
    };
    return this;
  }

  toDefinition(): WorkflowDefinition {
    return WorkflowDefinitionSchema.parse({
      version: '2',
      id: this.idValue,
      name: this.nameValue,
      description: this.descriptionValue,
      defaultAutonomy: this.defaultAutonomyValue,
      defaultGate: this.defaultGateValue,
      requireStartApproval: this.requireStartApprovalValue,
      maxConcurrency: this.maxConcurrencyValue,
      nodes: Array.from(this.nodeMap.values()),
    });
  }

  compile(
    options: {
      agents?: Readonly<Record<string, AgentManifest>>;
      workspaceRoot?: string;
      startFrom?: string;
      only?: string;
    } = {}
  ): WorkflowGraphIR {
    const baseAgents: Record<string, AgentManifest> = {
      ...BUILTIN_AGENT_PRESETS,
      ...(options.agents ?? {}),
    };

    let mergedAgents = baseAgents;
    if (Object.keys(this.inlineAgents).length > 0) {
      const resolvedInline = resolveAgentRegistry({
        workspaceRoot: options.workspaceRoot ?? process.cwd(),
        customInputs: this.inlineAgents,
      });
      mergedAgents = {
        ...baseAgents,
        ...resolvedInline,
      };
    }

    const sliceOptions: WorkflowSliceOptions | undefined =
      options.startFrom !== undefined || options.only !== undefined
        ? {
            ...(options.startFrom !== undefined
              ? { startFrom: options.startFrom }
              : {}),
            ...(options.only !== undefined ? { only: options.only } : {}),
          }
        : undefined;

    return compileWorkflowGraph(this.toDefinition(), mergedAgents, sliceOptions);
  }
}

export function createWorkflow(id: string, name?: string): WorkflowBuilder {
  return WorkflowBuilder.create(id, name);
}
