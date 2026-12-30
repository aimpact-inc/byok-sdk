import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { McpAuthorityError, probeMcpServerTools } from '../daemon/mcp-tools-probe';
import { MCP_OBSERVATION_MAX_STDOUT_BYTES } from '@byok-sdk/runtime/internal';
import { testRuntimeEnv } from './fixtures/runtime-env';
import type { McpStdioServerConfig } from '@byok-sdk/runtime';

/**
 * The daemon-facing half of the MCP observation: what the spawned child is
 * allowed to see of the daemon's environment and working directory, that it is
 * always gone once the observation settles, and how a failure is classified
 * for the runner's retry decision.
 *
 * The protocol contract underneath — framing, byte bounds, drift, the full
 * name-rule matrix — belongs to the shared core and is covered by
 * `./mcp-core.test.ts`.
 */
const PROBE_FIXTURE = fileURLToPath(new URL('./fixtures/probe-mcp-server.mjs', import.meta.url));
const ECHO_FIXTURE = fileURLToPath(new URL('./fixtures/toolset-echo-mcp.mjs', import.meta.url));

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

async function tmpRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-mcp-probe-'));
  roots.push(root);
  return root;
}

interface FixtureConfig {
  tools?: unknown;
  silent?: boolean;
  floodBytes?: number;
  dumpEnvTo?: string;
  dumpPidTo?: string;
}

function fixtureServer(config: FixtureConfig): McpStdioServerConfig {
  return { command: process.execPath, args: [PROBE_FIXTURE, JSON.stringify(config)] };
}

/** The environment the real runtime child of a task would receive. */
function runtimeEnv(): Record<string, string> {
  return testRuntimeEnv();
}

