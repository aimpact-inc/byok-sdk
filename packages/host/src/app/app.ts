import type { TenantId } from '@byok-sdk/kernel';
import { ByokCloudError, type ActivityBounds, type Clock, type CloudCrypto, type CloudStores, type PairingCodeInfo } from '@byok-sdk/store';
import { DEFAULT_ACTIVITY_BOUNDS } from '@byok-sdk/store/internal';
import { BYOK_CHALLENGE_PATH, BYOK_PAIR_PATH, BYOK_TOKEN_PATH } from '@byok-sdk/wire';
import { BYOK_EVENTS_PATH, BYOK_MESSAGES_PATH } from '@byok-sdk/wire/internal';
import { type AuthPlane, PAIRING_CODE_PRODUCT_ID_MAX_LENGTH, createAuthPlane } from '../auth/plane.js';
import type { TokenSigner } from '../auth/tokens.js';
import { challengeHandler, pairHandler, tokenHandler } from '../handlers/auth.js';
import type { ByokCloudObserver } from '../inbound.js';
import { CloudRouteRegistry, type RouteDescriptor } from '../router/registry.js';
import type { Runs } from '../runs/runs.js';
import { eventsHandler } from './events.js';
import { messagesHandler } from './messages.js';

const HOLD_MS = 50_000;
const REREAD_MS = 5_000;
const PAGE = 50;

export interface AppOptions {
  readonly runs: Runs;
  readonly stores: CloudStores;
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
    const admission = {
      bearer: {
        tokenSigner,
        devices: stores.devices,
        ...(options.instanceProductId === undefined ? {} : { instanceProductId: options.instanceProductId }),
      },
      rateLimiter: stores.rateLimiter,
    };
    this.#auth = auth;
    this.#registry.register({ method: 'POST', path: BYOK_PAIR_PATH, class: 'public' }, pairHandler({ auth }));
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
      clock,
      activityBounds,
      ...(options.observer === undefined ? {} : { observer: options.observer }),
    }));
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
}
