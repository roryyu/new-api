import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { loadEnv } from '../config/env';
import { logText } from '../common/log-text';
import { sysError, sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';

/** `BatchUpdateType*` ids, kept for the overflow log's `type=%d` field. */
const BATCH_UPDATE_TYPE_USED_QUOTA = 2;
const BATCH_UPDATE_TYPE_CHANNEL_USED_QUOTA = 3;
const BATCH_UPDATE_TYPE_REQUEST_COUNT = 4;

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * Batch updater: per-id sums for the hot aggregate counters,
 * written to the database every `BATCH_UPDATE_INTERVAL` seconds.
 *
 * The original implementation buffers wallet and token balance deltas too, but only because its Redis
 * cache tracks balances immediately while the database lags. This port has no
 * quota cache, so the transactional decrement is the only overdraft guard and
 * stays direct; only pure aggregates (used quota, request count, channel used
 * quota) buffer here.
 */
@Injectable()
export class BatchUpdateService implements OnModuleInit, OnModuleDestroy {
  private readonly env = loadEnv();
  private userUsedQuota = new Map<number, number>();
  private userRequestCount = new Map<number, number>();
  private channelUsedQuota = new Map<number, number>();
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(private readonly database: DatabaseService) {}

  onModuleInit(): void {
    if (!this.env.cache.batchUpdateEnabled) return;
    sysLog(logText('batch update enabled with interval %ss', String(this.env.cache.batchUpdateInterval)));
    this.timer = setInterval(() => void this.flush(), this.env.cache.batchUpdateInterval * 1000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // The original implementation loses buffered deltas at shutdown; draining here keeps the counters
    // honest instead.
    await this.flush();
  }

  /** Call sites pick the buffered vs. transactional write shape with this. */
  batchEnabled(): boolean {
    return this.env.cache.batchUpdateEnabled;
  }

  /** `UpdateUserUsedQuotaAndRequestCount`. */
  recordUserUsedQuotaAndRequestCount(id: number, usedQuota: number, requestCount: number): void {
    if (!this.env.cache.batchUpdateEnabled) return;
    this.add(this.userUsedQuota, BATCH_UPDATE_TYPE_USED_QUOTA, id, usedQuota);
    this.add(this.userRequestCount, BATCH_UPDATE_TYPE_REQUEST_COUNT, id, requestCount);
  }

  /** `UpdateUserUsedQuota` — usage without the request count. */
  recordUserUsedQuota(id: number, usedQuota: number): void {
    if (!this.env.cache.batchUpdateEnabled) return;
    this.add(this.userUsedQuota, BATCH_UPDATE_TYPE_USED_QUOTA, id, usedQuota);
  }

  /** `UpdateChannelUsedQuota`. */
  recordChannelUsedQuota(id: number, quota: number): void {
    if (!this.env.cache.batchUpdateEnabled) return;
    this.add(this.channelUsedQuota, BATCH_UPDATE_TYPE_CHANNEL_USED_QUOTA, id, quota);
  }

  async flush(): Promise<void> {
    if (!this.env.cache.batchUpdateEnabled || this.flushing) return;
    const userUsed = this.userUsedQuota;
    const userRequest = this.userRequestCount;
    const channelUsed = this.channelUsedQuota;
    if (userUsed.size === 0 && userRequest.size === 0 && channelUsed.size === 0) return;
    this.userUsedQuota = new Map();
    this.userRequestCount = new Map();
    this.channelUsedQuota = new Map();
    this.flushing = true;
    sysLog(logText('batch update started'));
    try {
      const userIds = new Set<number>([...userUsed.keys(), ...userRequest.keys()]);
      for (const id of userIds) {
        const used = userUsed.get(id) ?? 0;
        const count = userRequest.get(id) ?? 0;
        try {
          await this.database.main.user.updateMany({
            where: { id },
            data: {
              ...(used !== 0 ? { used_quota: { increment: BigInt(used) } } : {}),
              ...(count !== 0 ? { request_count: { increment: count } } : {}),
            },
          });
        } catch (error) {
          sysError(logText('failed to batch update user quota, used quota and request count: %s', errorText(error)));
        }
      }
      for (const [id, quota] of channelUsed) {
        try {
          await this.database.main.channel.updateMany({
            where: { id },
            data: { used_quota: { increment: BigInt(quota) } },
          });
        } catch (error) {
          sysError(logText('failed to update channel used quota: channel_id=%d, delta_quota=%d, error=%v', id, quota, errorText(error)));
        }
      }
    } finally {
      this.flushing = false;
    }
    sysLog(logText('batch update finished'));
  }

  /** `addNewRecord`, saturating at the double-precision boundary. */
  private add(store: Map<number, number>, type: number, id: number, value: number): void {
    const old = store.get(id) ?? 0;
    if (value > 0 ? old > MAX_SAFE - value : old < -MAX_SAFE - value) {
      sysError(logText('batch update overflow: type=%d id=%d old=%d value=%d', type, id, old, value));
      store.set(id, value > 0 ? MAX_SAFE : -MAX_SAFE);
      return;
    }
    store.set(id, old + value);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
