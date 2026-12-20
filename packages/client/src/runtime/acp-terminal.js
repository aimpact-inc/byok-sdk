import { ClientSideConnection, methods } from '@agentclientprotocol/sdk';
import { createAcpTerminalHost } from '../../vendor/oar/shared/acp/terminal.js';
import { runWithByokOarHost } from './oar-host.js';

// Keep the same ACP validators, output limits, shell mode and disposal receipts as the other owned terminals.
/** @param {string} cwd @param {NodeJS.ProcessEnv} env @param {import('./oar-host.js').ByokOarHost['spawnTerminal']} spawnTerminal
 * @param {(line: string) => void} write */
export function grokClientRequests(cwd, env, spawnTerminal, write) {
  const host = runWithByokOarHost({ spawnTerminal }, () => createAcpTerminalHost(cwd, env, { shellCommand: true }));
  const stream = new TransformStream();
  const sender = stream.writable.getWriter();
  /** @type {Set<unknown>} */
  const terminalMethods = new Set(Object.values(methods.client.terminal));
  new ClientSideConnection(() => ({
    sessionUpdate() {},
    requestPermission: () => ({ outcome: { outcome: 'cancelled' } }),
    createTerminal: host.create, terminalOutput: host.output, waitForTerminalExit: host.waitForExit, killTerminal: host.kill, releaseTerminal: host.release,
  }), { readable: stream.readable, writable: new WritableStream({ write: frame => write(JSON.stringify(frame) + '\n') }) });
  return {
    /** @param {Record<string, unknown>} frame */
    handle(frame) {
      if (frame.method !== methods.client.session.requestPermission && !terminalMethods.has(frame.method)) return;
      return sender.write(frame);
    },
    async dispose() {
      if (sender.desiredSize !== null) await sender.close().catch(() => {});
      await host.dispose();
    },
  };
}
