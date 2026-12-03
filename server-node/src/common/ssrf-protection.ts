/**
 * The dial-time policy for every outbound fetch
 * of a user-controlled URL, plus its bridge
 * (`NewSSRFProtectionFromFetchSetting`) and `ValidateURL`.
 *
 * IPs travel as strings and are compared through the kit's CIDR helpers; an
 * address whose bytes cannot be parsed counts as private (fail closed), which
 * is `isPrivateIP(nil) == true`. `validateUrl` is the one async member:
 * The original implementation resolves the host with `net.LookupIP` inside `ValidateURL`, so the port
 * resolves with `dns.promises.lookup` there.
 *
 * The URL parser is WHATWG, not the original implementation's `net/url`, and the fetch client in
 * `service/protected-fetch.ts` requests the very URL object it validated, so a
 * parse-differential cannot make the validated host differ from the dialed
 * host. Like `getScheme` plus its `strings.ToLower`, the scheme is compared and
 * reported in lowercase, so `HTTP://x` is as acceptable here as it is;
 * the `scheme://` authority check keeps the original implementation's rejection of `http:x`, whose
 * `u.Host` is empty.
 */

import { lookup as dnsLookupAll } from 'node:dns/promises';

import { ipIsV4Representable, isIpInCidrList, parseIp } from '../relaykit/kit/net-ip';

/** `common/privateIPv4Nets` — the IANA IPv4 special-purpose registry. */
const PRIVATE_IPV4_NETS = [
  '0.0.0.0/8', // "This network" / 未指定
  '10.0.0.0/8', // 私有
  '100.64.0.0/10', // 运营商级 NAT / CGNAT
  '127.0.0.0/8', // 回环
  '169.254.0.0/16', // 链路本地
  '172.16.0.0/12', // 私有
  '192.0.0.0/24', // IETF 协议分配
  '192.0.2.0/24', // TEST-NET-1
  '192.168.0.0/16', // 私有
  '198.18.0.0/15', // 基准测试
  '198.51.100.0/24', // TEST-NET-2
  '203.0.113.0/24', // TEST-NET-3
  '224.0.0.0/4', // 组播
  '240.0.0.0/4', // 保留
  '255.255.255.255/32', // 受限广播
] as const;

/** `common/privateIPv6Nets` — the IANA IPv6 special-purpose registry. */
const PRIVATE_IPV6_NETS = [
  '::/128', // 未指定地址
  '::1/128', // 回环
  '::ffff:0:0/96', // IPv4-mapped
  '64:ff9b::/96', // IPv4/IPv6 translation
  '100::/64', // Discard-Only
  '2001::/23', // IETF Protocol Assignments
  '2001:db8::/32', // 文档
  'fc00::/7', // Unique Local Address (ULA)
  'fe80::/10', // 链路本地
  'ff00::/8', // 组播
] as const;

/**
 * `isPrivateIP` — a v4-representable address (dotted quad or `::ffff:a.b.c.d`)
 * takes the original implementation's `To4` branch against the IPv4 table; everything else takes the
 * IPv6 table, which already contains every address the original implementation's `IsLoopback` /
 * `IsLinkLocal*` / `IsInterfaceLocalMulticast` / `IsPrivate` predicates catch.
 */
export function isPrivateIp(ip: string): boolean {
  if (parseIp(ip) === null) return true;
  if (ipIsV4Representable(ip)) return isIpInCidrList(ip, PRIVATE_IPV4_NETS);
  return isIpInCidrList(ip, PRIVATE_IPV6_NETS);
}

/** `strconv.NumError.Error()` for the port-range messages that wrap `Atoi`. */
function atoiError(input: string): string {
  if (/^[+-]?[0-9]+$/.test(input)) {
    return `strconv.Atoi: parsing ${JSON.stringify(input)}: value out of range`;
  }
  return `strconv.Atoi: parsing ${JSON.stringify(input)}: invalid syntax`;
}

