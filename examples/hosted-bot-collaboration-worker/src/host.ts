/**
 * The Host: the packages of the SDK over one Postgres, and the work that waits there.
 *
 * Postgres is the only memory. Each invocation of the Worker opens a Host, uses it and closes it, so an invocation that is
 * cut off at any point loses nothing that another one needs.
 */
import { Dreaming, Ear, Routines, Turns, Views, botId } from '@byok-sdk/bot-collaboration';
import { App, type ByokCloudObserver, Runs, type Waking, createHmacTokenSigner, createWebCrypto } from '@byok-sdk/host';
import { Registry } from '@byok-sdk/host/extensions';
import type { TenantId } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import {
  PostgresProofReceiptRetentionAuthority, PostgresRunStore, createByokPool, createPostgresCloudStores, createPostgresCoreStores,
} from '@byok-sdk/store/postgres';
import { type Env, hexBytes, logFailure } from './env';
import { HostScopes, mainThread } from './host-scopes';
import { BoardNote, PRODUCT_ID, ScopeProduct } from './product';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long the words of a run that has ended stay, and the answers to repeated requests. At least seven days. */
const KEEP_MS = BigInt(30 * DAY_MS);
/**
 * A Worker opens at most six connections at once. A request and the pass after it have a pool each, and what waits for a
 * connection of the pool simply waits.
 */
const CONNECTIONS = 3;
/** Work brings other work. What is left after so many rounds waits for the next alarm. */
const ROUNDS_MAX = 50;

const clock = { now: () => new Date() };
const now = () => BigInt(Date.now());

export interface HostOptions {
  /** Hears what a device reported in this invocation. */
  readonly observer?: ByokCloudObserver;
  /** Puts something around the store of the runs. The tests stop the Worker there after a commit. */
  readonly store?: (store: RunStore) => RunStore;
}

/** One Host for one invocation. {@link close} it at the end. */
export class Host {
  private constructor(
    readonly app: App,
    readonly runs: Runs,
    readonly turns: Turns,
    readonly views: Views,
    readonly scopes: HostScopes,
    /** Closes the connections. Nothing of this Host works after it. */
    readonly close: () => Promise<void>,
  ) {}

