/**
 * `setting/operation_setting/log_setting.go` — how far a regular user may reach
 * into their own usage logs, and whether they may export them.
 *
 * Administrators are not limited by `user_export_enabled`; that rule lives in
 * the log controller, and this struct only carries the user-facing half.
 */

import { tryParseGoInt } from '../../config/env-helpers';
import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `LogMaxRangeDaysOptionKey` — the option row that writes the range. */
export const logMaxRangeDaysOptionKey = 'log_setting.max_range_days';

/** `operation_setting.LogSetting`. */
export interface LogSetting {
  /** Lets regular users export their own usage logs. */
  userExportEnabled: boolean;
  /** The longest range a user may search or export, in days. */
  maxRangeDays: number;
}

const logSetting: LogSetting = {
  userExportEnabled: true,
  maxRangeDays: 365,
};

const schema = {
  userExportEnabled: { key: 'user_export_enabled', kind: 'bool' },
  maxRangeDays: { key: 'max_range_days', kind: 'int' },
} as const satisfies ConfigSchema<LogSetting>;

globalConfig.register('log_setting', logSetting, schema);

/** `GetLogSetting` returns the live struct, so callers see option writes. */
export function getLogSetting(): LogSetting {
  return logSetting;
}

/**
 * `LogSetting.MaxRangeSeconds` — a one-day floor, because a range of zero would
 * make every user query match nothing.
 */
export function maxRangeSeconds(): number {
  return Math.max(logSetting.maxRangeDays, 1) * 24 * 60 * 60;
}

/**
 * `ValidateLogMaxRangeDays` — the check an option write passes before it is
 * stored, reported in the English text the console translates.
 */
export function validateLogMaxRangeDays(value: string): void {
  const days = tryParseGoInt(value);
  if (days === null || days < 1) {
    throw new Error('The longest log time range must be at least 1 day');
  }
}
