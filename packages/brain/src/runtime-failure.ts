import {
  BRAIN_FAILURE_CLASSES,
  BRAIN_QUOTA_SCOPES,
  type BrainFailureClass,
  type TaskFailure,
} from './runtime-contract/types.js';

/** Closed lifecycle phases for failures after an offer has been admitted. */
export type BrainFailurePhase = 'start' | 'run';

/** The adapter's explicit retry judgment consumed by TaskRunner. */
export type BrainRetryDisposition = 'retryable' | 'non-retryable';

export interface BrainExecutionFailureInput {
  phase: BrainFailurePhase;
  retry: BrainRetryDisposition;
  /** Stable operator-facing reason. Provider diagnostics may be included, but are never parsed by TaskRunner. */
  reason: string;
  /**
   * The brain's failure class, from structured brain evidence only (#869);
   * omitted means `unknown`. `resetsAt` exists only on `quota`, only when the
   * brain reported it, written as `Date#toISOString` writes it.
   */
  failure?: TaskFailure;
}

// Both public package entries are emitted as independent ESM bundles. A
// global symbol keeps failures created through `@byok-sdk/client/adapters`
// recognizable by TaskRunner loaded through `@byok-sdk/client`; `instanceof`
// would split authority across the two constructor copies.
const BRAIN_EXECUTION_FAILURE_BRAND = Symbol.for('@byok-sdk/client/BrainExecutionFailure/v1');

/**
 * The only expected post-admission failure value accepted from a brain
 * adapter. Diagnostic AgentEvents remain observability; this value alone is
 * terminal control authority.
 */
export class BrainExecutionFailure extends Error {
  readonly phase: BrainFailurePhase;
  readonly retry: BrainRetryDisposition;
  readonly failure: TaskFailure;

  constructor(input: BrainExecutionFailureInput, options?: ErrorOptions) {
    const failure = input.failure ?? UNKNOWN_FAILURE;
    if (!isBrainFailurePhase(input.phase)
      || !isBrainRetryDisposition(input.retry)
      || typeof input.reason !== 'string'
      || input.reason.length === 0
      || !isTaskFailure(failure)) {
      throw new TypeError('invalid BrainExecutionFailure input');
    }
    super(input.reason, options);
    this.name = 'BrainExecutionFailure';
    this.phase = input.phase;
    this.retry = input.retry;
    this.failure = Object.freeze({ ...failure });
    Object.defineProperty(this, BRAIN_EXECUTION_FAILURE_BRAND, { value: true });
    Object.freeze(this);
  }
}

const UNKNOWN_FAILURE: TaskFailure = Object.freeze({ class: 'unknown' });

/** A class string a brain reported, or `unknown` when it is none of the closed classes. */
export function brainFailureClassOf(value: unknown): BrainFailureClass {
  return (BRAIN_FAILURE_CLASSES as readonly unknown[]).includes(value) ? value as BrainFailureClass : 'unknown';
}

const WIRE_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The wire's strict `TaskFailureSchema`, without zod: adapter bundles carry none. */
function isTaskFailure(value: unknown): value is TaskFailure {
  if (typeof value !== 'object' || value === null) return false;
  const { class: failureClass, resetsAt, scope, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0
    && brainFailureClassOf(failureClass) === failureClass
    && (resetsAt === undefined || (failureClass === 'quota' && typeof resetsAt === 'string'
      && WIRE_DATETIME.test(resetsAt) && !Number.isNaN(Date.parse(resetsAt)) && new Date(resetsAt).toISOString() === resetsAt))
    && (scope === undefined || (failureClass === 'quota' && (BRAIN_QUOTA_SCOPES as readonly unknown[]).includes(scope)));
}

function isBrainFailurePhase(value: unknown): value is BrainFailurePhase {
  return value === 'start' || value === 'run';
}

function isBrainRetryDisposition(value: unknown): value is BrainRetryDisposition {
  return value === 'retryable' || value === 'non-retryable';
}

export function isBrainExecutionFailure(value: unknown): value is BrainExecutionFailure {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as {
    readonly [BRAIN_EXECUTION_FAILURE_BRAND]?: unknown;
    readonly phase?: unknown;
    readonly retry?: unknown;
    readonly failure?: unknown;
    readonly message?: unknown;
  };
  return candidate[BRAIN_EXECUTION_FAILURE_BRAND] === true
    && isBrainFailurePhase(candidate.phase)
    && isBrainRetryDisposition(candidate.retry)
    && isTaskFailure(candidate.failure)
    && typeof candidate.message === 'string'
    && candidate.message.length > 0;
}

export interface BrainFailureProjection {
  reason: string;
  retryable: boolean;
  failure: TaskFailure;
}

function retryableFromDisposition(disposition: BrainRetryDisposition): boolean {
  switch (disposition) {
    case 'retryable':
      return true;
    case 'non-retryable':
      return false;
  }
}

/**
 * Exhaustive wire projection for a valid typed failure. A failure from the
 * wrong phase is an invalid adapter state and must be handled as an untyped
 * contract violation by the caller.
 */
export function projectBrainExecutionFailure(failure: BrainExecutionFailure): BrainFailureProjection {
  return {
    reason: failure.message,
    retryable: retryableFromDisposition(failure.retry),
    failure: failure.failure,
  };
}

export const BRAIN_ADAPTER_CONTRACT_VIOLATION_REASON = Object.freeze({
  start: 'brain adapter contract violation during start',
  run: 'brain adapter contract violation during run',
} satisfies Record<BrainFailurePhase, string>);

/**
 * Validate an adapter boundary. Unknown values and typed failures reported
 * for the wrong phase fail closed; their source value is returned only as a
 * local diagnostic cause and never influences wire semantics.
 */
export function projectBrainBoundaryFailure(
  value: unknown,
  expectedPhase: BrainFailurePhase,
): BrainFailureProjection & { contractViolation: boolean } {
  if (isBrainExecutionFailure(value) && value.phase === expectedPhase) {
    return { ...projectBrainExecutionFailure(value), contractViolation: false };
  }
  return {
    reason: BRAIN_ADAPTER_CONTRACT_VIOLATION_REASON[expectedPhase],
    retryable: false,
    failure: UNKNOWN_FAILURE,
    contractViolation: true,
  };
}

/** A failed startup whose process tree has not yielded a disposal receipt. */
export class BrainStartupDisposalFailure extends Error {
  readonly retryDisposal: () => Promise<void>;
  constructor(retryDisposal: () => Promise<void>, options?: ErrorOptions) {
    super('brain startup failed and process ownership remains quarantined', options);
    this.name = 'BrainStartupDisposalFailure';
    this.retryDisposal = retryDisposal;
    Object.defineProperty(this, Symbol.for('@byok-sdk/client/BrainStartupDisposalFailure/v1'), { value: true });
    Object.freeze(this);
  }
}

export function isBrainStartupDisposalFailure(value: unknown): value is BrainStartupDisposalFailure {
  return typeof value === 'object' && value !== null
    && (value as Record<symbol, unknown>)[Symbol.for('@byok-sdk/client/BrainStartupDisposalFailure/v1')] === true
    && typeof (value as BrainStartupDisposalFailure).retryDisposal === 'function';
}
