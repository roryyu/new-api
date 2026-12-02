/**
 * `setting/performance_setting/config.go` — disk-cache sizing and the
 * performance monitor thresholds.
 *
 * Go registers the struct in `config.GlobalConfig` and `syncToCommon` mirrors
 * the monitor fields into `common.SetPerformanceMonitorConfig` (an atomic
 * copy). The Node config manager mutates the registered object in place, so
 * the monitor reads this object directly and every update is live without the
 * extra copy.
 */

import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `performance_setting.PerformanceSetting`. */
export interface PerformanceSetting {
  /** 是否启用磁盘缓存（磁盘换内存）. */
  diskCacheEnabled: boolean;
  /** 触发磁盘缓存的请求体大小阈值（MB）. */
  diskCacheThresholdMb: number;
  /** 磁盘缓存最大总大小（MB）. */
  diskCacheMaxSizeMb: number;
  /** 磁盘缓存目录. */
  diskCachePath: string;
  /** 是否启用性能监控. */
  monitorEnabled: boolean;
  /** CPU 使用率阈值（%）. */
  monitorCpuThreshold: number;
  /** 内存使用率阈值（%）. */
  monitorMemoryThreshold: number;
  /** 磁盘使用率阈值（%）. */
  monitorDiskThreshold: number;
}

const performanceSetting: PerformanceSetting = {
  diskCacheEnabled: false,
  diskCacheThresholdMb: 10,
  diskCacheMaxSizeMb: 1024,
  diskCachePath: '',
  monitorEnabled: true,
  monitorCpuThreshold: 90,
  monitorMemoryThreshold: 90,
  monitorDiskThreshold: 95,
};

const schema = {
  diskCacheEnabled: { key: 'disk_cache_enabled', kind: 'bool' },
  diskCacheThresholdMb: { key: 'disk_cache_threshold_mb', kind: 'int' },
  diskCacheMaxSizeMb: { key: 'disk_cache_max_size_mb', kind: 'int' },
  diskCachePath: { key: 'disk_cache_path', kind: 'string' },
  monitorEnabled: { key: 'monitor_enabled', kind: 'bool' },
  monitorCpuThreshold: { key: 'monitor_cpu_threshold', kind: 'int' },
  monitorMemoryThreshold: { key: 'monitor_memory_threshold', kind: 'int' },
  monitorDiskThreshold: { key: 'monitor_disk_threshold', kind: 'int' },
} as const satisfies ConfigSchema<PerformanceSetting>;

globalConfig.register('performance_setting', performanceSetting, schema);

export function getPerformanceSetting(): PerformanceSetting {
  return performanceSetting;
}
