/**
 * +
 * the 5-second resource sampler and the
 * overload sentinel that relays refuse traffic with.
 *
 * The original implementation samples CPU/memory from the container's own cgroup quotas with a
 * gopsutil host fallback; Node has no gopsutil, so the fallbacks read
 * `os.cpus()`/`os.totalmem()` deltas (first call yields nothing, like
 * gopsutil's empty first `cpu.Percent(0)`). Disk usage stats the disk-cache
 * directory, or the temp dir when unset, through `fs.statfsSync`.
 */

import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { availableParallelism, cpus, freemem, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { getPerformanceSetting } from '../setting/operation-setting/performance-setting';

/** `common.PerformanceMonitorConfig` — the fields the monitor and sentinel read. */
export interface PerformanceMonitorConfig {
  enabled: boolean;
  cpuThreshold: number;
  memoryThreshold: number;
  diskThreshold: number;
}

/** `common.SystemStatus` — `SampledAt` zero time becomes `null`. */
export interface SystemStatus {
  cpuUsage: number;
  memoryUsage: number;
  diskUsage: number;
  sampledAt: number | null;
  // 过载判定带连续性要求：单一采样尖峰不再直接熔断，需连续多次超阈值。
  cpuOverloaded: boolean;
  memoryOverloaded: boolean;
  diskOverloaded: boolean;
}

/**
 * `common.SystemOverload` — the sentinel's overload item. It is an `Error` so
 * `NewApiError` adopts its text the way the original implementation adopts `overload.Error`.
 */
export class SystemOverload extends Error {
  constructor(
    readonly code: string,
    readonly resource: string,
    readonly usage: number,
    readonly threshold: number,
  ) {
    super(`system ${resource} overloaded (current: ${formatPercent(usage)}%, threshold: ${threshold}%)`);
  }
}

/** The original implementation's `%.1f` for the usage figure in the overload text. */
function formatPercent(usage: number): string {
  return usage.toFixed(1);
}

const CGROUP_ROOT = '/sys/fs/cgroup';
// cgroup v1 用接近 int64 上限的值表示"未限制"。
const UNLIMITED_MEMORY_BYTES = 2 ** 60;
const MONITOR_INTERVAL_MS = 5000;
// 连续 3 次采样（约 15 秒）仍高于阈值才判定过载，
// 任一采样回落到阈值以下即恢复，避免瞬时尖峰打满重试。
const OVERLOAD_CONSECUTIVE_SAMPLES = 3;
// 采样超过该时长未刷新（监控未运行或被阻塞）时，哨兵不据此熔断。
const SYSTEM_STATUS_MAX_AGE_MS = 30000;

/** `common.overloadDetector` — consecutive over-threshold samples per resource. */
export interface OverloadDetector {
  cpuSamples: number;
  memorySamples: number;
  diskSamples: number;
}

export function createOverloadDetector(): OverloadDetector {
  return { cpuSamples: 0, memorySamples: 0, diskSamples: 0 };
}

/**
 * `exceedsThreshold` — 判断采样值是否超过阈值；阈值 <= 0 表示不检查该项.
 * The original implementation compares `int(usage)` against the threshold, truncating the fraction.
 */
export function exceedsThreshold(usage: number, threshold: number): boolean {
  return threshold > 0 && Math.trunc(usage) > threshold;
}

/** `countOverloadSample` — 连续达标才放行过载，任一次回落立即清零重新累计。 */
function countOverloadSample(samples: number, over: boolean): { samples: number; overloaded: boolean } {
  if (!over) return { samples: 0, overloaded: false };
  const next = Math.min(samples + 1, OVERLOAD_CONSECUTIVE_SAMPLES);
  return { samples: next, overloaded: next === OVERLOAD_CONSECUTIVE_SAMPLES };
}

/** `overloadDetector.mark` — accumulates consecutive samples into the status flags. */
export function markOverload(detector: OverloadDetector, status: SystemStatus, config: PerformanceMonitorConfig): void {
  const cpu = countOverloadSample(detector.cpuSamples, exceedsThreshold(status.cpuUsage, config.cpuThreshold));
  detector.cpuSamples = cpu.samples;
  status.cpuOverloaded = cpu.overloaded;
  const memory = countOverloadSample(detector.memorySamples, exceedsThreshold(status.memoryUsage, config.memoryThreshold));
  detector.memorySamples = memory.samples;
  status.memoryOverloaded = memory.overloaded;
  const disk = countOverloadSample(detector.diskSamples, exceedsThreshold(status.diskUsage, config.diskThreshold));
  detector.diskSamples = disk.samples;
  status.diskOverloaded = disk.overloaded;
}

/**
 * `containerUsage` — interval state for the container's own CPU sampling.
 * Values are kept as BigInt because cgroup v1's nanosecond counter outgrows
 * IEEE-754 precision on long-lived hosts.
 */
export interface ContainerUsage {
  cgroupRoot: string;
  // schedulableCpus 是本进程可调度的逻辑 CPU 数（含 cpuset/affinity 限制）。
  schedulableCpus: number;
  cpuLastUsec: bigint | null;
  cpuLastSampled: number | null;
}

export function createContainerUsage(cgroupRoot: string, schedulableCpus: number): ContainerUsage {
  return { cgroupRoot, schedulableCpus, cpuLastUsec: null, cpuLastSampled: null };
}

/**
 * `cpuSaturation` — 相对容器可用 CPU 的使用率（百分比）。可用 CPU 取 cgroup 配额与
 * 可调度 CPU 的较小者。返回 `null` 表示当前环境没有可用的 cgroup CPU 数据，
 * 调用方应回退到宿主机口径。
 */
export function cpuSaturation(usage: ContainerUsage, now: number): number | null {
  const quotaCores = readCgroupCPUQuotaCores(usage.cgroupRoot);
  if (quotaCores === null) return null;
  let limitCores = quotaCores;
  if (usage.schedulableCpus > 0) limitCores = Math.min(limitCores, usage.schedulableCpus);
  const usageUsec = readCgroupCPUUsageUsec(usage.cgroupRoot);
  if (usageUsec === null) return null;
  if (usage.cpuLastSampled === null || usage.cpuLastUsec === null || usageUsec < usage.cpuLastUsec || now <= usage.cpuLastSampled) {
    usage.cpuLastUsec = usageUsec;
    usage.cpuLastSampled = now;
    return null;
  }
  const elapsedMs = now - usage.cpuLastSampled;
  if (elapsedMs < 1000) return null;
  const deltaUsec = usageUsec - usage.cpuLastUsec;
  usage.cpuLastUsec = usageUsec;
  usage.cpuLastSampled = now;

  const usedCores = Number(deltaUsec) / 1e6 / (elapsedMs / 1000);
  return (usedCores / limitCores) * 100;
}

/**
 * `memoryUsage` — 容器内存工作集相对上限的使用率（百分比）。
 * 工作集 = 用量 - 非活跃文件缓存，与 docker stats、kubelet 一致。返回 `null`
 * 表示内存未限制、文件不可读、或 memory.stat 缺少非活跃缓存字段，调用方回退
 * 宿主机口径。
 */
export function containerMemoryUsage(usage: ContainerUsage): number | null {
  const v2Root = usage.cgroupRoot;
  let usagePath = join(v2Root, 'memory.current');
  let limitPath = join(v2Root, 'memory.max');
  let statPath = join(v2Root, 'memory.stat');
  let inactiveFileKey = 'inactive_file';
  if (!existsSync(usagePath)) {
    const v1Dir = join(v2Root, 'memory');
    usagePath = join(v1Dir, 'memory.usage_in_bytes');
    limitPath = join(v1Dir, 'memory.limit_in_bytes');
    statPath = join(v1Dir, 'memory.stat');
    inactiveFileKey = 'total_inactive_file';
  }

  // cgroup v2 未限制时 memory.max 为 "max"，解析失败即视为不可用。
  const limit = readCgroupUint(limitPath);
  if (limit === null || limit === 0 || limit >= UNLIMITED_MEMORY_BYTES) return null;
  const current = readCgroupUint(usagePath);
  if (current === null) return null;
  const inactiveFile = readCgroupStatValue(statPath, inactiveFileKey);
  if (inactiveFile === null) return null;
  // 用量与 memory.stat 不是同一时刻的快照，缓存可能短暂大于用量，按 0 处理防止下溢。
  const workingSet = current - Math.min(inactiveFile, current);
  return (workingSet / limit) * 100;
}

/** `readCgroupCPUQuotaCores` — 返回 cgroup CPU 配额（核）。`null` 表示未限制或不可读。 */
function readCgroupCPUQuotaCores(cgroupRoot: string): number | null {
  const v2Path = join(cgroupRoot, 'cpu.max');
  if (existsSync(v2Path)) {
    const raw = readCgroupText(v2Path);
    if (raw === null) return null;
    const line = raw.trim();
    const space = line.indexOf(' ');
    const quotaText = space === -1 ? line : line.slice(0, space);
    const periodText = space === -1 ? '' : line.slice(space + 1).trim();
    if (space === -1 || quotaText === 'max') return null;
    const quota = parseCgroupUint(quotaText);
    if (quota === null || quota === 0n) return null;
    const period = parseCgroupUint(periodText);
    if (period === null || period === 0n) return null;
    return Number(quota) / Number(period);
  }

  // cgroup v1 未限制时 cfs_quota_us 为 -1，解析失败即视为不可用。
  const v1Dir = join(cgroupRoot, 'cpu');
  const quota = readCgroupUint(join(v1Dir, 'cpu.cfs_quota_us'));
  if (quota === null || quota === 0) return null;
  const period = readCgroupUint(join(v1Dir, 'cpu.cfs_period_us'));
  if (period === null || period === 0) return null;
  return quota / period;
}

function readCgroupCPUUsageUsec(cgroupRoot: string): bigint | null {
  const v2Path = join(cgroupRoot, 'cpu.stat');
  if (existsSync(v2Path)) {
    return readCgroupStatUint(v2Path, 'usage_usec');
  }
  // cgroup v1 的 cpuacct.usage 单位是纳秒；纳秒计数超出 IEEE-754 精度，
  // 直接以 BigInt 解析再换算微秒。
  const nanos = readCgroupRawUint(join(cgroupRoot, 'cpuacct', 'cpuacct.usage'));
  return nanos === null ? null : nanos / 1000n;
}

function readCgroupText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** `readCgroupUint` — 读取只含一个无符号整数的 cgroup 文件。 */
function readCgroupUint(path: string): number | null {
  const value = readCgroupRawUint(path);
  return value === null ? null : Number(value);
}

function readCgroupRawUint(path: string): bigint | null {
  const raw = readCgroupText(path);
  return raw === null ? null : parseCgroupUint(raw.trim());
}

function parseCgroupUint(raw: string): bigint | null {
  if (!/^\d+$/.test(raw)) return null;
  return BigInt(raw);
}

/** `readCgroupStatValue` — 从 "key value" 逐行格式的 cgroup 统计文件中读取一项。 */
function readCgroupStatValue(path: string, key: string): number | null {
  const value = readCgroupStatUint(path, key);
  return value === null ? null : Number(value);
}

function readCgroupStatUint(path: string, key: string): bigint | null {
  const raw = readCgroupText(path);
  if (raw === null) return null;
  for (const line of raw.split('\n')) {
    const space = line.indexOf(' ');
    if (space === -1) continue;
    const name = line.slice(0, space);
    if (name !== key) continue;
    return parseCgroupUint(line.slice(space + 1).trim());
  }
  return null;
}

/** `common.DiskSpaceInfo`. */
export interface DiskSpaceInfo {
  total: number;
  free: number;
  used: number;
  usedPercent: number;
}

const EMPTY_DISK_SPACE: DiskSpaceInfo = { total: 0, free: 0, used: 0, usedPercent: 0 };

/** `GetDiskSpaceInfo` — 缓存目录所在磁盘的空间信息；statfs 失败时返回零值。 */
export function getDiskSpaceInfo(): DiskSpaceInfo {
  let cachePath = getPerformanceSetting().diskCachePath;
  if (cachePath === '') cachePath = tmpdir();
  let stat: { blocks: number; bsize: number; bavail: number; bfree: number };
  try {
    stat = statfsSync(cachePath);
  } catch {
    return EMPTY_DISK_SPACE;
  }
  const bsize = Number(stat.bsize);
  const total = Number(stat.blocks) * bsize;
  const free = Number(stat.bavail) * bsize;
  const used = total - Number(stat.bfree) * bsize;
  return {
    total,
    free,
    used,
    usedPercent: total > 0 ? (used / total) * 100 : 0,
  };
}

/** `monitorConfig` — the original implementation's `GetPerformanceMonitorConfig` against the live setting. */
function monitorConfig(): PerformanceMonitorConfig {
  const setting = getPerformanceSetting();
  return {
    enabled: setting.monitorEnabled,
    cpuThreshold: setting.monitorCpuThreshold,
    memoryThreshold: setting.monitorMemoryThreshold,
    diskThreshold: setting.monitorDiskThreshold,
  };
}

/**
 * `CheckSystemOverload` — 返回哨兵应据以熔断的过载项。监控关闭、采样缺失或已超过
 * 最大时长时返回 `null`。过载标记来自连续采样，阈值按当前配置复核，运行时关闭或
 * 调高阈值后立即放行，不必等待下一次采样。
 */
export function checkSystemOverload(status: SystemStatus, config: PerformanceMonitorConfig, now: number): SystemOverload | null {
  if (!config.enabled || status.sampledAt === null || now - status.sampledAt > SYSTEM_STATUS_MAX_AGE_MS) return null;
  if (status.cpuOverloaded && exceedsThreshold(status.cpuUsage, config.cpuThreshold)) {
    return new SystemOverload('system_cpu_overloaded', 'cpu', status.cpuUsage, config.cpuThreshold);
  }
  if (status.memoryOverloaded && exceedsThreshold(status.memoryUsage, config.memoryThreshold)) {
    return new SystemOverload('system_memory_overloaded', 'memory', status.memoryUsage, config.memoryThreshold);
  }
  if (status.diskOverloaded && exceedsThreshold(status.diskUsage, config.diskThreshold)) {
    return new SystemOverload('system_disk_overloaded', 'disk', status.diskUsage, config.diskThreshold);
  }
  return null;
}

/**
 * `StartSystemMonitor` 的宿主：master 与副本同样启动（原实现无
 * master 门槛），关闭时停掉采样循环。
 */
@Injectable()
export class SystemMonitorService implements OnModuleInit, OnModuleDestroy {
  private status: SystemStatus = emptyStatus(null);
  private usage = createContainerUsage(CGROUP_ROOT, availableParallelism());
  private detector = createOverloadDetector();
  private timer: NodeJS.Timeout | null = null;

  onModuleInit(): void {
    this.start();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** `StartSystemMonitor` — 先采样一次，然后每 5 秒循环。 */
  start(): void {
    if (this.timer !== null) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), MONITOR_INTERVAL_MS);
    this.timer.unref();
  }

  /** `GetSystemStatus` — 当前系统状态. */
  getSystemStatus(): SystemStatus {
    return this.status;
  }

  /** The original implementation 中间件的 `checkSystemPerformance` 查询。 */
  checkSystemOverload(): SystemOverload | null {
    return checkSystemOverload(this.status, monitorConfig(), Date.now());
  }

  private tick(): void {
    const config = monitorConfig();
    if (!config.enabled) {
      this.detector = createOverloadDetector();
      this.status = emptyStatus(Date.now());
      return;
    }
    const status = this.collect();
    markOverload(this.detector, status, config);
    this.status = status;
  }

  /** `collectSystemStatus` — CPU/内存优先容器口径，不可用时回退宿主机口径。 */
  private collect(): SystemStatus {
    const now = Date.now();
    const status = emptyStatus(now);
    const cpu = cpuSaturation(this.usage, now);
    if (cpu !== null) {
      status.cpuUsage = cpu;
    } else {
      const host = hostCpuPercent();
      if (host !== null) status.cpuUsage = host;
    }
    const memory = containerMemoryUsage(this.usage);
    if (memory !== null) {
      status.memoryUsage = memory;
    } else {
      const host = hostMemoryPercent();
      if (host !== null) status.memoryUsage = host;
    }
    const diskInfo = getDiskSpaceInfo();
    if (diskInfo.total > 0) {
      status.diskUsage = diskInfo.usedPercent;
    }
    return status;
  }
}

