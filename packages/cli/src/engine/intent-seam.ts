import type {
  IntentAnalysisInput,
  IntentAnalyzer,
  IntentCheckItem,
} from '../types.js';

/**
 * Default v0.1 deterministic IntentAnalyzer seam.
 * Returns an empty schema-valid `intentChecklist` (`[]`) without making LLM/network calls,
 * serving as the clean drop-in seam for upcoming BYO-LLM intent verification.
 */
export class NoopIntentAnalyzer implements IntentAnalyzer {
  readonly id = 'noop-v0.1';

  async evaluate(_input: IntentAnalysisInput): Promise<IntentCheckItem[]> {
    return [];
  }
}
