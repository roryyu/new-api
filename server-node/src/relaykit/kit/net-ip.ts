/**
 * `net.ParseIP`, `net.ParseCIDR` and Gin's `prepareTrustedCIDRs` validation,
 * ported from the original implementation 1.26 standard library (`net/netip` parseIPv4/parseIPv6)
 *
 * Two gateway behaviours depend on this exact acceptance set:
 *
 * - `TRUSTED_PROXIES` is refused at startup with Gin's own error text, so an
 * operator sees the same line in the Node port as in the original implementation gateway. Gin
 *   parses an entry as CIDR when it holds a `/`, otherwise as a bare address,
 *   and a bare address that fails `net.ParseIP` yields
 *   `net.ParseError{Type: "IP address", Text: entry}`.
 * - `kitutil.MaskSensitiveInfo` decides whether a bracketed token in an error
 *   message is an address worth masking. `netip.parseIPv6` rejects `1:2` as an
 * address string too short, which is why expects
 *   `items[0] and [1:2] stay` unmasked; a looser regex would instead mask text
 *   that is not an address at all.
 *
 * `net.ParseIP` differs from `netip.ParseAddr` in one way that matters here: it
 * rejects an address that carries a zone (`fe80::1%eth0` is not an IP).
 */

/** The address families, named by their bit length as `netip.Addr.BitLen()` does. */
export type IpFamily = 'ipv4' | 'ipv6';

export interface ParsedIp {
  family: IpFamily;
  /**
   * `net.IP.To4() != nil`: a dotted quad, or an IPv6 in the `::ffff:a.b.c.d`
   * form. Gin uses it to pick a /32 or /128 trust for a bare address, and the
   * masker uses it to print `***.***.***.***`.
   */
  v4Representable: boolean;
  /** `netip.Addr.Zone()`: non-empty only for an IPv6 written with `%zone`. */
  zone: string;
}

/** `netip.parseIPv4Fields`: the four octets of a dotted quad, or null. */
function parseIpv4Octets(text: string): number[] | null {
  const octets: number[] = [];
  let value = 0;
  let digits = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char >= '0' && char <= '9') {
      // An octet with a leading zero is ambiguous notation, and the original implementation refuses it.
      if (digits === 1 && value === 0) return null;
      value = value * 10 + (char.charCodeAt(0) - 48);
      digits += 1;
      if (value > 255) return null;
      continue;
    }
    if (char !== '.') return null;
    // `.1.2.3`, `1.2.3.`, `1..2.3`
    if (index === 0 || index === text.length - 1 || text[index - 1] === '.') return null;
    if (octets.length === 3) return null; // `1.2.3.4.5` is too long
    octets.push(value);
    value = 0;
    digits = 0;
  }
  if (octets.length < 3) return null; // too short
  octets.push(value);
  return octets;
}

const HEX_DIGITS = '0123456789abcdefABCDEF';

/**
 * `netip.parseIPv6`, written into the 16 bytes of an address. The zone is split
 * off first, as the original implementation does, so a caller that rejects zones can still tell an
 * invalid address from a valid one that carries a zone.
 */
function parseIpv6Bytes(input: string): { bytes: number[]; zone: string } | null {
  let text = input;
  let zone = '';
  const percentAt = text.indexOf('%');
  if (percentAt !== -1) {
    zone = text.slice(percentAt + 1);
    text = text.slice(0, percentAt);
    // An explicitly written zone must not be empty.
    if (zone === '') return null;
  }
  // The address body without the zone, which is where `in` ends for the original implementation.
  const bodyEnd = zone === '' ? input.length : input.length - zone.length - 1;

  const bytes = new Array<number>(16).fill(0);
  let filled = 0;
  let ellipsis = -1; // byte position that `::` expands from

  if (text.length >= 2 && text[0] === ':' && text[1] === ':') {
    ellipsis = 0;
    text = text.slice(2);
    if (text.length === 0) return { bytes, zone }; // `::`
  }

  while (filled < 16) {
    let offset = 0;
    let value = 0;
    while (offset < text.length) {
      const digit = HEX_DIGITS.indexOf(text[offset]);
      if (digit === -1) break;
      value = value * 16 + (digit > 15 ? digit - 6 : digit);
      offset += 1;
      if (offset > 4) return null; // a group holds at most 4 hex digits
      if (value > 0xffff) return null;
    }
    if (offset === 0) return null; // a colon-separated field needs a digit

    // A dotted quad can replace the final two groups.
    if (offset < text.length && text[offset] === '.') {
      if (ellipsis < 0 && filled !== 12) return null;
      const quad = parseIpv4Octets(input.slice(bodyEnd - text.length, bodyEnd));
      if (quad === null) return null;
      for (let i = 0; i < 4; i += 1) bytes[filled + i] = quad[i];
      filled += 4;
      text = '';
      break;
    }

    bytes[filled] = (value >> 8) & 0xff;
    bytes[filled + 1] = value & 0xff;
    filled += 2;

    text = text.slice(offset);
    if (text.length === 0) break;
    if (text[0] !== ':') return null; // unexpected character, want colon
    if (text.length === 1) return null; // a colon must be followed by more characters
    text = text.slice(1);

    if (text[0] === ':') {
      if (ellipsis >= 0) return null; // multiple :: in address
      ellipsis = filled;
      text = text.slice(1);
      if (text.length === 0) break; // `::` may end the address
    }
  }

  if (text.length !== 0) return null; // trailing garbage after address

  if (filled < 16) {
    if (ellipsis < 0) return null; // address string too short
    const shift = 16 - filled;
    for (let index = filled - 1; index >= ellipsis; index -= 1) bytes[index + shift] = bytes[index];
    bytes.fill(0, ellipsis, ellipsis + shift);
  } else if (ellipsis >= 0) {
    return null; // the :: must expand to at least one zero group
  }
  return { bytes, zone };
}

