import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeAdapterOptions } from '@byok-sdk/worker/claude';
import type { CodexAdapterOptions } from '@byok-sdk/worker/codex';
import type { GrokAdapterOptions } from '@byok-sdk/worker/grok';
import type { PiAdapterOptions } from '@byok-sdk/worker/pi';
import { loadConfig } from '../bin/config';
import { runConfigCheckCommand } from '../bin/commands/config-check';
import { OFFICIAL_LOCAL_AGENT_RELEASE } from '../bin/official-release';
import { checkDaemonConfig } from '../daemon/config-schema/check';
import { createTestDaemon } from './fixtures/test-device';

/**
 * #1094 acceptance: a Acme-shaped `byok-agent` config file sets the
 * runtime isolation options, a static `auto` tool authorization alone,
 * without the embedded path. The recording subclasses
 * capture the options `createDaemon` constructs each bundled adapter with.
 */
const constructed = vi.hoisted(() => ({
  pi: [] as PiAdapterOptions[],
  claude: [] as ClaudeAdapterOptions[],
  codex: [] as CodexAdapterOptions[],
  grok: [] as GrokAdapterOptions[],
}));
vi.mock('../../../worker/src/adapters/pi/pi-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/worker/pi')>();
  class RecordingPiAdapter extends actual.PiAdapter {
    constructor(options: PiAdapterOptions = {}) {
      super(options);
      constructed.pi.push(options);
    }
  }
  return { ...actual, PiAdapter: RecordingPiAdapter };
});
vi.mock('../../../worker/src/adapters/claude/claude-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/worker/claude')>();
  class RecordingClaudeAdapter extends actual.ClaudeAdapter {
    constructor(options: ClaudeAdapterOptions = {}) {
      super(options);
      constructed.claude.push(options);
    }
  }
  return { ...actual, ClaudeAdapter: RecordingClaudeAdapter };
});
vi.mock('../../../worker/src/adapters/codex/codex-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/worker/codex')>();
  class RecordingCodexAdapter extends actual.CodexAdapter {
    constructor(options: CodexAdapterOptions = {}) {
      super(options);
      constructed.codex.push(options);
    }
  }
  return { ...actual, CodexAdapter: RecordingCodexAdapter };
});
vi.mock('../../../worker/src/adapters/grok/grok-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/worker/grok')>();
  class RecordingGrokAdapter extends actual.GrokAdapter {
    constructor(options: GrokAdapterOptions = {}) {
      super(options);
      constructed.grok.push(options);
    }
  }
  return { ...actual, GrokAdapter: RecordingGrokAdapter };
});

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'host-config-only.json');
const dirs: string[] = [];

interface AcmeConfigFile {
  readonly file: string;
  readonly storeDir: string;
  readonly hostRoot: string;
}

/**
 * The fixture as a config file whose store and Agent home
 * are fresh temp directories. `edit` can turn it into another shape.
 */
async function acme(edit?: (input: Record<string, any>) => void): Promise<AcmeConfigFile> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-acme-cli-'));
  dirs.push(dir);
  const storeDir = path.join(dir, 'computer');
  const hostRoot = path.join(dir, 'host');
  await Promise.all([fs.mkdir(storeDir), fs.mkdir(hostRoot)]);
  const input = JSON.parse(readFileSync(fixture, 'utf8')) as Record<string, any>;
  input.storeDir = storeDir;
  input.agentHome = { hostStorageRoot: hostRoot };
  edit?.(input);
  const file = path.join(dir, 'config.json');
  await fs.writeFile(file, JSON.stringify(input));
  return { file, storeDir, hostRoot };
}

function clearConstructed(): void {
  constructed.pi.splice(0);
  constructed.claude.splice(0);
  constructed.codex.splice(0);
  constructed.grok.splice(0);
}

