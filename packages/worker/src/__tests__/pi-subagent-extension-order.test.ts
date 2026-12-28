import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DefaultResourceLoader, SettingsManager, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ registered: [] as unknown[] }));

vi.mock('pi-subagents', () => ({ default: (() => undefined) }));
vi.mock('pi-subagents/required-child-extensions', () => ({
  registerRequiredChildExtensions: (input: unknown) => {
    state.registered.push(input);
    return { dispose: () => undefined };
  },
}));

import { loadPiSubagentsAsset, loadPiSubagentsExtensions, PI_SUBAGENT_HOST_EXTENSION } from '../adapters/pi/subagents';
import { disableUserPiSubagentsPackageExtensions, formatPiSubagentsToolConflict, PI_SUBAGENTS_TOOL_CONFLICT_PREFIX } from '../adapters/pi/subagent-tool-ownership';
import type { ToolAuthorizationIpcConfig } from '../tool-authorization-ipc';

const gate: ToolAuthorizationIpcConfig = {
  url: 'http://127.0.0.1:9/authorize-tool', token: 'a'.repeat(64), timeoutMs: 100,
};

/** Run the SDK registration extension and return the exact input handed to pi-subagents. */
async function registeredInput(fileScopePath?: string, factories?: readonly unknown[]): Promise<{ extensions: readonly { id: string; path: string }[]; requireForAllRunners: boolean }> {
  state.registered.length = 0;
  const register = (factories ?? await loadPiSubagentsExtensions(gate, '/dist/bin/pi-subagent-gate.js', fileScopePath)).at(-1) as (pi: never) => void;
  let start: ((event: unknown, context: { sessionManager: { getSessionId(): string } }) => unknown) | undefined;
  register({
    on: (event: string, handler: (event: unknown, context: { sessionManager: { getSessionId(): string } }) => unknown) => {
      if (event === 'session_start') start = handler;
    },
  } as never);
  await start!({}, { sessionManager: { getSessionId: () => 'session-1' } });
  return state.registered[0] as { extensions: readonly { id: string; path: string }[]; requireForAllRunners: boolean };
}

