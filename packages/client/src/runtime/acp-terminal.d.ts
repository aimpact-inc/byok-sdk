import type { ByokOarHost } from './oar-host.js';
export declare function grokClientRequests(cwd: string, env: NodeJS.ProcessEnv, spawnTerminal: ByokOarHost['spawnTerminal'], write: (line: string) => void): {
  handle(frame: Record<string, unknown>): Promise<void> | undefined;
  dispose(): Promise<void>;
};
