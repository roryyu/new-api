/**
 * RFC 6455 framing for the relay's WebSocket sessions, both directions.
 *
 * The original implementation gateway uses `gorilla/websocket`; this port keeps the same behaviour
 * without a dependency: the server side completes an upgrade of an existing
 * socket, the client side performs the handshake over a socket the channel
 * transport already opened through the proxy. Data frames are reassembled,
 * control frames are answered, and a peer close is echoed once.
 */

import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';

/** One data message: text, or binary. */
export interface WsMessage {
  text?: string;
  binary?: Buffer;
}

/** `websocket.CloseNormalClosure` and friends. */
export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_GOING_AWAY = 1001;
export const WS_CLOSE_TOO_BIG = 1009;

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const DEFAULT_MAX_MESSAGE_BYTES = 128 << 20;

/** The frames a session has read but the relay has not consumed yet. */
interface Queue {
  messages: WsMessage[];
  waiting: ((message: WsMessage | null) => void) | null;
}

/**
 * A WebSocket connection over an already-handshaken socket. `maskOutgoing` is
 * true for the client side, which must mask every frame it sends.
 */
export class WebSocketConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private fragmentBytes = 0;
  private closed = false;
  private closeSent = false;
  private readonly maxMessageBytes: number;
  private readonly queue: Queue = { messages: [], waiting: null };

  constructor(
    private readonly socket: Duplex,
    private readonly maskOutgoing: boolean,
    options: { maxMessageBytes?: number; head?: Buffer } = {},
  ) {
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    if (options.head !== undefined && options.head.length > 0) this.consume(options.head);
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
    socket.on('error', this.onEnd);
  }

  /** The peer's close code once the handshake or a frame ended the session. */
  public closeCode = 0;

  public get isClosed(): boolean {
    return this.closed;
  }

  /** `ReadMessage`: the next data message, or null once the session has ended. */
  public async read(): Promise<WsMessage | null> {
    const next = this.queue.messages.shift();
    if (next !== undefined) return next;
    if (this.closed) return null;
    return new Promise((resolve) => {
      this.queue.waiting = resolve;
    });
  }

  /** `WriteMessage`: one text or binary frame. */
  public write(message: WsMessage): Promise<void> {
    const binary = message.binary;
    if (binary !== undefined) return this.send(OP_BINARY, binary);
    return this.send(OP_TEXT, Buffer.from(message.text ?? '', 'utf8'));
  }

  /** `WriteControl(CloseMessage)`: end the session with a code and reason. */
  public close(code = WS_CLOSE_NORMAL, reason = ''): Promise<void> {
    if (this.closed) return Promise.resolve();
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    return this.finish(payload);
  }

  /** Stop the session now, without waiting for the peer. */
  public destroy(): void {
    this.teardown();
    this.socket.destroy();
  }

  private finish(payload: Buffer): Promise<void> {
    if (this.closeSent) return Promise.resolve();
    this.closeSent = true;
    return this.send(OP_CLOSE, payload, false).then(() => {
      this.teardown();
      this.socket.end();
      this.socket.destroy();
    });
  }

  private send(opcode: number, payload: Buffer, reportError = true): Promise<void> {
    if (this.closed) return Promise.resolve();
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = length;
    } else if (length <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    if (this.maskOutgoing) {
      header[1] |= 0x80;
      const mask = randomBytes(4);
      const masked = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
      header = Buffer.concat([header, mask]);
      payload = masked;
    }
    return new Promise<void>((resolve, reject) => {
      this.socket.write(Buffer.concat([header, payload]), (error) => {
        if (error !== undefined && error !== null && reportError) reject(error);
        else resolve();
      });
    }).catch((error: unknown) => {
      this.teardown();
      throw error;
    });
  }

  private readonly onData = (chunk: Buffer): void => {
    this.consume(chunk);
  };

  private readonly onEnd = (): void => {
    this.teardown();
  };

  private teardown(): void {
    if (this.closed) return;
    this.closed = true;
    const waiting = this.queue.waiting;
    this.queue.waiting = null;
    waiting?.(null);
  }

  private consume(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.readFrame();
      if (frame === null) return;
      this.handleFrame(frame.fin, frame.opcode, frame.payload);
      if (this.closed) return;
    }
  }

  private readFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const buffer = this.buffer;
    if (buffer.length < 2) return null;
    const fin = (buffer[0] & 0x80) !== 0;
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < offset + 2) return null;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) return null;
      const wide = buffer.readBigUInt64BE(offset);
      if (wide > BigInt(this.maxMessageBytes)) {
        void this.finish(closePayload(WS_CLOSE_TOO_BIG, 'message too large'));
        this.buffer = Buffer.alloc(0);
        return null;
      }
      length = Number(wide);
      offset += 8;
    }
    if (length > this.maxMessageBytes) {
      void this.finish(closePayload(WS_CLOSE_TOO_BIG, 'message too large'));
      this.buffer = Buffer.alloc(0);
      return null;
    }
    let mask: Buffer | null = null;
    if (masked) {
      if (buffer.length < offset + 4) return null;
      mask = buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buffer.length < offset + length) return null;
    let payload = buffer.subarray(offset, offset + length);
    if (mask !== null) {
      const unmasked = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) unmasked[i] = payload[i] ^ mask[i & 3];
      payload = unmasked;
    }
    this.buffer = buffer.subarray(offset + length);
    return { fin, opcode, payload };
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OP_CLOSE) {
      this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : WS_CLOSE_NORMAL;
      if (!this.closeSent) void this.finish(opcodePayload(payload));
      this.teardown();
      return;
    }
    if (opcode === OP_PING) {
      void this.send(OP_PONG, payload, false).catch(() => undefined);
      return;
    }
    if (opcode === OP_PONG) return;
    if (opcode === OP_CONTINUATION) {
      if (this.fragmentOpcode === 0) {
        void this.finish(closePayload(1002, 'unexpected continuation frame'));
        return;
      }
      this.fragments.push(payload);
      this.fragmentBytes += payload.length;
    } else if ((opcode & 0x8) === 0) {
      if (this.fragmentOpcode !== 0) {
        void this.finish(closePayload(1002, 'interleaved data frame'));
        return;
      }
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      this.fragmentBytes = payload.length;
    } else {
      void this.finish(closePayload(1002, 'unsupported opcode'));
      return;
    }
    if (!fin) return;
    const merged = Buffer.concat(this.fragments);
    const isText = this.fragmentOpcode === OP_TEXT;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.fragmentBytes = 0;
    this.push(isText ? { text: merged.toString('utf8') } : { binary: merged });
  }

  private push(message: WsMessage): void {
    const waiting = this.queue.waiting;
    if (waiting !== null) {
      this.queue.waiting = null;
      waiting(message);
      return;
    }
    this.queue.messages.push(message);
  }

  /** Bytes a data message holds so far, for the idle and size guards. */
  public get bufferedBytes(): number {
    return this.buffer.length + this.fragmentBytes;
  }
}

