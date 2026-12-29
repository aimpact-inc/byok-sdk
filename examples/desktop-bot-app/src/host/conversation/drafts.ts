import type { AttemptId } from '@byok-sdk/kernel';
import type { BotsHost } from '../bots/contract.ts';
import { draftWithoutNextPrompt } from './next-prompt.ts';
import type { Draft } from './view.ts';

/** A draft at a moment. The Bot can begin its text again, and then the `revision` is another one. */
export interface DraftNews {
  readonly draft: Draft;
  /** `null` for a draft that failed before it had a text. */
  readonly revision: number | null;
}

/**
 * Follows what an attempt writes until the message is there, and returns how to stop. `emit` gets the whole text each
 * time, without the line of next messages that the Bot may be writing, and `null` when there is no draft any more. It
 * hears nothing after the stop. A draft that cannot be read stays as `failed`, so the window shows it.
 */
export function watchDraft(host: Pick<BotsHost, 'tenant' | 'app'>, attempt: AttemptId, emit: (news: DraftNews | null) => void): () => void {
  const stop = new AbortController();
  let text = '';
  let revision: number | null = null;
  const tell = (state: Draft['state'], error?: string): void => {
    if (stop.signal.aborted) return;
    emit({ revision, draft: { text: draftWithoutNextPrompt(text), state, ...(error === undefined ? {} : { error }) } });
  };
  const follow = async (): Promise<void> => {
    for await (const event of host.app.messageDraft(host.tenant, attempt, { signal: stop.signal })) {
      if (event.kind === 'ended' || event.kind === 'discarded') break;
      const before = event.revision === revision ? text : '';
      revision = event.revision;
      text = event.kind === 'append' ? before + event.text : before;
      tell(event.kind === 'append' ? 'open' : event.kind);
    }
    if (!stop.signal.aborted) emit(null);
  };
  follow().catch((error: unknown) => tell('failed', error instanceof Error ? error.message : String(error)));
  return () => stop.abort();
}
