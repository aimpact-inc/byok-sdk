import { PairingVerification } from '@byok-sdk/wire/sealed-payload';
import type { DeviceEngineOptions, OpenedDevice } from '@byok-sdk/device';
import { openCliDevice } from '../../lifecycle/create-daemon.js';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import { resolveStoreDir } from '../config.js';

/**
 * The control request timeout for `enrollment.pair`. The handler runs many
 * serial OS credential operations, each under its own 15 s deadline, so the
 * generic 10 s cannot cover it.
 */
export const ENROLLMENT_PAIR_REQUEST_TIMEOUT_MS = 600_000;

export interface PairDeps {
  log?: (line: string) => void;
  /** DI for tests: skip `openCliDevice(config)` and drive a stub/pre-built device instead. */
  device?: Pick<OpenedDevice, 'pair'>;
  /** DI for tests: substitute the authenticated local control connection. */
  connectControl?: typeof connectControlClient;
}

/**
 * The CLI pair input. With `e2ee`, it is `<pairing code>.<verification
 * secret>` and splits on the last `.`; without it, the whole input is the
 * code. The flag, never the text, decides: a Host's own code may hold a `.`.
 */
export function readPairInput(input: string, e2ee: boolean): { readonly code: string; readonly verificationSecret?: string } {
  if (!e2ee) return { code: input };
  const { pairingCode, verification } = PairingVerification.fromInput(input);
  const verificationSecret = verification.secretText();
  verification.wipe();
  return { code: pairingCode, verificationSecret };
}

/**
 * `verificationSecret` is the base32 `pv` of an E2EE pairing (#654 §7.2): the
 * device keeps it and sends only the code to the Host.
 */
/**
 * `replaceOtherStore` is `--replace-other-store`: replace an enrollment that
 * another storeDir of this productId paired. A daemon reachable over control
 * is waiting for its first enrollment, so it holds none to replace.
 */
export async function runPairCommand(
  config: DeviceEngineOptions,
  code: string,
  deps: PairDeps = {},
  verificationSecret?: string,
  replaceOtherStore = false,
): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = verificationSecret === undefined ? undefined : { verificationSecret };
  const pairOptions = { ...options, ...(replaceOtherStore ? { replaceOtherStore } : {}) };
  const pair = (device: Pick<OpenedDevice, 'pair'>) => (Object.keys(pairOptions).length === 0 ? device.pair(code) : device.pair(code, pairOptions));
  if (deps.device) {
    const result = await pair(deps.device);
    log(`paired: deviceId=${result.installation}`);
    return;
  }

  const connectControl = deps.connectControl ?? connectControlClient;
  const conn = await connectControl({
    storeDir: resolveStoreDir(config),
    productId: config.productId,
    requestTimeoutMs: ENROLLMENT_PAIR_REQUEST_TIMEOUT_MS,
  });
  if (conn.ok) {
    try {
      const result = await conn.client.request<{ deviceId: string }>('enrollment.pair', { pairingCode: code, ...options });
      log(`paired: deviceId=${result.deviceId}`);
      return;
    } finally {
      conn.client.close();
    }
  }

  const device = await openCliDevice(config);
  try {
    const result = await pair(device);
    log(`paired: deviceId=${result.installation}`);
  } finally {
    await device.close();
  }
}
