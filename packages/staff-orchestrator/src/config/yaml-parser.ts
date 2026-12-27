/**
 * Embedded Zero-Dependency Safe YAML 1.2 Core-Schema Parser.
 *
 * Supports block & flow mappings/sequences, compact `- key: val` sequences,
 * literal (`|`, `|-`, `|+`) and folded (`>`, `>-`, `>+`) multiline scalars,
 * single- and double-quoted strings, inline/full-line comments, `---`/`...` markers,
 * and YAML 1.2 Core Schema primitives while explicitly rejecting anchors (`&`),
 * aliases (`*`), merge keys (`<<`), custom tags (`!`), tab indentation, and
 * multi-document streams to prevent deserialization / Billion-Laughs attacks.
 */

const MAX_YAML_DEPTH = 64;

export class YamlParseError extends Error {
  override readonly name = 'YamlParseError';

  constructor(
    message: string,
    readonly line: number
  ) {
    super(`YAML parse error at line ${line}: ${message}`);
  }
}

interface RawLine {
  lineNo: number;
  raw: string;
  indent: number;
  trimmed: string;
  isBlankOrComment: boolean;
}

interface ParseCursor {
  lines: RawLine[];
  index: number;
  overrideLine?: { lineNo: number; indent: number; trimmed: string };
}

function peekLine(cursor: ParseCursor): { lineNo: number; indent: number; trimmed: string } | undefined {
  if (cursor.overrideLine !== undefined) {
    return cursor.overrideLine;
  }
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index];
    if (line === undefined) return undefined;
    if (line.isBlankOrComment) {
      cursor.index++;
      continue;
    }
    if (line.indent === 0 && line.trimmed === '...') {
      // Document end marker
      cursor.index++;
      while (cursor.index < cursor.lines.length) {
        const trailing = cursor.lines[cursor.index];
        if (trailing !== undefined && !trailing.isBlankOrComment) {
          throw new YamlParseError(
            'Multi-document YAML streams or content after "..." are not supported',
            trailing.lineNo
          );
        }
        cursor.index++;
      }
      return undefined;
    }
    if (line.indent === 0 && (line.trimmed === '---' || line.trimmed.startsWith('--- '))) {
      throw new YamlParseError('Multi-document YAML streams are not supported', line.lineNo);
    }
    return { lineNo: line.lineNo, indent: line.indent, trimmed: line.trimmed };
  }
  return undefined;
}

function consumeCurrentLine(cursor: ParseCursor): void {
  if (cursor.overrideLine !== undefined) {
    cursor.overrideLine = undefined;
  } else {
    cursor.index++;
  }
}

function stripInlineComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

