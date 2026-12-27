import type { AnalyzerRegistry, LanguageAnalyzer } from '../types.js';
import { DefaultAnalyzerRegistry } from './types.js';
import { TypeScriptAstAnalyzer } from './ts-analyzer.js';
import {
  ApiContractAnalyzer,
  DependencyAnalyzer,
  InfraSandboxAnalyzer,
  PolyglotAuthSecurityAnalyzer,
  SqlAndMigrationAnalyzer,
} from './structural-analyzers.js';

export {
  DefaultAnalyzerRegistry,
  TypeScriptAstAnalyzer,
  SqlAndMigrationAnalyzer,
  ApiContractAnalyzer,
  PolyglotAuthSecurityAnalyzer,
  DependencyAnalyzer,
  InfraSandboxAnalyzer,
};

/**
 * Creates the default v0.1 deterministic AnalyzerRegistry containing the TypeScript
 * syntactic AST analyzer, zero-dependency structural analyzers, and any custom plugins.
 */
export function createDefaultAnalyzerRegistry(
  extraAnalyzers: readonly LanguageAnalyzer[] = []
): AnalyzerRegistry {
  const registry = new DefaultAnalyzerRegistry();
  registry.register(new TypeScriptAstAnalyzer());
  registry.register(new SqlAndMigrationAnalyzer());
  registry.register(new ApiContractAnalyzer());
  registry.register(new PolyglotAuthSecurityAnalyzer());
  registry.register(new DependencyAnalyzer());
  registry.register(new InfraSandboxAnalyzer());

  for (const extra of extraAnalyzers) {
    registry.register(extra);
  }

  return registry;
}
