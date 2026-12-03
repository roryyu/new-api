/**
 * How the gateway turns a message part's file source
 * into bytes it can send upstream.
 *
 * A source is either a URL it downloads or inline base64, and the same file may be
 * referenced by several parts of one request, so two caches exist: the source
 * object itself (`HasCache`/`SetCache`) and a per-request map keyed by an HMAC of
 * the URL or of `length:mime:first-128-chars` of the base64. The keyed value lets
 * two distinct sources with identical content share one download. Every source a
 * request touches is registered so the request's end closes its cache file — a
 * downloaded file must not outlive the request that needed it.
 *
 * Four behaviours of the original implementation are reproduced deliberately:
 *
 * - A source whose load is already in flight is awaited instead of started again.
 * The original implementation serialises with `source.Mu`; Node has no mutex, so the promise is
 *   memoised per source. Without this, parallel parts of one request download the
 *   same URL twice and double-count the disk-cache statistics.
 * - The downloaded size limit is `MAX_FILE_DOWNLOAD_MB` (default 64) and is
 * enforced while reading, so an oversized payload fails with the original implementation's text instead of
 *   being buffered whole.
 * - Large payloads spill to the disk cache. If that write fails, a download keeps
 * going from memory with the original implementation's warning line, because a full cache directory is not
 * the client's error, and an inline payload falls back silently, as the original implementation does.
 * - Every error text an operator or client can see matches the original implementation, including the
 *   `illegal base64 data at input byte N` from the decoder.
 *
 * One divergence, in the safe direction: the download failure line names the URL
 * through `maskSensitiveInfo`, since a presigned URL carries credentials that must
 * not reach a log or a client-facing error.
 *
 * Base64 payloads are ASCII, so a string's character count is its byte count where
 * the cache key and the size are taken.
 */

import type { IncomingMessage } from 'node:http';
import type { Request } from 'express';

import { decodeStdBase64, encodeStdBase64 } from '../common/base64';
import { detectContentType } from '../common/content-sniff';
import { generateHMAC } from '../common/crypto';
import {
  decrementDiskFiles,
  incrementDiskFiles,
  shouldUseDiskCache,
  writeDiskCacheFileString,
} from '../common/disk-cache';
import { logText } from '../common/log-text';
import { getRequestValue, setRequestValue } from '../common/request-cleanup';
import { REQUEST_ID_KEY } from '../common/request-id';
import { loadEnv } from '../config/env';
import { logDebug, logWarn, type LogContext } from '../logger/logger';
import {
  Base64FileSource,
  CachedFileData,
  UrlFileSource,
  type FileSource,
  type ImageConfig,
} from '../relaykit/types/file-source';
import { FileType } from '../relaykit/types/request-meta';
import { sprintf } from '../relaykit/kit/go-format';
import { maskSensitiveInfo } from '../relaykit/kit/mask';
import { doDownloadRequest } from './protected-fetch';
import { detectHeif, decodeImageConfig } from './image-decoder';
import { getFileTypeFromUrl, getMimeTypeByExtension, mimeTypeFromContentDisposition } from './file-decoder';

/** `constant.ContextKeyFileSourcesToCleanup`. */
const FILE_SOURCES_TO_CLEANUP = 'file_sources_to_cleanup';

/** Sources whose load is still running, which is how the original implementation's per-source mutex reads here. */
const loadingSources = new WeakMap<object, Promise<CachedFileData>>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The original implementation hands the logger the gin context, which carries the request id; an Express
 * request carries only the cache identity, so the id recorded in the per-request
 * value store is passed along. A load with no request logs as `SYSTEM`, as the original implementation's
 * background loads do.
 */
export function fileLogContext(req: Request | null): LogContext {
  if (req === null) return null;
  const requestId = getRequestValue<string>(req, REQUEST_ID_KEY);
  return requestId === undefined ? {} : { [REQUEST_ID_KEY]: requestId };
}

/** `getContextCacheKey`. */
function urlContextCacheKey(url: string): string {
  return `file_cache_${generateHMAC(url)}`;
}

/**
 * `getBase64ContextCacheKey`: length plus MIME plus the first 128 characters, so a
 * multi-megabyte payload is not hashed just to name its cache entry.
 */
function base64ContextCacheKey(data: string, mimeType: string): string {
  const head = data.length > 128 ? data.slice(0, 128) : data;
  return `b64_cache_${generateHMAC(`${data.length}:${mimeType}:${head}`)}`;
}

