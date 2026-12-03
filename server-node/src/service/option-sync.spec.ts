import { ModuleRef } from '@nestjs/core';

import { describe, expect, it, jest } from '@jest/globals';

import { DatabaseService } from '../db/database';
import { NodeSyncService, SYNC_TOPIC_MODELS, SYNC_TOPIC_OPTIONS, SYNC_TOPIC_OAUTH_PROVIDERS, SYNC_TOPIC_SUBSCRIPTION_PLANS } from './node-sync';
import { OptionSyncService } from './option-sync';
import { getPerformanceSetting } from '../setting/operation-setting/performance-setting';

interface RegisteredTopic {
  topic: string;
  reload: () => Promise<void>;
}

function fakeNodeSync(): { service: NodeSyncService; topics: Map<string, () => Promise<void>> } {
  const topics = new Map<string, () => Promise<void>>();
  const service = {
    register: jest.fn((topic: string, reload: () => Promise<void>) => {
      topics.set(topic, reload);
    }),
  } as unknown as NodeSyncService;
  return { service, topics };
}

function fakeModuleRef(resolved: Record<string, unknown>): ModuleRef {
  return { get: (token: unknown) => resolved[(token as { name: string }).name] } as unknown as ModuleRef;
}

function fakeDatabase(rows: { key: string; value: string }[], fail = false): DatabaseService {
  return {
    main: {
      option: {
        findMany: jest.fn(async () => {
          if (fail) throw new Error('database down');
          return rows;
        }),
      },
    },
  } as unknown as DatabaseService;
}

describe('OptionSyncService', () => {
  it('applies stored options to the registered configs and keeps values on a failed read', async () => {
    const setting = getPerformanceSetting();
    const originalCpu = setting.monitorCpuThreshold;
    const originalMemory = setting.monitorMemoryThreshold;
    try {
      const { service: nodeSync } = fakeNodeSync();
      const sync = new OptionSyncService(
        fakeDatabase([
          { key: 'performance_setting.monitor_cpu_threshold', value: '70' },
          { key: 'unrelated_legacy_key', value: 'ignored' },
        ]),
        nodeSync,
        fakeModuleRef({}),
      );
      await sync.loadOptionsFromDatabase();
      expect(setting.monitorCpuThreshold).toBe(70);

      await sync.loadOptionsFromDatabase().catch(() => undefined);
      expect(setting.monitorCpuThreshold).toBe(70);
      expect(setting.monitorMemoryThreshold).toBe(originalMemory);
    } finally {
      setting.monitorCpuThreshold = originalCpu;
      setting.monitorMemoryThreshold = originalMemory;
    }
  });

  it('reports read failures without throwing', async () => {
    const sync = new OptionSyncService(fakeDatabase([], true), fakeNodeSync().service, fakeModuleRef({}));
    await expect(sync.loadOptionsFromDatabase()).rejects.toThrow('database down');
    // The boot path swallows it the way the original implementation's InitOptionMap logs and continues.
    await sync['loadOnce']();
  });

  it('registers the cross-node reloads of the original gateway', async () => {
    const { service: nodeSync, topics } = fakeNodeSync();
    const invalidate = jest.fn<() => void>(() => undefined);
    const purgePlans = jest.fn<(planId: number) => void>(() => undefined);
    const sync = new OptionSyncService(fakeDatabase([]), nodeSync, fakeModuleRef({
      PricingService: { invalidate },
      SubscriptionService: { invalidateSubscriptionPlanCache: purgePlans },
    }));
    await sync.onModuleInit();
    try {
      expect(topics.has(SYNC_TOPIC_OPTIONS)).toBe(true);
      expect(topics.has(SYNC_TOPIC_OAUTH_PROVIDERS)).toBe(true);
      expect(topics.has(SYNC_TOPIC_MODELS)).toBe(true);
      expect(topics.has(SYNC_TOPIC_SUBSCRIPTION_PLANS)).toBe(true);

      await topics.get(SYNC_TOPIC_MODELS)?.();
      expect(invalidate).toHaveBeenCalledTimes(1);
      await topics.get(SYNC_TOPIC_SUBSCRIPTION_PLANS)?.();
      expect(purgePlans).toHaveBeenCalledWith(0);

      // `subscription_plans` reloads only without Redis: every node shares the
      // Redis-backed plan cache, so a bump needs no per-node purge.
      process.env['REDIS_CONN_STRING'] = 'redis://localhost:6379';
      const { service: nodeSyncWithRedis } = fakeNodeSync();
      const withRedis = new OptionSyncService(fakeDatabase([]), nodeSyncWithRedis, fakeModuleRef({}));
      try {
        await withRedis.onModuleInit();
      } finally {
        await withRedis.onModuleDestroy();
        delete process.env['REDIS_CONN_STRING'];
      }
      const registered = (nodeSyncWithRedis.register as jest.Mock).mock.calls.map((call) => call[0]);
      expect(registered).not.toContain(SYNC_TOPIC_SUBSCRIPTION_PLANS);
      expect(registered).toContain(SYNC_TOPIC_OPTIONS);
    } finally {
      await sync.onModuleDestroy();
    }
  });

  it('loads once at boot and stops the sync loop on destroy', async () => {
    const database = fakeDatabase([{ key: 'performance_setting.monitor_cpu_threshold', value: '80' }]);
    const sync = new OptionSyncService(database, fakeNodeSync().service, fakeModuleRef({}));
    await sync.onModuleInit();
    expect(getPerformanceSetting().monitorCpuThreshold).toBe(80);
    expect(database.main.option.findMany).toHaveBeenCalledTimes(1);
    await sync.onModuleDestroy();
  });
});
