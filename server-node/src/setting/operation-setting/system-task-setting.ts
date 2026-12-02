/**
 * `setting/operation_setting/system_task_setting.go` — how long the history of
 * finished system tasks is kept.
 */

import { tryParseGoInt } from '../../config/env-helpers';
import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `SystemTaskRetentionDaysOptionKey` — the option row that writes the field. */
export const systemTaskRetentionDaysOptionKey = 'system_task_setting.retention_days';

/** `operation_setting.SystemTaskSetting`. */
export interface SystemTaskSetting {
  /** How many days a finished task stays in the history. */
  retentionDays: number;
}

const systemTaskSetting: SystemTaskSetting = {
  retentionDays: 30,
};

const schema = {
  retentionDays: { key: 'retention_days', kind: 'int' },
} as const satisfies ConfigSchema<SystemTaskSetting>;

globalConfig.register('system_task_setting', systemTaskSetting, schema);

/** `GetSystemTaskSetting` returns the live struct, so callers see option writes. */
export function getSystemTaskSetting(): SystemTaskSetting {
  return systemTaskSetting;
}

/**
 * `ValidateSystemTaskRetentionDays` — the check an option write passes before
 * it is stored. Go returns a translatable message; this port throws the same
 * English text, which is the key the console translates.
 */
export function validateSystemTaskRetentionDays(value: string): void {
  const days = tryParseGoInt(value);
  if (days === null || days < 1) {
    throw new Error('System task history must be kept for at least 1 day');
  }
}
