import { testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeAdapterOptions } from '../adapters/claude/claude-adapter';
import type { CodexAdapterOptions } from '../adapters/codex/codex-adapter';
import type { AgyAdapterOptions } from '../adapters/antigravity/agy-adapter';
import type { DshAdapterOptions } from '../adapters/dsh/dsh-adapter';
import type { GrokAdapterOptions } from '../adapters/grok/grok-adapter';
import type { PiAdapterOptions } from '../adapters/pi/pi-adapter';
import { createBrains, type BrainAdaptersConfig } from '../adapters/index';
import type { DriverDescriptor } from '../adapters/runtime-session.js';
import type { Brain } from '@byok-sdk/brain';
import type { DaemonConfig } from '@byok-sdk/device/internal';
import { createTestEngine } from '../../../cli/src/__tests__/fixtures/test-device.js';
import { DaemonConfigInvalidError } from '@byok-sdk/brain';
import { DAEMON_CONFIG_SCHEMA } from '../../../device/src/daemon/config-schema/schema.generated.js';
import type {
  DaemonConfigJsonSchema,
} from '../../../device/src/daemon/config-schema/schema-types.js';

/**
 * #1315: `createBrains` builds the adapters `createDaemon` builds.
 * Recording subclasses capture each constructor's options.
 */
const constructed = vi.hoisted(() => [] as Array<{ id: string; options: unknown }>);
vi.mock('../adapters/pi/pi-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adapters/pi/pi-adapter')>();
  class RecordingPiAdapter extends actual.PiAdapter {
    constructor(options: PiAdapterOptions = {}) { super(options); constructed.push({ id: 'pi', options }); }
  }
  return { ...actual, PiAdapter: RecordingPiAdapter };
});
vi.mock('../adapters/claude/claude-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adapters/claude/claude-adapter')>();
  class RecordingClaudeAdapter extends actual.ClaudeAdapter {
    constructor(options: ClaudeAdapterOptions = {}) { super(options); constructed.push({ id: 'claude', options }); }
  }
  return { ...actual, ClaudeAdapter: RecordingClaudeAdapter };
});
vi.mock('../adapters/codex/codex-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adapters/codex/codex-adapter')>();
  class RecordingCodexAdapter extends actual.CodexAdapter {
    constructor(options: CodexAdapterOptions = {}) { super(options); constructed.push({ id: 'codex', options }); }
  }
  return { ...actual, CodexAdapter: RecordingCodexAdapter };
});
vi.mock('../adapters/grok/grok-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adapters/grok/grok-adapter')>();
  class RecordingGrokAdapter extends actual.GrokAdapter {
    constructor(options: GrokAdapterOptions = {}) { super(options); constructed.push({ id: 'grok', options }); }
  }
  return { ...actual, GrokAdapter: RecordingGrokAdapter };
});
vi.mock('../adapters/antigravity/agy-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adapters/antigravity/agy-adapter')>();
  class RecordingAgyAdapter extends actual.AgyAdapter {
    constructor(options: AgyAdapterOptions) { super(options); constructed.push({ id: 'agy', options }); }
  }
  return { ...actual, AgyAdapter: RecordingAgyAdapter };
});
vi.mock('../adapters/dsh/dsh-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adapters/dsh/dsh-adapter')>();
  class RecordingDshAdapter extends actual.DshAdapter {
    constructor(options: DshAdapterOptions) { super(options); constructed.push({ id: 'dsh', options }); }
  }
  return { ...actual, DshAdapter: RecordingDshAdapter };
});

afterEach(() => { constructed.splice(0); });

const versionPolicy = { minimumVersion: '1.0.0' } as const;
const DSH = { home: path.join(os.tmpdir(), 'byok-dsh-home'), model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, resolveKey: async () => 'fixture-dsh-key' };
const AGY = { home: path.join(os.tmpdir(), 'byok-agy-home'), resolveKey: async () => 'fixture-agy-key' };
const FACTORY_CONFIG: BrainAdaptersConfig = {
  nativeAssetRoot: path.join(os.tmpdir(), 'byok-native-assets'),
  brainAllowlist: ['pi', 'claude', 'codex', 'grok', 'dsh', 'agy'],
  brains: {
    pi: { agentUserContext: 'excluded', versionPolicy, packageDir: path.join(os.tmpdir(), 'byok-pi-assets') },
    claude: { agentUserContext: 'excluded', agentSessionPersistence: 'disabled', versionPolicy },
    codex: { agentUserMcpServers: 'excluded', versionPolicy },
    grok: { compatInstructions: 'disabled', agentUserMcpServers: 'excluded', versionPolicy },
    dsh: { ...DSH, sandbox: 'read-only', versionPolicy },
    agy: { ...AGY, model: 'gemini-3.8-flash', versionPolicy },
  },
  brainEnvironment: { base: 'allowlist', allow: ['LANG'], pass: ['HTTPS_PROXY'] },
  piByokLauncher: { command: '/opt/byok-pi-provider-launcher', profileDbPath: path.join(os.tmpdir(), 'providers.sqlite'), sessionDir: path.join(os.tmpdir(), 'pi-sessions') },
  codexSandbox: 'read-only',
};

