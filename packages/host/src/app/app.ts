import type { TenantId } from '@byok-sdk/kernel';
import {
  ByokCloudError,
  type ActivityBounds,
  type CoreStores,
  type Clock,
  type CloudCrypto,
  type CloudStores,
  type PairingCodeInfo,
  type Revocation,
} from '@byok-sdk/store';
import { DEFAULT_ACTIVITY_BOUNDS } from '@byok-sdk/store/internal';
import { BYOK_CHALLENGE_PATH, BYOK_PAIR_PATH, BYOK_TOKEN_PATH, type PairResponse } from '@byok-sdk/wire';
import {
  BYOK_AGENT_HOME_PROJECTION_COMPLETION_ROUTE,
  BYOK_EVENTS_PATH,
  BYOK_INPUT_PREPARATION_COMPLETION_ROUTE,
  BYOK_INPUT_PREPARATION_STATUS_ROUTE,
  BYOK_MESSAGES_PATH,
} from '@byok-sdk/wire/internal';
import { type AuthPlane, PAIRING_CODE_PRODUCT_ID_MAX_LENGTH, createAuthPlane } from '../auth/plane.js';
import type { TokenSigner } from '../auth/tokens.js';
import { challengeHandler, pairHandler, tokenHandler } from '../handlers/auth.js';
import type { ByokCloudObserver } from '../inbound.js';
import { CloudRouteRegistry, type RouteDescriptor } from '../router/registry.js';
import type { Runs } from '../runs/runs.js';
import { homeCompletionHandler, preparationCompletionHandler, preparationStatusHandler } from './controls.js';
import { eventsHandler } from './events.js';
import { messagesHandler } from './messages.js';

const HOLD_MS = 50_000;
const REREAD_MS = 5_000;
const PAGE = 50;

export interface AppOptions {
  readonly runs: Runs;
  readonly stores: CloudStores;
  /** An item with the id of a run goes to review when the device ended the run. */
  readonly board?: CoreStores['board'];
  readonly crypto: CloudCrypto;
  readonly tokenSigner: TokenSigner;
  readonly clock: Clock;
  /** The one product of this Host. Without it, the row of the device says which product it belongs to. */
  readonly instanceProductId?: string;
  readonly accessTokenTtlSeconds?: number;
  /** How long a poll without a message is held open. */
  readonly longPollHoldMs?: number;
  /** A held poll reads again at least this often. It finds what another process wrote. */
  readonly rereadMs?: number;
  readonly eventsPageLimit?: number;
  readonly activityBounds?: ActivityBounds;
  readonly observer?: ByokCloudObserver;
}

/** The HTTP side of a Host: devices pair with it, poll their messages and report their work. */
export class App {
  readonly fetch: (request: Request, ...rest: unknown[]) => Response | Promise<Response>;
  readonly #auth: AuthPlane;
  readonly #options: Pick<AppOptions, 'runs' | 'stores' | 'clock'>;
  readonly #registry = new CloudRouteRegistry();

