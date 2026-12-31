import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  ControlError,
  OpenError,
  ProviderKey,
  StillRunning,
  WITHOUT_ASKING,
  open,
  probe,
  type Event,
  type Launch,
  type ToolCall,
} from '@byok-sdk/runtime';
import { SteerUnsupportedError, taskRuntimeTarget } from '@byok-sdk/runtime/internal';
import {
  INTERNAL_AUTH_RECEIPT,
  driverSessionToSession,
  startDriverSession,
  type DriverHost,
  type DriverSession,
  type ReceiptVerdict,
} from '../adapters/runtime-session.js';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { PiAdapter } from '../adapters/pi/pi-adapter.js';
import { ClaudeAdapter } from '../adapters/claude/claude-adapter.js';
import { CodexAdapter } from '../adapters/codex/codex-adapter.js';
import { AgyAdapter } from '../adapters/antigravity/agy-adapter.js';
import { OpenCodeAdapter } from '../adapters/opencode/opencode-adapter.js';
import { DshAdapter } from '../adapters/dsh/dsh-adapter.js';
import { GrokAdapter } from '../adapters/grok/grok-adapter.js';
import { createRuntimes } from '../adapters/runtime-adapters.js';
import { fakeRuntime } from '../testing/index.js';
import { startPreparedOperation } from './fixtures/prepared-operation.js';

function baseLaunch(overrides: Partial<Launch> = {}): Launch {
  return {
    cwd: '/workspace',
    scratch: '/scratch',
    state: '/state',
    env: { PATH: process.env.PATH ?? '/usr/bin' },
    subscription: false,
    mcpServers: [],
    readOnly: false,
    withoutAsking: false,
    images: false,
    skills: [],
    ...overrides,
  };
}

async function collectTurn(events: AsyncIterable<Event>): Promise<Event[]> {
  const out: Event[] = [];
  for await (const event of events) {
    out.push(event);
    if (event.kind === 'turn_ended') return out;
  }
  throw new Error('event stream ended before turn_ended');
}

