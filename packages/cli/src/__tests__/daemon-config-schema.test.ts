import { execFileSync } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig } from '../bin/config';
import { runConfigCheckCommand } from '../bin/commands/config-check';
import { OFFICIAL_LOCAL_AGENT_RELEASE } from '../bin/official-release';
import { type DaemonConfig } from '@byok-sdk/device/internal';
import { validateDaemonConfig } from '@byok-sdk/device/internal';
import {
  DAEMON_CONFIG_SCHEMA_VERSION,
} from '../../../device/src/daemon/config-schema/schema.generated.js';
import { DaemonConfigInvalidError, type DaemonConfigIssue } from '@byok-sdk/brain';
import { PiAdapter } from '@byok-sdk/worker/pi';
import { checkDaemonConfig } from '../daemon/config-schema/check';
import { createTestEngine, createTestEngineWithAdapters, brainFromAdapter } from './fixtures/test-device';
import { parseToolAuthorizationPolicy, toolAuthorizationResolver } from '@byok-sdk/brain/internal';
import { describeEffectiveDaemonConfig, driverAdapterFromBrain } from '@byok-sdk/device/internal';
import { AgentEgressPolicyError } from '@byok-sdk/device/internal';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { StubBrainAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';

const deviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../device');
const schema = JSON.parse(readFileSync(path.join(deviceRoot, 'daemon-config.schema.json'), 'utf8'));
const dirs: string[] = [];

async function tmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function writeConfig(value: unknown): Promise<string> {
  const file = path.join(await tmpDir('byok-config-check-'), 'config.json');
  await fs.writeFile(file, JSON.stringify(value));
  return file;
}

function runCheck(file: string, options: { json?: boolean } = {}): { code: number; out: string } {
  const lines: string[] = [];
  const code = runConfigCheckCommand(file, { json: options.json ?? false }, { log: (line) => lines.push(line) });
  return { code, out: lines.join('\n') };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('generated DaemonConfig schema (#1094)', () => {
  it('runs the generator entrypoint across platforms from an unrelated working directory', async () => {
    // Fails with a regenerate hint when either generated file drifts from create-daemon.ts.
    execFileSync(process.execPath, [path.join(deviceRoot, 'src/daemon/config-schema/generate-schema.mjs'), '--check'], { cwd: await tmpDir('byok-schema entrypoint-'), stdio: 'pipe' });
  }, 60_000);

  it('is versioned, shipped beside package.json, and marks the surfaces a config file cannot set', () => {
    const manifest = JSON.parse(readFileSync(path.join(deviceRoot, 'package.json'), 'utf8'));
    expect(manifest.files).toContain('daemon-config.schema.json');
    expect(schema['x-byok-schemaVersion']).toBe(DAEMON_CONFIG_SCHEMA_VERSION);
    expect(schema.required).toEqual(['productName', 'productId', 'serverUrl']);
    for (const field of ['machineId', 'inputPreparation']) {
      expect(schema.properties[field]).toMatchObject({ 'x-byok-surface': 'embedded-only', not: {} });
    }
    // One policy document for a config file and an embedded Host alike.
    expect(schema.properties.toolAuthorization).toMatchObject({
      type: 'object', required: ['default'],
      properties: {
        default: { enum: ['all', 'auto'] }, byBrain: { type: 'object', additionalProperties: { enum: ['all', 'auto'] } },
        rules: { type: 'object' },
      },
    });
    expect(schema.properties.toolAuthorization).not.toHaveProperty('x-byok-surface');
    expect(schema.properties.toolAuthorization).not.toHaveProperty('x-byok-embeddedAlternative');
    // The device's own consent: a file sets the boolean, and only an embedding product may answer for each offer.
    expect(schema.properties.runWithoutAsking).toMatchObject({ type: 'boolean', 'x-byok-embeddedAlternative': 'function' });
    expect(schema.properties.brains.properties).toMatchObject({
      pi: { properties: { agentUserContext: { enum: ['excluded', 'inherit'] } } },
      claude: { properties: { agentUserContext: { enum: ['excluded', 'inherit'] }, agentSessionPersistence: { enum: ['disabled', 'enabled'] } } },
      codex: { properties: { agentUserMcpServers: { enum: ['excluded', 'inherit'] } } },
      grok: { properties: { compatInstructions: { enum: ['disabled', 'inherit'] }, agentUserMcpServers: { enum: ['excluded', 'inherit'] } } },
    });
    expect(schema.properties.agentHome.properties.projection).toMatchObject({ 'x-byok-surface': 'embedded-only' });
    expect(schema.properties.localAgentRelease).toMatchObject({ 'x-byok-surface': 'distribution-owned', not: {} });
    expect(schema.properties.codexSandbox).toMatchObject({ enum: ['inherit', 'read-only', 'workspace-write'] });
    expect(schema.properties.mcpToolsets.additionalProperties).toMatchObject({ required: ['mcpServers'], additionalProperties: false });
    // Closed like the validator: every object without an index signature refuses other keys.
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.agentHome.additionalProperties).toBe(false);
    expect(schema.properties.toolAuthorization.properties.byBrain.additionalProperties).toEqual({ enum: ['all', 'auto'] });
    expect(schema.properties.storage.properties.retention.properties.ttlMs.properties['grok-session-store']).toEqual({ type: 'number' });
  });
});

describe('validateDaemonConfig', () => {
  const base = { productName: 'Acme', productId: 'acme', serverUrl: 'https://acme.example' };

  const converter = path.resolve(deviceRoot, '../../scripts/migrations/brain-v10.mjs');

  it('migrates v9 retention and allowlisted content roots without changing their scope', async () => {
    const root = path.join(await tmpDir('byok-retention-'), 'runtime-allowlisted');
    const surface = { root: { kind: 'runtime-allowlisted', root }, maxTextBytes: 4096, textMimeTypes: ['text/plain'] };
    const old = {
      ...base,
      storage: { retention: { ttlMs: { 'exec-runtime': 86_400_000 } } },
      agentEgress: { contentRead: { runtimeAllowlistedRoots: [root], workspace: surface, transcript: surface, artifact: surface } },
    };
    const file = await writeConfig(old);
    const target = file + '.v10';
    execFileSync(process.execPath, [converter, 'config', file, target]);
    const migrated = JSON.parse(await fs.readFile(target, 'utf8'));
    expect(validateDaemonConfig(migrated, { source: 'cli' })).toEqual({ ok: true, issues: [] });
    expect(migrated.storage.retention.ttlMs).toEqual({ 'exec-brain': 86_400_000 });
    expect(migrated.agentEgress.contentRead.brainAllowlistedRoots).toEqual([root]);
    for (const name of ['workspace', 'transcript', 'artifact']) {
      expect(migrated.agentEgress.contentRead[name]).toEqual({ ...surface, root: { kind: 'brain-allowlisted', root } });
    }
  });

  it('refuses conflicting retention keys before writing the v10 configuration', async () => {
    const ttlMs = { 'exec-runtime': 86_400_000, 'exec-brain': 172_800_000 };
    const file = await writeConfig({ ...base, storage: { retention: { ttlMs } } });
    const target = file + '.v10';
    expect(() => execFileSync(process.execPath, [converter, 'config', file, target], { stdio: 'pipe' })).toThrow();
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('checks nested JSON types and record values by path, without echoing values', () => {
    const { ok, issues } = validateDaemonConfig({
      ...base, storage: { scratchRoot: 5 }, brainPreference: ['claude', 'SECRET-VALUE'],
      mcpToolsets: { docs: { mcpServers: { srv: { command: 7 } } } },
    }, { source: 'cli' });
    expect(ok).toBe(false);
    expect(issues.map(({ code, path: issuePath }) => [code, issuePath])).toEqual([
      ['invalid_type', 'storage.scratchRoot'],
      ['invalid_value', 'brainPreference[1]'],
      ['invalid_type', 'mcpToolsets.docs.mcpServers.srv.command'],
    ]);
    expect(JSON.stringify(issues)).not.toContain('SECRET-VALUE');
  });

  it('keeps connection references and their resolver exclusive to embedded Hosts', async () => {
    const server = { connectionId: 'binding-1' };
    const config = { ...base, mcpToolsets: { docs: { mcpServers: { srv: server } } } };
    const file = await writeConfig(config);
    expect(() => loadConfig(file)).toThrow(/mcpToolsets/);
    expect(validateDaemonConfig({ ...base, resolveMcpConnection: {} }, { source: 'cli' }).issues)
      .toMatchObject([{ code: 'embedded_only', path: 'resolveMcpConnection' }]);
    expect(validateDaemonConfig(config, { source: 'embedded' }).ok).toBe(true);
    for (const extra of [{ command: process.execPath }, { env: {} }, { headers: {} }, { approveTools: ['write'] }]) {
      const mixed = { ...base, mcpToolsets: { docs: { mcpServers: { srv: { ...server, ...extra } } } } };
      expect(validateDaemonConfig(mixed, { source: 'embedded' }).ok).toBe(false);
    }
  });

  it('takes runWithoutAsking as a boolean from a config file and as a function from an embedded Host', () => {
    const issues = (runWithoutAsking: unknown, source: 'cli' | 'embedded') =>
      validateDaemonConfig({ ...base, runWithoutAsking, ...(source === 'cli' ? {} : { localAgentRelease: { version: '1' } }) }, { source })
        .issues.map(issue => issue.code);
    expect(issues(true, 'cli')).toEqual([]);
    expect(issues(() => true, 'embedded')).toEqual([]);
    expect(issues(() => true, 'cli')).toHaveLength(1);
    expect(issues('true', 'cli')).toEqual(['invalid_type']);
  });

  it('takes the tool authorization policy from a config file and keeps distribution-owned fields embedded-only', () => {
    // One shape: the policy document. A config file carries exactly what an
    // embedded Host passes, so the earlier "function is embedded-only" rule is
    // gone with the function form itself.
    const accepted = validateDaemonConfig({ ...base, toolAuthorization: { default: 'auto', onAsk: 'refuse', byBrain: { pi: 'all' } } }, { source: 'cli' });
    expect(accepted).toEqual({ ok: true, issues: [] });
    const functionIssues = validateDaemonConfig({ ...base, toolAuthorization: () => 'auto', localAgentRelease: { version: '1' } }, { source: 'cli' }).issues;
    expect(functionIssues.map((issue) => issue.code)).toEqual(['invalid_type', 'distribution_owned']);
    const embedded = validateDaemonConfig({ ...base, toolAuthorization: { default: 'auto' }, localAgentRelease: { version: '1' } }, { source: 'embedded' });
    expect(embedded).toEqual({ ok: true, issues: [] });
  });

  it.each(['direct', 'search'])('rejects a config file whose toolset sets exposure to %s', async (exposure) => {
    const file = await writeConfig({
      ...base, mcpToolsets: { docs: { exposure, mcpServers: { srv: { command: process.execPath } } } },
    });
    expect(() => loadConfig(file)).toThrow(/mcpToolsets\.docs\.exposure/);
  });

  it('accepts a declared property named like a schema annotation', () => {
    const rule = { id: 'r', description: 'Display text', match: { toolName: 'bash' } };
    expect(validateDaemonConfig({ ...base, toolAuthorization: { default: 'auto', rules: { alwaysAsk: [rule] } } }, { source: 'cli' }))
      .toEqual({ ok: true, issues: [] });
  });

  it('names the setting of the user when a config file turns the Codex sandbox off', () => {
    expect(validateDaemonConfig({ ...base, codexSandbox: 'danger-full-access' }, { source: 'cli' }).issues)
      .toEqual([{ code: 'invalid_value', path: 'codexSandbox', message: expect.stringContaining('runWithoutAsking') }]);
  });

  it('accepts a $schema key at the root for editors', () => {
    expect(validateDaemonConfig({ $schema: './daemon-config.schema.json', ...base }, { source: 'cli' })).toEqual({ ok: true, issues: [] });
  });

  it('validates grok-session-store retention TTL in schema and construction checks', () => {
    const DAY = 86_400_000;
    expect(validateDaemonConfig({ ...base, storage: { retention: { ttlMs: { 'grok-session-store': 31 * DAY } } } }, { source: 'cli' })).toEqual({ ok: true, issues: [] });
    const rejected = checkDaemonConfig({ ...base, storage: { retention: { ttlMs: { 'grok-session-store': 30 * DAY } } } }, { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE });
    expect(rejected.ok).toBe(false);
    expect(rejected.issues).toEqual([expect.objectContaining({
      code: 'invalid_value',
      message: expect.stringContaining("DaemonConfig.storage.retention.ttlMs.grok-session-store must be at least retention.ttlMs['session-ledger'] plus one day"),
    })]);
  });
});

describe('static toolAuthorization and brains (#1094)', () => {
  const base = { productName: 'Acme', productId: 'acme', serverUrl: 'https://acme.example' };

  async function bundled(extra: Partial<DaemonConfig>): Promise<DaemonConfig> {
    return {
      ...base, localAgentRelease: { version: '0.0.0-test' }, storeDir: await tmpDir('byok-static-auth-store-'),
      storage: { scratchRoot: testScratchRoot() }, agentMemoryMcp: 'off', ...extra,
    };
  }

  /** The same config as a config file would carry it: without the distribution-owned release identity. */
  function cliInput(config: DaemonConfig): Record<string, unknown> {
    const { localAgentRelease: _release, ...input } = config;
    return input;
  }

  function constructionIssues(build: () => unknown): readonly unknown[] {
    let thrown: unknown;
    try { build(); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(DaemonConfigInvalidError);
    return (thrown as DaemonConfigInvalidError).issues;
  }

  it.each<[string, Record<string, unknown>, string, string]>([
    ['a bad default mode', { toolAuthorization: { default: 'ask' } }, 'invalid_value', 'toolAuthorization.default'],
    ['a bad onAsk disposition', { toolAuthorization: { default: 'auto', onAsk: 'ignore' } }, 'invalid_value', 'toolAuthorization.onAsk'],
    ['a missing default mode', { toolAuthorization: { byBrain: { claude: 'all' } } }, 'missing_required', 'toolAuthorization.default'],
    ['a bad byBrain mode', { toolAuthorization: { default: 'all', byBrain: { claude: 'never' } } }, 'invalid_value', 'toolAuthorization.byBrain.claude'],
    ['a bad isolation value', { brains: { claude: { agentUserContext: 'none' } } }, 'invalid_value', 'brains.claude.agentUserContext'],
    ['a bad codex isolation value', { brains: { codex: { agentUserMcpServers: true } } }, 'invalid_value', 'brains.codex.agentUserMcpServers'],
    ['a bad grok compatInstructions value', { brainAllowlist: ['grok'], toolAuthorization: { default: 'all' }, brains: { grok: { compatInstructions: 'off' } } }, 'invalid_value', 'brains.grok.compatInstructions'],
    ['a bad grok isolation value', { brainAllowlist: ['grok'], toolAuthorization: { default: 'all' }, brains: { grok: { agentUserMcpServers: 'none' } } }, 'invalid_value', 'brains.grok.agentUserMcpServers'],
    ['a grok prefix without a component boundary', { brainAllowlist: ['grok'], toolAuthorization: { default: 'all' }, brains: { grok: { versionPolicy: { minimumVersion: '1.0.100', block: [{ kind: 'prefix', prefix: '1.0' }] } } } }, 'invalid_version_policy', 'brains.grok.versionPolicy.block[0].prefix'],
    ['a dsh allowlist without brains.dsh', { brainAllowlist: ['dsh'], toolAuthorization: { default: 'all' } }, 'missing_required', 'brains.dsh'],
    ['a prefix without a component boundary', { brainAllowlist: ['codex'], brains: { codex: { versionPolicy: { minimumVersion: '0.175.0', block: [{ kind: 'prefix', prefix: '0.16' }] } } } }, 'invalid_version_policy', 'brains.codex.versionPolicy.block[0].prefix'],
    ['an empty exact version', { brainAllowlist: ['codex'], brains: { codex: { versionPolicy: { minimumVersion: '0.175.0', block: [{ kind: 'exact', version: '' }] } } } }, 'invalid_version_policy', 'brains.codex.versionPolicy.block[0].version'],
    ['a duplicate spec', { brainAllowlist: ['claude'], brains: { claude: { versionPolicy: { minimumVersion: '2.1.336', block: [{ kind: 'exact', version: '2.1.340' }, { kind: 'exact', version: '2.1.340' }] } } } }, 'invalid_version_policy', 'brains.claude.versionPolicy.block[1]'],
  ])('refuses %s in a config file and at construction', async (_name, extra, code, issuePath) => {
    const fileCheck = checkDaemonConfig({ ...base, ...extra }, { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE });
    expect(fileCheck.ok).toBe(false);
    expect(fileCheck.issues).toEqual([expect.objectContaining({ code, path: issuePath })]);
    const config = await bundled(extra as Partial<DaemonConfig>);
    expect(constructionIssues(() => createTestEngine(config))).toEqual(fileCheck.issues);
  });

  it.each(['dsh', 'agy'] as const)('requires an embedded %s key resolver and refuses JSON startup', async id => {
    const home = await tmpDir(`byok-${id}-home-`);
    const model = id === 'dsh' ? { model: { provider: 'deepseek', model: 'deepseek-v4-flash' } } : {};
    const config = await bundled({ brainAllowlist: [id], toolAuthorization: { default: 'all' } });
    const jsonConfig = { ...cliInput(config), brains: { [id]: { home, ...model } } };
    // JSON can carry agy's home but never its resolver; native-login agy starts from JSON without home/resolveKey.
    expect(checkDaemonConfig(jsonConfig, { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE }).issues)
      .toEqual([expect.objectContaining(id === 'dsh' ? { code: 'embedded_only', path: 'brains.dsh' } : { code: 'invalid_value', path: 'brains.agy.resolveKey' })]);
    for (const resolveKey of [undefined, 'fixture-key']) {
      const embedded = { ...config, brains: { [id]: { home, ...model, resolveKey } } };
      const result = checkDaemonConfig(embedded, { source: 'embedded' });
      expect(result.issues).toEqual([expect.objectContaining({ code: 'invalid_value', path: `brains.${id}.resolveKey` })]);
      expect(constructionIssues(() => createTestEngine(embedded as DaemonConfig))).toEqual(result.issues);
    }
    const resolveKey = vi.fn(async () => 'fixture-key');
    const embedded = { ...config, brains: { [id]: { home, ...model, resolveKey } } };
    expect(checkDaemonConfig(embedded, { source: 'embedded' }).ok).toBe(true);
    expect(() => createTestEngine(embedded)).not.toThrow();
    expect(resolveKey).not.toHaveBeenCalled();
  });

  it('validates an embedded dsh version policy', async () => {
    const dsh = {
      home: await tmpDir('byok-dsh-home-'), model: { provider: 'deepseek', model: 'deepseek-v4-flash' },
      resolveKey: async () => 'fixture-key',
      versionPolicy: { minimumVersion: '0.2.2-rc.1', block: [{ kind: 'prefix' as const, prefix: '0.2' }] },
    };
    const config = await bundled({ brains: { dsh } });
    const result = checkDaemonConfig(config, { source: 'embedded' });
    expect(result.issues).toEqual([expect.objectContaining({ code: 'invalid_version_policy', path: 'brains.dsh.versionPolicy.block[0].prefix' })]);
    expect(constructionIssues(() => createTestEngine(config))).toEqual(result.issues);
  });

  it('accepts a valid version policy from DaemonConfig and reports it as effective', async () => {
    const versionPolicy = {
      minimumVersion: '0.175.0',
      block: [{ kind: 'prefix' as const, prefix: '0.16.' }],
    };
    const config = await bundled({ brainAllowlist: ['codex'], brains: { codex: { versionPolicy } } });
    const report = checkDaemonConfig(cliInput(config), { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE });
    expect(report.ok).toBe(true);
    expect(report.effective?.brains).toEqual([
      { id: 'codex', source: 'sdk-built', toolAuthorizationAuto: false, isolation: { agentUserMcpServers: 'inherit', agentUserContext: 'inherit', sandbox: 'user-or-workspace-write' }, versionPolicy, brainEnvironment: { base: 'login-shell' } },
    ]);
    const daemon = createTestEngine(config);
    expect(daemon.status().config.brains[0]).toMatchObject({ id: 'codex', versionPolicy });
  });

  it('refuses a byBrain key that names no brain of the daemon', async () => {
    const extra: Partial<DaemonConfig> = { brainAllowlist: ['claude'], toolAuthorization: { default: 'all', byBrain: { codex: 'all' } } };
    const issue = {
      code: 'invalid_value', path: 'toolAuthorization.byBrain.codex',
      message: 'DaemonConfig.toolAuthorization.byBrain.codex names no brain of this daemon (brains: claude)',
    };
    const config = await bundled(extra);
    expect(checkDaemonConfig(cliInput(config), { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE })).toEqual({ ok: false, issues: [issue] });
    expect(constructionIssues(() => createTestEngine(config))).toEqual([issue]);
    // Injected adapters: the key must be one of their ids.
    const injected = await bundled({ toolAuthorization: { default: 'all', byBrain: { cladue: 'all' } } });
    const adapters = [new StubBrainAdapter('claude')];
    expect(constructionIssues(() => createTestEngineWithAdapters(injected, adapters))).toEqual([expect.objectContaining({ path: 'toolAuthorization.byBrain.cladue' })]);
    expect(checkDaemonConfig(injected, { source: 'embedded', brains: adapters.map(brainFromAdapter) }).issues).toEqual([expect.objectContaining({ path: 'toolAuthorization.byBrain.cladue' })]);
  });

  it('refuses auto for a brain without toolAuthorizationAuto (codex), at the field that sets it', async () => {
    const fromDefault: Partial<DaemonConfig> = { brainAllowlist: ['claude', 'codex'], toolAuthorization: { default: 'auto' } };
    const defaultIssue = {
      code: 'invalid_value', path: 'toolAuthorization.default',
      message: 'DaemonConfig.toolAuthorization.default gives brain codex the auto mode, which codex does not support (no toolAuthorizationAuto); set toolAuthorization.byBrain.codex to "all" or remove codex from brainAllowlist',
    };
    const defaultConfig = await bundled(fromDefault);
    expect(checkDaemonConfig(cliInput(defaultConfig), { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE })).toEqual({ ok: false, issues: [defaultIssue] });
    expect(constructionIssues(() => createTestEngine(defaultConfig))).toEqual([defaultIssue]);

    const fromEntry = await bundled({ brainAllowlist: ['codex'], toolAuthorization: { default: 'all', byBrain: { codex: 'auto' } } });
    expect(constructionIssues(() => createTestEngine(fromEntry))).toEqual([expect.objectContaining({ path: 'toolAuthorization.byBrain.codex' })]);

    const injected = await bundled({ toolAuthorization: { default: 'auto' } });
    expect(constructionIssues(() => createTestEngineWithAdapters(injected, [new StubBrainAdapter('pi')]))).toEqual([expect.objectContaining({
      path: 'toolAuthorization.default', message: expect.stringContaining('or do not pass the pi adapter'),
    })]);
  });

  it('checks the authorization mode of default native-login agy because agy is runnable without home and resolveKey', async () => {
    const missingAgyAll = await bundled({ toolAuthorization: { default: 'auto', byBrain: { codex: 'all' } } });
    expect(checkDaemonConfig(cliInput(missingAgyAll), { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE }).issues)
      .toEqual([expect.objectContaining({ path: 'toolAuthorization.default', message: expect.stringContaining('brain agy the auto mode') })]);
    expect(constructionIssues(() => createTestEngine(missingAgyAll))).toEqual([expect.objectContaining({ path: 'toolAuthorization.default', message: expect.stringContaining('brain agy the auto mode') })]);
    const allowed = await bundled({ toolAuthorization: { default: 'auto', byBrain: { codex: 'all', agy: 'all' } } });
    expect(checkDaemonConfig(cliInput(allowed), { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE })).toMatchObject({ ok: true, issues: [] });
    expect(() => createTestEngine(allowed)).not.toThrow();
    const keyed = await bundled({ toolAuthorization: { default: 'auto', byBrain: { codex: 'all' } }, brains: { agy: { home: await tmpDir('byok-agy-auth-home-'), resolveKey: async () => 'fixture-key' } } });
    expect(constructionIssues(() => createTestEngine(keyed))).toEqual([expect.objectContaining({ path: 'toolAuthorization.default', message: expect.stringContaining('brain agy the auto mode') })]);
  });

  it('rejects duplicate injected adapter ids at construction and preflight', async () => {
    const config = await bundled({});
    const adapters = [new StubBrainAdapter('pi'), new StubBrainAdapter('pi')];
    const build = () => createTestEngineWithAdapters(config, adapters);
    const issues = constructionIssues(build);
    expect(build).toThrow('duplicate adapter descriptor.id: pi');
    expect(issues).toEqual([{
      code: 'invalid_value', path: 'adapters[1].descriptor.id',
      message: 'duplicate adapter descriptor.id: pi',
    }]);
    expect(checkDaemonConfig(config, { source: 'embedded', brains: adapters.map(brainFromAdapter) })).toEqual({ ok: false, issues });
  });

  it('reports the resolved mode of every injected brain', async () => {
    const config = await bundled({ toolAuthorization: { default: 'auto', byBrain: { pi: 'all' } } });
    const adapters = [new StubBrainAdapter('pi'), new StubBrainAdapter('claude', undefined, { steer: true, resume: true, approvalInteractive: true, mcpToolsets: true, toolAuthorizationAuto: true })];
    const daemon = createTestEngineWithAdapters(config, adapters);
    expect(daemon.status().config.toolAuthorization).toEqual({ mode: 'static', byBrain: { pi: 'all', claude: 'auto' }, localToolApproval: 'host-only' });
    expect(checkDaemonConfig(config, { source: 'embedded', brains: adapters.map(brainFromAdapter) }).effective).toEqual(daemon.status().config);
  });

  it('accepts one policy object from a config file and an embedded Host', async () => {
    const policy = { default: 'all' as const, rules: { alwaysAsk: [{ id: 'status', match: { commandGlob: 'git status' } }] } };
    expect(validateDaemonConfig({ ...base, toolAuthorization: policy }, { source: 'embedded' })).toEqual({ ok: true, issues: [] });
    expect(validateDaemonConfig({ ...base, toolAuthorization: policy }, { source: 'cli' })).toEqual({ ok: true, issues: [] });
    // Neither a function nor a bare mode string is a policy document.
    for (const value of [() => 'auto', 'auto']) {
      expect(validateDaemonConfig({ ...base, toolAuthorization: value }, { source: 'embedded' }).issues).toEqual([
        expect.objectContaining({ code: 'invalid_type', path: 'toolAuthorization' }),
      ]);
    }
    const daemon = createTestEngineWithAdapters(await bundled({ toolAuthorization: policy }), [new StubBrainAdapter('pi')]);
    expect(daemon.status().config.toolAuthorization).toEqual({ mode: 'static', byBrain: { pi: 'all' }, localToolApproval: 'host-only' });
  });

  // #1091 F3: an invalid policy never reaches an offer; construction rejects it.
  it.each([
    ['duplicate rule ids', { default: 'auto', rules: { alwaysAsk: [
      { id: 'PRIVATE_RULE', match: { toolName: 'read' } }, { id: 'PRIVATE_RULE', match: { toolName: 'write' } },
    ] } }, 'toolAuthorization', 'invalid_value'],
    ['an empty rule match', { default: 'auto', rules: { alwaysAsk: [{ id: 'empty', match: {} }] } }, 'toolAuthorization', 'invalid_value'],
    ['a non-array rule list', { default: 'auto', rules: { allowWithoutAsking: 'all' } }, 'toolAuthorization.rules.allowWithoutAsking', 'invalid_type'],
    ['a duplicate id across the two lists', { default: 'all', rules: {
      alwaysAsk: [{ id: 'same', match: { toolName: 'read' } }], allowWithoutAsking: [{ id: 'same', match: { toolName: 'write' } }],
    } }, 'toolAuthorization', 'invalid_value'],
    ['an unknown selector', { default: 'auto', rules: { alwaysAsk: [{ id: 'bad', match: { commandRegex: '.*' } }] } }, 'toolAuthorization.rules.alwaysAsk[0].match.commandRegex', 'unknown_field'],
    ['a relative pathGlob', { default: 'auto', rules: { alwaysAsk: [{ id: 'rel', match: { pathGlob: 'src/**' } }] } }, 'toolAuthorization', 'invalid_value'],
    ['the removed fileScope', { default: 'auto', fileScope: { mode: 'workspaces' } }, 'toolAuthorization.fileScope', 'unknown_field'],
  ])('rejects %s at construction with DaemonConfigInvalidError', async (_label, policy, issuePath, code) => {
    const config = await bundled({ agentHome: testAgentHomeConfig(), toolAuthorization: policy as DaemonConfig['toolAuthorization'] });
    const adapters = [new StubBrainAdapter('pi', undefined, { steer: true, resume: true, approvalInteractive: true, toolAuthorizationAuto: true })];
    const issues = constructionIssues(() => createTestEngineWithAdapters(config, adapters));
    expect(issues).toEqual([expect.objectContaining({ code, path: issuePath })]);
    const check = checkDaemonConfig(config, { source: 'embedded', brains: adapters.map(brainFromAdapter) });
    expect(check.ok).toBe(false);
    expect(check.issues).toEqual(issues);
  });

  it.each([
    ['codexSandbox', 'configure the injected Codex adapter directly'],
    ['brainEnvironment', 'pass brainEnvironment to each injected adapter'],
    ['brains', 'pass the isolation options to each injected adapter'],
  ])('checkDaemonConfig refuses %s for injected adapters exactly where createDaemonWithAdapters throws', async (key, remedy) => {
    const config = { ...await bundled({}), [key]: undefined };
    const adapters = [new StubBrainAdapter('pi')];
    const message = `DaemonConfig.${key} is only supported by createDaemon; ${remedy}`;
    expect(() => createTestEngineWithAdapters(config, adapters)).toThrow(new TypeError(message));
    expect(checkDaemonConfig(config, { source: 'embedded', brains: adapters.map(brainFromAdapter) })).toEqual({
      ok: false, issues: [{ code: 'invalid_value', path: key, message }],
    });
  });

  it('checkDaemonConfig accepts injected adapters without the createDaemon-only keys', async () => {
    const config = await bundled({});
    const adapters = [new StubBrainAdapter('pi')];
    expect(() => createTestEngineWithAdapters(config, adapters)).not.toThrow();
    expect(checkDaemonConfig(config, { source: 'embedded', brains: adapters.map(brainFromAdapter) })).toEqual(expect.objectContaining({ ok: true, issues: [] }));
  });

  it('derives a per-brain resolver from one policy snapshot', () => {
    const byBrain: Record<string, 'auto' | 'all'> = { codex: 'all' };
    const rules = { alwaysAsk: [{ id: 'read', match: { toolName: 'read' as const } }] } as const;
    const resolve = toolAuthorizationResolver(parseToolAuthorizationPolicy({ default: 'auto', byBrain, rules }));
    byBrain.claude = 'all';
    const policy = (brainId: string) => resolve({ taskId: 't', brainId });
    expect([policy('codex').default, policy('claude').default, policy('pi').default, policy('constructor').default, policy('__proto__').default])
      .toEqual(['all', 'auto', 'auto', 'auto', 'auto']);
    // Rules apply to every brain, including one overridden by byBrain.
    expect(policy('codex').rules).toEqual(policy('pi').rules);
  });
});

describe('byok-agent config check: Acme-shaped CLI config (#1094 acceptance)', () => {
  // Acme 0.22 wrote ~/.acme/config.json without productName.
  const acme = { productId: 'acme', serverUrl: 'https://acme.example', storeDir: '/Users/x/.acme/computer' };

  it('reports the missing productName as an error', async () => {
    const { code, out } = runCheck(await writeConfig(acme));
    expect(code).toBe(1);
    expect(out).toContain('  productName: config is missing required field "productName"');
    expect(() => loadConfig(undefined, acme)).toThrow(new ConfigError('config is missing required field "productName"'));
  });

  it('rejects a misspelled field in check and in start, with a suggestion', async () => {
    const storeDir = await tmpDir('byok-config-check-store-');
    const file = await writeConfig({ ...acme, productName: 'Acme', storeDir, brainAlowlist: ['codex'] });
    const message = 'DaemonConfig.brainAlowlist is not a known field; did you mean "brainAllowlist"?';
    const { code, out } = runCheck(file);
    expect(code).toBe(1);
    expect(out).toContain(`  brainAlowlist: ${message}`);
    expect(out).toContain('result: invalid (1 error)');
    expect(() => loadConfig(file)).toThrow(new ConfigError(message));
  });

  it('prints the same report as JSON, with the effective values', async () => {
    const storeDir = await tmpDir('byok-config-check-store-');
    const { code, out } = runCheck(await writeConfig({ ...acme, productName: 'Acme', storeDir }), { json: true });
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report).toMatchObject({ ok: true, issues: [] });
    expect(report.effective).toMatchObject({
      schemaVersion: DAEMON_CONFIG_SCHEMA_VERSION,
      directories: { storeDir: { path: storeDir, source: 'config' } },
      toolAuthorization: { mode: 'all', localToolApproval: 'host-only' },
    });
    expect(report.effective.brains.map((brain: { id: string; source: string }) => [brain.id, brain.source]))
      .toEqual([['pi', 'sdk-built'], ['claude', 'sdk-built'], ['codex', 'sdk-built'], ['agy', 'sdk-built']]);
    expect(report.effective.brains[2].isolation).toEqual({ agentUserMcpServers: 'inherit', agentUserContext: 'inherit', sandbox: 'user-or-workspace-write' });
  });
});

describe('daemon construction refuses unknown fields', () => {
  const embedded = { localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'acme', serverUrl: 'http://127.0.0.1:1' };

  it('refuses a misspelled field with a suggestion', () => {
    expect(() => createTestEngineWithAdapters({ ...embedded, stroeDir: '/typo' } as unknown as DaemonConfig, []))
      .toThrow(new DaemonConfigInvalidError([{ code: 'unknown_field', path: 'stroeDir', message: 'DaemonConfig.stroeDir is not a known field; did you mean "storeDir"?' }]));
  });

  it('refuses a field an older release accepted (workspaceRoot, #925) as unknown, in a config file and at construction', async () => {
    const issue: DaemonConfigIssue = { code: 'unknown_field', path: 'workspaceRoot', message: 'DaemonConfig.workspaceRoot is not a known field' };
    const file = await writeConfig({ productName: 'AiphaBee', productId: 'aiphabee', serverUrl: 'http://127.0.0.1:1', workspaceRoot: '/tmp/ws' });
    expect(() => loadConfig(file)).toThrow(new ConfigError(issue.message));
    expect(() => createTestEngineWithAdapters({ ...embedded, workspaceRoot: '/tmp/ws' } as unknown as DaemonConfig, []))
      .toThrow(new DaemonConfigInvalidError([issue]));
  });

  it('refuses the retired overrides.gitWorkspace seam', () => {
    expect(() => createTestEngineWithAdapters(embedded as DaemonConfig, [], { gitWorkspace: {} } as never))
      .toThrow(new TypeError('overrides.gitWorkspace is not a DaemonOverrides field'));
  });

  it('an adapter that declares the durable lane refuses to start without Agent home', () => {
    expect(() => createTestEngineWithAdapters({ localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'acme', serverUrl: 'http://127.0.0.1:1' } as DaemonConfig, [driverAdapterFromBrain(new PiAdapter({ durableLane: true }))!]))
      .toThrow(new Error('the pi durable lane requires Agent home'));
  });

  it('a wrong JSON type at construction is DaemonConfigInvalidError', () => {
    expect(() => createTestEngineWithAdapters({ localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'acme', serverUrl: 'http://127.0.0.1:1', dangerouslyAllowInsecureRemote: 'yes' } as unknown as DaemonConfig, []))
      .toThrow(new DaemonConfigInvalidError([{ code: 'invalid_type', path: 'dangerouslyAllowInsecureRemote', message: 'DaemonConfig.dangerouslyAllowInsecureRemote must be boolean, got string' }]));
  });
});

describe('effective values', () => {
  async function embeddedConfig(extra: Partial<DaemonConfig> = {}): Promise<DaemonConfig> {
    return {
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'acme-effective',
      serverUrl: 'http://127.0.0.1:1', storeDir: await tmpDir('byok-effective-store-'),
      storage: { scratchRoot: testScratchRoot() }, agentMemoryMcp: 'off', ...extra,
    };
  }

  it('rejects invalid egress policy values at their path with construction parity', async () => {
    const config = await embeddedConfig({
      agentHome: testAgentHomeConfig(),
      agentEgress: { policy: {
        ...DEFAULT_AGENT_EGRESS_POLICY,
        activity: { ...DEFAULT_AGENT_EGRESS_POLICY.activity, maxCoalesceMs: -1 },
      } },
    });
    expect(validateDaemonConfig(config, { source: 'embedded' }).ok).toBe(true);
    let thrown: unknown;
    try { createTestEngineWithAdapters(config, []); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(AgentEgressPolicyError);
    expect((thrown as AgentEgressPolicyError).issues).toEqual([
      { path: ['activity', 'maxCoalesceMs'], message: expect.any(String) },
    ]);
    expect(checkDaemonConfig(config, { source: 'embedded', brains: [] })).toEqual({
      ok: false, issues: [{
        code: 'invalid_value', path: 'agentEgress.policy.activity.maxCoalesceMs',
        message: (thrown as AgentEgressPolicyError).issues[0]!.message,
      }],
    });
  });

  const limits = {
    revision: 'config-check-v1', maxRequestBytes: 32_000, maxArtifactBytes: 256_000,
    maxScopeAggregateBytes: 512_000, maxInFlight: 4, maxCounterCallsPerScope: 16,
    counterTimeoutMs: 2_000, preparationDeadlineMs: 4_000, retentionMs: 60_000,
    retryHorizonMs: 30_000,
  };
  const resolveScope = vi.fn(async (): Promise<never> => { throw new Error('must not resolve authority during config check'); });
  const resolveSource = vi.fn(async (): Promise<never> => { throw new Error('must not resolve source during config check'); });
  const preparation = { limits, authorityResolver: { resolveScope, resolveSource } };

  it.each<Partial<DaemonConfig>>([
    { presence: { intervalMs: 0 } },
    { presence: { intervalMs: 5_000, minimumIntervalMs: 5_000 } },
    { presence: { intervalMs: 90_000, ttlMs: 90_000 } },
    { deviceAssertion: { audiences: [''] } },
    { deviceAssertion: { audiences: ['duplicate', 'duplicate'] } },
    { deviceAssertion: { audiences: ['界'.repeat(1_000)] } },
    { deviceAssertion: { audiences: ['audience'], ttlMs: 0 } },
    { deviceAssertion: { audiences: ['audience'], ttlMs: Number.MAX_SAFE_INTEGER } },
    { inputPreparation: { ...preparation, limits: { ...limits, maxInFlight: 0 } } },
    { inputPreparation: { ...preparation, limits: { ...limits, revision: '' } } },
    { inputPreparation: { ...preparation, limits: { ...limits, counterTimeoutMs: 5_000 } } },
    { inputPreparation: { ...preparation, limits: { ...limits, retentionMs: 3_000 } } },
    { inputPreparation: { ...preparation, limits: { ...limits, maxScopeAggregateBytes: 1 } } },
  ])('refuses operational config just as construction does: %j', async (extra) => {
    const config = await embeddedConfig(extra);
    let constructionError: unknown;
    try { createTestEngineWithAdapters(config, []); } catch (error) { constructionError = error; }
    expect(constructionError).toBeInstanceOf(Error);
    const report = checkDaemonConfig(config, { source: 'embedded', brains: [] });
    expect(report.ok).toBe(false);
    expect(report.effective).toBeUndefined();
    expect(report.issues).toEqual([expect.objectContaining({
      code: 'invalid_value', message: (constructionError as Error).message,
    })]);
  });

  it.each<Partial<DaemonConfig>>([
    {},
    { deviceAssertion: { audiences: [] } },
    {
      presence: { minimumIntervalMs: 1, intervalMs: 2, ttlMs: 3 },
      deviceAssertion: { audiences: ['audience'], ttlMs: 1 }, inputPreparation: preparation,
    },
  ])('accepts defaults and valid operational bounds with construction parity: %j', async (extra) => {
    const config = await embeddedConfig(extra);
    const report = checkDaemonConfig(config, { source: 'embedded', brains: [] });
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    const daemon = createTestEngineWithAdapters(config, []);
    expect(report.effective).toEqual(daemon.status().config);
    expect(resolveScope).not.toHaveBeenCalled();
    expect(resolveSource).not.toHaveBeenCalled();
  });

  it('Daemon.status().config is the report checkDaemonConfig builds', async () => {
    const config = await embeddedConfig({ agentHome: testAgentHomeConfig() });
    const adapters = [new StubBrainAdapter('pi')];
    const daemon = createTestEngineWithAdapters(config, adapters);
    const status = daemon.status();
    expect(status.config).toEqual(checkDaemonConfig(config, { source: 'embedded', brains: adapters.map(brainFromAdapter) }).effective);
    expect(status.config.brains).toEqual([{ id: 'pi', source: 'injected', toolAuthorizationAuto: false }]);
    expect(status.config.directories.agentHomes).toBe(path.join(path.resolve(config.agentHome!.hostStorageRoot), 'agents'));
    expect(status.config.memory.mcp).toBe(status.agentMemoryMcp);
  });

  describe.skipIf(process.platform === 'win32')('#493 execution scratch root and the socket path budget', () => {
    it('keeps scratch beside a short store', async () => {
      const config = await embeddedConfig({ storage: undefined });
      const { effective } = checkDaemonConfig(config, { source: 'embedded', brains: [] });
      expect(effective?.directories.scratchRoot).toMatchObject({ source: 'store', path: path.join(await fs.realpath(config.storeDir!), 'tmp') });
      expect(effective!.directories.scratchRoot.socketPathBytes).toBeLessThanOrEqual(effective!.directories.scratchRoot.socketPathMaximumBytes!);
    });

    it('refuses a default store whose tmp exceeds the brain Unix socket budget instead of inventing a short root (T37)', async () => {
      const storeDir = path.join(await tmpDir('byok-effective-long-'), 'Library', 'Application Support', 'AiphaBee', 'Local Agent', 'x'.repeat(40));
      const { ok, issues } = checkDaemonConfig(await embeddedConfig({ storeDir, storage: undefined }), { source: 'embedded', brains: [] });
      expect(ok).toBe(false);
      expect(issues).toEqual([expect.objectContaining({ code: 'invalid_value', path: 'storage.scratchRoot', message: expect.stringContaining('is too long for brain Unix sockets') })]);
    });

    it('reports an explicit scratch root past the budget as an error at storage.scratchRoot', async () => {
      const scratchRoot = path.join(os.tmpdir(), 'y'.repeat(120));
      const { ok, issues } = checkDaemonConfig(await embeddedConfig({ storage: { scratchRoot } }), { source: 'embedded', brains: [] });
      expect(ok).toBe(false);
      expect(issues).toEqual([expect.objectContaining({ code: 'invalid_value', path: 'storage.scratchRoot', message: expect.stringContaining('is too long for brain Unix sockets') })]);
    });
  });

  const reportInput = (memory: Pick<Parameters<typeof describeEffectiveDaemonConfig>[0], 'memoryHelper' | 'agentMemoryMcpAdmission'>) => describeEffectiveDaemonConfig({
    config: { localAgentRelease: { version: '1' }, productName: 'A', productId: 'a', serverUrl: 'http://127.0.0.1:1', agentHome: { hostStorageRoot: '/h' } },
    storeDir: '/s', scratchRoot: '/s/tmp', adapters: [], brainSource: 'injected', platform: 'darwin', ...memory,
  });

  it('#614: a resolvable memory helper mounts the memory MCP on every Agent task', () => {
    const effective = reportInput({ memoryHelper: { state: 'resolved', path: '/sdk/agent-memory-fs' }, agentMemoryMcpAdmission: 'admitted' });
    expect(effective.memory).toEqual({ mcp: 'admitted', helper: { state: 'resolved', path: '/sdk/agent-memory-fs' } });
    expect(effective.mcpServers[0]).toEqual({ name: 'byokagentmemory', kind: 'sdk-reserved', mount: 'per-task', detail: expect.stringContaining('every Agent task') });
  });

  it('#603: a missing memory helper is reported with its reason instead of silently disabling memory', () => {
    const reason = 'SDK Agent memory helper release assets missing; build with `bun run build:release`';
    const effective = reportInput({ memoryHelper: { state: 'missing', reason }, agentMemoryMcpAdmission: 'unavailable' });
    expect(effective.memory.helper).toEqual({ state: 'missing', reason });
    expect(effective.mcpServers[0]).toEqual({ name: 'byokagentmemory', kind: 'sdk-reserved', mount: 'unavailable', detail: `SDK Agent memory helper did not resolve: ${reason}` });
  });

  it('lists host toolset servers and the tool-authorization mode', () => {
    const effective = describeEffectiveDaemonConfig({
      config: {
        localAgentRelease: { version: '1' }, productName: 'A', productId: 'a', serverUrl: 'http://127.0.0.1:1',
        mcpToolsets: { crm: { mcpServers: { acme: { command: '/bin/acme-mcp' } } } }, toolAuthorization: { default: 'auto' }, localToolApproval: 'allow',
      },
      memoryHelper: { state: 'not-needed' }, agentMemoryMcpAdmission: 'unavailable', storeDir: '/s', scratchRoot: '/s/tmp',
      adapters: [], brainSource: 'injected', platform: 'linux',
    });
    expect(effective.mcpServers).toContainEqual({ name: 'acme', kind: 'host-toolset', mount: 'per-task', detail: 'offers that require toolset crm' });
    expect(effective.toolAuthorization).toEqual({ mode: 'static', byBrain: {}, localToolApproval: 'allow' });
    expect(effective.directories.scratchRoot).toEqual({ path: '/s/tmp', source: 'store', socketPathBytes: 6, socketPathMaximumBytes: expect.any(Number) });
  });
});
