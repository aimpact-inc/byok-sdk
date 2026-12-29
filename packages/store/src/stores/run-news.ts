import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import type { News } from '../run-store.js';

/** Who waits for a commit in this process. A waiter hears one piece of news and is then gone. */
export class RunNews {
  readonly #waiting = new Map<string, Set<() => void>>();

  listen(tenant: TenantId, installation: InstallationId): News {
    return this.#listen(JSON.stringify([tenant, installation]));
  }

  listenTenant(tenant: TenantId): News {
    return this.#listen(JSON.stringify([tenant]));
  }

  tell(tenant: TenantId, installation: InstallationId): void {
    this.#tell(JSON.stringify([tenant, installation]));
  }

  tellTenant(tenant: TenantId): void {
    this.#tell(JSON.stringify([tenant]));
  }

  #listen(key: string): News {
    let wake = (): void => undefined;
    const arrived = new Promise<void>((resolve) => { wake = resolve; });
    const waiting = this.#waiting.get(key) ?? new Set();
    this.#waiting.set(key, waiting.add(wake));
    return {
      arrived,
      close: () => {
        waiting.delete(wake);
        if (waiting.size === 0 && this.#waiting.get(key) === waiting) this.#waiting.delete(key);
      },
    };
  }

  #tell(key: string): void {
    const waiting = this.#waiting.get(key);
    this.#waiting.delete(key);
    for (const wake of waiting ?? []) wake();
  }
}
