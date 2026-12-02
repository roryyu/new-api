/**
 * `setting/system_setting/fetch_setting.go` — the persisted SSRF policy for
 * every outbound fetch the gateway makes on behalf of a user-controlled URL.
 *
 * `NewSSRFProtectionFromFetchSetting` turns these strings into the runtime
 * policy in `common/ssrf-protection.ts`; the split keeps the options layer as
 * plain strings (what the options table stores) and the validation layer as
 * parsed ports and CIDR checks.
 */

import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `system_setting.FetchSetting`. */
export interface FetchSetting {
  /** 是否启用SSRF防护. */
  enableSsrfProtection: boolean;
  allowPrivateIp: boolean;
  /** 域名过滤模式，true: 白名单模式，false: 黑名单模式. */
  domainFilterMode: boolean;
  /** IP过滤模式，true: 白名单模式，false: 黑名单模式. */
  ipFilterMode: boolean;
  /** domain format, e.g. example.com, *.example.com. */
  domainList: string[];
  /** CIDR format. */
  ipList: string[];
  /** port range format, e.g. 80, 443, 8000-9000. */
  allowedPorts: string[];
  /** 对域名启用IP过滤（实验性）. */
  applyIpFilterForDomain: boolean;
}

const fetchSetting: FetchSetting = {
  enableSsrfProtection: true, // 默认开启SSRF防护
  allowPrivateIp: false,
  domainFilterMode: false,
  ipFilterMode: false,
  domainList: [],
  ipList: [],
  allowedPorts: ['80', '443', '8080', '8443'],
  applyIpFilterForDomain: true,
};

const schema = {
  enableSsrfProtection: { key: 'enable_ssrf_protection', kind: 'bool' },
  allowPrivateIp: { key: 'allow_private_ip', kind: 'bool' },
  domainFilterMode: { key: 'domain_filter_mode', kind: 'bool' },
  ipFilterMode: { key: 'ip_filter_mode', kind: 'bool' },
  domainList: { key: 'domain_list', kind: 'array' },
  ipList: { key: 'ip_list', kind: 'array' },
  allowedPorts: { key: 'allowed_ports', kind: 'array' },
  applyIpFilterForDomain: { key: 'apply_ip_filter_for_domain', kind: 'bool' },
} as const satisfies ConfigSchema<FetchSetting>;

globalConfig.register('fetch_setting', fetchSetting, schema);

/** `GetFetchSetting` returns the live struct, so callers see option writes. */
export function getFetchSetting(): FetchSetting {
  return fetchSetting;
}
