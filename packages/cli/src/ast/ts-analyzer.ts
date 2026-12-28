import ts from 'typescript';
import { isTestFilePath, normalizeRepoPath } from '../engine/glob.js';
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

const STATEMENT_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'default',
  'return',
  'throw',
  'try',
  'catch',
  'finally',
  'const',
  'let',
  'var',
  'function',
  'class',
  'new',
  'await',
  'yield',
  'delete',
  'typeof',
  'void',
  'break',
  'continue',
  'import',
  'export',
  'in',
  'instanceof',
]);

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

interface ParamInfo {
  readonly rest: boolean;
  readonly optional: boolean;
  readonly typeText: string;
}

interface CallableSignature {
  readonly params: readonly ParamInfo[];
  readonly returnType: string;
}

type ObjectTypeMember =
  | {
      readonly kind: 'prop';
      readonly name: string;
      readonly optional: boolean;
      readonly readonly: boolean;
      readonly typeText: string;
    }
  | {
      readonly kind: 'method';
      readonly name: string;
      readonly optional: boolean;
      readonly sig: CallableSignature;
    }
  | {
      readonly kind: 'other';
      readonly raw: string;
    };

type ClassMember =
  | {
      readonly kind: 'prop';
      readonly name: string;
      readonly optional: boolean;
      readonly readonly: boolean;
      readonly isStatic: boolean;
      readonly isAbstract: boolean;
      readonly typeText: string;
    }
  | {
      readonly kind: 'method';
      readonly name: string;
      readonly optional: boolean;
      readonly isStatic: boolean;
      readonly isAbstract: boolean;
      readonly sig: CallableSignature;
    }
  | {
      readonly kind: 'ctor';
      readonly sig: CallableSignature;
    }
  | {
      readonly kind: 'accessor';
      readonly name: string;
      readonly isStatic: boolean;
      readonly raw: string;
    };

type ExportedSymbol =
  | { readonly kind: 'function'; readonly sig: CallableSignature }
  | {
      readonly kind: 'class';
      readonly isAbstract: boolean;
      readonly members: Map<string, ClassMember>;
    }
  | {
      readonly kind: 'interface';
      readonly members: Map<string, ObjectTypeMember>;
    }
  | {
      readonly kind: 'object-type';
      readonly members: Map<string, ObjectTypeMember>;
    }
  | {
      readonly kind: 'enum';
      readonly members: Map<string, string>;
    }
  | { readonly kind: 'raw'; readonly signature: string };

type CompatibilityResult = 'identical' | 'additive' | 'breaking';

function stripOuterParens(input: string): string {
  let trimmed = input.trim();
  while (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    let depth = 0;
    let inQuote: string | undefined;
    let wrapsEntire = true;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inQuote !== undefined) {
        if (ch === '\\') {
          i++;
        } else if (ch === inQuote) {
          inQuote = undefined;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        inQuote = ch;
        continue;
      }
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0 && i < trimmed.length - 1) {
          wrapsEntire = false;
          break;
        }
      }
    }
    if (!wrapsEntire) {
      break;
    }
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitTopLevelUnion(typeText: string): string[] {
  const cleaned = stripOuterParens(normalizeWhitespace(typeText));
  const parts: string[] = [];
  let parenDepth = 0;
  let angleDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inQuote: string | undefined;
  let start = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuote !== undefined) {
      if (ch === '\\') {
        i++;
      } else if (ch === inQuote) {
        inQuote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '<') angleDepth++;
    else if (ch === '>' && cleaned[i - 1] !== '=' && angleDepth > 0) angleDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (
      ch === '|' &&
      parenDepth === 0 &&
      angleDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      const seg = cleaned.slice(start, i).trim();
      if (seg.length > 0) {
        parts.push(seg);
      }
      start = i + 1;
    }
  }

  const tail = cleaned.slice(start).trim();
  if (tail.length > 0) {
    parts.push(tail);
  }

  if (parts.length <= 1) {
    return parts;
  }

  const flattened: string[] = [];
  for (const part of parts) {
    const unwrapped = stripOuterParens(part);
    if (unwrapped !== part) {
      flattened.push(...splitTopLevelUnion(unwrapped));
    } else {
      flattened.push(unwrapped);
    }
  }
  return flattened;
}

