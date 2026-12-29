import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  AgentManifestInputSchema,
  AgentManifestSchema,
  FactoryConfigSchema,
  StaffConfigSchema,
  WorkflowDefinitionSchema,
  type AgentManifest,
  type AgentManifestInput,
  type FactoryConfig,
  type StaffConfig,
  type WorkflowDefinition,
} from '@hro-kit/schemas';
import { applyTimeoutOverrides, parseTimeoutSeconds } from '../config.js';
import { BUILTIN_AGENT_PRESETS } from '../presets/agents.js';
import { BUILTIN_WORKFLOW_PRESETS } from '../presets/workflows.js';
import {
  loadSchemaFileFromWorkspace,
  resolveConfinedFilePath,
} from '../validation/json-schema-validator.js';
import { adaptV1StaffConfig } from './v1-adapter.js';
import { parseYamlDocument } from './yaml-parser.js';

const CONFIG_DISCOVERY_CANDIDATES: readonly string[] = [
  '.sdlc/config.yaml',
  '.sdlc/config.yml',
  '.sdlc/config.json',
  '.sdlc/staff.config.yaml',
  '.sdlc/staff.config.yml',
  '.sdlc/staff.config.json',
] as const;

export interface LoadedFactoryEnvironment {
  workspaceRoot: string;
  configPath?: string;
  sourceVersion: '1' | '2' | 'defaults';
  legacyV1Config?: StaffConfig;
  config: FactoryConfig;
  agents: Record<string, AgentManifest>;
  workflows: Record<string, WorkflowDefinition>;
}

export function parseStructuredConfigFile(filePath: string): unknown {
  const rawText = readFileSync(filePath, 'utf8');
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    return parseYamlDocument(rawText);
  }
  return JSON.parse(rawText) as unknown;
}

function coerceVersionField(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.version === 'number') {
      return { ...obj, version: String(obj.version) };
    }
  }
  return raw;
}

function listDeclarativeFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  return readdirSync(dirPath, { withFileTypes: true })
    .filter(
      (d) =>
        d.isFile() &&
        (d.name.endsWith('.yaml') ||
          d.name.endsWith('.yml') ||
          d.name.endsWith('.json'))
    )
    .map((d) => path.join(dirPath, d.name))
    .sort();
}

export function validateSafeInstructionFilePaths(
  paths: readonly string[] | undefined,
  ownerLabel: string
): void {
  if (!paths) return;
  for (const relPath of paths) {
    if (relPath.includes('\0')) {
      throw new Error(`Invalid NUL byte in ${ownerLabel}: "${relPath}"`);
    }
    const trimmed = relPath.trim();
    if (trimmed.length === 0) {
      throw new Error(`Empty path in ${ownerLabel}`);
    }
    if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
      throw new Error(
        `Security error in ${ownerLabel}: path "${relPath}" must be relative to workspaceRoot`
      );
    }
    const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
    if (normalized === '..' || normalized.startsWith('../')) {
      throw new Error(
        `Security error in ${ownerLabel}: path "${relPath}" escapes workspaceRoot`
      );
    }
  }
}

export function validateSafeWriteGlobs(
  globs: readonly string[] | undefined,
  ownerLabel: string
): void {
  if (!globs) return;
  for (const g of globs) {
    const normalized = g.replace(/\\/g, '/').trim();
    if (normalized.length === 0) {
      throw new Error(`Empty glob pattern in ${ownerLabel}`);
    }
    if (path.isAbsolute(g) || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
      throw new Error(
        `Security error in ${ownerLabel}: allowedWriteGlobs pattern "${g}" must be workspace-relative`
      );
    }
    const segments = normalized.split('/');
    if (segments.includes('..')) {
      throw new Error(
        `Security error in ${ownerLabel}: allowedWriteGlobs pattern "${g}" must not contain ".." traversal`
      );
    }
  }
}

