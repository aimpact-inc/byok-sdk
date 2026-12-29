import type { Server as HttpServer } from 'node:http';
import { serve } from '@hono/node-server';
import { fullCapabilityDeclaration } from '@byok-sdk/host';
import { type TenantId, tenantId } from '@byok-sdk/kernel';
import type { PairingCodeInfo, PresenceHint } from '@byok-sdk/store';
// A relative import on purpose: this composition of a Host for many tenants is support for tests, and no package ships it.
import { type SqliteApp, createSqliteApp } from '../../../../host/src/__tests__/cloud/support/sqlite-cloud';
import type { TenantRuns } from './agent-run';

/** The address to bind and to dial, for the reason in `real-server.ts`. */
const LOOPBACK = '127.0.0.1';

/** The tenant every device paired through this fixture lands in. */
export const CLOUD_TEST_TENANT = 'tenant-cloud-test';

/**
 * A real Host of many tenants on a loopback port. Unlike `real-server.ts` it has no timer, and a poll
 * says nothing about presence, as on a hosted deployment: only what the device publishes counts there.
 */
export interface RealCloudHandle extends TenantRuns {
  readonly app: SqliteApp['app'];
  readonly httpServer: HttpServer;
  readonly url: string;
  readonly tenant: TenantId;
  /** Mint a pairing code carrying this fixture's tenant and the product the handle was started with. */
  createPairingCode(): Promise<PairingCodeInfo>;
  /** Unexpired presence hints only — an expired hint is indistinguishable from one never written (§12.3). */
  listPresence(): Promise<readonly PresenceHint[]>;
  close(): Promise<void>;
}

export interface StartRealCloudOptions {
  readonly eventsPageLimit?: number;
  readonly productId: string;
  /** Keep this short in tests: the production default holds each empty poll ~50s. */
  readonly longPollHoldMs?: number;
  readonly rereadMs?: number;
  /**
   * Capability names to strip from this deployment's declaration (ADR-010).
   * A cloud that does not declare a capability does not mount its routes at
   * all, which is exactly the deployment a capability-gated client must be
   * proven against.
   */
  readonly omitCapabilities?: readonly string[];
  /** Hosted presence hint lifetime. Keep this short in tests that watch a hint expire. */
  readonly presenceTtlMs?: number;
  /** Hosted throttle between accepted publications. `0` disables it, for tests that beat faster than a deployment would. */
  readonly presenceMinimumIntervalMs?: number;
}

/** `Server.close()` alone waits for every open connection to end, so the connections are closed. */
function closeServer(httpServer: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    httpServer.close(() => resolve());
    httpServer.closeAllConnections?.();
  });
}

export async function startRealCloud({ productId, omitCapabilities, ...options }: StartRealCloudOptions): Promise<RealCloudHandle> {
  const tenant = tenantId(CLOUD_TEST_TENANT);
  const declaration = fullCapabilityDeclaration();
  const { app, runs, core } = createSqliteApp({
    longPollHoldMs: 200,
    rereadMs: 20,
    ...options,
    ...(omitCapabilities === undefined
      ? {}
      : { capabilities: { ...declaration, capabilities: declaration.capabilities.filter((name) => !omitCapabilities.includes(name)) } }),
  });
  await core.quota.writeEntitlement(tenant, {
    version: 1n,
    hardLimitBytes: 1_000_000_000n,
    maxObjectBytes: 100_000_000n,
    maxInlineBytes: 1_000_000n,
    mailboxLimitBytes: 100_000_000n,
    retentionPolicyId: 'test',
  });

  return new Promise((resolve) => {
    const httpServer = serve({ fetch: (request: Request) => app.fetch(request), port: 0, hostname: LOOPBACK }, (info) => {
      resolve({
        app,
        runs,
        tenant,
        httpServer: httpServer as unknown as HttpServer,
        url: `http://${LOOPBACK}:${info.port}`,
        createPairingCode: () => app.createPairingCode(tenant, { productId }),
        listPresence: () => app.listPresence(tenant),
        close: () => closeServer(httpServer as unknown as HttpServer),
      });
    });
  });
}