function unwrapPromiseInner(typeText: string): string | undefined {
  const cleaned = stripOuterParens(normalizeWhitespace(typeText));
  if (!cleaned.startsWith('Promise<') || !cleaned.endsWith('>')) {
    return undefined;
  }
  let angleDepth = 0;
  let inQuote: string | undefined;
  for (let i = 'Promise'.length; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuote !== undefined) {
      if (ch === '\\') {
        i++;
      } else if (ch === inQuote) {
        inQuote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === '<') {
      angleDepth++;
    } else if (ch === '>' && cleaned[i - 1] !== '=') {
      angleDepth--;
      if (angleDepth === 0) {
        if (i === cleaned.length - 1) {
          return cleaned.slice('Promise<'.length, -1).trim();
        }
        return undefined;
      }
    }
  }
  return undefined;
}

function isParamTypeBackwardsCompatible(
  oldType: string,
  newType: string
): boolean {
  if (oldType === newType) {
    return true;
  }
  if (newType === 'any' || newType === 'unknown') {
    return true;
  }
  const oldBranches = splitTopLevelUnion(oldType);
  const newBranches = new Set(splitTopLevelUnion(newType));
  return oldBranches.length > 0 && oldBranches.every((b) => newBranches.has(b));
}

function isReturnTypeBackwardsCompatible(
  oldRet: string,
  newRet: string,
  mode: 'concrete' | 'interface'
): boolean {
  if (oldRet === newRet) {
    return true;
  }
  if (mode === 'concrete') {
    if (oldRet === 'void') {
      return true;
    }
    if (oldRet === 'Promise<void>' && unwrapPromiseInner(newRet) !== undefined) {
      return true;
    }
    return false;
  }
  // Interface methods must preserve compatibility for both callers and implementers
  if (oldRet === 'void') {
    return splitTopLevelUnion(newRet).includes('void');
  }
  if (oldRet === 'Promise<void>') {
    const newInner = unwrapPromiseInner(newRet);
    return newInner !== undefined && splitTopLevelUnion(newInner).includes('void');
  }
  return false;
}

function compareCallableSignatures(
  oldSig: CallableSignature,
  newSig: CallableSignature,
  mode: 'concrete' | 'interface'
): CompatibilityResult {
  if (newSig.params.length < oldSig.params.length) {
    return 'breaking';
  }
  let changed = false;

  for (let i = 0; i < oldSig.params.length; i++) {
    const oldP = oldSig.params[i];
    const newP = newSig.params[i];
    if (oldP === undefined || newP === undefined) {
      return 'breaking';
    }
    if (oldP.rest !== newP.rest) {
      return 'breaking';
    }
    if (oldP.optional && !newP.optional) {
      return 'breaking';
    }
    if (!oldP.optional && newP.optional) {
      changed = true;
    }
    if (!isParamTypeBackwardsCompatible(oldP.typeText, newP.typeText)) {
      return 'breaking';
    }
    if (oldP.typeText !== newP.typeText) {
      changed = true;
    }
  }

  for (let i = oldSig.params.length; i < newSig.params.length; i++) {
    const extraP = newSig.params[i];
    if (extraP === undefined || (!extraP.optional && !extraP.rest)) {
      return 'breaking';
    }
    changed = true;
  }

  if (oldSig.returnType !== newSig.returnType) {
    if (!isReturnTypeBackwardsCompatible(oldSig.returnType, newSig.returnType, mode)) {
      return 'breaking';
    }
    changed = true;
  }

  return changed ? 'additive' : 'identical';
}

function compareObjectTypeMembers(
  oldMembers: Map<string, ObjectTypeMember>,
  newMembers: Map<string, ObjectTypeMember>
): CompatibilityResult {
  let changed = false;

  for (const [key, oldM] of oldMembers.entries()) {
    const newM = newMembers.get(key);
    if (newM === undefined || newM.kind !== oldM.kind) {
      return 'breaking';
    }
    if (oldM.kind === 'prop' && newM.kind === 'prop') {
      if (
        oldM.optional !== newM.optional ||
        oldM.readonly !== newM.readonly ||
        oldM.typeText !== newM.typeText
      ) {
        return 'breaking';
      }
    } else if (oldM.kind === 'method' && newM.kind === 'method') {
      if (oldM.optional !== newM.optional) {
        return 'breaking';
      }
      const cmp = compareCallableSignatures(oldM.sig, newM.sig, 'interface');
      if (cmp === 'breaking') {
        return 'breaking';
      }
      if (cmp === 'additive') {
        changed = true;
      }
    } else if (oldM.kind === 'other' && newM.kind === 'other') {
      if (oldM.raw !== newM.raw) {
        return 'breaking';
      }
    }
  }

  for (const [key, newM] of newMembers.entries()) {
    if (oldMembers.has(key)) {
      continue;
    }
    if ((newM.kind === 'prop' || newM.kind === 'method') && newM.optional) {
      changed = true;
    } else {
      return 'breaking';
    }
  }

  return changed ? 'additive' : 'identical';
}