function daemonConfig(extra: BrainAdaptersConfig): DaemonConfig {
  return {
    localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'brain-adapters-test',
    serverUrl: 'http://127.0.0.1:1', agentHome: testAgentHomeConfig(), storage: { scratchRoot: testScratchRoot() },
    storeDir: path.join(os.tmpdir(), 'byok-brain-adapters-store'), ...extra,
  };
}

function driverOf(brain: Brain): DriverDescriptor {
  return (brain as unknown as { readonly driverDescriptor: DriverDescriptor }).driverDescriptor;
}

function expectInvalid(config: BrainAdaptersConfig, path: string, message: RegExp): void {
  let error: unknown;
  try { createBrains(config); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(DaemonConfigInvalidError);
  expect((error as DaemonConfigInvalidError).issues).toContainEqual(expect.objectContaining({ code: 'invalid_value', path, message: expect.stringMatching(message) }));
}

describe('createBrains', () => {
  it.each(['inherit', 'excluded'] as const)('projects %s user context through the factory', agentUserContext => {
    const adapters = createBrains({ brainAllowlist: ['pi', 'claude', 'codex'], brains: { pi: { agentUserContext }, claude: { agentUserContext }, codex: { agentUserContext } } });
    expect(adapters.map((brain) => { const d = driverOf(brain); return [d.id, d.capabilities.isolation?.userInstructions, d.capabilities.isolation?.userMemory]; }))
      .toEqual(['pi', 'claude', 'codex'].map(id => [id, agentUserContext === 'excluded', id === 'pi' || agentUserContext === 'excluded']));
  });

  it('builds the adapter set createDaemon builds from the same configuration', () => {
    const adapters = createBrains(FACTORY_CONFIG);
    const factory = constructed.splice(0);
    createTestEngine(daemonConfig(FACTORY_CONFIG));
    expect(factory.map(({ id }) => id)).toEqual(['pi', 'claude', 'codex', 'grok', 'dsh', 'agy']);
    expect(constructed).toEqual(factory);
    expect(adapters.map((adapter) => driverOf(adapter).versionPolicy)).toEqual([versionPolicy, versionPolicy, versionPolicy, versionPolicy, versionPolicy, versionPolicy]);
    expect(factory[0]?.options).toMatchObject({ agentUserContext: 'excluded' });
    expect(factory.at(-2)?.options).toMatchObject({ ...DSH, sandbox: 'read-only', versionPolicy });
    expect(factory.at(-1)?.options).toMatchObject({ ...AGY, model: 'gemini-3.8-flash', versionPolicy });
  });

  it('builds dsh only when listed, and needs brains.dsh when it is', () => {
    expect(createBrains({ brains: { dsh: DSH } }).map((adapter) => adapter.descriptor().id)).toEqual(['pi', 'claude', 'codex', 'agy']);
    expect(() => createBrains({ brainAllowlist: ['dsh'] })).toThrow(expect.objectContaining({
      issues: [expect.objectContaining({ code: 'missing_required', path: 'brains.dsh' })],
    }));
  });

  it('builds agy by default on native Google sign-in, and adds byok when home and resolveKey are configured', () => {
    const nativeOnly = createBrains({}).find((adapter) => adapter.descriptor().id === 'agy');
    expect(nativeOnly && driverOf(nativeOnly).selectionModes).toEqual(['device-default', 'subscription']);
    expect(nativeOnly && driverOf(nativeOnly)).not.toHaveProperty('byokProviderId');
    expect(createBrains({ brainAllowlist: ['agy'] }).map((adapter) => driverOf(adapter).selectionModes)).toEqual([['device-default', 'subscription']]);
    const withModel = createBrains({ brains: { agy: { model: 'gemini-3.8-flash' } } }).find((adapter) => adapter.descriptor().id === 'agy');
    expect(withModel && driverOf(withModel).selectionModes).toEqual(['device-default', 'subscription']);
    const configured = createBrains({ brains: { agy: AGY } }).find((adapter) => adapter.descriptor().id === 'agy');
    expect(configured && driverOf(configured)).toMatchObject({ selectionModes: ['device-default', 'subscription', 'byok'], byokProviderId: 'google' });
    expect(createBrains({ brainAllowlist: ['pi'] }).map((adapter) => adapter.descriptor().id)).toEqual(['pi']);
    expectInvalid({ brains: { agy: { model: '   ' } } }, 'brains.agy', /must not be blank/);
    expectInvalid({ brainAllowlist: ['agy'], brains: { agy: { ...AGY, home: 'relative' } } }, 'brains.agy', /absolute/);
    expectInvalid({ brains: { agy: { ...AGY, home: 1 as never } } }, 'brains.agy.home', /a string/);
  });

  it('reports what the dsh adapter refuses as a config issue', () => {
    expectInvalid({ brainAllowlist: ['dsh'], brains: { dsh: { ...DSH, home: 'relative', resolveKey: AGY.resolveKey } } }, 'brains.dsh', /home must be an absolute path/);
    expectInvalid({ brains: { dsh: { ...DSH, home: 1 as never } } }, 'brains.dsh.home', /a string/);
    expectInvalid({ brains: { dsh: { home: DSH.home } as never } }, 'brains.dsh.model', /an object/);
    expectInvalid({ brains: { dsh: { ...DSH, sandbox: 'auto' as never } } }, 'brains.dsh.sandbox', /one of "read-only"/);
    expectInvalid({ brains: { dsh: { ...DSH, sandbox: 'danger-full-access' as never } } }, 'brains.dsh.sandbox', /runWithoutAsking/);
    expect(constructed).toHaveLength(0);
  });

  it.each(['dsh', 'agy'] as const)('reports a missing %s resolver before constructing the adapter', id => {
    const options = id === 'dsh' ? DSH : AGY;
    expectInvalid({ brains: { [id]: { ...options, resolveKey: undefined } } }, `brains.${id}.resolveKey`, /must be a function/);
    expect(constructed).toHaveLength(0);
  });

  it('throws a TypeError for an invalid codexSandbox or brainEnvironment', () => {
    expect(() => createBrains({ codexSandbox: 'yolo' as never })).toThrow(TypeError);
    expect(() => createBrains({ brainEnvironment: { base: 'inherit' } as never })).toThrow(TypeError);
    expect(constructed).toHaveLength(0);
  });

  it('refuses a relative packageDir, a pass of PI_PACKAGE_DIR, the durable lane and any other invalid value', () => {
    expectInvalid({ brains: { pi: { packageDir: 'pi-assets' } } }, 'brains.pi.packageDir', /absolute path/);
    expectInvalid({ brainEnvironment: { pass: ['PATH', 'PI_PACKAGE_DIR'] } }, 'brainEnvironment.pass', /brains\.pi\.packageDir/);
    expectInvalid({ brains: { pi: { durableLane: true } as never } }, 'brains.pi.durableLane', /only the SDK daemon builds the durable Pi lane/);
    expectInvalid({ brains: { claude: { agentSessionPersistence: 'off' as never } } }, 'brains.claude.agentSessionPersistence', /one of "disabled", "enabled"/);
    expectInvalid({ brainAllowlist: 'pi' as never }, 'brainAllowlist', /an array of strings/);
    expect(constructed).toHaveLength(0);
  });

  it('createDaemon refuses a relative packageDir and a pass of PI_PACKAGE_DIR the same way', () => {
    expect(() => createTestEngine(daemonConfig({ brains: { pi: { packageDir: 'pi-assets' } } }))).toThrow(DaemonConfigInvalidError);
    expect(() => createTestEngine(daemonConfig({ brainEnvironment: { pass: ['PI_PACKAGE_DIR'] } }))).toThrow(/must not name PI_PACKAGE_DIR; set brains\.pi\.packageDir/);
  });
});

/**
 * Drift: every constructor option of an adapter the factory builds is either
 * expressible in `DaemonConfig` (a `brains.<id>` field or a top-level key
 * the factory takes) or listed as embedded-only. A new option fails the
 * typecheck until it is classified here.
 */
type OptionSource = `brains.${string}` | keyof BrainAdaptersConfig | 'embedded-only';
const OPTION_SOURCES = {
  pi: {
    agentUserContext: 'brains.pi.agentUserContext', agentExtensionPaths: 'embedded-only',
    nativeAssetRoot: 'nativeAssetRoot', brainEnvironment: 'brainEnvironment', packageDir: 'brains.pi.packageDir',
    durableLane: 'brains.pi.durableLane', resolveBin: 'embedded-only', spawnFn: 'embedded-only', byokLauncher: 'piByokLauncher',
    sdkHelperHost: 'sdkHelperHost', validateProviderProfileBinding: 'embedded-only', versionPolicy: 'brains.pi.versionPolicy',
  } satisfies Record<keyof PiAdapterOptions, OptionSource>,
  claude: {
    brainInstallRoot: 'brainInstallRoot',
    byok: 'embedded-only',
    nativeAssetRoot: 'nativeAssetRoot', brainEnvironment: 'brainEnvironment', resolveBin: 'embedded-only', spawnFn: 'embedded-only',
    interruptTimeoutMs: 'embedded-only', maxRetainedBytes: 'embedded-only', nativeInteractions: 'embedded-only', agentUserContext: 'brains.claude.agentUserContext',
    agentSessionPersistence: 'brains.claude.agentSessionPersistence', versionPolicy: 'brains.claude.versionPolicy',
  } satisfies Record<keyof ClaudeAdapterOptions, OptionSource>,
  codex: {
    brainInstallRoot: 'brainInstallRoot',
    nativeAssetRoot: 'nativeAssetRoot', brainEnvironment: 'brainEnvironment', sandbox: 'codexSandbox', resolveBin: 'embedded-only',
    spawnFn: 'embedded-only', maxRetainedBytes: 'embedded-only', interruptTimeoutMs: 'embedded-only', operationTimeoutMs: 'embedded-only',
    nativeInteractions: 'embedded-only', agentUserMcpServers: 'brains.codex.agentUserMcpServers', agentUserContext: 'brains.codex.agentUserContext', versionPolicy: 'brains.codex.versionPolicy',
  } satisfies Record<keyof CodexAdapterOptions, OptionSource>,
  grok: {
    nativeAssetRoot: 'nativeAssetRoot', brainEnvironment: 'brainEnvironment', model: 'embedded-only',
    compatInstructions: 'brains.grok.compatInstructions', agentUserMcpServers: 'brains.grok.agentUserMcpServers', agentUserContext: 'brains.grok.agentUserContext',
    versionPolicy: 'brains.grok.versionPolicy', resolveBin: 'embedded-only',
    spawnFn: 'embedded-only', maxRetainedBytes: 'embedded-only', interruptTimeoutMs: 'embedded-only',
  } satisfies Record<keyof GrokAdapterOptions, OptionSource>,
  agy: {
    home: 'embedded-only', model: 'embedded-only', resolveKey: 'embedded-only', nativeAssetRoot: 'nativeAssetRoot',
    brainEnvironment: 'brainEnvironment', versionPolicy: 'embedded-only',
    resolveBin: 'embedded-only', spawnFn: 'embedded-only', maxRetainedBytes: 'embedded-only', interruptTimeoutMs: 'embedded-only',
  } satisfies Record<keyof AgyAdapterOptions, OptionSource>,
  dsh: {
    brainInstallRoot: 'brainInstallRoot',
    resolveKey: 'embedded-only',
    home: 'embedded-only', model: 'embedded-only', sandbox: 'embedded-only', nativeAssetRoot: 'nativeAssetRoot',
    brainEnvironment: 'brainEnvironment', versionPolicy: 'embedded-only',
    resolveBin: 'embedded-only', spawnFn: 'embedded-only', maxRetainedBytes: 'embedded-only', interruptTimeoutMs: 'embedded-only',
  } satisfies Record<keyof DshAdapterOptions, OptionSource>,
};

describe('adapter option drift', () => {
  it.each(Object.entries(OPTION_SOURCES))('every %s option names a DaemonConfig field or is embedded-only', (_id, sources) => {
    for (const source of Object.values(sources) as OptionSource[]) {
      if (source === 'embedded-only') continue;
      let schema: DaemonConfigJsonSchema | undefined = DAEMON_CONFIG_SCHEMA;
      for (const key of source.split('.')) schema = schema?.properties?.[key];
      expect(schema, source).toBeDefined();
    }
  });
});
