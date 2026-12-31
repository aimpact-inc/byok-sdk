import { hash as canonicalHash } from '@byok-sdk/kernel';
import {
  AgentHomeProjectionPayloadSchema,
  type AgentHomeProjectionCompletionRequest,
  type AgentHomeProjectionOutcome,
  type AgentHomeProjectionPayload,
  type AgentRef,
  type TerminalAgentHomeProjection,
} from '@byok-sdk/wire';
import { compareProjectionOrder } from '@byok-sdk/wire/internal';
import {
  createAgentHomeProjectionConsumer,
  type AgentHomeManager,
  type AgentHomeProjection,
} from './agent-home.js';
import {
  AgentHomeProjectionCompletionClient,
  AgentHomeProjectionCompletionError,
} from './daemon/agent-home-projection-client.js';
import type { AuthManager } from './daemon/auth-manager.js';
import { createBotPersonaProjection, type BotPersonaProjectionOptions } from './persona.js';

const BOT_PROFILE_SCHEMA = 'bot-profile.v1';

export type ProjectionErrorCode =
  | 'refused'
  | 'unavailable'
  | 'content'
  | 'store'
  | 'record';

export class ProjectionError extends Error {
  readonly code: ProjectionErrorCode;
  readonly serverCode?: string;

  constructor(
    code: ProjectionErrorCode,
    message: string,
    options?: ErrorOptions & { readonly serverCode?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProjectionError';
    this.code = code;
    if (options?.serverCode !== undefined) this.serverCode = options.serverCode;
  }
}

export interface Receipts {
  complete(completion: AgentHomeProjectionCompletionRequest): Promise<void>;
}

export interface ProfileStore {
  profile(agentId: string): Promise<AgentHomeProjectionPayload | undefined>;
  putProfile(agentId: string, push: AgentHomeProjectionPayload): Promise<void>;
  session(agentId: string, sessionRef: string): Promise<string | undefined>;
  putSession(agentId: string, sessionRef: string, record: string): Promise<void>;
}

export class InMemoryProfileStore implements ProfileStore {
  readonly #profiles = new Map<string, AgentHomeProjectionPayload>();
  readonly #sessions = new Map<string, string>();

  async profile(agentId: string): Promise<AgentHomeProjectionPayload | undefined> {
    return this.#profiles.get(agentId);
  }

  async putProfile(agentId: string, push: AgentHomeProjectionPayload): Promise<void> {
    this.#profiles.set(agentId, push);
  }

  async session(agentId: string, sessionRef: string): Promise<string | undefined> {
    return this.#sessions.get(`${agentId}\0${sessionRef}`);
  }

  async putSession(agentId: string, sessionRef: string, record: string): Promise<void> {
    this.#sessions.set(`${agentId}\0${sessionRef}`, record);
  }
}

export interface ProfilesOptions {
  readonly homeManager?: AgentHomeManager;
  readonly persona?: BotPersonaProjectionOptions;
}

export interface ProfileBrief {
  readonly agentRef: AgentRef;
  readonly instructions: string | undefined;
  readonly stored: AgentHomeProjectionPayload | undefined;
}

function validatePersona(push: AgentHomeProjectionPayload): string {
  const { projection, projectionHash } = push;
  if (
    projection === null ||
    typeof projection !== 'object' ||
    !('schemaVersion' in projection) ||
    projection.schemaVersion !== BOT_PROFILE_SCHEMA ||
    !('persona' in projection) ||
    typeof projection.persona !== 'string'
  ) {
    throw new ProjectionError('content', 'this device cannot use a projection: its content is no profile of a bot');
  }
  let digest: string;
  try {
    digest = `sha256:${canonicalHash(projection)}`;
  } catch (error) {
    throw new ProjectionError(
      'content',
      'this device cannot use a projection: its content has a number that has no canonical form',
      { cause: error },
    );
  }
  if (projectionHash !== digest) {
    throw new ProjectionError('content', 'this device cannot use a projection: its hash is that of another content');
  }
  return projection.persona;
}

/**
 * Wraps `persona.ts` and `agent-home.ts` as an `AgentHomeProjection` consumer
 * for the 0.57.1 `AGENTS.md` + `.byok/applied-projection.json` home format.
 */
export function createHomeProfileConsumer(options: BotPersonaProjectionOptions = {}): AgentHomeProjection {
  const persona = createBotPersonaProjection(options);
  return createAgentHomeProjectionConsumer((input) => persona.apply(input));
}

/**
 * Wraps `AgentHomeProjectionCompletionClient` as a {@link Receipts} transport.
 */
export function createReceiptsClient(options: {
  readonly serverUrl: string;
  readonly auth: AuthManager;
  readonly tenantId: string;
  readonly deviceId: string;
}): Receipts {
  const client = new AgentHomeProjectionCompletionClient(options);
  return {
    async complete(completion) {
      try {
        await client.complete(completion);
      } catch (error) {
        if (error instanceof AgentHomeProjectionCompletionError) {
          const refusedMatch = /HTTP (404|409|422)$/u.exec(error.message);
          if (refusedMatch !== null) {
            throw new ProjectionError('refused', error.message, {
              cause: error,
              serverCode: `http_${refusedMatch[1]}`,
            });
          }
          throw new ProjectionError('unavailable', error.message, { cause: error });
        }
        throw new ProjectionError('unavailable', error instanceof Error ? error.message : String(error), {
          cause: error,
        });
      }
    },
  };
}

/**
 * Standing instructions of each Agent as projected by the Host, and which
 * runtime sessions began with which projection.
 */
export class Profiles {
  readonly #store: ProfileStore;
  readonly #receipts: Receipts;
  readonly #homeManager: AgentHomeManager | undefined;
  readonly #consumer: AgentHomeProjection | undefined;
  readonly #used = new Map<string, TerminalAgentHomeProjection>();
  #queue: Promise<void> = Promise.resolve();

