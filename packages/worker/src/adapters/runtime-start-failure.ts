import {
  BrainExecutionFailure,
  type BrainExecutionFailureInput,
  isBrainExecutionFailure,
  brainFailureClassOf,
} from '@byok-sdk/brain/internal';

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

/** The open failed because the brain refused the login (`auth`) or the model (`model_unavailable`). */
export interface OarRuntimeFailureError extends Error {
  readonly name: 'RuntimeFailureError';
  readonly failure: string;
}

/** The brain refused a session option at open. On `cwd` it is OAR's `ResumeCwdError`, told apart by `reason`. */
export interface OarUnsupportedOptionError extends Error {
  readonly name: string;
  readonly option: string;
  readonly reason?: unknown;
}

/** Paths stay out: the reason reaches the Host in `task.fail`. */
const RESUME_ELSEWHERE_REASON = 'the session was saved in a different directory and this brain resumes it only there';

/** The open could not confirm the requested model from the brain's readback. */
export interface OarModelConfirmationError extends Error {
  readonly name: 'ModelConfirmationError';
  readonly requested: string;
  readonly reported: string | null;
  readonly catalogSelectorIds?: readonly string[];
}

/** A brain's own error types, mapped before the untyped fallback; `undefined` leaves the error untyped. */
export type BrainStartClassifier = (error: unknown) => Omit<BrainExecutionFailureInput, 'phase' | 'reason'> & { readonly reason?: string } | undefined;

/** The one start-failure table: typed failures keep their axes, then the brain classifier, then the owned-process exit decides. */
export function brainStartFailure(error: unknown, context: { readonly classify?: BrainStartClassifier; readonly exitedOnItsOwn: boolean; readonly brain: string }): BrainExecutionFailure {
  const { classify, exitedOnItsOwn, brain } = context;
  if (isBrainExecutionFailure(error)) {
    return new BrainExecutionFailure({ phase: 'start', retry: error.retry, failure: error.failure, reason: error.message }, { cause: error });
  }
  const reason = error instanceof Error ? error.message : `${brain} open failed`;
  const classified = classify?.(error);
  if (classified) return new BrainExecutionFailure({ phase: 'start', reason, ...classified }, { cause: error });
  return new BrainExecutionFailure({ phase: 'start', retry: 'retryable', reason, failure: { class: exitedOnItsOwn ? 'brain_exited' : 'unknown' } }, { cause: error });
}

export interface OarStartErrorClasses {
  readonly SessionNotFoundError: abstract new (...args: never[]) => OarSessionNotFoundError;
  readonly SessionUnavailableError: abstract new (...args: never[]) => OarSessionUnavailableError;
  readonly UnsupportedOptionError: abstract new (...args: never[]) => OarUnsupportedOptionError;
  readonly ModelConfirmationError: abstract new (...args: never[]) => OarModelConfirmationError;
  readonly RuntimeFailureError: abstract new (...args: never[]) => OarRuntimeFailureError;
}

export function oarStartClassifier(classes: OarStartErrorClasses): BrainStartClassifier {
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
      const failureClass = oarFailureClass(error.failure);
      // A brain exit at open is transient whether OAR types it or the owned process reports it.
      return { retry: failureClass === 'brain_exited' ? 'retryable' : 'non-retryable', failure: { class: failureClass } };
    }
    return undefined;
  };
}

/** OAR owns the failure vocabulary up to the adapter boundary. */
export function oarFailureClass(value: unknown) {
  return value === 'runtime_exited' ? 'brain_exited' : brainFailureClassOf(value);
}
