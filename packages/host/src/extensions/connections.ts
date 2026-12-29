/**
 * Accounts in other systems, which tools and actions work with. The product signs in and keeps the
 * credentials. The Host stores only the id of a connection, and asks for the credential before every
 * use, so that a connection that was taken back is worth nothing for the next one.
 */
import type { TenantId } from '@byok-sdk/kernel';
import { ExtensionError } from './errors.js';
import { hideSecret } from './hiding.js';

/** The custody of the credentials of one other system. */
export interface Connector {
  /**
   * The credential of a connection as it is now, or `null` when the tenant has no such connection, or
   * not any more. One id is one account for ever: whoever signs in to another account gets another id.
   * It throws when the credentials cannot be read now. Nobody gets to see that error, because its text
   * could hold a secret that nobody here knows, so the connector logs it.
   */
  credential(tenant: TenantId, connection: string): Promise<Credential | null>;
}

/** The secrets of one connection, by name. */
export class Credential {
  readonly #secrets: ReadonlyMap<string, string>;

  /**
   * Each secret as it is used, such as an access token. Only a secret that is named here is kept out
   * of texts.
   */
  constructor(secrets: Readonly<Record<string, string>>) {
    this.#secrets = new Map(Object.entries(secrets));
  }

  expose(name: string): string | undefined {
    return this.#secrets.get(name);
  }

  /** The text without the secrets. */
  hide(text: string): string {
    return [...this.#secrets.values()]
      .filter((secret) => secret !== '')
      // A secret can be the start of another one.
      .sort((one, other) => other.length - one.length)
      .reduce(hideSecret, text);
  }
}

export async function readCredential(connector: Connector, tenant: TenantId, connection: string): Promise<Credential | null> {
  try {
    return await connector.credential(tenant, connection);
  } catch {
    throw new ExtensionError('unavailable', 'the credentials cannot be read now');
  }
}
