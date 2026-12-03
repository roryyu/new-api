import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { describe, expect, it } from '@jest/globals';

import {
  checkSystemOverload,
  containerMemoryUsage,
  cpuSaturation,
  createContainerUsage,
  createOverloadDetector,
  markOverload,
  type PerformanceMonitorConfig,
  type SystemStatus,
} from './system-monitor';

function writeTestCgroupFile(root: string, name: string, content: string): void {
  const path = join(root, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

function newTestContainerUsage(files: Record<string, string>, schedulableCpus = 4) {
  const root = mkdtempSync(join(tmpdir(), 'cgroup-test-'));
  for (const [name, content] of Object.entries(files)) writeTestCgroupFile(root, name, content);
  return createContainerUsage(root, schedulableCpus);
}

const BASE = Date.UTC(2026, 8, 11, 3, 0, 0);

describe('container CPU saturation', () => {
  const cases: { name: string; schedulableCpus: number; files: Record<string, string>; usageFile: string; usageAfter: string; want: number }[] = [
    {
      name: 'cgroup v2 quota',
      schedulableCpus: 4,
      files: { 'cpu.max': '200000 100000\n', 'cpu.stat': 'usage_usec 1000000\nuser_usec 900000\n' },
      usageFile: 'cpu.stat',
      usageAfter: 'usage_usec 6000000\n',
      want: 50,
    },
    {
      name: 'fractional quota',
      schedulableCpus: 4,
      files: { 'cpu.max': '50000 100000\n', 'cpu.stat': 'usage_usec 1000000\n' },
      usageFile: 'cpu.stat',
      usageAfter: 'usage_usec 3500000\n',
      want: 100,
    },
    {
      name: 'quota above schedulable CPUs',
      schedulableCpus: 1,
      files: { 'cpu.max': '200000 100000\n', 'cpu.stat': 'usage_usec 1000000\n' },
      usageFile: 'cpu.stat',
      usageAfter: 'usage_usec 6000000\n',
      want: 100,
    },
    {
      name: 'cgroup v1 quota',
      schedulableCpus: 4,
      files: {
        'cpu/cpu.cfs_quota_us': '200000\n',
        'cpu/cpu.cfs_period_us': '100000\n',
        'cpuacct/cpuacct.usage': '1000000000\n',
      },
      usageFile: 'cpuacct/cpuacct.usage',
      usageAfter: '11000000000\n',
      want: 100,
    },
  ];

  for (const testCase of cases) {
    it(`samples ${testCase.name}`, () => {
      const usage = newTestContainerUsage(testCase.files, testCase.schedulableCpus);
      expect(cpuSaturation(usage, BASE)).toBeNull();
      writeTestCgroupFile(usage.cgroupRoot, testCase.usageFile, testCase.usageAfter);
      const got = cpuSaturation(usage, BASE + 5000);
      expect(got).not.toBeNull();
      expect(got as number).toBeCloseTo(testCase.want, 2);
    });
  }

  it('falls back without a quota', () => {
    const tables: { name: string; files: Record<string, string> }[] = [
      { name: 'cgroup v2 unlimited', files: { 'cpu.max': 'max 100000\n', 'cpu.stat': 'usage_usec 1000000\n' } },
      {
        name: 'cgroup v1 unlimited',
        files: { 'cpu/cpu.cfs_quota_us': '-1\n', 'cpu/cpu.cfs_period_us': '100000\n', 'cpuacct/cpuacct.usage': '1000\n' },
      },
      { name: 'no cgroup files', files: {} },
    ];
    for (const table of tables) {
      const usage = newTestContainerUsage(table.files);
      cpuSaturation(usage, BASE);
      expect(cpuSaturation(usage, BASE + 5000)).toBeNull();
    }
  });
});

describe('container memory usage', () => {
  const cases: { name: string; files: Record<string, string>; want: number }[] = [
    {
      name: 'cgroup v2 excludes inactive file cache',
      files: {
        'memory.current': '266338304\n',
        'memory.max': '268435456\n',
        'memory.stat': 'anon 4435968\nfile 253362176\ninactive_file 251662336\n',
      },
      want: 5.4672,
    },
    {
      name: 'cgroup v2 high working set keeps protection',
      files: {
        'memory.current': '255852544\n',
        'memory.max': '268435456\n',
        'memory.stat': 'anon 254803968\ninactive_file 1048576\n',
      },
      want: 94.9219,
    },
    {
      name: 'cgroup v1 uses hierarchical inactive file cache',
      files: {
        'memory/memory.usage_in_bytes': '805306368\n',
        'memory/memory.limit_in_bytes': '1610612736\n',
        'memory/memory.stat': 'inactive_file 999\ntotal_inactive_file 268435456\n',
      },
      want: 33.3333,
    },
    {
      name: 'cache larger than usage does not underflow',
      files: { 'memory.current': '1000\n', 'memory.max': '268435456\n', 'memory.stat': 'inactive_file 2000\n' },
      want: 0,
    },
  ];

  for (const testCase of cases) {
    it(`uses the working set for ${testCase.name}`, () => {
      const got = containerMemoryUsage(newTestContainerUsage(testCase.files));
      expect(got).not.toBeNull();
      expect(got as number).toBeCloseTo(testCase.want, 3);
    });
  }

  it('falls back when the working set is not trustworthy', () => {
    const limited = { 'memory.current': '266338304\n', 'memory.max': '268435456\n' };
    const tables: { name: string; files: Record<string, string>; stat: string }[] = [
      { name: 'cgroup v2 unlimited', files: { 'memory.current': '1000\n', 'memory.max': 'max\n' }, stat: 'inactive_file 0\n' },
      {
        name: 'cgroup v1 unlimited',
        files: {
          'memory/memory.usage_in_bytes': '1000\n',
          'memory/memory.limit_in_bytes': '9223372036854771712\n',
          'memory/memory.stat': 'total_inactive_file 0\n',
        },
        stat: '',
      },
      { name: 'memory.stat missing', files: limited, stat: '' },
      { name: 'inactive file field missing', files: limited, stat: 'anon 4435968\n' },
      { name: 'inactive file field corrupt', files: limited, stat: 'inactive_file abc\n' },
    ];
    for (const table of tables) {
      const usage = newTestContainerUsage(table.files);
      if (table.stat !== '') writeTestCgroupFile(usage.cgroupRoot, 'memory.stat', table.stat);
      expect(containerMemoryUsage(usage)).toBeNull();
    }
  });
});

describe('overload detection', () => {
  const config: PerformanceMonitorConfig = { enabled: true, cpuThreshold: 90, memoryThreshold: 90, diskThreshold: 95 };

  it('requires consecutive over-threshold samples', () => {
    const samples = [
      { usage: 95, wantOverload: false },
      { usage: 95, wantOverload: false },
      { usage: 95, wantOverload: true },
      { usage: 95, wantOverload: true },
      { usage: 50, wantOverload: false },
      { usage: 95, wantOverload: false },
      { usage: 95, wantOverload: false },
      { usage: 95, wantOverload: true },
    ];

    const detector = createOverloadDetector();
    for (const [index, sample] of samples.entries()) {
      const status: SystemStatus = {
        cpuUsage: sample.usage,
        memoryUsage: 0,
        diskUsage: 0,
        sampledAt: BASE,
        cpuOverloaded: false,
        memoryOverloaded: false,
        diskOverloaded: false,
      };
      markOverload(detector, status, config);
      const overload = checkSystemOverload(status, config, BASE);
      if (!sample.wantOverload) {
        expect(overload).toBeNull();
        continue;
      }
      expect(overload).not.toBeNull();
      expect(overload?.code).toBe('system_cpu_overloaded');
    }
  });

  it('checks the sentinel the way the original implementation does', () => {
    const now = BASE;
    const enabled = config;
    const cpuOverloaded: SystemStatus = { cpuUsage: 99.5, memoryUsage: 0, diskUsage: 0, sampledAt: now, cpuOverloaded: true, memoryOverloaded: false, diskOverloaded: false };
    const tables: { name: string; status: SystemStatus; config: PerformanceMonitorConfig; wantCode: string; wantMessage: string }[] = [
      { name: 'fresh cpu overload', status: cpuOverloaded, config: enabled, wantCode: 'system_cpu_overloaded', wantMessage: 'system cpu overloaded (current: 99.5%, threshold: 90%)' },
      { name: 'fresh memory overload', status: { ...cpuOverloaded, cpuOverloaded: false, memoryUsage: 96.2, memoryOverloaded: true }, config: enabled, wantCode: 'system_memory_overloaded', wantMessage: 'system memory overloaded (current: 96.2%, threshold: 90%)' },
      { name: 'fresh disk overload', status: { ...cpuOverloaded, cpuOverloaded: false, diskUsage: 97, diskOverloaded: true }, config: enabled, wantCode: 'system_disk_overloaded', wantMessage: 'system disk overloaded (current: 97.0%, threshold: 95%)' },
      { name: 'lowered threshold reports the active threshold', status: cpuOverloaded, config: { enabled: true, cpuThreshold: 80, memoryThreshold: 0, diskThreshold: 0 }, wantCode: 'system_cpu_overloaded', wantMessage: 'system cpu overloaded (current: 99.5%, threshold: 80%)' },
    ];
    for (const table of tables) {
      const overload = checkSystemOverload(table.status, table.config, now);
      expect(overload).not.toBeNull();
      expect(overload?.code).toBe(table.wantCode);
      expect(overload?.message).toBe(table.wantMessage);
    }

    const rejects: { name: string; status: SystemStatus; config: PerformanceMonitorConfig }[] = [
      { name: 'monitor disabled', status: cpuOverloaded, config: { enabled: false, cpuThreshold: 90, memoryThreshold: 90, diskThreshold: 95 } },
      { name: 'cpu threshold disabled at runtime', status: cpuOverloaded, config: { enabled: true, cpuThreshold: 0, memoryThreshold: 90, diskThreshold: 95 } },
      { name: 'cpu threshold raised above usage', status: cpuOverloaded, config: { enabled: true, cpuThreshold: 100, memoryThreshold: 90, diskThreshold: 95 } },
      { name: 'stale sample', status: { ...cpuOverloaded, sampledAt: now - 31000 }, config: enabled },
      { name: 'missing sample', status: { ...cpuOverloaded, sampledAt: null }, config: enabled },
      { name: 'usage above threshold without consecutive samples', status: { ...cpuOverloaded, cpuOverloaded: false }, config: enabled },
    ];
    for (const table of rejects) {
      expect(checkSystemOverload(table.status, table.config, now)).toBeNull();
    }
  });
});
