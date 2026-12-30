import { record } from '../shared-rules.js';
import {
  type NativeInteractionChannel,
  NativeInteractionError,
  type NativeInteractionHostOptions,
  type NativeInteractionIdentity,
  type NativeQuestion,
} from '@byok-sdk/runtime';
import { NativeInteractionController } from '@byok-sdk/runtime/internal';
import { snapshotPlainData } from '@byok-sdk/runtime/internal';

export interface CodexNativeReply {
  respond(value: Record<string, unknown>, freeTextAnswers?: ReadonlyMap<string, string>): Promise<void>;
  reject(code: number, message: string): Promise<void>;
  cancelled(): void;
}
const key = (id: string | number) => JSON.stringify([typeof id, id]);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
/** The refusal in the schema of each approval request (`ServerRequest` of the app-server protocol), so Codex goes on with the turn. */
export function codexApprovalRefusal(method: string): Record<string, unknown> | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': return { decision: 'decline' };
    case 'item/permissions/requestApproval': return { permissions: {} };
    case 'mcpServer/elicitation/request': return { action: 'decline' };
    default: return undefined;
  }
}
/**
 * Qualified against Codex rust-v0.160.0. Relays structured user input only:
 * the user's own Codex rules decide tool permission, and what Codex would ask
 * is refused. Not an MCP elicitation or dynamic-tool bridge.
 */
