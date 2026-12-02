/**
 * `TRUSTED_PROXIES` resolution, ported from `common/trusted_proxies.go`.
 *
 * Gin refuses to start on an invalid value, so the Node port validates the same
 * way instead of letting Express fail per request. Entry validation is
 * `gin@v1.9.1` `prepareTrustedCIDRs`, which reads an entry as a CIDR when it
 * holds a `/` and otherwise as a bare address, and reports Go's
 * `net.ParseError` text; `common.ConfigureTrustedProxies` prefixes it with
 * `invalid TRUSTED_PROXIES: `.
 */

import { trustedProxyError } from '../relaykit/kit/net-ip';
import { sysLog } from '../common/sys-log';
import { logText } from '../common/log-text';

export const DEFAULT_TRUSTED_PROXY_CIDRS = [
  '127.0.0.0/8',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  'fc00::/7',
];

/** `common.ResolveTrustedProxies`: an unset value installs the compatibility defaults. */
export function resolveTrustedProxies(raw: string): { cidrs: string[]; usedDefaults: boolean } {
  const value = raw.trim();
  if (value === '') {
    sysLog(
      logText(
        'WARNING: TRUSTED_PROXIES is unset or blank; trusting loopback, RFC 1918, and IPv6 ULA proxy addresses for compatibility. Set TRUSTED_PROXIES=none to trust no proxies, or configure explicit proxy IPs/CIDRs to replace these defaults.',
      ),
    );
    return { cidrs: [...DEFAULT_TRUSTED_PROXY_CIDRS], usedDefaults: true };
  }
  if (value.toLowerCase() === 'none') return { cidrs: [], usedDefaults: false };

  const cidrs: string[] = [];
  for (const part of value.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    if (entry.toLowerCase() === 'none') throw new Error('TRUSTED_PROXIES=none must be used alone');
    const error = trustedProxyError(entry);
    if (error !== null) throw new Error(`invalid TRUSTED_PROXIES: ${error}`);
    cidrs.push(entry);
  }
  if (cidrs.length === 0) throw new Error('TRUSTED_PROXIES does not contain an IP address or CIDR');
  return { cidrs, usedDefaults: false };
}
