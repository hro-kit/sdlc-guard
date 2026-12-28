const GLOB_CACHE_MAX = 1024;
const globCache = new Map<string, RegExp>();

/**
 * Normalizes a repository-relative file path to POSIX forward slashes,
 * stripping leading `./` or `/` and collapsing duplicate slashes.
 */
export function normalizeRepoPath(filePath: string): string {
  let normalized = filePath.replace(/\\/g, '/').trim();
  normalized = normalized.replace(/\/+/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith('/')) {
    normalized = normalized.slice(1);
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function escapeRegexChar(ch: string): string {
  if ('\\^$.|+()[]{}'.includes(ch)) {
    return `\\${ch}`;
  }
  return ch;
}

/**
 * Compiles a single glob segment/subpattern (without top-level braces)
 * into a ReDoS-safe regex source string.
 */
function compileSimpleSegment(segment: string): string {
  let out = '';
  let i = 0;
  const len = segment.length;

  while (i < len) {
    const ch = segment[i];
    if (ch === undefined) {
      break;
    }

    if (ch === '*') {
      // Count consecutive stars
      let starCount = 1;
      while (i + starCount < len && segment[i + starCount] === '*') {
        starCount++;
      }
      if (starCount >= 2) {
        const prevChar = i > 0 ? segment[i - 1] : undefined;
        const nextChar = i + starCount < len ? segment[i + starCount] : undefined;

        if (prevChar === undefined && nextChar === '/') {
          // Leading `**/` matches zero or more leading directories
          out += '(?:[^/]+/)*';
          i += starCount + 1;
          continue;
        }
        if (prevChar === '/' && nextChar === '/') {
          // Middle `/**/` matches zero or more intermediate directories
          // Note: the preceding `/` was already emitted into `out`; replace trailing `/`
          if (out.endsWith('/')) {
            out = out.slice(0, -1);
          }
          out += '(?:/(?:[^/]+/)*|/)';
          i += starCount + 1;
          continue;
        }
        if (prevChar === '/' && nextChar === undefined) {
          // Trailing `/**` matches one or more path segments under the directory
          out += '.+';
          i += starCount;
          continue;
        }
        // Standalone `**` or inline `a**b`
        out += '.*';
        i += starCount;
        continue;
      }

      // Single `*` matches anything except `/`
      out += '[^/]*';
      i++;
      continue;
    }

    if (ch === '?') {
      out += '[^/]';
      i++;
      continue;
    }

    if (ch === '[') {
      const closeIdx = segment.indexOf(']', i + 1);
      if (closeIdx !== -1) {
        const inner = segment.slice(i + 1, closeIdx);
        // Sanitize inner character class: disallow `/` and escape `\`
        if (inner.length > 0 && !inner.includes('/')) {
          const negated = inner.startsWith('!') || inner.startsWith('^');
          const body = negated ? inner.slice(1) : inner;
          const safeBody = body.replace(/\\/g, '\\\\');
          if (safeBody.length > 0) {
            out += negated ? `[^/${safeBody}]` : `[${safeBody}]`;
            i = closeIdx + 1;
            continue;
          }
        }
      }
      out += '\\[';
      i++;
      continue;
    }

    if (ch === '{') {
      const closeIdx = segment.indexOf('}', i + 1);
      if (closeIdx !== -1) {
        const body = segment.slice(i + 1, closeIdx);
        if (!body.includes('{')) {
          const options = body
            .split(',')
            .map((opt) => compileSimpleSegment(opt))
            .filter((opt) => opt.length > 0);
          if (options.length > 0) {
            out += `(?:${options.join('|')})`;
            i = closeIdx + 1;
            continue;
          }
        }
      }
      out += '\\{';
      i++;
      continue;
    }

    out += escapeRegexChar(ch);
    i++;
  }

  return out;
}

/**
 * Compiles a POSIX glob pattern into an anchored, ReDoS-safe RegExp.
 * Supports `*`, `**`, `?`, character classes `[0-9]`, and simple brace sets `{a,b,c}`.
 */
export function compileGlob(pattern: string): RegExp {
  const normalizedPattern = normalizeRepoPath(pattern).replace(
    /(\/\*\*){2,}/g,
    '/**'
  );
  const cached = globCache.get(normalizedPattern);
  if (cached !== undefined) {
    return cached;
  }

  const source = `^${compileSimpleSegment(normalizedPattern)}$`;
  const regex = new RegExp(source);

  if (globCache.size >= GLOB_CACHE_MAX) {
    globCache.clear();
  }
  globCache.set(normalizedPattern, regex);
  return regex;
}

/**
 * Matches a file path against a single glob pattern after normalizing both to POSIX paths.
 */
export function matchGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizeRepoPath(filePath);
  if (normalizedPath.length === 0) {
    return false;
  }
  return compileGlob(pattern).test(normalizedPath);
}

/**
 * Standard unit/integration test and fixture file glob conventions.
 */
export const STANDARD_TEST_FILE_GLOBS: readonly string[] = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/__fixtures__/**',
] as const;

/**
 * Returns true if `filePath` matches standard unit/integration test or fixture conventions.
 */
export function isTestFilePath(filePath: string): boolean {
  return matchAnyGlob(filePath, STANDARD_TEST_FILE_GLOBS);
}

/**
 * Returns true if `filePath` matches at least one pattern in `patterns`.
 */
export function matchAnyGlob(
  filePath: string,
  patterns: readonly string[]
): boolean {
  if (patterns.length === 0) {
    return false;
  }
  const normalizedPath = normalizeRepoPath(filePath);
  if (normalizedPath.length === 0) {
    return false;
  }
  for (const pattern of patterns) {
    if (compileGlob(pattern).test(normalizedPath)) {
      return true;
    }
  }
  return false;
}
