/**
 * The extension bridge domain (#3215, Bridge 32): desktop-owner-only dry-run inspection of Host-registered
 * extension operations. Shares the single authorization evaluator with `routine.dryRun` and live execution.
 */
import type { ExtensionDryRunParams, ExtensionDryRunResult } from '../../host/routines/types.ts';
import type { BridgeDomain } from '../domain.ts';

export type { ExtensionDryRunParams, ExtensionDryRunResult };

export interface ExtensionMethods {
  /** Desktop-owner-only read-only dry-run of an extension operation (zero tool calls, writes, or state mutations). */
  'extension.dryRun': { params: ExtensionDryRunParams; result: ExtensionDryRunResult };
}

export const EXTENSION_DOMAIN = {
  renderer: ['extension.dryRun'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<ExtensionMethods>;
