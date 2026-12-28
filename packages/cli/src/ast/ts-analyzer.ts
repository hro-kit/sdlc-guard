import ts from 'typescript';
import { matchAnyGlob, normalizeRepoPath } from '../engine/glob.js';
import type {
  DiffHunk,
  LanguageAnalyzer,
  ParsedFileDiff,
  StructuralSignal,
} from '../types.js';

const TS_JS_EXTENSIONS: readonly string[] = [
  '.d.ts',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];

const TEST_FILE_GLOBS: readonly string[] = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/__fixtures__/**',
];

const AUTH_IDENTIFIERS: ReadonlySet<string> = new Set([
  'requireauth',
  'requirerole',
  'checkpermission',
  'hasrole',
  'authorize',
  'authenticate',
  'verifytoken',
  'passport',
  'rbac',
  'timingsafeequal',
  'jwt',
]);

const AUTH_MEMBER_CALLS: ReadonlySet<string> = new Set([
  'jwt.verify',
  'jwt.sign',
  'jwt.decode',
  'crypto.timingsafeequal',
  'passport.authenticate',
  'passport.use',
]);

const DESTRUCTIVE_SQL_IN_CODE_RE =
  /\b(?:DROP\s+(?:TABLE|COLUMN|SCHEMA|DATABASE|INDEX)|TRUNCATE\s+TABLE)\b/i;

const ADDITIVE_SQL_IN_CODE_RE =
  /\b(?:ALTER\s+TABLE|CREATE\s+(?:TABLE|UNIQUE\s+INDEX|INDEX))\b/i;

const DESTRUCTIVE_ORM_CALLS: ReadonlySet<string> = new Set([
  'droptable',
  'droptableifexists',
  'dropcolumn',
  'dropcolumns',
  'dropschema',
]);

const MIGRATION_ORM_CALLS: ReadonlySet<string> = new Set([
  'createtable',
  'altertable',
  '$executerawunsafe',
  '$queryrawunsafe',
]);

function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function getScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) {
    return ts.ScriptKind.TSX;
  }
  if (lower.endsWith('.jsx')) {
    return ts.ScriptKind.JSX;
  }
  if (
    lower.endsWith('.js') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs')
  ) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  if (modifiers === undefined) {
    return false;
  }
  return modifiers.some((m) => m.kind === kind);
}

function formatParametersSignature(
  params: readonly ts.ParameterDeclaration[],
  sf: ts.SourceFile
): string {
  return params
    .map((p) => {
      const rest = p.dotDotDotToken !== undefined ? '...' : '';
      const optional =
        p.questionToken !== undefined || p.initializer !== undefined ? '?' : '';
      const typeStr =
        p.type !== undefined ? normalizeWhitespace(p.type.getText(sf)) : 'any';
      return `${rest}${optional}:${typeStr}`;
    })
    .join(',');
}

/**
 * Extracts a map of exported symbol name -> normalized structural signature
 * from an in-memory TypeScript SourceFile parsed from a diff hunk.
 */