  constructor(store: ProfileStore, receipts: Receipts, options: ProfilesOptions = {}) {
    this.#store = store;
    this.#receipts = receipts;
    this.#homeManager = options.homeManager;
    this.#consumer = options.homeManager === undefined
      ? undefined
      : createHomeProfileConsumer(options.persona);
  }

  /**
   * Accepts `agent.home.projection`, persists it in order (optionally applying
   * it to the 0.57.1 Agent home layout via `persona.ts` and `agent-home.ts`),
   * and delivers the completion receipt to the Host.
   */
  async take(rawPush: AgentHomeProjectionPayload): Promise<AgentHomeProjectionOutcome> {
    const parsed = AgentHomeProjectionPayloadSchema.safeParse(rawPush);
    if (!parsed.success) {
      throw new ProjectionError(
        'content',
        'this device cannot use a projection: invalid payload shape',
        { cause: parsed.error },
      );
    }
    const push = parsed.data;
    validatePersona(push);
    const outcome = await this.#serialize(() => this.#apply(push));
    const completion: AgentHomeProjectionCompletionRequest = {
      requestId: push.requestId,
      agentRef: push.agentRef,
      projectionHash: push.projectionHash,
      outcome,
    };
    await this.#receipts.complete(completion);
    return outcome;
  }

  async brief(agentRef: AgentRef): Promise<ProfileBrief> {
    const stored = await this.#serialize(async () => {
      try {
        return await this.#store.profile(agentRef.agentId);
      } catch (error) {
        throw new ProjectionError('store', 'the profiles of this device cannot be read', { cause: error });
      }
    });
    if (stored !== undefined && stored.agentRef.profileRevision !== agentRef.profileRevision) {
      throw new ProjectionError(
        'content',
        `the offer is for revision ${agentRef.profileRevision} of the agent, not for ${stored.agentRef.profileRevision}`,
      );
    }
    const persona = stored === undefined ? undefined : validatePersona(stored);
    return {
      agentRef,
      instructions: persona !== undefined && persona.length > 0 ? persona : undefined,
      stored,
    };
  }

  /**
   * Binds an attempt to the runtime, profile revision, projection hash, and
   * `withoutAsking` flag, refusing resumed sessions that began differently.
   */
  async bindSession(input: {
    readonly attemptId: string;
    readonly agentRef: AgentRef;
    readonly runtimeId: string;
    readonly withoutAsking: boolean;
    readonly resumeSessionRef?: string;
    readonly newSessionRef?: string;
  }): Promise<void> {
    const brief = await this.brief(input.agentRef);
    const parts: (string | null)[] = [
      input.runtimeId,
      input.agentRef.profileRevision,
      brief.stored?.projectionHash ?? null,
    ];
    if (input.withoutAsking) parts.push('without_asking');
    const record = JSON.stringify(parts);
    if (input.resumeSessionRef !== undefined) {
      const began = await this.#store.session(input.agentRef.agentId, input.resumeSessionRef).catch((error) => {
        throw new ProjectionError('store', 'the profiles of this device cannot be read', { cause: error });
      });
      if (began !== record) {
        throw new ProjectionError(
          'record',
          'the session did not begin on this device with this runtime, this profile of the agent and this choice of the user about questions',
        );
      }
    }
    if (input.newSessionRef !== undefined) {
      await this.#store.putSession(input.agentRef.agentId, input.newSessionRef, record).catch((error) => {
        throw new ProjectionError('store', 'the session cannot be stored', { cause: error });
      });
    }
    if (brief.stored !== undefined) {
      this.#used.set(input.attemptId, {
        profileRevision: brief.stored.agentRef.profileRevision,
        projectionHash: brief.stored.projectionHash,
      });
    }
  }

  of(attemptId: string): TerminalAgentHomeProjection | undefined {
    return this.#used.get(attemptId);
  }

  forget(attemptId: string): void {
    this.#used.delete(attemptId);
  }

  async #apply(push: AgentHomeProjectionPayload): Promise<AgentHomeProjectionOutcome> {
    let existing: AgentHomeProjectionPayload | undefined;
    try {
      existing = await this.#store.profile(push.agentRef.agentId);
    } catch (error) {
      throw new ProjectionError('store', 'the profiles of this device cannot be used', { cause: error });
    }
    if (existing !== undefined) {
      const cmp = compareProjectionOrder(push, existing);
      if (cmp < 0) return 'stale';
      if (cmp === 0) {
        if (push.projectionHash !== existing.projectionHash) return 'conflict';
        return push.requestId === existing.requestId ? 'applied' : 'idempotent';
      }
    }
    let outcome: AgentHomeProjectionOutcome = 'applied';
    if (this.#homeManager !== undefined && this.#consumer !== undefined) {
      const homeManager = new (this.#homeManager.constructor as typeof AgentHomeManager)({
        hostStorageRoot: this.#homeManager.layout.hostRootInput(),
        projection: this.#consumer,
        leaseManager: this.#homeManager.leaseManager,
      });
      outcome = await homeManager.project(push);
      if (outcome !== 'applied' && !(outcome === 'idempotent' && existing === undefined)) {
        return outcome;
      }
    }
    try {
      await this.#store.putProfile(push.agentRef.agentId, push);
    } catch (error) {
      throw new ProjectionError('store', 'the profiles of this device cannot be used', { cause: error });
    }
    return outcome;
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