export function resolveAgentRegistry(params: {
  workspaceRoot: string;
  customInputs: Record<string, AgentManifestInput>;
  timeoutSeconds?: string;
  executorTimeoutSeconds?: string;
  env?: NodeJS.ProcessEnv;
}): Record<string, AgentManifest> {
  const { workspaceRoot, customInputs } = params;
  const env = params.env ?? process.env;
  const globalRaw = params.timeoutSeconds ?? env.SDLC_STAFF_TIMEOUT_SECONDS;
  const executorRaw =
    params.executorTimeoutSeconds ?? env.SDLC_EXECUTOR_TIMEOUT_SECONDS;

  const globalTimeoutOverride =
    globalRaw !== undefined && globalRaw.trim().length > 0
      ? parseTimeoutSeconds(
          globalRaw,
          params.timeoutSeconds !== undefined
            ? '--timeout'
            : 'SDLC_STAFF_TIMEOUT_SECONDS'
        )
      : undefined;

  const executorTimeoutOverride =
    executorRaw !== undefined && executorRaw.trim().length > 0
      ? parseTimeoutSeconds(
          executorRaw,
          params.executorTimeoutSeconds !== undefined
            ? '--executor-timeout'
            : 'SDLC_EXECUTOR_TIMEOUT_SECONDS'
        )
      : undefined;

  const allIds = new Set<string>([
    ...Object.keys(BUILTIN_AGENT_PRESETS),
    ...Object.keys(customInputs),
  ]);

  const resolvedMap: Record<string, AgentManifest> = {};
  const resolvingStack = new Set<string>();

  const resolveOne = (id: string): AgentManifest => {
    const cached = resolvedMap[id];
    if (cached) return cached;

    if (resolvingStack.has(id)) {
      throw new Error(
        `Cyclic agent manifest "extends" inheritance detected involving "${id}"`
      );
    }

    const input = customInputs[id];
    const builtinBase = BUILTIN_AGENT_PRESETS[id];

    if (!input && builtinBase) {
      resolvedMap[id] = applyTimeouts(builtinBase, false);
      return resolvedMap[id]!;
    }
    if (!input) {
      throw new Error(`Unknown agent preset or manifest "${id}"`);
    }

    resolvingStack.add(id);
    try {
      let base: AgentManifest | undefined;
      let inheritsFromExecutor = id === 'executor';

      if (input.extends !== undefined) {
        if (input.extends === id) {
          base = builtinBase;
          if (!base) {
            throw new Error(
              `Agent manifest "${id}" cannot extend itself unless overriding a built-in preset with the same ID.`
            );
          }
        } else {
          if (!allIds.has(input.extends)) {
            throw new Error(
              `Agent manifest "${id}" extends unknown agent "${input.extends}". Available presets: ${Object.keys(
                BUILTIN_AGENT_PRESETS
              ).join(', ')}`
            );
          }
          base = resolveOne(input.extends);
          if (input.extends === 'executor' || base.extends === 'executor') {
            inheritsFromExecutor = true;
          }
        }
      } else if (builtinBase) {
        base = builtinBase;
      }

      if (input.systemPrompt !== undefined && input.systemPromptFile !== undefined) {
        throw new Error(
          `Agent manifest "${id}" specifies both systemPrompt and systemPromptFile; provide only one.`
        );
      }

      let resolvedPrompt = input.systemPrompt ?? base?.systemPrompt;
      if (input.systemPromptFile !== undefined) {
        const promptAbs = resolveConfinedFilePath(
          workspaceRoot,
          input.systemPromptFile,
          `agent "${id}" systemPromptFile`
        );
        if (!existsSync(promptAbs)) {
          throw new Error(
            `Agent manifest "${id}" systemPromptFile not found at "${input.systemPromptFile}"`
          );
        }
        resolvedPrompt = readFileSync(promptAbs, 'utf8').trim();
        if (!resolvedPrompt) {
          throw new Error(
            `Agent manifest "${id}" systemPromptFile "${input.systemPromptFile}" is empty`
          );
        }
      }

      if (!resolvedPrompt) {
        resolvedPrompt = `You are the ${input.displayName ?? id} agent in an isolated AI Software Factory.`;
      }

      const mergedRaw: Record<string, unknown> = {
        ...(base ?? {}),
        ...Object.fromEntries(
          Object.entries(input).filter(([, v]) => v !== undefined)
        ),
        version: '2',
        id,
        displayName: input.displayName ?? base?.displayName ?? id,
        systemPrompt: resolvedPrompt,
      };
      delete mergedRaw.systemPromptFile;

      const validated = AgentManifestSchema.parse(mergedRaw);
      validateSafeWriteGlobs(
        validated.allowedWriteGlobs,
        `agent "${id}" allowedWriteGlobs`
      );

      // Eagerly verify output.schemaFile confinement and parsability before sandbox execution
      if (
        validated.output.kind === 'json-schema' &&
        validated.output.schemaFile !== undefined
      ) {
        loadSchemaFileFromWorkspace(workspaceRoot, validated.output.schemaFile);
      }

      const finalManifest = applyTimeouts(
        validated,
        inheritsFromExecutor || validated.id === 'executor'
      );
      resolvedMap[id] = finalManifest;
      return finalManifest;
    } finally {
      resolvingStack.delete(id);
    }
  };

  const applyTimeouts = (
    manifest: AgentManifest,
    isExecutorFamily: boolean
  ): AgentManifest => {
    let timeout = manifest.timeoutSeconds;
    if (globalTimeoutOverride !== undefined) {
      timeout = globalTimeoutOverride;
    }
    if (isExecutorFamily && executorTimeoutOverride !== undefined) {
      timeout = executorTimeoutOverride;
    }
    if (timeout === manifest.timeoutSeconds) {
      return manifest;
    }
    return { ...manifest, timeoutSeconds: timeout };
  };

  for (const id of Array.from(allIds).sort()) {
    resolveOne(id);
  }

  return resolvedMap;
}

