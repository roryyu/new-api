/**
 * The slice of `net/url` that `kitutil.MaskSensitiveInfo` uses, ported instead
 * of delegated to WHATWG `URL`.
 *
 * `URL` would change the answers the masker depends on: it lowercases and
 * otherwise rewrites hosts, it rejects a scheme-less `//host/path` (the form
 * `common` produces for a base URL saved without a scheme), it folds an empty
 * query into no query only by accident, and it keeps `%2F` in `pathname` where
 * the original `u.Path` has already decoded it. The original fields are what the masked
 * output is built from, so they are reproduced here.
 *
 * Only the fields the gateway reads are parsed; this is not a general URL
 * parser and it is not used to build an upstream request.
 */

export interface GoUrl {
  /** `u.Scheme`; empty for a protocol-relative `//host/path`. */
  scheme: string;
  /** `u.Hostname()`: brackets and any `%zone` removed, port excluded. */
  host: string;
  /** `u.Port()`: the text after the last colon, or empty. */
  port: string;
  /** `u.Path`: percent-decoded. */
  path: string;
  /** `u.RawQuery`: the text between `?` and `#`, unescaped and undecoded. */
  rawQuery: string;
  /** `u.Fragment`: the text after `#`, percent-decoded. */
  fragment: string;
  /**
   * Whether userinfo precedes the host. The original implementation reports `u.User!= nil` only when
   * the userinfo carries a name, and an empty `@` is the one case where this
   * port masks where the original implementation would not — a URL whose authority is `@host` has no
   * credential to leak, and over-masking is the safe direction.
   */
  hasUserinfo: boolean;
}

/** Whether every `%` in the text is followed by two hex digits. */
function hasValidEscapes(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '%') continue;
    const hex = text.slice(index + 1, index + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return false;
    index += 2;
  }
  return true;
}

/** `url.PathUnescape`, leaving the text as-is when it cannot be decoded. */
function unescape(text: string): string {
  if (!hasValidEscapes(text)) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * `net/url.Parse` for an absolute `scheme://...` URL, the scheme-less
 * `//host/path` form, and origin-or-path strings that end up with an empty
 * host. Null matches the errors the original implementation returns: a bad percent escape in the path,
 * brackets that never close, or a port that is not all digits.
 */
export function parseGoUrl(text: string): GoUrl | null {
  const schemeEnd = text.indexOf('://');
  let scheme = '';
  let rest: string;
  if (schemeEnd !== -1) {
    scheme = text.slice(0, schemeEnd);
    rest = text.slice(schemeEnd + 3);
  } else if (text.startsWith('//')) {
    rest = text.slice(2);
  } else {
    // No authority at all: the original implementation keeps Host empty and puts the text in Path.
    const queryAt = text.indexOf('?');
    const fragmentAt = text.indexOf('#');
    const authorityEnd = Math.min(
      queryAt === -1 ? text.length : queryAt,
      fragmentAt === -1 ? text.length : fragmentAt,
    );
    const path = text.slice(0, authorityEnd);
    if (!hasValidEscapes(path)) return null;
    const tail = text.slice(authorityEnd);
    const hashAt = tail.indexOf('#');
    const rawQuery = hashAt === -1 ? tail.slice(1) : tail.slice(1, hashAt);
    return {
      scheme: '',
      host: '',
      port: '',
      path: unescape(path),
      rawQuery: tail.startsWith('?') ? rawQuery : '',
      fragment: hashAt === -1 ? '' : unescape(tail.slice(hashAt + 1)),
      hasUserinfo: false,
    };
  }

  const authorityEndAt = (() => {
    for (let index = 0; index < rest.length; index += 1) {
      const char = rest[index];
      if (char === '/' || char === '?' || char === '#') return index;
    }
    return rest.length;
  })();
  let authority = rest.slice(0, authorityEndAt);
  const afterAuthority = rest.slice(authorityEndAt);

  let userinfo = '';
  const userAt = authority.lastIndexOf('@');
  if (userAt !== -1) {
    userinfo = authority.slice(0, userAt);
    authority = authority.slice(userAt + 1);
  }

  let host = authority;
  let port = '';
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close === -1) return null;
    host = authority.slice(1, close);
    const portPart = authority.slice(close + 1);
    if (portPart !== '') {
      if (!portPart.startsWith(':') || !/^[0-9]*$/.test(portPart.slice(1))) return null;
      port = portPart.slice(1);
    }
    // The original implementation drops the zone from Hostname.
    const percentAt = host.indexOf('%');
    if (percentAt !== -1) host = host.slice(0, percentAt);
  } else {
    const colonAt = authority.lastIndexOf(':');
    if (colonAt !== -1) {
      port = authority.slice(colonAt + 1);
      if (!/^[0-9]*$/.test(port)) return null;
      host = authority.slice(0, colonAt);
    }
  }

  const queryAt = afterAuthority.indexOf('?');
  const fragmentAt = afterAuthority.indexOf('#');
  const pathEnd = fragmentAt === -1 ? afterAuthority.length : fragmentAt;
  const path = afterAuthority.slice(0, queryAt === -1 ? pathEnd : queryAt);
  if (!hasValidEscapes(path)) return null;
  const rawQuery =
    queryAt === -1 || queryAt > pathEnd
      ? ''
      : afterAuthority.slice(queryAt + 1, fragmentAt === -1 ? afterAuthority.length : fragmentAt);
  const fragment = fragmentAt === -1 ? '' : unescape(afterAuthority.slice(fragmentAt + 1));

  return {
    scheme,
    host,
    port,
    path: unescape(path),
    rawQuery,
    fragment,
    hasUserinfo: userinfo !== '',
  };
}

/**
 * `url.ParseQuery` reduced to what the masker needs: the decoded keys in
 * insertion order, or null for the errors the original implementation returns, which make it replace
 * the whole query with `?***`.
 *
 * The original implementation fails on a semicolon inside a pair and on a bad percent escape in a key or
 * value, skips empty pairs, and treats a pair without `=` as an empty value.
 * `+` decodes to a space.
 */
export function parseQueryKeys(rawQuery: string): string[] | null {
  const keys: string[] = [];
  for (const pair of rawQuery.split('&')) {
    if (pair === '') continue;
    const equalAt = pair.indexOf('=');
    const keyPart = equalAt === -1 ? pair : pair.slice(0, equalAt);
    const valuePart = equalAt === -1 ? '' : pair.slice(equalAt + 1);
    if (keyPart.includes(';') || valuePart.includes(';')) return null;
    const key = decodeQueryPart(keyPart);
    const value = decodeQueryPart(valuePart);
    if (key === null || value === null) return null;
    keys.push(key);
  }
  return keys;
}

/** `url.QueryUnescape` with `replacePlus`: `+` is a space, a bad escape fails. */
function decodeQueryPart(text: string): string | null {
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '+') {
      out += ' ';
      continue;
    }
    if (char !== '%') {
      out += char;
      continue;
    }
    const hex = text.slice(index + 1, index + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
    out += String.fromCharCode(Number.parseInt(hex, 16));
    index += 2;
  }
  return out;
}
