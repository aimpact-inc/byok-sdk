import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../adapters/claude/claude-adapter';
import { CodexAdapter } from '../adapters/codex/codex-adapter';
import { DshAdapter } from '../adapters/dsh/dsh-adapter';
import { AgyAdapter } from '../adapters/antigravity/agy-adapter';
import { MINIMUM_AGY_VERSION } from '../adapters/antigravity/agy-version';
import { resolveAgyBin } from '../adapters/antigravity/resolve-bin';
import { resolveOpenCodeBin } from '../adapters/opencode/resolve-bin';
import { GrokAdapter } from '../adapters/grok/grok-adapter';
import { PiAdapter } from '../adapters/pi/pi-adapter';
import { resolveRuntimeCommand, runtimeExecutableFields } from '../adapters/runtime-executable';
import { validateRuntimeDetectResult } from '@byok-sdk/runtime/internal';
import type { DriverHost } from '../adapters/runtime-session.js';
import { npmNodeShim } from './fixtures/npm-node-shim';

const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const windows = process.platform === 'win32';
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** A short real directory, so fixture socket paths stay under the platform length limit. */
async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(windows ? os.tmpdir() : '/tmp', prefix));
  dirs.push(dir);
  return fs.realpath(dir);
}

it('built-in resolvers reject a missing runtime instead of passing a bare name to spawn', async () => {
  const home = await tempDir('bh-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('LOCALAPPDATA', home);
  vi.stubEnv('BYOK_AGY_BIN', '');
  vi.stubEnv('BYOK_OPENCODE_BIN', '');
  expect(() => resolveAgyBin({ PATH: 'relative-bin' })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  expect(() => resolveOpenCodeBin({ PATH: 'relative-bin', HOME: home })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

it.skipIf(!windows)('agy: Windows ignores batch files and finds native PATH entries', async () => {
  const local = await tempDir('ba-');
  const bin = await tempDir('bp-');
  const official = path.join(local, 'agy', 'bin', 'agy.exe');
  await fs.mkdir(path.dirname(official), { recursive: true });
  await fs.writeFile(official, '');
  await fs.writeFile(path.join(bin, 'agy.cmd'), '');
  await fs.writeFile(path.join(bin, 'agy.bat'), '');
  vi.stubEnv('LOCALAPPDATA', local);
  vi.stubEnv('BYOK_AGY_BIN', '');
  expect(resolveAgyBin({ PATH: bin, PATHEXT: '.CMD;.BAT;.EXE;.COM' })).toEqual({ command: official, source: 'path' });
  for (const ext of ['exe', 'com']) {
    await fs.writeFile(path.join(bin, `agy.${ext}`), '');
    expect(resolveAgyBin({ PATH: bin, PATHEXT: '.CMD;.BAT;.EXE;.COM' })).toEqual({ command: path.join(bin, `agy.${ext}`), source: 'path' });
    await fs.unlink(path.join(bin, `agy.${ext}`));
  }
});

interface Case {
  readonly id: string;
  readonly envName: string;
  readonly fixture: string;
  /** Built without `resolveBin`; the runtime environment searches the live PATH. */
  readonly create: () => Promise<DriverHost>;
}

const allowlist = { base: 'allowlist' as const };
const CASES: readonly Case[] = [
  { id: 'claude', envName: 'BYOK_CLAUDE_BIN', fixture: fixture('fake-claude.mjs'), create: async () => new ClaudeAdapter({ runtimeEnvironment: allowlist }) },
  { id: 'codex', envName: 'BYOK_CODEX_BIN', fixture: fixture('fake-codex.mjs'), create: async () => new CodexAdapter({ runtimeEnvironment: allowlist }) },
  { id: 'grok', envName: 'BYOK_GROK_BIN', fixture: fixture('fake-acp-agent.mjs'), create: async () => new GrokAdapter({ runtimeEnvironment: allowlist }) },
  {
    id: 'agy', envName: 'BYOK_AGY_BIN', fixture: fixture('fake-acp-agent.mjs'),
    create: async () => {
      vi.stubEnv('FAKE_ACP_VERSION', MINIMUM_AGY_VERSION);
      return new AgyAdapter({ resolveKey: async () => 'fixture-key', home: await tempDir('ba-'), runtimeEnvironment: { ...allowlist, pass: ['FAKE_ACP_*'] } });
    },
  },
  {
    id: 'dsh', envName: 'BYOK_DSH_BIN', fixture: fixture('fake-dsh.mjs'),
    create: async () => new DshAdapter({ resolveKey: async () => 'fixture-key', home: await tempDir('bd-'), model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, runtimeEnvironment: allowlist }),
  },
];

/**
 * #1103 O10: detection reports the executable its own resolution chose and
 * ran. A `BYOK_<RUNTIME>_BIN` override names an absolute path; a bare name
 * is found by the OS at spawn, so detection reports only the `path` source
 * and never searches PATH again for a path to show.
 */
describe.skipIf(windows)('runtime detection reports the executable it ran', () => {
  for (const runtime of CASES) {
    it(`${runtime.id}: an env override reports its path and source env`, async () => {
      vi.stubEnv(runtime.envName, runtime.fixture);
      expect(await (await runtime.create()).detect()).toMatchObject({
        kind: 'available', executablePath: runtime.fixture, executableSource: 'env',
      });
    });

    it(`${runtime.id}: a PATH lookup reports source path and no path`, async () => {
      const bin = await tempDir('bp-');
      await fs.symlink(runtime.fixture, path.join(bin, runtime.id));
      vi.stubEnv(runtime.envName, '');
      vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
      const detected = await (await runtime.create()).detect();
      expect(detected).toMatchObject({ kind: 'available', executableSource: 'path' });
      if (runtime.id === 'agy') expect(detected).toHaveProperty('executablePath', path.join(bin, 'agy'));
      else expect(detected).not.toHaveProperty('executablePath');
    });
  }

  it('agy: the official install location is used only when PATH has no agy', async () => {
    const home = await tempDir('bh-');
    const official = path.join(home, '.local', 'bin', 'agy');
    await fs.mkdir(path.dirname(official), { recursive: true });
    await fs.writeFile(official, '', { mode: 0o755 });
    vi.stubEnv('HOME', home);
    vi.stubEnv('BYOK_AGY_BIN', '');
    expect(resolveAgyBin({ PATH: await tempDir('bp-') })).toEqual({ command: official, source: 'path' });
    expect(resolveAgyBin({ PATH: path.dirname(official) })).toEqual({ command: official, source: 'path' });
  });

  it('agy: an inexecutable PATH entry falls back to the official install', async () => {
    const home = await tempDir('bh-');
    const official = path.join(home, '.local', 'bin', 'agy');
    const bin = await tempDir('bp-');
    await fs.mkdir(path.dirname(official), { recursive: true });
    await fs.writeFile(official, '', { mode: 0o755 });
    await fs.writeFile(path.join(bin, 'agy'), '', { mode: 0o644 });
    vi.stubEnv('HOME', home);
    vi.stubEnv('BYOK_AGY_BIN', '');
    vi.stubEnv('PATH', path.dirname(official));
    expect(resolveAgyBin({ PATH: bin })).toEqual({ command: official, source: 'path' });
  });

  it('pi: a Host resolveBin reports source config, because the pi-rpc lane launches that file', async () => {
    const fakePi = fixture('fake-pi.mjs');
    expect(await new PiAdapter({ resolveBin: () => ({ command: fakePi, source: 'env' }) }).detect()).toMatchObject({
      kind: 'available', executablePath: fakePi, executableSource: 'config',
    });
  });

  it('pi: BYOK_PI_BIN alone reports no executable, because every lane then launches an SDK entry', async () => {
    vi.stubEnv('BYOK_PI_BIN', fixture('fake-pi.mjs'));
    const detected = await new PiAdapter().detect();
    expect(detected).toMatchObject({ kind: 'available' });
    expect(detected).not.toHaveProperty('executablePath');
    expect(detected).not.toHaveProperty('executableSource');
  });

  it('claude: the Host resolveBin option reports source config', async () => {
    const fakeClaude = fixture('fake-claude.mjs');
    expect(await new ClaudeAdapter({ resolveBin: () => ({ command: fakeClaude, source: 'path' }) }).detect()).toMatchObject({
      kind: 'available', executablePath: fakeClaude, executableSource: 'config',
    });
  });

  it('an unavailable runtime reports no executable', async () => {
    expect(await new ClaudeAdapter({ resolveBin: () => ({ command: '/nonexistent/claude', source: 'path' }) }).detect())
      .toEqual({ kind: 'not-found' });
  });
});

/**
 * On win32 the adapter's own `resolveRuntimeInvocation` finds Claude and
 * Codex on PATH (PATH order, then PATHEXT), so a bare name reports the file
 * it found: here the npm `.cmd` shim, which the launch runs through node.
 */
describe.runIf(windows)('win32 PATH lookup reports the file the invocation found', () => {
  for (const runtime of CASES.filter((candidate) => candidate.id === 'claude' || candidate.id === 'codex')) {
    it(`${runtime.id}: an npm shim on PATH reports source path and the .cmd path`, async () => {
      const bin = await tempDir('bp-');
      const entry = `${runtime.id}-entry.mjs`;
      await fs.writeFile(path.join(bin, entry), `await import(${JSON.stringify(pathToFileURL(runtime.fixture).href)});\n`);
      await fs.writeFile(path.join(bin, `${runtime.id}.cmd`), npmNodeShim(entry));
      vi.stubEnv(runtime.envName, '');
      vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
      expect(await (await runtime.create()).detect()).toMatchObject({
        kind: 'available', executableSource: 'path', executablePath: path.join(bin, `${runtime.id}.cmd`),
      });
    });
  }
});

describe('runtime executable fields', () => {
  it('names no path for a relative command', () => {
    const relative = resolveRuntimeCommand(undefined, () => ({ command: 'tools/claude', source: 'env' as const }));
    expect(runtimeExecutableFields(relative, relative.bin.command)).toEqual({ executableSource: 'env' });
  });

  it('accepts an absolute path with its source and rejects every other shape', () => {
    const absolute = path.resolve('/opt/claude/bin/claude');
    expect(validateRuntimeDetectResult({ kind: 'available', executablePath: absolute, executableSource: 'env' }))
      .toEqual({ kind: 'available', executablePath: absolute, executableSource: 'env' });
    expect(validateRuntimeDetectResult({ kind: 'available', executableSource: 'path' })).toEqual({ kind: 'available', executableSource: 'path' });
    for (const invalid of [
      { kind: 'available', executablePath: absolute },
      { kind: 'available', executablePath: 'claude', executableSource: 'path' },
      { kind: 'available', executablePath: `${absolute}\n`, executableSource: 'env' },
      { kind: 'available', executablePath: absolute, executableSource: 'package' },
      { kind: 'not-found', executablePath: absolute, executableSource: 'env' },
    ]) {
      expect(() => validateRuntimeDetectResult(invalid), JSON.stringify(invalid)).toThrow(TypeError);
    }
  });
});
