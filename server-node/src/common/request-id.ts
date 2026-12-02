/**
 * Port of the request-id pieces of `common/utils.go` and `common/str.go`.
 *
 * The id format is load-bearing for support: operators paste it into issues and
 * it must sort chronologically, so it stays `timestamp + prefix + random`.
 */

import { createHash, randomInt } from 'node:crypto';

/** `common.RequestIdKey` — the response header carrying the request id. */
export const REQUEST_ID_KEY = 'X-Oneapi-Request-Id';
/** `common.UpstreamRequestIdKey`. */
export const UPSTREAM_REQUEST_ID_KEY = 'X-Upstream-Request-Id';

/**
 * `lo.AlphanumericCharset`: upper case, lower case, digits. Order matters
 * because the Go generator indexes into it.
 */
const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** The process prefix: `sha256(module path)[:4]` in hex, as in a released Go build. */
const requestIdPrefix = createHash('sha256')
  .update('github.com/QuantumNous/new-api')
  .digest('hex')
  .slice(0, 8);

function randomString(length: number): string {
  if (length <= 0) return '';
  let out = '';
  for (let i = 0; i < length; i += 1) out += ALPHANUMERIC[randomInt(ALPHANUMERIC.length)];
  return out;
}

/** `common.GetTimeString`: UTC `yyyyMMddHHmmss` plus the nanosecond field, zero padded. */
export function getTimeString(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:TZ]/g, '').slice(0, 14);
  return `${stamp}${String(now.getUTCMilliseconds() * 1e6).padStart(9, '0')}`;
}

/** `common.NewRequestId`. */
export function newRequestId(): string {
  return `${getTimeString()}${requestIdPrefix}${randomString(8)}`;
}

/** `common.MessageWithRequestId`. */
export function messageWithRequestId(message: string, id: string): string {
  return `${message} (request id: ${id})`;
}
