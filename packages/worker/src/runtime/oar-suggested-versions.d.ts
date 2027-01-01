export interface SuggestedBrainVersionEntry {
  readonly version: string;
  readonly reason: string;
  readonly verifiedAt?: string;
  readonly evidence?: string;
}

export interface SuggestedBrainVersionsManifest {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  /** Runtime IDs from the OAR manifest. */
  readonly runtimes: Readonly<Record<string, SuggestedBrainVersionEntry>>;
}

export interface SuggestedBrainVersionAdvice {
  readonly runtime: string;
  readonly installedVersion: string;
  readonly suggestedMinVersion: string;
  readonly reason: string;
}

/** OAR's live manifest URL for Host-managed refreshes. */
export declare const SUGGESTED_BRAIN_VERSIONS_URL: string;
/** The snapshot bundled with the SDK. */
export declare const suggestedBrainVersions: SuggestedBrainVersionsManifest;
/** Validate decoded JSON. Reject an invalid document and drop invalid runtime rows. */
export declare function parseSuggestedBrainVersions(raw: unknown): SuggestedBrainVersionsManifest | null;
/** Advise when the installed version is readable and strictly below the suggested minimum. */
export declare function checkSuggestedVersion(
  runtimeId: string,
  installedVersion: string | undefined,
  manifest?: SuggestedBrainVersionsManifest,
): SuggestedBrainVersionAdvice | null;
