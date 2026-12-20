import { methods } from '@agentclientprotocol/sdk';

export const beforeOutput = 'byok.dev/beforeOutput';
const activity = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);
const childUpdate = 'opencode/session/child_update';
const afterAnswer = 'byok.dev/afterPromptAnswer';

// One relay owns a single isolated ACP connection. Notification callbacks can run
// before the promise for an earlier response settles, so observe decoded wire order.
export function openCodePromptOrder() {
  const prompts = new Map();
  const activeOutput = new Set();
  return {
    outgoing(frame) {
      if (frame.method === methods.agent.session.prompt && 'id' in frame && typeof frame.params?.sessionId === 'string') {
        const { sessionId } = frame.params;
        if (![...prompts.values()].includes(sessionId)) activeOutput.delete(sessionId);
        prompts.set(frame.id, sessionId);
      }
    },
    incoming(frame) {
      if ('id' in frame && !('method' in frame)) {
        const root = prompts.get(frame.id);
        prompts.delete(frame.id);
        const data = frame.error?.data;
        // An RPC error can overtake earlier notifications inside the ACP SDK.
        // Only this connection can attest that its prompt had no prior output.
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          return { ...frame, error: { ...frame.error, data: {
            ...data, [beforeOutput]: root !== undefined && !activeOutput.has(root),
          } } };
        }
      }
      if (frame.method === methods.client.session.update || frame.method === childUpdate) {
        const root = frame.method === childUpdate ? frame.params?.rootSessionId : frame.params?.sessionId;
        if (activity.has(frame.params?.update?.sessionUpdate) && [...prompts.values()].includes(root)) activeOutput.add(root);
      }
      if (frame.method !== childUpdate || 'id' in frame || frame.params?.type !== 'update') return frame;
      const params = frame.params;
      const active = [...prompts.values()].includes(params.rootSessionId);
      if (active && !Object.hasOwn(params._meta ?? {}, afterAnswer)) return frame;
      // This fact belongs to the relay, even if the runtime supplied a similarly named field.
      return { ...frame, params: { ...params, _meta: { ...params._meta, [afterAnswer]: !active } } };
    },
  };
}

export function isLateChild(record) {
  return record.kind === 'frame' && record.body.type === childUpdate
    && record.body.native?.type === 'update' && record.body.native._meta?.[afterAnswer] === true;
}
