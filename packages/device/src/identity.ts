import { randomBytes } from 'node:crypto';
import type { DeviceAssertionClaims, ProofEnvelope, TaskAssertionClaims } from '@byok-sdk/wire';
import {
  AuthManager,
  AuthRequestAbortedError,
  AuthResponseInvalidError,
  DeviceRevokedError,
  TokenRenewalRefusedError,
} from './daemon/auth-manager.js';
import type { EmbeddedPairingServer } from './daemon/create-daemon.js';
import {
  DeviceStoreBindingMismatchError,
  EmbeddedPairingError,
  PairingAttemptRefusedError,
  PairingBusyError,
  PairingCodeRejectedError,
  PairingInputInvalidError,
  PairingSupersededError,
} from './daemon/daemon-errors.js';
import {
  DeviceCredentialUnknownEntryError,
  type DeviceCredentialBackend,
  type DeviceRecord,
} from './daemon/device-credential-store.js';
import {
  DeviceEnrollmentClearError,
  clearEnrollmentUnderLease,
} from './daemon/enrollment-clear.js';
import {
  DeviceRecordRePairRequiredError,
  DeviceStore,
  readStoreEnrollment,
  type DeviceEnrollment,
} from './daemon/store.js';
import { assertServerUrlAllowed, toHttpBase } from './daemon/url.js';
import { tenantKeyFor, type DeviceRoot } from './homes.js';

export { EmbeddedPairingError };
export type { DeviceEnrollment, EmbeddedPairingServer };

/**
 * Byte-oriented secret store contract matching Rust `byok_device::identity::Secrets`.
 */
export interface Secrets {
  read(name: string): Promise<Uint8Array | undefined>;
  write(name: string, secret: Uint8Array): Promise<void>;
  delete(name: string): Promise<void>;
  /** `undefined` for the OS credential store; otherwise the backing file path. */
  readonly file?: string;
}

export interface Settings {
  readonly serverUrl: string;
  readonly productId: string;
  readonly deviceName: string;
}

export interface Installation {
  readonly tenantId: string;
  readonly deviceId: string;
}

export interface StoredPairing {
  readonly origin: string;
  readonly productId: string;
  readonly installation: Installation;
}

export interface Stored {
  readonly paired: StoredPairing | undefined;
  readonly unfinished: string | undefined;
}

export type IdentityErrorCode =
  | 'http'
  | 'slot'
  | 'homes'
  | 'key_store'
  | 'entry'
  | 'random'
  | 'unpaired'
  | 'pairing_unfinished'
  | 'pairing_elsewhere'
  | 'code_rejected'
  | 'pairing_busy'
  | 'revoked'
  | 'installed_elsewhere'
  | 'refused'
  | 'status'
  | 'answer'
  | 'shut_down'
  | 'claim'
  | 'canonical';

export class IdentityError extends Error {
  readonly code: IdentityErrorCode;
  readonly retryAfterMs?: number;
  readonly status?: number;
  readonly path?: string;
  readonly origin?: string;