function unescapeDoubleQuoted(inner: string, lineNo: number): string {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      out += ch ?? '';
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      throw new YamlParseError('Trailing backslash in double-quoted string', lineNo);
    }
    i++;
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case '\\':
        out += '\\';
        break;
      case '"':
        out += '"';
        break;
      case '/':
        out += '/';
        break;
      case '0':
        out += '\0';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'x': {
        const hex = inner.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throw new YamlParseError(`Invalid \\x escape "\\x${hex}"`, lineNo);
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
        break;
      }
      case 'u': {
        const hex = inner.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new YamlParseError(`Invalid \\u escape "\\u${hex}"`, lineNo);
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

function assertNoForbiddenYamlConstructs(unquoted: string, lineNo: number): void {
  if (unquoted.startsWith('&') || /(?:^|\s)&[A-Za-z0-9_-]/.test(unquoted)) {
    throw new YamlParseError('YAML anchors (&) are forbidden in safe YAML mode', lineNo);
  }
  if (unquoted.startsWith('*')) {
    throw new YamlParseError(
      'YAML aliases (*) are forbidden in safe YAML mode (quote glob strings starting with "*")',
      lineNo
    );
  }
  if (unquoted.startsWith('!')) {
    throw new YamlParseError('YAML custom tags (!) are forbidden in safe YAML mode', lineNo);
  }
}

function parseScalar(rawToken: string, lineNo: number): unknown {
  const cleaned = stripInlineComment(rawToken).trim();
  if (cleaned.length === 0) {
    return null;
  }

  if (cleaned.startsWith('"')) {
    let i = 1;
    while (i < cleaned.length) {
      if (cleaned[i] === '\\') {
        i += 2;
        continue;
      }
      if (cleaned[i] === '"') {
        const rest = cleaned.slice(i + 1).trim();
        if (rest.length > 0) {
          throw new YamlParseError(`Unexpected trailing characters after quoted string: ${rest}`, lineNo);
        }
        return unescapeDoubleQuoted(cleaned.slice(1, i), lineNo);
      }
      i++;
    }
    throw new YamlParseError('Unterminated double-quoted string', lineNo);
  }

  if (cleaned.startsWith("'")) {
    let i = 1;
    let acc = '';
    while (i < cleaned.length) {
      if (cleaned[i] === "'") {
        if (cleaned[i + 1] === "'") {
          acc += "'";
          i += 2;
          continue;
        }
        const rest = cleaned.slice(i + 1).trim();
        if (rest.length > 0) {
          throw new YamlParseError(`Unexpected trailing characters after single-quoted string: ${rest}`, lineNo);
        }
        return acc;
      }
      acc += cleaned[i] ?? '';
      i++;
    }
    throw new YamlParseError('Unterminated single-quoted string', lineNo);
  }

  assertNoForbiddenYamlConstructs(cleaned, lineNo);

  if (cleaned === 'null' || cleaned === 'Null' || cleaned === 'NULL' || cleaned === '~') {
    return null;
  }
  if (cleaned === 'true' || cleaned === 'True' || cleaned === 'TRUE') {
    return true;
  }
  if (cleaned === 'false' || cleaned === 'False' || cleaned === 'FALSE') {
    return false;
  }
  if (/^[+-]?(?:0|[1-9][0-9]*)$/.test(cleaned)) {
    const num = Number(cleaned);
    if (Number.isSafeInteger(num)) {
      return num;
    }
  }
  if (/^0x[0-9a-fA-F]+$/.test(cleaned)) {
    return Number.parseInt(cleaned.slice(2), 16);
  }
  if (/^0o[0-7]+$/.test(cleaned)) {
    return Number.parseInt(cleaned.slice(2), 8);
  }
  if (/^[+-]?(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(cleaned) || /^[+-]?[0-9]+[eE][+-]?[0-9]+$/.test(cleaned)) {
    return Number(cleaned);
  }

  return cleaned;
}

function splitKeyValue(text: string, lineNo: number): { key: string; valuePart: string } | null {
  if (text.startsWith('[') || text.startsWith('{')) {
    return null;
  }

  if (text.startsWith('"')) {
    let i = 1;
    while (i < text.length) {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        const key = unescapeDoubleQuoted(text.slice(1, i), lineNo);
        const afterQuote = text.slice(i + 1).trimStart();
        if (afterQuote === ':' || afterQuote.startsWith(': ')) {
          return { key, valuePart: afterQuote.slice(1).trimStart() };
        }
        return null;
      }
      i++;
    }
    throw new YamlParseError('Unterminated double-quoted string', lineNo);
  }

  if (text.startsWith("'")) {
    let i = 1;
    let key = '';
    while (i < text.length) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          key += "'";
          i += 2;
          continue;
        }
        const afterQuote = text.slice(i + 1).trimStart();
        if (afterQuote === ':' || afterQuote.startsWith(': ')) {
          return { key, valuePart: afterQuote.slice(1).trimStart() };
        }
        return null;
      }
      key += text[i] ?? '';
      i++;
    }
    throw new YamlParseError('Unterminated single-quoted string', lineNo);
  }

  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      bracketDepth++;
      continue;
    }
    if (ch === ']' || ch === '}') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (bracketDepth === 0 && ch === '#' && (i === 0 || text[i - 1] === ' ')) {
      break;
    }
    if (bracketDepth === 0 && ch === ':') {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        const rawKey = text.slice(0, i).trim();
        if (rawKey.length === 0) {
          throw new YamlParseError('Empty mapping key', lineNo);
        }
        if (rawKey === '<<') {
          throw new YamlParseError('YAML merge keys (<<) are forbidden in safe YAML mode', lineNo);
        }
        assertNoForbiddenYamlConstructs(rawKey, lineNo);
        const valuePart = text.slice(i + 1).trimStart();
        return { key: rawKey, valuePart };
      }
    }
  }

  return null;
}

