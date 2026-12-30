import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

const helperHarness = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  class Emitter {
    private readonly listeners = new Map<string, Listener[]>();

    on(event: string, listener: Listener): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }

    once(event: string, listener: Listener): this {
      const wrapped: Listener = (...args) => {
        this.off(event, wrapped);
        listener(...args);
      };
      return this.on(event, wrapped);
    }

    off(event: string, listener: Listener): this {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener));
      return this;
    }

    emit(event: string, ...args: unknown[]): boolean {
      const listeners = this.listeners.get(event) ?? [];
      if (listeners.length === 0 && event === 'error') throw args[0];
      for (const listener of listeners) listener(...args);
      return listeners.length !== 0;
    }
  }

  let lastChild: (Emitter & { exitCode: number | null }) | undefined;
  const requests: Array<Record<string, unknown>> = [];
  const spawn = vi.fn(() => {
    const stdout = new Emitter();
    const stderr = new Emitter();
    const stdin = new Emitter() as Emitter & {
      write: (line: string, callback?: (error?: Error | null) => void) => boolean;
      end: () => void;
    };
    const child = Object.assign(new Emitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill: vi.fn(),
    });
    stdin.write = (line, callback) => {
      const request = JSON.parse(line) as { id: string; op: string; expectedIdentity?: unknown };
      requests.push(request);
      queueMicrotask(() => {
        if (request.op === 'open') {
          stdout.emit('data', Buffer.from(`${JSON.stringify({
            id: request.id,
            ok: true,
            protocol: 4,
            result: { helperVersion: AGENT_MEMORY_HELPER_RELEASE.helperVersion, identity: request.expectedIdentity },
          })}\n`));
          return;
        }
        const error = Object.assign(new Error('simulated helper stdin EPIPE'), { code: 'EPIPE' });
        callback?.(error);
        stdin.emit('error', error);
      });
      return false;
    };
    stdin.end = vi.fn();
    lastChild = child;
    return child;
  });

  const execFile = vi.fn((_bin: string, args: string[], _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    expect(args).toEqual(['root-barrier']);
    const stdin = Object.assign(new Emitter(), {
      end: vi.fn(() => queueMicrotask(() => callback(null, '', ''))),
    });
    return { stdin };
  });

  return { spawn, execFile, lastChild: () => lastChild, requests: () => requests };
});

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: helperHarness.spawn,
  execFile: helperHarness.execFile,
}));

// Transport-only fault injection. Deployment admission has its own real
// release-artifact tests; this seam lets the fake child reach EPIPE.
vi.mock('../../../platform/src/util/agent-memory-helper-release', () => ({
  resolveAgentMemoryFilesystemHelper: () => '/opt/byok-agent-memory-fs',
  verifyAgentMemoryFilesystemHelper: (bin: string) => bin,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    // Spoofing process.platform leaves the host's Node filesystem constants in place.
    constants: {
      ...actual.constants,
      O_NOFOLLOW: actual.constants.O_NOFOLLOW ?? 0o400000,
      O_DIRECTORY: actual.constants.O_DIRECTORY ?? 0o200000,
      O_NONBLOCK: actual.constants.O_NONBLOCK ?? 0o4000,
    },
    existsSync: (filePath: Parameters<typeof actual.existsSync>[0]) => filePath === '/proc/self/fd' || actual.existsSync(filePath),
  };
});

import { createTestDaemonWithAdapters } from './fixtures/test-device';
import { isAgentMemorySecureFilesystemAvailable } from '../daemon/agent-memory';
import { openAgentMemoryFilesystemHelper } from '../daemon/agent-memory-fs-helper';
import { AGENT_MEMORY_HELPER_RELEASE } from '@byok-sdk/platform/internal';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';

async function withPlatform<T>(platform: NodeJS.Platform, operation: () => Promise<T> | T): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  if (descriptor === undefined) throw new Error('process.platform descriptor is unavailable for this regression guard');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try {
    return await operation();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

describe('Agent memory helper P1 regressions', () => {
  it('rejects helper configuration even when the Linux descriptor backend is available', async () => {
    await withPlatform('linux', () => {
      expect(isAgentMemorySecureFilesystemAvailable(true)).toBe(true);
      expect(() => createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Agent memory Linux helper regression guard',
        productId: 'agent-memory-linux-helper-regression-guard',
        serverUrl: 'http://localhost:1',
        agentHome: { hostStorageRoot: path.join(process.cwd(), '.tmp-agent-memory-linux-helper-home') },
        ...{ agentMemoryFilesystem: { helperBin: '/opt/byok-agent-memory-fs' } },
      }, [new StubRuntimeAdapter('pi')])).toThrow('DaemonConfig.agentMemoryFilesystem is not a known field');
    });
  });

  it('contains a helper stdin EPIPE as a rejected request instead of an uncaught process exception', async () => {
    const uncaught: Error[] = [];
    const onUncaught = (error: Error) => { uncaught.push(error); };
    process.on('uncaughtException', onUncaught);
    try {
      // CI runs this suite on Linux, but the helper is intentionally admitted
      // only on macOS. Override only admission so the mocked stdin reaches the
      // EPIPE branch on every runner.
      await withPlatform('darwin', async () => {
        const filesystem = await openAgentMemoryFilesystemHelper({
          helperBin: '/opt/byok-agent-memory-fs',
          canonicalHome: '/tmp/byok-agent-memory-helper-epipe',
          ancestorRoot: '/tmp',
          homeIdentity: { dev: 1n, ino: 2n },
        });
        const expectedRevision = `sha256:${'0'.repeat(64)}`;
        const requestCount = helperHarness.requests().length;
        await expect(filesystem.replace('MEMORY.md', expectedRevision, 'x'.repeat(1025), 1024)).rejects.toThrow('exceeds its requested byte limit');
        expect(helperHarness.requests()).toHaveLength(requestCount);

        await expect(filesystem.replace('MEMORY.md', expectedRevision, '\u0000', 1024)).rejects.toThrow('could not be written');
        const requests = helperHarness.requests();
        const request = requests[requests.length - 1];
        expect(request).toMatchObject({ op: 'replace', contentBase64: 'AA', maxBytes: 1024 });
        expect(request).not.toHaveProperty('content');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(uncaught).toEqual([]);
        const child = helperHarness.lastChild();
        if (child === undefined) throw new Error('helper spawn was not observed');
        child.exitCode = 0;
        child.emit('exit', 0, null);
        await filesystem.close();
      });
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