afterEach(async () => {
  clearConstructed();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('Acme-shaped CLI config sets isolation and static auto from the file alone (#1094)', () => {
  it('loads through the CLI, constructs with createDaemon, and reports and applies every value', async () => {
    const { file } = await acme();
    const config = loadConfig(file);
    expect(config.localAgentRelease).toEqual(OFFICIAL_LOCAL_AGENT_RELEASE);

    const daemon = createTestDaemon(config);
    const effective = daemon.status().config;
    expect(effective.runtimes).toEqual([
      { id: 'pi', source: 'sdk-built', toolAuthorizationAuto: true, isolation: { agentUserContext: 'excluded' }, versionPolicy: { minimumVersion: '1.9.1' }, runtimeEnvironment: { base: 'login-shell' } },
      { id: 'claude', source: 'sdk-built', toolAuthorizationAuto: true, isolation: { agentUserContext: 'excluded', agentSessionPersistence: 'disabled' }, versionPolicy: { minimumVersion: '2.1.336' }, runtimeEnvironment: { base: 'login-shell' } },
    ]);
    expect(effective.toolAuthorization).toEqual({
      mode: 'static',
      byRuntime: { pi: 'auto', claude: 'auto' },
      localToolApproval: 'host-only',
    });

    // The bundled adapters received exactly the configured options; an unset option keeps the adapter default.
    expect(constructed.pi).toEqual([expect.objectContaining({ agentUserContext: 'excluded' })]);
    expect(constructed.claude).toEqual([expect.objectContaining({ agentUserContext: 'excluded', agentSessionPersistence: 'disabled' })]);
    expect(constructed.codex).toEqual([]);
    expect(constructed.grok).toEqual([]);
  });

  it('byok-agent config check reports the same effective values with no issues', async () => {
    const { file } = await acme();
    const daemon = createTestDaemon(loadConfig(file));
    const { $schema: _schema, ...input } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const check = checkDaemonConfig(input, { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE });
    expect(check).toEqual({ ok: true, issues: [], effective: daemon.status().config });

    const lines: string[] = [];
    expect(runConfigCheckCommand(file, { json: false }, { log: (line) => lines.push(line) })).toBe(0);
    const out = lines.join('\n');
    expect(out).toContain('result: ok (0 errors)');
    expect(out).toContain('pi [sdk-built] auto supported agentUserContext=excluded');
    expect(out).toContain('claude [sdk-built] auto supported agentUserContext=excluded agentSessionPersistence=disabled');
    expect(out).toContain('tool authorization: static (local tool approval: host-only)');
  });

  it('still expresses Codex isolation and its static all mode', async () => {
    const { file } = await acme((input) => {
      input.runtimeAllowlist = ['codex'];
      input.runtimes = { codex: { agentUserMcpServers: 'excluded', agentUserContext: 'excluded' } };
      input.toolAuthorization = { default: 'all' };
    });
    const daemon = createTestDaemon(loadConfig(file));
    const effective = daemon.status().config;
    expect(effective.toolAuthorization).toEqual({ mode: 'static', byRuntime: { codex: 'all' }, localToolApproval: 'host-only' });
    expect(constructed.codex).toEqual([expect.objectContaining({ agentUserMcpServers: 'excluded', agentUserContext: 'excluded' })]);

    const lines: string[] = [];
    expect(runConfigCheckCommand(file, { json: false }, { log: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toContain('codex [sdk-built] auto unsupported agentUserMcpServers=excluded agentUserContext=excluded sandbox=user-or-workspace-write');
  });

  it('builds the Grok adapter from the file alone when runtimeAllowlist lists grok', async () => {
    const versionPolicy = { minimumVersion: '1.0.100', block: [{ kind: 'exact' as const, version: '1.0.101' }] };
    const { file } = await acme((input) => {
      input.runtimeAllowlist = ['grok'];
      input.runtimes = { grok: { compatInstructions: 'disabled', agentUserMcpServers: 'excluded', agentUserContext: 'excluded', versionPolicy } };
      input.toolAuthorization = { default: 'all' };
    });
    const daemon = createTestDaemon(loadConfig(file));
    const effective = daemon.status().config;
    expect(effective.runtimes).toEqual([{
      id: 'grok', source: 'sdk-built', toolAuthorizationAuto: false, onlyWithoutAsking: true, runtimeEnvironment: { base: 'login-shell' },
      isolation: { compatInstructions: 'disabled', agentUserMcpServers: 'excluded', agentUserContext: 'excluded' }, versionPolicy,
    }]);
    expect(effective.toolAuthorization).toEqual({ mode: 'static', byRuntime: { grok: 'all' }, localToolApproval: 'host-only' });
    expect(constructed.grok).toEqual([expect.objectContaining({
      compatInstructions: 'disabled', agentUserMcpServers: 'excluded', agentUserContext: 'excluded', versionPolicy,
    })]);
    expect([...constructed.pi, ...constructed.claude, ...constructed.codex]).toEqual([]);

    const lines: string[] = [];
    expect(runConfigCheckCommand(file, { json: false }, { log: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toContain('grok [sdk-built] auto unsupported compatInstructions=disabled agentUserMcpServers=excluded');
  });

  it('does not build Grok without runtimeAllowlist, even when runtimes.grok is set', async () => {
    const { file } = await acme((input) => {
      delete input.runtimeAllowlist;
      input.runtimes = { grok: { compatInstructions: 'disabled' } };
      input.toolAuthorization = { default: 'all' };
    });
    const daemon = createTestDaemon(loadConfig(file));
    expect(daemon.status().config.runtimes.map((runtime) => runtime.id)).toEqual(['pi', 'claude', 'codex', 'agy']);
    expect(constructed.grok).toEqual([]);
  });
});