function atoi(input: string): number | null {
  if (!/^[+-]?[0-9]+$/.test(input)) return null;
  const value = Number(input);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

/**
 * `parsePortRanges` — "80", "443", "8000-9000", each entry trimmed; a range
 * expands to its ports. Throws the original implementation error text.
 */
export function parsePortRanges(portConfigs: readonly string[]): number[] {
  const ports: number[] = [];
  for (const raw of portConfigs) {
    const config = raw.trim();
    if (config === '') continue;
    if (config.includes('-')) {
      const parts = config.split('-');
      if (parts.length !== 2) throw new Error(`invalid port range format: ${config}`);
      const startPort = atoi(parts[0].trim());
      if (startPort === null) throw new Error(`invalid start port in range ${config}: ${atoiError(parts[0].trim())}`);
      const endPort = atoi(parts[1].trim());
      if (endPort === null) throw new Error(`invalid end port in range ${config}: ${atoiError(parts[1].trim())}`);
      if (startPort > endPort) {
        throw new Error(`invalid port range ${config}: start port cannot be greater than end port`);
      }
      if (startPort < 1 || startPort > 65535 || endPort < 1 || endPort > 65535) {
        throw new Error(`port range ${config} contains invalid port numbers (must be 1-65535)`);
      }
      for (let port = startPort; port <= endPort; port += 1) ports.push(port);
    } else {
      const port = atoi(config);
      if (port === null) throw new Error(`invalid port number: ${config}`);
      if (port < 1 || port > 65535) {
        throw new Error(`invalid port number ${port} (must be 1-65535)`);
      }
      ports.push(port);
    }
  }
  return ports;
}

/** `isDomainListed` — exact match or `*.suffix` wildcard, case-insensitive. */
export function isDomainListed(domain: string, list: readonly string[]): boolean {
  if (list.length === 0) return false;
  const lower = domain.toLowerCase();
  for (const raw of list) {
    const item = raw.trim().toLowerCase();
    if (item === '') continue;
    if (lower === item) return true;
    if (item.startsWith('*.')) {
      const suffix = item.slice(2);
      if (lower.endsWith(`.${suffix}`) || lower === suffix) return true;
    }
  }
  return false;
}

/** The runtime policy `NewSSRFProtectionFromFetchSetting` builds. */
export class SsrfProtection {
  readonly allowPrivateIp: boolean;
  readonly domainFilterMode: boolean; // true: 白名单, false: 黑名单
  readonly domainList: readonly string[];
  readonly ipFilterMode: boolean; // true: 白名单, false: 黑名单
  readonly ipList: readonly string[];
  readonly allowedPorts: readonly number[];
  readonly applyIpFilterForDomain: boolean;

  constructor(fields: {
    allowPrivateIp: boolean;
    domainFilterMode: boolean;
    domainList: readonly string[];
    ipFilterMode: boolean;
    ipList: readonly string[];
    allowedPorts: readonly number[];
    applyIpFilterForDomain: boolean;
  }) {
    this.allowPrivateIp = fields.allowPrivateIp;
    this.domainFilterMode = fields.domainFilterMode;
    this.domainList = fields.domainList;
    this.ipFilterMode = fields.ipFilterMode;
    this.ipList = fields.ipList;
    this.allowedPorts = fields.allowedPorts;
    this.applyIpFilterForDomain = fields.applyIpFilterForDomain;
  }

  /** `isAllowedPort` — an empty port list allows everything. */
  isAllowedPort(port: number): boolean {
    if (this.allowedPorts.length === 0) return true;
    return this.allowedPorts.includes(port);
  }

  /** `isDomainAllowed`. */
  isDomainAllowed(domain: string): boolean {
    const listed = isDomainListed(domain, this.domainList);
    return this.domainFilterMode ? listed : !listed;
  }

  /** `IsIPAccessAllowed` — private ranges first, then the CIDR filter. */
  isIpAccessAllowed(ip: string): boolean {
    if (isPrivateIp(ip) && !this.allowPrivateIp) return false;
    const listed = isIpInCidrList(ip, this.ipList);
    return this.ipFilterMode ? listed : !listed;
  }

  /** `ipAccessError` — the reason text for a blocked address. */
  ipAccessError(host: string, ip: string): string {
    if (host !== '') {
      if (isPrivateIp(ip) && !this.allowPrivateIp) {
        return `private IP address not allowed: ${host} resolves to ${ip}`;
      }
      if (this.ipFilterMode) return `ip not in whitelist: ${host} resolves to ${ip}`;
      return `ip in blacklist: ${host} resolves to ${ip}`;
    }
    if (isPrivateIp(ip) && !this.allowPrivateIp) return `private IP address not allowed: ${ip}`;
    if (this.ipFilterMode) return `ip not in whitelist: ${ip}`;
    return `ip in blacklist: ${ip}`;
  }

  /**
   * `ValidateNetworkTarget` — port, then address-literal check, then the
   * domain filter. Throws the original implementation error text; null-ish callers treat a throw as
   * "request reject".
   */
  validateNetworkTarget(rawHost: string, port: number): void {
    const host = rawHost.trim();
    if (host === '') throw new Error('invalid host');
    if (port < 1 || port > 65535) throw new Error(`invalid port: ${port}`);
    if (!this.isAllowedPort(port)) throw new Error(`port ${port} is not allowed`);

    if (parseIp(host) !== null) {
      if (!this.isIpAccessAllowed(host)) throw new Error(this.ipAccessError('', host));
      return;
    }
    if (!this.isDomainAllowed(host)) {
      if (this.domainFilterMode) throw new Error(`domain not in whitelist: ${host}`);
      throw new Error(`domain in blacklist: ${host}`);
    }
  }

  /** `ValidateResolvedIP` — the per-candidate dial-time check. */
  validateResolvedIp(host: string, ip: string): void {
    if (!this.isIpAccessAllowed(ip)) throw new Error(this.ipAccessError(host, ip));
  }

  /**
   * `ValidateURL` — scheme and target checks, then `dns.promises.lookup` with
   * every resolved address validated when `ApplyIPFilterForDomain` is on.
   */
  async validateUrl(urlStr: string): Promise<void> {
    const parsed = parseRequestUrl(urlStr);
    this.validateNetworkTarget(parsed.hostname, parsed.port);
    if (parseIp(parsed.hostname) !== null || !this.applyIpFilterForDomain) return;

    let records: { address: string; family: number }[];
    try {
      records = await dnsLookupAll(parsed.hostname, { all: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`DNS resolution failed for ${parsed.hostname}: ${message}`);
    }
    for (const record of records) {
      this.validateResolvedIp(parsed.hostname, record.address);
    }
  }
}

/** `NewSSRFProtectionFromFetchSetting` — the fetch_setting strings become the policy. */
export function newSsrfProtectionFromFetchSetting(fields: {
  allowPrivateIp: boolean;
  domainFilterMode: boolean;
  ipFilterMode: boolean;
  domainList: readonly string[];
  ipList: readonly string[];
  allowedPorts: readonly string[];
  applyIpFilterForDomain: boolean;
}): SsrfProtection {
  let allowedPortInts: number[];
  try {
    allowedPortInts = parsePortRanges(fields.allowedPorts);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`request reject - invalid port configuration: ${message}`);
  }
  return new SsrfProtection({
    allowPrivateIp: fields.allowPrivateIp,
    domainFilterMode: fields.domainFilterMode,
    domainList: fields.domainList,
    ipFilterMode: fields.ipFilterMode,
    ipList: fields.ipList,
    allowedPorts: allowedPortInts,
    applyIpFilterForDomain: fields.applyIpFilterForDomain,
  });
}

export interface ParsedRequestUrl {
  /** WHATWG hostname without brackets, empty for a non-hierarchical URL. */
  hostname: string;
  port: number;
  pathWithQuery: string;
  isHttps: boolean;
}

const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * The URL parsing half of the original implementation's `ValidateURL`: the original implementation keeps the scheme's case,
 * requires an authority (`//` right after `scheme:`) for a non-empty
 * `u.Host`, and defaults the port per scheme. WHATWG fills a host even for
 * `http:x`, so the raw string decides whether a host exists; whatever the
 * outcome, callers fetch the fields they validated.
 */
export function parseRequestUrl(urlStr: string): ParsedRequestUrl {
  const schemeMatch = SCHEME_PATTERN.exec(urlStr);
  const scheme = schemeMatch !== null ? urlStr.slice(0, schemeMatch[0].length - 1).toLowerCase() : '';
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error(`unsupported protocol: ${scheme} (only http/https allowed)`);
  }

  let url: URL;
  try {
    url = new URL(urlStr);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid URL format: ${message}`);
  }

  const isHttps = scheme === 'https';
  const hasAuthority = urlStr.slice(schemeMatch![0].length, schemeMatch![0].length + 2) === '//';
  if (!hasAuthority) {
    // The original implementation's `u.Host` is empty here: `ValidateNetworkTarget` answers `invalid host`.
    return { hostname: '', port: isHttps ? 443 : 80, pathWithQuery: '/', isHttps };
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port !== '' ? Number(url.port) : isHttps ? 443 : 80;
  return { hostname, port, pathWithQuery: `${url.pathname}${url.search}`, isHttps };
}
