import type { ByokOarHost } from './oar-host.js';
export declare function acpClientRequests(cwd: string, env: NodeJS.ProcessEnv, spawnTerminal: ByokOarHost['spawnTerminal'],
  shellCommand: boolean, requestPermission: NonNullable<ByokOarHost['onAcpPermission']>, write: (line: string) => void): {
  handle(frame: Record<string, unknown>): Promise<void> | undefined;
  dispose(): Promise<void>;
};
