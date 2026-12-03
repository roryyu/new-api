/**
 * `model.SyncOptions` + `model.LoadOptionsFromDatabase` + the option-topic
 * registrations of the original gateway — the boot bulk load, the periodic reload, and
 * the cross-node reloads a `SYNC_TOPIC_*` bump triggers.
 *
 * The original implementation's load also batches passkey-domain options and refreshes the request
 * policy snapshot; the Node runtime derives both from the option rows at use
 * (`getPasskeySettings` and the request-policy assembly read the table live),
 * so applying the rows to the registered config structs is the whole load
 * here. Legacy PascalCase keys have no in-memory map either: the services that
 * consume them query the rows directly.
 */

import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { logText } from '../common/log-text';
import { sysError, sysLog } from '../common/sys-log';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { globalConfig } from '../setting/config/config-manager';
import {
  NodeSyncService,
  SYNC_TOPIC_MODELS,
  SYNC_TOPIC_OPTIONS,
  SYNC_TOPIC_OAUTH_PROVIDERS,
  SYNC_TOPIC_SUBSCRIPTION_PLANS,
} from './node-sync';
import { PricingService } from './pricing';
import { SubscriptionService } from './subscription';

@Injectable()
export class OptionSyncService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** 启动顺序与原实现一致：先注册跨节点重载，再同步加载一次，然后进入定时循环。 */
  async onModuleInit(): Promise<void> {
    this.registerTopics();
    await this.loadOnce();
    this.timer = setInterval(() => void this.syncTick(), loadEnv().cache.syncFrequency * 1000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 原实现在每个主题上注册的 reload：`options` 真正重载；`models` 清定价缓存；
   * `subscription_plans` 在无 Redis 时清计划缓存（有 Redis 时各节点共享缓存，
   * 与原实现的注册条件一致）；`oauth_providers` 在原实现侧重建进程内 provider 缓存，
   * Node 的 OAuth 流程按需读表，重载为空操作，注册只为每节点的同步状态上报。
   */
  private registerTopics(): void {
    this.nodeSync.register(SYNC_TOPIC_OPTIONS, () => this.loadOptionsFromDatabase());
    this.nodeSync.register(SYNC_TOPIC_OAUTH_PROVIDERS, async () => undefined);
    this.nodeSync.register(SYNC_TOPIC_MODELS, async () => {
      this.moduleRef.get(PricingService, { strict: false }).invalidate();
    });
    if (loadEnv().cache.redisConnString === '') {
      this.nodeSync.register(SYNC_TOPIC_SUBSCRIPTION_PLANS, async () => {
        this.moduleRef.get(SubscriptionService, { strict: false }).invalidateSubscriptionPlanCache(0);
      });
    }
  }

  /** `model.LoadOptionsFromDatabase` — 读取失败时保持内存中的现值不变。 */
  async loadOptionsFromDatabase(): Promise<void> {
    const rows = await this.database.main.option.findMany({ select: { key: true, value: true } });
    const values: Record<string, string> = {};
    for (const row of rows) values[row.key] = row.value;
    globalConfig.loadFromDb(values);
  }

  /** `InitOptionMap` 的收尾：启动时同步加载，失败只记录不阻断。 */
  private async loadOnce(): Promise<void> {
    try {
      await this.loadOptionsFromDatabase();
    } catch (error) {
      sysError(logText('failed to load options from database: %s', error instanceof Error ? error.message : String(error)));
    }
  }

  /** `model.SyncOptions` — 每个周期先记录日志再加载。 */
  private async syncTick(): Promise<void> {
    sysLog(logText('syncing options from database'));
    await this.loadOnce();
  }
}