function compareClassMembers(
  oldMembers: Map<string, ClassMember>,
  newMembers: Map<string, ClassMember>
): CompatibilityResult {
  let changed = false;

  for (const [key, oldM] of oldMembers.entries()) {
    const newM = newMembers.get(key);
    if (newM === undefined || newM.kind !== oldM.kind) {
      return 'breaking';
    }
    if (oldM.kind === 'ctor' && newM.kind === 'ctor') {
      const cmp = compareCallableSignatures(oldM.sig, newM.sig, 'concrete');
      if (cmp === 'breaking') {
        return 'breaking';
      }
      if (cmp === 'additive') {
        changed = true;
      }
    } else if (oldM.kind === 'method' && newM.kind === 'method') {
      if (
        oldM.isStatic !== newM.isStatic ||
        oldM.isAbstract !== newM.isAbstract ||
        oldM.optional !== newM.optional
      ) {
        return 'breaking';
      }
      const cmp = compareCallableSignatures(oldM.sig, newM.sig, 'concrete');
      if (cmp === 'breaking') {
        return 'breaking';
      }
      if (cmp === 'additive') {
        changed = true;
      }
    } else if (oldM.kind === 'prop' && newM.kind === 'prop') {
      if (
        oldM.isStatic !== newM.isStatic ||
        oldM.isAbstract !== newM.isAbstract ||
        oldM.optional !== newM.optional ||
        oldM.readonly !== newM.readonly ||
        oldM.typeText !== newM.typeText
      ) {
        return 'breaking';
      }
    } else if (oldM.kind === 'accessor' && newM.kind === 'accessor') {
      if (oldM.raw !== newM.raw) {
        return 'breaking';
      }
    }
  }

  for (const [key, newM] of newMembers.entries()) {
    if (oldMembers.has(key)) {
      continue;
    }
    if (newM.kind === 'ctor') {
      const allOptionalOrRest = newM.sig.params.every(
        (p) => p.optional || p.rest
      );
      if (!allOptionalOrRest) {
        return 'breaking';
      }
      changed = true;
    } else if (
      (newM.kind === 'prop' || newM.kind === 'method') &&
      newM.isAbstract
    ) {
      return 'breaking';
    } else {
      changed = true;
    }
  }

  return changed ? 'additive' : 'identical';
}

function compareEnumMembers(
  oldMembers: Map<string, string>,
  newMembers: Map<string, string>
): CompatibilityResult {
  let changed = false;
  for (const [name, oldVal] of oldMembers.entries()) {
    const newVal = newMembers.get(name);
    if (newVal === undefined || newVal !== oldVal) {
      return 'breaking';
    }
  }
  for (const name of newMembers.keys()) {
    if (!oldMembers.has(name)) {
      changed = true;
    }
  }
  return changed ? 'additive' : 'identical';
}

function compareExportedSymbols(
  oldSym: ExportedSymbol,
  newSym: ExportedSymbol
): CompatibilityResult {
  if (oldSym.kind !== newSym.kind) {
    return 'breaking';
  }
  switch (oldSym.kind) {
    case 'function':
      return compareCallableSignatures(
        oldSym.sig,
        (newSym as Extract<ExportedSymbol, { kind: 'function' }>).sig,
        'concrete'
      );
    case 'interface':
      return compareObjectTypeMembers(
        oldSym.members,
        (newSym as Extract<ExportedSymbol, { kind: 'interface' }>).members
      );
    case 'object-type':
      return compareObjectTypeMembers(
        oldSym.members,
        (newSym as Extract<ExportedSymbol, { kind: 'object-type' }>).members
      );
    case 'class': {
      const nextCls = newSym as Extract<ExportedSymbol, { kind: 'class' }>;
      if (!oldSym.isAbstract && nextCls.isAbstract) {
        return 'breaking';
      }
      return compareClassMembers(oldSym.members, nextCls.members);
    }
    case 'enum':
      return compareEnumMembers(
        oldSym.members,
        (newSym as Extract<ExportedSymbol, { kind: 'enum' }>).members
      );
    case 'raw':
      return oldSym.signature ===
        (newSym as Extract<ExportedSymbol, { kind: 'raw' }>).signature
        ? 'identical'
        : 'breaking';
  }
}

