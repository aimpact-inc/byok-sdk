import type { RuntimeInputOptions } from '../types.js';

export interface AcpControl {
  // ControlResult/ControlOutcome also permits an exit response with a numeric or null code.
  response: { body: { kind: string; code?: string | number | null; reason?: string; failure?: string } };
}

/** Structural SPI: one complete kernel record of an ACP session. */
export interface AcpRecord {
  readonly seq: number;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly kind: string;
  readonly body: unknown;
}

/** Common ACP surface consumed by published ACP sessions. */
export interface RawAcpSession {
  readonly id: string;
  readonly capabilities: { readonly images: boolean };
  /** `inputId` names the prompt, so a runtime with native turns (Grok) reports its turn with that id. */
  prompt(input: string, options?: RuntimeInputOptions): Promise<AcpControl>;
  /** Held by the session until the active turn (also the runtime's own) closes, then sent as a prompt carrying `inputId`. */
  queue(input: string, options?: RuntimeInputOptions): Promise<AcpControl>;
  /** Takes held input back before it is sent; `not_queued` once the drain sent it. */
  withdraw?(inputId: string): Promise<AcpControl>;
  steer?(input: string, options?: RuntimeInputOptions): Promise<AcpControl>;
  abort(): Promise<AcpControl>;
  records(): readonly AcpRecord[];
  dispose(): Promise<void>;
}

/** Structural SPI: the parts of one `session/request_permission` the SDK reads. */
export interface AcpPermissionRequest {
  readonly toolCall: {
    readonly toolCallId: string;
    readonly kind?: string | null;
    readonly rawInput?: unknown;
    readonly locations?: readonly { readonly path: string }[] | null;
  };
  readonly options: readonly { readonly optionId: string; readonly kind: string }[];
}

export interface AcpPermissionResponse {
  readonly outcome: { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' };
}

/** Structural signature shared by ACP runtime session launchers. */
export type StartAcpSession = (
  installation: { kind: 'available'; via: 'executable'; command: string; version?: string },
  options: {
    cwd: string;
    env: Readonly<Record<string, string>>;
    /** OAR SessionOptions.retainedBytes: past it the kernel elides the oldest native payloads. */
    retainedBytes: number;
    resume?: string;
    model?: string;
    effort?: string;
    /** OAR SessionOptions.appendSystemPrompt: session-local instructions added to the runtime's built-in ones. */
    appendSystemPrompt?: string;
    /** OAR SessionOptions.launchArgs: joined to the profile's argv where the profile places them. */
    launchArgs?: readonly string[];
    /** OAR SessionOptions.approvals: `decline` starts the runtime in the mode that refuses what it would ask. */
    approvals?: 'decline';
    /** OAR SessionOptions.mcpServers: the ACP `mcpServers` of session/new and session/resume. */
    mcpServers?: readonly (
      | { readonly name: string; readonly command: string; readonly args?: readonly string[]; readonly env?: Readonly<Record<string, string>> }
      | { readonly name: string; readonly type: 'http'; readonly url: string; readonly headers?: Readonly<Record<string, string>>; readonly origin?: 'serveMcpTools' }
    )[];
  },
) => Promise<RawAcpSession>;
