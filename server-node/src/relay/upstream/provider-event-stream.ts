/**
 * `relay/channel/providerplugin/eventstream.go` — the AWS event stream decoder
 * for an upstream response whose content type is
 * `application/vnd.amazon.eventstream`. Each message is a prelude, typed
 * headers, a payload and a CRC32 over the whole message.
 */

import { crc32 } from 'node:zlib';

/** `providerplugin.eventStreamContentType`. */
export const EVENT_STREAM_CONTENT_TYPE = 'application/vnd.amazon.eventstream';

/** `eventStreamPreludeBytes`: total length, headers length and the prelude CRC. */
const PRELUDE_BYTES = 12;

export class EventStreamFramingError extends Error {
  constructor(message: string) {
    super(`invalid upstream event stream framing: ${message}`);
    this.name = 'EventStreamFramingError';
  }
}

export interface EventStreamMessage {
  event: string;
  data: string;
}

/**
 * `eventStreamReader`: reads one message per call. It returns null at the end
 * of the stream; a bad length or CRC throws.
 */
export class EventStreamReader {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  constructor(
    private readonly limit: number,
    private readonly fill: (byteLength: number) => Promise<Buffer | null>,
  ) {}

  async next(): Promise<EventStreamMessage | null> {
    const prelude = await this.read(12, { eofIsNull: true });
    if (prelude === null) return null;
    const totalLength = prelude.readUInt32BE(0);
    const headersLength = prelude.readUInt32BE(4);
    if (crc32(prelude.subarray(0, 8), 0) >>> 0 !== prelude.readUInt32BE(8)) {
      throw new EventStreamFramingError('prelude CRC mismatch');
    }
    if (totalLength < PRELUDE_BYTES + 4 || headersLength > totalLength - PRELUDE_BYTES - 4) {
      throw new EventStreamFramingError('bad message length');
    }
    if (totalLength > this.limit) throw new Error(`upstream event stream message exceeds ${this.limit} bytes`);
    const message = await this.read(totalLength, { eofIsNull: false });
    if (message === null) throw new EventStreamFramingError('truncated message');
    if (crc32(message.subarray(0, totalLength - 4), 0) >>> 0 !== message.readUInt32BE(totalLength - 4)) {
      throw new EventStreamFramingError('message CRC mismatch');
    }
    const headers = eventStreamHeaders(message.subarray(PRELUDE_BYTES, PRELUDE_BYTES + headersLength));
    const messageType = headers[':message-type'] ?? '';
    let event = headers[':event-type'] ?? '';
    if (messageType === 'exception') event = headers[':exception-type'] ?? '';
    else if (messageType === 'error') event = headers[':error-code'] ?? '';
    const payload = message.subarray(PRELUDE_BYTES + headersLength, totalLength - 4);
    const data = payload.length === 0 && messageType === 'error' ? headers[':error-message'] ?? '' : payload.toString('utf8');
    return { event: event.trim(), data };
  }

  /** Reads exactly `byteLength` bytes, or null at a clean end of stream. */
  private async read(byteLength: number, options: { eofIsNull: boolean }): Promise<Buffer | null> {
    while (this.buffer.length < byteLength) {
      const chunk = await this.fill(Math.max(byteLength - this.buffer.length, 64 * 1024));
      if (chunk === null || chunk.length === 0) {
        if (this.buffer.length === 0 && options.eofIsNull) return null;
        throw new EventStreamFramingError('truncated message');
      }
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    }
    const message = this.buffer.subarray(0, byteLength);
    this.buffer = this.buffer.subarray(byteLength);
    return message;
  }
}

/** `eventStreamHeaders`: the string headers of a message, other types skipped. */
export function eventStreamHeaders(raw: Buffer): Record<string, string> {
  const headers: Record<string, string> = {};
  let rest = raw;
  while (rest.length > 0) {
    const nameLength = rest[0];
    if (rest.length < 1 + nameLength + 1) throw new EventStreamFramingError('truncated header');
    const name = rest.subarray(1, 1 + nameLength).toString('utf8');
    const valueType = rest[1 + nameLength];
    rest = rest.subarray(2 + nameLength);
    let size = 0;
    switch (valueType) {
      case 0: case 1:
        break;
      case 2:
        size = 1;
        break;
      case 3:
        size = 2;
        break;
      case 4:
        size = 4;
        break;
      case 5: case 8:
        size = 8;
        break;
      case 9:
        size = 16;
        break;
      case 6: case 7: {
        if (rest.length < 2) throw new EventStreamFramingError('truncated header');
        const length = rest.readUInt16BE(0);
        if (rest.length < 2 + length) throw new EventStreamFramingError('truncated header');
        if (valueType === 7) headers[name] = rest.subarray(2, 2 + length).toString('utf8');
        rest = rest.subarray(2 + length);
        continue;
      }
      default:
        throw new EventStreamFramingError(`unknown header type ${valueType}`);
    }
    if (rest.length < size) throw new EventStreamFramingError('truncated header');
    rest = rest.subarray(size);
  }
  return headers;
}