function extractCallableSignature(
  params: readonly ts.ParameterDeclaration[],
  returnTypeNode: ts.TypeNode | undefined,
  sf: ts.SourceFile
): CallableSignature {
  return {
    params: params.map((p) => ({
      rest: p.dotDotDotToken !== undefined,
      optional: p.questionToken !== undefined || p.initializer !== undefined,
      typeText:
        p.type !== undefined ? normalizeWhitespace(p.type.getText(sf)) : 'any',
    })),
    returnType:
      returnTypeNode !== undefined
        ? normalizeWhitespace(returnTypeNode.getText(sf))
        : 'inferred',
  };
}

function extractObjectTypeMembers(
  members: readonly ts.TypeElement[],
  sf: ts.SourceFile
): Map<string, ObjectTypeMember> {
  const map = new Map<string, ObjectTypeMember>();
  let otherIdx = 0;

  for (const member of members) {
    if (ts.isPropertySignature(member) && member.name !== undefined) {
      const name = getPropertyNameText(member.name, sf);
      map.set(`prop:${name}`, {
        kind: 'prop',
        name,
        optional: member.questionToken !== undefined,
        readonly: hasModifier(member, ts.SyntaxKind.ReadonlyKeyword),
        typeText:
          member.type !== undefined
            ? normalizeWhitespace(member.type.getText(sf))
            : 'any',
      });
    } else if (ts.isMethodSignature(member) && member.name !== undefined) {
      const name = getPropertyNameText(member.name, sf);
      map.set(`method:${name}`, {
        kind: 'method',
        name,
        optional: member.questionToken !== undefined,
        sig: extractCallableSignature(member.parameters, member.type, sf),
      });
    } else {
      const raw = normalizeWhitespace(member.getText(sf));
      map.set(`other:${otherIdx++}:${raw}`, { kind: 'other', raw });
    }
  }

  return map;
}

function getLineTextAtPosition(sf: ts.SourceFile, pos: number): string {
  const text = sf.text;
  let start = pos;
  while (start > 0 && text[start - 1] !== '\n') {
    start--;
  }
  let end = pos;
  while (end < text.length && text[end] !== '\n') {
    end++;
  }
  return text.slice(start, end);
}

const VALID_CLASS_MEMBER_PREFIX_RE =
  /^(?:(?:public|static|readonly|abstract|override|declare|async|get|set)\s+)*$/;

