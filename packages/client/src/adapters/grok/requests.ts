import type { RuntimeFailureClass } from '../../runtime-contract/types.js';
import { objectRecord as record } from '../shared-rules.js';
import type { GrokTurnOutcome } from './projection.js';

const retryTypes = new Map<string, RuntimeFailureClass>([
  ['auth', 'auth'], ['context_length', 'input_too_large'], ['rate_limited', 'rate_limited'], ['api', 'provider'],
]);

// ACP can publish the rejected prompt before a retry_state read in the same chunk.
// Retain only the structured evidence for the matching root request.
export class GrokRequests {
  constructor(private readonly persona?: string) {}
  private prompt?: { id: unknown; sessionId: unknown; retry?: RuntimeFailureClass };
  private failure?: RuntimeFailureClass | 'text';

  sent(frame: Record<string, unknown>) {
    const params = record(frame.params);
    // Grok reads the Agent's rules on session/new, never initialize or resume.
    if (this.persona !== undefined && frame.method === 'session/new' && params) {
      return { ...frame, params: { ...params, _meta: { ...record(params._meta), rules: this.persona } } };
    }
    if (frame.method === 'session/prompt') {
      this.prompt = { id: frame.id, sessionId: params?.sessionId };
      this.failure = undefined;
    }
  }

  received(frame: Record<string, unknown>) {
    const prompt = this.prompt;
    if (frame.method === '_x.ai/session_notification' && prompt) {
      const params = record(frame.params);
      const update = record(params?.update);
      if (params?.sessionId === prompt.sessionId && record(params?._meta)?.isReplay !== true
        && update?.sessionUpdate === 'retry_state' && (update.type === 'failed' || update.type === 'exhausted')) {
        prompt.retry = typeof update.error_type === 'string' ? retryTypes.get(update.error_type) : undefined;
      }
    }
    if (frame.method !== undefined || frame.id === undefined) return;
    const error = record(frame.error);
    if (!prompt || frame.id !== prompt.id) return;
    this.prompt = undefined;
    if (!error || error.code === -32000 || error.code === -32003) return;
    if (prompt.retry && prompt.retry !== 'provider') this.failure = prompt.retry;
    else if (!Number.isInteger(record(error.data)?.http_status)) this.failure = prompt.retry ?? 'text';
  }

  classify(turn: GrokTurnOutcome): GrokTurnOutcome {
    const failure = this.failure;
    this.failure = undefined;
    if (turn.kind !== 'failed' || !failure) return turn;
    return failure === 'text' ? { ...turn, fromText: true } : { ...turn, failure };
  }
}
