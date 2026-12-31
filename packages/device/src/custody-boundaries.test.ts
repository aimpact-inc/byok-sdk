/**
 * Static boundaries of key custody: the credential sources add no
 * network listener, never import the dispatch packages, and never log.
 */
import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const PACKAGES = new URL('../../', import.meta.url);

/** Credential sources outside the source roots of device and platform. */
const LISTED = [
  'cli/src/bin/pi-provider-launcher.ts',
  'cli/src/pi-provider-launcher-core.ts',
  'runtime/src/pi-api.ts',
  'runtime/src/pi-model-config.ts',
  'runtime/src/provider-profile-binding.ts',
  'runtime/src/provider-profile.ts',
  'runtime/src/url.ts',
  'worker/src/pi-provider-projection.ts',
];

function shippedSources(): Array<{ path: string; text: string }> {
  const roots = ['device/src/', 'platform/src/'].flatMap((root) => readdirSync(new URL(root, PACKAGES), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts'))
    .map((entry) => `${root}${entry.name}`));
  return [...roots, ...LISTED].map((path) => ({ path, text: readFileSync(new URL(path, PACKAGES), 'utf8') }));
}

function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/(^|[^:])\/\/.*$/gmu, '$1');
}

describe('keys custody boundaries', () => {
  const sources = shippedSources();

  it('opens no network listener', () => {
    expect(sources.filter((file) => /\bcreateServer\b|\.listen\(/u.test(code(file.text))).map((file) => file.path)).toEqual([]);
  });

  it('never imports the dispatch packages', () => {
    expect(sources.filter((file) => /from '@byok-sdk\/(?:cli|host|bot-collaboration)/u.test(code(file.text))).map((file) => file.path)).toEqual([]);
    // Device part modules (#3610) share the device source root and read wire types/schemas; none may import cli, host, or bot-collaboration.
    const custody = sources.filter((file) => !/^device\/src\/(?:(?:agent-home|persona|resident-memory)[^/]*|(?:assertions|blobs|connection|executions|gateway|homes|identity|memory|open-device|profiles|providers|skills|tasks|toolsets)\.ts)$/u.test(file.path));
    expect(custody.filter((file) => /from '@byok-sdk\/wire/u.test(code(file.text))).map((file) => file.path)).toEqual([]);
  });

  it('never writes to the console', () => {
    expect(sources.filter((file) => /\bconsole\./u.test(code(file.text))).map((file) => file.path)).toEqual([]);
  });
});
