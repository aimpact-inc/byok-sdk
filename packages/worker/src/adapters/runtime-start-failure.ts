import {
  RuntimeExecutionFailure,
  type RuntimeExecutionFailureInput,
  isRuntimeExecutionFailure,
  runtimeFailureClassOf,
} from '@byok-sdk/runtime/internal';

/** A resume of a missing native session: OAR's typed error, never matched by name or message. */
export interface OarSessionNotFoundError extends Error {
  readonly name: 'SessionNotFoundError';
  readonly sessionId: string;
  readonly cause: { readonly method: string; readonly native: Readonly<Record<string, unknown>> };
}

export interface OarSessionUnavailableError extends Error {
  readonly name: 'SessionUnavailableError';
  readonly sessionId: string;
  readonly reason: 'archived' | 'in_use';
  readonly cause: { readonly method: string; readonly native: Readonly<Record<string, unknown>> };
}

/** The open failed because the runtime refused the login (`auth`) or the model (`model_unavailable`). */
export interface OarRuntimeFailureError extends Error {
  readonly name: 'RuntimeFailureError';
  readonly failure: string;
}

/** The runtime refused a session option at open. On `cwd` it is OAR's `ResumeCwdError`, told apart by `reason`. */
export interface OarUnsupportedOptionError extends Error {
  readonly name: string;
  readonly option: string;
  readonly reason?: unknown;
}

/** Paths stay out: the reason reaches the Host in `task.fail`. */
const RESUME_ELSEWHERE_REASON = 'the session was saved in a different directory and this runtime resumes it only there';

/** The open could not confirm the requested model from the runtime's readback. */
export interface OarModelConfirmationError extends Error {
  readonly name: 'ModelConfirmationError';
  readonly requested: string;
  readonly reported: string | null;
  readonly catalogSelectorIds?: readonly string[];
}

/** A runtime's own error types, mapped before the untyped fallback; `undefined` leaves the error untyped. */
export type RuntimeStartClassifier = (error: unknown) => Omit<RuntimeExecutionFailureInput, 'phase' | 'reason'> & { readonly reason?: string } | undefined;

/** The one start-failure table: typed failures keep their axes, then the runtime classifier, then the owned-process exit decides. */
export function runtimeStartFailure(error: unknown, context: { readonly classify?: RuntimeStartClassifier; readonly exitedOnItsOwn: boolean; readonly runtime: string }): RuntimeExecutionFailure {
  const { classify, exitedOnItsOwn, runtime } = context;
  if (isRuntimeExecutionFailure(error)) {
    return new RuntimeExecutionFailure({ phase: 'start', retry: error.retry, failure: error.failure, reason: error.message }, { cause: error });
  }
  const reason = error instanceof Error ? error.message : `${runtime} open failed`;
  const classified = classify?.(error);
  if (classified) return new RuntimeExecutionFailure({ phase: 'start', reason, ...classified }, { cause: error });
  return new RuntimeExecutionFailure({ phase: 'start', retry: 'retryable', reason, failure: { class: exitedOnItsOwn ? 'runtime_exited' : 'unknown' } }, { cause: error });
}

export interface OarStartErrorClasses {
  readonly SessionNotFoundError: abstract new (...args: never[]) => OarSessionNotFoundError;
  readonly SessionUnavailableError: abstract new (...args: never[]) => OarSessionUnavailableError;
  readonly UnsupportedOptionError: abstract new (...args: never[]) => OarUnsupportedOptionError;
  readonly ModelConfirmationError: abstract new (...args: never[]) => OarModelConfirmationError;
  readonly RuntimeFailureError: abstract new (...args: never[]) => OarRuntimeFailureError;
}

export function oarStartClassifier(classes: OarStartErrorClasses): RuntimeStartClassifier {
  return (error) => {
    if (error instanceof classes.UnsupportedOptionError
      && (error.option === 'effort' || error.option === 'serviceTier' || error.option === 'serviceTierFallback')) {
      return { retry: 'non-retryable', failure: { class: 'invalid_request' } };
    }
    if (error instanceof classes.UnsupportedOptionError && error.option === 'cwd' && error.reason === 'other_cwd') {
      return { retry: 'non-retryable', failure: { class: 'invalid_request' }, reason: RESUME_ELSEWHERE_REASON };
    }
    if (error instanceof classes.ModelConfirmationError) {
      return { retry: 'non-retryable', failure: { class: 'model_unavailable' }, reason: 'model_rejected' };
    }
    if (error instanceof classes.SessionNotFoundError || error instanceof classes.UnsupportedOptionError || error instanceof classes.SessionUnavailableError) {
      const retryable = error instanceof classes.SessionUnavailableError && error.reason === 'in_use';
      return { retry: retryable ? 'retryable' : 'non-retryable' };
    }
    if (error instanceof classes.RuntimeFailureError) {
      const failureClass = runtimeFailureClassOf(error.failure);
      // A runtime exit at open is transient whether OAR types it or the owned process reports it.
      return { retry: failureClass === 'runtime_exited' ? 'retryable' : 'non-retryable', failure: { class: failureClass } };
    }
    return undefined;
  };
}