function extractExportedSignatures(sf: ts.SourceFile): Map<string, string> {
  const exportsMap = new Map<string, string>();

  for (const stmt of sf.statements) {
    const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (isExported && ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? 'default' : '<anon-fn>');
      const paramsSig = formatParametersSignature(stmt.parameters, sf);
      const retSig =
        stmt.type !== undefined
          ? normalizeWhitespace(stmt.type.getText(sf))
          : 'inferred';
      exportsMap.set(name, `fn(${paramsSig})=>${retSig}`);
      continue;
    }

    if (isExported && ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? 'default' : '<anon-class>');
      const publicMembers: string[] = [];
      for (const member of stmt.members) {
        if (
          hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
          hasModifier(member, ts.SyntaxKind.ProtectedKeyword)
        ) {
          continue;
        }
        if (ts.isMethodDeclaration(member) && member.name !== undefined) {
          const mName = normalizeWhitespace(member.name.getText(sf));
          const pSig = formatParametersSignature(member.parameters, sf);
          const rSig =
            member.type !== undefined
              ? normalizeWhitespace(member.type.getText(sf))
              : 'inferred';
          publicMembers.push(`method:${mName}(${pSig})=>${rSig}`);
        } else if (
          ts.isPropertyDeclaration(member) &&
          member.name !== undefined
        ) {
          const pName = normalizeWhitespace(member.name.getText(sf));
          const opt = member.questionToken !== undefined ? '?' : '';
          const tSig =
            member.type !== undefined
              ? normalizeWhitespace(member.type.getText(sf))
              : 'inferred';
          publicMembers.push(`prop:${pName}${opt}:${tSig}`);
        } else if (ts.isConstructorDeclaration(member)) {
          const pSig = formatParametersSignature(member.parameters, sf);
          publicMembers.push(`ctor(${pSig})`);
        }
      }
      exportsMap.set(name, `class{${publicMembers.join(';')}}`);
      continue;
    }

    if (isExported && ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text;
      const members = stmt.members.map((m) =>
        normalizeWhitespace(m.getText(sf))
      );
      exportsMap.set(name, `interface{${members.join(';')}}`);
      continue;
    }

    if (isExported && ts.isTypeAliasDeclaration(stmt)) {
      const name = stmt.name.text;
      exportsMap.set(
        name,
        `type=${normalizeWhitespace(stmt.type.getText(sf))}`
      );
      continue;
    }

    if (isExported && ts.isEnumDeclaration(stmt)) {
      const name = stmt.name.text;
      const members = stmt.members.map((m) =>
        normalizeWhitespace(m.getText(sf))
      );
      exportsMap.set(name, `enum{${members.join(',')}}`);
      continue;
    }

    if (isExported && ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const name = normalizeWhitespace(decl.name.getText(sf));
        let sig = 'var';
        if (decl.type !== undefined) {
          sig = `var:${normalizeWhitespace(decl.type.getText(sf))}`;
        } else if (
          decl.initializer !== undefined &&
          (ts.isArrowFunction(decl.initializer) ||
            ts.isFunctionExpression(decl.initializer))
        ) {
          const pSig = formatParametersSignature(
            decl.initializer.parameters,
            sf
          );
          const rSig =
            decl.initializer.type !== undefined
              ? normalizeWhitespace(decl.initializer.type.getText(sf))
              : 'inferred';
          sig = `fnvar(${pSig})=>${rSig}`;
        }
        exportsMap.set(name, sig);
      }
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      const modSpec =
        stmt.moduleSpecifier !== undefined
          ? normalizeWhitespace(stmt.moduleSpecifier.getText(sf))
          : '';
      if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const exportedName = el.name.text;
          const localName = el.propertyName?.text ?? exportedName;
          exportsMap.set(exportedName, `reexport:${localName}@${modSpec}`);
        }
      } else {
        exportsMap.set(`*:${modSpec}`, `export-star@${modSpec}`);
      }
      continue;
    }

    if (ts.isExportAssignment(stmt)) {
      exportsMap.set(
        'default',
        `export-assign:${normalizeWhitespace(stmt.expression.getText(sf))}`
      );
      continue;
    }

    // CommonJS `module.exports = ...` or `exports.foo = ...`
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const leftText = normalizeWhitespace(stmt.expression.left.getText(sf));
      if (leftText === 'module.exports') {
        exportsMap.set('module.exports', 'cjs-default');
      } else if (leftText.startsWith('exports.')) {
        exportsMap.set(leftText.slice('exports.'.length), 'cjs-named');
      } else if (leftText.startsWith('module.exports.')) {
        exportsMap.set(leftText.slice('module.exports.'.length), 'cjs-named');
      }
    }
  }

  return exportsMap;
}

function getPropertyNameText(
  nameNode: ts.PropertyName,
  sf: ts.SourceFile
): string {
  if (
    ts.isIdentifier(nameNode) ||
    ts.isStringLiteral(nameNode) ||
    ts.isNumericLiteral(nameNode)
  ) {
    return nameNode.text;
  }
  return nameNode.getText(sf);
}

