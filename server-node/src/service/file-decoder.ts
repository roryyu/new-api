/**
 * Naming a file's MIME type from a URL, and the
 * extension table the gateway falls back to.
 *
 * `GetFileTypeFromUrl` exists so a request that only needs to know what a URL
 * holds does not download it whole: the headers answer it when they can, and when
 * they do not, the file is sniffed from progressively larger prefixes — 512 bytes,
 * then 8, 24 and 64 KiB. Those checkpoints are observable behaviour, not an
 * implementation detail: a payload that is text for its first 512 bytes and binary
 * afterwards is reported as `text/plain; charset=utf-8`, because the decision is
 * made at the checkpoint that first succeeded, exactly as the original implementation decides it.
 *
 * The order of the checks is the contract. A `Content-Type` of
 * `application/octet-stream` is treated as no answer at all, so a server that
 * mislabels a PNG still resolves to `image/png`, and only content sniffing decides
 * after the filename and URL extension have failed.
 */

import type { IncomingMessage } from 'node:http';
import type { Request } from 'express';

import { detectContentType } from '../common/content-sniff';
import { logText } from '../common/log-text';
import { sysLog } from '../common/sys-log';
import { logDebug, logError } from '../logger/logger';
import type { LocalFileData } from '../relaykit/types/file-data';
import { newUrlFileSource } from '../relaykit/types/file-source';
import { sprintf } from '../relaykit/kit/go-format';
import { detectHeif, decodeStandardImageFormat } from './image-decoder';
import { doDownloadRequest } from './protected-fetch';
import { fileLogContext, loadFileSource } from './file-service';

/** The prefix sizes `GetFileTypeFromUrl` sniffs, smallest first. */
const SNIFF_LIMITS = [512, 8 * 1024, 24 * 1024, 64 * 1024] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The `filename=` parameter of a `Content-Disposition` header mapped through the
 * extension table, or '' when the header names no usable file. Both
 * `smartDetectMimeType` and `GetFileTypeFromUrl` consult it, and both stop at the
 * first `filename=` even when it yields nothing.
 */
export function mimeTypeFromContentDisposition(contentDisposition: string): string {
  for (const part of contentDisposition.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.toLowerCase().startsWith('filename=')) continue;
    // The original implementation tests the prefix case-insensitively but trims it from the original text,
    // so an uppercase `FILENAME=` keeps its name intact and rarely resolves.
    const raw = trimmed.startsWith('filename=') ? trimmed.slice('filename='.length) : trimmed;
    let name = raw.trim();
    if (name.length > 2 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1);
    const dotAt = name.lastIndexOf('.');
    if (dotAt !== -1 && dotAt + 1 < name.length) {
      const mimeType = getMimeTypeByExtension(name.slice(dotAt + 1).toLowerCase());
      if (mimeType !== 'application/octet-stream') return mimeType;
    }
    return '';
  }
  return '';
}

/**
 * `GetMimeTypeByExtension` — the gateway's own table, deliberately narrower than
 * a full MIME database. An unknown extension answers `application/octet-stream`,
 * which every caller reads as "no answer" and keeps probing.
 */
export function getMimeTypeByExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'txt':
    case 'md':
    case 'markdown':
    case 'csv':
    case 'json':
    case 'xml':
    case 'html':
    case 'htm':
      return 'text/plain';
    case 'jpg':
    case 'jpeg':
    case 'jfif':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'gif':
      return 'image/gif';
    case 'heic':
      return 'image/heic';
    case 'heif':
      return 'image/heif';
    case 'mp3':
      return 'audio/mp3';
    case 'wav':
      return 'audio/wav';
    case 'mpeg':
      return 'audio/mpeg';
    case 'mp4':
      return 'video/mp4';
    case 'wmv':
      return 'video/wmv';
    case 'flv':
      return 'video/flv';
    case 'mov':
      return 'video/mov';
    case 'mpg':
      return 'video/mpg';
    case 'avi':
      return 'video/avi';
    case 'mpegps':
      return 'video/mpegps';
    case 'pdf':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}

/**
 * `GetFileTypeFromUrl` — a download whose body is only read until something
 * identifies the file. The URL in the failure line is unmasked because it is the
 * server log an operator needs to find the origin; the original implementation writes the same line.
 */
