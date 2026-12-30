import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { type EmbeddedHost, type EmbeddedHostOptions, openEmbeddedHost } from '@byok-sdk/host/node';
import type { MachineInfo } from '@byok-sdk/host';
import type { PairingCodeInfo } from '@byok-sdk/store';
import { taskRuntimeTarget } from '@byok-sdk/runtime/internal';
import { expect, vi } from 'vitest';
import type { StubRuntimeAdapter, StubSession } from '../../../../worker/src/__tests__/fixtures/stub-adapter';
import { type AgentRunInput, type SubmittedRun, submitAgentRun, waitForConclusion, waitForTerminal } from './agent-run';
import { freshTestAgentRef } from './test-agent';

/**
 * The one address these fixtures both bind and dial. Passing it as `hostname`
 * matters: without it Node binds the IPv6 wildcard `::`, which coexists with a
 * foreign process already holding the more specific `127.0.0.1:<port>`, so the
 * drawn ephemeral port can be answered by that stranger instead of by byok.
 * Binding the address we dial turns a collision into a loud `EADDRINUSE`.
 */
const LOOPBACK = '127.0.0.1';

/** The shortest time that a Host keeps the content of an ended run. */
export const KEEP_MS = 7n * 86_400_000n;

export interface RealServerHandle {
  readonly host: EmbeddedHost;
  readonly httpServer: HttpServer;
  readonly url: string;
  createPairingCode(): Promise<PairingCodeInfo>;
  close(): Promise<void>;
}

/**
 * `Server.close()` alone waits for every open connection to end. A daemon that a test did not stop
 * would keep one, so the connections are closed.
 */
function closeServer(httpServer: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    httpServer.close(() => resolve());
    httpServer.closeAllConnections?.();
  });
}

/** Without a `path`, the Host gets a file of its own that goes when it closes. */
export type StartRealServerOptions = Omit<EmbeddedHostOptions, 'path' | 'keepMs'> & { readonly path?: string };

/**
 * Boots a real Host of one product on a loopback port, for the tests that need the real behavior of
 * both sides, such as the cursor of the messages or the new device id of each pairing. `TestServer`
 * answers the other tests of this package.
 */
export async function startRealServer({ path, ...options }: StartRealServerOptions): Promise<RealServerHandle> {
  const directory = path === undefined ? mkdtempSync(join(tmpdir(), 'byok-real-server-')) : undefined;
  const host = await openEmbeddedHost({ ...options, path: path ?? join(directory!, 'host.sqlite'), keepMs: KEEP_MS });
  return new Promise((resolve) => {
    const httpServer = serve({ fetch: host.fetch, port: 0, hostname: LOOPBACK }, (info) => {
      resolve({
        host,
        httpServer: httpServer as HttpServer,
        url: `http://${LOOPBACK}:${info.port}`,
        createPairingCode: () => host.createPairingCode(),
        close: async () => {
          await host.close();
          await closeServer(httpServer as HttpServer);
          if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
        },
      });
    });
  });
}

/** What a reader of the message of an agent sees while the agent writes it. */
export type AgentMessageDraftEvent = ReturnType<EmbeddedHost['app']['messageDraft']> extends AsyncIterable<infer Event> ? Event : never;

export async function findMachine({ host }: Pick<RealServerHandle, 'host'>, deviceId: string): Promise<MachineInfo | undefined> {
  return (await host.app.listMachines(host.tenant)).find((machine) => machine.deviceId === deviceId);
}

/** Waits for the first poll of a device. Its `conn.hello` can come later. */
export async function waitForConnected(real: Pick<RealServerHandle, 'host'>, deviceId: string): Promise<void> {
  await vi.waitFor(async () => expect((await findMachine(real, deviceId))?.connected).toBe(true), { timeout: 5_000, interval: 20 });
}

/**
 * A run that resumes a session of its Agent. The device has to know the session, so a seed run makes
 * it first, and has ended when this returns. `session` is the stub session of the resumed run.
 * `beforeResume` runs after the end of the seed and before the resume.
 */
export async function submitResumedAgentRun(
  { host }: Pick<RealServerHandle, 'host'>,
  adapter: StubRuntimeAdapter,
  input: Omit<AgentRunInput, 'session' | 'harness'>,
  options: { readonly beforeResume?: () => Promise<void> } = {},
): Promise<SubmittedRun & { readonly session: StubSession; readonly sessionRef: string }> {
  // The seed runs on the same adapter that the resume names, so the session handoff matches exactly.
  const common = { ...input, agentRef: input.agentRef ?? freshTestAgentRef(), target: input.target ?? taskRuntimeTarget(adapter.descriptor) };
  const { run: _, ...seed } = common;
  const seedSessions = adapter.sessions.length;
  const seeded = await submitAgentRun(host, { ...seed, instruction: 'seed the Agent session' });
  await vi.waitFor(() => expect(adapter.sessions.length).toBeGreaterThan(seedSessions), { timeout: 5_000 });
  adapter.sessions[seedSessions]!.emit({ type: 'turn_end' });
  const { sessionRef } = await waitForTerminal(host, seeded.attempt, 'task.complete');
  expect(await waitForConclusion(host, seeded.run)).toMatchObject({ kind: 'completed' });

  await options.beforeResume?.();
  const resumedSessions = adapter.sessions.length;
  const submitted = await submitAgentRun(host, { ...common, session: { mode: 'resume', sessionRef } });
  await vi.waitFor(() => expect(adapter.sessions.length).toBeGreaterThan(resumedSessions), { timeout: 5_000 });
  return { ...submitted, session: adapter.sessions[resumedSessions]!, sessionRef };
}
