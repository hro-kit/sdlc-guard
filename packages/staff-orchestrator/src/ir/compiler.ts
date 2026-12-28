import { createHash } from 'node:crypto';
import {
  AgentManifestSchema,
  WorkflowDefinitionSchema,
  WorkflowGraphIRSchema,
  type AgentManifest,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowGraphIR,
  type WorkflowNode,
} from '@hro-kit/schemas';
import { validateSafeWriteGlobs } from '../config/factory-config.js';
import { BUILTIN_AGENT_PRESETS } from '../presets/agents.js';

export class WorkflowCompileError extends Error {
  override readonly name = 'WorkflowCompileError';

  constructor(message: string) {
    super(message);
  }
}

export interface WorkflowSliceOptions {
  /**
   * Retain this node and all transitively reachable downstream nodes (via `dependsOn` edges).
   * References (`dependsOn`, `inputs`, `fanOut`, `remediation`) pointing to skipped upstream
   * nodes are pruned cleanly so the sliced sub-DAG compiles and executes standalone.
   * Mutually exclusive with `only`.
   */
  startFrom?: string;
  /**
   * Retain only this single node to run standalone, clearing `dependsOn`, `inputs`,
   * `fanOut`, and `remediation`.
   * Mutually exclusive with `startFrom`.
   */
  only?: string;
}

/**
 * Pure workflow definition slicer supporting `--start-from <nodeId>` and `--only <nodeId>`.
 *
 * Behavior:
 * - Rejects passing both `startFrom` and `only` with a `WorkflowCompileError`.
 * - Rejects empty or unknown node IDs with a `WorkflowCompileError` listing valid node IDs.
 * - For `only`: keeps only the target node and removes `dependsOn`, `inputs`, `fanOut`,
 *   and `remediation` so the node executes cleanly standalone.
 * - For `startFrom`: keeps the target node and every node transitively reachable downstream
 *   along `dependsOn` edges. Any `dependsOn` / `inputs` / `fanOut` / `remediation` references
 *   to skipped upstream nodes are pruned safely (for example, slicing `pm-arch-exec` with
 *   `startFrom: 'executor'` safely prunes `executor.fanOut` because `architect` was skipped,
 *   while preserving `verify -> executor` remediation).
 */
export function sliceWorkflowDefinition(
  rawDefinition: WorkflowDefinition,
  options?: WorkflowSliceOptions
): WorkflowDefinition {
  const definition = WorkflowDefinitionSchema.parse(rawDefinition);

  if (
    !options ||
    (options.startFrom === undefined && options.only === undefined)
  ) {
    return definition;
  }

  if (options.startFrom !== undefined && options.only !== undefined) {
    throw new WorkflowCompileError(
      `Cannot specify both startFrom ("${options.startFrom}") and only ("${options.only}") when slicing workflow "${definition.id}". Choose one.`
    );
  }

  const nodesById = new Map<string, WorkflowNode>();
  for (const node of definition.nodes) {
    if (nodesById.has(node.id)) {
      throw new WorkflowCompileError(
        `Duplicate node ID "${node.id}" in workflow "${definition.id}".`
      );
    }
    nodesById.set(node.id, node);
  }

  const isOnlyMode = options.only !== undefined;
  const targetId = (isOnlyMode ? options.only : options.startFrom)!.trim();
  const validNodeIds = definition.nodes.map((n) => n.id);

  if (targetId.length === 0 || !nodesById.has(targetId)) {
    throw new WorkflowCompileError(
      `Unknown node "${targetId}" in workflow "${definition.id}". Valid node IDs: ${validNodeIds.join(', ')}`
    );
  }

  const retained = new Set<string>([targetId]);
  if (!isOnlyMode) {
    const dependents = new Map<string, string[]>();
    for (const node of definition.nodes) {
      for (const depId of node.dependsOn) {
        const list = dependents.get(depId);
        if (list) {
          list.push(node.id);
        } else {
          dependents.set(depId, [node.id]);
        }
      }
    }

    const queue: string[] = [targetId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const childId of dependents.get(current) ?? []) {
        if (!retained.has(childId)) {
          retained.add(childId);
          queue.push(childId);
        }
      }
    }
  }

  const slicedNodes: WorkflowNode[] = [];
  for (const node of definition.nodes) {
    if (!retained.has(node.id)) continue;

    const filteredDependsOn = isOnlyMode
      ? []
      : node.dependsOn.filter((depId) => retained.has(depId));

    if (node.kind === 'agent') {
      const filteredInputs =
        !isOnlyMode && node.inputs !== undefined
          ? node.inputs.filter((inputId) => retained.has(inputId))
          : undefined;
      const keepFanOut =
        !isOnlyMode &&
        node.fanOut !== undefined &&
        retained.has(node.fanOut.sourceNodeId);

      const { inputs: _droppedInputs, fanOut: _droppedFanOut, ...rest } = node;
      slicedNodes.push({
        ...rest,
        dependsOn: filteredDependsOn,
        ...(filteredInputs !== undefined && filteredInputs.length > 0
          ? { inputs: filteredInputs }
          : {}),
        ...(keepFanOut && node.fanOut !== undefined
          ? { fanOut: { ...node.fanOut } }
          : {}),
      });
    } else if (node.kind === 'verify' || node.kind === 'command') {
      const keepRemediation =
        !isOnlyMode &&
        node.remediation !== undefined &&
        retained.has(node.remediation.targetNodeId);

      const { remediation: _droppedRemediation, ...rest } = node;
      slicedNodes.push({
        ...rest,
        dependsOn: filteredDependsOn,
        ...(keepRemediation && node.remediation !== undefined
          ? { remediation: { ...node.remediation } }
          : {}),
      });
    } else {
      slicedNodes.push({
        ...node,
        dependsOn: filteredDependsOn,
      });
    }
  }

  return WorkflowDefinitionSchema.parse({
    ...definition,
    nodes: slicedNodes,
  });
}

