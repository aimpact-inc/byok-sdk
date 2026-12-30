import { describe, expect, it } from 'vitest';
import { AGENT_MESSAGE_TOOLS, handleAgentMessageToolCall } from '../bin/agent-message-mcp-server.js';
import { parseAgentMessagePublishParams } from '../../../device/src/daemon/control-protocol.js';
import { AGENT_MESSAGE_TOOL_NAME } from '@byok-sdk/runtime/internal';

// The offer's message contract fixes the content type. Offering the model a choice the offer refuses made
// runtimes send a refused reply first (pi picked text/plain on a text/markdown Bot Turn).
const call = (args: Record<string, unknown>) => ({ name: AGENT_MESSAGE_TOOL_NAME, arguments: args, signal: new AbortController().signal, progress: () => {} });

describe('send_agent_message takes only a body', () => {
  it('advertises no contentType', () => {
    expect(Object.keys((AGENT_MESSAGE_TOOLS[0]!.inputSchema as { properties: object }).properties)).toEqual(['body']);
  });

  it('publishes the body alone and refuses any other key', async () => {
    const published: unknown[] = [];
    const deps = { publish: async (input: { body: string }) => { published.push(input); return { messageId: 'm1', state: 'pending' }; } };
    await handleAgentMessageToolCall(call({ body: 'hi' }), deps);
    expect(published).toEqual([{ body: 'hi' }]);
    await expect(handleAgentMessageToolCall(call({ body: 'hi', contentType: 'text/plain' }), deps))
      .rejects.toMatchObject({ code: -32602 });
    expect(published).toHaveLength(1);
  });

  it('the control request carries no contentType either', () => {
    const contextToken = 'a'.repeat(64);
    expect(parseAgentMessagePublishParams({ contextToken, body: 'hi' })).toEqual({ contextToken, body: 'hi' });
    expect(parseAgentMessagePublishParams({ contextToken, body: 'hi', contentType: 'text/markdown' })).toBeUndefined();
  });
});