describe('worker adapters Runtime contract', () => {
  it('exposes flat Descriptors matching each adapter TS capability', () => {
    const pi = new PiAdapter().descriptor();
    expect(pi).toMatchObject({
      id: 'pi',
      steer: true,
      resume: true,
      mcpServers: true,
      toolGate: true,
      fileScope: true,
      readOnly: true,
      usagePerRequest: true,
      images: true,
      skills: true,
      prepareInput: true,
      onlyWithoutAsking: false,
    });

    const piDurable = new PiAdapter({ durableLane: true }).descriptor();
    expect(piDurable).toMatchObject({
      id: 'pi',
      steer: false,
      resume: false,
      readOnly: false,
      images: false,
      skills: false,
      prepareInput: false,
      onlyWithoutAsking: false,
    });

    const claude = new ClaudeAdapter().descriptor();
    expect(claude).toMatchObject({
      id: 'claude',
      steer: false,
      resume: true,
      toolGate: true,
      subscription: true,
      images: true,
      skills: true,
      accounts: { configDirEnv: 'CLAUDE_CONFIG_DIR', usageProbe: true },
      onlyWithoutAsking: false,
    });

    const codex = new CodexAdapter().descriptor();
    expect(codex).toMatchObject({
      id: 'codex',
      steer: true,
      resume: true,
      toolGate: false,
      subscription: true,
      images: true,
      skills: true,
      accounts: { configDirEnv: 'CODEX_HOME', usageProbe: true },
      onlyWithoutAsking: false,
    });

    const agy = new AgyAdapter().descriptor();
    expect(agy).toMatchObject({
      id: 'agy',
      onlyWithoutAsking: true,
      subscription: true,
      skills: true,
      readOnly: process.platform === 'darwin',
    });

    const opencode = new OpenCodeAdapter().descriptor();
    expect(opencode).toMatchObject({
      id: 'opencode',
      onlyWithoutAsking: true,
      steer: false,
      resume: true,
      skills: false,
    });

    const dsh = new DshAdapter({
      home: path.join(os.tmpdir(), 'byok-test-dsh-desc'),
      model: { provider: 'deepseek', model: 'deepseek-v4-flash' },
      resolveKey: async () => 'k',
    }).descriptor();
    expect(dsh).toMatchObject({
      id: 'dsh',
      steer: true,
      resume: true,
      providerKey: true,
      images: false,
      skills: false,
      onlyWithoutAsking: false,
    });

    const grok = new GrokAdapter().descriptor();
    expect(grok).toMatchObject({
      id: 'grok',
      steer: false,
      resume: true,
      // TS keeps onlyWithoutAsking true until Grok enforces dontAsk in stdio mode.
      onlyWithoutAsking: true,
    });
  });

  it('enforces WITHOUT_ASKING and readOnly refusal via probe/open on agy, opencode, and grok', async () => {
    for (const runtime of [new AgyAdapter(), new OpenCodeAdapter(), new GrokAdapter()]) {
      await expect(probe(runtime, baseLaunch({ withoutAsking: false }))).rejects.toMatchObject({
        name: 'OpenError',
        kind: 'missing',
        detail: WITHOUT_ASKING,
      });
      await expect(open(runtime, baseLaunch({ readOnly: true, withoutAsking: true }))).rejects.toMatchObject({
        name: 'OpenError',
        kind: 'unsupported',
        detail: 'read_only',
      });
    }
  });

  it('builds Runtime instances via createRuntimes and fakeRuntime', async () => {
    const runtimes = createRuntimes({ runtimeAllowlist: ['pi', 'claude', 'codex', 'agy'] });
    expect(runtimes.map((runtime) => runtime.descriptor().id)).toEqual(['pi', 'claude', 'codex', 'agy']);

    const fake = fakeRuntime('claude', { detect: { kind: 'available', version: '2.1.336', executablePath: '/bin/claude' } });
    expect(fake.descriptor().id).toBe('claude');
    await expect(probe(fake, baseLaunch())).resolves.toEqual({ executable: '/bin/claude', version: '2.1.336' });
    await expect(probe(fakeRuntime('grok'), baseLaunch())).rejects.toBeInstanceOf(OpenError);
  });

  it('bridges legacy Session control, turn_ended uniqueness, steer errors, and StillRunning', async () => {
    let closeShouldFail = true;
    const legacy: DriverSession = {
      sessionRef: 's-1',
      events: (async function* () {
        yield { type: 'progress', text: 'hello' };
        yield { type: 'message_draft_delta', text: 'ignored', startsMessage: true };
        yield { type: 'tool_use', tool: 'read', toolCallId: 'c1', input: { path: 'a' } };
        yield { type: 'tool_result', tool: 'read', toolCallId: 'c1', output: 'ok', isError: false };
        yield { type: 'usage', inputTokens: 10, outputTokens: 5 };
        yield { type: 'turn_end' };
      })(),
      steer: vi.fn(async () => { throw new SteerUnsupportedError('claude', 'no steer'); }),
      followUp: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async () => {
        if (closeShouldFail) {
          closeShouldFail = false;
          throw new RuntimeDisposalFailure({ stage: 'quiescence', reason: 'still alive' }, { cause: new Error('still alive') });
        }
      }),
    };

    const session = driverSessionToSession(legacy);
    expect(session.control.sessionRef()).toBe('s-1');
    await expect(session.control.steer({ text: 'redirect', images: [] })).rejects.toMatchObject({
      name: 'ControlError',
      code: 'unsupported',
    });

    const events = await collectTurn(session.events);
    expect(events.map((event) => event.kind)).toEqual(['text', 'tool_started', 'tool_ended', 'usage', 'turn_ended']);
    expect(events.at(-1)).toEqual({ kind: 'turn_ended', end: { kind: 'completed' } });
    await expect(session.control.interrupt()).rejects.toBeInstanceOf(ControlError);

    await expect(session.control.close()).rejects.toBeInstanceOf(StillRunning);
    await expect(session.control.close()).resolves.toBeUndefined();
    await expect(session.control.prompt({ text: 'after close', images: [] })).rejects.toMatchObject({
      name: 'ControlError',
      code: 'closed',
    });
  });

  it('bridges real synthetic claude, codex, and grok subprocesses through Session { control, events }', async () => {
    for (const id of ['claude', 'codex', 'grok'] as const) {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), `byok-${id}-rt-`));
      const home = path.join(directory, 'home');
      await fs.mkdir(home);
      const binary = fileURLToPath(new URL(id === 'grok' ? './fixtures/fake-acp-agent.mjs' : `./fixtures/fake-${id}.mjs`, import.meta.url));
      const resolveBin = () => ({ command: binary, source: 'path' as const });
      const adapter = id === 'claude'
        ? new ClaudeAdapter({ resolveBin })
        : id === 'codex' ? new CodexAdapter({ resolveBin }) : new GrokAdapter({ resolveBin });

      const legacy = await startPreparedOperation(adapter, {
        target: taskRuntimeTarget(adapter.driverDescriptor),
        instruction: 'bridge smoke',
      }, {
        workspaceDir: directory,
        env: { PATH: process.env.PATH, HOME: home },
      });
      const session = driverSessionToSession(legacy);
      try {
        const turn = await collectTurn(session.events);
        expect(turn.at(-1)).toEqual({ kind: 'turn_ended', end: { kind: 'completed' } });
        expect(session.control.sessionRef()).toBeTruthy();
      } finally {
        await session.control.close();
        await session.control.close();
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('forwards full Launch fields and keeps providerKey out of forwardedEnvironmentNames', async () => {
    const captured: { startInput?: unknown; verdict?: unknown } = {};
    const host: DriverHost = {
      driverDescriptor: new PiAdapter().driverDescriptor,
      detect: async () => ({ kind: 'available', version: '1.0.0', executablePath: '/bin/pi' }),
      prepare: async () => ({
        kind: 'prepared',
        operation: {
          start: async (startInput) => {
            captured.startInput = startInput;
            if (startInput.toolAuthorization !== undefined) {
              captured.verdict = await startInput.toolAuthorization.authorize({ toolCallId: 'c1', toolName: 'bash', input: { cmd: 'ls' }, cwd: '/workspace' });
            }
            return {
              sessionRef: 's-forwarded',
              events: (async function* () { yield { type: 'turn_end' as const }; })(),
              steer: async () => {},
              followUp: async () => {},
              interrupt: async () => {},
              close: async () => {},
            };
          },
        },
      }),
    };

    const secret = 'sk-test-secret';
    const session = await startDriverSession(host, baseLaunch({
      executable: '/custom/pi',
      instructions: 'Be concise.',
      fileScope: [
        { path: '/ws/rw', writable: true },
        { path: '/ws/ro', writable: false },
      ],
      provider: { protocol: 'anthropic-messages', model: 'claude-sonnet', vendor: 'anthropic', baseUrl: 'https://api.example', contextTokens: 200_000, outputTokens: 8_192 },
      providerKey: new ProviderKey(secret),
      state: '/state/home',
      images: true,
      skills: [{ id: 's1', name: 'skill-1', dir: '/skills/1' }],
      toolGate: {
        async authorize(call: ToolCall) {
          expect(call).toEqual({ name: 'bash', arguments: JSON.stringify({ cmd: 'ls' }) });
          const verdict: ReceiptVerdict = {
            kind: 'allow',
            [INTERNAL_AUTH_RECEIPT]: { decision: 'allow' },
          };
          return verdict;
        },
      },
    }), undefined, { providerKeyEnv: 'ANTHROPIC_API_KEY' });

    await session.control.prompt({ text: 'hello', images: ['/img/1.png'] });
    const turn = await collectTurn(session.events);
    await session.control.close();

    expect(turn.at(-1)).toEqual({ kind: 'turn_ended', end: { kind: 'completed' } });
    const startInput = captured.startInput as Record<string, unknown>;
    const manifest = startInput.manifest as Record<string, unknown>;
    const env = startInput.env as Record<string, string>;
    expect(env.BYOK_PI_BIN).toBe('/custom/pi');
    expect(env.ANTHROPIC_API_KEY).toBe(secret);
    expect(manifest.forwardedEnvironmentNames).not.toContain('ANTHROPIC_API_KEY');
    expect(manifest.forwardedEnvironmentNames).toContain('BYOK_PI_BIN');
    expect(startInput.instruction).toBe('Be concise.\n\nhello');
    expect(startInput.resourceFolders).toEqual(['/ws/rw', '/ws/ro']);
    expect(startInput.readOnlyFolders).toEqual(['/ws/ro']);
    expect(startInput.images).toEqual([{ path: '/img/1.png' }]);
    expect(startInput.skills).toEqual([{ id: 's1', name: 'skill-1', dir: '/skills/1', description: '' }]);
    expect(manifest.lease).toEqual({ leaseId: 'runtime-launch', canonicalHome: '/state/home' });
    expect(captured.verdict).toEqual({ decision: 'allow' });

    await expect(startDriverSession(host, baseLaunch({
      providerKey: new ProviderKey(secret),
    })).then((s) => s.control.prompt({ text: 'hi', images: [] }))).rejects.toMatchObject({
      name: 'OpenError',
      kind: 'unsupported',
      detail: 'provider_key',
    });
  });
});
