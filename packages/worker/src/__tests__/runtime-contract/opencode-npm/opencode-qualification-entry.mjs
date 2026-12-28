#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { runOpenCode } from '../../../adapters/opencode/relay.mjs';

const { BYOK_OC_BIN: command, BYOK_OC_TEST_RECEIPT: receipt } = process.env;
delete process.env.BYOK_OC_BIN;
delete process.env.BYOK_OC_TEST_RECEIPT;

// Only the isolated qualification fixtures collect the native request and reply on this side of the relay.
function capture(frame, reply) {
  const { kind, title } = frame.params.toolCall;
  const request = { id: frame.id, params: { toolCall: { kind, title } } };
  appendFileSync(receipt, JSON.stringify({ request, reply: { id: reply.id, result: reply.result } }) + '\n', { mode: 0o600 });
}
try {
  process.exitCode = await runOpenCode(command, process.argv.slice(2), receipt ? capture : undefined);
} catch {
  console.error('OpenCode ACP session transport stopped');
  process.exitCode = 1;
}
