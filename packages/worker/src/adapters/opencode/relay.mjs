// BYOK owns unanswered native permission requests. No changes to the user's OpenCode configuration.
import { resolveRuntimeInvocation, runtimeInvocationHost } from '../runtime-invocation.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { methods, ndJsonStream } from '@agentclientprotocol/sdk';
import { openCodePromptOrder } from './child-order.mjs';

function peer(input, output) {
  const wire = ndJsonStream(Writable.toWeb(output), Readable.toWeb(input));
  const writer = wire.writable.getWriter();
  return { messages: wire.readable, send: frame => writer.write(frame) };
}

export async function runOpenCode(command, args, observe) {
  if (!command || !isAbsolute(command)) throw new Error('Expected an absolute OpenCode executable');
  const invocation = resolveRuntimeInvocation(command, runtimeInvocationHost(process.env));
  const child = spawn(invocation.command, [...invocation.args, ...args], { windowsHide: true, stdio: args[0] === 'acp' ? ['pipe', 'pipe', 'inherit'] : 'inherit' });
  const closed = once(child, 'close');
  if (args[0] !== 'acp') return (await closed)[0] ?? 1;

  // Stay in the process group managed by OAR. One writer serializes client traffic and local replies.
  const app = peer(process.stdin, process.stdout);
  const agent = peer(child.stdout, child.stdin);
  const order = openCodePromptOrder();
  const input = async () => {
    for await (const frame of app.messages) {
      order.outgoing(frame);
      await agent.send(frame);
    }
    child.stdin.end();
  };
  const output = async () => {
    for await (const frame of agent.messages) {
      if (Array.isArray(frame)) throw new Error('Expected an individual ACP message');
      if (frame.method !== methods.client.session.requestPermission) {
        await app.send(order.incoming(frame));
        continue;
      }
      if (typeof frame.id !== 'string' && !Number.isSafeInteger(frame.id)) throw new Error('Missing ACP request id');
      const reply = { jsonrpc: '2.0', id: frame.id, result: { outcome: { outcome: 'cancelled' } } };
      await agent.send(reply);
      observe?.(frame, reply);
    }
  };
  try {
    const fromAgent = output();
    const fromApp = input();
    const [code] = await Promise.race([closed, Promise.all([fromAgent, fromApp]).then(() => closed)]);
    await fromAgent;
    return code ?? 1;
  } finally {
    process.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

/** The shipped relay: OAR's arguments for the CLI that BYOK chose. */
export async function runOpenCodeRelay() {
  const command = process.env.BYOK_OC_BIN;
  delete process.env.BYOK_OC_BIN;
  try {
    process.exitCode = await runOpenCode(command, process.argv.slice(2));
  } catch {
    console.error('OpenCode ACP session transport stopped');
    process.exitCode = 1;
  }
}
