import {
  VerificationPayloadSchema,
  RiskFlagSchema,
  VerifyFeedbackSchema,
  RiskLevelSchema,
  IntentCheckItemSchema,
  type VerificationPayload,
  type RiskFlag,
  type VerifyFeedback,
  type RiskLevel,
  type IntentCheckItem,
} from '@hro-kit/schemas';

export {
  VerificationPayloadSchema,
  RiskFlagSchema,
  VerifyFeedbackSchema,
  RiskLevelSchema,
  IntentCheckItemSchema,
  type VerificationPayload,
  type RiskFlag,
  type VerifyFeedback,
  type RiskLevel,
  type IntentCheckItem,
};

export type PrivacyMode = 'default' | 'strict';

export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface DiffLine {
  type: 'add' | 'del' | 'context';
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

export interface ParsedFileDiff {
  /** POSIX normalized relative path, without a/ or b/ prefix */
  filePath: string;
  /** Populated when status === 'renamed' */
  previousFilePath?: string;
  status: FileChangeStatus;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  modeChange?: {
    oldMode?: string;
    newMode?: string;
  };
}

export interface ParsedDiff {
  files: ParsedFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface StructuralSignal {
  ruleId: string;
  category: RiskFlag['category'];
  severity: RiskLevel;
  filePath: string;
  summary: string;
  hunkIndex?: number;
  matchedSymbol?: string;
}

export interface LanguageAnalyzer {
  readonly id: string;
  supports(filePath: string): boolean;
  analyze(file: ParsedFileDiff): StructuralSignal[];
}

export interface AnalyzerRegistry {
  register(analyzer: LanguageAnalyzer): void;
  analyzeFile(file: ParsedFileDiff): StructuralSignal[];
}

export interface NormalizedChangeMetadata {
  runId: string;
  repoId: string;
  changeId: string;
  headSha: string;
  agentAttribution: string;
  generatedAt: string;
  prTitle?: string;
  prBody?: string;
  baseRef?: string;
  headRef?: string;
}

export interface IntentAnalysisInput {
  metadata: NormalizedChangeMetadata;
  diff: ParsedDiff;
  riskFlags: RiskFlag[];
  blastRadius: VerificationPayload['blastRadius'];
}

export interface IntentAnalyzer {
  readonly id: string;
  evaluate(input: IntentAnalysisInput): Promise<IntentCheckItem[]>;
}

export interface CustomRiskRule {
  ruleId: string;
  glob: string;
  excludeGlobs?: string[];
  category: RiskFlag['category'];
  severity: RiskLevel;
  summary: string;
  contentSubstring?: string;
  contentRegex?: string;
}

export interface PolicyThresholds {
  highChurnLinesMedium: number;
  highChurnLinesHigh: number;
  highChurnFilesMedium: number;
  highChurnFilesHigh: number;
  largeDeletionLinesHigh: number;
  largeDeletionRatioHigh: number;
  largeDeletionLinesCritical: number;
  largeDeletionRatioCritical: number;
  multiModuleBlastRadius: number;
}

export interface PolicyLimits {
  hunkSnippetMaxChars: number;
  testTailMaxChars: number;
  maxDiffBytes: number;
}

export interface VerifyPolicyConfig {
  version: '1';
  privacyMode: PrivacyMode;
  failOn?: RiskLevel;
  ignorePaths: string[];
  churnIgnorePaths: string[];
  thresholds: PolicyThresholds;
  limits: PolicyLimits;
  customRules: CustomRiskRule[];
}

export interface VerifyPolicyConfigOverride {
  version?: '1';
  privacyMode?: PrivacyMode;
  failOn?: RiskLevel;
  ignorePaths?: string[];
  churnIgnorePaths?: string[];
  thresholds?: Partial<PolicyThresholds>;
  limits?: Partial<PolicyLimits>;
  customRules?: Array<
    Omit<CustomRiskRule, 'category'> & { category?: RiskFlag['category'] }
  >;
}

export type DiffSourceInput =
  | { kind: 'git-range'; cwd: string; base?: string; head?: string }
  | {
      kind: 'working-tree';
      cwd: string;
      base?: string;
      includeUntracked?: boolean;
      excludePaths?: string[];
    }
  | { kind: 'diff-file'; filePath: string }
  | { kind: 'raw'; content: string };

export interface TestRunResult {
  ciTestStatus: 'passed' | 'failed' | 'skipped';
  sanitizedTestTail?: string;
  exitCode?: number;
  timedOut?: boolean;
}

/**
 * 0 = pass
 * 1 = policy/test gate failed
 * 2 = CLI usage or config validation error
 * 3 = runtime/git/IO error
 */
export type VerifyExitCode = 0 | 1 | 2 | 3;

export interface VerifyPipelineOptions {
  cwd?: string;
  diffSource: DiffSourceInput;
  privacyMode?: PrivacyMode;
  policyConfig?: VerifyPolicyConfigOverride;
  configPath?: string;
  metadataOverrides?: Partial<
    Pick<
      NormalizedChangeMetadata,
      'runId' | 'repoId' | 'changeId' | 'headSha' | 'agentAttribution'
    >
  >;
  env?: Record<string, string | undefined>;
  testCommand?: string;
  testTimeoutMs?: number;
  ciTestStatus?: 'passed' | 'failed' | 'skipped';
  testLogFile?: string;
  testLogRaw?: string;
  failOn?: RiskLevel;
  generateFeedback?: boolean;
  intentAnalyzer?: IntentAnalyzer;
  analyzers?: LanguageAnalyzer[];
  clock?: () => Date;
  runIdGenerator?: () => string;
}

export interface VerifyPipelineResult {
  payload: VerificationPayload;
  feedback?: VerifyFeedback;
  gatePassed: boolean;
  gateReasons: string[];
  exitCode: 0 | 1;
}

export class CliUsageError extends Error {
  readonly exitCode: 2 = 2;
  override readonly name = 'CliUsageError';

  constructor(message: string) {
    super(message);
  }
}

export class ConfigError extends Error {
  readonly exitCode: 2 = 2;
  override readonly name = 'ConfigError';

  constructor(message: string) {
    super(message);
  }
}

export class DiffSourceError extends Error {
  readonly exitCode: 3 = 3;
  override readonly name = 'DiffSourceError';

  constructor(message: string) {
    super(message);
  }
}