function collectBalancedFlowText(
  firstText: string,
  cursor: ParseCursor,
  startLineNo: number
): string {
  let combined = stripInlineComment(firstText);
  let attempt = 0;

  while (true) {
    const depth = measureFlowDepth(combined, startLineNo);
    if (depth === 0) {
      return combined;
    }
    attempt++;
    if (attempt > 500 || cursor.index >= cursor.lines.length) {
      throw new YamlParseError('Unterminated flow collection ([...] or {...})', startLineNo);
    }
    const nextRaw = cursor.lines[cursor.index];
    cursor.index++;
    if (!nextRaw || nextRaw.isBlankOrComment) {
      continue;
    }
    combined += ` ${stripInlineComment(nextRaw.trimmed)}`;
  }
}

function measureFlowDepth(text: string, lineNo: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '[' || ch === '{') depth++;
    if (ch === ']' || ch === '}') {
      depth--;
      if (depth < 0) {
        throw new YamlParseError('Unmatched closing bracket in flow collection', lineNo);
      }
    }
  }
  if (inSingle || inDouble) {
    throw new YamlParseError('Unterminated quoted string inside flow collection', lineNo);
  }
  return depth;
}

function splitTopLevelCommas(inner: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth++;
      continue;
    }
    if (ch === ']' || ch === '}') {
      depth--;
      continue;
    }
    if (depth === 0 && ch === ',') {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = inner.slice(start).trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

function parseFlowValue(text: string, lineNo: number, depth: number): unknown {
  if (depth > MAX_YAML_DEPTH) {
    throw new YamlParseError(`Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`, lineNo);
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    if (!trimmed.endsWith(']')) {
      throw new YamlParseError(`Invalid flow sequence: ${trimmed}`, lineNo);
    }
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitTopLevelCommas(inner).map((item) => parseFlowValue(item, lineNo, depth + 1));
  }
  if (trimmed.startsWith('{')) {
    if (!trimmed.endsWith('}')) {
      throw new YamlParseError(`Invalid flow mapping: ${trimmed}`, lineNo);
    }
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return {};
    const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const entry of splitTopLevelCommas(inner)) {
      const kv = splitKeyValue(entry, lineNo);
      if (!kv) {
        throw new YamlParseError(`Expected key: value inside flow mapping near "${entry}"`, lineNo);
      }
      if (kv.key === '__proto__' || kv.key === 'constructor' || kv.key === 'prototype') {
        throw new YamlParseError(`Disallowed object property key "${kv.key}"`, lineNo);
      }
      obj[kv.key] = parseFlowValue(kv.valuePart, lineNo, depth + 1);
    }
    return { ...obj };
  }
  return parseScalar(trimmed, lineNo);
}

