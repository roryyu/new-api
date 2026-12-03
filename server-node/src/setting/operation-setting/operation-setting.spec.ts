/**
 * The settings layer as the control plane sees it: the modules register
 * themselves into `globalConfig`, an option row then rewrites a live field, and
 * `GetMonitorSetting` keeps applying the environment overrides the original implementation applies.
 */

import { globalConfig } from '../config/config-manager';
import { getCheckinSetting } from './checkin-setting';
import { getGeneralSetting, QuotaDisplayType } from './general-setting';
import { getLogSetting, maxRangeSeconds, validateLogMaxRangeDays } from './log-setting';
import {
  ChannelTestMode,
  getMonitorSetting,
  normalizeChannelTestConcurrency,
  validateChannelTestConcurrency,
} from './monitor-setting';
import { getPaymentSetting } from './payment-setting';
import { getQuotaSetting, inputPreConsumeMultiplier, validateQuotaOption } from './quota-setting';
import { getSystemTaskSetting, validateSystemTaskRetentionDays } from './system-task-setting';
import { getMaxUserTokens } from './token-setting';
import './index';

const registeredNames = [
  'checkin_setting',
  'general_setting',
  'log_setting',
  'monitor_setting',
  'payment_setting',
  'quota_setting',
  'system_task_setting',
  'token_setting',
];

let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  originalEnv = { ...process.env };
});

afterEach(() => {
  process.env = originalEnv;
});

describe('the settings registry', () => {
  it('holds every operation_setting struct the original implementation registers', () => {
    expect(globalConfig.names().filter((name) => registeredNames.includes(name))).toEqual(registeredNames);
    expect(Object.keys(globalConfig.exportAllConfigs())).toEqual(
      expect.arrayContaining([
        'general_setting.quota_display_type',
        'checkin_setting.min_quota',
        'monitor_setting.channel_test_concurrency',
        'quota_setting.pre_consume_multiplier',
        'system_task_setting.retention_days',
        'log_setting.max_range_days',
        'token_setting.max_user_tokens',
      ]),
    );
  });

  it('writes a live field from an option row, and every reader sees it', () => {
    globalConfig.loadFromDb({
      'general_setting.quota_display_type': QuotaDisplayType.CNY,
      'checkin_setting.min_quota': '2000.000000',
      'token_setting.max_user_tokens': '50',
    });
    expect(getGeneralSetting().quotaDisplayType).toBe(QuotaDisplayType.CNY);
    // An integer field accepts the float spelling the console used to write.
    expect(getCheckinSetting().minQuota).toBe(2000);
    expect(getMaxUserTokens()).toBe(50);

    globalConfig.loadFromDb({
      'general_setting.quota_display_type': QuotaDisplayType.USD,
      'checkin_setting.min_quota': '1000',
      'token_setting.max_user_tokens': '1000',
    });
  });

  it('keeps a field at its previous value when the option text will not parse', () => {
    globalConfig.loadFromDb({ 'log_setting.max_range_days': 'forever' });
    expect(getLogSetting().maxRangeDays).toBe(365);
    expect(maxRangeSeconds()).toBe(365 * 86400);
  });

  it('carries the amount discount map whose the original implementation keys are integers', () => {
    // `map[int]float64` arrives through JSON, so the port holds string keys and
    // the amount is the text a reader looks up.
    globalConfig.loadFromDb({ 'payment_setting.amount_discount': '{"100":0.9,"50":0.95}' });
    expect(getPaymentSetting().amountDiscount['100']).toBe(0.9);
    expect(getPaymentSetting().amountOptions).toEqual([10, 20, 50, 100, 200, 500]);
    globalConfig.loadFromDb({ 'payment_setting.amount_discount': '{}' });
    expect(getPaymentSetting().amountDiscount).toEqual({});
  });
});

