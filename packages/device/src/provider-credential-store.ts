import { isCredentialNamespaceId } from './credential-namespace.js';
import { ByokKeysError } from '@byok-sdk/platform';
import { type ProviderProfileRef, ProviderProfileRefSchema } from '@byok-sdk/runtime';
import { assertSecretName } from '@byok-sdk/platform/internal';
import type { KeyStore } from '@byok-sdk/platform';
import { sanitizeSecretStoreError } from '@byok-sdk/platform/internal';

/** Credential-store entry name for one provider profile (`model-<ref>-api-key`). */
export type ModelProviderSecretName = `model-${string}-api-key`;

/**
 * Resolve a provider profile ref to the credential-store entry holding its API
 * key. Validates the ref at the storage-address boundary.
 */
export function modelProviderSecretName(
  profileRef: ProviderProfileRef,
): ModelProviderSecretName {
  const parsed = ProviderProfileRefSchema.safeParse(profileRef);
  if (!parsed.success) {
    throw new ByokKeysError(
      'PROVIDER_PROFILE_INVALID',
      'Provider profile ref must be a lowercase portable identifier',
      { cause: parsed.error },
    );
  }
  return assertSecretName(`model-${parsed.data}-api-key` as const);
}

export function bindProviderCredentialStore<TName extends string>(base: KeyStore<TName>, namespaceId: string): KeyStore<TName> {
  if (!isCredentialNamespaceId(namespaceId)) {
    throw new ByokKeysError('SECRET_NAMESPACE_INVALID', 'Provider store credential namespace is invalid');
  }
  try {
    return base.scope(namespaceId);
  } catch (error) {
    throw sanitizeSecretStoreError(error);
  }
}
