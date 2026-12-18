import type { ByokServer } from '@byok-sdk/server';
import type { ExecutionTemplate } from '@byok-sdk/server/execution-core';
import { draftWithoutNextPrompt } from './next-prompt.ts';
import type { Draft, DraftUpdate } from './view.ts';

export interface DraftTarget {
  readonly botId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly taskId: string;
  readonly deviceId: string;
  readonly agentRef: ExecutionTemplate['payload']['agentRef'];
}

/**
 * Follows `tasks.messageDraft` for running Turns. A draft is display only, read without the next-message marker it may be
 * writing (`draftWithoutNextPrompt`): it lives in memory, a new revision replaces
 * it, and it disappears when the stream ends or the Turn is no longer followed. A stream that throws keeps its error as
 * the draft's state, so the renderer shows it instead of a silent stop.
 */
export class DraftFollowers {
  readonly #server: Pick<ByokServer, 'tasks'>;
  readonly #changed: () => void;
  readonly #onDraft?: (draft: DraftUpdate) => void;
  readonly #drafts = new Map<string, Draft & { revision?: number }>();
  readonly #running = new Map<string, AbortController>();
  /** The running Turns each shown conversation follows, by thread id: the centre's `main` and a right-panel thread. */
  readonly #followed = new Map<string, ReadonlySet<string>>();

  constructor(server: Pick<ByokServer, 'tasks'>, changed: () => void, onDraft?: (draft: DraftUpdate) => void) {
    this.#server = server;
    this.#changed = changed;
    this.#onDraft = onDraft;
  }

  /**
   * Thread `threadId` was read with `targets` as its running Turns: follows them, stops what that thread followed before
   * and no longer runs, and keeps what other threads follow. The desktop shows two conversations at once (the Bot's
   * `main` and a thread in the right panel), each read on its own, so one read never stops the other's drafts. A
   * thread's streams end with its Turns, so a thread no longer shown follows nothing once its work ends.
   */
  follow(threadId: string, targets: readonly DraftTarget[]): void {
    if (targets.length === 0) this.#followed.delete(threadId);
    else this.#followed.set(threadId, new Set(targets.map(target => target.turnId)));
    const wanted = new Set([...this.#followed.values()].flatMap(turns => [...turns]));
    for (const [turnId, abort] of this.#running) {
      if (wanted.has(turnId)) continue;
      abort.abort();
      this.#running.delete(turnId);
      this.#drafts.delete(turnId);
    }
    for (const target of targets) if (!this.#running.has(target.turnId)) this.#start(target);
  }

  drafts(): ReadonlyMap<string, Draft> {
    return new Map([...this.#drafts].map(([turnId, { text, state, error }]) => [turnId, {
      text: draftWithoutNextPrompt(text), state, ...(error === undefined ? {} : { error }),
    }]));
  }

  close(): void {
    for (const abort of this.#running.values()) abort.abort();
    this.#running.clear();
    this.#followed.clear();
    this.#drafts.clear();
  }

  #start(target: DraftTarget): void {
    const abort = new AbortController();
    this.#running.set(target.turnId, abort);
    const set = (draft: Draft | undefined, revision?: number) => {
      if (abort.signal.aborted) return;
      if (draft) this.#drafts.set(target.turnId, { ...draft, revision });
      else this.#drafts.delete(target.turnId);
      this.#changed();
      if (draft && revision !== undefined) this.#onDraft?.({ botId: target.botId, threadId: target.threadId,
        turnId: target.turnId, revision, draft: { ...draft, text: draftWithoutNextPrompt(draft.text) } });
    };
    void (async () => {
      try {
        for await (const event of this.#server.tasks.messageDraft(target.taskId, target.deviceId, target.agentRef, { signal: abort.signal })) {
          const prior = this.#drafts.get(target.turnId);
          if (event.kind === 'append') {
            set({ state: 'open', text: prior?.revision === event.revision ? prior.text + event.text : event.text }, event.revision);
          } else if (event.kind === 'overflow' || event.kind === 'gap') {
            set({ state: event.kind, text: prior?.revision === event.revision ? prior.text : '' }, event.revision);
          } else {
            set(undefined);
          }
        }
      } catch (error) {
        set({ state: 'failed', text: this.#drafts.get(target.turnId)?.text ?? '', error: error instanceof Error ? error.message : String(error) });
      }
    })();
  }
}