async function probe(
  server: McpStdioServerConfig,
  overrides: { timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<readonly string[]> {
  return probeMcpServerTools('probed_server', server, {
    label: 'probed server',
    timeoutMs: overrides.timeoutMs ?? 5_000,
    env: overrides.env ?? runtimeEnv(),
  });
}

describe('probeMcpServerTools — observed tool names', () => {
  it('returns the sorted names of a well-formed server', async () => {
    const tools = await probe(fixtureServer({ tools: [{ name: 'find_leads' }, { name: 'echo' }] }));
    expect(tools).toEqual(['echo', 'find_leads']);
  });

  it('rejects a repeated tool name instead of quietly de-duplicating it', async () => {
    // Two entries with one name is a server that cannot say what it exposes.
    // Collapsing them would pick a winner on the model's behalf.
    await expect(probe(fixtureServer({ tools: [{ name: 'echo' }, { name: 'echo' }] })))
      .rejects.toThrow(/more than once/u);
  });

  it('observes the shipped toolset-echo fixture the live smokes use', async () => {
    const root = await tmpRoot();
    const auditPath = path.join(root, 'audit.jsonl');
    const tools = await probe({
      command: process.execPath,
      args: [ECHO_FIXTURE, auditPath],
    });
    expect(tools).toEqual(['echo']);
    const handshake = (await fs.readFile(auditPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { kind: string }).kind)
      .filter((kind) => kind !== 'spawn');
    expect(handshake).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  });

  // Each of these would forge a second grant, or a different config key, out
  // of one legitimate one if it were interpolated into `--allowedTools
  // mcp__<server>__<tool>` or `mcp_servers.<server>.tools.<tool>
  // .approval_mode`. One bad name rejects the WHOLE observation — a partial
  // grant is never produced.
  const ungrantable: Array<[string, unknown]> = [
    ['a comma', 'evil,tool'],
    ['a dot', 'a.b'],
    ['a name longer than 64 characters', 'a'.repeat(100)],
    ['a leading dash', '-rf'],
    ['a quote', 'ev"il'],
    ['whitespace', 'two words'],
  ];
  for (const [label, name] of ungrantable) {
    it(`rejects the whole observation for a tool name with ${label}`, async () => {
      await expect(probe(fixtureServer({ tools: [{ name: 'echo' }, { name }] })))
        .rejects.toThrow(McpAuthorityError);
      await expect(probe(fixtureServer({ tools: [{ name: 'echo' }, { name }] })))
        .rejects.toThrow(/ungrantable tool name/);
    });
  }

  it.each([
    ['a non-string tool name', [{ name: 42 }]],
    ['a non-object tool entry', ['echo']],
  ])('rejects %s as the server\'s own answer', async (_label, tools) => {
    // Caught by the MCP package's own result validation rather than by this
    // SDK's name rules, so the message is the package's. What must hold is the
    // classification: a `tools/list` result that is not one is permanent.
    await expect(probe(fixtureServer({ tools }))).rejects.toThrow(McpAuthorityError);
  });

  it('classifies an ungrantable answer as a permanent authority failure, not a transient one', async () => {
    // The distinction the task runner declines on: a retry cannot change what
    // the same configured command reports about itself.
    await expect(probe(fixtureServer({ tools: [{ name: 'a.b' }] })))
      .rejects.toBeInstanceOf(McpAuthorityError);
    await expect(probe(fixtureServer({ silent: true }), { timeoutMs: 1_000 }))
      .rejects.not.toBeInstanceOf(McpAuthorityError);
  });

  it('rejects a server that floods stdout past the byte cap instead of buffering it', async () => {
    await expect(probe(
      fixtureServer({ floodBytes: MCP_OBSERVATION_MAX_STDOUT_BYTES + 64_000 }),
      { timeoutMs: 15_000 },
    )).rejects.toThrow(/more than \d+ bytes of stdout/);
  }, 20_000);
});

describe('probeMcpServerTools — spawned child', () => {
  it('never hands this SDK\'s own BYOK_* control-plane variables to the probed server', async () => {
    const root = await tmpRoot();
    const dumpEnvTo = path.join(root, 'env.json');
    const restore = { ...process.env };
    process.env.BYOK_SECRET = 'control-plane-secret';
    try {
      await probe(fixtureServer({ tools: [{ name: 'echo' }], dumpEnvTo }));
    } finally {
      delete process.env.BYOK_SECRET;
      Object.assign(process.env, restore);
    }
    const childEnv = JSON.parse(await fs.readFile(dumpEnvTo, 'utf8')) as Record<string, string>;
    expect(childEnv).not.toHaveProperty('BYOK_SECRET');
    expect(JSON.stringify(childEnv)).not.toContain('control-plane-secret');
    // The rest of the runtime environment still arrives.
    expect(childEnv.PATH).toBe(process.env.PATH);
  });

  it('layers an SDK-reserved server\'s own env over the runtime base', async () => {
    const root = await tmpRoot();
    const dumpEnvTo = path.join(root, 'env.json');
    const server = fixtureServer({ tools: [{ name: 'echo' }], dumpEnvTo });
    await probe({ ...server, env: { BYOK_AGENT_MESSAGE_CONTEXT: 'context-token' } });
    const childEnv = JSON.parse(await fs.readFile(dumpEnvTo, 'utf8')) as Record<string, string>;
    // The hard deny governs what leaks in from the AMBIENT environment; a
    // task-scoped value the SDK deliberately hands one of its own reserved
    // helpers is layered on top, exactly as the runtime path layers it.
    expect(childEnv.BYOK_AGENT_MESSAGE_CONTEXT).toBe('context-token');
  });

  it('times out and leaves no lingering child behind', async () => {
    const root = await tmpRoot();
    const dumpPidTo = path.join(root, 'pid.txt');
    await expect(probe(fixtureServer({ silent: true, dumpPidTo }), { timeoutMs: 750 }))
      .rejects.toThrow(/timed out|timeout/iu);
    const pid = Number(await fs.readFile(dumpPidTo, 'utf8'));
    expect(Number.isInteger(pid)).toBe(true);
    await expect.poll(() => {
      try {
        process.kill(pid, 0);
        return 'alive';
      } catch {
        return 'gone';
      }
    }, { timeout: 5_000 }).toBe('gone');
  });

  it('reports a command that cannot start at all', async () => {
    const root = await tmpRoot();
    await expect(probe({ command: path.join(root, 'does-not-exist') }))
      .rejects.toThrow(/failed to start|exited before/u);
  });
});
