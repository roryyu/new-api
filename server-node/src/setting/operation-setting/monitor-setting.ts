/**
 * `setting/operation_setting/monitor_setting.go` — the scheduled channel test.
 *
 * `GetMonitorSetting` is not a pure getter in Go: it applies the two
 * `CHANNEL_TEST_*` variables to the live struct on every call, normalizes the
 * mode and the concurrency, and returns that same struct. Reproducing that
 * matters because a deployment can pin the schedule through the environment and
 * the console cannot then turn it off.
 */

import { tryParseGoBool, tryParseGoInt } from '../../config/env-helpers';
import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `operation_setting.ChannelTestMode*`. */
export const ChannelTestMode = {
  scheduledAll: 'scheduled_all',
  autoBanOnly: 'auto_ban_only',
  passiveRecovery: 'passive_recovery',
} as const;

/** `ChannelTestConcurrencyOptionKey` — the option row that writes the field. */
export const channelTestConcurrencyOptionKey = 'channel_test_concurrency';

/** `DefaultChannelTestConcurrency` — what a missing or impossible value becomes. */
export const defaultChannelTestConcurrency = 1;

/** `MaxChannelTestConcurrency` — the ceiling one gateway will run at. */
export const maxChannelTestConcurrency = 32;

/** `operation_setting.MonitorSetting`. */
export interface MonitorSetting {
  autoTestChannelEnabled: boolean;
  /** The interval of the scheduled test, in minutes. */
  autoTestChannelMinutes: number;
  /** `scheduled_all`, `auto_ban_only` or `passive_recovery`. */
  channelTestMode: string;
  /** How many channels a single test run may probe at once. */
  channelTestConcurrency: number;
}

const monitorSetting: MonitorSetting = {
  autoTestChannelEnabled: false,
  autoTestChannelMinutes: 10,
  channelTestMode: ChannelTestMode.scheduledAll,
  channelTestConcurrency: defaultChannelTestConcurrency,
};

const schema = {
  autoTestChannelEnabled: { key: 'auto_test_channel_enabled', kind: 'bool' },
  autoTestChannelMinutes: { key: 'auto_test_channel_minutes', kind: 'float' },
  channelTestMode: { key: 'channel_test_mode', kind: 'string' },
  channelTestConcurrency: { key: 'channel_test_concurrency', kind: 'int' },
} as const satisfies ConfigSchema<MonitorSetting>;

globalConfig.register('monitor_setting', monitorSetting, schema);

/**
 * `GetMonitorSetting` — the live struct after the environment overrides and the
 * normalization Go applies to it.
 */
export function getMonitorSetting(): MonitorSetting {
  const frequencyRaw = process.env['CHANNEL_TEST_FREQUENCY'] ?? '';
  const frequency = frequencyRaw === '' ? null : tryParseGoInt(frequencyRaw);
  if (frequency !== null && frequency > 0) {
    monitorSetting.autoTestChannelEnabled = true;
    monitorSetting.autoTestChannelMinutes = frequency;
    monitorSetting.channelTestMode = ChannelTestMode.scheduledAll;
  }
  // `os.LookupEnv`, so an empty value is set-but-unparsable rather than absent,
  // and only a value `strconv.ParseBool` accepts overrides the saved one.
  const enabledRaw = process.env['CHANNEL_TEST_ENABLED'];
  if (enabledRaw !== undefined) {
    const enabled = tryParseGoBool(enabledRaw);
    if (enabled !== null) monitorSetting.autoTestChannelEnabled = enabled;
  }
  if (
    monitorSetting.channelTestMode !== ChannelTestMode.autoBanOnly &&
    monitorSetting.channelTestMode !== ChannelTestMode.passiveRecovery
  ) {
    monitorSetting.channelTestMode = ChannelTestMode.scheduledAll;
  }
  monitorSetting.channelTestConcurrency = normalizeChannelTestConcurrency(monitorSetting.channelTestConcurrency);
  return monitorSetting;
}

/** `NormalizeChannelTestConcurrency` — the safe default below, the ceiling above. */
export function normalizeChannelTestConcurrency(concurrency: number): number {
  if (concurrency < 1) return defaultChannelTestConcurrency;
  if (concurrency > maxChannelTestConcurrency) return maxChannelTestConcurrency;
  return concurrency;
}

/**
 * `ValidateChannelTestConcurrency` — the check an option write passes before it
 * is stored, reported in the English text the console translates.
 */
export function validateChannelTestConcurrency(value: string): void {
  const concurrency = tryParseGoInt(value);
  if (concurrency === null || concurrency < 1 || concurrency > maxChannelTestConcurrency) {
    throw new Error(`channel test concurrency must be between 1 and ${maxChannelTestConcurrency}`);
  }
}
