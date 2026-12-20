import { methods } from '@agentclientprotocol/sdk';

const childUpdate = 'opencode/session/child_update';
const afterAnswer = 'byok.dev/afterPromptAnswer';

// One relay owns a single isolated ACP connection. Notification callbacks can run
// before the promise for an earlier response settles, so observe decoded wire order.
export function openCodePromptOrder() {
  const prompts = new Map();
  return {
    outgoing(frame) {
      if (frame.method === methods.agent.session.prompt && 'id' in frame && typeof frame.params?.sessionId === 'string') {
        prompts.set(frame.id, frame.params.sessionId);
      }
    },
    incoming(frame) {
      if ('id' in frame && !('method' in frame)) prompts.delete(frame.id);
      if (frame.method !== childUpdate || 'id' in frame || frame.params?.type !== 'update') return frame;
      const params = frame.params;
      const active = [...prompts.values()].includes(params.rootSessionId);
      if (active && !Object.hasOwn(params._meta ?? {}, afterAnswer)) return frame;
      // This fact belongs to the relay, even if the runtime supplied a similarly named field.
      return { ...frame, params: { ...params, _meta: { ...params._meta, [afterAnswer]: !active } } };
    },
  };
}

function isLate(record) {
  return record.kind === 'frame' && record.body.type === childUpdate
    && record.body.native?.type === 'update' && record.body.native._meta?.[afterAnswer] === true;
}

// OAR elides native payloads after live delivery but preserves sequence numbers and event kinds.
// Index only late sequence numbers, including when no BYOK consumer is currently subscribed.
const lateSequences = new WeakMap();
export function indexOpenCodeChildOrder(session) {
  const late = new Set();
  lateSequences.set(session, late);
  session.rawEvents(record => {
    if (isLate(record)) late.add(record.seq);
  }, { sessionId: session.id, afterSeq: -1 });
}

/** Preserve the redacted native evidence but never project late output into a BYOK turn. */
export function openCodeRecord(record, session) {
  if (record.kind !== 'frame' || record.body.type !== childUpdate) return record;
  const late = record.body.elided ? lateSequences.get(session)?.has(record.seq) : isLate(record);
  if (!late) return record;
  return { ...record, body: { ...record.body, type: childUpdate + '/after_answer', events: [] } };
}
