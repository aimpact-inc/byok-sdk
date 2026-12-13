import { aesGcmDecrypt, aesGcmEncrypt } from '../webcrypto.js';
import {
  DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES,
  DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES,
  concatBytes,
  constantTimeEqual,
  copyBytes,
  decodePaddedPlaintext,
  encodePaddedPlaintext,
  isLegalDirectPaddedLength,
  readU32be,
  readU64be,
  u32be,
  u64be,
  utf8,
  type Bytes,
} from './codec.js';
import { DirectChannelError } from './errors.js';
import { DIRECT_CHANNEL_VERSION } from './trust.js';

export const DIRECT_CHANNEL_FRAME_HEADER_BYTES = 32;
export const DIRECT_CHANNEL_AEAD_TAG_BYTES = 16;
export const DIRECT_CHANNEL_DEFAULT_MAX_FRAMES_PER_KEY = 65_536;
export const DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY = 1_048_576;

const FRAME_TYPE_APP_DATA = 0x01;
const FRAME_RESERVED = 0x00;
const DIR_PHONE_TO_HOST = 0x01;
const DIR_HOST_TO_PHONE = 0x02;
const FRAME_AAD_DOMAIN = 'byok-direct-frame-v1\n';
const FRAME_IV_PREFIX_BYTES = 3;
const SESSION_ID_BYTES = 16;

export type DirectChannelRole = 'host' | 'phone';
export type DirectChannelDirection = 'phone-to-host' | 'host-to-phone';

function dirByte(direction: DirectChannelDirection): number {
  return direction === 'phone-to-host' ? DIR_PHONE_TO_HOST : DIR_HOST_TO_PHONE;
}

/**
 * Deterministic unique 12-byte AEAD nonce construction:
 * `dirIvPrefix(3B) || directionByte(1B: 0x01 | 0x02) || u64be(seq)(8B)`.
 */
export function deriveFrameNonce(
  ivPrefix: Uint8Array,
  direction: DirectChannelDirection,
  seq: number,
): Bytes {
  if (ivPrefix.byteLength !== FRAME_IV_PREFIX_BYTES) {
    throw new DirectChannelError('invalid_input', 'Frame IV prefix must be 3 bytes');
  }
  return concatBytes(ivPrefix, Uint8Array.of(dirByte(direction)), u64be(seq));
}

export interface FramedTransportConfig {
  readonly sessionIdBytes: Uint8Array;
  readonly sendDirection: DirectChannelDirection;
  readonly recvDirection: DirectChannelDirection;
  readonly sendKey: Bytes;
  readonly sendIvPrefix: Bytes;
  readonly recvKey: Bytes;
  readonly recvIvPrefix: Bytes;
  readonly maxFramesPerKey: number;
}

/** @internal Stateful serialized framed AEAD engine used once a session is activated. */
export class FramedTransportEngine {
  private readonly sessionIdBytes: Bytes;
  private readonly sendDirection: DirectChannelDirection;
  private readonly recvDirection: DirectChannelDirection;
  private readonly sendKey: Bytes;
  private readonly sendIvPrefix: Bytes;
  private readonly recvKey: Bytes;
  private readonly recvIvPrefix: Bytes;
  private readonly maxFramesPerKey: number;

  private _sendSeq = 0;
  private _recvSeq = 0;
  private _closed = false;
  private sendQueue: Promise<void> = Promise.resolve();
  private recvQueue: Promise<void> = Promise.resolve();

  constructor(config: FramedTransportConfig) {
    if (config.sessionIdBytes.byteLength !== SESSION_ID_BYTES) {
      throw new DirectChannelError('invalid_input', 'sessionIdBytes must be 16 bytes');
    }
    if (
      !Number.isSafeInteger(config.maxFramesPerKey)
      || config.maxFramesPerKey < 1
      || config.maxFramesPerKey > DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY
    ) {
      throw new DirectChannelError('invalid_input', 'maxFramesPerKey out of valid bounds');
    }
    this.sessionIdBytes = copyBytes(config.sessionIdBytes);
    this.sendDirection = config.sendDirection;
    this.recvDirection = config.recvDirection;
    this.sendKey = copyBytes(config.sendKey);
    this.sendIvPrefix = copyBytes(config.sendIvPrefix);
    this.recvKey = copyBytes(config.recvKey);
    this.recvIvPrefix = copyBytes(config.recvIvPrefix);
    this.maxFramesPerKey = config.maxFramesPerKey;
  }

  public get sendSeq(): number {
    return this._sendSeq;
  }

  public get recvSeq(): number {
    return this._recvSeq;
  }

  public get closed(): boolean {
    return this._closed;
  }

  public close(): void {
    if (this._closed) return;
    this._closed = true;
    this.sendKey.fill(0);
    this.sendIvPrefix.fill(0);
    this.recvKey.fill(0);
    this.recvIvPrefix.fill(0);
  }