function parseBlockScalarHeader(
  header: string,
  lineNo: number
): { style: '|' | '>'; chomp: 'clip' | 'strip' | 'keep'; explicitIndent?: number } | null {
  const cleaned = stripInlineComment(header).trim();
  const match = /^([|>])([+-])?([1-9])?$/.exec(cleaned);
  if (!match) {
    const matchAlt = /^([|>])([1-9])?([+-])?$/.exec(cleaned);
    if (!matchAlt) {
      if (cleaned.startsWith('|') || cleaned.startsWith('>')) {
        throw new YamlParseError(`Invalid block scalar header "${cleaned}"`, lineNo);
      }
      return null;
    }
    const style = matchAlt[1] as '|' | '>';
    const chomp = matchAlt[3] === '-' ? 'strip' : matchAlt[3] === '+' ? 'keep' : 'clip';
    const explicitIndent = matchAlt[2] !== undefined ? Number(matchAlt[2]) : undefined;
    return { style, chomp, ...(explicitIndent !== undefined ? { explicitIndent } : {}) };
  }
  const style = match[1] as '|' | '>';
  const chomp = match[2] === '-' ? 'strip' : match[2] === '+' ? 'keep' : 'clip';
  const explicitIndent = match[3] !== undefined ? Number(match[3]) : undefined;
  return { style, chomp, ...(explicitIndent !== undefined ? { explicitIndent } : {}) };
}

function consumeBlockScalar(
  cursor: ParseCursor,
  parentIndent: number,
  spec: { style: '|' | '>'; chomp: 'clip' | 'strip' | 'keep'; explicitIndent?: number },
  headerLineNo: number
): string {
  const rawContentLines: Array<{ raw: string; indent: number; blank: boolean }> = [];
  let blockIndent: number | undefined =
    spec.explicitIndent !== undefined ? parentIndent + spec.explicitIndent : undefined;

  while (cursor.index < cursor.lines.length) {
    const rawLine = cursor.lines[cursor.index];
    if (!rawLine) break;

    const isTrulyBlank = rawLine.raw.trim().length === 0;
    if (isTrulyBlank) {
      rawContentLines.push({ raw: rawLine.raw, indent: rawLine.raw.length, blank: true });
      cursor.index++;
      continue;
    }

    if (blockIndent === undefined) {
      if (rawLine.indent <= parentIndent) {
        break;
      }
      blockIndent = rawLine.indent;
    } else if (rawLine.indent < blockIndent) {
      if (rawLine.indent <= parentIndent) {
        break;
      }
      throw new YamlParseError(
        `Inconsistent indentation inside block scalar (started at line ${headerLineNo})`,
        rawLine.lineNo
      );
    }

    rawContentLines.push({ raw: rawLine.raw, indent: rawLine.indent, blank: false });
    cursor.index++;
  }

  const effectiveIndent = blockIndent ?? parentIndent + 2;
  const contentLines = rawContentLines.map((entry) => {
    if (entry.blank) {
      return entry.raw.length > effectiveIndent ? entry.raw.slice(effectiveIndent) : '';
    }
    return entry.raw.slice(effectiveIndent);
  });

  // Count trailing blank lines
  let trailingEmptyCount = 0;
  while (
    contentLines.length > 0 &&
    contentLines[contentLines.length - 1] === '' &&
    rawContentLines[contentLines.length - 1]?.blank === true
  ) {
    contentLines.pop();
    trailingEmptyCount++;
  }

  if (contentLines.length === 0) {
    if (spec.chomp === 'keep') {
      return '\n'.repeat(trailingEmptyCount);
    }
    return '';
  }

  let body: string;
  if (spec.style === '|') {
    body = contentLines.join('\n');
  } else {
    // Folded (`>`): fold adjacent non-blank, non-more-indented lines with spaces
    const outParts: string[] = [];
    for (let i = 0; i < contentLines.length; i++) {
      const line = contentLines[i] ?? '';
      const prev = i > 0 ? (contentLines[i - 1] ?? '') : undefined;
      if (i === 0) {
        outParts.push(line);
        continue;
      }
      const currMoreIndented = line.startsWith(' ') || line.startsWith('\t');
      const prevMoreIndented =
        prev !== undefined && (prev.startsWith(' ') || prev.startsWith('\t'));
      if (line === '' || prev === '' || currMoreIndented || prevMoreIndented) {
        outParts.push('\n', line);
      } else {
        outParts.push(' ', line);
      }
    }
    body = outParts.join('');
  }

  if (spec.chomp === 'strip') {
    return body;
  }
  if (spec.chomp === 'keep') {
    return `${body}\n${'\n'.repeat(trailingEmptyCount)}`;
  }
  return `${body}\n`;
}

