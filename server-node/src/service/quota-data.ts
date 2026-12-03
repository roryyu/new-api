import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { loadEnv } from '../config/env';
import { tryParseGoInt } from '../config/env-helpers';
import { parseGoBool } from '../setting/config/config-manager';
import { DatabaseService } from '../db/database';
import { sysError, sysLog } from '../common/sys-log';

export interface QuotaDataEntry {
  userId: number;
  username: string;
  modelName: string;
  quota: number;
  createdAt: bigint;
  tokenUsed?: number;
  cacheReadTokens?: bigint;
  cacheCreationTokens?: bigint;
  group: string;
  tokenId: number;
  channelId: number;
  nodeName?: string;
}

interface QuotaDataAggregate {
  user_id: bigint;
  username: string;
  model_name: string;
  created_at: bigint;
  use_group: string;
  token_id: bigint;
  channel_id: bigint;
  node_name: string;
  token_used: bigint;
  count: bigint;
  quota: bigint;
  cache_read_tokens: bigint;
  cache_creation_tokens: bigint;
}

@Injectable()
export class QuotaDataService implements OnModuleInit, OnModuleDestroy {
  private readonly env = loadEnv();
  private readonly cache = new Map<string, QuotaDataAggregate>();
  private logConsumeEnabled = true;
  private dataExportEnabled = true;
  private dataExportIntervalMinutes = 5;
  private nextFlushAt = 0;
  private reloadTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private destroyed = false;

  constructor(private readonly database: DatabaseService) {}

  async onModuleInit(): Promise<void> {
    await this.reload();
    this.reloadTimer = setInterval(() => void this.reload(), 3000);
    this.reloadTimer.unref();
    this.flushTimer = setInterval(() => {
      if (Date.now() >= this.nextFlushAt) void this.flush();
    }, 1000);
    this.flushTimer.unref();
    if (this.cache.size > 0) await this.flush();
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    if (this.reloadTimer !== null) clearInterval(this.reloadTimer);
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    // The original saves the in-memory dashboard aggregates on shutdown so a
    // restart does not lose unsaved data (issue #5679).
    if (this.dataExportEnabled) await this.flush();
  }

  consumeLogEnabled(): boolean {
    return this.logConsumeEnabled;
  }

  async reload(): Promise<void> {
    try {
      const rows = await this.database.main.option.findMany({
        where: { key: { in: ['LogConsumeEnabled', 'DataExportEnabled', 'DataExportInterval'] } },
        select: { key: true, value: true },
      });
      let intervalChanged = false;
      for (const row of rows) {
        if (row.key === 'DataExportInterval') {
          const interval = tryParseGoInt(row.value);
          if (interval !== null) {
            const minutes = Math.max(1, interval);
            intervalChanged = minutes !== this.dataExportIntervalMinutes;
            this.dataExportIntervalMinutes = minutes;
          }
          continue;
        }
        const value = parseGoBool(row.value);
        if (value === null) continue;
        if (row.key === 'LogConsumeEnabled') this.logConsumeEnabled = value;
        else this.dataExportEnabled = value;
      }
      if (intervalChanged || this.nextFlushAt === 0) {
        this.nextFlushAt = Date.now() + this.dataExportIntervalMinutes * 60_000;
      }
    } catch (error) {
      sysError(`failed to reload log data settings: ${errorText(error)}`);
    }
  }

  record(entry: QuotaDataEntry): void {
    if (!this.dataExportEnabled || this.destroyed) return;
    const createdAt = entry.createdAt - (entry.createdAt % 3600n);
    const aggregate: QuotaDataAggregate = {
      user_id: BigInt(entry.userId),
      username: entry.username,
      model_name: entry.modelName,
      created_at: createdAt,
      use_group: entry.group,
      token_id: BigInt(entry.tokenId),
      channel_id: BigInt(entry.channelId),
      node_name: entry.nodeName || this.env.server.nodeName,
      token_used: BigInt(entry.tokenUsed ?? 0),
      count: 1n,
      quota: BigInt(entry.quota),
      cache_read_tokens: entry.cacheReadTokens !== undefined && entry.cacheReadTokens > 0n
        ? entry.cacheReadTokens
        : 0n,
      cache_creation_tokens: entry.cacheCreationTokens !== undefined && entry.cacheCreationTokens > 0n
        ? entry.cacheCreationTokens
        : 0n,
    };
    const key = JSON.stringify([
      aggregate.user_id.toString(),
      aggregate.username,
      aggregate.model_name,
      aggregate.created_at.toString(),
      aggregate.use_group,
      aggregate.token_id.toString(),
      aggregate.channel_id.toString(),
      aggregate.node_name,
    ]);
    const current = this.cache.get(key);
    if (current === undefined) {
      this.cache.set(key, aggregate);
      return;
    }
    current.count += aggregate.count;
    current.quota += aggregate.quota;
    current.token_used += aggregate.token_used;
    current.cache_read_tokens += aggregate.cache_read_tokens;
    current.cache_creation_tokens += aggregate.cache_creation_tokens;
  }

  async flush(): Promise<void> {
    if (this.flushing || this.cache.size === 0) return;
    this.flushing = true;
    const batch = [...this.cache.values()];
    this.cache.clear();
    this.nextFlushAt = Date.now() + this.dataExportIntervalMinutes * 60_000;
    try {
      for (const row of batch) {
        try {
          await this.persist(row);
        } catch (error) {
          sysError(`failed to save dashboard quota data: ${errorText(error)}`);
        }
      }
      sysLog(`saved dashboard data, ${batch.length} records`);
    } finally {
      this.flushing = false;
    }
  }

  private async persist(row: QuotaDataAggregate): Promise<void> {
    const where = {
      user_id: row.user_id,
      username: row.username,
      model_name: row.model_name,
      created_at: row.created_at,
      use_group: row.use_group,
      token_id: row.token_id,
      channel_id: row.channel_id,
      node_name: row.node_name,
    };
    const existing = await this.database.main.quotaData.findFirst({ where, select: { id: true } });
    if (existing !== null) {
      await this.database.main.quotaData.updateMany({
        where,
        data: {
          count: { increment: row.count },
          quota: { increment: row.quota },
          token_used: { increment: row.token_used },
          cache_read_tokens: { increment: row.cache_read_tokens },
          cache_creation_tokens: { increment: row.cache_creation_tokens },
        },
      });
      return;
    }
    await this.database.main.quotaData.create({ data: row });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
