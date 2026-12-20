import type { PluginManifestErrorCode, PluginManifestIssue } from '@byok-sdk/protocol/plugin-manifest';
import { PLUGIN_MANIFEST_MAX_ISSUES } from '@byok-sdk/protocol/plugin-manifest';

const DETAIL_MAX_LENGTH = 256;

/** Collects one plugin's issues: deduplicated, at most {@link PLUGIN_MANIFEST_MAX_ISSUES}. */
export class PluginIssueSink {
  readonly #issues: PluginManifestIssue[] = [];
  readonly #seen = new Set<string>();

  add(code: PluginManifestErrorCode, pointer: string, detail: string): void {
    if (this.#issues.length >= PLUGIN_MANIFEST_MAX_ISSUES) return;
    const key = `${code}\0${pointer}\0${detail}`;
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    const cut = detail.length > DETAIL_MAX_LENGTH ? `${detail.slice(0, DETAIL_MAX_LENGTH - 1)}…` : detail;
    this.#issues.push(Object.freeze({ code, pointer, detail: cut }));
  }

  get empty(): boolean {
    return this.#issues.length === 0;
  }

  list(): readonly PluginManifestIssue[] {
    return Object.freeze([...this.#issues]);
  }
}

const token = (key: string | number): string => String(key).replace(/~/gu, '~0').replace(/\//gu, '~1');

/** JSON Pointer from path tokens. */
export function pointerOf(...tokens: readonly (string | number)[]): string {
  return tokens.map(item => `/${token(item)}`).join('');
}
