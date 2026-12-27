import { matchAnyGlob, normalizeRepoPath } from '../engine/glob.js';
import type {
  LanguageAnalyzer,
  ParsedFileDiff,
  StructuralSignal,
} from '../types.js';

// ============================================================================
// 1. SQL, Prisma & Alembic DDL Migration Analyzer
// ============================================================================

const SQL_MIGRATION_GLOBS: readonly string[] = [
  '**/*.sql',
  '**/*.prisma',
  '**/migrations/**',
  '**/alembic/**',
  '**/db/migrate/**',
];

const DESTRUCTIVE_SQL_RE =
  /\b(?:DROP\s+(?:TABLE|COLUMN|SCHEMA|DATABASE|CONSTRAINT)|TRUNCATE(?:\s+TABLE)?|ALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE|op\.drop_(?:table|column|constraint))\b/i;

const ADDITIVE_SQL_RE =
  /\b(?:CREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX|SCHEMA|VIEW|TYPE|EXTENSION)|ALTER\s+TABLE|ADD\s+COLUMN|op\.(?:create_table|add_column|create_index|alter_column))\b/i;

function stripSqlComment(line: string): string {
  const dashIdx = line.indexOf('--');
  return dashIdx === -1 ? line : line.slice(0, dashIdx);
}

export class SqlAndMigrationAnalyzer implements LanguageAnalyzer {
  readonly id = 'sql-migration';

  supports(filePath: string): boolean {
    return matchAnyGlob(filePath, SQL_MIGRATION_GLOBS);
  }

  analyze(file: ParsedFileDiff): StructuralSignal[] {
    const signals: StructuralSignal[] = [];
    const isPrisma = normalizeRepoPath(file.filePath)
      .toLowerCase()
      .endsWith('.prisma');

    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      const hunk = file.hunks[hunkIndex];
      if (hunk === undefined) {
        continue;
      }

      if (isPrisma) {
        let destructive = false;
        let additive = false;
        const addedFieldNames = new Set<string>();
        const removedFieldNames: string[] = [];

        for (const line of hunk.lines) {
          const trimmed = line.content.trim();
          if (trimmed.length === 0 || trimmed.startsWith('//')) {
            continue;
          }
          if (line.type === 'del') {
            if (/^(?:model|enum)\s+[A-Za-z_][A-Za-z0-9_]*/.test(trimmed)) {
              destructive = true;
            } else if (
              !trimmed.startsWith('@@') &&
              !trimmed.startsWith('}') &&
              /^[A-Za-z_][A-Za-z0-9_]*\s+\S+/.test(trimmed)
            ) {
              const fieldName = trimmed.split(/\s+/)[0];
              if (fieldName !== undefined) {
                removedFieldNames.push(fieldName);
              }
            }
          } else if (line.type === 'add') {
            if (/^(?:model|enum)\s+[A-Za-z_][A-Za-z0-9_]*/.test(trimmed)) {
              additive = true;
            } else if (
              !trimmed.startsWith('@@') &&
              !trimmed.startsWith('}') &&
              /^[A-Za-z_][A-Za-z0-9_]*\s+\S+/.test(trimmed)
            ) {
              const fieldName = trimmed.split(/\s+/)[0];
              if (fieldName !== undefined) {
                addedFieldNames.add(fieldName);
                additive = true;
              }
            } else if (trimmed.startsWith('@@index') || trimmed.startsWith('@@unique')) {
              additive = true;
            }
          }
        }

        if (removedFieldNames.some((f) => !addedFieldNames.has(f))) {
          destructive = true;
        }

        if (destructive) {
          signals.push({
            ruleId: 'struct-db-destructive-migration',
            category: 'db-migration',
            severity: 'critical',
            filePath: file.filePath,
            summary:
              'Destructive Prisma schema change (removed model, enum, or persisted field).',
            hunkIndex,
          });
        } else if (additive) {
          signals.push({
            ruleId: 'struct-db-schema-migration',
            category: 'db-migration',
            severity: 'high',
            filePath: file.filePath,
            summary: 'Additive Prisma database schema modification.',
            hunkIndex,
          });
        }
        continue;
      }

      // SQL / Alembic / migration DDL inspection
      let hasDestructive = false;
      let hasAdditive = false;
      for (const line of hunk.lines) {
        if (line.type !== 'add' && line.type !== 'del') {
          continue;
        }
        const cleaned = stripSqlComment(line.content).trim();
        if (cleaned.length === 0) {
          continue;
        }
        if (line.type === 'add' && DESTRUCTIVE_SQL_RE.test(cleaned)) {
          hasDestructive = true;
        } else if (ADDITIVE_SQL_RE.test(cleaned)) {
          hasAdditive = true;
        }
      }

      if (hasDestructive) {
        signals.push({
          ruleId: 'struct-db-destructive-migration',
          category: 'db-migration',
          severity: 'critical',
          filePath: file.filePath,
          summary:
            'Destructive database migration DDL detected (DROP, TRUNCATE, or column type alteration).',
          hunkIndex,
        });
      } else if (hasAdditive) {
        signals.push({
          ruleId: 'struct-db-schema-migration',
          category: 'db-migration',
          severity: 'high',
          filePath: file.filePath,
          summary: 'Database schema migration DDL detected.',
          hunkIndex,
        });
      }
    }