function isPlausibleFragmentClassMember(
  member: ts.ClassElement,
  sf: ts.SourceFile
): boolean {
  const startPos = member.getStart(sf);
  const startLine = getLineTextAtPosition(sf, startPos).trim();
  const fullText = member.getText(sf).trim();

  if (fullText.length === 0 || fullText.endsWith(',')) {
    return false;
  }

  // Reject lines starting with JS control-flow/statement syntax or member calls
  const firstTokenMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(startLine);
  const firstWord = firstTokenMatch?.[1];
  if (
    startLine.startsWith('.') ||
    startLine.startsWith('this.') ||
    (firstWord !== undefined && STATEMENT_KEYWORDS.has(firstWord))
  ) {
    return false;
  }

  if (ts.isConstructorDeclaration(member)) {
    return /^(?:public\s+)?constructor\s*\(/.test(startLine);
  }

  if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
    return /^(?:(?:public|static|abstract|override)\s+)*(?:get|set)\s+/.test(
      startLine
    );
  }

  if (ts.isMethodDeclaration(member)) {
    if (member.name === undefined) {
      return false;
    }
    const nameText = getPropertyNameText(member.name, sf);
    if (STATEMENT_KEYWORDS.has(nameText)) {
      return false;
    }
    if (member.body === undefined && !fullText.endsWith(';')) {
      return false;
    }
    const nameIdx = startLine.indexOf(nameText);
    if (nameIdx === -1) {
      return false;
    }
    const prefix = startLine.slice(0, nameIdx);
    return VALID_CLASS_MEMBER_PREFIX_RE.test(prefix);
  }

  if (ts.isPropertyDeclaration(member)) {
    if (member.name === undefined) {
      return false;
    }
    const nameText = getPropertyNameText(member.name, sf);
    if (STATEMENT_KEYWORDS.has(nameText)) {
      return false;
    }
    const hasExplicitModifier =
      hasModifier(member, ts.SyntaxKind.ReadonlyKeyword) ||
      hasModifier(member, ts.SyntaxKind.PublicKeyword) ||
      hasModifier(member, ts.SyntaxKind.StaticKeyword) ||
      hasModifier(member, ts.SyntaxKind.DeclareKeyword) ||
      hasModifier(member, ts.SyntaxKind.OverrideKeyword) ||
      hasModifier(member, ts.SyntaxKind.AbstractKeyword);
    if (
      !hasExplicitModifier &&
      !((member.type !== undefined || member.initializer !== undefined) && fullText.endsWith(';'))
    ) {
      return false;
    }
    const nameIdx = startLine.indexOf(nameText);
    if (nameIdx === -1) {
      return false;
    }
    const prefix = startLine.slice(0, nameIdx);
    return VALID_CLASS_MEMBER_PREFIX_RE.test(prefix);
  }

  return false;
}

function extractClassMembers(
  stmt: ts.ClassDeclaration,
  sf: ts.SourceFile,
  strictFragmentFilter = false
): Map<string, ClassMember> {
  const members = new Map<string, ClassMember>();

  for (const member of stmt.members) {
    if (
      hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
      hasModifier(member, ts.SyntaxKind.ProtectedKeyword)
    ) {
      continue;
    }
    if (strictFragmentFilter && !isPlausibleFragmentClassMember(member, sf)) {
      continue;
    }

    const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
    const isAbstract = hasModifier(member, ts.SyntaxKind.AbstractKeyword);
    const scopePrefix = isStatic ? 'static:' : '';

    if (ts.isMethodDeclaration(member) && member.name !== undefined) {
      const mName = getPropertyNameText(member.name, sf);
      members.set(`method:${scopePrefix}${mName}`, {
        kind: 'method',
        name: mName,
        optional: member.questionToken !== undefined,
        isStatic,
        isAbstract,
        sig: extractCallableSignature(member.parameters, member.type, sf),
      });
    } else if (ts.isPropertyDeclaration(member) && member.name !== undefined) {
      const pName = getPropertyNameText(member.name, sf);
      members.set(`prop:${scopePrefix}${pName}`, {
        kind: 'prop',
        name: pName,
        optional: member.questionToken !== undefined,
        readonly: hasModifier(member, ts.SyntaxKind.ReadonlyKeyword),
        isStatic,
        isAbstract,
        typeText:
          member.type !== undefined
            ? normalizeWhitespace(member.type.getText(sf))
            : 'inferred',
      });
    } else if (ts.isConstructorDeclaration(member)) {
      members.set('ctor', {
        kind: 'ctor',
        sig: extractCallableSignature(member.parameters, undefined, sf),
      });
    } else if (
      (ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member)) &&
      member.name !== undefined
    ) {
      const accKind = ts.isGetAccessorDeclaration(member) ? 'get' : 'set';
      const aName = getPropertyNameText(member.name, sf);
      const sigPart = ts.isGetAccessorDeclaration(member)
        ? member.type !== undefined
          ? normalizeWhitespace(member.type.getText(sf))
          : 'inferred'
        : extractCallableSignature(member.parameters, undefined, sf).params
            .map((p) => `${p.optional ? '?' : ''}:${p.typeText}`)
            .join(',');
      members.set(`accessor:${scopePrefix}${accKind}:${aName}`, {
        kind: 'accessor',
        name: aName,
        isStatic,
        raw: `${scopePrefix}${accKind}:${aName}:${sigPart}`,
      });
    }
  }

  return members;
}

