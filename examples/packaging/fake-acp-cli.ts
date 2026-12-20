// Stands in for the OpenCode and Antigravity CLIs. The compiled Host fixture runs it in its own
// executable, so a run needs no Node beside the Host. It answers the ACP requests that OAR sends.
import { createInterface } from 'node:readline';

/** A release that both CLIs' version rules accept. */
const VERSION = '2.3.0';
const SESSION_ID = '01234567-89ab-cdef-0123-456789abcdef';
export const FAKE_CLI_MODEL = 'fixture/model';
export const FAKE_CLI_REPLY = 'compiled host runtime reply';

/** Resolves `false` for arguments that no CLI gets. */
export async function runFakeAcpCli(args: readonly string[]): Promise<boolean> {
  if (args[0] === '--version') { console.log(VERSION); return true; }
  // Antigravity's cleanup of the conversation that its model read opened.
  if (args[0] === 'conversations') return true;
  if (args[0] !== 'acp') return false;
  const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const configOptions = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: FAKE_CLI_MODEL,
    options: [{ value: FAKE_CLI_MODEL, name: FAKE_CLI_MODEL }] }];
  const results: Record<string, object> = {
    initialize: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} },
      promptCapabilities: {}, mcpCapabilities: { http: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } },
    'session/new': { sessionId: SESSION_ID, configOptions },
    'session/set_config_option': { configOptions },
    'session/prompt': { stopReason: 'end_turn' },
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line) as { id?: number | string; method: string };
    if (id === undefined) continue;
    if (method === 'session/prompt') send({ method: 'session/update', params: { sessionId: SESSION_ID,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: FAKE_CLI_REPLY } } } });
    send({ id, result: results[method] ?? {} });
  }
  return true;
}
