/**
 * The access log line writes.
 *
 * The `[GIN]` prefix and column widths are what operators grep, so the shape is
 * reproduced instead of replaced by a structured logger.
 */

import { sprintf } from '../relaykit/kit/go-format';
import { formatGoDuration } from '../common/go-duration';
import { TASK_ARTIFACT_ACCESS_QUERY } from '../service/task-artifact-access';
import { encodeGoQuery, sanitizeQueryForLog } from './url-log';

export { ROUTE_TAG_KEY } from '../constant/context';

function isTaskArtifactContentPath(path: string): boolean {
  return (
    (path.startsWith('/v1/tasks/') && path.includes('/artifacts/') && path.endsWith('/content')) ||
    (path.startsWith('/v1/videos/') && path.endsWith('/content'))
  );
}

/** `param.TimeStamp.Format("2006-01-02 - 15:04:05")` in the local zone. */
function timeStamp(now: Date): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    ` - ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  );
}

/**
 * The original implementation logs `param.Path`, which is `url.URL.Path`: every escape decoded, `%2f`
 * included. WHATWG `URL.pathname` keeps `%2F` in place, so decoding is done
 * here instead, and an escape that cannot be decoded is logged as it arrived.
 */
function decodedPath(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

/**
 * The original implementation logs the OAuth query dropped, the escaped path plus a re-encoded and
 * masked query when there is one, and the decoded path otherwise.
 */
export function loggedPath(rawUrl: string): string {
  const queryAt = rawUrl.indexOf('?');
  const rawPath = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
  const rawQuery = queryAt === -1 ? '' : rawUrl.slice(queryAt + 1);
  const path = decodedPath(rawPath);

  // OAuth callbacks carry one-time codes and state in the query string.
  if (path.startsWith('/api/oauth/') || path.startsWith('/oauth/')) return path;
  if (rawQuery === '') return path;
  const params = new URLSearchParams(rawQuery);
  // `redactTaskArtifactAccessQuery` runs before logging and deletes the
  // capability from the URL, so an artifact route never logs it at all.
  if (isTaskArtifactContentPath(path)) params.delete(TASK_ARTIFACT_ACCESS_QUERY);
  const query = encodeGoQuery(params);
  if (query === '') return path;
  return rawPath + sanitizeQueryForLog(`?${query}`);
}

export interface AccessLineInput {
  now: Date;
  tag: string;
  requestId: string;
  statusCode: number;
  latencyNs: number;
  clientIp: string;
  method: string;
  rawUrl: string;
}

export function accessLine(input: AccessLineInput): string {
  return sprintf(
    '[GIN] %s | %s | %s | %3d | %13v | %15s | %7s %s\n',
    timeStamp(input.now),
    input.tag === '' ? 'web' : input.tag,
    input.requestId,
    input.statusCode,
    formatGoDuration(input.latencyNs),
    input.clientIp,
    input.method,
    loggedPath(input.rawUrl),
  );
}
