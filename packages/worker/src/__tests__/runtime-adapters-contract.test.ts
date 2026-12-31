import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  ControlError,
  OpenError,
  StillRunning,
  WITHOUT_ASKING,
  open,
  probe,
  type Event,
  type Launch,
  type Session as LegacySession,
} from '@byok-sdk/runtime';
import { SteerUnsupportedError, adapterSessionToSession, taskRuntimeTarget } from '@byok-sdk/runtime/internal';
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
    const pi = new PiAdapter().toRuntime().descriptor();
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

    const piDurable = new PiAdapter({ durableLane: true }).toRuntime().descriptor();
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

    const claude = new ClaudeAdapter().toRuntime().descriptor();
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

    const codex = new CodexAdapter().toRuntime().descriptor();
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

    const agy = new AgyAdapter().toRuntime().descriptor();
    expect(agy).toMatchObject({
      id: 'agy',
      onlyWithoutAsking: true,
      subscription: true,
      skills: true,
      readOnly: process.platform === 'darwin',
    });

    const opencode = new OpenCodeAdapter().toRuntime().descriptor();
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
    }).toRuntime().descriptor();
    expect(dsh).toMatchObject({
      id: 'dsh',
      steer: true,
      resume: true,
      providerKey: true,
      images: false,
      skills: false,
      onlyWithoutAsking: false,
    });

    const grok = new GrokAdapter().toRuntime().descriptor();
    expect(grok).toMatchObject({
      id: 'grok',
      steer: false,
      resume: true,
      // TS keeps onlyWithoutAsking true until Grok enforces dontAsk in stdio mode.
      onlyWithoutAsking: true,
    });
  });

  it('enforces WITHOUT_ASKING and readOnly refusal via probe/open on agy, opencode, and grok', async () => {
    for (const runtime of [new AgyAdapter().toRuntime(), new OpenCodeAdapter().toRuntime(), new GrokAdapter().toRuntime()]) {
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
    const legacy: LegacySession = {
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

    const session = adapterSessionToSession(legacy);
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
        target: taskRuntimeTarget(adapter.descriptor),
        instruction: 'bridge smoke',
      }, {
        workspaceDir: directory,
        env: { PATH: process.env.PATH, HOME: home },
      });
      const session = adapterSessionToSession(legacy);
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
});