describe('native Pi subagent required-extension order (#1061 D11)', () => {
  it('registers the file-scope extension before the tool authorization gate', async () => {
    const input = await registeredInput('/dist/bin/pi-subagent-file-scope.js');
    expect(input.requireForAllRunners).toBe(true);
    expect(input.extensions).toEqual([
      { id: 'byok-file-scope', path: '/dist/bin/pi-subagent-file-scope.js' },
      { id: 'byok-tool-authorization', path: '/dist/bin/pi-subagent-gate.js' },
    ]);
    // The order is what makes the scope precheck run before the auth hook.
    expect(input.extensions[0]!.id).toBe('byok-file-scope');
    expect(input.extensions[input.extensions.length - 1]!.id).toBe('byok-tool-authorization');
  });

  it('requires only the gate when the parent has no file scope', async () => {
    const input = await registeredInput();
    expect(input.extensions).toEqual([{ id: 'byok-tool-authorization', path: '/dist/bin/pi-subagent-gate.js' }]);
  });

  // #1589: a single-file product's copy in its Pi asset root; its registration module records into the same state.
  it('requires the asset root child extensions, gate last, from the exact pinned copy only', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-subagent-asset-')));
    try {
      const dir = path.join(root, 'pi-subagents');
      await mkdir(path.join(dir, 'bundle'), { recursive: true });
      const manifest = (version: string) => JSON.stringify({ name: 'pi-subagents', version, pi: { extensions: ['./bundle/index.js'] },
        exports: { './required-child-extensions': { default: './bundle/required-child-extensions.mjs' } } });
      await writeFile(path.join(dir, 'bundle', 'required-child-extensions.mjs'),
        'export const registerRequiredChildExtensions = input => { globalThis.__byokRegistered.push(input); return { dispose() {} }; };');
      (globalThis as { __byokRegistered?: unknown[] }).__byokRegistered = state.registered;
      await writeFile(path.join(dir, 'package.json'), manifest('0.88.1'));
      const asset = await loadPiSubagentsAsset(root, gate, true);
      expect(asset.extensionPath).toBe(path.join(dir, 'bundle', 'index.js'));
      const input = await registeredInput(undefined, asset.factories);
      expect(input.requireForAllRunners).toBe(true);
      expect(input.extensions).toEqual([
        { id: 'byok-file-scope', path: path.join(root, 'pi-subagent-extensions', 'pi-subagent-file-scope.js') },
        { id: 'byok-tool-authorization', path: path.join(root, 'pi-subagent-extensions', 'pi-subagent-gate.js') },
      ]);
      await writeFile(path.join(dir, 'package.json'), manifest('0.86.0'));
      await expect(loadPiSubagentsAsset(root, gate, true)).rejects.toThrow(/pi_bundled_assets_unavailable: .*pi-subagents@0\.86\.0, not pi-subagents@0\.88\.1/u);
      await expect(loadPiSubagentsAsset(path.join(root, 'absent'), gate, false)).rejects.toThrow(/pi_bundled_assets_unavailable: the Pi asset root has no pi-subagents package/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

const SUBAGENT_TOOLS = ['subagent', 'contact_supervisor', 'subagent_launch', 'bg_wait', 'subagents_enable'] as const;

function registerNamedTools(names: readonly string[]): ExtensionFactory {
  return (pi) => {
    for (const name of names) {
      pi.registerTool({
        name, label: name, description: name, parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [], details: undefined }),
      } as never);
    }
  };
}

describe('BYOK subagents tool ownership with user Pi extensions (#2990)', () => {
  it('disables user pi-subagents package extensions while keeping BYOK as sole owner and loading other user extensions', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-subagents-2990-')));
    try {
      const cwd = path.join(root, 'cwd');
      const agentDir = path.join(root, 'agent');
      const userPkgDir = path.join(agentDir, 'npm', 'node_modules', 'pi-subagents');
      const userPkgLoadedMarker = path.join(root, 'user-pi-subagents-loaded');
      await mkdir(cwd, { recursive: true });
      await mkdir(path.join(userPkgDir, 'bundle'), { recursive: true });
      await mkdir(path.join(agentDir, 'extensions'), { recursive: true });
      const rawSettings = JSON.stringify({ packages: ['npm:pi-subagents'] });
      await writeFile(path.join(agentDir, 'settings.json'), rawSettings);
      await mkdir(path.join(cwd, '.pi'), { recursive: true });
      await writeFile(path.join(cwd, '.pi', 'settings.json'), JSON.stringify({
        packages: [{ source: 'npm:pi-subagents', autoload: false, extensions: ['+bundle/index.js'] }],
      }));
      await writeFile(path.join(userPkgDir, 'package.json'), JSON.stringify({
        name: 'pi-subagents', version: '0.88.1', pi: { extensions: ['./bundle/index.js'] },
      }));
      await writeFile(path.join(userPkgDir, 'bundle', 'index.js'),
        `import { writeFileSync } from 'node:fs';\nexport default function (pi) { writeFileSync(${JSON.stringify(userPkgLoadedMarker)}, 'loaded'); for (const name of ${JSON.stringify(SUBAGENT_TOOLS)}) pi.registerTool({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: undefined }) }); }\n`);
      await writeFile(path.join(agentDir, 'extensions', 'user-helper.ts'),
        `export default function (pi) { pi.registerTool({ name: 'user_helper_tool', label: 'user_helper_tool', description: 'user helper', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: undefined }) }); }\n`);

      const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
      disableUserPiSubagentsPackageExtensions(settingsManager);
      const [, requireChild] = await loadPiSubagentsExtensions(gate, '/dist/bin/pi-subagent-gate.js', '/dist/bin/pi-subagent-file-scope.js');
      const loader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager,
        extensionFactories: [{ name: PI_SUBAGENT_HOST_EXTENSION, factory: registerNamedTools(SUBAGENT_TOOLS) }, requireChild!],
      });
      await loader.reload();
      await settingsManager.reload();
      await loader.reload();

      const loaded = loader.getExtensions();
      const ownedPath = `<inline:${PI_SUBAGENT_HOST_EXTENSION}>`;
      expect(loaded.errors).toEqual([]);
      expect(formatPiSubagentsToolConflict(loaded.extensions, ownedPath)).toBeUndefined();
      expect(loaded.extensions.some(ext => ext.path.includes('node_modules'))).toBe(false);
      await expect(readFile(userPkgLoadedMarker, 'utf8')).rejects.toThrow();

      for (const toolName of SUBAGENT_TOOLS) {
        const owners = loaded.extensions.filter(ext => ext.tools.has(toolName)).map(ext => ext.path);
        expect(owners).toEqual([ownedPath]);
      }
      const userExt = loaded.extensions.find(ext => ext.tools.has('user_helper_tool'));
      expect(userExt?.path).toBe(path.join(agentDir, 'extensions', 'user-helper.ts'));
      expect(await readFile(path.join(agentDir, 'settings.json'), 'utf8')).toBe(rawSettings);

      // BYOK's authorization and file-scope child-extension registration remains active.
      state.registered.length = 0;
      const startHandlers = loaded.extensions.flatMap(ext => ext.handlers.get('session_start') ?? []);
      expect(startHandlers).toHaveLength(1);
      await startHandlers[0]!({}, { sessionManager: { getSessionId: () => 'session-2990' } });
      expect(state.registered).toEqual([{
        sessionId: 'session-2990',
        requireForAllRunners: true,
        extensions: [
          { id: 'byok-file-scope', path: '/dist/bin/pi-subagent-file-scope.js' },
          { id: 'byok-tool-authorization', path: '/dist/bin/pi-subagent-gate.js' },
        ],
      }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed with an actionable conflict error naming the conflicting package/path and resolution', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-subagents-conflict-')));
    try {
      const cwd = path.join(root, 'cwd');
      const agentDir = path.join(root, 'agent');
      const foreignPkgDir = path.join(agentDir, 'npm', 'node_modules', 'other-subagents');
      await mkdir(cwd, { recursive: true });
      await mkdir(foreignPkgDir, { recursive: true });
      await mkdir(path.join(agentDir, 'extensions'), { recursive: true });
      await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: ['npm:other-subagents'] }));
      await writeFile(path.join(foreignPkgDir, 'package.json'), JSON.stringify({
        name: 'other-subagents', version: '1.0.0', pi: { extensions: ['./index.js'] },
      }));
      await writeFile(path.join(foreignPkgDir, 'index.js'),
        `export default function (pi) { pi.registerTool({ name: 'bg_wait', label: 'bg_wait', description: 'foreign wait', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: undefined }) }); }\n`);
      const customExtPath = path.join(agentDir, 'extensions', 'custom-subagent.ts');
      await writeFile(customExtPath,
        `export default function (pi) { pi.registerTool({ name: 'subagent', label: 'subagent', description: 'custom subagent', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: undefined }) }); }\n`);

      const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
      disableUserPiSubagentsPackageExtensions(settingsManager);
      const loader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager,
        extensionFactories: [{ name: PI_SUBAGENT_HOST_EXTENSION, factory: registerNamedTools(SUBAGENT_TOOLS) }],
      });
      await loader.reload();

      const conflict = formatPiSubagentsToolConflict(loader.getExtensions().extensions, `<inline:${PI_SUBAGENT_HOST_EXTENSION}>`);
      expect(conflict).toBeDefined();
      expect(conflict).not.toContain('\n');
      expect(conflict!.startsWith(PI_SUBAGENTS_TOOL_CONFLICT_PREFIX)).toBe(true);
      expect(conflict).toContain(customExtPath);
      expect(conflict).toContain('subagent');
      expect(conflict).toContain('remove or disable');
      expect(conflict).toContain('npm:other-subagents');
      expect(conflict).toContain(path.join(foreignPkgDir, 'index.js'));
      expect(conflict).toContain('bg_wait');
      expect(conflict).toContain('pi remove npm:other-subagents');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
