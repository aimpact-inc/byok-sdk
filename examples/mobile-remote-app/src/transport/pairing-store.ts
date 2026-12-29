import {
  PairedHost,
  type PhoneKeyRecord,
  PhoneKeys,
} from "@byok-sdk/wire/direct-channel";
import { TransportError } from "./origin-gate.ts";

export const PAIRED_HOST_STORAGE_KEY = "paired-host-v1";
export const PHONE_IDENTITY_STORAGE_KEY = "phone-identity-v1";

/** Device-owned storage of opaque blobs, such as the Keychain. */
export interface PairingStore {
  /** Resolves to null when the key is absent. */
  get(key: string): Promise<Uint8Array | null>;
  /** Replaces any previous blob at this key. */
  set(key: string, value: Uint8Array): Promise<void>;
  /** Resolves to true when an entry was removed, or false when it was absent. */
  delete(key: string): Promise<boolean>;
}

export interface StoredPairing {
  readonly pairedHost: PairedHost;
  readonly phoneKeys: PhoneKeys;
}

/**
 * Loads the persisted pairing + phone static identity from M7 Keychain/Keystore.
 * Returns `null` when unpaired. Throws `TransportError("pairing_corrupted")` if the stored
 * records are damaged or mismatched.
 */
export async function loadStoredPairing(store: PairingStore): Promise<StoredPairing | null> {
  const [hostBytes, identityBytes] = await Promise.all([
    store.get(PAIRED_HOST_STORAGE_KEY),
    store.get(PHONE_IDENTITY_STORAGE_KEY),
  ]);
  if (hostBytes === null && identityBytes === null) return null;
  if (hostBytes === null || identityBytes === null) {
    throw new TransportError("pairing_corrupted", "Stored pairing is incomplete");
  }
  const pairedHost = await PairedHost.decode(hostBytes);
  const phoneKeys = await PhoneKeys.open(parseIdentity(identityBytes));
  if (pairedHost.phoneId !== phoneKeys.id) {
    throw new TransportError("pairing_corrupted", "Stored pairing phoneId mismatch");
  }
  return { pairedHost, phoneKeys };
}

/** The error of `JSON.parse` can quote its input, which is a private key here, so it goes no further. */
function parseIdentity(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new TransportError("pairing_corrupted", "Stored phone key is not valid JSON");
  }
}

/**
 * Persists a newly paired Host and fresh phone identity AFTER `PendingPairing.finish`
 * succeeds (ADR-0079 D3 post-commit persistence invariant). Rolls back the identity entry if
 * writing the paired Host record fails.
 */
export async function saveVerifiedPairing(
  store: PairingStore,
  phoneKeyRecord: PhoneKeyRecord,
  pairedHost: PairedHost,
): Promise<StoredPairing> {
  const phoneKeys = await PhoneKeys.open(phoneKeyRecord);
  await store.set(PHONE_IDENTITY_STORAGE_KEY, new TextEncoder().encode(JSON.stringify(phoneKeyRecord)));
  try {
    await store.set(PAIRED_HOST_STORAGE_KEY, pairedHost.encode());
  } catch (error) {
    await store.delete(PHONE_IDENTITY_STORAGE_KEY).catch(() => {});
    throw error;
  }
  return { pairedHost, phoneKeys };
}

/**
 * Deletes the stored pairing and retires the phone's identity keypair from M7 Keychain/Keystore.
 * MUST be called ONLY on a Host-authenticated `revocation_notice` or explicit user Unpair
 * (ADR-0079 D3 forget rule).
 */
export async function forgetStoredPairing(store: PairingStore): Promise<void> {
  await Promise.all([
    store.delete(PAIRED_HOST_STORAGE_KEY),
    store.delete(PHONE_IDENTITY_STORAGE_KEY),
  ]);
}