/** `websocket.ComputeAcceptKey`. */
export function acceptKey(key: string): string {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

/**
 * The server half of `Upgrader.Upgrade`: validate the request, write the 101
 * response over the socket, and take over the connection. Returns null, having
 * answered with a plain error, when the request is not a WebSocket upgrade.
 */
export function acceptUpgrade(
  request: { headers: NodeJS.Dict<string | string[]> },
  socket: Duplex,
  head: Buffer,
  options: { protocols?: string[]; maxMessageBytes?: number } = {},
): { connection: WebSocketConnection; protocol: string } | null {
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
  const key = String(request.headers['sec-websocket-key'] ?? '');
  if (upgrade !== 'websocket' || key === '') return null;
  const offered = String(request.headers['sec-websocket-protocol'] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  const protocol = (options.protocols ?? []).find((item) => offered.includes(item)) ?? '';
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
  ];
  if (protocol !== '') headers.push(`Sec-WebSocket-Protocol: ${protocol}`);
  socket.write(`${headers.join('\r\n')}\r\n\r\n`);
  return {
    connection: new WebSocketConnection(socket, false, {
      maxMessageBytes: options.maxMessageBytes,
      head,
    }),
    protocol,
  };
}

/**
 * The client half of `Dialer.Dial`: the handshake over a socket that already
 * reaches the target. `path` is the absolute URI when a plain HTTP proxy serves
 * the request itself rather than tunneling it.
 */
export async function handshake(
  socket: Duplex,
  target: { url: URL; path: string },
  options: {
    headers?: Record<string, string>;
    protocols?: string[];
    maxMessageBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<WebSocketConnection> {
  const key = randomBytes(16).toString('base64');
  const lines = [
    `GET ${target.path} HTTP/1.1`,
    `Host: ${hostHeader(target.url)}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
  ];
  const protocols = options.protocols ?? [];
  if (protocols.length > 0) lines.push(['Sec-WebSocket-Protocol', protocols.join(',')].join(': '));
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    const lower = name.toLowerCase();
    if (['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions'].includes(lower)) continue;
    lines.push(`${name}: ${value}`);
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let settle: ((value: WebSocketConnection) => void) | null = null;
  let reject: ((error: Error) => void) | null = null;
  const fail = (error: Error): void => {
    const handler = reject;
    cleanup();
    socket.destroy();
    handler?.(error);
  };
  const onData = (chunk: Buffer): void => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf('\r\n\r\n');
    if (end < 0) {
      if (buffered.length > 64 * 1024) fail(new Error('websocket handshake too large'));
      return;
    }
    const text = buffered.subarray(0, end).toString('latin1');
    const head = buffered.subarray(end + 4);
    const [statusLine, ...headerLines] = text.split('\r\n');
    const status = Number(statusLine.split(' ')[1] ?? '0');
    const headers: Record<string, string> = {};
    for (const line of headerLines) {
      const split = line.indexOf(':');
      if (split < 0) continue;
      headers[line.slice(0, split).trim().toLowerCase()] = line.slice(split + 1).trim();
    }
    if (status !== 101) {
      fail(new Error(`websocket handshake failed: status code: ${status}`));
      return;
    }
    if (headers['sec-websocket-accept'] !== acceptKey(key)) {
      fail(new Error('websocket handshake returned an invalid accept key'));
      return;
    }
    cleanup();
    const connection = new WebSocketConnection(socket, true, {
      maxMessageBytes: options.maxMessageBytes,
      head,
    });
    settle?.(connection);
  };
  const onError = (error: Error): void => fail(error);
  const timer = timeoutMs > 0 ? setTimeout(() => fail(new Error('websocket handshake timed out')), timeoutMs) : null;
  const aborted = (): void => fail(new Error('websocket handshake aborted'));
  const cleanup = (): void => {
    if (timer !== null) clearTimeout(timer);
    socket.off('data', onData);
    socket.off('error', onError);
    socket.off('close', onError);
    options.signal?.removeEventListener('abort', aborted);
  };
  return await new Promise<WebSocketConnection>((resolve, rejectError) => {
    settle = resolve;
    reject = rejectError;
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onError);
    options.signal?.addEventListener('abort', aborted, { once: true });
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  });
}

function closePayload(code: number, reason: string): Buffer {
  const text = Buffer.from(reason, 'utf8');
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return payload;
}

function opcodePayload(payload: Buffer): Buffer {
  if (payload.length === 1) return Buffer.alloc(0);
  return payload;
}

function hostHeader(url: URL): string {
  if (url.port !== '') return `${url.hostname.includes(':') ? `[${url.hostname}]` : url.hostname}:${url.port}`;
  return url.hostname;
}

/** `websocket.IsCloseError` for the normal endings of a relay session. */
export function isNormalClose(code: number): boolean {
  return code === WS_CLOSE_NORMAL || code === WS_CLOSE_GOING_AWAY || code === 1005 || code === 1006;
}
