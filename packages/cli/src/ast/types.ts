import type {
  AnalyzerRegistry,
  LanguageAnalyzer,
  ParsedFileDiff,
  StructuralSignal,
} from '../types.js';

export type { AnalyzerRegistry, LanguageAnalyzer, StructuralSignal };

/**
 * Default deterministic registry of pluggable `LanguageAnalyzer` implementations.
 * Isolates per-analyzer parse errors so partial or malformed diff hunks never crash triage.
 */
export class DefaultAnalyzerRegistry implements AnalyzerRegistry {
  private readonly analyzers: LanguageAnalyzer[] = [];

  register(analyzer: LanguageAnalyzer): void {
    this.analyzers.push(analyzer);
  }

  analyzeFile(file: ParsedFileDiff): StructuralSignal[] {
    if (file.isBinary || file.hunks.length === 0) {
      return [];
    }

    const signals: StructuralSignal[] = [];
    for (const analyzer of this.analyzers) {
      if (!analyzer.supports(file.filePath)) {
        continue;
      }
      try {
        const emitted = analyzer.analyze(file);
        for (const sig of emitted) {
          signals.push(sig);
        }
      } catch {
        // Resilient fallback: partial hunk syntax errors must never abort risk analysis
      }
    }
    return signals;
  }
}