const TLS_ENV_VAR = 'NODE_TLS_REJECT_UNAUTHORIZED';

function isExplicitlyEnablingTls(valText: string): boolean {
  return (
    valText === "'1'" ||
    valText === '"1"' ||
    valText === '1' ||
    valText === 'true' ||
    valText === "'true'" ||
    valText === '"true"'
  );
}

function isTlsEnvTarget(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) {
    return expr.text === TLS_ENV_VAR;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === TLS_ENV_VAR;
  }
  if (ts.isElementAccessExpression(expr)) {
    return (
      (ts.isStringLiteral(expr.argumentExpression) ||
        ts.isNoSubstitutionTemplateLiteral(expr.argumentExpression)) &&
      expr.argumentExpression.text === TLS_ENV_VAR
    );
  }
  return false;
}

function countWeakeningConstructs(sf: ts.SourceFile): string[] {
  const findings: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const propName = getPropertyNameText(node.name, sf);
      const valText = normalizeWhitespace(node.initializer.getText(sf));

      if (propName === 'rejectUnauthorized' && valText === 'false') {
        findings.push('rejectUnauthorized: false');
      }
      if (
        propName === 'algorithm' &&
        (valText === "'none'" || valText === '"none"')
      ) {
        findings.push("algorithm: 'none'");
      }
      if (
        propName === 'algorithms' &&
        (valText.includes("'none'") || valText.includes('"none"'))
      ) {
        findings.push("algorithms: ['none']");
      }
      if (propName === 'dangerouslySetInnerHTML') {
        findings.push('dangerouslySetInnerHTML');
      }
      if (propName === TLS_ENV_VAR && !isExplicitlyEnablingTls(valText)) {
        findings.push(TLS_ENV_VAR);
      }
    }

    if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);
      if (attrName === 'dangerouslySetInnerHTML') {
        findings.push('dangerouslySetInnerHTML');
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      let hasWildcardOrigin = false;
      let hasCredentialsTrue = false;
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) {
          continue;
        }
        const pName = getPropertyNameText(prop.name, sf).toLowerCase();
        const pVal = normalizeWhitespace(prop.initializer.getText(sf));
        if (
          (pName === 'origin' || pName === 'access-control-allow-origin') &&
          (pVal === "'*'" || pVal === '"*"')
        ) {
          hasWildcardOrigin = true;
        }
        if (
          (pName === 'credentials' ||
            pName === 'access-control-allow-credentials') &&
          (pVal === 'true' || pVal === "'true'" || pVal === '"true"')
        ) {
          hasCredentialsTrue = true;
        }
      }
      if (hasWildcardOrigin && hasCredentialsTrue) {
        findings.push('wildcard CORS origin with credentials');
      }
    }

    if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'eval'
      ) {
        findings.push('eval()');
      }
    }

    if (ts.isNewExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Function'
      ) {
        findings.push('new Function()');
      }
    }

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isTlsEnvTarget(node.left)
    ) {
      const valText = normalizeWhitespace(node.right.getText(sf));
      if (!isExplicitlyEnablingTls(valText)) {
        findings.push(TLS_ENV_VAR);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

function scanChangedAstSignals(sf: ts.SourceFile): {
  authSymbols: Set<string>;
  hasDestructiveDdl: boolean;
  hasMigrationDdl: boolean;
} {
  const authSymbols = new Set<string>();
  let hasDestructiveDdl = false;
  let hasMigrationDdl = false;

  const checkSqlText = (text: string): void => {
    if (DESTRUCTIVE_SQL_IN_CODE_RE.test(text)) {
      hasDestructiveDdl = true;
    } else if (ADDITIVE_SQL_IN_CODE_RE.test(text)) {
      hasMigrationDdl = true;
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const lower = node.text.toLowerCase();
      if (AUTH_IDENTIFIERS.has(lower)) {
        authSymbols.add(node.text);
      }
    }

    if (ts.isPropertyAccessExpression(node)) {
      const exprText = normalizeWhitespace(node.getText(sf)).toLowerCase();
      if (AUTH_MEMBER_CALLS.has(exprText)) {
        authSymbols.add(normalizeWhitespace(node.getText(sf)));
      }
      const memberLower = node.name.text.toLowerCase();
      if (AUTH_IDENTIFIERS.has(memberLower)) {
        authSymbols.add(node.name.text);
      }
      if (DESTRUCTIVE_ORM_CALLS.has(memberLower)) {
        hasDestructiveDdl = true;
      } else if (
        MIGRATION_ORM_CALLS.has(memberLower) ||
        exprText === 'knex.schema' ||
        exprText.startsWith('knex.schema.')
      ) {
        hasMigrationDdl = true;
      }
    }

    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node)
    ) {
      checkSqlText(node.text);
    }

    if (ts.isTemplateExpression(node)) {
      const combined = [
        node.head.text,
        ...node.templateSpans.map((s) => s.literal.text),
      ].join(' ');
      checkSqlText(combined);
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { authSymbols, hasDestructiveDdl, hasMigrationDdl };
}

/**
 * In-memory TypeScript/JavaScript syntactic AST analyzer powered by `ts.createSourceFile`.
 * Operates strictly on reconstructed diff hunks without reading source files from disk.
 */
export class TypeScriptAstAnalyzer implements LanguageAnalyzer {
  readonly id = 'typescript-ast';

  supports(filePath: string): boolean {
    const normalized = normalizeRepoPath(filePath).toLowerCase();
    return TS_JS_EXTENSIONS.some((ext) => normalized.endsWith(ext));
  }

  analyze(file: ParsedFileDiff): StructuralSignal[] {
    const signals: StructuralSignal[] = [];
    const scriptKind = getScriptKind(file.filePath);
    const isTest = matchAnyGlob(file.filePath, TEST_FILE_GLOBS);

    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      const hunk = file.hunks[hunkIndex];
      if (hunk === undefined) {
        continue;
      }
      this.analyzeHunk(file, hunk, hunkIndex, scriptKind, isTest, signals);
    }

    return signals;
  }

  private analyzeHunk(
    file: ParsedFileDiff,
    hunk: DiffHunk,
    hunkIndex: number,
    scriptKind: ts.ScriptKind,
    isTest: boolean,
    signals: StructuralSignal[]
  ): void {
    const addedContextLines: string[] = [];
    const removedContextLines: string[] = [];
    const onlyAddedLines: string[] = [];
    const onlyRemovedLines: string[] = [];

    for (const line of hunk.lines) {
      if (line.type === 'add') {
        addedContextLines.push(line.content);
        onlyAddedLines.push(line.content);
      } else if (line.type === 'del') {
        removedContextLines.push(line.content);
        onlyRemovedLines.push(line.content);
      } else {
        addedContextLines.push(line.content);
        removedContextLines.push(line.content);
      }
    }

    const addedSf = ts.createSourceFile(
      file.filePath,
      addedContextLines.join('\n'),
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );
    const removedSf = ts.createSourceFile(
      file.filePath,
      removedContextLines.join('\n'),
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );

    // 1. Public API exported contract inspection (skip unit/spec test files)
    if (!isTest) {
      const removedExports = extractExportedSignatures(removedSf);
      const addedExports = extractExportedSignatures(addedSf);

      const brokenSymbols: string[] = [];
      for (const [sym, oldSig] of removedExports.entries()) {
        const newSig = addedExports.get(sym);
        if (newSig === undefined || newSig !== oldSig) {
          brokenSymbols.push(sym);
        }
      }

      // Also catch member removals when hunk starts inside an exported interface/type/class block
      if (
        brokenSymbols.length === 0 &&
        onlyRemovedLines.length > 0 &&
        /\bexport\s+(?:interface|type|enum|class)\s+([A-Za-z0-9_$]+)/.test(
          hunk.header
        )
      ) {
        const headerMatch =
          /\bexport\s+(?:interface|type|enum|class)\s+([A-Za-z0-9_$]+)/.exec(
            hunk.header
          );
        const containerSym = headerMatch?.[1];
        if (containerSym !== undefined) {
          brokenSymbols.push(containerSym);
        }
      }

      if (brokenSymbols.length > 0) {
        const firstSym = brokenSymbols[0];
        signals.push({
          ruleId: 'ast-ts-public-api-breaking',
          category: 'public-api',
          severity: 'high',
          filePath: file.filePath,
          summary: `Exported TypeScript/JavaScript API contract removed or modified (${brokenSymbols.slice(0, 4).join(', ')}).`,
          hunkIndex,
          ...(firstSym !== undefined ? { matchedSymbol: firstSym } : {}),
        });
      } else {
        const newSymbols: string[] = [];
        for (const sym of addedExports.keys()) {
          if (!removedExports.has(sym)) {
            newSymbols.push(sym);
          }
        }
        if (newSymbols.length > 0) {
          const firstNew = newSymbols[0];
          signals.push({
            ruleId: 'ast-ts-public-api-change',
            category: 'public-api',
            severity: 'medium',
            filePath: file.filePath,
            summary: `New exported TypeScript/JavaScript symbol(s) added (${newSymbols.slice(0, 4).join(', ')}).`,
            hunkIndex,
            ...(firstNew !== undefined ? { matchedSymbol: firstNew } : {}),
          });
        }
      }
    }

    // 2. Security-weakening AST construct detection (only when newly introduced)
    if (onlyAddedLines.length > 0) {
      const addedWeak = countWeakeningConstructs(addedSf);
      const removedWeak = countWeakeningConstructs(removedSf);
      if (addedWeak.length > removedWeak.length) {
        const uniqueWeak = Array.from(new Set(addedWeak));
        const firstWeak = uniqueWeak[0];
        signals.push({
          ruleId: 'ast-ts-security-weakening',
          category: 'auth-security',
          severity: 'critical',
          filePath: file.filePath,
          summary: `Security-weakening construct introduced in AST (${uniqueWeak.slice(0, 3).join(', ')}).`,
          hunkIndex,
          ...(firstWeak !== undefined ? { matchedSymbol: firstWeak } : {}),
        });
      }
    }

    // 3. Auth/RBAC logic and embedded SQL/ORM DDL in changed AST lines (comments ignored by TS parser)
    if (onlyAddedLines.length > 0 || onlyRemovedLines.length > 0) {
      const changedSf = ts.createSourceFile(
        file.filePath,
        [...onlyAddedLines, ...onlyRemovedLines].join('\n'),
        ts.ScriptTarget.Latest,
        true,
        scriptKind
      );
      const { authSymbols, hasDestructiveDdl, hasMigrationDdl } =
        scanChangedAstSignals(changedSf);

      if (authSymbols.size > 0) {
        const symList = Array.from(authSymbols);
        const firstAuth = symList[0];
        signals.push({
          ruleId: 'ast-ts-auth-logic',
          category: 'auth-security',
          severity: 'high',
          filePath: file.filePath,
          summary: `Authentication, RBAC, or token verification logic modified (${symList.slice(0, 4).join(', ')}).`,
          hunkIndex,
          ...(firstAuth !== undefined ? { matchedSymbol: firstAuth } : {}),
        });
      }

      if (!isTest) {
        if (hasDestructiveDdl) {
          signals.push({
            ruleId: 'ast-ts-db-destructive-ddl',
            category: 'db-migration',
            severity: 'critical',
            filePath: file.filePath,
            summary:
              'Destructive database DDL or table/column drop detected in code.',
            hunkIndex,
          });
        } else if (hasMigrationDdl) {
          signals.push({
            ruleId: 'ast-ts-db-migration-ddl',
            category: 'db-migration',
            severity: 'high',
            filePath: file.filePath,
            summary: 'Database schema DDL or raw migration query detected in code.',
            hunkIndex,
          });
        }
      }
    }
  }
}
