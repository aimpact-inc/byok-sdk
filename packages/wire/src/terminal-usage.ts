import type { TerminalInferenceUsage, TerminalInferenceUsageStep } from './messages-task-terminal.js';

/** `undefined` when none of the numbers is there. */
function total(counts: readonly (number | undefined)[]): number | undefined {
  const known = counts.filter((count) => count !== undefined);
  return known.length === 0 ? undefined : known.reduce((sum, count) => sum + count, 0);
}

/**
 * All tokens of the task, `undefined` when the runtime reported no number. The
 * totals beside the steps are those of the last request only, so the steps
 * count first. Each runtime keeps its own count (ADR-0085): only Claude counts
 * its input without the cache.
 */
export function tokensOfTerminalUsage(usage: TerminalInferenceUsage): number | undefined {
  const withoutCache = usage.runtime === 'claude';
  const stepTokens = (step: TerminalInferenceUsageStep): number | undefined => step.totalTokens
    ?? total([step.inputTokens, step.outputTokens, ...(withoutCache ? [step.cachedInputTokens, step.cacheWriteInputTokens] : [])]);
  return total((usage.steps ?? []).map(stepTokens))
    ?? total([usage.promptTokens, usage.completionTokens, ...(withoutCache ? [usage.cachedInputTokens] : [])]);
}
