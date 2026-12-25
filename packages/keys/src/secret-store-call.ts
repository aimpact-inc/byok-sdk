import { ByokKeysError, type ByokKeysErrorCode } from './errors.js';

/** Fixed, credential-free guidance for the store codes an operator can act on. */
const SECRET_STORE_GUIDANCE: Partial<Record<ByokKeysErrorCode, string>> = {
  KEYCHAIN_SECRET_CORRUPTED: 'The OS keychain entry for this provider cannot be decoded; supply a new key to replace it',
  KEYCHAIN_SECRET_DECODE_FAILED: "The OS keychain holds an entry with this provider key's name that the SDK did not write; delete it in the OS keychain, then configure the provider again",
  CREDENTIAL_MANAGER_READ_FAILED: 'Windows Credential Manager could not read this secret; if the entry is damaged, delete it in Credential Manager and supply the key again',
};

const KEYCHAIN_UNAVAILABLE_GUIDANCE = 'The OS keychain is unavailable; on Linux, install secret-tool and unlock a keyring on the session D-Bus';

/**
 * The credential-free form of an injected secret store's error: a store may
 * echo a key in its message, its cause, or an error it builds itself. A known
 * keychain, Credential Manager or secret-shape code keeps its code with a fixed
 * message (guidance where an operator can act, such as installing secret-tool);
 * anything else becomes `PROVIDER_SECRET_STORE_FAILED`.
 */
export function sanitizeSecretStoreError(error: unknown): ByokKeysError {
  // Classifying reads the store's object, which may itself throw (a `code`
  // getter, for one); any such failure falls back to the fixed generic error.
  try {
    const code = error instanceof ByokKeysError ? error.code : '';
    if (isSecretStoreErrorCode(code) && code !== 'PROVIDER_SECRET_STORE_FAILED') {
      const guidance = code === 'KEYCHAIN_UNAVAILABLE' ? KEYCHAIN_UNAVAILABLE_GUIDANCE : SECRET_STORE_GUIDANCE[code as ByokKeysErrorCode];
      return new ByokKeysError(code, guidance ?? 'Credential store operation failed');
    }
  } catch {
    // Fall through to the generic error.
  }
  return new ByokKeysError('PROVIDER_SECRET_STORE_FAILED', 'Provider credential store operation failed');
}

/** The keychain, Credential Manager and secret-shape codes of the error-code table. */
type StoreFamilyCode = Extract<ByokKeysErrorCode, `${'KEYCHAIN' | 'CREDENTIAL_MANAGER' | 'SECRET'}_${string}`>;

/**
 * The store codes the boundary keeps. A store's `ByokKeysError.code` is an
 * unchecked string, so membership must be exact: a prefix test would let a
 * store pass any text out through the code. A literal set rather than the full
 * error-code table keeps that table out of the launcher; `satisfies` fails the
 * build when the table gains or loses a code in these families.
 */
const STORE_FAMILY_CODES = {
  CREDENTIAL_MANAGER_DELETE_FAILED: 1,
  CREDENTIAL_MANAGER_READ_FAILED: 1,
  CREDENTIAL_MANAGER_SECRET_INVALID: 1,
  CREDENTIAL_MANAGER_UNAVAILABLE: 1,
  CREDENTIAL_MANAGER_WRITE_FAILED: 1,
  KEYCHAIN_ARGUMENT_INVALID: 1,
  KEYCHAIN_DELETE_FAILED: 1,
  KEYCHAIN_READ_FAILED: 1,
  KEYCHAIN_SECRET_CORRUPTED: 1,
  KEYCHAIN_SECRET_DECODE_FAILED: 1,
  KEYCHAIN_SECRET_INVALID: 1,
  KEYCHAIN_UNAVAILABLE: 1,
  KEYCHAIN_WRITE_FAILED: 1,
  SECRET_ENVELOPE_INVALID: 1,
  SECRET_NAME_INVALID: 1,
  SECRET_NAMESPACE_INVALID: 1,
  SECRET_VALUE_INVALID: 1,
} as const satisfies Record<StoreFamilyCode, 1>;

/**
 * Whether `code` is one the boundary can produce. `code` comes from a store's
 * error and is not checked by `ByokKeysError`: an object whose primitive form
 * is a known code would pass `Object.hasOwn`, so only a string qualifies.
 */
function isSecretStoreErrorCode(code: unknown): code is string {
  return typeof code === 'string' && (code === 'PROVIDER_SECRET_STORE_FAILED' || Object.hasOwn(STORE_FAMILY_CODES, code));
}

/**
 * Call an injected secret store with {@link sanitizeSecretStoreError} as the
 * only way its error leaves. Every SDK call on an injected store goes through
 * here, so none can pass on a key the store put in its error.
 */
export async function secretStoreCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw sanitizeSecretStoreError(error);
  }
}
