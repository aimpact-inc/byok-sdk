import {
  ToolsetIdSchema,
  type DeviceAssertionClaims,
  type ProofEnvelope,
  type TaskAssertionAgentRef,
  type TaskAssertionClaims,
} from '@byok-sdk/wire';
import {
  DEVICE_ASSERTION_AUDIENCE_MAX_BYTES,
  DEVICE_ASSERTION_DEFAULT_TTL_MS,
} from '@byok-sdk/wire/internal';
import {
  requestDeviceAssertion,
  requestTaskAssertion,
  type RequestDeviceAssertionErrorCode,
  type RequestDeviceAssertionOptions,
  type RequestDeviceAssertionResult,
  type RequestTaskAssertionErrorCode,
  type RequestTaskAssertionOptions,
  type RequestTaskAssertionResult,
} from './daemon/assertion-client.js';
import {
  mintDeviceAssertion,
  mintTaskAssertion,
} from './daemon/device-assertion-signer.js';
import {
  IdentityError,
  type Identity,
  type Installation,
} from './identity.js';

export {
  requestDeviceAssertion,
  requestTaskAssertion,
  type RequestDeviceAssertionErrorCode,
  type RequestDeviceAssertionOptions,
  type RequestDeviceAssertionResult,
  type RequestTaskAssertionErrorCode,
  type RequestTaskAssertionOptions,
  type RequestTaskAssertionResult,
};

/** Default assertion lifetime (120 s), matching Rust `byok_device::assertions::LIFETIME`. */
export const LIFETIME_MS = DEVICE_ASSERTION_DEFAULT_TTL_MS;

export type AssertionErrorCode = 'audience' | 'task_over' | 'other_pairing' | 'identity';

export class AssertionError extends Error {
  readonly code: AssertionErrorCode;

  constructor(code: AssertionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AssertionError';
    this.code = code;
  }
}

export class BadAudienceError extends Error {
  readonly audience: string;

  constructor(audience: string) {
    super(`\`${audience}\` is no audience, or is there twice`);
    this.name = 'BadAudienceError';
    this.audience = audience;
  }
}

function isValidAudience(value: string): boolean {
  return (
    value.length > 0 &&
    value.trim() === value &&
    Buffer.byteLength(value, 'utf8') <= DEVICE_ASSERTION_AUDIENCE_MAX_BYTES
  );
}

function sameInstallation(a: Installation, b: Installation): boolean {
  return a.tenantId === b.tenantId && a.deviceId === b.deviceId;
}

/**
 * Mints short-lived device and task assertions in-process via {@link Identity}
 * and `daemon/device-assertion-signer.ts` (zero key caching).
 */
export class Assertions {
  readonly #identity: Identity;
  readonly #audiences: ReadonlySet<string>;

  constructor(identity: Identity, audiences: Iterable<string>) {
    const allowed = new Set<string>();
    for (const audience of audiences) {
      if (!isValidAudience(audience) || allowed.has(audience)) {
        throw new BadAudienceError(audience);
      }
      allowed.add(audience);
    }
    this.#identity = identity;
    this.#audiences = allowed;
  }

  knows(audience: string): boolean {
    return this.#audiences.has(audience);
  }

  /** Issues a fresh device assertion envelope for an allowlisted `audience`. */
  async device(audience: string): Promise<ProofEnvelope<DeviceAssertionClaims>> {
    if (!this.#audiences.has(audience)) {
      throw new AssertionError('audience', 'this device makes no assertion for that audience');
    }
    try {
      return await this.#identity.sign(async (_pairing, record, issuer, productId) => {
        const minted = await mintDeviceAssertion({
          record,
          issuer,
          productId,
          audience,
          ttlMs: LIFETIME_MS,
          now: new Date(),
        });
        return minted.envelope;
      });
    } catch (error) {
      if (error instanceof AssertionError) throw error;
      if (error instanceof IdentityError) {
        throw new AssertionError('identity', error.message, { cause: error });
      }
      throw error;
    }
  }

  /** Captures the current installation so tools can mint task assertions until closed. */
  forTask(taskId: string, agentRef: TaskAssertionAgentRef): TaskAssertions {
    const installation = this.#identity.installation();
    if (installation === undefined) {
      throw new AssertionError(
        'identity',
        'the installation is not paired',
        { cause: new IdentityError('unpaired', 'the installation is not paired') },
      );
    }
    return new TaskAssertions(this, installation, taskId, agentRef);
  }

  /** @internal */
  async _signTask(
    expectedInstallation: Installation,
    taskId: string,
    agentRef: TaskAssertionAgentRef,
    toolsetId: string,
    audience: string,
  ): Promise<ProofEnvelope<TaskAssertionClaims>> {
    if (!this.#audiences.has(audience)) {
      throw new AssertionError('audience', 'this device makes no assertion for that audience');
    }
    try {
      return await this.#identity.sign(async (pairing, record, issuer, productId) => {
        if (!sameInstallation(pairing.installation, expectedInstallation)) {
          throw new AssertionError(
            'other_pairing',
            'the task of this tool belongs to an earlier pairing',
          );
        }
        const minted = await mintTaskAssertion({
          record,
          issuer,
          productId,
          audience,
          ttlMs: LIFETIME_MS,
          now: new Date(),
          taskId,
          agentRef,
          toolsetId,
        });
        return minted.envelope;
      });
    } catch (error) {
      if (error instanceof AssertionError) throw error;
      if (error instanceof IdentityError) {
        throw new AssertionError('identity', error.message, { cause: error });
      }
      throw error;
    }
  }
}

/**
 * Right of one task to mint assertions for its toolsets. Closing it ends that
 * right for every {@link ToolAssertions} derived from it.
 */
export class TaskAssertions {
  readonly #assertions: Assertions;
  readonly #installation: Installation;
  readonly #taskId: string;
  readonly #agentRef: TaskAssertionAgentRef;
  #over = false;

  /** @internal */
  constructor(
    assertions: Assertions,
    installation: Installation,
    taskId: string,
    agentRef: TaskAssertionAgentRef,
  ) {
    this.#assertions = assertions;
    this.#installation = installation;
    this.#taskId = taskId;
    this.#agentRef = agentRef;
  }

  get isOver(): boolean {
    return this.#over;
  }

  toolset(toolsetId: string): ToolAssertions {
    const valid = ToolsetIdSchema.parse(toolsetId);
    return new ToolAssertions(this, valid);
  }

  close(): void {
    this.#over = true;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** @internal */
  async _issue(toolsetId: string, audience: string): Promise<ProofEnvelope<TaskAssertionClaims>> {
    if (this.#over) {
      throw new AssertionError('task_over', 'the task of this tool is over');
    }
    return this.#assertions._signTask(
      this.#installation,
      this.#taskId,
      this.#agentRef,
      toolsetId,
      audience,
    );
  }
}

/** Speaks for one toolset of one task while its {@link TaskAssertions} stays open. */
export class ToolAssertions {
  readonly #task: TaskAssertions;
  readonly #toolsetId: string;

  /** @internal */
  constructor(task: TaskAssertions, toolsetId: string) {
    this.#task = task;
    this.#toolsetId = toolsetId;
  }

  get toolset(): string {
    return this.#toolsetId;
  }

  async issue(audience: string): Promise<ProofEnvelope<TaskAssertionClaims>> {
    return this.#task._issue(this.#toolsetId, audience);
  }
}
