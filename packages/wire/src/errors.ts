/** Why a text or a value is no envelope of this wire major. `type` is a message type that this version does not know. */
export type DecodeCause =
  | 'json'
  | 'version'
  | 'type'
  | 'id'
  | 'timestamp'
  | 'task_id_missing'
  | 'task_id_forbidden'
  | 'seq_missing'
  | 'seq_range';

/** The frame of a message is not one of this wire major. A payload that breaks a rule is a {@link PayloadError}. */
export class DecodeError extends Error {
  readonly code: DecodeCause;

  constructor(code: DecodeCause, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DecodeError';
    this.code = code;
  }
}

/** A value is not what its place in a payload needs. */
export class PayloadError extends Error {
  /** The dotted path from the payload to the value, empty for the payload itself. */
  readonly path: string;

  constructor(message: string, options?: ErrorOptions & { readonly path?: string }) {
    super(message, options);
    this.name = 'PayloadError';
    this.path = options?.path ?? '';
  }
}

/**
 * A peer did not negotiate this wire major (wire v7). The answer to a lone
 * `conn.hello` was an explicit, permanent refusal — a `rejected` outcome with
 * `protocol_version_unsupported`, or a 4xx other than 401, 403, 409, 413 and 429 —
 * so the peer cannot read this major. `peerVersion` is present only when the
 * peer stated its major; a refusal never implies which major the peer speaks.
 * A coordinated upgrade of the server side and the daemons resolves it.
 */
export class ProtocolNegotiationError extends Error {
  public readonly code = 'protocol_negotiation_failed' as const;
  public readonly localVersion: number;
  public readonly peerVersion: number | undefined;
  public readonly httpStatus: number;

  constructor(input: { readonly localVersion: number; readonly peerVersion?: number; readonly httpStatus: number }) {
    super(`peer did not negotiate wire v${input.localVersion}${input.peerVersion === undefined ? '' : ` (peer speaks v${input.peerVersion})`}; upgrade the server side and the daemons to the same wire major`);
    this.name = 'ProtocolNegotiationError';
    this.localVersion = input.localVersion;
    this.peerVersion = input.peerVersion;
    this.httpStatus = input.httpStatus;
  }
}