/** `netip.ParseAddr`: a dotted quad, or IPv6 with an optional zone. */
export function parseAddr(text: string): ParsedIp | null {
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '.') {
      return parseIpv4Octets(text) === null
        ? null
        : { family: 'ipv4', v4Representable: true, zone: '' };
    }
    if (char === ':') {
      const parsed = parseIpv6Bytes(text);
      if (parsed === null) return null;
      const { bytes, zone } = parsed;
      return {
        family: 'ipv6',
        v4Representable:
          bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff,
        zone,
      };
    }
    if (char === '%') return null; // a zone without an address
  }
  return null; // unable to parse IP
}

/** `net.ParseIP`: an address that carries no zone, or null. */
export function parseIp(text: string): ParsedIp | null {
  const parsed = parseAddr(text);
  if (parsed === null || parsed.zone !== '') return null;
  return parsed;
}

/** Whether `net.ParseIP(text).To4()` is non-nil, which is how the masker reads it. */
export function ipIsV4Representable(text: string): boolean {
  return parseIp(text)?.v4Representable ?? false;
}

/**
 * `net.ParseCIDR`: an address plus a prefix that must be all digits and fit the
 * family's bit length. The `::ffff:1.2.3.4` form counts as IPv6, so it allows
 * up to /128, matching `netip.Addr.BitLen()`.
 */
export function parseCidr(text: string): { ip: ParsedIp; bits: number } | null {
  const slashAt = text.indexOf('/');
  if (slashAt === -1) return null;
  const ip = parseIp(text.slice(0, slashAt));
  if (ip === null) return null;
  // `dtoi` accepts only digits and must consume the whole prefix, so `-1`,
  // `24x`, and an empty prefix all fail; leading zeroes stay accepted.
  const mask = text.slice(slashAt + 1);
  if (!/^[0-9]+$/.test(mask)) return null;
  const bits = Number(mask);
  if (bits >= 0xffffff) return null; // dtoi's overflow guard
  if (bits > (ip.family === 'ipv4' ? 32 : 128)) return null;
  return { ip, bits };
}

/** `common.IsIpInCIDRList`: CIDR entries or exact addresses, in list order. */
export function isIpInCidrList(address: string, entries: readonly string[]): boolean {
  const parsedAddress = parseAddressBytes(address);
  if (parsedAddress === null) return false;
  for (const entry of entries) {
    const cidr = parseCidr(entry);
    if (cidr === null) {
      const exact = parseAddressBytes(entry);
      if (exact !== null && sameAddress(parsedAddress, exact)) return true;
      continue;
    }
    const slashAt = entry.indexOf('/');
    const network = parseAddressBytes(entry.slice(0, slashAt));
    if (network !== null && ipInNetwork(parsedAddress, network, cidr.bits)) return true;
  }
  return false;
}

function parseAddressBytes(text: string): { ip: ParsedIp; bytes: number[] } | null {
  const ip = parseIp(text);
  if (ip === null) return null;
  const bytes = ip.family === 'ipv4' ? parseIpv4Octets(text) : parseIpv6Bytes(text)?.bytes;
  return bytes === null || bytes === undefined ? null : { ip, bytes };
}

function sameAddress(
  left: { ip: ParsedIp; bytes: number[] },
  right: { ip: ParsedIp; bytes: number[] },
): boolean {
  const leftIsV4 = left.ip.family === 'ipv4' || left.ip.v4Representable;
  const rightIsV4 = right.ip.family === 'ipv4' || right.ip.v4Representable;
  if (leftIsV4 !== rightIsV4) return false;
  if (leftIsV4) return bitPrefixEqual(left.bytes.slice(-4), right.bytes.slice(-4), 32);
  return bitPrefixEqual(left.bytes, right.bytes, 128);
}

function ipInNetwork(
  address: { ip: ParsedIp; bytes: number[] },
  network: { ip: ParsedIp; bytes: number[] },
  bits: number,
): boolean {
  const addressIsV4 = address.ip.family === 'ipv4' || address.ip.v4Representable;
  const networkIsV4 = network.ip.family === 'ipv4' || network.ip.v4Representable;
  if (addressIsV4 !== networkIsV4) return false;
  if (addressIsV4) {
    if (network.ip.family === 'ipv6' && bits < 96) return false;
    const effectiveBits = network.ip.family === 'ipv6' ? bits - 96 : bits;
    return bitPrefixEqual(address.bytes.slice(-4), network.bytes.slice(-4), effectiveBits);
  }
  return bitPrefixEqual(address.bytes, network.bytes, bits);
}

function bitPrefixEqual(left: readonly number[], right: readonly number[], bits: number): boolean {
  const wholeBytes = Math.floor(bits / 8);
  for (let index = 0; index < wholeBytes; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  const remaining = bits % 8;
  if (remaining === 0) return true;
  const mask = 0xff << (8 - remaining);
  return (left[wholeBytes] & mask) === (right[wholeBytes] & mask);
}

/**
 * `net.ParseError.Error()` renders as `Type "Text"`; that is the text Gin and
 * `common.ConfigureTrustedProxies` put in the startup failure line.
 */
function parseError(typeName: string, text: string): string {
  return `${typeName} "${text}"`;
}

/**
 * Gin v1.9.1 `prepareTrustedCIDRs` for one `TRUSTED_PROXIES` entry: the error
 * text the original implementation would return, or null when the entry is usable.
 */
export function trustedProxyError(entry: string): string | null {
  if (entry.includes('/')) {
    return parseCidr(entry) === null ? parseError('CIDR address', entry) : null;
  }
  return parseIp(entry) === null ? parseError('IP address', entry) : null;
}