/** `registerSourceForCleanup` — once per source, because closing twice is noise. */
export function registerSourceForCleanup(req: object, source: FileSource): void {
  if (source.isRegistered()) return;
  const sources = (getRequestValue<FileSource[]>(req, FILE_SOURCES_TO_CLEANUP) ?? []).slice();
  sources.push(source);
  setRequestValue(req, FILE_SOURCES_TO_CLEANUP, sources);
  source.setRegistered(true);
}

/** `CleanupFileSources` — closes every cache the request registered. */
export function cleanupFileSources(req: object): void {
  const sources = getRequestValue<FileSource[] | null>(req, FILE_SOURCES_TO_CLEANUP);
  if (sources == null) return;
  for (const source of sources) source.getCache()?.close();
  setRequestValue(req, FILE_SOURCES_TO_CLEANUP, null); // The original implementation's `c.Set(key, nil)`
}

/**
 * `LoadFileSource` — the single entry point for resolving a file source.
 * Pass `null` for `req` when no request owns the load, as the original implementation does for background
 * work; the caches and the end-of-request cleanup are then skipped.
 */
export async function loadFileSource(
  req: Request | null,
  source: FileSource | null,
  ...reason: string[]
): Promise<CachedFileData> {
  if (source === null || source === undefined) throw new Error('file source is nil');
  logDebug(fileLogContext(req), 'LoadFileSource starting for: %s', source.getIdentifier());

  if (source.hasCache()) {
    if (req !== null) registerSourceForCleanup(req, source);
    return source.getCache() as CachedFileData;
  }

  const inFlight = loadingSources.get(source);
  if (inFlight !== undefined) {
    const cached = await inFlight;
    if (req !== null) registerSourceForCleanup(req, source);
    return cached;
  }

  const loading = loadSourceUncached(req, source, reason);
  loadingSources.set(source, loading);
  try {
    const cached = await loading;
    if (req !== null) registerSourceForCleanup(req, source);
    return cached;
  } finally {
    loadingSources.delete(source);
  }
}

/** The locked section of `LoadFileSource`: the context cache, then the real load. */
async function loadSourceUncached(
  req: Request | null,
  source: FileSource,
  reason: string[],
): Promise<CachedFileData> {
  let contextKey = '';
  let cachedData: CachedFileData;

  if (source instanceof UrlFileSource) {
    if (req !== null) {
      contextKey = urlContextCacheKey(source.url);
      const cached = getRequestValue<CachedFileData>(req, contextKey);
      if (cached !== undefined) {
        source.setCache(cached);
        return cached;
      }
    }
    cachedData = await loadFromUrl(req, source.url, ...reason);
  } else if (source instanceof Base64FileSource) {
    const data = source.getRawData();
    if (req !== null) {
      contextKey = base64ContextCacheKey(data, source.mimeType);
      const cached = getRequestValue<CachedFileData>(req, contextKey);
      if (cached !== undefined) {
        source.setCache(cached);
        return cached;
      }
    }
    cachedData = loadFromBase64(data, source.mimeType);
  } else {
    throw new Error(`unsupported file source type: ${source.constructor.name}`);
  }

  source.setCache(cachedData);
  if (contextKey !== '' && req !== null) setRequestValue(req, contextKey, cachedData);
  return cachedData;
}

