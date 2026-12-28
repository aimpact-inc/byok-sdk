import { ByokKeysError } from './errors.js';
import { assertSecretName, assertSecretNamespace } from './secret-name.js';
import { isSharedSecretValue } from './secret-value.js';

/**
 * Small secrets by name. A Host may give the SDK its own store.
 *
 * An implementation applies {@link assertSecretName} to every name. A `read`
 * may throw `KEYCHAIN_SECRET_CORRUPTED` only for an entry in the storage format
 * of the SDK whose payload does not decode. `ProviderRegistry.replaceSecret`
 * and `configure` overwrite such an entry, so any other decode problem, such as
 * a value without the prefix, has another code (`KEYCHAIN_SECRET_DECODE_FAILED`);
 * the registry never overwrites those.
 */
export interface KeyStore<TName extends string = string> {
  /** Remove `name`; `false` when it was already absent. */
  delete(name: TName): Promise<boolean>;
  /** Read `name`, or `undefined` when it is absent. */
  read(name: TName): Promise<string | undefined>;
  /** A view of this store isolated under `namespace`. */
  scope(namespace: string): KeyStore<TName>;
  /** Write `secret` at `name`, replacing any existing value. */
  write(name: TName, secret: string): Promise<void>;
}

/**
 * Default service prefix for this package's own entries. `servicePrefix` is a
 * constructor option on both OS backends, so K4's aip-main-open swap passes its
 * `com.aiphabee.local-agent` value and keeps existing installs byte-compatible.
 */
export const DEFAULT_SECRET_SERVICE_PREFIX = 'com.byok.keys';

/**
 * The secret-shape invariant both OS backends share. Their size ceilings differ
 * in both magnitude and unit (macOS counts 16384 characters, Windows counts
 * 2560 UTF-8 bytes) and each reports its own error code, so those checks stay
 * in the backends; only the empty/control-character rule is common.
 */
export function assertSharedSecretValue(secret: string): void {
  if (!isSharedSecretValue(secret)) {
    throw new ByokKeysError(
      'SECRET_VALUE_INVALID',
      'Secret must be a non-empty string without null or newline characters',
    );
  }
}

/**
 * Decode base64 to UTF-8 text, or return `undefined` — never a repaired
 * approximation.
 *
 * Both decode paths in Node are lenient in ways that matter here: `Buffer.from`
 * silently drops characters outside the base64 alphabet (so `"a!G@k="` would
 * decode to `"hi"`), and `Buffer#toString('utf8')` substitutes U+FFFD for
 * invalid byte sequences. A credential store that "successfully" returns a
 * silently-mangled secret is worse than one that fails, so the alphabet, the
 * canonical padding, and the UTF-8 round trip are all checked explicitly.
 */
export function decodeStrictBase64Utf8(encoded: string): string | undefined {
  if (encoded.length % 4 !== 0) return undefined;
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return undefined;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return undefined;
  return text;
}

/**
 * A {@link KeyStore} held in process memory, for tests and for embedders
 * that supply their own persistence.
 *
 * It keys entries by the same `` `${servicePrefix}.${name}` `` string the OS
 * backends use, and `scope()` extends that prefix exactly as they do, so a test
 * written against this store exercises the same isolation arithmetic as
 * production. It applies the name validator and the shared secret-shape rule;
 * the platform size ceilings deliberately are not simulated, since they differ
 * per backend.
 */
export class InMemoryKeyStore<TName extends string = string>
  implements KeyStore<TName>
{
  readonly #entries: Map<string, string>;
  readonly #servicePrefix: string;

  constructor(
    options: {
      /** Shared backing map; a scoped view keeps the parent's map. */
      entries?: Map<string, string>;
      servicePrefix?: string;
    } = {},
  ) {
    this.#entries = options.entries ?? new Map();
    this.#servicePrefix = options.servicePrefix ?? DEFAULT_SECRET_SERVICE_PREFIX;
  }

  async delete(name: TName): Promise<boolean> {
    return this.#entries.delete(this.#service(name));
  }

  async read(name: TName): Promise<string | undefined> {
    return this.#entries.get(this.#service(name));
  }

  scope(namespace: string): KeyStore<TName> {
    return new InMemoryKeyStore<TName>({
      entries: this.#entries,
      servicePrefix: `${this.#servicePrefix}.scope.${assertSecretNamespace(namespace)}`,
    });
  }

  async write(name: TName, secret: string): Promise<void> {
    const service = this.#service(name);
    assertSharedSecretValue(secret);
    this.#entries.set(service, secret);
  }

  #service(name: TName): string {
    return `${this.#servicePrefix}.${assertSecretName(name)}`;
  }
}
