import { BrainExecutionFailure } from '@byok-sdk/brain/internal';
import type { BrainInputImage } from '@byok-sdk/brain';

export function requireImageInput(images: readonly BrainInputImage[] | undefined, supported: boolean): void {
  if (images?.length && !supported) {
    throw new BrainExecutionFailure({ phase: 'start', retry: 'non-retryable',
      reason: 'opened session does not support image input', failure: { class: 'invalid_request' } });
  }
}
