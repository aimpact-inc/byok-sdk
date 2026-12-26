import { randomUUID } from 'node:crypto';
import type { CredentialRedactor } from '../../runtime/credential-redactor.js';
import { asRecord, type JsonRecord } from '../../runtime/json-record.js';
import type { RawCodexSession } from './npm-driver.js';

/**
 * OAR records input before emitting the RPC. Keep protected text on the host,
 * keyed by the same input UUID OAR sends as clientUserMessageId.
 */
export function createCodexRelayInputs(redactor: CredentialRedactor) {
  const pending = new Map<string, string | undefined>();

  const protect = (send: RawCodexSession['prompt']): RawCodexSession['prompt'] => async (text, options) => {
    const safe = redactor.redact(text);
    if (safe === text && options?.inputId === undefined) return send(text, options);

    // Reserve caller-supplied IDs even for clear text. Two simultaneous
    // controls with the same ID must never pick up each other's text.
    const inputId = options?.inputId ?? randomUUID();
    if (pending.has(inputId)) throw new Error('Codex input ID already in flight');
    pending.set(inputId, safe === text ? undefined : text);
    try {
      return await send(safe, { ...options, inputId });
    } finally {
      pending.delete(inputId);
    }
  };

  return {
    protect(session: RawCodexSession): RawCodexSession {
      return { ...session, prompt: protect(session.prompt), steer: protect(session.steer) };
    },
    restore(params: JsonRecord): void {
      const id = params.clientUserMessageId;
      if (typeof id !== 'string') return;
      const text = pending.get(id);
      if (text === undefined) return;
      const input = params.input;
      if (!Array.isArray(input) || asRecord(input[0])?.type !== 'text') {
        throw new Error('Missing text in Codex input');
      }
      params.input = [{ ...input[0], text }, ...input.slice(1)];
    },
  };
}
