import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { STAFF_PIPELINE_ORDER, StaffConfigSchema, type StaffConfig } from '@hro-kit/schemas';

export const DEFAULT_CONFIG_RELATIVE_PATH = '.sdlc/staff.config.json';

export function formatTimeoutLabel(timeoutSeconds: number): string {
  return timeoutSeconds === 0 ? 'unlimited' : `${timeoutSeconds}s`;
}

export function parseTimeoutSeconds(raw: string, sourceName: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '0' || trimmed === 'none' || trimmed === 'unlimited' || trimmed === 'off') {
    return 0;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid timeout value "${raw}" for ${sourceName}. Use a non-negative integer in seconds (or 0 / "unlimited" for no timeout).`
    );
  }
  return Number.parseInt(trimmed, 10);
}

export function applyTimeoutOverrides(
  config: StaffConfig,
  overrides: {
    timeoutSeconds?: string;
    executorTimeoutSeconds?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): StaffConfig {
  const env = overrides.env ?? process.env;
  const globalRaw = overrides.timeoutSeconds ?? env.SDLC_STAFF_TIMEOUT_SECONDS;
  const executorRaw = overrides.executorTimeoutSeconds ?? env.SDLC_EXECUTOR_TIMEOUT_SECONDS;

  if (globalRaw === undefined && executorRaw === undefined) {
    return config;
  }

  const nextRoles = { ...config.roles };

  if (globalRaw !== undefined && globalRaw.trim().length > 0) {
    const parsed = parseTimeoutSeconds(
      globalRaw,
      overrides.timeoutSeconds !== undefined ? '--timeout' : 'SDLC_STAFF_TIMEOUT_SECONDS'
    );
    for (const role of STAFF_PIPELINE_ORDER) {
      nextRoles[role] = { ...nextRoles[role], timeoutSeconds: parsed };
    }
  }

  if (executorRaw !== undefined && executorRaw.trim().length > 0) {
    const parsed = parseTimeoutSeconds(
      executorRaw,
      overrides.executorTimeoutSeconds !== undefined
        ? '--executor-timeout'
        : 'SDLC_EXECUTOR_TIMEOUT_SECONDS'
    );
    nextRoles.executor = { ...nextRoles.executor, timeoutSeconds: parsed };
  }

  return {
    ...config,
    roles: nextRoles,
  };
}

export function loadStaffConfig(
  workspaceRoot: string,
  configRelPath = DEFAULT_CONFIG_RELATIVE_PATH
): StaffConfig {
  const fullPath = path.resolve(workspaceRoot, configRelPath);
  if (!existsSync(fullPath)) {
    throw new Error(
      `Staff config not found at ${fullPath}. Ensure "${configRelPath}" exists in your workspace.`
    );
  }
  const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as unknown;
  return StaffConfigSchema.parse(raw);
}