/**
 * Slices an already-compiled `WorkflowGraphIR` using `sliceWorkflowDefinition` and
 * recompiles it against `ir.resolvedAgents` to produce a valid, canonically hashed IR.
 */
export function sliceWorkflowGraphIR(
  ir: WorkflowGraphIR,
  options?: WorkflowSliceOptions
): WorkflowGraphIR {
  if (
    !options ||
    (options.startFrom === undefined && options.only === undefined)
  ) {
    return ir;
  }

  const definition: WorkflowDefinition = {
    version: '2',
    id: ir.id,
    name: ir.name,
    description: ir.description,
    defaultAutonomy: ir.defaultAutonomy,
    defaultGate: ir.defaultGate,
    requireStartApproval: ir.requireStartApproval,
    maxConcurrency: ir.maxConcurrency,
    nodes: ir.nodeOrder.map((id) => ir.nodes[id]!),
  };

  const sliced = sliceWorkflowDefinition(definition, options);
  return compileWorkflowGraph(sliced, ir.resolvedAgents);
}

/**
 * Produces a deterministic canonical JSON string with lexicographically sorted object keys
 * so semantically identical declarative (YAML/JSON) and programmatic (`WorkflowBuilder`)
 * graphs yield the exact same SHA-256 `irHash`.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = sortedKeys.map(
    (k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`
  );
  return `{${entries.join(',')}}`;
}

function normalizeNodeForIR(node: WorkflowNode): WorkflowNode {
  const sortedDeps = Array.from(new Set(node.dependsOn)).sort();
  if (node.kind === 'agent') {
    const sortedInputs =
      node.inputs !== undefined
        ? Array.from(new Set(node.inputs)).sort()
        : undefined;
    return {
      ...node,
      dependsOn: sortedDeps,
      ...(sortedInputs !== undefined ? { inputs: sortedInputs } : {}),
    };
  }
  return {
    ...node,
    dependsOn: sortedDeps,
  };
}

/**
 * Compiles and validates a `WorkflowDefinition` against an agent registry into
 * an immutable, hash-addressed `WorkflowGraphIR`.
 *
 * Enforces:
 * - Unique node IDs and valid `WorkflowNodeSchema` discriminated union kinds
 * - Referential integrity for `dependsOn`, `inputs`, `fanOut.sourceNodeId`, and `remediation.targetNodeId`
 * - DAG acyclicity on dependency edges via deterministic Kahn topological sort
 * - Bounded remediation edges targeting strict upstream `agent` DAG ancestors (`0 <= maxRetries <= 10`)
 * - Known `agentId` resolution and safe workspace-relative `allowedWriteGlobs`
 */
