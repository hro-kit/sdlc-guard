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
  agentRegistry: Readonly<Record<string, AgentManifest>> = BUILTIN_AGENT_PRESETS
): WorkflowGraphIR {
  const definition = WorkflowDefinitionSchema.parse(rawDefinition);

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
