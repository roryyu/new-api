import { ipIsV4Representable, isIpInCidrList, parseIp } from '../relaykit/kit/net-ip';

/** `net.ParseIP.String`, including the original implementation's IPv4-mapped IPv6 rendering. */
export function clientIpForLog(ip: string | undefined): string {
  if (ip === undefined || parseIp(ip) === null) return '';
  if (!ip.includes(':')) return ip;
  if (!ipIsV4Representable(ip)) return ipv6ForUrl(ip).slice(1, -1);

  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(ipv6ForUrl(ip));
  if (mapped === null) return '';
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
}

/** Gin v1.9.1 `Context.ClientIP`: X-Forwarded-For, then X-Real-IP, only from a trusted peer. */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string,
  realIp: string,
  trustedProxies: readonly string[],
): string {
  const remote = clientIpForLog(remoteAddress);
  if (remote === '' || !isIpInCidrList(remote, trustedProxies)) return remote;

  for (const header of [forwardedFor, realIp]) {
    if (header === '') continue;
    const items = header.split(',');
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const candidate = clientIpForLog(items[index].trim());
      if (candidate === '') break;
      if (index === 0 || !isIpInCidrList(candidate, trustedProxies)) return candidate;
    }
  }
  return remote;
}

function ipv6ForUrl(ip: string): string {
  return new URL(`http://[${ip}]/`).hostname;
}
