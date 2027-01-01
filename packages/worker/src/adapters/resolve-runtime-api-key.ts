import { validateHeaderValue } from 'node:http';
import { BrainExecutionFailure } from '@byok-sdk/brain/internal';

type BrainWithHostCredential = 'claude' | 'dsh' | 'agy';
type BrainKeySource = BrainWithHostCredential | `Claude ${'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN'}`;
const MIN_BRAIN_KEY_LENGTH = 20;

export function requireBrainApiKey(key: unknown, source: BrainKeySource): string {
  if (typeof key !== 'string' || key.length < MIN_BRAIN_KEY_LENGTH || key.trim() === '' || /[\0\r\n]/u.test(key)) {
    throw new BrainExecutionFailure({
      phase: 'start', retry: 'non-retryable', failure: { class: 'auth' },
      reason: `${source} provider API key must contain at least ${MIN_BRAIN_KEY_LENGTH} characters and cannot be all whitespace or contain NUL or line breaks`,
    });
  }
  if (key.trim() !== key) {
    throw new BrainExecutionFailure({
      phase: 'start', retry: 'non-retryable', failure: { class: 'auth' },
      reason: `${source} provider API key cannot contain leading or trailing whitespace`,
    });
  }
  return key;
}

function resolutionFailed(brain: BrainWithHostCredential): BrainExecutionFailure {
  return new BrainExecutionFailure({
    phase: 'start', retry: 'non-retryable', failure: { class: 'auth' },
    reason: `${brain} provider API key resolution failed`,
  });
}

/** Resolve one spawn's credential. Host exceptions and cancellation reasons can contain secrets. */
export async function resolveBrainApiKey(brain: BrainWithHostCredential, resolveKey: () => Promise<string>, signal?: AbortSignal): Promise<string> {
  const cancelled = () => new Error(`${brain} start was cancelled`);
  if (signal?.aborted) throw cancelled();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(cancelled());
  signal?.addEventListener('abort', abort, { once: true });
  let resolved: unknown;
  try {
    resolved = await Promise.race([stopped.promise, Promise.resolve().then(() => {
      if (signal?.aborted) throw cancelled();
      return resolveKey();
    })]);
  } catch {
    if (signal?.aborted) throw cancelled();
    throw resolutionFailed(brain);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  if (signal?.aborted) throw cancelled();
  const key = requireBrainApiKey(resolved, brain);
  if (brain === 'agy') {
    try { validateHeaderValue('x-goog-api-key', key); } catch { throw resolutionFailed(brain); }
  }
  return key;
}
