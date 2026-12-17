import type { ChildProcess } from 'node:child_process';

export interface ByokSpawnLineOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ByokLineProcess {
  readonly spawned: Promise<void>;
  readonly pid?: number;
  readonly exited: Promise<number | null>;
  onLine(handler: (line: string) => void): void;
  onExit(handler: (code: number | null) => void): void;
  write(text: string): void;
  writeAcknowledged?(text: string): Promise<void>;
  kill(): void;
  dispose?(): Promise<void>;
  observeDescendants?(): void;
  exitError?(): Error;
  readonly exitedOnItsOwn?: boolean;
}

export interface ByokRunOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface ByokExecutableResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ByokTerminalProcess {
  readonly child: ChildProcess;
  readonly spawned: Promise<void>;
  terminate(): void;
  dispose(): Promise<void>;
}

export interface ByokDshLaunch {
  readonly directory: string;
  readonly patches: readonly string[];
}

export interface ByokOarHost {
  readonly spawnLineProcess?: (command: string, args: readonly string[], options: ByokSpawnLineOptions) => ByokLineProcess;
  readonly runExecutable?: (command: string, args: readonly string[], options: ByokRunOptions) => Promise<ByokExecutableResult>;
  readonly spawnTerminal?: (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly shell: boolean }) => ByokTerminalProcess;
  readonly signal?: AbortSignal;
  readonly startupSignal?: AbortSignal;
  readonly redact?: (text: string) => string;
  readonly explicitCredentials?: readonly string[];
  readonly onAcpPermission?: (request: {
    readonly toolCall: {
      readonly toolCallId: string;
      readonly kind?: string | null;
      readonly rawInput?: unknown;
      readonly locations?: readonly { readonly path: string }[] | null;
    };
    readonly options: readonly { readonly optionId: string; readonly kind: string }[];
  }) => { readonly outcome: { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' } };
  readonly onStreamJsonAppRequest?: (request: { readonly id: string; readonly type: string; readonly native: Record<string, unknown> }, respond: (reply: Record<string, unknown>) => Promise<void>) => void;
  readonly onRecord?: (record: { readonly seq: number; readonly sessionId: string; readonly agentPath: readonly string[]; readonly kind: string; readonly body: unknown }) => void;
  readonly onReady?: (sessionId: string) => void;
  readonly dshLaunch?: ByokDshLaunch;
}

export declare function runWithByokOarHost<T>(host: ByokOarHost, fn: () => T): T;
export declare function currentByokHost(): ByokOarHost | undefined;
export declare function requireByokHost(capability: string): ByokOarHost;
