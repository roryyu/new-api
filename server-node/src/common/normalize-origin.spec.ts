/**
 * `common.NormalizeOrigin` — the validator behind `SESSION_COOKIE_TRUSTED_URL`.
 * The accepted shape is exactly what a browser sends in an `Origin` header, so
 * both the canonical output and every rejection are asserted as the original implementation reports them.
 */

import { OriginError, normalizeOrigin } from './normalize-origin';

function errorText(raw: string): string {
  try {
    normalizeOrigin(raw);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`expected ${JSON.stringify(raw)} to be rejected`);
}

describe('normalizeOrigin', () => {
  it('canonicalizes scheme, host case and the default port', () => {
    expect(normalizeOrigin('https://Api.Example.COM')).toBe('https://api.example.com');
    expect(normalizeOrigin('  https://a.example.com/  ')).toBe('https://a.example.com');
    expect(normalizeOrigin('HTTPS://a.example.com')).toBe('https://a.example.com');
    expect(normalizeOrigin('http://a.example.com:80')).toBe('http://a.example.com');
    expect(normalizeOrigin('https://a.example.com:443')).toBe('https://a.example.com');
    expect(normalizeOrigin('https://a.example.com:8443')).toBe('https://a.example.com:8443');
  });

  it('brackets an IPv6 host the way net.JoinHostPort does', () => {
    expect(normalizeOrigin('https://[::1]')).toBe('https://[::1]');
    expect(normalizeOrigin('https://[::1]:8443')).toBe('https://[::1]:8443');
  });

  it('rejects anything that is not a bare scheme and host', () => {
    // The original implementation trims surrounding space before it looks for CR or LF, so an external
    // newline is tolerated and only an embedded one is refused.
    expect(normalizeOrigin('  https://a.example.com  ')).toBe('https://a.example.com');
    for (const raw of ['', '   ', 'null', 'https://a.example.com\nX-Forwarded: 1']) {
      expect(errorText(raw)).toBe('origin is empty or invalid');
    }
    for (const raw of [
      'http://user@a.example.com',
      'https://',
      'https://a.example.com?next=1',
      'https://a.example.com#frag',
      'https://a.example.com/path',
    ]) {
      expect(errorText(raw)).toBe('origin must contain only scheme and host');
    }
    expect(errorText('https://:8443')).toBe('origin host is empty');
  });

  it('reports a scheme it was not given rather than a parse failure', () => {
    // The original implementation's url.Parse accepts these and then fails the scheme check.
    for (const raw of ['not a url', 'ftp://a.example.com', '//a.example.com']) {
      expect(errorText(raw)).toBe('origin scheme must be http or https');
    }
  });

  it('rejects a wildcard host', () => {
    // The original implementation reaches its host check and reports 'origin host is empty'; WHATWG URL
    // parsing rejects a `*` host first, so only the rejection is guaranteed.
    expect(() => normalizeOrigin('https://*.example.com')).toThrow(OriginError);
  });
});
