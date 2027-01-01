import type { AgentEvent } from '@byok-sdk/wire';
import { BrainExecutionFailure } from '@byok-sdk/brain/internal';
import type { SessionEvidence } from '@byok-sdk/brain';
import type { BrainAdapterDescriptor, DriverSession as Session } from '@byok-sdk/brain/internal';

/**
 * The optional `Session` members that the adapter descriptor declares, bound
 * once when the session started. The daemon reads these and never
 * `session.<member>?.()`, so a Host wrapper that drops a declared member
 * cannot pass for an adapter without the capability.
 */
export interface DeclaredSessionMembers {
  /** Bound exactly when the descriptor declares `progressMessageBoundary: 'session'`. */
  readonly progressStartsMessage?: (event: Extract<AgentEvent, { type: 'progress' }>) => boolean;
  /**
   * Bound exactly when the descriptor declares `trajectoryEvidence`.
   * `'missing'`: the session has no `evidence()`, so its execution record is
   * `unknown` (`evidence_missing`).
   */
  readonly evidence?: (() => SessionEvidence) | 'missing';
}

/**
 * Binds the members `descriptor` declares on a started `session`. Throws a
 * non-retryable start failure when the descriptor declares
 * `progressMessageBoundary: 'session'` and the session has no
 * `progressStartsMessage()`; the caller still owns and closes the session.
 */
export function bindDeclaredSessionMembers(descriptor: BrainAdapterDescriptor, session: Session): DeclaredSessionMembers {
  let progressStartsMessage: DeclaredSessionMembers['progressStartsMessage'];
  if (descriptor.progressMessageBoundary === 'session') {
    if (typeof session.progressStartsMessage !== 'function') {
      throw new BrainExecutionFailure({
        phase: 'start',
        retry: 'non-retryable',
        reason: `brain_session_incomplete: brain "${descriptor.id}" declares progressMessageBoundary "session" but its Session has no progressStartsMessage()`,
      });
    }
    progressStartsMessage = session.progressStartsMessage.bind(session);
  }
  let evidence: DeclaredSessionMembers['evidence'];
  if (descriptor.trajectoryEvidence === 'event-stream') {
    evidence = typeof session.evidence === 'function' ? session.evidence.bind(session) : 'missing';
  }
  return Object.freeze({
    ...(progressStartsMessage === undefined ? {} : { progressStartsMessage }),
    ...(evidence === undefined ? {} : { evidence }),
  });
}