    return signals;
  }
}

// ============================================================================
// 2. OpenAPI, GraphQL, Protobuf & Schema Contract Analyzer
// ============================================================================

const API_CONTRACT_GLOBS: readonly string[] = [
  '**/openapi*.yml',
  '**/openapi*.yaml',
  '**/openapi*.json',
  '**/*openapi*.yml',
  '**/*openapi*.yaml',
  '**/*openapi*.json',
  '**/swagger*.yml',
  '**/swagger*.yaml',
  '**/swagger*.json',
  '**/*swagger*.yml',
  '**/*swagger*.yaml',
  '**/*swagger*.json',
  '**/*.graphql',
  '**/*.gql',
  '**/*.proto',
  '**/schemas/**',
];

const OPENAPI_PATH_OR_METHOD_RE =
  /^\s*['"]?(?:\/[A-Za-z0-9_{}/.-]*|get|post|put|patch|delete|head|options)['"]?\s*:/i;

const PROTO_DEFINITION_RE =
  /^\s*(?:rpc|message|enum|service)\s+[A-Za-z_][A-Za-z0-9_]*|^\s*(?:optional|repeated|required)?\s*[A-Za-z0-9_.]+\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*\d+\s*;/;

const GRAPHQL_DEFINITION_RE =
  /^\s*(?:type|input|interface|enum|union|scalar)\s+[A-Za-z_][A-Za-z0-9_]*|^\s*[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*:\s*\[?[A-Za-z_][A-Za-z0-9_!\]\s]*/;

export class ApiContractAnalyzer implements LanguageAnalyzer {
  readonly id = 'api-contract';

  supports(filePath: string): boolean {
    const normalized = normalizeRepoPath(filePath);
    if (
      normalized.includes('__tests__') ||
      /\.test\.|\.spec\./i.test(normalized)
    ) {
      return false;
    }
    return matchAnyGlob(normalized, API_CONTRACT_GLOBS);
  }

  analyze(file: ParsedFileDiff): StructuralSignal[] {
    const signals: StructuralSignal[] = [];
    const lowerPath = normalizeRepoPath(file.filePath).toLowerCase();
    const isProto = lowerPath.endsWith('.proto');
    const isGraphql =
      lowerPath.endsWith('.graphql') || lowerPath.endsWith('.gql');

    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      const hunk = file.hunks[hunkIndex];
      if (hunk === undefined) {
        continue;
      }

      let removedContractElement = false;
      let addedContractElement = false;

      const addedTrimmed = new Set(
        hunk.lines
          .filter((l) => l.type === 'add')
          .map((l) => l.content.trim())
          .filter((s) => s.length > 0)
      );

      for (const line of hunk.lines) {
        const trimmed = line.content.trim();
        if (
          trimmed.length === 0 ||
          trimmed.startsWith('#') ||
          trimmed.startsWith('//')
        ) {
          continue;
        }

        const matchesElement = isProto
          ? PROTO_DEFINITION_RE.test(line.content)
          : isGraphql
            ? GRAPHQL_DEFINITION_RE.test(line.content)
            : OPENAPI_PATH_OR_METHOD_RE.test(line.content) ||
              /^\s*['"]?[A-Za-z_][A-Za-z0-9_-]*['"]?\s*:/.test(line.content);

        if (!matchesElement) {
          continue;
        }

        if (line.type === 'del' && !addedTrimmed.has(trimmed)) {
          removedContractElement = true;
        } else if (line.type === 'add') {
          addedContractElement = true;
        }
      }

      if (file.status === 'deleted') {
        removedContractElement = true;
      }

      if (removedContractElement) {
        signals.push({
          ruleId: 'struct-api-contract-breaking',
          category: 'public-api',
          severity: 'high',
          filePath: file.filePath,
          summary:
            'Breaking API/schema contract modification (endpoint, RPC, message, or field removed/altered).',
          hunkIndex,
        });
      } else if (addedContractElement) {
        signals.push({
          ruleId: 'struct-api-contract-change',
          category: 'public-api',
          severity: 'medium',
          filePath: file.filePath,
          summary: 'Additive API or schema contract change.',
          hunkIndex,
        });
      }
    }

    return signals;
  }
}

// ============================================================================
// 3. Polyglot Auth, RBAC & IAM Security Analyzer
// ============================================================================

const POLYGLOT_AUTH_EXTENSIONS: readonly string[] = [
  '.py',
  '.go',
  '.java',
  '.rb',
  '.rs',
  '.cs',
  '.php',
  '.rego',
  '.tf',
  '.yaml',
  '.yml',
  '.json',
];

const DEPENDENCY_MANIFEST_SKIP_GLOBS: readonly string[] = [
  '**/package.json',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/tsconfig*.json',
];

const CRITICAL_POLICY_BYPASS_RE =
  /\b(?:0\.0\.0\.0\/0|chmod\s+[0-7]?777\b|allow_anonymous\s*[:=]\s*true|disable_auth\s*[:=]\s*true|InsecureSkipVerify\s*:\s*true|verify\s*=\s*False)\b/i;

const IAM_WILDCARD_ACTION_RE =
  /["']?(?:Action|actions)["']?\s*[:=]\s*(?:\[\s*)?["']\*["']/i;

const IAM_ALLOW_EFFECT_RE = /["']?Effect["']?\s*[:=]\s*["']Allow["']/i;

const POLYGLOT_AUTH_LOGIC_RE =
  /(?:@PreAuthorize|@RolesAllowed|@Secured|@login_required|@permission_required|\bcheck_permission\b|\bhas_role\b|\brequire_role\b|\bverify_token\b|\bjwt\.(?:decode|encode|verify)\b|\boauth2\b|\brbac\b)/i;

export class PolyglotAuthSecurityAnalyzer implements LanguageAnalyzer {
  readonly id = 'polyglot-auth';

  supports(filePath: string): boolean {
    const normalized = normalizeRepoPath(filePath).toLowerCase();
    if (matchAnyGlob(normalized, DEPENDENCY_MANIFEST_SKIP_GLOBS)) {
      return false;
    }
    return POLYGLOT_AUTH_EXTENSIONS.some((ext) => normalized.endsWith(ext));
  }

  analyze(file: ParsedFileDiff): StructuralSignal[] {
    const signals: StructuralSignal[] = [];

    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      const hunk = file.hunks[hunkIndex];
      if (hunk === undefined) {
        continue;
      }

      let hasBypass = false;
      let hasWildcardAction = false;
      let hasAllowEffect = false;
      let hasAuthLogic = false;

      for (const line of hunk.lines) {
        if (line.type === 'add') {
          if (CRITICAL_POLICY_BYPASS_RE.test(line.content)) {
            hasBypass = true;
          }
          if (IAM_WILDCARD_ACTION_RE.test(line.content)) {
            hasWildcardAction = true;
          }
          if (IAM_ALLOW_EFFECT_RE.test(line.content)) {
            hasAllowEffect = true;
          }
        } else if (
          line.type === 'context' &&
          IAM_ALLOW_EFFECT_RE.test(line.content)
        ) {
          hasAllowEffect = true;
        }

        if (
          (line.type === 'add' || line.type === 'del') &&
          POLYGLOT_AUTH_LOGIC_RE.test(line.content)
        ) {
          hasAuthLogic = true;
        }
      }

      if (hasBypass || (hasWildcardAction && hasAllowEffect)) {
        signals.push({
          ruleId: 'struct-auth-policy-bypass',
          category: 'auth-security',
          severity: 'critical',
          filePath: file.filePath,
          summary:
            'Critical security policy weakening detected (wildcard IAM Allow, 0.0.0.0/0 open ingress, chmod 777, or auth/TLS bypass).',
          hunkIndex,
        });
      } else if (hasAuthLogic) {
        signals.push({
          ruleId: 'struct-auth-rbac-change',
          category: 'auth-security',
          severity: 'high',
          filePath: file.filePath,
          summary:
            'Authentication, RBAC decorator, or authorization policy logic modified.',
          hunkIndex,
        });
      }
    }

    return signals;
  }
}

// ============================================================================
// 4. Dependency Manifest & Lockfile Analyzer
// ============================================================================

const DEPENDENCY_MANIFEST_GLOBS: readonly string[] = [
  '**/package.json',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/Cargo.lock',
  '**/go.sum',
  '**/poetry.lock',
  '**/Gemfile.lock',
  '**/requirements*.txt',
  '**/pyproject.toml',
  '**/go.mod',
  '**/Cargo.toml',
  '**/Gemfile',
  '**/pom.xml',
  '**/build.gradle*',
];

const LIFECYCLE_SCRIPT_RE =
  /^\s*"(preinstall|install|postinstall|prepare|prepublish)"\s*:/;

export class DependencyAnalyzer implements LanguageAnalyzer {
  readonly id = 'dependency-manifest';

  supports(filePath: string): boolean {
    return matchAnyGlob(filePath, DEPENDENCY_MANIFEST_GLOBS);
  }

  analyze(file: ParsedFileDiff): StructuralSignal[] {
    const signals: StructuralSignal[] = [];
    const isPackageJson = normalizeRepoPath(file.filePath)
      .toLowerCase()
      .endsWith('package.json');

    let flaggedLifecycle = false;
    let firstChangedHunkIndex = 0;

    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      const hunk = file.hunks[hunkIndex];
      if (hunk === undefined) {
        continue;
      }

      if (isPackageJson) {
        for (const line of hunk.lines) {
          if (line.type === 'add') {
            const match = LIFECYCLE_SCRIPT_RE.exec(line.content);
            if (match !== null) {
              const hookName = match[1] ?? 'postinstall';
              flaggedLifecycle = true;
              signals.push({
                ruleId: 'struct-dep-lifecycle-script',
                category: 'dependency',
                severity: 'high',
                filePath: file.filePath,
                summary: `npm lifecycle install hook ("${hookName}") added or modified in package.json.`,
                hunkIndex,
                matchedSymbol: hookName,
              });
              break;
            }
          }
        }
      }
    }

    if (!flaggedLifecycle && (file.additions > 0 || file.deletions > 0)) {
      signals.push({
        ruleId: 'struct-dep-update',
        category: 'dependency',
        severity: 'medium',
        filePath: file.filePath,
        summary: `Dependency manifest or lockfile updated (${file.filePath}).`,
        hunkIndex: firstChangedHunkIndex,
      });
    }

    return signals;
  }
}

// ============================================================================
// 5. Infrastructure, CI Workflow, Container & Sandbox Config Analyzer
// ============================================================================

const INFRA_SANDBOX_GLOBS: readonly string[] = [
  '.github/workflows/**',
  '**/.github/workflows/**',
  '**/Dockerfile*',
  'Dockerfile*',
  '**/docker-compose*.yml',
  '**/docker-compose*.yaml',
  'docker-compose*.yml',
  'docker-compose*.yaml',
  '**/*.tf',
  '**/*.tfvars',
  '**/k8s/**',
  '**/helm/**',
  '**/.gitlab-ci.yml',
  '.gitlab-ci.yml',
  '**/sandbox/**',
];

const PRIVILEGED_INFRA_PATTERNS: ReadonlyArray<{
  re: RegExp;
  label: string;
}> = [
  { re: /\bprivileged\s*:\s*true\b/i, label: 'privileged: true' },
  { re: /\b--privileged\b/, label: '--privileged' },
  { re: /^\s*USER\s+root\b/i, label: 'USER root' },
  { re: /\bpull_request_target\b/, label: 'pull_request_target' },
  { re: /\bpermissions\s*:\s*write-all\b/i, label: 'permissions: write-all' },
  {
    re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i,
    label: 'remote shell pipe (curl/wget | sh)',
  },
  { re: /\b--no-sandbox\b/, label: '--no-sandbox' },
  { re: /\bhostNetwork\s*:\s*true\b/, label: 'hostNetwork: true' },
  { re: /\bhostPID\s*:\s*true\b/, label: 'hostPID: true' },
  { re: /\bSYS_ADMIN\b/, label: 'CAP_SYS_ADMIN' },
];

export class InfraSandboxAnalyzer implements LanguageAnalyzer {
  readonly id = 'infra-sandbox';

  supports(filePath: string): boolean {
    return matchAnyGlob(filePath, INFRA_SANDBOX_GLOBS);
  }

  analyze(file: ParsedFileDiff): StructuralSignal[] {
    const signals: StructuralSignal[] = [];
    let emittedPrivileged = false;

    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      const hunk = file.hunks[hunkIndex];
      if (hunk === undefined) {
        continue;
      }

      const matchedLabels: string[] = [];
      for (const line of hunk.lines) {
        if (line.type !== 'add') {
          continue;
        }
        for (const pat of PRIVILEGED_INFRA_PATTERNS) {
          if (pat.re.test(line.content)) {
            matchedLabels.push(pat.label);
          }
        }
      }

      if (matchedLabels.length > 0) {
        emittedPrivileged = true;
        const uniqueLabels = Array.from(new Set(matchedLabels));
        const firstLabel = uniqueLabels[0];
        signals.push({
          ruleId: 'struct-infra-privileged-config',
          category: 'infra-sandbox',
          severity: 'critical',
          filePath: file.filePath,
          summary: `Privileged or high-risk CI/container/sandbox configuration introduced (${uniqueLabels.join(', ')}).`,
          hunkIndex,
          ...(firstLabel !== undefined ? { matchedSymbol: firstLabel } : {}),
        });
      }
    }

    if (!emittedPrivileged && (file.additions > 0 || file.deletions > 0)) {
      signals.push({
        ruleId: 'struct-infra-config-change',
        category: 'infra-sandbox',
        severity: 'high',
        filePath: file.filePath,
        summary: `CI workflow, container, IaC, or sandbox configuration modified (${file.filePath}).`,
        hunkIndex: 0,
      });
    }

    return signals;
  }
}