function extractEnumMembers(
  stmt: ts.EnumDeclaration,
  sf: ts.SourceFile
): Map<string, string> {
  const members = new Map<string, string>();
  for (const member of stmt.members) {
    const name = getPropertyNameText(member.name, sf);
    const val =
      member.initializer !== undefined
        ? normalizeWhitespace(member.initializer.getText(sf))
        : '<auto>';
    members.set(name, val);
  }
  return members;
}

/**
 * Extracts a map of exported symbol name -> structured AST descriptor
 * from an in-memory TypeScript SourceFile parsed from a diff hunk.
 */
function extractExportedSymbols(
  sf: ts.SourceFile
): Map<string, ExportedSymbol> {
  const exportsMap = new Map<string, ExportedSymbol>();

  for (const stmt of sf.statements) {
    const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (isExported && ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? 'default' : '<anon-fn>');
      exportsMap.set(name, {
        kind: 'function',
        sig: extractCallableSignature(stmt.parameters, stmt.type, sf),
      });
      continue;
    }

    if (isExported && ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? 'default' : '<anon-class>');
      exportsMap.set(name, {
        kind: 'class',
        isAbstract: hasModifier(stmt, ts.SyntaxKind.AbstractKeyword),
        members: extractClassMembers(stmt, sf),
      });
      continue;
    }

    if (isExported && ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text;
      exportsMap.set(name, {
        kind: 'interface',
        members: extractObjectTypeMembers(stmt.members, sf),
      });
      continue;
    }

    if (isExported && ts.isTypeAliasDeclaration(stmt)) {
      const name = stmt.name.text;
      if (ts.isTypeLiteralNode(stmt.type)) {
        exportsMap.set(name, {
          kind: 'object-type',
          members: extractObjectTypeMembers(stmt.type.members, sf),
        });
      } else {
        exportsMap.set(name, {
          kind: 'raw',
          signature: `type=${normalizeWhitespace(stmt.type.getText(sf))}`,
        });
      }
      continue;
    }

    if (isExported && ts.isEnumDeclaration(stmt)) {
      const name = stmt.name.text;
      exportsMap.set(name, {
        kind: 'enum',
        members: extractEnumMembers(stmt, sf),
      });
      continue;
    }

    if (isExported && ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const name = normalizeWhitespace(decl.name.getText(sf));
        if (
          decl.type === undefined &&
          decl.initializer !== undefined &&
          (ts.isArrowFunction(decl.initializer) ||
            ts.isFunctionExpression(decl.initializer))
        ) {
          exportsMap.set(name, {
            kind: 'function',
            sig: extractCallableSignature(
              decl.initializer.parameters,
              decl.initializer.type,
              sf
            ),
          });
        } else {
          const sig =
            decl.type !== undefined
              ? `var:${normalizeWhitespace(decl.type.getText(sf))}`
              : 'var';
          exportsMap.set(name, { kind: 'raw', signature: sig });
        }
      }
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      const modSpec =
        stmt.moduleSpecifier !== undefined
          ? normalizeWhitespace(stmt.moduleSpecifier.getText(sf))
          : '';
      if (
        stmt.exportClause !== undefined &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          const exportedName = el.name.text;
          const localName = el.propertyName?.text ?? exportedName;
          exportsMap.set(exportedName, {
            kind: 'raw',
            signature: `reexport:${localName}@${modSpec}`,
          });
        }
      } else {
        exportsMap.set(`*:${modSpec}`, {
          kind: 'raw',
          signature: `export-star@${modSpec}`,
        });
      }
      continue;
    }

    if (ts.isExportAssignment(stmt)) {
      exportsMap.set('default', {
        kind: 'raw',
        signature: `export-assign:${normalizeWhitespace(stmt.expression.getText(sf))}`,
      });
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
        exportsMap.set('module.exports', {
          kind: 'raw',
          signature: 'cjs-default',
        });
      } else if (leftText.startsWith('exports.')) {
        exportsMap.set(leftText.slice('exports.'.length), {
          kind: 'raw',
          signature: 'cjs-named',
        });
      } else if (leftText.startsWith('module.exports.')) {
        exportsMap.set(leftText.slice('module.exports.'.length), {
          kind: 'raw',
          signature: 'cjs-named',
        });
      }
    }
  }

  return exportsMap;
}

/**
 * Strips any leading partial method body before the first unbalanced `}` that
 * transitions back to class-body level (only when non-brace tokens follow it).
 */