  constructor(options: AppOptions) {
    const { runs, stores, clock, tokenSigner } = options;
    const auth = createAuthPlane({
      stores,
      crypto: options.crypto,
      clock,
      tokenSigner,
      ...(options.accessTokenTtlSeconds === undefined ? {} : { accessTokenTtlSeconds: options.accessTokenTtlSeconds }),
    });
    const activityBounds = options.activityBounds ?? DEFAULT_ACTIVITY_BOUNDS;
    const observed = options.observer === undefined ? {} : { observer: options.observer };
    const admission = {
      bearer: {
        tokenSigner,
        devices: stores.devices,
        ...(options.instanceProductId === undefined ? {} : { instanceProductId: options.instanceProductId }),
      },
      rateLimiter: stores.rateLimiter,
    };
    this.#auth = auth;
    this.#options = { runs, stores, clock };
    const pair = pairHandler({ auth });
    this.#registry.register({ method: 'POST', path: BYOK_PAIR_PATH, class: 'public' }, async (c) => {
      const response = await pair(c);
      if (response.ok) {
        const { tenantId: tenant } = await response.clone().json() as PairResponse;
        // The machine is paired, also when its former device cannot be closed now. The timer of the Host closes it then.
        await this.#finish((revocation) => revocation.tenant === tenant).catch(() => undefined);
      }
      return response;
    });
    this.#registry.register({ method: 'POST', path: BYOK_CHALLENGE_PATH, class: 'public' }, challengeHandler({ auth }));
    this.#registry.register({ method: 'POST', path: BYOK_TOKEN_PATH, class: 'public' }, tokenHandler({ auth }));
    this.#registry.register({ method: 'GET', path: BYOK_EVENTS_PATH, class: 'device' }, eventsHandler({
      ...admission,
      runs,
      activityBounds,
      longPollHoldMs: options.longPollHoldMs ?? HOLD_MS,
      rereadMs: options.rereadMs ?? REREAD_MS,
      pageLimit: options.eventsPageLimit ?? PAGE,
    }));
    this.#registry.register({ method: 'POST', path: BYOK_MESSAGES_PATH, class: 'device' }, messagesHandler({
      ...admission,
      runs,
      devices: stores.devices,
      drafts: stores.agentMessageDraft,
      ...(options.board === undefined ? {} : { board: options.board }),
      clock,
      activityBounds,
      ...observed,
    }));
    const controls = { ...admission, runs, clock, ...observed };
    this.#registry.register(
      { method: 'PUT', path: BYOK_AGENT_HOME_PROJECTION_COMPLETION_ROUTE, class: 'device' }, homeCompletionHandler(controls),
    );
    this.#registry.register(
      { method: 'PUT', path: BYOK_INPUT_PREPARATION_COMPLETION_ROUTE, class: 'device' }, preparationCompletionHandler(controls),
    );
    this.#registry.register(
      { method: 'GET', path: BYOK_INPUT_PREPARATION_STATUS_ROUTE, class: 'device' }, preparationStatusHandler(controls),
    );
    this.fetch = this.#registry.fetch;
  }

  /** Every route, with the credential that it requires. */
  get routes(): readonly RouteDescriptor[] {
    return this.#registry.routes;
  }

  /** A code with which one device can pair, once. */
  async createPairingCode(tenant: TenantId, input: { readonly productId: string; readonly ttlMs?: number }): Promise<PairingCodeInfo> {
    if (input.productId.length > PAIRING_CODE_PRODUCT_ID_MAX_LENGTH) {
      throw new ByokCloudError('pairing_product_id_invalid', `productId must be at most ${PAIRING_CODE_PRODUCT_ID_MAX_LENGTH} characters`);
    }
    return this.#auth.createPairingCode(tenant, input);
  }

  /**
   * Ends the access of a device, closes its open runs and removes the texts that it was given for its
   * agents. After an error, the same call or {@link finishRevocations} finishes the work.
   */
  async revokeDevice(tenant: TenantId, device: string): Promise<void> {
    const { devices } = this.#options.stores;
    await devices.revoke(tenant, device);
    for (const revocation of await devices.revocations()) {
      if (revocation.tenant === tenant && revocation.installation === device) await this.#close(revocation);
    }
  }

  /**
   * Closes what a revocation left open: a pairing whose client went away, a crash or an error. A Host
   * calls it when it starts and then on a timer, because nobody repeats such a request. One that fails
   * stops no other one, and stays for the next call.
   */
  finishRevocations(): Promise<readonly { readonly revocation: Revocation; readonly error: unknown }[]> {
    return this.#finish(() => true);
  }

  async #finish(isMeant: (revocation: Revocation) => boolean): Promise<{ readonly revocation: Revocation; readonly error: unknown }[]> {
    const failed: { revocation: Revocation; error: unknown }[] = [];
    for (const revocation of (await this.#options.stores.devices.revocations()).filter(isMeant)) {
      try {
        await this.#close(revocation);
      } catch (error) {
        failed.push({ revocation, error });
      }
    }
    return failed;
  }

  /** Takes one commit for each run and each text, so the record of the revocation goes last. */
  async #close(revocation: Revocation): Promise<void> {
    const { runs, stores, clock } = this.#options;
    const { tenant, installation, cause } = revocation;
    await runs.retire(tenant, installation, cause, BigInt(clock.now().getTime()));
    await runs.forgetDevice(tenant, installation);
    await stores.devices.forget(revocation);
  }
}