function emptyStatus(sampledAt: number | null): SystemStatus {
  return { cpuUsage: 0, memoryUsage: 0, diskUsage: 0, sampledAt, cpuOverloaded: false, memoryOverloaded: false, diskOverloaded: false };
}

/**
 * gopsutil `cpu.Percent(0, false)` 的替代：累计 `os.cpus()` 时间片求区间占用，
 * 首次调用只建立基线（gopsutil 返回空切片，同样不产出百分比）。Node 的
 * `os.cpus()` 没有 iowait 字段，忙碌时间按 总量-idle 计算。与 gopsutil 一样，
 * 最后一次采样是进程级状态。
 */
let hostCpuLast: { busy: number; total: number } | null = null;

function hostCpuPercent(): number | null {
  let busy = 0;
  let total = 0;
  for (const core of cpus()) {
    const times = core.times;
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    total += all;
    busy += all - times.idle;
  }
  const last = hostCpuLast;
  hostCpuLast = { busy, total };
  if (last === null || total <= last.total) return null;
  const deltaTotal = total - last.total;
  if (deltaTotal <= 0) return null;
  return ((busy - last.busy) / deltaTotal) * 100;
}

/** gopsutil `mem.VirtualMemory().UsedPercent` 的替代：按 OS 报告的空闲内存估算。 */
function hostMemoryPercent(): number | null {
  const total = totalmem();
  if (total <= 0) return null;
  return ((total - freemem()) / total) * 100;
}
