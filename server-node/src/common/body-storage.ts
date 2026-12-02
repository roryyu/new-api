/**
 * Port of `common/body_storage.go` plus the body-storage helpers of
 * `common/gin.go`.
 *
 * A body storage keeps one request (or outbound) payload in memory or in a disk
 * cache file, chosen by the `performance_setting` thresholds. Readers are
 * independent cursors, so a transport can replay a payload while another reader
 * is still walking it. Closing the storage releases the payload; closing a
 * reader never does.
 */

import { Readable } from 'node:stream';
import { closeSync, createReadStream, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';

import { logText } from './log-text';
import { sysError } from './sys-log';
import {
  cleanupOldDiskCacheFiles,
  createDiskCacheFile,
  decrementDiskFiles,
  decrementMemoryBuffers,
  getDiskCacheThresholdBytes,
  incrementDiskCacheHits,
  incrementDiskFiles,
  incrementMemoryBuffers,
  incrementMemoryCacheHits,
  isDiskCacheAvailable,
  isDiskCacheEnabled,
} from './disk-cache';
import { unmarshal } from './json';

/** `common.ErrStorageClosed`. */
export const STORAGE_CLOSED = 'body storage is closed';

/** `common.ErrRequestBodyTooLarge`. */
export const REQUEST_BODY_TOO_LARGE = 'request body too large';

export class RequestBodyTooLargeError extends Error {
  constructor(message: string = REQUEST_BODY_TOO_LARGE) {
    super(message);
    this.name = 'RequestBodyTooLargeError';
  }
}

/** `common.IsRequestBodyTooLargeError`. */
export function isRequestBodyTooLargeError(error: unknown): boolean {
  return error instanceof RequestBodyTooLargeError;
}

function storageClosed(): Error {
  return new Error(STORAGE_CLOSED);
}

/** `common.BodyStorage`. */
export interface BodyStorage {
  readonly size: number;
  readonly isDisk: boolean;
  /** `Bytes` — the payload. Callers must not mutate the returned buffer. */
  bytes(): Buffer;
  /** `NewReader` — an independent cursor at the start of the payload. */
  newReader(): Readable;
  /** `Close` — releases the payload; idempotent. */
  close(): void;
}

/** `common.ReplayableBody` — an outbound payload the transport can re-open. */
export interface ReplayableBody {
  readonly size: number;
  newReader(): Readable;
}

class MemoryStorage implements BodyStorage {
  readonly size: number;
  readonly isDisk = false;
  private closed = false;

  constructor(private readonly data: Buffer) {
    this.size = data.length;
    incrementMemoryBuffers(this.size);
  }

  bytes(): Buffer {
    if (this.closed) throw storageClosed();
    return this.data;
  }

  newReader(): Readable {
    if (this.closed) throw storageClosed();
    return Readable.from([this.data]);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    decrementMemoryBuffers(this.size);
  }
}

class DiskStorage implements BodyStorage {
  readonly size: number;
  readonly isDisk = true;
  private closed = false;

  private constructor(private readonly filePath: string, size: number) {
    this.size = size;
    incrementDiskFiles(size);
  }

  /** `newDiskStorage` — writes the payload to a fresh cache file. */
  static create(data: Buffer): DiskStorage {
    const { filePath, fd } = createDiskCacheFile('body');
    try {
      writeSync(fd, data);
    } catch (error) {
      closeSync(fd);
      try {
        unlinkSync(filePath);
      } catch {
        /* nothing to clean up */
      }
      throw new Error(`failed to write to temp file: ${error instanceof Error ? error.message : String(error)}`);
    }
    closeSync(fd);
    return new DiskStorage(filePath, data.length);
  }

  /**
   * `newDiskStorageFromReader` — streams the reader into a fresh cache file.
   * Oversized input fails with `RequestBodyTooLargeError`; on any failure the
   * reader is already consumed, so there is no memory fallback (as in Go).
   */
  static async fromReader(reader: Readable, maxBytes: number): Promise<DiskStorage> {
    const { filePath, fd } = createDiskCacheFile('body');
    let written = 0;
    let oversized = false;
    try {
      for await (const chunk of reader) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        if (written + buffer.length > maxBytes) {
          oversized = true;
          break;
        }
        writeSync(fd, buffer);
        written += buffer.length;
      }
    } catch (error) {
      closeSync(fd);
      try {
        unlinkSync(filePath);
      } catch {
        /* nothing to clean up */
      }
      throw new Error(`failed to write to temp file: ${error instanceof Error ? error.message : String(error)}`);
    }
    closeSync(fd);
    if (oversized || written > maxBytes) {
      try {
        unlinkSync(filePath);
      } catch {
        /* nothing to clean up */
      }
      throw new RequestBodyTooLargeError();
    }
    return new DiskStorage(filePath, written);
  }

  bytes(): Buffer {
    if (this.closed) throw storageClosed();
    return readFileSync(this.filePath);
  }

  newReader(): Readable {
    if (this.closed) throw storageClosed();
    // A separate stream opens its own file descriptor over the same cache
    // file: an independent cursor. Readers opened before close stay usable
    // even after the file is unlinked, as the descriptor keeps the inode
    // alive — the same contract as Go's `diskStorage.NewReader`.
    return createReadStream(this.filePath);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      unlinkSync(this.filePath);
    } catch {
      /* already removed */
    }
    decrementDiskFiles(this.size);
  }
}

