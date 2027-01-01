/** Disposal is deliberately separate from start/run retryability authority. */
export type BrainDisposalStage = 'signal' | 'quiescence' | 'cleanup';

export interface BrainDisposalFailureInput {
  stage: BrainDisposalStage;
  /** Audit-safe operational reason. It must not contain task instructions or provider credentials. */
  reason: string;
}

// Both public package entries are emitted as independent ESM bundles. A
// global symbol keeps failures created through `@byok-sdk/client/adapters`
// recognizable by TaskRunner loaded through `@byok-sdk/client`; `instanceof`
// would split authority across the two constructor copies.
const BRAIN_DISPOSAL_FAILURE_BRAND = Symbol.for('@byok-sdk/client/BrainDisposalFailure/v1');

/**
 * Expected failure of an owned brain-resource disposal barrier. This never
 * carries task retryability: semantic terminal authority may already have
 * been published when disposal begins.
 */
export class BrainDisposalFailure extends Error {
  readonly stage: BrainDisposalStage;

  constructor(input: BrainDisposalFailureInput, options?: ErrorOptions) {
    if (!isBrainDisposalStage(input.stage) || typeof input.reason !== 'string' || input.reason.length === 0) {
      throw new TypeError('invalid BrainDisposalFailure input');
    }
    super(input.reason, options);
    this.name = 'BrainDisposalFailure';
    this.stage = input.stage;
    Object.defineProperty(this, BRAIN_DISPOSAL_FAILURE_BRAND, { value: true });
    Object.freeze(this);
  }
}

function isBrainDisposalStage(value: unknown): value is BrainDisposalStage {
  return value === 'signal' || value === 'quiescence' || value === 'cleanup';
}

export function isBrainDisposalFailure(value: unknown): value is BrainDisposalFailure {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as {
    readonly [BRAIN_DISPOSAL_FAILURE_BRAND]?: unknown;
    readonly stage?: unknown;
    readonly message?: unknown;
  };
  return candidate[BRAIN_DISPOSAL_FAILURE_BRAND] === true
    && isBrainDisposalStage(candidate.stage)
    && typeof candidate.message === 'string'
    && candidate.message.length > 0;
}
