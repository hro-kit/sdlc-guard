/**
 * Deterministic Zero-Eval JSON Schema Draft-07 Subset Validator & Output Contract Validator.
 *
 * Security invariants:
 * - Zero `eval()` or `new Function()` dynamic code generation.
 * - Remote `$ref` URIs (`http://`, `https://`, `file://`, external files) are rejected;
 *   only local JSON Pointer `$ref`s (`#/...`) are resolved with cycle + max-depth bounds.
 * - Regex `pattern` length is capped (<= 256 chars) to bound regex complexity.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  ArchitectureSpecSchema,
  BUILTIN_OUTPUT_JSON_SCHEMAS,
  ExecutionPlanSchema,
  ExecutionReportSchema,
  ProductSpecSchema,
  ReviewReportSchema,
  type OutputContract,
} from '@hro-kit/schemas';
import { parseYamlDocument } from '../config/yaml-parser.js';

const DEFAULT_MAX_DEPTH = 32;
const MAX_PATTERN_LENGTH = 256;

export const MARKDOWN_WRAPPER_JSON_SCHEMA: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'MarkdownOutput',
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'markdown'],
  properties: {
    summary: { type: 'string', minLength: 1 },
    markdown: { type: 'string', minLength: 1 },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['to', 'question'],
        properties: {
          to: { type: 'string', pattern: '^[a-z0-9][a-z0-9-_]{0,63}$' },
          question: { type: 'string', minLength: 1 },
          blocking: { type: 'boolean' },
        },
      },
    },
  },
};

function isPathInsideRoot(root: string, target: string): boolean {
  const compareRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const compareTarget =
    process.platform === 'win32' ? target.toLowerCase() : target;
  if (compareTarget === compareRoot) {
    return true;
  }
  const prefix = compareRoot.endsWith(path.sep)
    ? compareRoot
    : `${compareRoot}${path.sep}`;
  return compareTarget.startsWith(prefix);
}

export function resolveConfinedFilePath(
  workspaceRoot: string,
  relPath: string,
  fieldLabel: string
): string {
  if (relPath.includes('\0')) {
    throw new Error(`Invalid NUL byte in ${fieldLabel}: "${relPath}"`);
  }
  if (path.isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath)) {
    throw new Error(
      `Security error in ${fieldLabel}: path "${relPath}" must be relative to workspaceRoot`
    );
  }
  const normalizedRoot = path.resolve(workspaceRoot);
  const resolved = path.resolve(normalizedRoot, relPath);
  if (!isPathInsideRoot(normalizedRoot, resolved)) {
    throw new Error(
      `Security error in ${fieldLabel}: path "${relPath}" escapes workspaceRoot`
    );
  }
  if (existsSync(normalizedRoot) && existsSync(resolved)) {
    const realRoot = realpathSync(normalizedRoot);
    const realTarget = realpathSync(resolved);
    if (!isPathInsideRoot(realRoot, realTarget)) {
      throw new Error(
        `Security error in ${fieldLabel}: symlink "${relPath}" resolves outside workspaceRoot`
      );
    }
  }
  return resolved;
}

export interface JsonSchemaValidationResult {
  valid: boolean;
  errors: string[];
}

function getJsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'integer' : 'number';
  }
  return typeof value;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  const actual = getJsonType(value);
  if (expected === 'number') {
    return typeof value === 'number' && Number.isFinite(value);
  }
  if (expected === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  return actual === expected;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA);
    const keysB = Object.keys(objB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) => Object.prototype.hasOwnProperty.call(objB, k) && deepEqualJson(objA[k], objB[k])
    );
  }
  return false;
}

function resolveLocalRef(
  rootSchema: Record<string, unknown>,
  ref: string
): Record<string, unknown> {
  if (ref === '#') {
    return rootSchema;
  }
  if (!ref.startsWith('#/')) {
    throw new Error(
      `Remote or external JSON Schema $ref "${ref}" is forbidden; only local "#/..." pointers are allowed.`
    );
  }
  const segments = ref
    .slice(2)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));

  let current: unknown = rootSchema;
  for (const seg of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw new Error(`Unresolvable JSON Schema $ref "${ref}" at segment "${seg}"`);
    }
    current = (current as Record<string, unknown>)[seg];
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    throw new Error(`JSON Schema $ref "${ref}" did not resolve to a schema object`);
  }
  return current as Record<string, unknown>;
}

function validateNode(
  rootSchema: Record<string, unknown>,
  schema: Record<string, unknown>,
  value: unknown,
  instancePath: string,
  depth: number,
  maxDepth: number,
  errors: string[],
  activeRefs: Set<string>
): void {
  if (depth > maxDepth) {
    errors.push(`${instancePath}: exceeded maximum JSON Schema validation depth (${maxDepth})`);
    return;
  }

  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref;
    const cycleKey = `${instancePath}::${ref}`;
    if (activeRefs.has(cycleKey)) {
      errors.push(`${instancePath}: cyclic JSON Schema $ref "${ref}" detected`);
      return;
    }
    const target = resolveLocalRef(rootSchema, ref);
    const nextRefs = new Set(activeRefs);
    nextRefs.add(cycleKey);
    validateNode(rootSchema, target, value, instancePath, depth + 1, maxDepth, errors, nextRefs);
    return;
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? schema.type.filter((t): t is string => typeof t === 'string')
      : typeof schema.type === 'string'
        ? [schema.type]
        : [];
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesJsonType(value, t))) {
      errors.push(
        `${instancePath}: expected type ${allowedTypes.join('|')}, received ${getJsonType(value)}`
      );
      return;
    }
  }

  if ('const' in schema && !deepEqualJson(value, schema.const)) {
    errors.push(`${instancePath}: value does not match const ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => deepEqualJson(value, candidate))) {
      errors.push(
        `${instancePath}: value ${JSON.stringify(value)} is not in enum [${schema.enum
          .map((e) => JSON.stringify(e))
          .join(', ')}]`
      );
    }
  }

  if (typeof value === 'string') {
    const charLen = [...value].length;
    if (typeof schema.minLength === 'number' && charLen < schema.minLength) {
      errors.push(`${instancePath}: string length ${charLen} is less than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && charLen > schema.maxLength) {
      errors.push(`${instancePath}: string length ${charLen} exceeds maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      if (schema.pattern.length > MAX_PATTERN_LENGTH) {
        throw new Error(
          `JSON Schema pattern at ${instancePath} exceeds max allowed length (${MAX_PATTERN_LENGTH})`
        );
      }
      let regex: RegExp;
      try {
        regex = new RegExp(schema.pattern);
      } catch (err) {
        throw new Error(
          `Invalid JSON Schema regex pattern "${schema.pattern}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (!regex.test(value)) {
        errors.push(`${instancePath}: string does not match pattern /${schema.pattern}/`);
      }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${instancePath}: ${value} is less than minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${instancePath}: ${value} exceeds maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${instancePath}: ${value} must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push(`${instancePath}: ${value} must be < ${schema.exclusiveMaximum}`);
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        errors.push(`${instancePath}: ${value} is not a multiple of ${schema.multipleOf}`);
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${instancePath}: array length ${value.length} is less than minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${instancePath}: array length ${value.length} exceeds maxItems ${schema.maxItems}`);
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqualJson(value[i], value[j])) {
            errors.push(`${instancePath}: duplicate array item at indices ${i} and ${j}`);
            break;
          }
        }
      }
    }
    if (Array.isArray(schema.items)) {
      for (let i = 0; i < Math.min(value.length, schema.items.length); i++) {
        const itemSchema = schema.items[i];
        if (itemSchema && typeof itemSchema === 'object' && !Array.isArray(itemSchema)) {
          validateNode(
            rootSchema,
            itemSchema as Record<string, unknown>,
            value[i],
            `${instancePath}[${i}]`,
            depth + 1,
            maxDepth,
            errors,
            activeRefs
          );
        }
      }
    } else if (schema.items && typeof schema.items === 'object') {
      for (let i = 0; i < value.length; i++) {
        validateNode(
          rootSchema,
          schema.items as Record<string, unknown>,
          value[i],
          `${instancePath}[${i}]`,
          depth + 1,
          maxDepth,
          errors,
          activeRefs
        );
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);

    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      errors.push(`${instancePath}: property count ${keys.length} is less than minProperties ${schema.minProperties}`);
    }
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
      errors.push(`${instancePath}: property count ${keys.length} exceeds maxProperties ${schema.maxProperties}`);
    }

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && !Object.prototype.hasOwnProperty.call(obj, reqKey)) {
          errors.push(`${instancePath}: missing required property "${reqKey}"`);
        }
      }
    }

    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};

    for (const key of keys) {
      if (
        schema.propertyNames &&
        typeof schema.propertyNames === 'object' &&
        !Array.isArray(schema.propertyNames)
      ) {
        validateNode(
          rootSchema,
          schema.propertyNames as Record<string, unknown>,
          key,
          `${instancePath}.<key:${key}>`,
          depth + 1,
          maxDepth,
          errors,
          activeRefs
        );
      }

      const propSchema = props[key];
      if (propSchema && typeof propSchema === 'object' && !Array.isArray(propSchema)) {
        validateNode(
          rootSchema,
          propSchema as Record<string, unknown>,
          obj[key],
          `${instancePath}.${key}`,
          depth + 1,
          maxDepth,
          errors,
          activeRefs
        );
      } else if (schema.additionalProperties === false) {
        errors.push(`${instancePath}: unexpected additional property "${key}"`);
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === 'object' &&
        !Array.isArray(schema.additionalProperties)
      ) {
        validateNode(
          rootSchema,
          schema.additionalProperties as Record<string, unknown>,
          obj[key],
          `${instancePath}.${key}`,
          depth + 1,
          maxDepth,
          errors,
          activeRefs
        );
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
        validateNode(
          rootSchema,
          sub as Record<string, unknown>,
          value,
          instancePath,
          depth + 1,
          maxDepth,
          errors,
          activeRefs
        );
      }
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((sub) => {
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return false;
      const subErrors: string[] = [];
      validateNode(
        rootSchema,
        sub as Record<string, unknown>,
        value,
        instancePath,
        depth + 1,
        maxDepth,
        subErrors,
        activeRefs
      );
      return subErrors.length === 0;
    });
    if (!matched) {
      errors.push(`${instancePath}: value did not match any subschema in anyOf`);
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matchCount = 0;
    for (const sub of schema.oneOf) {
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue;
      const subErrors: string[] = [];
      validateNode(
        rootSchema,
        sub as Record<string, unknown>,
        value,
        instancePath,
        depth + 1,
        maxDepth,
        subErrors,
        activeRefs
      );
      if (subErrors.length === 0) matchCount++;
    }
    if (matchCount !== 1) {
      errors.push(`${instancePath}: value matched ${matchCount} subschemas in oneOf (expected 1)`);
    }
  }

  if (schema.not && typeof schema.not === 'object' && !Array.isArray(schema.not)) {
    const notErrors: string[] = [];
    validateNode(
      rootSchema,
      schema.not as Record<string, unknown>,
      value,
      instancePath,
      depth + 1,
      maxDepth,
      notErrors,
      activeRefs
    );
    if (notErrors.length === 0) {
      errors.push(`${instancePath}: value matched disallowed "not" schema`);
    }
  }
}

export function validateJsonSchema(
  schema: Record<string, unknown>,
  value: unknown,
  options: { maxDepth?: number } = {}
): JsonSchemaValidationResult {
  const errors: string[] = [];
  validateNode(
    schema,
    schema,
    value,
    '$',
    0,
    options.maxDepth ?? DEFAULT_MAX_DEPTH,
    errors,
    new Set()
  );
  return { valid: errors.length === 0, errors };
}

export function loadSchemaFileFromWorkspace(
  workspaceRoot: string,
  schemaFile: string
): Record<string, unknown> {
  const absPath = resolveConfinedFilePath(workspaceRoot, schemaFile, 'output.schemaFile');
  if (!existsSync(absPath)) {
    throw new Error(`Output JSON Schema file not found at "${schemaFile}" (${absPath})`);
  }
  const content = readFileSync(absPath, 'utf8');
  const parsed =
    schemaFile.endsWith('.yaml') || schemaFile.endsWith('.yml')
      ? parseYamlDocument(content)
      : (JSON.parse(content) as unknown);

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Output JSON Schema file "${schemaFile}" must contain a JSON/YAML object`);
  }
  return parsed as Record<string, unknown>;
}

export function resolveOutputJsonSchema(
  contract: OutputContract,
  workspaceRoot: string
): Record<string, unknown> {
  if (contract.kind === 'builtin') {
    return BUILTIN_OUTPUT_JSON_SCHEMAS[contract.schema];
  }
  if (contract.kind === 'json-schema') {
    if (contract.schema) {
      return contract.schema;
    }
    if (contract.schemaFile) {
      return loadSchemaFileFromWorkspace(workspaceRoot, contract.schemaFile);
    }
    throw new Error('OutputContract kind="json-schema" requires schema or schemaFile');
  }
  return MARKDOWN_WRAPPER_JSON_SCHEMA;
}

export function validateOutputContractPayload(
  contract: OutputContract,
  payload: unknown,
  rawText: string,
  workspaceRoot: string
): unknown {
  if (contract.kind === 'builtin') {
    switch (contract.schema) {
      case 'ProductSpec':
        return ProductSpecSchema.parse(payload);
      case 'ArchitectureSpec':
        return ArchitectureSpecSchema.parse(payload);
      case 'ExecutionPlan':
        return ExecutionPlanSchema.parse(payload);
      case 'ExecutionReport':
        return ExecutionReportSchema.parse(payload);
      case 'ReviewReport':
        return ReviewReportSchema.parse(payload);
    }
  }

  if (contract.kind === 'json-schema') {
    const schema = resolveOutputJsonSchema(contract, workspaceRoot);
    const check = validateJsonSchema(schema, payload);
    if (!check.valid) {
      throw new Error(
        `Agent output failed custom JSON Schema validation:\n  - ${check.errors.join('\n  - ')}`
      );
    }
    return payload;
  }

  // kind === 'markdown'
  let markdownBody = '';
  let summary = '';
  let questions: unknown[] = [];

  if (typeof payload === 'string' && payload.trim().length > 0) {
    markdownBody = payload.trim();
    summary = markdownBody.split(/\r?\n/)[0]?.replace(/^#+\s*/, '').trim() || 'Markdown output';
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.markdown === 'string' && obj.markdown.trim().length > 0) {
      markdownBody = obj.markdown.trim();
    } else if (typeof obj.content === 'string' && obj.content.trim().length > 0) {
      markdownBody = obj.content.trim();
    }
    if (typeof obj.summary === 'string' && obj.summary.trim().length > 0) {
      summary = obj.summary.trim();
    }
    if (Array.isArray(obj.questions)) {
      questions = obj.questions;
    }
  }

  if (!markdownBody && rawText.trim().length > 0) {
    markdownBody = rawText.trim();
  }
  if (!markdownBody) {
    throw new Error('Agent produced empty output for markdown OutputContract.');
  }
  if (!summary) {
    summary = markdownBody.split(/\r?\n/)[0]?.replace(/^#+\s*/, '').trim() || 'Markdown output';
  }

  if (contract.sections && contract.sections.length > 0) {
    const lowerMd = markdownBody.toLowerCase();
    const missing = contract.sections.filter(
      (sec) => !lowerMd.includes(sec.toLowerCase())
    );
    if (missing.length > 0) {
      throw new Error(
        `Markdown output is missing required section(s): ${missing.join(', ')}`
      );
    }
  }

  return {
    summary,
    markdown: markdownBody,
    ...(questions.length > 0 ? { questions } : {}),
  };
}