function isSequenceLine(trimmed: string): boolean {
  return trimmed === '-' || trimmed.startsWith('- ') || trimmed.startsWith('-\t');
}

function parseBlockNode(cursor: ParseCursor, minIndent: number, depth: number): unknown {
  if (depth > MAX_YAML_DEPTH) {
    const cur = peekLine(cursor);
    throw new YamlParseError(
      `Maximum YAML nesting depth (${MAX_YAML_DEPTH}) exceeded`,
      cur?.lineNo ?? 1
    );
  }

  const first = peekLine(cursor);
  if (!first || first.indent < minIndent) {
    return null;
  }

  if (first.trimmed.startsWith('[') || first.trimmed.startsWith('{')) {
    consumeCurrentLine(cursor);
    const flowText = collectBalancedFlowText(first.trimmed, cursor, first.lineNo);
    return parseFlowValue(flowText, first.lineNo, depth + 1);
  }

  if (isSequenceLine(first.trimmed)) {
    return parseBlockSequence(cursor, first.indent, depth + 1);
  }

  if (splitKeyValue(first.trimmed, first.lineNo) !== null) {
    return parseBlockMapping(cursor, first.indent, depth + 1);
  }

  consumeCurrentLine(cursor);
  return parseScalar(first.trimmed, first.lineNo);
}

function parseBlockSequence(cursor: ParseCursor, seqIndent: number, depth: number): unknown[] {
  const items: unknown[] = [];

  while (true) {
    const line = peekLine(cursor);
    if (!line || line.indent < seqIndent) {
      break;
    }
    if (line.indent > seqIndent) {
      throw new YamlParseError(
        `Unexpected indentation (${line.indent} > ${seqIndent}) in sequence`,
        line.lineNo
      );
    }
    if (!isSequenceLine(line.trimmed)) {
      break;
    }

    consumeCurrentLine(cursor);

    if (line.trimmed === '-') {
      const next = peekLine(cursor);
      if (!next || next.indent <= seqIndent) {
        items.push(null);
      } else {
        items.push(parseBlockNode(cursor, next.indent, depth + 1));
      }
      continue;
    }

    const afterDashRaw = line.trimmed.slice(1);
    const leadingSpaces = afterDashRaw.length - afterDashRaw.trimStart().length;
    const rest = afterDashRaw.trimStart();
    const itemIndent = seqIndent + 1 + leadingSpaces;

    const blockHeader = parseBlockScalarHeader(rest, line.lineNo);
    if (blockHeader !== null) {
      items.push(consumeBlockScalar(cursor, seqIndent, blockHeader, line.lineNo));
      continue;
    }

    if (rest.startsWith('[') || rest.startsWith('{')) {
      const flowText = collectBalancedFlowText(rest, cursor, line.lineNo);
      items.push(parseFlowValue(flowText, line.lineNo, depth + 1));
      continue;
    }

    if (isSequenceLine(rest)) {
      cursor.overrideLine = { lineNo: line.lineNo, indent: itemIndent, trimmed: rest };
      items.push(parseBlockSequence(cursor, itemIndent, depth + 1));
      continue;
    }

    const kv = splitKeyValue(rest, line.lineNo);
    if (kv !== null) {
      cursor.overrideLine = { lineNo: line.lineNo, indent: itemIndent, trimmed: rest };
      items.push(parseBlockMapping(cursor, itemIndent, depth + 1));
      continue;
    }

    items.push(parseScalar(rest, line.lineNo));
  }

  return items;
}