  static async open(env: Env, { observer, store: around = store => store }: HostOptions = {}): Promise<Host> {
    const pool = createByokPool({
      connectionString: env.BYOK_PG.connectionString, max: CONNECTIONS, onPoolError: error => logFailure('an idle connection', error),
    });
    try {
      const crypto = createWebCrypto();
      const objectStorage = {
        endpoint: env.BYOK_S3_ENDPOINT, bucket: env.BYOK_S3_BUCKET, region: env.BYOK_S3_REGION, accessKeyId: env.BYOK_S3_ACCESS_KEY_ID,
        secretAccessKey: env.BYOK_S3_SECRET_ACCESS_KEY, signingClock: clock,
      };
      const core = createPostgresCoreStores({ pool, clock, objectStorage });
      const stores = await createPostgresCloudStores({ pool, clock, crypto, objectStorage, rateLimit: { tokensPerSecond: 50, burst: 100 } });
      const store = around(new PostgresRunStore(pool, clock));
      const scopes = new HostScopes(pool, env.HOST_SCHEMA);

      const registry = new Registry();
      registry.addAction(new BoardNote(core.board));
      // The ear hears every step of a run in the commit of that step, so the thread of a Bot always knows what its run did.
      const follower = new Ear({ product: new ScopeProduct(scopes, stores.devices), registry });
      const runs = new Runs(store, { devices: stores.devices, drafts: stores.agentMessageDraft, board: core.board, follower });
      const app = new App({
        runs, stores, core, crypto, clock,
        tokenSigner: createHmacTokenSigner(hexBytes(env.BYOK_TOKEN_SECRET), clock),
        instanceProductId: PRODUCT_ID,
        proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(pool) },
        // A held poll hears at once of a commit of its own process only. Here every commit is made by another one.
        rereadMs: 1_000,
        ...(observer ? { observer } : {}),
      });
      const turns = new Turns({ runs, clock, keepMs: KEEP_MS });
      return new Host(app, runs, turns, new Views(store), scopes, () => pool.end());
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  /**
   * Makes the Bots of a scope as its row describes them, and tries again what they could not start. Repeating it is
   * harmless. Call it after the row changed and after a device connected, because no row of the SDK tells of either. When
   * the call after a connection is lost, the next alarm starts what is blocked, see {@link work}.
   */
  async setUp(tenant: TenantId): Promise<void> {
    const scope = await this.scopes.get(tenant);
    if (!scope) return;
    const { turns } = this;
    for (const { id, name, instructions } of scope.config.bots) {
      const bot = botId(id);
      const profile = { bot, owner: scope.owner, name, instructions };
      const known = await turns.profile(tenant, bot);
      if (!await turns.bots.bot(tenant, bot)) await turns.create(tenant, known ?? profile, mainThread(id), 'Main', now());
      if (known && (known.name !== name || known.instructions !== instructions)) await turns.describe(tenant, scope.owner, profile);
      await turns.retry(tenant, bot, now());
    }
  }

  /**
   * Does everything that is due in all scopes, and says when there is something to do again.
   *
   * @param withActions Whether to carry out the actions of approved cards too, and to try again what is blocked. That can
   * take minutes, so only the alarm of the clock does it: Cloudflare ends the work after a request 30 seconds after its
   * response, and an alarm after 15 minutes.
   */
  async work({ withActions }: { readonly withActions: boolean }): Promise<{ readonly failures: number; readonly next: number | null }> {
    const { runs, turns } = this;
    let failures = 0;
    const failed = (what: string, error: unknown) => {
      failures += 1;
      logFailure(what, error);
    };
    const sources: readonly (readonly [string, Waking])[] = [
      ['a run', runs],
      ['a turn', {
        nextWake: () => turns.nextWake(),
        advance: async at => {
          const { failed: troubles, approved } = await turns.advance(at);
          // A card that nobody takes here comes again after a minute.
          if (withActions) await Promise.all(approved.map(card => turns.act(card).catch(error => failed('an action', error))));
          return troubles;
        },
      }],
      ['a routine', new Routines(turns.bots)],
      ['a night', new Dreaming(turns.bots)],
      ...(withActions ? [['the end of an action', turns.actions] as const] : []),
    ];

    if (withActions) await this.#retryBlocked(error => failed('a blocked turn', error));
    // What failed stays due, so its source rests until the next alarm.
    const resting = new Set<Waking>();
    for (let round = 0, isQuiet = false; !isQuiet && round < ROUNDS_MAX; round += 1) {
      isQuiet = true;
      for (const [what, source] of sources) {
        if (resting.has(source)) continue;
        try {
          const at = await source.nextWake();
          if (at === null || at > now()) continue;
          isQuiet = false;
          const troubles = await source.advance(now());
          for (const { error } of troubles) failed(what, error);
          if (troubles.length > 0) resting.add(source);
        } catch (error) {
          failed(what, error);
          resting.add(source);
        }
      }
    }

    const wakes = await Promise.all([...sources.map(([, source]) => source), turns.actions].map(source => source.nextWake()));
    return { failures, next: wakes.reduce<number | null>((first, at) => at === null ? first : Math.min(first ?? Infinity, Number(at)), null) };
  }

  /**
   * Starts what could not start before, for example without a device. {@link setUp} does it as soon as a device connects,
   * but that comes after the answer to the device and can be lost, and no row says that it was.
   */
  async #retryBlocked(failed: (error: unknown) => void): Promise<void> {
    const attempt = (act: () => Promise<void>) => act().catch(failed);
    await attempt(async () => {
      for (const tenant of await this.scopes.tenants()) {
        await attempt(async () => {
          for (const { id } of (await this.scopes.get(tenant))?.config.bots ?? []) {
            const bot = botId(id);
            const [blocked] = await this.turns.bots.find(tenant, { kind: 'blocked', bot }, null, 1);
            if (blocked) await this.turns.retry(tenant, bot, now());
          }
        });
      }
    });
  }

  /** Removes what is too old, in all scopes. Once an hour is enough. */
  async cleanUp(): Promise<void> {
    const { app, runs } = this;
    // One part that fails stops no other one, and the next hour tries it again.
    const attempt = (what: string, act: () => Promise<unknown>) => act().catch(error => logFailure(what, error));
    await attempt('the end of a revocation', async () => {
      for (const { error } of await app.finishRevocations()) logFailure('the end of a revocation', error);
    });
    await attempt('the removal of old runs', async () => {
      for (let after: Parameters<Runs['clean']>[2] | null = {}; after !== null;) {
        const page = await runs.clean(KEEP_MS, now(), after);
        for (const { error } of page.failed) logFailure('the removal of an old run', error);
        after = page.next && { after: page.next };
      }
    });
    await attempt('the removal of old preparations', () => runs.prunePreparations(KEEP_MS, now()));
    await attempt('the list of the scopes', async () => {
      for (const tenant of await this.scopes.tenants()) {
        await attempt('the maintenance of a scope', async () => {
          const { steps } = await app.runMaintenance({ tenant, now: clock.now().toISOString() });
          for (const step of steps) if (step.status === 'failed') logFailure(`the maintenance step ${step.step}`, { code: step.errorCode });
        });
      }
    });
  }
}