  constructor(
    code: IdentityErrorCode,
    message: string,
    options?: ErrorOptions & {
      readonly retryAfterMs?: number;
      readonly status?: number;
      readonly path?: string;
      readonly origin?: string;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'IdentityError';
    this.code = code;
    if (options?.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.path !== undefined) this.path = options.path;
    if (options?.origin !== undefined) this.origin = options.origin;
  }
}

export interface IdentityOpenOptions {
  readonly dangerouslyAllowInsecureRemote?: boolean;
  readonly machineId?: () => Promise<string | undefined>;
  readonly authRequestDeadlineMs?: number;
  readonly memberRecords?: { clear(): Promise<void> };
  readonly onRevoked?: () => void;
  readonly onBindingLost?: (reason: 'store_not_bound' | 're_pair_required') => void;
}

export interface StoredReadOptions {
  readonly rootPath: string;
  readonly productId: string;
  readonly origin: string;
  readonly credentials: DeviceCredentialBackend;
}

function mapIdentityError(error: unknown, fallbackCode: IdentityErrorCode = 'http'): IdentityError {
  if (error instanceof IdentityError) return error;
  if (error instanceof DeviceRevokedError) {
    return new IdentityError('revoked', 'the Host revoked this installation', { cause: error });
  }
  if (error instanceof PairingCodeRejectedError) {
    return new IdentityError('code_rejected', 'the pairing code is unknown, expired or used', { cause: error });
  }
  if (error instanceof PairingBusyError || error instanceof PairingSupersededError) {
    return new IdentityError('pairing_busy', 'another pairing of this machine finished at the same time', { cause: error });
  }
  if (error instanceof PairingAttemptRefusedError) {
    return new IdentityError('pairing_elsewhere', error.message, { cause: error });
  }
  if (error instanceof DeviceStoreBindingMismatchError) {
    return new IdentityError('installed_elsewhere', error.message, { cause: error });
  }
  if (error instanceof DeviceRecordRePairRequiredError || error instanceof DeviceCredentialUnknownEntryError) {
    return new IdentityError('entry', 'the entry of the key store is not one that this version wrote', { cause: error });
  }
  if (error instanceof TokenRenewalRefusedError) {
    return new IdentityError('refused', 'the server answered 401 and gave no reason', { cause: error });
  }
  if (error instanceof AuthResponseInvalidError) {
    return new IdentityError('answer', `the answer of the server to ${error.route} breaks the protocol`, {
      cause: error,
      path: error.route,
    });
  }
  if (error instanceof AuthRequestAbortedError) {
    return new IdentityError('shut_down', error.message, { cause: error });
  }
  if (error instanceof PairingInputInvalidError) {
    return new IdentityError('claim', error.message, { cause: error });
  }
  if (error instanceof DeviceEnrollmentClearError) {
    return new IdentityError(
      error.code === 'store_not_bound' ? 'installed_elsewhere' : 'key_store',
      error.message,
      { cause: error },
    );
  }
  return new IdentityError(
    fallbackCode,
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

/**
 * Cold read of the 0.57.1 device enrollment (`device.json` + credential backend)
 * without taking the root owner lock.
 */
export async function stored(options: StoredReadOptions): Promise<Stored> {
  const store = new DeviceStore(options.productId, options.rootPath, options.credentials);
  let read;
  try {
    read = await readStoreEnrollment(store);
  } catch (error) {
    throw mapIdentityError(error, 'key_store');
  }
  if (read.state === 're_pair_required') {
    throw new IdentityError('entry', 'the entry of the key store is not one that this version wrote');
  }
  let unfinished: string | undefined;
  try {
    const attempt = await options.credentials.readPairingAttempt();
    if (attempt !== undefined) unfinished = options.origin;
  } catch (error) {
    if (!(error instanceof DeviceCredentialUnknownEntryError)) {
      throw mapIdentityError(error, 'key_store');
    }
  }
  const paired: StoredPairing | undefined = read.state === 'paired'
    ? {
      origin: options.origin,
      productId: options.productId,
      installation: {
        tenantId: read.record.tenantId,
        deviceId: read.record.deviceId,
      },
    }
    : undefined;
  return { paired, unfinished };
}

/**
 * Unpairs a locked root when the caller does not know the Host, keeping any
 * existing Agent homes separated for their tenant.
 */
export async function forget(
  root: DeviceRoot,
  productId: string,
  credentials: DeviceCredentialBackend,
  options?: {
    readonly origin?: string;
    readonly memberRecords?: { clear(): Promise<void> };
    readonly replaceOtherStore?: boolean;
  },
): Promise<Stored | undefined> {
  const store = new DeviceStore(productId, root.path, credentials);
  let bindingMismatch = false;
  let record: DeviceRecord | undefined;
  try {
    const current = await readStoreEnrollment(store);
    record = current.state === 'paired' ? current.record : undefined;
  } catch (error) {
    if (options?.replaceOtherStore === true && error instanceof DeviceStoreBindingMismatchError) {
      bindingMismatch = true;
    } else {
      throw mapIdentityError(error, 'key_store');
    }
  }
  const origin = options?.origin ?? '';
  if (record !== undefined) {
    // Without the Host origin we cannot derive a tenant key, so mark unmarked
    // homes as 'unknown' rather than writing a raw tenantId that readTenantMark rejects.
    const tenant = origin.length > 0 ? tenantKeyFor(origin, record.tenantId) : undefined;
    try {
      await root.keepHomes(tenant);
    } catch (error) {
      throw new IdentityError('homes', 'the homes in the device root could not be kept for their tenant', {
        cause: error,
      });
    }
  }
  const cleared = await clearEnrollmentUnderLease(
    { store, memberRecords: options?.memberRecords },
    async () => record,
    { replaceOtherStore: options?.replaceOtherStore },
  ).catch((error) => {
    throw mapIdentityError(error, 'key_store');
  });
  root.setTenant(undefined);
  if (cleared === undefined && record === undefined && !bindingMismatch) return undefined;
  return {
    paired: cleared === undefined
      ? undefined
      : {
        origin,
        productId,
        installation: { tenantId: cleared.tenantId, deviceId: cleared.deviceId },
      },
    unfinished: undefined,
  };
}

/**
 * Device identity over the 0.57.1 `device.json` projection, `DeviceCredentialBackend`,
 * and `AuthManager`. Keeps on-disk formats intact for 0.57.1 downgrade safety.
 */
const identitySyncers = new WeakMap<Identity, () => Promise<void>>();

/**
 * Re-reads enrollment state from custody after the embedded engine executes
 * `pair`, `pairEmbedded`, or `unpair` so `Identity` and `DeviceRoot` stay in sync.
 */
export async function syncIdentityFromStore(identity: Identity): Promise<void> {
  const sync = identitySyncers.get(identity);
  if (sync !== undefined) await sync();
}

export class Identity {
  readonly #root: DeviceRoot;
  readonly #settings: Settings;
  readonly #origin: string;
  readonly #store: DeviceStore;
  readonly #auth: AuthManager;
  readonly #memberRecords: { clear(): Promise<void> } | undefined;
  #current: DeviceRecord | undefined;
  #queue: Promise<void> = Promise.resolve();

  private constructor(
    root: DeviceRoot,
    settings: Settings,
    origin: string,
    store: DeviceStore,
    auth: AuthManager,
    memberRecords: { clear(): Promise<void> } | undefined,
    initial: DeviceRecord | undefined,
  ) {
    this.#root = root;
    this.#settings = settings;
    this.#origin = origin;
    this.#store = store;
    this.#auth = auth;
    this.#memberRecords = memberRecords;
    this.#current = initial;
    identitySyncers.set(this, () => this.#serialize(async () => {
      const read = await readStoreEnrollment(this.#store);
      this.#current = read.state === 'paired' ? read.record : undefined;
      this.#root.setTenant(
        this.#current === undefined ? undefined : tenantKeyFor(this.#origin, this.#current.tenantId),
      );
    }));
  }

  static async open(
    root: DeviceRoot,
    settings: Settings,
    credentials: DeviceCredentialBackend,
    options: IdentityOpenOptions = {},
  ): Promise<Identity> {
    try {
      assertServerUrlAllowed(settings.serverUrl, {
        dangerouslyAllowInsecureRemote: options.dangerouslyAllowInsecureRemote,
      });
    } catch (error) {
      throw new IdentityError('http', error instanceof Error ? error.message : String(error), { cause: error });
    }
    const origin = new URL(toHttpBase(settings.serverUrl)).origin;
    const store = new DeviceStore(settings.productId, root.path, credentials);
    let initial: DeviceRecord | undefined;
    try {
      const read = await readStoreEnrollment(store);
      if (read.state === 'paired') initial = read.record;
      else if (read.state === 're_pair_required') {
        throw new IdentityError('entry', 'the entry of the key store is not one that this version wrote');
      }
    } catch (error) {
      throw mapIdentityError(error, 'key_store');
    }
    root.setTenant(initial === undefined ? undefined : tenantKeyFor(origin, initial.tenantId));
    const auth = new AuthManager({
      serverUrl: settings.serverUrl,
      store,
      deviceName: settings.deviceName,
      machineId: options.machineId,
      authRequestDeadlineMs: options.authRequestDeadlineMs,
      onRevoked: options.onRevoked,
      onBindingLost: options.onBindingLost,
    });
    return new Identity(root, settings, origin, store, auth, options.memberRecords, initial);
  }

  origin(): string {
    return this.#origin;
  }

  get settings(): Settings {
    return this.#settings;
  }

  tenant(): string | undefined {
    return this.#current?.tenantId;
  }

  installation(): Installation | undefined {
    if (this.#current === undefined) return undefined;
    return {
      tenantId: this.#current.tenantId,
      deviceId: this.#current.deviceId,
    };
  }

  pairing(): StoredPairing | undefined {
    const installation = this.installation();
    if (installation === undefined) return undefined;
    return {
      origin: this.#origin,
      productId: this.#settings.productId,
      installation,
    };
  }

  async stored(): Promise<Stored> {
    return stored({
      rootPath: this.#root.path,
      productId: this.#settings.productId,
      origin: this.#origin,
      credentials: this.#store.credentials,
    });
  }

  async hasUnfinishedPairing(): Promise<boolean> {
    try {
      return (await this.#store.credentials.readPairingAttempt()) !== undefined;
    } catch (error) {
      if (error instanceof DeviceCredentialUnknownEntryError) return false;
      throw mapIdentityError(error, 'key_store');
    }
  }

  isRevoked(): boolean {
    return this.#auth.isRevoked();
  }

  async pair(code: string, options?: { readonly replaceOtherStore?: boolean }): Promise<Installation> {
    return this.#serialize(async () => {
      await this.#keepHomesForCurrent();
      let record: DeviceRecord;
      try {
        record = await this.#auth.pair(code, options);
      } catch (error) {
        throw mapIdentityError(error, 'http');
      }
      this.#current = record;
      this.#root.setTenant(tenantKeyFor(this.#origin, record.tenantId));
      return { tenantId: record.tenantId, deviceId: record.deviceId };
    });
  }

  /**
   * Preserved for embedded products per #3610: reconciles this store with an
   * in-process server, pairing only a fresh store against an empty server.
   */
  async pairEmbedded(server: EmbeddedPairingServer): Promise<DeviceEnrollment> {
    return this.#serialize(async () => {
      let current: DeviceRecord | undefined;
      try {
        current = await this.#auth.readCurrent();
      } catch (error) {
        if (error instanceof DeviceRecordRePairRequiredError) {
          throw new EmbeddedPairingError('re_pair_required', { cause: error });
        }
        if (error instanceof DeviceStoreBindingMismatchError) {
          throw new EmbeddedPairingError('store_not_bound', { cause: error });
        }
        throw error;
      }
      const machines = await server.machines.list();
      if (current !== undefined) {
        if (!machines.some((machine) => machine.deviceId === current.deviceId)) {
          throw new EmbeddedPairingError('device_unknown');
        }
        this.#current = current;
        this.#root.setTenant(tenantKeyFor(this.#origin, current.tenantId));
        return Object.freeze({ deviceId: current.deviceId });
      }
      if (machines.length > 0) throw new EmbeddedPairingError('enrollment_missing');
      const { code } = await server.pairing.createPairingCode({ productId: this.#settings.productId });
      await this.#keepHomesForCurrent();
      const record = await this.#auth.pair(code).catch((error) => {
        throw mapIdentityError(error, 'http');
      });
      this.#current = record;
      this.#root.setTenant(tenantKeyFor(this.#origin, record.tenantId));
      return Object.freeze({ deviceId: record.deviceId });
    });
  }

  async accessToken(): Promise<string> {
    if (this.#current === undefined) {
      throw new IdentityError('unpaired', 'the installation is not paired');
    }
    try {
      return await this.#auth.getValidAccessToken();
    } catch (error) {
      throw mapIdentityError(error, 'http');
    }
  }

  /** Drops the held access token only if it matches `token`, matching Rust `Identity::reject_token`. */
  rejectToken(token: string): void {
    this.#auth.rejectToken(token);
  }

  async unpair(options?: { readonly replaceOtherStore?: boolean }): Promise<void> {
    return this.#serialize(async () => {
      await this.#keepHomesForCurrent();
      try {
        await clearEnrollmentUnderLease(
          { store: this.#store, memberRecords: this.#memberRecords },
          async () => {
            const read = await readStoreEnrollment(this.#store);
            if (read.state === 're_pair_required') throw new DeviceRecordRePairRequiredError();
            return read.state === 'paired' ? read.record : undefined;
          },
          { replaceOtherStore: options?.replaceOtherStore },
        );
      } catch (error) {
        throw mapIdentityError(error, 'key_store');
      }
      this.#current = undefined;
      this.#root.setTenant(undefined);
    });
  }

  /**
   * Signs an envelope using the current Ed25519 identity key read freshly from
   * credential custody (never cached). Serialized with `pair`/`unpair` so no
   * re-pair slips between the `StoredPairing` passed to `signer` and signing.
   */
  async sign<C>(
    signer: (
      pairing: StoredPairing,
      record: DeviceRecord,
      origin: string,
      productId: string,
    ) => Promise<ProofEnvelope<C>>,
  ): Promise<ProofEnvelope<C>> {
    return this.#serialize(async () => {
      if (this.#auth.isRevoked()) {
        throw new IdentityError('revoked', 'the Host revoked this installation');
      }
      let record: DeviceRecord | undefined;
      try {
        record = await this.#auth.readCurrent();
      } catch (error) {
        throw mapIdentityError(error, 'key_store');
      }
      if (record === undefined) {
        throw new IdentityError('unpaired', 'the installation is not paired');
      }
      const pairing: StoredPairing = {
        origin: this.#origin,
        productId: this.#settings.productId,
        installation: { tenantId: record.tenantId, deviceId: record.deviceId },
      };
      return signer(pairing, record, this.#origin, this.#settings.productId);
    });
  }

  /** Stops background renewal timers and drains pending mutations. */
  async stop(): Promise<void> {
    await this.#auth.stop();
  }

  async #keepHomesForCurrent(): Promise<void> {
    const last = this.#current === undefined
      ? undefined
      : tenantKeyFor(this.#origin, this.#current.tenantId);
    try {
      await this.#root.keepHomes(last);
    } catch (error) {
      throw new IdentityError('homes', 'the homes in the device root could not be kept for their tenant', {
        cause: error,
      });
    }
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/** Generates a 16-byte random hex id (used when constructing slots). */
export function randomHexId(bytes = 16): string {
  try {
    return randomBytes(bytes).toString('hex');
  } catch (error) {
    throw new IdentityError('random', 'the system gives no random numbers', { cause: error });
  }
}

export type { DeviceAssertionClaims, TaskAssertionClaims };
