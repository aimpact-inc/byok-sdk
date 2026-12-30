/**
 * Runs the shared HPKE vector suite (RFC 9180 A.3.1, bidirectional `@hpke/core`,
 * Project Wycheproof ECDH P-256 + AES-GCM, `rust-hpke` sealed vectors, and
 * `@byok-sdk/core/crypto` one-shot round trip) inside hardened NSH QuickJS
 * (`nsh test`, `Policy::harden`).
 *
 * Mirrors `hpke-bun.test.ts`: when `BYOK_REQUIRE_NSH=1` (set by CI), absence
 * of the pinned `nsh` CLI is a hard failure, never a skip.
 *
 * `packages/core/tests/nsh-quickjs/package.json` sets `"sideEffects": true`
 * because `packages/core/package.json` declares `"sideEffects": false`, which
 * otherwise causes `nsh test`'s bundler to tree-shake its side-effect import
 * of `hpke-vectors.test.ts`.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const NSH_TEST_DIR = fileURLToPath(new URL('../../tests/nsh-quickjs/', import.meta.url));
const NSH_PIN_PATH = path.join(REPO_ROOT, 'examples/desktop-bot-app/scripts/nsh-pin.json');
const REQUIRE_NSH = process.env.BYOK_REQUIRE_NSH === '1';

function isFile(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function pinnedNshCandidates(): string[] {
  try {
    const pin = JSON.parse(readFileSync(NSH_PIN_PATH, 'utf8')) as { commit?: string };
    if (typeof pin.commit !== 'string' || !pin.commit) return [];
    const exe = process.platform === 'win32' ? 'nsh.exe' : 'nsh';
    const root = path.join(REPO_ROOT, '_ops', 'nsh-pinned', pin.commit);
    return [path.join(root, 'nsh', 'bin', exe), path.join(root, 'bin', exe), path.join(root, exe)];
  } catch {
    return [];
  }
}

function resolveNsh(): string | undefined {
  const explicit = process.env.BYOK_TEST_NSH_BIN?.trim();
  if (REQUIRE_NSH && explicit !== undefined) {
    if (!isFile(explicit)) {
      throw new Error(`BYOK_REQUIRE_NSH=1 and BYOK_TEST_NSH_BIN=${explicit} is missing or not a file`);
    }
    return explicit;
  }
  const direct = [
    explicit,
    ...pinnedNshCandidates(),
    path.join(os.homedir(), '.local/bin/nsh'),
    '/opt/homebrew/bin/nsh',
    '/usr/local/bin/nsh',
  ].find(isFile);
  if (direct !== undefined) return direct;
  const probe = spawnSync('nsh', ['--version'], { encoding: 'utf8', timeout: 10_000 });
  if (probe.status === 0) return 'nsh';
  if (REQUIRE_NSH) {
    throw new Error('BYOK_REQUIRE_NSH=1 but no nsh binary was found');
  }
  return undefined;
}

const nshBin = resolveNsh();

describe('Portable SDK entries and crypto vectors under hardened NSH QuickJS (Policy::harden)', () => {
  it.skipIf(nshBin === undefined).each([
    { file: 'direct-channel-vectors.test.ts', passed: 4 },
    { file: 'hpke-vectors.test.ts', passed: 7 },
    { file: 'portable-subpaths.test.ts', passed: 3 },
  ])('runs $file in nsh test', ({ file, passed }) => {
    const result = spawnSync(nshBin!, ['test', path.join(NSH_TEST_DIR, file)], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (result.error) throw result.error;
    expect(result.status, `nsh test failed:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    const combined = `${result.stdout}\n${result.stderr}`;
    expect(combined).toMatch(new RegExp(`\\b${passed} tests?: ${passed} passed, 0 failed\\b`));
  });

  it('is wired into CI targeted and build-test jobs with BYOK_REQUIRE_NSH=1', () => {
    const workflow = readFileSync(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const targeted = workflow.slice(workflow.indexOf('\n  targeted:'), workflow.indexOf('\n  build-test:'));
    const buildTest = workflow.slice(workflow.indexOf('\n  build-test:'), workflow.indexOf('\n  macos-client:'));
    expect(targeted).toContain('BYOK_REQUIRE_NSH=1');
    expect(targeted).toContain('BYOK_TEST_NSH_BIN=');
    expect(buildTest).toContain('*setup-nsh-quickjs-cli');
  });
});