function sliceToClassBodyLevel(rawText: string): string {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    rawText
  );

  let depth = 0;
  let minDepth = 0;
  const templateBraceDepths: number[] = [];
  const candidateSliceOffsets: Array<{ offset: number; depthAfter: number }> = [];

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.TemplateHead) {
      templateBraceDepths.push(depth);
    } else if (token === ts.SyntaxKind.OpenBraceToken) {
      depth++;
    } else if (token === ts.SyntaxKind.CloseBraceToken) {
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === depth
      ) {
        const rescanned = scanner.reScanTemplateToken(false);
        if (rescanned === ts.SyntaxKind.TemplateTail) {
          templateBraceDepths.pop();
        }
      } else {
        depth--;
        if (depth < minDepth) {
          minDepth = depth;
          candidateSliceOffsets.push({
            offset: scanner.getTextPos(),
            depthAfter: depth,
          });
        }
      }
    }
    token = scanner.scan();
  }

  // Pick the deepest unbalanced `}` that still has meaningful code after it
  for (let i = candidateSliceOffsets.length - 1; i >= 0; i--) {
    const cand = candidateSliceOffsets[i];
    if (cand === undefined) {
      continue;
    }
    const remainder = rawText.slice(cand.offset);
    if (/[A-Za-z0-9_$]/.test(remainder)) {
      return remainder;
    }
  }

  return rawText;
}

function extractClassMembersFromFragment(
  lines: readonly string[],
  filePath: string,
  scriptKind: ts.ScriptKind
): Map<string, ClassMember> {
  const bodyFragment = sliceToClassBodyLevel(lines.join('\n'));
  const wrapped = `export class __Fragment {\n${bodyFragment}\n}`;
  const sf = ts.createSourceFile(
    filePath,
    wrapped,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );
  const firstStmt = sf.statements[0];
  if (firstStmt !== undefined && ts.isClassDeclaration(firstStmt)) {
    return extractClassMembers(firstStmt, sf, true);
  }
  return new Map();
}

