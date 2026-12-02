/**
 * `setting/operation_setting/checkin_setting.go` — the daily check-in bonus.
 *
 * The quota range is a plain quota amount, so it is read through these getters
 * rather than recomputed anywhere else.
 */

import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `operation_setting.CheckinSetting`. */
export interface CheckinSetting {
  enabled: boolean;
  /** The smallest bonus, about 0.002 USD at the default quota per unit. */
  minQuota: number;
  /** The largest bonus, about 0.02 USD there. */
  maxQuota: number;
}

const checkinSetting: CheckinSetting = {
  enabled: false,
  minQuota: 1000,
  maxQuota: 10000,
};

const schema = {
  enabled: { key: 'enabled', kind: 'bool' },
  minQuota: { key: 'min_quota', kind: 'int' },
  maxQuota: { key: 'max_quota', kind: 'int' },
} as const satisfies ConfigSchema<CheckinSetting>;

globalConfig.register('checkin_setting', checkinSetting, schema);

/** `GetCheckinSetting` returns the live struct, so callers see option writes. */
export function getCheckinSetting(): CheckinSetting {
  return checkinSetting;
}

/** `IsCheckinEnabled`. */
export function isCheckinEnabled(): boolean {
  return checkinSetting.enabled;
}

/** `GetCheckinQuotaRange` — the bonus range as `[min, max]`. */
export function getCheckinQuotaRange(): [number, number] {
  return [checkinSetting.minQuota, checkinSetting.maxQuota];
}