export async function getFileTypeFromUrl(
  req: Request | null,
  url: string,
  ...reason: string[]
): Promise<string> {
  let response: IncomingMessage;
  try {
    response = await doDownloadRequest(url, 'get_mime_type', reason.join(', '));
  } catch (error) {
    sysLog(logText('fail to get file type from url: %s, error: %s', url, errorMessage(error)));
    throw error;
  }

  try {
    if (response.statusCode !== 200) {
      logError(fileLogContext(req), logText('failed to download file from %s, status code: %d', url, response.statusCode ?? 0));
      throw new Error(sprintf('failed to download file, status code: %d', response.statusCode ?? 0));
    }

    let headerType = String(response.headers['content-type'] ?? '').trim();
    if (headerType !== '') {
      const semicolonAt = headerType.indexOf(';');
      if (semicolonAt !== -1) headerType = headerType.slice(0, semicolonAt);
      if (headerType !== 'application/octet-stream') return headerType;
    }

    const byFilename = mimeTypeFromContentDisposition(String(response.headers['content-disposition'] ?? ''));
    if (byFilename !== '') return byFilename;

    const cleanedUrl = url.includes('?') ? url.slice(0, url.indexOf('?')) : url;
    const slashAt = cleanedUrl.lastIndexOf('/');
    if (slashAt !== -1 && slashAt + 1 < cleanedUrl.length) {
      const last = cleanedUrl.slice(slashAt + 1);
      const dotAt = last.lastIndexOf('.');
      if (dotAt !== -1 && dotAt + 1 < last.length) {
        const mimeType = getMimeTypeByExtension(last.slice(dotAt + 1).toLowerCase());
        if (mimeType !== 'application/octet-stream') return mimeType;
      }
    }

    return await sniffFileType(req, response);
  } finally {
    response.destroy();
  }
}

/**
 * The checkpointed sniff of `GetFileTypeFromUrl`: read up to each prefix size, ask
 * the table, then HEIF, then the standard image decoders, and stop at the first
 * answer. Bytes past the largest prefix are never read.
 */
async function sniffFileType(req: Request | null, response: IncomingMessage): Promise<string> {
  const largest = SNIFF_LIMITS[SNIFF_LIMITS.length - 1];
  let buffer = Buffer.alloc(0);
  const iterator = response[Symbol.asyncIterator]();
  let ended = false;

  for (const limit of SNIFF_LIMITS) {
    logDebug(fileLogContext(req), 'Trying to read %d bytes to determine file type', limit);
    while (!ended && buffer.length < limit) {
      let next: IteratorResult<unknown>;
      try {
        next = await iterator.next();
      } catch {
        ended = true; // The original implementation ignores the read error and judges what it already has
        break;
      }
      if (next.done === true) {
        ended = true;
        break;
      }
      const bytes = next.value as Buffer;
      buffer = Buffer.concat([buffer, bytes.subarray(0, Math.max(0, largest - buffer.length))]);
    }

    const prefix = buffer.subarray(0, Math.min(buffer.length, limit));
    if (prefix.length === 0) continue;

    const sniffed = detectContentType(prefix);
    if (sniffed !== '' && sniffed !== 'application/octet-stream') return sniffed;

    const heifMime = detectHeif(prefix);
    if (heifMime !== '') return heifMime;

    const format = decodeStandardImageFormat(prefix);
    if (format !== '') {
      switch (format.toLowerCase()) {
        case 'jpeg':
        case 'jpg':
          return 'image/jpeg';
        case 'png':
          return 'image/png';
        case 'gif':
          return 'image/gif';
        case 'bmp':
          return 'image/bmp';
        case 'tiff':
          return 'image/tiff';
        default:
          return `image/${format.toLowerCase()}`;
      }
    }
  }
  return 'application/octet-stream';
}

/**
 * `GetFileBase64FromUrl` — deprecated in favour of `GetBase64Data` with a
 * URL file source, kept because the older task-artifact callers still read the
 * `LocalFileData` shape.
 */
export async function getFileBase64FromUrl(
  req: Request | null,
  url: string,
  ...reason: string[]
): Promise<LocalFileData> {
  const source = newUrlFileSource(url);
  const cachedData = await loadFileSource(req, source, ...reason);
  return {
    base64Data: await cachedData.getBase64Data(),
    mimeType: cachedData.mimeType,
    size: cachedData.size,
    url,
  };
}
