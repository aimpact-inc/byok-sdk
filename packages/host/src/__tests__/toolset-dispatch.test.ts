import type { Server as HttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createByokServer, type ByokServer } from '../server';
import {
  connectFakeDaemonLongPoll,
  nextEnvelope,
  startServer,
  stopServer,
  type FakeLongPollDaemon,
  type FakeLongPollDaemonOptions,
  TEST_AGENT_DISPATCH,
} from './test-support';

const PRODUCT_ID = 'acme';
/** Short enough that a poll expecting nothing answers in ~200ms instead of ~50s. */
const SHORT_HOLD_MS = 200;

describe('logical MCP toolset dispatch', () => {
  let server: HttpServer | undefined;
  let byok: ByokServer | undefined;

  afterEach(async () => {
    await byok?.close();
    byok = undefined;
    if (server) await stopServer(server);
    server = undefined;
  });

  async function start(): Promise<{ byok: ByokServer; baseUrl: string }> {
    const instance = createByokServer({ storage: { kind: 'sqlite', path: ':memory:' }, productId: PRODUCT_ID, longPollHoldMs: SHORT_HOLD_MS });
    const started = await startServer(instance);
    server = started.server;
    byok = instance;
    return { byok: instance, baseUrl: started.baseUrl };
  }

  async function connect(
    started: { byok: ByokServer; baseUrl: string },
    opts: Omit<FakeLongPollDaemonOptions, 'productId'>,
  ): Promise<FakeLongPollDaemon> {
    return connectFakeDaemonLongPoll(started.baseUrl, started.byok, { productId: PRODUCT_ID, ...opts });
  }

  it('sends requiredToolsets on the Agent offer and persists only logical ids', async () => {
    const started = await start();
    const daemon = await connect(started, {
      capabilities: ['agent-home-contract', 'toolset-selection'],
      configuredToolsets: ['crm.readonly', 'acme'],
      runtimes: [
        {
          id: 'claude',
          capabilities: { mcpToolsets: true, selectionModes: ['device-default'], effort: false },
        },
      ],
    });

    await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId,
      instruction: 'find qualified leads',
      target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
      requiredToolsets: ['acme'],
    });
    const offer = await nextEnvelope(daemon);

    expect(offer.type).toBe('task.offer');
    if (offer.type !== 'task.offer') throw new Error('unreachable');
    expect(offer.payload.requiredToolsets).toEqual(['acme']);
    expect(JSON.stringify(offer)).not.toMatch(/command|args|secret/i);
  });

  it('queues declared toolsets without using an advertised inventory as admission authority', async () => {
    const started = await start();
    const daemon = await connect(started, { capabilities: ['agent-home-contract', 'toolset-selection'] });
    const handle = await started.byok.dispatch({
      ...TEST_AGENT_DISPATCH,
      deviceId: daemon.deviceId,
      instruction: 'validate local tools when claimed',
      requiredToolsets: ['acme'],
    });
    expect(await nextEnvelope(daemon)).toMatchObject({
      type: 'task.offer', payload: { requiredToolsets: ['acme'] },
    });
    expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('Offered');
  });

  it('rejects before task creation when the device did not advertise toolset-selection', async () => {
    const started = await start();
    const daemon = await connect(started, { capabilities: ['agent-home-contract'] });

    await expect(
      started.byok.dispatch({
        ...TEST_AGENT_DISPATCH,
        deviceId: daemon.deviceId,
        instruction: 'must use Acme',
        requiredToolsets: ['acme'],
      }),
    ).rejects.toMatchObject({ name: 'ByokCloudError', code: 'agent_capability_missing' });
    expect((await started.byok.tasks.list()).tasks).toHaveLength(0);
  });

  it('runtime-validates malformed and duplicate ids before task creation', async () => {
    const started = await start();
    const daemon = await connect(started, { capabilities: ['agent-home-contract', 'toolset-selection'] });

    await expect(
      started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'x', requiredToolsets: ['Acme'] as never }),
    ).rejects.toThrow();
    await expect(
      started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'x', requiredToolsets: ['acme', 'acme'] }),
    ).rejects.toThrow();
    expect((await started.byok.tasks.list()).tasks).toHaveLength(0);
  });
});