export class CodexNativeInteractions {
  readonly channel: NativeInteractionChannel;
  private readonly controller: NativeInteractionController;
  private ended = false;
  private accepting = false;
  private activeTurn: string | undefined;
  private readonly seen = new Set<string>();
  private readonly maxRequests: number;
  private readonly requests = new Map<string, { requestId: string; turnId: string; reply: CodexNativeReply }>();
  constructor(private readonly sessionRef: () => string, options: NativeInteractionHostOptions, onFatal: () => void) {
    this.maxRequests = options.maxRequests ?? 4096;
    this.controller = new NativeInteractionController({ ...options, onFatal });
    this.channel = this.controller.channel;
  }
  receive(id: string | number, method: string, raw: Record<string, unknown>, reply: CodexNativeReply): void {
    if (this.ended || !this.accepting) throw new NativeInteractionError('closed', 'native interaction turn is not accepting requests');
    if (!(text(id) || (typeof id === 'number' && Number.isSafeInteger(id)))) throw new NativeInteractionError('invalid_request', 'invalid native RPC request ID');
    const wireKey = key(id);
    if (this.seen.has(wireKey)) throw new NativeInteractionError('duplicate_request', 'native RPC request ID already used');
    if (this.seen.size >= this.maxRequests) throw new NativeInteractionError('capacity', 'native RPC lifetime request bound exceeded');
    this.seen.add(wireKey);
    if (method !== 'item/tool/requestUserInput') {
      const refusal = codexApprovalRefusal(method);
      void (refusal === undefined ? reply.reject(-32601, 'unsupported native interaction') : reply.respond(refusal)).catch(() => {});
      return;
    }
    // Native frames are untrusted data; never expose mutable transport-owned objects to a Host.
    let params: Record<string, unknown>;
    try {
      params = snapshotPlainData(raw, { maxDepth: 8 }) as Record<string, unknown>;
      if (Buffer.byteLength(JSON.stringify(params)) > 64 * 1024 || !record(params)
        || params.threadId !== this.sessionRef() || !text(params.turnId) || params.turnId !== this.activeTurn || !text(params.itemId)) throw new Error('invalid native identity');
    } catch {
      void reply.reject(-32602, 'invalid native interaction identity or payload').catch(() => {});
      return;
    }
    const native: NativeInteractionIdentity = { id, method, sessionRef: params.threadId as string, turnId: params.turnId as string, itemId: params.itemId as string };
    const forget = () => this.requests.delete(wireKey);
    let questions: readonly NativeQuestion[];
    try { questions = parseQuestions(params.questions); }
    catch { void reply.reject(-32602, 'invalid native questions').catch(() => {}); return; }
    const request = this.controller.open({ kind: 'question', native, questions }, {
      respond: async response => {
        try {
        if (response.kind === 'question') {
          // Provider question IDs and option labels remain keys/values; no steer or synthetic prompt.
          const answers: Record<string, { answers: string[] }> = Object.create(null);
          const freeTextAnswers = new Map<string, string>();
          for (const answer of response.answers) {
            answers[answer.questionId] = { answers: [...answer.selectedOptionIds, ...(answer.text ? [answer.text] : [])] };
            if (answer.text) freeTextAnswers.set(answer.questionId, answer.text);
          }
          await reply.respond({ answers }, freeTextAnswers);
        }
        } finally { forget(); }
      },
      cancel: async () => {
        try {
        // User-input has no cancel-result variant. Reject its RPC rather than forge an empty answer.
        await reply.reject(-32000, 'native user input cancelled');
        } finally { forget(); }
      },
    });
    this.requests.set(wireKey, { requestId: request.requestId, turnId: params.turnId as string, reply });
  }
  beginTurn(): void {
    if (this.ended) throw new NativeInteractionError('closed', 'native interaction process generation is closed');
    this.accepting = true;
    this.activeTurn = undefined;
  }
  notification(method: string, params: Record<string, unknown>): void {
    if (this.ended || params.threadId !== this.sessionRef()) return;
    if (method === 'turn/started' && this.accepting && record(params.turn) && text(params.turn.id)) this.activeTurn = params.turn.id;
    if (method === 'serverRequest/resolved' && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) {
      const wireKey = key(params.requestId); const pending = this.requests.get(wireKey);
      if (pending) { this.requests.delete(wireKey); this.controller.withdraw(pending.requestId, 'provider-cancelled'); pending.reply.cancelled(); }
    }
    if (method === 'turn/completed' && record(params.turn) && params.turn.id === this.activeTurn) { this.activeTurn = undefined; this.accepting = false; }
    if ((method === 'turn/completed' || method === 'turn/started') && record(params.turn) && text(params.turn.id)) {
      for (const [wireKey, pending] of this.requests) if (method === 'turn/completed' ? pending.turnId === params.turn.id : pending.turnId !== params.turn.id) {
        this.requests.delete(wireKey); this.controller.withdraw(pending.requestId, 'turn-ended'); pending.reply.cancelled();
      }
    }
  }
  interrupt(): void {
    this.accepting = false;
    this.activeTurn = undefined;
    for (const pending of this.requests.values()) { this.controller.withdraw(pending.requestId, 'interrupted'); pending.reply.cancelled(); }
    this.requests.clear();
  }
  close(reason: 'closed' | 'process-exited' = 'closed'): void {
    this.ended = true;
    this.accepting = false;
    this.controller.close(reason);
    for (const pending of this.requests.values()) { try { pending.reply.cancelled(); } catch { /* terminal record budget may already be exhausted */ } }
    this.requests.clear();
  }
}
function parseQuestions(value: unknown): readonly NativeQuestion[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) throw new Error('invalid questions');
  return value.map(q => {
    if (!record(q) || !text(q.id) || !text(q.question) || typeof q.header !== 'string' || typeof q.isOther !== 'boolean' || typeof q.isSecret !== 'boolean'
      || (q.options !== null && !Array.isArray(q.options))) throw new Error('invalid question');
    const options = (q.options ?? []).map((option: unknown) => {
      if (!record(option) || !text(option.label) || typeof option.description !== 'string') throw new Error('invalid option');
      return { id: option.label, label: option.label, description: option.description };
    });
    return { id: q.id, prompt: q.question, ...(q.header ? { header: q.header } : {}), options, multiple: false, allowText: q.isOther || q.options === null, secret: q.isSecret };
  });
}
