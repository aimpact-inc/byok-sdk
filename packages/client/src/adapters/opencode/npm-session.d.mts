import type { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import type { AcpRecord, RawAcpSession, StartAcpSession } from '../../runtime/acp-session-runtime.js';

type SessionOptions = Parameters<StartAcpSession>[1];

export declare function observeOpenCodeRecords(session: RawAcpSession, receive: (record: AcpRecord) => void): void;
export declare function openOpenCodeSession(runtime: Pick<typeof opencodeRuntime, 'session'>, installation: Parameters<StartAcpSession>[0],
  options: Omit<SessionOptions, 'env'> & { readonly env?: Readonly<Record<string, string | null | undefined>> }, signal?: AbortSignal): Promise<RawAcpSession>;
