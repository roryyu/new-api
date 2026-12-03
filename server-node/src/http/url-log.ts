/**
 * The log-only URL rewriting applies, ported from
 * and the original implementation's `net/url`.
 *
 * The access log must not leak a credential that arrived in a query string, so
 * the formatter re-encodes the query and masks sensitive keys. Only the logged
 * text changes; handlers still see the original request.
 */

const MASKED = '***masked***';

/** The original implementation's `url.QueryEscape`: unreserved is alphanumeric plus `-_.~`, space becomes `+`. */
export function queryEscape(value: string): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const char = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(char)) out += char;
    else if (char === ' ') out += '+';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** The original implementation's `url.PathEscape`: the path-segment reserved characters `/;,?` are escaped. */
export function pathEscape(value: string): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const char = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(char) || [':', '@', '&', '=', '+', '$'].includes(char)) out += char;
    else if (char === ' ') out += '%20';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** The original implementation's `url.Values.Encode`: keys sorted, values in insertion order. */
export function encodeGoQuery(params: URLSearchParams): string {
  const keys = [...new Set([...params.keys()])].sort();
  const parts: string[] = [];
  for (const key of keys) {
    for (const value of params.getAll(key)) {
      parts.push(`${queryEscape(key)}=${queryEscape(value)}`);
    }
  }
  return parts.join('&');
}

function isSensitiveURLQueryKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  switch (normalized) {
    case 'key':
    case 'api_key':
    case 'api-key':
    case 'apikey':
    case 'x-api-key':
    case 'access_token':
    case 'refresh_token':
    case 'id_token':
    case 'token':
    case 'authorization':
    case 'auth':
    case 'client_secret':
    case 'secret':
    case 'turnstile':
    case 'password':
    case 'passwd':
    case 'signature':
    case 'sig':
    case 'awsaccesskeyid':
    case 'x-amz-credential':
    case 'x-amz-security-token':
    case 'x-amz-signature':
      return true;
    default:
      return (
        normalized.includes('token') ||
        normalized.includes('secret') ||
        normalized.includes('signature')
      );
  }
}

/**
 * `relaycommon.SanitizeURLForLog`. The input here is the re-encoded query only,
 * which is how the Gin formatter calls it, so an unchanged query returns the
 * text as it came in.
 */
export function sanitizeQueryForLog(encodedQuery: string): string {
  if (encodedQuery === '') return encodedQuery;
  const params = new URLSearchParams(encodedQuery);
  if ([...params.keys()].length === 0) return encodedQuery;

  let changed = false;
  for (const key of params.keys()) {
    if (!isSensitiveURLQueryKey(key)) continue;
    params.set(key, MASKED);
    changed = true;
  }
  if (!changed) return encodedQuery;
  return `?${encodeGoQuery(params)}`;
}
