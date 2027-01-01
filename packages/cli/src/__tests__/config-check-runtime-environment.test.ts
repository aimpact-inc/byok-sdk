import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runConfigCheckCommand } from '../bin/commands/config-check';

/**
 * #1095: `config check` prints the file's brain environment policy, and
 * #1759 each brain's effective one. It runs no login shell, so it prints no
 * names.
 */

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function check(brainEnvironment: unknown, json = false, extra: object = {}): Promise<{ code: number; out: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-cc-'));
  dirs.push(dir);
  const file = path.join(dir, 'config.json');
  await fs.writeFile(file, JSON.stringify({
    productName: 'Acme', productId: 'acme', serverUrl: 'https://acme.example', storeDir: path.join(dir, 'store'),
    ...(brainEnvironment === undefined ? {} : { brainEnvironment }), ...extra,
  }));
  const lines: string[] = [];
  const code = runConfigCheckCommand(file, { json }, { log: (line) => lines.push(line) });
  return { code, out: lines.join('\n') };
}

it('prints the default and a pass policy as text', async () => {
  const defaults = await check(undefined);
  expect(defaults.code).toBe(0);
  expect(defaults.out).toContain('  brain environment: base=login-shell pass=(none) (names: byok-agent doctor, from the running daemon)');
  const passed = await check({ pass: ['ACME_TOKEN_FILE', 'ACME_*'] });
  expect(passed.out).toContain('  brain environment: base=login-shell pass=ACME_TOKEN_FILE,ACME_* (names: byok-agent doctor, from the running daemon)');
});

it('prints an allowlist policy, and the JSON report carries it with the base spelled out', async () => {
  const text = await check({ base: 'allowlist', allow: ['ACME_HOME'] });
  expect(text.out).toContain('  brain environment: base=allowlist allow=ACME_HOME pass=(none) (names: byok-agent doctor, from the running daemon)');
  const json = JSON.parse((await check({ pass: ['ACME_TOKEN_FILE'] }, true)).out) as { brainEnvironment: unknown };
  expect(json.brainEnvironment).toEqual({ base: 'login-shell', pass: ['ACME_TOKEN_FILE'] });
  const scoped = JSON.parse((await check({ pass: ['ACME_TOKEN_FILE'] }, true, { brains: { claude: { brainEnvironment: { pass: ['ACME_CLAUDE_KEY'] } } } })).out) as {
    brainEnvironment: unknown; effective: { brains: { id: string; brainEnvironment: unknown }[] };
  };
  expect(scoped.brainEnvironment).toEqual({ base: 'login-shell', pass: ['ACME_TOKEN_FILE'] });
  expect(scoped.effective.brains.map((brain) => brain.id)).toEqual(['pi', 'claude', 'codex', 'agy']);
  for (const brain of scoped.effective.brains) {
    expect(brain.brainEnvironment, brain.id).toEqual({ base: 'login-shell', pass: [brain.id === 'claude' ? 'ACME_CLAUDE_KEY' : 'ACME_TOKEN_FILE'] });
  }
});

it('prints no policy when the file would not construct a daemon', async () => {
  const invalid = await check({ pass: ['BYOK_SECRET'] });
  expect(invalid.code).toBe(1);
  expect(invalid.out).not.toContain('brain environment:');
  // A brain this file does not build is still checked, at its own path, as createDaemon checks it.
  const unbuilt = JSON.parse((await check(undefined, true, { brains: { grok: { brainEnvironment: { pass: ['BYOK_X'] } } } })).out) as { ok: boolean; issues: unknown[] };
  expect(unbuilt.ok).toBe(false);
  expect(unbuilt.issues).toEqual([expect.objectContaining({ code: 'invalid_value', path: 'brains.grok.brainEnvironment', message: expect.stringMatching(/^DaemonConfig\.brains\.grok\.brainEnvironment\.pass /) })]);
});