export function loadFactoryConfig(
  workspaceRoot: string,
  options: {
    configPath?: string;
    timeoutSeconds?: string;
    executorTimeoutSeconds?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): LoadedFactoryEnvironment {
  const resolvedRoot = path.resolve(workspaceRoot);
  let discoveredConfigPath: string | undefined;

  if (options.configPath !== undefined) {
    const abs = resolveConfinedFilePath(
      resolvedRoot,
      options.configPath,
      '--config'
    );
    if (!existsSync(abs)) {
      throw new Error(
        `Configuration file not found at ${abs}. Ensure "${options.configPath}" exists in your workspace.`
      );
    }
    discoveredConfigPath = abs;
  } else {
    for (const candidate of CONFIG_DISCOVERY_CANDIDATES) {
      const abs = path.join(resolvedRoot, candidate);
      if (existsSync(abs)) {
        discoveredConfigPath = abs;
        break;
      }
    }
  }

  let sourceVersion: '1' | '2' | 'defaults' = 'defaults';
  let legacyV1Config: StaffConfig | undefined;
  let baseFactoryConfig: FactoryConfig;

  if (discoveredConfigPath !== undefined) {
    const parsedRaw = coerceVersionField(
      parseStructuredConfigFile(discoveredConfigPath)
    );
    const isV1 =
      parsedRaw !== null &&
      typeof parsedRaw === 'object' &&
      !Array.isArray(parsedRaw) &&
      ((parsedRaw as Record<string, unknown>).version === '1' ||
        ('roles' in (parsedRaw as Record<string, unknown>) &&
          !('workflows' in (parsedRaw as Record<string, unknown>))));

    if (isV1) {
      sourceVersion = '1';
      const v1Parsed = applyTimeoutOverrides(
        StaffConfigSchema.parse(parsedRaw),
        {
          timeoutSeconds: options.timeoutSeconds,
          executorTimeoutSeconds: options.executorTimeoutSeconds,
          env: options.env,
        }
      );
      legacyV1Config = v1Parsed;
      baseFactoryConfig = adaptV1StaffConfig(v1Parsed).factoryConfig;
    } else {
      sourceVersion = '2';
      baseFactoryConfig = FactoryConfigSchema.parse(parsedRaw);
      validateSafeInstructionFilePaths(
        baseFactoryConfig.context.instructionFiles,
        'context.instructionFiles'
      );
    }
  } else {
    baseFactoryConfig = FactoryConfigSchema.parse({});
  }

  // Load declarative `.sdlc/agents/*.{yaml,yml,json}` files
  const customAgentInputs: Record<string, AgentManifestInput> = {
    ...baseFactoryConfig.agents,
  };
  const agentsDir = path.join(resolvedRoot, '.sdlc', 'agents');
  for (const agentFile of listDeclarativeFiles(agentsDir)) {
    const raw = coerceVersionField(parseStructuredConfigFile(agentFile));
    const parsedAgent = AgentManifestInputSchema.parse(raw);
    customAgentInputs[parsedAgent.id] = parsedAgent;
  }

  const agents = resolveAgentRegistry({
    workspaceRoot: resolvedRoot,
    customInputs: customAgentInputs,
    timeoutSeconds: options.timeoutSeconds,
    executorTimeoutSeconds: options.executorTimeoutSeconds,
    env: options.env,
  });

  // Load built-in + inline + declarative `.sdlc/workflows/*.{yaml,yml,json}` files
  const workflows: Record<string, WorkflowDefinition> = {
    ...BUILTIN_WORKFLOW_PRESETS,
    ...baseFactoryConfig.workflows,
  };
  const workflowsDir = path.join(resolvedRoot, '.sdlc', 'workflows');
  for (const wfFile of listDeclarativeFiles(workflowsDir)) {
    const raw = coerceVersionField(parseStructuredConfigFile(wfFile));
    const parsedWf = WorkflowDefinitionSchema.parse(raw);
    workflows[parsedWf.id] = parsedWf;
  }

  return {
    workspaceRoot: resolvedRoot,
    ...(discoveredConfigPath !== undefined
      ? { configPath: discoveredConfigPath }
      : {}),
    sourceVersion,
    ...(legacyV1Config !== undefined ? { legacyV1Config } : {}),
    config: baseFactoryConfig,
    agents,
    workflows,
  };
}