describe('monitor_setting', () => {
  it('lets CHANNEL_TEST_ENABLED override the schedule CHANNEL_TEST_FREQUENCY pinned', () => {
    process.env.CHANNEL_TEST_ENABLED = 'false';
    process.env.CHANNEL_TEST_FREQUENCY = '5';
    globalConfig.loadFromDb({
      'monitor_setting.auto_test_channel_enabled': 'true',
      'monitor_setting.auto_test_channel_minutes': '20',
    });
    const setting = getMonitorSetting();
    expect(setting.autoTestChannelEnabled).toBe(false);
    expect(setting.autoTestChannelMinutes).toBe(5);
    expect(setting.channelTestMode).toBe(ChannelTestMode.scheduledAll);
  });

  it('enables a disabled schedule from the environment alone', () => {
    process.env.CHANNEL_TEST_ENABLED = 'true';
    globalConfig.loadFromDb({
      'monitor_setting.auto_test_channel_enabled': 'false',
      'monitor_setting.auto_test_channel_minutes': '12',
    });
    const setting = getMonitorSetting();
    expect(setting.autoTestChannelEnabled).toBe(true);
    expect(setting.autoTestChannelMinutes).toBe(12);
  });

  it('treats an empty variable as unparsable rather than as a value', () => {
    process.env.CHANNEL_TEST_ENABLED = '';
    process.env.CHANNEL_TEST_FREQUENCY = '';
    globalConfig.loadFromDb({
      'monitor_setting.auto_test_channel_enabled': 'true',
      'monitor_setting.channel_test_mode': ChannelTestMode.autoBanOnly,
    });
    const setting = getMonitorSetting();
    expect(setting.autoTestChannelEnabled).toBe(true);
    expect(setting.channelTestMode).toBe(ChannelTestMode.autoBanOnly);
  });

  it('normalizes concurrency to the safe default below and the ceiling above', () => {
    expect(normalizeChannelTestConcurrency(0)).toBe(1);
    expect(normalizeChannelTestConcurrency(-3)).toBe(1);
    expect(normalizeChannelTestConcurrency(8)).toBe(8);
    expect(normalizeChannelTestConcurrency(33)).toBe(32);
  });

  it('refuses a concurrency an option write cannot hold', () => {
    expect(() => validateChannelTestConcurrency('1')).not.toThrow();
    expect(() => validateChannelTestConcurrency('32')).not.toThrow();
    for (const value of ['0', '33', '1.5', '']) {
      expect(() => validateChannelTestConcurrency(value)).toThrow(
        'channel test concurrency must be between 1 and 32',
      );
    }
  });
});

describe('option validators', () => {
  it('requires a retention range of at least one day', () => {
    expect(() => validateSystemTaskRetentionDays('30')).not.toThrow();
    expect(() => validateLogMaxRangeDays('1')).not.toThrow();
    expect(() => validateSystemTaskRetentionDays('0')).toThrow(
      'System task history must be kept for at least 1 day',
    );
    expect(() => validateLogMaxRangeDays('0')).toThrow('The longest log time range must be at least 1 day');
    expect(() => validateLogMaxRangeDays('1.5')).toThrow('The longest log time range must be at least 1 day');
  });

  it('keeps a reservation multiplier finite and above zero', () => {
    expect(() => validateQuotaOption('quota_setting.trust_quota_usd', '0')).not.toThrow();
    expect(() => validateQuotaOption('quota_setting.pre_consume_multiplier', '1.5')).not.toThrow();
    expect(() => validateQuotaOption('quota_setting.trust_quota_usd', '-1')).toThrow(
      'quota_setting.trust_quota_usd must be a finite non-negative number',
    );
    expect(() => validateQuotaOption('quota_setting.pre_consume_multiplier', 'NaN')).toThrow(
      'quota_setting.pre_consume_multiplier must be a finite non-negative number',
    );
    expect(() => validateQuotaOption('quota_setting.pre_consume_multiplier', '0')).toThrow(
      'quota_setting.pre_consume_multiplier must be greater than zero',
    );
    // A key this validator does not own passes untouched, even with junk text.
    expect(() => validateQuotaOption('quota_setting.enable_free_model_pre_consume', 'junk')).not.toThrow();
  });

  it('refuses to reserve with a multiplier the registry left unusable', () => {
    expect(inputPreConsumeMultiplier()).toBe(1);
    globalConfig.loadFromDb({ 'quota_setting.pre_consume_multiplier': '"zero"' });
    expect(getQuotaSetting().preConsumeMultiplier).toBe(1);
    globalConfig.loadFromDb({ 'quota_setting.pre_consume_multiplier': '0' });
    expect(() => inputPreConsumeMultiplier()).toThrow(
      'pre-consume multiplier must be a finite number greater than zero',
    );
    globalConfig.loadFromDb({ 'quota_setting.pre_consume_multiplier': '1' });
  });
});
