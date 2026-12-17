import type { ModelReader, UsageReader, ReaderInstallation, ReaderQueryOptions } from './oar-reader-contract.js';

export declare const codexListModels: ModelReader;
export declare const codexAccountUsage: UsageReader;
export declare const claudeListModels: ModelReader;
export declare const claudeAccountUsage: UsageReader;
export declare const dshListModels: ModelReader;
export declare const opencodeListModels: ModelReader;
export declare const antigravityAccountUsage: UsageReader;
export interface AntigravityAuthStatus {
  readonly kind: 'logged_in' | 'logged_out' | 'unknown';
  readonly source?: string;
  readonly detail?: string;
}
export declare function readAntigravityAuthStatus(
  installation: ReaderInstallation,
  options?: ReaderQueryOptions & { readonly signal?: AbortSignal },
): Promise<AntigravityAuthStatus>;
