interface OarRuntimeIds {
  readonly runtime: string;
  readonly minimums: readonly string[];
}

// SDK adapter IDs map to published @botiverse/oar runtime IDs and SDK minimum keys.
export const OAR_RUNTIME_IDS: ReadonlyMap<string, OarRuntimeIds> = new Map<string, OarRuntimeIds>([
  ['claude', { runtime: 'claude', minimums: ['claude'] }],
  ['codex', { runtime: 'codex', minimums: ['codex'] }],
  ['agy', { runtime: 'antigravity', minimums: ['agy'] }],
  ['grok', { runtime: 'grok', minimums: ['grok'] }],
  ['dsh', { runtime: 'dsh', minimums: ['dsh'] }],
  ['pi', { runtime: 'pi', minimums: ['pi'] }],
  // One adapter, two independently qualified native lines.
  ['opencode', { runtime: 'opencode', minimums: ['opencode1', 'opencode2'] }],
]);
