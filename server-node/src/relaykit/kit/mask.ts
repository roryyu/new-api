/**
 * `kitutil.MaskSensitiveInfo` from `relaykit/relayconvert/kitutil/mask.go`.
 *
 * The gateway puts upstream error text, `net` dial errors, and provider
 * messages into client-facing replies and into logs. This is the one place that
 * decides what leaks: API key values, URL query values and userinfo, IP
 * addresses, and the upstream host itself are removed; every other host stays
 * readable, because an operator triages a failure by the URL that failed.
 *
 * The exact output is a contract: `mask_test.go` pins 22 sentences, including
 * the ones that must NOT change (`items[0] and [1:2] stay`, `gpt-4.1`,
 * `support@example.org`), so the Go regexes, the trailing-punctuation trim and
 * the host-tail rules are reproduced rather than approximated.
 */

import { ipIsV4Representable, parseIp } from './net-ip';
import { parseGoUrl, parseQueryKeys } from './go-url';

/** `(?:https?|wss?)://[^\s"<>{}]+` — stops where a URL cannot continue. */
const URL_PATTERN = /(?:https?|wss?):\/\/[^\s"<>{}]+/g;

/** `\b(?:\d{1,3}\.){3}\d{1,3}\b` — a dotted quad anywhere in the text. */
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

/** The bracketed IPv6 form Go network errors use, with an optional zone. */
const BRACKETED_IPV6_PATTERN = /\[([0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*)(%[^\]\s]*)?\]/g;

/** `'api_key:xxx'` / `"api_key:xxx"` / `api_key:xxx`. */
const API_KEY_PATTERN = /(['"]?)api_key:([^\s'"]+)(['"]?)/g;

/** Punctuation that belongs to the sentence, not to the URL. */
const TRAILING_PUNCTUATION = /[.,;:!?)']+$/;

/**
 * The tail parts of a host worth keeping: two for a likely country-code TLD
 * (`co.uk`, `com.cn`), otherwise only the TLD.
 */
function maskHostTail(parts: string[]): string[] {
  if (parts.length < 2) return parts;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (last.length === 2 && secondLast.length <= 3) return [secondLast, last];
  return [last];
}

/** `api.openai.com` -> `***.com`, `sub.domain.co.uk` -> `***.co.uk`. */
function maskHostForUrl(host: string): string {
  const parts = host.split('.');
  if (parts.length < 2) return '***';
  return `***.${maskHostTail(parts).join('.')}`;
}

/**
 * A scheme-less host keeps its subdomain depth: `api.openai.com` ->
 * `***.***.com`, so a DNS error still shows how deep the name was without
 * naming it.
 */
function maskHostForPlainDomain(domain: string): string {
  const parts = domain.split('.');
  if (parts.length < 2) return domain;
  const tail = maskHostTail(parts);
  const stars = '***.'.repeat(Math.max(parts.length - tail.length, 1)).slice(0, -1);
  return `${stars}.${tail.join('.')}`;
}

/** `key=secret&alt=sse` -> `?alt=***&key=***`; an unparseable query -> `?***`. */
function maskUrlQuery(rawQuery: string): string {
  if (rawQuery === '') return '';
  const keys = parseQueryKeys(rawQuery);
  if (keys === null) return '?***';
  if (keys.length === 0) return '';
  return `?${keys.sort().map((key) => `${key}=***`).join('&')}`;
}

/** The scheme-less base URL of a channel still names a host worth masking. */
function upstreamHostsFrom(upstreamUrls: string[]): string[] {
  const hosts: string[] = [];
  for (const raw of upstreamUrls) {
    let value = raw.trim();
    if (value === '') continue;
    if (!value.includes('://')) value = `//${value}`;
    const parsed = parseGoUrl(value);
    if (parsed === null) continue;
    // A fully qualified host keeps its root dot; errors may omit it.
    const host = parsed.host.endsWith('.') ? parsed.host.slice(0, -1) : parsed.host;
    if (host !== '') hosts.push(host);
  }
  return hosts;
}

function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Mask the upstream addresses in `text`; `upstreamUrls` are the channel base URL
 * and the URL actually requested, which differ for absolute custom routes.
 * Empty or unparseable entries are skipped.
 */
export function maskSensitiveInfo(text: string, ...upstreamUrls: string[]): string {
  let masked = text.replace(API_KEY_PATTERN, '$1api_key:***$3');

  const upstreamHosts = upstreamHostsFrom(upstreamUrls);

  masked = masked.replace(URL_PATTERN, (match) => {
    // Trailing punctuation belongs to the surrounding sentence.
    const trimmed = match.replace(TRAILING_PUNCTUATION, '');
    const suffix = match.slice(trimmed.length);
    const parsed = parseGoUrl(trimmed);
    if (parsed === null) return match;

    const host = parsed.host.endsWith('.') ? parsed.host.slice(0, -1) : parsed.host;
    const isUpstream = upstreamHosts.some((candidate) => candidate.toLowerCase() === host.toLowerCase());

    if (!isUpstream) {
      if (parsed.rawQuery === '' && !parsed.hasUserinfo) return match;
      let urlStr = trimmed;
      if (parsed.hasUserinfo) {
        // Userinfo is a credential wherever the URL points.
        const schemeEnd = urlStr.indexOf('://');
        const scheme = urlStr.slice(0, schemeEnd);
        const afterScheme = urlStr.slice(schemeEnd + 3);
        let authorityEnd = afterScheme.search(/[/?#]/);
        if (authorityEnd < 0) authorityEnd = afterScheme.length;
        const atInAuthority = afterScheme.slice(0, authorityEnd).lastIndexOf('@');
        urlStr = `${scheme}://***@${afterScheme.slice(atInAuthority + 1)}`;
      }
      if (parsed.rawQuery === '') return urlStr + suffix;
      const beforeQuery = urlStr.split('?')[0];
      const hashAt = urlStr.indexOf('#');
      const fragment = hashAt === -1 ? '' : urlStr.slice(hashAt);
      return beforeQuery + maskUrlQuery(parsed.rawQuery) + fragment + suffix;
    }

    let maskedHost = maskHostForUrl(host);
    if (ipIsV4Representable(host)) maskedHost = '***.***.***.***';
    if (parsed.port !== '') maskedHost += `:${parsed.port}`;

    let result = `${parsed.scheme}://${maskedHost}`;
    if (parsed.path === '/') {
      result += '/';
    } else if (parsed.path !== '') {
      // `strings.Trim(path, "/")` removes every leading and trailing slash.
      const segments = parsed.path
        .replace(/^\/+/, '')
        .replace(/\/+$/, '')
        .split('/')
        .map((part) => (part === '' ? '' : '***'));
      if (segments.length > 0) result += `/${segments.join('/')}`;
    }
    return result + maskUrlQuery(parsed.rawQuery) + suffix;
  });

  // IPv6 goes first so an embedded IPv4 such as [::ffff:10.0.0.1] still parses.
  masked = masked.replace(BRACKETED_IPV6_PATTERN, (match, address: string) =>
    parseIp(address) === null ? match : '[***]',
  );
  masked = masked.replace(IPV4_PATTERN, '***.***.***.***');
  if (upstreamHosts.length === 0) return masked;

  // A host that is an IP is already handled above; a longer host goes first so
  // a subdomain upstream is masked whole before its parent base host.
  const hostsByLength = [...upstreamHosts].sort((a, b) => b.length - a.length);
  for (const host of hostsByLength) {
    if (parseIp(host) !== null) continue;
    masked = masked.replace(
      new RegExp(`\\b${escapeForRegExp(host)}\\b`, 'gi'),
      (match) => maskHostForPlainDomain(match),
    );
  }
  return masked;
}
