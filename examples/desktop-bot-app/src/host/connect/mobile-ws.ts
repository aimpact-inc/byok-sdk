/**
 * Minimal, strict RFC 6455 WebSocket server connection over an upgraded `node:http` socket.
 * Zero third-party dependencies; enforces client frame masking, UTF-8 validity on text frames,
 * control-frame invariants, and strict pre-allocation payload size caps.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SEC_WEBSOCKET_KEY_BYTES = 16;

export type WebSocketMessage =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly data: Uint8Array };

export interface MobileWebSocketOptions {
  readonly maxMessageBytes: number;
}

export function validateWebSocketUpgradeHeaders(request: IncomingMessage): string | null {
  let upgrade: string | undefined;
  let connection: string | undefined;
  let version: string | undefined;
  let key: string | undefined;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i]!.toLowerCase();
    const value = request.rawHeaders[i + 1]!;
    if (name === 'upgrade') {
      if (upgrade !== undefined) return null;
      upgrade = value;
    } else if (name === 'connection') {
      connection = connection === undefined ? value : `${connection},${value}`;
    } else if (name === 'sec-websocket-version') {
      if (version !== undefined) return null;
      version = value;
    } else if (name === 'sec-websocket-key') {
      if (key !== undefined) return null;
      key = value;
    }
  }
  if (upgrade?.trim().toLowerCase() !== 'websocket') return null;
  if (version?.trim() !== '13') return null;
  const connTokens = (connection ?? '').toLowerCase().split(',').map(part => part.trim());
  if (!connTokens.includes('upgrade')) return null;
  if (key === undefined) return null;
  const trimmedKey = key.trim();
  const decoded = Buffer.from(trimmedKey, 'base64');
  if (decoded.length !== SEC_WEBSOCKET_KEY_BYTES || decoded.toString('base64') !== trimmedKey) {
    return null;
  }
  return trimmedKey;
}

function encodeServerFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len <= 125) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len === 0 ? header : Buffer.concat([header, payload]);
}

export class MobileWebSocketConnection {
  readonly #socket: Duplex;
  readonly #utf8 = new TextDecoder('utf-8', { fatal: true });
  #maxMessageBytes: number;
  #buffer: Buffer = Buffer.alloc(0);
  #closed = false;
  #closeSent = false;
  #fragmentOpcode: 0x1 | 0x2 | null = null;
  #fragmentChunks: Buffer[] = [];
  #fragmentBytes = 0;
  readonly #closeListeners = new Set<() => void>();

  onMessage?: (message: WebSocketMessage) => void;
  onClose?: () => void;

  private constructor(socket: Duplex, head: Buffer, options: MobileWebSocketOptions) {
    this.#socket = socket;
    this.#maxMessageBytes = options.maxMessageBytes;
    socket.on('data', chunk => this.#onData(chunk));
    socket.on('error', () => this.destroy());
    socket.on('close', () => this.#markClosed());
    socket.on('end', () => this.#markClosed());
    if (head.length > 0) {
      queueMicrotask(() => {
        if (!this.#closed) this.#onData(head);
      });
    }
  }

  static accept(
    socket: Duplex,
    secWebSocketKey: string,
    head: Buffer,
    options: MobileWebSocketOptions,
  ): MobileWebSocketConnection {
    const accept = createHash('sha1').update(`${secWebSocketKey}${WS_GUID}`, 'utf8').digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n`
      + `Upgrade: websocket\r\n`
      + `Connection: Upgrade\r\n`
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + `Cache-Control: no-store\r\n\r\n`,
    );
    return new MobileWebSocketConnection(socket, head, options);
  }

  get closed(): boolean {
    return this.#closed;
  }

  addCloseListener(listener: () => void): () => void {
    if (this.#closed) {
      listener();
      return () => {};
    }
    this.#closeListeners.add(listener);
    return () => { this.#closeListeners.delete(listener); };
  }

  setMaxMessageBytes(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError(`Invalid WebSocket maxMessageBytes: ${limit}`);
    }
    this.#maxMessageBytes = limit;
  }

  sendText(text: string): boolean {
    if (this.#closed || this.#closeSent || this.#socket.destroyed) return false;
    const frame = encodeServerFrame(0x1, Buffer.from(text, 'utf8'));
    return this.#writeFrame(frame);
  }

  sendBinary(data: Uint8Array): boolean {
    if (this.#closed || this.#closeSent || this.#socket.destroyed) return false;
    const frame = encodeServerFrame(0x2, data);
    return this.#writeFrame(frame);
  }

  close(code = 1000, reason = ''): void {
    if (this.#closed) return;
    this.#sendCloseFrame(code, reason);
    this.#closed = true;
    this.#socket.end();
    const timer = setTimeout(() => this.#socket.destroy(), 250);
    timer.unref();
    this.#emitClose();
  }

  destroy(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#buffer = Buffer.alloc(0);
    this.#fragmentChunks = [];
    this.#fragmentBytes = 0;
    this.#socket.destroy();
    this.#emitClose();
  }

  #emitClose(): void {
    for (const listener of [...this.#closeListeners]) {
      try { listener(); } catch { /* ignore listener cleanup errors */ }
    }
    this.#closeListeners.clear();
    this.onClose?.();
  }

  #writeFrame(frame: Buffer): boolean {
    try {
      this.#socket.write(frame);
      return true;
    } catch {
      this.destroy();
      return false;
    }
  }

  #sendCloseFrame(code: number, reason: string): void {
    if (this.#closeSent || this.#socket.destroyed) return;
    this.#closeSent = true;
    const reasonBuf = reason ? Buffer.from(reason, 'utf8').subarray(0, 123) : Buffer.alloc(0);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    if (reasonBuf.length > 0) reasonBuf.copy(payload, 2);
    this.#writeFrame(encodeServerFrame(0x8, payload));
  }

  #fail(code: number, reason: string): void {
    if (this.#closed) return;
    this.#sendCloseFrame(code, reason);
    this.destroy();
  }

  #markClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#buffer = Buffer.alloc(0);
    this.#fragmentChunks = [];
    this.#fragmentBytes = 0;
    this.onClose?.();
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    while (!this.#closed && this.#buffer.length >= 2) {
      const b0 = this.#buffer[0]!;
      const b1 = this.#buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0 || !masked) {
        this.#fail(1002, 'Protocol error');
        return;
      }

      let offset = 2;
      let payloadLen: number;
      if (len7 < 126) {
        payloadLen = len7;
      } else if (len7 === 126) {
        if (this.#buffer.length < 4) return;
        payloadLen = this.#buffer.readUInt16BE(2);
        if (payloadLen < 126) {
          this.#fail(1002, 'Non-canonical length');
          return;
        }
        offset = 4;
      } else {
        if (this.#buffer.length < 10) return;
        const bigLen = this.#buffer.readBigUInt64BE(2);
        if (bigLen < 65536n || bigLen > BigInt(this.#maxMessageBytes)) {
          this.#fail(bigLen < 65536n ? 1002 : 1009, bigLen < 65536n ? 'Non-canonical length' : 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (!fin || payloadLen > 125 || (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xA)) {
          this.#fail(1002, 'Invalid control frame');
          return;
        }
      } else {
        if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) {
          this.#fail(1002, 'Unsupported opcode');
          return;
        }
        if (payloadLen > this.#maxMessageBytes || this.#fragmentBytes + payloadLen > this.#maxMessageBytes) {
          this.#fail(1009, 'Message too big');
          return;
        }
      }

      const frameSize = offset + 4 + payloadLen;
      if (this.#buffer.length < frameSize) return;

      const maskKey = this.#buffer.subarray(offset, offset + 4);
      const maskedPayload = this.#buffer.subarray(offset + 4, frameSize);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!;
      }
      this.#buffer = frameSize === this.#buffer.length ? Buffer.alloc(0) : this.#buffer.subarray(frameSize);

      if (opcode === 0x8) {
        this.#sendCloseFrame(1000, '');
        this.destroy();
        return;
      }
      if (opcode === 0x9) {
        this.#writeFrame(encodeServerFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      if (opcode === 0x0) {
        if (this.#fragmentOpcode === null) {
          this.#fail(1002, 'Unexpected continuation frame');
          return;
        }
        this.#fragmentChunks.push(payload);
        this.#fragmentBytes += payloadLen;
        if (!fin) continue;
        const full = Buffer.concat(this.#fragmentChunks, this.#fragmentBytes);
        const messageOpcode = this.#fragmentOpcode;
        this.#fragmentOpcode = null;
        this.#fragmentChunks = [];
        this.#fragmentBytes = 0;
        this.#deliverDataMessage(messageOpcode, full);
        continue;
      }

      if (this.#fragmentOpcode !== null) {
        this.#fail(1002, 'Unfinished fragmented message');
        return;
      }
      if (!fin) {
        this.#fragmentOpcode = opcode as 0x1 | 0x2;
        this.#fragmentChunks = [payload];
        this.#fragmentBytes = payloadLen;
        continue;
      }
      this.#deliverDataMessage(opcode as 0x1 | 0x2, payload);
    }
  }

  #deliverDataMessage(opcode: 0x1 | 0x2, payload: Buffer): void {
    if (opcode === 0x1) {
      let text: string;
      try {
        text = this.#utf8.decode(payload);
      } catch {
        this.#fail(1007, 'Invalid UTF-8');
        return;
      }
      this.onMessage?.({ kind: 'text', text });
      return;
    }
    this.onMessage?.({ kind: 'binary', data: new Uint8Array(payload) });
  }
}