function analyzeEnclosingContainerHunk(
  hunkHeader: string,
  filePath: string,
  scriptKind: ts.ScriptKind,
  removedContextLines: readonly string[],
  addedContextLines: readonly string[],
  onlyRemovedLines: readonly string[],
  existingExports: ReadonlySet<string>
): { symbol: string; result: CompatibilityResult } | undefined {
  const headerMatch =
    /\bexport\s+(interface|type|enum|class)\s+([A-Za-z0-9_$]+)/.exec(hunkHeader);
  if (headerMatch === null) {
    return undefined;
  }
  const containerKind = headerMatch[1];
  const containerSym = headerMatch[2];
  if (
    containerKind === undefined ||
    containerSym === undefined ||
    existingExports.has(containerSym)
  ) {
    return undefined;
  }

  if (containerKind === 'interface') {
    const oldSf = ts.createSourceFile(
      filePath,
      `export interface ${containerSym} {\n${removedContextLines.join('\n')}\n}`,
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );
    const newSf = ts.createSourceFile(
      filePath,
      `export interface ${containerSym} {\n${addedContextLines.join('\n')}\n}`,
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );
    const oldStmt = oldSf.statements[0];
    const newStmt = newSf.statements[0];
    if (
      oldStmt !== undefined &&
      newStmt !== undefined &&
      ts.isInterfaceDeclaration(oldStmt) &&
      ts.isInterfaceDeclaration(newStmt)
    ) {
      return {
        symbol: containerSym,
        result: compareObjectTypeMembers(
          extractObjectTypeMembers(oldStmt.members, oldSf),
          extractObjectTypeMembers(newStmt.members, newSf)
        ),
      };
    }
    return undefined;
  }

  if (containerKind === 'enum') {
    const oldSf = ts.createSourceFile(
      filePath,
      `export enum ${containerSym} {\n${removedContextLines.join('\n')}\n}`,
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );
    const newSf = ts.createSourceFile(
      filePath,
      `export enum ${containerSym} {\n${addedContextLines.join('\n')}\n}`,
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );
    const oldStmt = oldSf.statements[0];
    const newStmt = newSf.statements[0];
    if (
      oldStmt !== undefined &&
      newStmt !== undefined &&
      ts.isEnumDeclaration(oldStmt) &&
      ts.isEnumDeclaration(newStmt)
    ) {
      return {
        symbol: containerSym,
        result: compareEnumMembers(
          extractEnumMembers(oldStmt, oldSf),
          extractEnumMembers(newStmt, newSf)
        ),
      };
    }
    return undefined;
  }

  if (containerKind === 'type') {
    const combined = [...removedContextLines, ...addedContextLines].join('\n');
    const looksLikeObjectLiteral =
      combined.includes(':') && !/^\s*\|/m.test(combined);
    if (looksLikeObjectLiteral) {
      const oldSf = ts.createSourceFile(
        filePath,
        `export type ${containerSym} = {\n${removedContextLines.join('\n')}\n};`,
        ts.ScriptTarget.Latest,
        true,
        scriptKind
      );
      const newSf = ts.createSourceFile(
        filePath,
        `export type ${containerSym} = {\n${addedContextLines.join('\n')}\n};`,
        ts.ScriptTarget.Latest,
        true,
        scriptKind
      );
      const oldStmt = oldSf.statements[0];
      const newStmt = newSf.statements[0];
      if (
        oldStmt !== undefined &&
        newStmt !== undefined &&
        ts.isTypeAliasDeclaration(oldStmt) &&
        ts.isTypeAliasDeclaration(newStmt) &&
        ts.isTypeLiteralNode(oldStmt.type) &&
        ts.isTypeLiteralNode(newStmt.type)
      ) {
        return {
          symbol: containerSym,
          result: compareObjectTypeMembers(
            extractObjectTypeMembers(oldStmt.type.members, oldSf),
            extractObjectTypeMembers(newStmt.type.members, newSf)
          ),
        };
      }
    }
    if (onlyRemovedLines.length > 0) {
      return { symbol: containerSym, result: 'breaking' };
    }
    return undefined;
  }

  if (containerKind === 'class') {
    const oldMembers = extractClassMembersFromFragment(
      removedContextLines,
      filePath,
      scriptKind
    );
    const newMembers = extractClassMembersFromFragment(
      addedContextLines,
      filePath,
      scriptKind
    );
    if (oldMembers.size === 0 && newMembers.size === 0) {
      return undefined;
    }
    return {
      symbol: containerSym,
      result: compareClassMembers(oldMembers, newMembers),
    };
  }

  return undefined;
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
    const isTest = isTestFilePath(file.filePath);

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
      const removedExports = extractExportedSymbols(removedSf);
      const addedExports = extractExportedSymbols(addedSf);

      const brokenSymbols: string[] = [];
      const additiveExtensions: string[] = [];
      for (const [sym, oldSym] of removedExports.entries()) {
        const newSym = addedExports.get(sym);
        if (newSym === undefined) {
          brokenSymbols.push(sym);
          continue;
        }
        const compat = compareExportedSymbols(oldSym, newSym);
        if (compat === 'breaking') {
          brokenSymbols.push(sym);
        } else if (compat === 'additive') {
          additiveExtensions.push(sym);
        }
      }

      // Inspect hunks starting mid-body inside an exported interface/type/enum/class container
      const seenExportNames = new Set<string>([
        ...removedExports.keys(),
        ...addedExports.keys(),
      ]);
      const containerOutcome = analyzeEnclosingContainerHunk(
        hunk.header,
        file.filePath,
        scriptKind,
        removedContextLines,
        addedContextLines,
        onlyRemovedLines,
        seenExportNames
      );
      if (containerOutcome !== undefined) {
        if (containerOutcome.result === 'breaking') {
          brokenSymbols.push(containerOutcome.symbol);
        } else if (containerOutcome.result === 'additive') {
          additiveExtensions.push(containerOutcome.symbol);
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
        const allAdditive = Array.from(
          new Set([...newSymbols, ...additiveExtensions])
        );
        if (allAdditive.length > 0) {
          const firstNew = allAdditive[0];
          signals.push({
            ruleId: 'ast-ts-public-api-change',
            category: 'public-api',
            severity: 'medium',
            filePath: file.filePath,
            summary:
              newSymbols.length > 0
                ? `New exported TypeScript/JavaScript symbol(s) added (${allAdditive.slice(0, 4).join(', ')}).`
                : `Additive backwards-compatible TypeScript/JavaScript API extension (${allAdditive.slice(0, 4).join(', ')}).`,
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
