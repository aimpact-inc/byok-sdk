import type * as OarErrors from '../runtime/acp-session-runtime.js';
import { RuntimeExecutionFailure, isRuntimeExecutionFailure, runtimeFailureClassOf, type RuntimeExecutionFailureInput } from '../runtime-failure.js';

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
  readonly SessionNotFoundError: abstract new (...args: never[]) => OarErrors.SessionNotFoundError;
  readonly SessionUnavailableError: abstract new (...args: never[]) => OarErrors.SessionUnavailableError;
  readonly UnsupportedOptionError: abstract new (...args: never[]) => OarErrors.UnsupportedOptionError;
  readonly ModelConfirmationError: abstract new (...args: never[]) => OarErrors.ModelConfirmationError;
  readonly RuntimeFailureError: abstract new (...args: never[]) => OarErrors.RuntimeFailureError;
}

export function oarStartClassifier(classes: OarStartErrorClasses): RuntimeStartClassifier {
  return (error) => {
    if (error instanceof classes.UnsupportedOptionError
      && (error.option === 'effort' || error.option === 'serviceTier' || error.option === 'serviceTierFallback')) {
      return { retry: 'non-retryable', failure: { class: 'invalid_request' } };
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
