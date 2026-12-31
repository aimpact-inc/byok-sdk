import { testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PiAdapterOptions } from '@byok-sdk/worker/pi';

const seen = vi.hoisted(() => [] as PiAdapterOptions[]);
vi.mock('../../../worker/src/adapters/pi/pi-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/worker/pi')>();
  class RecordingPiAdapter extends actual.PiAdapter {
    constructor(options: PiAdapterOptions = {}) { seen.push(options); super(options); }
  }
  return { ...actual, PiAdapter: RecordingPiAdapter };
});

const { openCliDevice } = await import('../lifecycle/create-daemon');

/** A single-file product configures one helper host; the Pi adapter re-enters it too. */
describe('openCliDevice: DeviceEngineOptions.sdkHelperHost reaches the Pi adapter', () => {
  it.each([undefined, { mode: 'self-executable' as const }])('passes %j to PiAdapter', async (sdkHelperHost) => {
    seen.length = 0;
    const device = await openCliDevice({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'pi-sdk-helper-host-test',
      serverUrl: 'http://127.0.0.1:1',
      agentHome: testAgentHomeConfig(),
      storeDir: path.join(os.tmpdir(), 'byok-pi-helper-host-store'),
      ...(sdkHelperHost === undefined ? {} : { sdkHelperHost }),
    });
    await device.close();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sdkHelperHost).toEqual(sdkHelperHost);
  });
});