export function compileWorkflowGraph(
  rawDefinition: WorkflowDefinition,
  agentRegistry: Readonly<Record<string, AgentManifest>> = BUILTIN_AGENT_PRESETS,
  sliceOptions?: WorkflowSliceOptions
): WorkflowGraphIR {
  const definition =
    sliceOptions !== undefined &&
    (sliceOptions.startFrom !== undefined || sliceOptions.only !== undefined)
      ? sliceWorkflowDefinition(rawDefinition, sliceOptions)
      : WorkflowDefinitionSchema.parse(rawDefinition);

  const nodesById = new Map<string, WorkflowNode>();
  for (const rawNode of definition.nodes) {
    if (nodesById.has(rawNode.id)) {
      throw new WorkflowCompileError(
        `Duplicate node ID "${rawNode.id}" in workflow "${definition.id}".`
      );
    }
    nodesById.set(rawNode.id, normalizeNodeForIR(rawNode));
  }

  // Validate dependsOn references before topological sort
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const nodeId of nodesById.keys()) {
    inDegree.set(nodeId, 0);
    dependents.set(nodeId, []);
  }

  for (const [nodeId, node] of nodesById.entries()) {
    for (const depId of node.dependsOn) {
      if (depId === nodeId) {
        throw new WorkflowCompileError(
          `Node "${nodeId}" in workflow "${definition.id}" cannot depend on itself.`
        );
      }
      if (!nodesById.has(depId)) {
        throw new WorkflowCompileError(
          `Node "${nodeId}" in workflow "${definition.id}" depends on unknown node "${depId}".`
        );
      }
      inDegree.set(nodeId, (inDegree.get(nodeId) ?? 0) + 1);
      dependents.get(depId)!.push(nodeId);
    }
  }

  // Deterministic Kahn's topological sort (lexicographical tie-breaking on ready queue)
  const ready: string[] = [];
  for (const [nodeId, deg] of inDegree.entries()) {
    if (deg === 0) {
      ready.push(nodeId);
    }
  }
  ready.sort((a, b) => a.localeCompare(b));

  const nodeOrder: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    nodeOrder.push(current);

    const children = [...(dependents.get(current) ?? [])].sort((a, b) =>
      a.localeCompare(b)
    );
    for (const child of children) {
      const nextDeg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        ready.push(child);
        ready.sort((a, b) => a.localeCompare(b));
      }
    }
  }

  if (nodeOrder.length !== nodesById.size) {
    const cycleNodes = Array.from(nodesById.keys())
      .filter((id) => !nodeOrder.includes(id))
      .sort();
    throw new WorkflowCompileError(
      `Unbounded dependency cycle detected in workflow "${definition.id}" involving nodes: ${cycleNodes.join(', ')}`
    );
  }

  // Compute strict DAG ancestor sets in topological order
  const ancestorsOf = new Map<string, Set<string>>();
  for (const nodeId of nodeOrder) {
    const node = nodesById.get(nodeId)!;
    const anc = new Set<string>();
    for (const depId of node.dependsOn) {
      anc.add(depId);
      for (const transitive of ancestorsOf.get(depId) ?? []) {
        anc.add(transitive);
      }
    }
    ancestorsOf.set(nodeId, anc);
  }

  const resolvedAgents: Record<string, AgentManifest> = {};
  const edges: WorkflowEdge[] = [];

  for (const nodeId of nodeOrder) {
    const node = nodesById.get(nodeId)!;
    const nodeAncestors = ancestorsOf.get(nodeId)!;

    for (const depId of node.dependsOn) {
      edges.push({
        from: depId,
        to: nodeId,
        kind: 'dependency',
      });
    }

    if (node.kind === 'agent') {
      const manifest = agentRegistry[node.agentId];
      if (!manifest) {
        throw new WorkflowCompileError(
          `Node "${nodeId}" in workflow "${definition.id}" references unknown agentId "${node.agentId}". Available agents: ${Object.keys(
            agentRegistry
          )
            .sort()
            .join(', ')}`
        );
      }
      resolvedAgents[node.agentId] = AgentManifestSchema.parse(manifest);

      if (node.overrides?.allowedWriteGlobs) {
        validateSafeWriteGlobs(
          node.overrides.allowedWriteGlobs,
          `node "${nodeId}" overrides.allowedWriteGlobs`
        );
      }

      if (node.inputs) {
        for (const inputNodeId of node.inputs) {
          if (!nodesById.has(inputNodeId)) {
            throw new WorkflowCompileError(
              `Node "${nodeId}" declares unknown input node "${inputNodeId}".`
            );
          }
          if (!nodeAncestors.has(inputNodeId)) {
            throw new WorkflowCompileError(
              `Node "${nodeId}" declares input "${inputNodeId}" which is not an upstream DAG ancestor.`
            );
          }
        }
      }

      if (node.fanOut) {
        const srcId = node.fanOut.sourceNodeId;
        const srcNode = nodesById.get(srcId);
        if (!srcNode) {
          throw new WorkflowCompileError(
            `Node "${nodeId}" fanOut references unknown sourceNodeId "${srcId}".`
          );
        }
        if (!nodeAncestors.has(srcId)) {
          throw new WorkflowCompileError(
            `Node "${nodeId}" fanOut sourceNodeId "${srcId}" must be an upstream DAG ancestor.`
          );
        }
        if (srcNode.kind !== 'agent') {
          throw new WorkflowCompileError(
            `Node "${nodeId}" fanOut sourceNodeId "${srcId}" must be an agent node emitting workSlices (found kind="${srcNode.kind}").`
          );
        }
      }
    }

    if (
      (node.kind === 'verify' || node.kind === 'command') &&
      node.remediation !== undefined
    ) {
      const rem = node.remediation;
      const targetNode = nodesById.get(rem.targetNodeId);
      if (!targetNode) {
        throw new WorkflowCompileError(
          `Remediation on node "${nodeId}" targets unknown node "${rem.targetNodeId}".`
        );
      }
      if (!nodeAncestors.has(rem.targetNodeId)) {
        throw new WorkflowCompileError(
          `Remediation on node "${nodeId}" must target an upstream DAG ancestor ("${rem.targetNodeId}" is not an ancestor of "${nodeId}").`
        );
      }
      if (targetNode.kind !== 'agent') {
        throw new WorkflowCompileError(
          `Remediation on node "${nodeId}" must target an agent node (target "${rem.targetNodeId}" has kind="${targetNode.kind}").`
        );
      }
      if (!Number.isInteger(rem.maxRetries) || rem.maxRetries < 0 || rem.maxRetries > 10) {
        throw new WorkflowCompileError(
          `Remediation maxRetries on node "${nodeId}" must be a bounded integer in [0, 10].`
        );
      }

      edges.push({
        from: nodeId,
        to: rem.targetNodeId,
        kind: 'remediation',
        maxRetries: rem.maxRetries,
        onExhausted: rem.onExhausted,
      });
    }
  }

  const orderedNodesRecord: Record<string, WorkflowNode> = {};
  for (const nodeId of nodeOrder) {
    orderedNodesRecord[nodeId] = nodesById.get(nodeId)!;
  }

  const sortedResolvedAgents: Record<string, AgentManifest> = {};
  for (const agentId of Object.keys(resolvedAgents).sort()) {
    sortedResolvedAgents[agentId] = resolvedAgents[agentId]!;
  }

  const hashablePayload = {
    schemaVersion: '2' as const,
    id: definition.id,
    name: definition.name,
    description: definition.description,
    defaultAutonomy: definition.defaultAutonomy,
    defaultGate: definition.defaultGate,
    requireStartApproval: definition.requireStartApproval,
    maxConcurrency: definition.maxConcurrency,
    nodeOrder,
    nodes: orderedNodesRecord,
    edges,
    resolvedAgents: sortedResolvedAgents,
  };

  const irHash = createHash('sha256')
    .update(canonicalJsonStringify(hashablePayload))
    .digest('hex')
    .slice(0, 32);

  return WorkflowGraphIRSchema.parse({
    ...hashablePayload,
    irHash,
  });
}