function parseBlockMapping(
  cursor: ParseCursor,
  mapIndent: number,
  depth: number
): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

  while (true) {
    const line = peekLine(cursor);
    if (!line || line.indent < mapIndent) {
      break;
    }
    if (line.indent > mapIndent) {
      throw new YamlParseError(
        `Unexpected indentation (${line.indent}, expected ${mapIndent}) in mapping`,
        line.lineNo
      );
    }
    if (isSequenceLine(line.trimmed)) {
      break;
    }

    const kv = splitKeyValue(line.trimmed, line.lineNo);
    if (!kv) {
      throw new YamlParseError(`Expected "key: value" mapping entry, got "${line.trimmed}"`, line.lineNo);
    }
    if (kv.key === '__proto__' || kv.key === 'constructor' || kv.key === 'prototype') {
      throw new YamlParseError(`Disallowed object property key "${kv.key}"`, line.lineNo);
    }

    consumeCurrentLine(cursor);

    const inlineValue = stripInlineComment(kv.valuePart).trim();
    if (inlineValue.length === 0) {
      const next = peekLine(cursor);
      if (!next) {
        result[kv.key] = null;
      } else if (next.indent > mapIndent) {
        result[kv.key] = parseBlockNode(cursor, next.indent, depth + 1);
      } else if (next.indent === mapIndent && isSequenceLine(next.trimmed)) {
        // YAML allows indentless sequences directly beneath a mapping key
        result[kv.key] = parseBlockSequence(cursor, mapIndent, depth + 1);
      } else {
        result[kv.key] = null;
      }
      continue;
    }

    const blockHeader = parseBlockScalarHeader(inlineValue, line.lineNo);
    if (blockHeader !== null) {
      result[kv.key] = consumeBlockScalar(cursor, mapIndent, blockHeader, line.lineNo);
      continue;
    }

    if (inlineValue.startsWith('[') || inlineValue.startsWith('{')) {
      const flowText = collectBalancedFlowText(kv.valuePart, cursor, line.lineNo);
      result[kv.key] = parseFlowValue(flowText, line.lineNo, depth + 1);
      continue;
    }

    result[kv.key] = parseScalar(kv.valuePart, line.lineNo);
  }

  return { ...result };
}

/**
 * Parses a single YAML 1.2 document string into plain JavaScript values without
 * executing code or expanding aliases/anchors/tags.
 */
export function parseYamlDocument(source: string): unknown {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawStrings = normalized.split('\n');
  const lines: RawLine[] = [];

  for (let i = 0; i < rawStrings.length; i++) {
    const raw = rawStrings[i] ?? '';
    const lineNo = i + 1;

    let indent = 0;
    while (indent < raw.length && raw[indent] === ' ') {
      indent++;
    }
    if (raw[indent] === '\t' && raw.trim().length > 0) {
      throw new YamlParseError('Tab characters are not allowed for YAML indentation', lineNo);
    }

    const trimmed = raw.slice(indent).trimEnd();
    const isBlankOrComment = trimmed.length === 0 || trimmed.startsWith('#');
    lines.push({ lineNo, raw, indent, trimmed, isBlankOrComment });
  }

  const cursor: ParseCursor = { lines, index: 0 };

  // Skip leading blank/comment lines and optional single leading `---`
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index];
    if (!line) break;
    if (line.isBlankOrComment) {
      cursor.index++;
      continue;
    }
    if (line.indent === 0 && line.trimmed === '---') {
      cursor.index++;
    } else if (line.indent === 0 && line.trimmed.startsWith('--- ')) {
      const rest = stripInlineComment(line.trimmed.slice(4)).trim();
      if (rest.length > 0) {
        assertNoForbiddenYamlConstructs(rest, line.lineNo);
      }
      cursor.index++;
    }
    break;
  }

  const first = peekLine(cursor);
  if (!first) {
    return null;
  }

  const parsed = parseBlockNode(cursor, first.indent, 0);
  const leftover = peekLine(cursor);
  if (leftover) {
    throw new YamlParseError(`Unexpected trailing content: "${leftover.trimmed}"`, leftover.lineNo);
  }
  return parsed;
}
