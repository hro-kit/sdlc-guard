import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { STANDARD_TEST_FILE_GLOBS } from '../engine/glob.js';
import {
  ConfigError,
  RiskFlagSchema,
  RiskLevelSchema,
  type CustomRiskRule,
  type VerifyPolicyConfig,
  type VerifyPolicyConfigOverride,
} from '../types.js';

export const DEFAULT_CHURN_IGNORE_PATHS: readonly string[] = [
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/Cargo.lock',
  '**/go.sum',
  '**/poetry.lock',
  '**/Gemfile.lock',
  '**/*.snap',
  ...STANDARD_TEST_FILE_GLOBS,
] as const;

export const DEFAULT_CONFIG_FILENAMES: readonly string[] = [
  '.verify.config.json',
  'verify.config.json',
  '.sdlc/verify.config.json',
] as const;

export const CustomRiskRuleSchema = z.object({
  ruleId: z.string().min(1),
  glob: z.string().min(1),
  excludeGlobs: z.array(z.string().min(1)).optional(),
  category: RiskFlagSchema.shape.category.default('other'),
  severity: RiskLevelSchema,
  summary: z.string().min(1),
  contentSubstring: z.string().min(1).optional(),
  contentRegex: z.string().min(1).max(200).optional(),
});

export const PolicyThresholdsSchema = z.object({
  highChurnLinesMedium: z.number().int().positive().default(500),
  highChurnLinesHigh: z.number().int().positive().default(1500),
  highChurnFilesMedium: z.number().int().positive().default(15),
  highChurnFilesHigh: z.number().int().positive().default(35),
  largeDeletionLinesHigh: z.number().int().positive().default(200),
  largeDeletionRatioHigh: z.number().min(0).max(1).default(0.65),
  largeDeletionLinesCritical: z.number().int().positive().default(500),
  largeDeletionRatioCritical: z.number().min(0).max(1).default(0.75),
  multiModuleBlastRadius: z.number().int().positive().default(4),
});

export const PolicyLimitsSchema = z.object({
  hunkSnippetMaxChars: z.number().int().positive().max(2000).default(800),
  testTailMaxChars: z.number().int().positive().max(16000).default(4000),
  maxDiffBytes: z.number().int().positive().default(52_428_800),
});

export const VerifyPolicyConfigSchema = z.object({
  version: z.literal('1').default('1'),
  privacyMode: z.enum(['default', 'strict']).default('default'),
  failOn: RiskLevelSchema.optional(),
  ignorePaths: z.array(z.string().min(1)).default([]),
  churnIgnorePaths: z
    .array(z.string().min(1))
    .default([...DEFAULT_CHURN_IGNORE_PATHS]),
  thresholds: PolicyThresholdsSchema.default({}),
  limits: PolicyLimitsSchema.default({}),
  customRules: z.array(CustomRiskRuleSchema).default([]),
});

export type { CustomRiskRule, VerifyPolicyConfig, VerifyPolicyConfigOverride };

export const DEFAULT_POLICY_CONFIG: VerifyPolicyConfig =
  VerifyPolicyConfigSchema.parse({});

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function validateCustomRuleRegexes(
  rules: readonly CustomRiskRule[],
  sourceLabel: string
): void {
  for (const rule of rules) {
    if (rule.contentRegex !== undefined) {
      try {
        // Validate regex syntax eagerly so malformed config fails with exit code 2
        new RegExp(rule.contentRegex);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ConfigError(
          `Invalid contentRegex in customRule "${rule.ruleId}" (${sourceLabel}): ${msg}`
        );
      }
    }
  }
}

function parseAndValidatePolicyObject(
  rawObj: unknown,
  sourceLabel: string
): VerifyPolicyConfig {
  const parsed = VerifyPolicyConfigSchema.safeParse(rawObj);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(
      `Invalid policy configuration in ${sourceLabel}: ${details}`
    );
  }
  validateCustomRuleRegexes(parsed.data.customRules, sourceLabel);
  return parsed.data;
}

async function readPolicyFile(resolvedPath: string): Promise<VerifyPolicyConfig> {
  let rawText: string;
  try {
    rawText = await readFile(resolvedPath, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Failed to read policy config file "${resolvedPath}": ${msg}`
    );
  }

  let jsonValue: unknown;
  try {
    jsonValue = JSON.parse(rawText) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Malformed JSON in policy config file "${resolvedPath}": ${msg}`
    );
  }

  if (typeof jsonValue !== 'object' || jsonValue === null || Array.isArray(jsonValue)) {
    throw new ConfigError(
      `Policy config file "${resolvedPath}" must contain a JSON object.`
    );
  }

  return parseAndValidatePolicyObject(jsonValue, resolvedPath);
}

export interface LoadPolicyConfigOptions {
  cwd?: string;
  configPath?: string;
  inlineOverride?: VerifyPolicyConfigOverride;
}

export async function loadPolicyConfig(
  options: LoadPolicyConfigOptions = {}
): Promise<{ config: VerifyPolicyConfig; loadedFrom?: string }> {
  const baseDir = options.cwd ?? process.cwd();
  let baseConfig: VerifyPolicyConfig = DEFAULT_POLICY_CONFIG;
  let loadedFrom: string | undefined;

  if (options.configPath !== undefined) {
    const resolved = path.resolve(baseDir, options.configPath);
    if (!(await fileExists(resolved))) {
      throw new ConfigError(
        `Explicit policy config file not found: "${resolved}"`
      );
    }
    baseConfig = await readPolicyFile(resolved);
    loadedFrom = resolved;
  } else {
    for (const candidate of DEFAULT_CONFIG_FILENAMES) {
      const resolved = path.resolve(baseDir, candidate);
      if (await fileExists(resolved)) {
        baseConfig = await readPolicyFile(resolved);
        loadedFrom = resolved;
        break;
      }
    }
  }

  if (options.inlineOverride !== undefined) {
    const mergedRaw = {
      ...baseConfig,
      ...options.inlineOverride,
      thresholds: {
        ...baseConfig.thresholds,
        ...(options.inlineOverride.thresholds ?? {}),
      },
      limits: {
        ...baseConfig.limits,
        ...(options.inlineOverride.limits ?? {}),
      },
    };
    baseConfig = parseAndValidatePolicyObject(mergedRaw, 'inline policyOverride');
  }

  return loadedFrom !== undefined
    ? { config: baseConfig, loadedFrom }
    : { config: baseConfig };
}