  public sealFrame(plaintext: Uint8Array): Promise<Uint8Array> {
    if (this._closed) {
      return Promise.reject(new DirectChannelError('not_active', 'Direct-channel session is closed'));
    }
    if (!(plaintext instanceof Uint8Array)) {
      return Promise.reject(new DirectChannelError('invalid_input', 'Plaintext must be a Uint8Array'));
    }
    if (plaintext.byteLength > DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES) {
      return Promise.reject(
        new DirectChannelError('frame_too_large', `Plaintext exceeds ${DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES} byte limit`),
      );
    }
    const copy = copyBytes(plaintext);
    const task = this.sendQueue.then(() => this.sealSerialized(copy));
    this.sendQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  private async sealSerialized(plaintext: Bytes): Promise<Uint8Array> {
    try {
      if (this._closed) {
        throw new DirectChannelError('not_active', 'Direct-channel session is closed');
      }
      if (this._sendSeq >= this.maxFramesPerKey) {
        throw new DirectChannelError('frame_limit_reached', 'Per-key frame limit reached; re-handshake required');
      }
      const seq = this._sendSeq;
      const padded = encodePaddedPlaintext(plaintext, DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES);
      const header = concatBytes(
        Uint8Array.of(
          DIRECT_CHANNEL_VERSION,
          FRAME_TYPE_APP_DATA,
          dirByte(this.sendDirection),
          FRAME_RESERVED,
        ),
        this.sessionIdBytes,
        u64be(seq),
        u32be(padded.byteLength),
      );
      const aad = concatBytes(utf8(FRAME_AAD_DOMAIN), header);
      const nonce = deriveFrameNonce(this.sendIvPrefix, this.sendDirection, seq);
      // Reserve sequence synchronously before awaiting WebCrypto so a failed or interrupted seal never reuses (key, nonce).
      this._sendSeq = seq + 1;
      let ciphertext: Bytes;
      try {
        ciphertext = await aesGcmEncrypt({ key: this.sendKey, nonce, aad, plaintext: padded });
      } finally {
        padded.fill(0);
      }
      if (this._closed) {
        ciphertext.fill(0);
        throw new DirectChannelError('not_active', 'Direct-channel session closed while sealing frame');
      }
      const wireFrame = concatBytes(header, ciphertext);
      if (wireFrame.byteLength > DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES) {
        throw new DirectChannelError('frame_too_large', `Wire frame exceeds ${DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES} byte limit`);
      }
      return wireFrame;
    } finally {
      plaintext.fill(0);
    }
  }

  public openFrame(wireFrame: Uint8Array): Promise<Uint8Array> {
    if (this._closed) {
      return Promise.reject(new DirectChannelError('not_active', 'Direct-channel session is closed'));
    }
    if (!(wireFrame instanceof Uint8Array)) {
      return Promise.reject(new DirectChannelError('invalid_input', 'Wire frame must be a Uint8Array'));
    }
    if (wireFrame.byteLength > DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES) {
      return Promise.reject(
        new DirectChannelError('frame_too_large', `Wire frame exceeds ${DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES} byte limit`),
      );
    }
    const copy = copyBytes(wireFrame);
    const task = this.recvQueue.then(() => this.openSerialized(copy));
    this.recvQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  private async openSerialized(wireFrame: Bytes): Promise<Uint8Array> {
    if (this._closed) {
      throw new DirectChannelError('not_active', 'Direct-channel session is closed');
    }
    if (wireFrame.byteLength > DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES) {
      throw new DirectChannelError('frame_too_large', `Wire frame exceeds ${DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES} byte limit`);
    }
    if (wireFrame.byteLength < DIRECT_CHANNEL_FRAME_HEADER_BYTES + 256 + DIRECT_CHANNEL_AEAD_TAG_BYTES) {
      throw new DirectChannelError('decrypt_failed', 'Wire frame is shorter than minimum direct-channel frame');
    }
    const header = wireFrame.subarray(0, DIRECT_CHANNEL_FRAME_HEADER_BYTES);
    if (
      header[0] !== DIRECT_CHANNEL_VERSION
      || header[1] !== FRAME_TYPE_APP_DATA
      || header[2] !== dirByte(this.recvDirection)
      || header[3] !== FRAME_RESERVED
    ) {
      throw new DirectChannelError('decrypt_failed', 'Invalid direct-channel frame header');
    }
    if (!constantTimeEqual(header.subarray(4, 20), this.sessionIdBytes)) {
      throw new DirectChannelError('decrypt_failed', 'Frame sessionId mismatch');
    }
    const seq = readU64be(header, 20);
    const paddedLength = readU32be(header, 28);
    if (
      !isLegalDirectPaddedLength(paddedLength)
      || wireFrame.byteLength !== DIRECT_CHANNEL_FRAME_HEADER_BYTES + paddedLength + DIRECT_CHANNEL_AEAD_TAG_BYTES
    ) {
      throw new DirectChannelError('decrypt_failed', 'Frame paddedLength mismatch');
    }
    if (seq >= this.maxFramesPerKey) {
      throw new DirectChannelError('frame_limit_reached', 'Incoming frame exceeds per-key frame limit');
    }
    if (seq < this._recvSeq) {
      throw new DirectChannelError('replay_detected', `Replayed frame sequence ${seq} < expected ${this._recvSeq}`);
    }
    if (seq > this._recvSeq) {
      throw new DirectChannelError('out_of_order', `Out-of-order frame sequence ${seq} > expected ${this._recvSeq}`);
    }

    const nonce = deriveFrameNonce(this.recvIvPrefix, this.recvDirection, seq);
    const aad = concatBytes(utf8(FRAME_AAD_DOMAIN), header);
    const ciphertext = wireFrame.subarray(DIRECT_CHANNEL_FRAME_HEADER_BYTES);
    let padded: Bytes;
    try {
      padded = await aesGcmDecrypt({ key: this.recvKey, nonce, aad, ciphertext });
    } catch (cause) {
      throw new DirectChannelError('decrypt_failed', 'Frame AEAD authentication failed', { cause });
    }
    try {
      if (this._closed) {
        throw new DirectChannelError('not_active', 'Direct-channel session closed while opening frame');
      }
      const plaintext = decodePaddedPlaintext(padded, DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES);
      this._recvSeq = seq + 1;
      return plaintext;
    } finally {
      padded.fill(0);
    }
  }
}
