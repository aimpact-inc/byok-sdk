import { type TenantId, installationId } from '@byok-sdk/kernel';
import { type AgentMessageConsumers, App, type AppOptions, Runs, createHmacTokenSigner, createWebCrypto } from '@byok-sdk/host';
import type { Clock } from '@byok-sdk/store';
import { BYOK_PAIR_PATH } from '@byok-sdk/wire';
import { PairResponseSchema } from '@byok-sdk/wire/internal';
import { generateEd25519KeyPair } from '@byok-sdk/wire/crypto';
import { type AppProcess, Device, type Host, PRODUCT } from '../rules/app-device';

/** A Host over the stores of one process, for the cases that a device's own requests drive. */
export function openHost(
  process: AppProcess,
  clock: Clock,
  { agentMessage, ...options }: Partial<AppOptions> & { readonly agentMessage?: AgentMessageConsumers } = {},
): Host {
  const runs = new Runs(process.store, {
    devices: process.cloud.devices,
    drafts: process.cloud.agentMessageDraft,
    board: process.core.board,
    ...(agentMessage === undefined ? {} : { agentMessage }),
  });
  const app = new App({
    runs,
    core: process.core,
    stores: process.cloud,
    proofReceiptRetention: { authority: process.proofReceiptAuthority },
    crypto: createWebCrypto(),
    clock,
    tokenSigner: createHmacTokenSigner(new Uint8Array(32).fill(7), clock),
    longPollHoldMs: 0,
    ...options,
  });
  return { ...process, app, runs };
}

/** Pairs a device over the route. The caller says hello for it. */
export async function pairDevice(host: Pick<Host, 'app'>, tenant: TenantId, deviceName = 'Device'): Promise<Device> {
  const { code } = await host.app.createPairingCode(tenant, { productId: PRODUCT });
  const { publicKeyBase64Url } = await generateEd25519KeyPair();
  const response = await host.app.fetch(new Request(`http://host.test${BYOK_PAIR_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode: code, deviceName, devicePublicKey: publicKeyBase64Url, expectedDeviceDigest: null }),
  }));
  if (response.status !== 200) throw new Error(`the pairing answered HTTP ${response.status}: ${await response.text()}`);
  const { deviceId, accessToken } = PairResponseSchema.parse(await response.json());
  return new Device(tenant, installationId(deviceId), accessToken);
}
