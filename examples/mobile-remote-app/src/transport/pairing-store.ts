import {
  loadPairedHostFromStore,
  loadPhoneIdentityFromStore,
  savePairedHostToStore,
  savePhoneIdentityToStore,
  type ClientKeyStore,
  type PairedHostRecord,
  type PhoneIdentityKeyRecord,
  type PhoneIdentityKeys,
} from "@byok-sdk/core/direct-channel";
import { TransportError } from "./origin-gate.ts";

export const PAIRED_HOST_STORAGE_KEY = "paired-host-v1";
export const PHONE_IDENTITY_STORAGE_KEY = "phone-identity-v1";

export interface StoredPairing {
  readonly pairedHost: PairedHostRecord;
  readonly phoneKeys: PhoneIdentityKeys;
}

/**
 * Loads the persisted pairing + phone static identity from M7 Keychain/Keystore.
 * Returns `null` when unpaired. Throws `TransportError("pairing_corrupted")` if the stored
 * records are damaged or mismatched.
 */
export async function loadStoredPairing(store: ClientKeyStore): Promise<StoredPairing | null> {
  const [pairedHost, phoneKeys] = await Promise.all([
    loadPairedHostFromStore(store, PAIRED_HOST_STORAGE_KEY),
    loadPhoneIdentityFromStore(store, PHONE_IDENTITY_STORAGE_KEY),
  ]);
  if (pairedHost === null && phoneKeys === null) return null;
  if (pairedHost === null || phoneKeys === null) {
    throw new TransportError("pairing_corrupted", "Stored pairing is incomplete");
  }
  if (pairedHost.phoneId !== phoneKeys.phoneId) {
    throw new TransportError("pairing_corrupted", "Stored pairing phoneId mismatch");
  }
  return { pairedHost, phoneKeys };
}

/**
 * Persists a newly paired Host and fresh phone identity AFTER `verifyPairingConfirmation`
 * succeeds (ADR-0079 D3 post-commit persistence invariant). Rolls back the identity entry if
 * writing the paired Host record fails.
 */
export async function saveVerifiedPairing(
  store: ClientKeyStore,
  phoneKeyRecord: PhoneIdentityKeyRecord,
  pairedHost: PairedHostRecord,
): Promise<StoredPairing> {
  const phoneKeys = await savePhoneIdentityToStore(store, PHONE_IDENTITY_STORAGE_KEY, phoneKeyRecord);
  try {
    await savePairedHostToStore(store, PAIRED_HOST_STORAGE_KEY, pairedHost);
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
export async function forgetStoredPairing(store: ClientKeyStore): Promise<void> {
  await Promise.all([
    store.delete(PAIRED_HOST_STORAGE_KEY),
    store.delete(PHONE_IDENTITY_STORAGE_KEY),
  ]);
}