/** `loadFromURL` — download, sniff, cache, and decode the image header if it is one. */
async function loadFromUrl(req: Request | null, url: string, ...reason: string[]): Promise<CachedFileData> {
  const maxFileDownloadMb = loadEnv().relay.maxFileDownloadMb;
  const maxBytes = maxFileDownloadMb * 1024 * 1024;

  logDebug(fileLogContext(req), 'loadFromURL: initiating download');
  let response: IncomingMessage;
  try {
    response = await doDownloadRequest(url, ...reason);
  } catch (error) {
    throw new Error(`failed to download file from ${maskSensitiveInfo(url)}: ${errorMessage(error)}`);
  }

  try {
    if (response.statusCode !== 200) {
      throw new Error(sprintf('failed to download file, status code: %d', response.statusCode ?? 0));
    }
    logDebug(fileLogContext(req), 'loadFromURL: reading response body');
    const fileBytes = await readCappedBody(response, maxBytes + 1);
    if (fileBytes.length > maxBytes) {
      throw new Error(sprintf('file size exceeds maximum allowed size: %dMB', maxFileDownloadMb));
    }

    const base64Data = encodeStdBase64(fileBytes);
    const mimeType = smartDetectMimeType(response, url, fileBytes);

    const base64Size = base64Data.length;
    let cachedData: CachedFileData;
    if (shouldUseDiskCache(base64Size)) {
      try {
        const diskPath = writeDiskCacheFileString('file', base64Data);
        cachedData = CachedFileData.disk(diskPath, mimeType, fileBytes.length);
        cachedData.diskSize = base64Size;
        cachedData.onClose = (closedSize: number) => decrementDiskFiles(closedSize);
        incrementDiskFiles(base64Size);
        logDebug(fileLogContext(req), 'File cached to disk: %s, size: %d bytes', diskPath, base64Size);
      } catch (error) {
        logWarn(fileLogContext(req), logText('Failed to write to disk cache, falling back to memory: %v', errorMessage(error)));
        cachedData = CachedFileData.memory(base64Data, mimeType, fileBytes.length);
      }
    } else {
      cachedData = CachedFileData.memory(base64Data, mimeType, fileBytes.length);
    }

    if (mimeType.startsWith('image/')) {
      logDebug(fileLogContext(req), 'loadFromURL: decoding image config');
      try {
        const { config, format } = decodeImageConfig(fileBytes);
        cachedData.imageConfig = config;
        cachedData.imageFormat = format;
        // A sniffed image header is more specific than an octet-stream response.
        if (mimeType === 'application/octet-stream' || mimeType === '') cachedData.mimeType = `image/${format}`;
      } catch {
        // The original implementation ignores this failure: the bytes are still a usable file.
      }
    }
    return cachedData;
  } finally {
    response.destroy();
  }
}

/** `io.ReadAll(io.LimitReader(body, limit))` — stops at `limit` bytes, never more. */
async function readCappedBody(response: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      if (size >= limit) break;
      const bytes = chunk as Buffer;
      const kept = bytes.subarray(0, Math.min(bytes.length, limit - size));
      if (kept.length > 0) chunks.push(kept);
      size += kept.length;
    }
  } catch (error) {
    throw new Error(`failed to read file content: ${errorMessage(error)}`);
  }
  return Buffer.concat(chunks, size);
}

