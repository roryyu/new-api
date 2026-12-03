/**
 * `common.NormalizeOrigin` — the validator behind
 * `SESSION_COOKIE_TRUSTED_URL`. Only an exact scheme/host/effective-port origin
 * is accepted, because the browser sends an Origin header in that shape and a
 * wildcard or path in the allowlist would silently never match.
 */

/** The original implementation's `fmt.Errorf` texts, which reach an operator as startup failures. */
export class OriginError extends Error {}

function fail(message: string): never {
  throw new OriginError(message);
}

export function normalizeOrigin(raw: string): string {
  const value = raw.trim();
  if (value === '' || value === 'null' || /[\r\n]/.test(value)) {
    fail('origin is empty or invalid');
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    // The original implementation parses `https://` and `https:// ` into a URL whose host is empty
    // and rejects them in its host checks, while a WHATWG URL refuses to parse
    // them at all. The same reasons are applied to the authority text here.
    const authority = /^https?:\/\/([^/?#]*)/i.exec(value)?.[1];
    if (authority !== undefined) {
      if (authority === '') fail('origin must contain only scheme and host');
      if (authority.startsWith(':')) fail('origin host is empty');
    }
    // The original implementation's `url.Parse` accepts anything that carries a scheme and rejects only
    // a malformed one, so a string without an `http`/`https` prefix is not a
    // parse failure there — it is a scheme the caller did not ask for.
    if (/^https?:\/\//i.test(value)) {
      const reason = error instanceof Error ? error.message : String(error);
      fail(`invalid origin: ${reason}`);
    }
    fail('origin scheme must be http or https');
  }

  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') fail('origin scheme must be http or https');
  if (url.host === '' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    fail('origin must contain only scheme and host');
  }
  if (url.pathname !== '' && url.pathname !== '/') fail('origin must contain only scheme and host');

  // WHATWG URL keeps the brackets around an IPv6 host; the original implementation's `Hostname` drops
  // them, and `net.JoinHostPort` adds them back, so they are dropped here too.
  const wrapped = url.hostname.startsWith('[') && url.hostname.endsWith(']');
  const hostname = (wrapped ? url.hostname.slice(1, -1) : url.hostname).toLowerCase();
  if (hostname === '' || hostname.includes('*')) fail('origin host is empty');

  // `URL.port` is already empty for a scheme's default port, which is the same
  // elision the original implementation performs before it calls `net.JoinHostPort`.
  const port = url.port;
  const host = hostname.includes(':') ? `[${hostname}]` : hostname;
  return port === '' ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}
