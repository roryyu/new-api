/**
 * `setting/operation_setting/general_setting.go` — the site-wide display settings.
 *
 * `quota_display_type` decides how every quota the gateway prints is rendered,
 * so `logQuota`/`formatQuota` and the console's money columns all read this one
 * struct. Go registers it into `config.GlobalConfig` in `init()`, which is how a
 * write from the console replaces a field; the registry is here too, and the
 * option rows that feed it arrive with the control plane.
 */

import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `operation_setting.QuotaDisplayType*` (`general_setting.go:6-11`). */
export const QuotaDisplayType = {
  USD: 'USD',
  CNY: 'CNY',
  TOKENS: 'TOKENS',
  CUSTOM: 'CUSTOM',
} as const;

export type QuotaDisplayType = (typeof QuotaDisplayType)[keyof typeof QuotaDisplayType];

/** `operation_setting.GeneralSetting`. */
export interface GeneralSetting {
  docsLink: string;
  pingIntervalEnabled: boolean;
  pingIntervalSeconds: number;
  /** USD / CNY / TOKENS / CUSTOM. */
  quotaDisplayType: string;
  customCurrencySymbol: string;
  /** 1 USD = this many custom currency units. */
  customCurrencyExchangeRate: number;
}

/** The defaults of `general_setting.go:26-33`. */
export const generalSetting: GeneralSetting = {
  docsLink: 'https://docs.newapi.pro',
  pingIntervalEnabled: false,
  pingIntervalSeconds: 60,
  quotaDisplayType: QuotaDisplayType.USD,
  customCurrencySymbol: '¤',
  customCurrencyExchangeRate: 1,
};

const schema = {
  docsLink: { key: 'docs_link', kind: 'string' },
  pingIntervalEnabled: { key: 'ping_interval_enabled', kind: 'bool' },
  pingIntervalSeconds: { key: 'ping_interval_seconds', kind: 'int' },
  quotaDisplayType: { key: 'quota_display_type', kind: 'string' },
  customCurrencySymbol: { key: 'custom_currency_symbol', kind: 'string' },
  customCurrencyExchangeRate: { key: 'custom_currency_exchange_rate', kind: 'float' },
} as const satisfies ConfigSchema<GeneralSetting>;

globalConfig.register('general_setting', generalSetting, schema);

/** `GetGeneralSetting` returns the live struct, so callers see option writes. */
export function getGeneralSetting(): GeneralSetting {
  return generalSetting;
}

/** `IsCurrencyDisplay` — anything but TOKENS shows money. */
export function isCurrencyDisplay(): boolean {
  return generalSetting.quotaDisplayType !== QuotaDisplayType.TOKENS;
}

/** `IsCNYDisplay`. */
export function isCNYDisplay(): boolean {
  return generalSetting.quotaDisplayType === QuotaDisplayType.CNY;
}

export function getQuotaDisplayType(): string {
  return generalSetting.quotaDisplayType;
}

/** `GetCurrencySymbol` — the symbol of the current display type, empty for TOKENS. */
export function getCurrencySymbol(): string {
  switch (generalSetting.quotaDisplayType) {
    case QuotaDisplayType.USD:
      return '$';
    case QuotaDisplayType.CNY:
      return '¥';
    case QuotaDisplayType.CUSTOM:
      return generalSetting.customCurrencySymbol !== '' ? generalSetting.customCurrencySymbol : '¤';
    default:
      return '';
  }
}

/** `GetUsdToCurrencyRate` — the X in `1 USD = X <currency>`; TOKENS has no rate. */
export function getUsdToCurrencyRate(usdToCny: number): number {
  switch (generalSetting.quotaDisplayType) {
    case QuotaDisplayType.USD:
      return 1;
    case QuotaDisplayType.CNY:
      return usdToCny;
    case QuotaDisplayType.CUSTOM:
      return generalSetting.customCurrencyExchangeRate > 0 ? generalSetting.customCurrencyExchangeRate : 1;
    default:
      return 1;
  }
}
