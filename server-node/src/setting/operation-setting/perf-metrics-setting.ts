import { globalConfig, type ConfigSchema } from '../config/config-manager';

export interface PerfMetricsSetting {
  enabled: boolean;
  flushInterval: number;
  bucketTime: string;
  retentionDays: number;
}

const perfMetricsSetting: PerfMetricsSetting = {
  enabled: true,
  flushInterval: 5,
  bucketTime: 'hour',
  retentionDays: 0,
};

const schema = {
  enabled: { key: 'enabled', kind: 'bool' },
  flushInterval: { key: 'flush_interval', kind: 'int' },
  bucketTime: { key: 'bucket_time', kind: 'string' },
  retentionDays: { key: 'retention_days', kind: 'int' },
} as const satisfies ConfigSchema<PerfMetricsSetting>;

globalConfig.register('perf_metrics_setting', perfMetricsSetting, schema);

export function getPerfMetricsSetting(): PerfMetricsSetting {
  return perfMetricsSetting;
}
