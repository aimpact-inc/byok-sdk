import { ClientSideConnection, methods, type AnyMessage, type Client } from '@agentclientprotocol/sdk';
import { createAcpTerminalHost, type SpawnAcpTerminal } from './acp-terminal-host.js';

/** Answers an agent's permission and terminal requests, with the same ACP validators and limits as the other owned terminals. */
export function acpClientRequests(
  cwd: string,
  env: NodeJS.ProcessEnv,
  spawnTerminal: SpawnAcpTerminal | undefined,
  shellCommand: boolean,
  requestPermission: Client['requestPermission'],
  write: (line: string) => void,
) {
  const host = createAcpTerminalHost(cwd, env, spawnTerminal, { shellCommand });
  const stream = new TransformStream<AnyMessage, AnyMessage>();
  const sender = stream.writable.getWriter();
  const terminalMethods = new Set<unknown>(Object.values(methods.client.terminal));
  new ClientSideConnection(() => ({
    async sessionUpdate() {},
    requestPermission,
    createTerminal: host.create,
    terminalOutput: async params => host.output(params),
    waitForTerminalExit: host.waitForExit,
    killTerminal: async params => host.kill(params),
    releaseTerminal: host.release,
  }), { readable: stream.readable, writable: new WritableStream({ write: frame => write(JSON.stringify(frame) + '\n') }) });
  return {
    handle(frame: Record<string, unknown>): Promise<void> | undefined {
      if (frame.method !== methods.client.session.requestPermission && !terminalMethods.has(frame.method)) return;
      return sender.write(frame as AnyMessage);
    },
    async dispose(): Promise<void> {
      if (sender.desiredSize !== null) await sender.close().catch(() => {});
      await host.dispose();
    },
  };
}