/** `common.CreateBodyStorage` — memory or disk by the cache settings. */
export function createBodyStorage(data: Buffer): BodyStorage {
  const size = data.length;
  if (isDiskCacheEnabled() && size >= getDiskCacheThresholdBytes() && isDiskCacheAvailable(size)) {
    try {
      return DiskStorage.create(data);
    } catch (error) {
      sysError(logText(
        'failed to create disk storage, falling back to memory: %s',
        error instanceof Error ? error.message : String(error),
      ));
    }
  }
  return new MemoryStorage(data);
}

async function readAllLimited(reader: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of reader) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > maxBytes) throw new RequestBodyTooLargeError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** `common.CreateBodyStorageFromReader` — for large streamed request bodies. */
export async function createBodyStorageFromReader(
  reader: Readable,
  contentLength: number,
  maxBytes: number,
): Promise<BodyStorage> {
  const threshold = getDiskCacheThresholdBytes();
  if (isDiskCacheEnabled() && contentLength > 0 && contentLength >= threshold && isDiskCacheAvailable(contentLength)) {
    // The reader is consumed either way, so a disk failure cannot fall back
    // to memory; only the too-large error passes through unchanged.
    const storage = await DiskStorage.fromReader(reader, maxBytes);
    incrementDiskCacheHits();
    return storage;
  }
  const data = await readAllLimited(reader, maxBytes);
  const storage = createBodyStorage(data);
  if (!storage.isDisk) incrementMemoryCacheHits();
  else incrementDiskCacheHits();
  return storage;
}

/** `common.NewReplayableBodyReader` — a handle the transport can re-open. */
export function newReplayableBodyReader(storage: BodyStorage): ReplayableBody {
  return {
    get size(): number {
      return storage.size;
    },
    newReader: () => storage.newReader(),
  };
}

/**
 * `common.ReadBodyJSONFields` — owned copies of the requested JSON values.
 * Paths are dotted member names with numeric array indices (`messages.0.role`).
 */
export function readBodyJsonFields(storage: BodyStorage, paths: string[]): unknown[] {
  const data = storage.bytes();
  let parsed: unknown;
  try {
    parsed = unmarshal(data.toString('utf8'));
  } catch {
    return paths.map(() => undefined);
  }
  return paths.map((path) => lookupJsonPath(parsed, path));
}

function lookupJsonPath(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const segment of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** `common.CleanupOldCacheFiles` — startup sweep of stale cache files. */
export function cleanupOldCacheFiles(): void {
  cleanupOldDiskCacheFiles(5 * 60 * 1000);
}