function headerValue(response: IncomingMessage, name: string): string {
  const value = response.headers[name];
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

/** `smartDetectMimeType` — header, filename, URL extension, content, then image decode. */
export function smartDetectMimeType(response: IncomingMessage, url: string, fileBytes: Buffer): string {
  const contentType = headerValue(response, 'content-type');
  const semicolonAt = contentType.indexOf(';');
  const mimeType = semicolonAt === -1 ? contentType : contentType.slice(0, semicolonAt).trim();
  if (mimeType !== '' && mimeType !== 'application/octet-stream') return mimeType;

  const byFilename = mimeTypeFromContentDisposition(headerValue(response, 'content-disposition'));
  if (byFilename !== '') return byFilename;

  const byUrl = guessMimeTypeFromUrl(url);
  if (byUrl !== 'application/octet-stream') return byUrl;

  if (fileBytes.length > 0) {
    const sniffed = detectContentType(fileBytes);
    if (sniffed !== '' && sniffed !== 'application/octet-stream') {
      const sniffedSemicolon = sniffed.indexOf(';');
      return sniffedSemicolon === -1 ? sniffed : sniffed.slice(0, sniffedSemicolon).trim();
    }
    // The original implementation's standard library does not recognise the HEIF brands.
    const heifMime = detectHeif(fileBytes);
    if (heifMime !== '') return heifMime;

    try {
      const { format } = decodeImageConfig(fileBytes);
      if (format !== '') return `image/${format.toLowerCase()}`;
    } catch {
      // Not an image any decoder knows; the fallback below is the answer.
    }
  }
  return 'application/octet-stream';
}

/**
 * `loadFromBase64` — a `data:` URL is split into its MIME type and payload, and a
 * supplied type always wins over the one the prefix states.
 */
function loadFromBase64(base64String: string, providedMimeType: string): CachedFileData {
  let mimeType = '';
  let cleanBase64 = base64String;

  if (base64String.startsWith('data:')) {
    const commaAt = base64String.indexOf(',');
    if (commaAt !== -1) {
      const header = base64String.slice(0, commaAt);
      cleanBase64 = base64String.slice(commaAt + 1);
      if (header.includes(':') && header.includes(';')) {
        const mimeStart = header.indexOf(':') + 1;
        const mimeEnd = header.indexOf(';');
        if (mimeStart < mimeEnd) mimeType = header.slice(mimeStart, mimeEnd);
      }
    }
  }
  if (providedMimeType !== '') mimeType = providedMimeType;

  const decodedData = decodeStdBase64(cleanBase64);
  const base64Size = cleanBase64.length;
  let cachedData: CachedFileData;

  if (shouldUseDiskCache(base64Size)) {
    try {
      const diskPath = writeDiskCacheFileString('file', cleanBase64);
      cachedData = CachedFileData.disk(diskPath, mimeType, decodedData.length);
      cachedData.diskSize = base64Size;
      cachedData.onClose = (closedSize: number) => decrementDiskFiles(closedSize);
      incrementDiskFiles(base64Size);
    } catch {
      cachedData = CachedFileData.memory(cleanBase64, mimeType, decodedData.length);
    }
  } else {
    cachedData = CachedFileData.memory(cleanBase64, mimeType, decodedData.length);
  }

  if (mimeType === '' || mimeType.startsWith('image/')) {
    try {
      const { config, format } = decodeImageConfig(decodedData);
      cachedData.imageConfig = config;
      cachedData.imageFormat = format;
      if (mimeType === '') cachedData.mimeType = `image/${format}`;
    } catch {
      // A payload no image decoder accepts keeps whatever type it was given.
    }
  }
  return cachedData;
}

/** `GetImageConfig` — the decoded header, reading the file if it is not cached yet. */
export async function getImageConfig(
  req: Request | null,
  source: FileSource,
): Promise<{ config: ImageConfig; format: string }> {
  const cachedData = await loadFileSource(req, source, 'get_image_config');
  if (cachedData.imageConfig !== null) {
    return { config: cachedData.imageConfig, format: cachedData.imageFormat };
  }
  let decodedData: Buffer;
  try {
    decodedData = decodeStdBase64(await cachedData.getBase64Data());
  } catch (error) {
    throw new Error(`failed to get base64 data: ${errorMessage(error)}`);
  }
  const { config, format } = decodeImageConfig(decodedData);
  cachedData.imageConfig = config;
  cachedData.imageFormat = format;
  return { config, format };
}

/** `GetBase64Data` — the payload in the form an upstream request body needs. */
export async function getBase64Data(
  req: Request | null,
  source: FileSource,
  ...reason: string[]
): Promise<{ base64Data: string; mimeType: string }> {
  const cachedData = await loadFileSource(req, source, ...reason);
  try {
    return { base64Data: await cachedData.getBase64Data(), mimeType: cachedData.mimeType };
  } catch (error) {
    throw new Error(`failed to get base64 data: ${errorMessage(error)}`);
  }
}

/** `GetMimeType` — without downloading a URL file when a header already answers it. */
export async function getMimeType(req: Request | null, source: FileSource): Promise<string> {
  if (source.hasCache()) return (source.getCache() as CachedFileData).mimeType;

  if (source instanceof UrlFileSource) {
    try {
      const mimeType = await getFileTypeFromUrl(req, source.url, 'get_mime_type');
      if (mimeType !== '' && mimeType !== 'application/octet-stream') return mimeType;
    } catch {
      // The original implementation falls through to loading the file, whose error the caller then sees.
    }
  }

  const cachedData = await loadFileSource(req, source, 'get_mime_type');
  return cachedData.mimeType;
}

/** `DetectFileType` */
export function detectFileType(mimeType: string): FileType {
  if (mimeType.startsWith('image/')) return FileType.Image;
  if (mimeType.startsWith('audio/')) return FileType.Audio;
  if (mimeType.startsWith('video/')) return FileType.Video;
  return FileType.File;
}

/** `guessMimeTypeFromURL` — the query string is dropped before the extension is read. */
function guessMimeTypeFromUrl(url: string): string {
  const cleanedUrl = url.includes('?') ? url.slice(0, url.indexOf('?')) : url;
  const slashAt = cleanedUrl.lastIndexOf('/');
  if (slashAt !== -1 && slashAt + 1 < cleanedUrl.length) {
    const last = cleanedUrl.slice(slashAt + 1);
    const dotAt = last.lastIndexOf('.');
    if (dotAt !== -1 && dotAt + 1 < last.length) {
      return getMimeTypeByExtension(last.slice(dotAt + 1).toLowerCase());
    }
  }
  return 'application/octet-stream';
}
