import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

import { InMemoryModelRequestRateLimiter, type RateLimitReservation } from '../common/in-memory-rate-limit';
import { unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { normalizeLang, translate } from '../i18n';
import { MsgRateLimitReached, MsgRateLimitTotalReached } from '../i18n/keys';
import { rateLimitCheckFailed, rateLimitReached } from '../relay/errors';
import type { RelayAccess } from './relay-access';

const REDIS_TOTAL_SCRIPT = `
local now = redis.call('TIME')
local nowInSeconds = tonumber(now[1])
local requested = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local capacity = tonumber(ARGV[3])
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'last_time')
local tokens = tonumber(bucket[1])
local lastTime = tonumber(bucket[2])
if not tokens or not lastTime then
  tokens = capacity
  lastTime = nowInSeconds
else
  tokens = math.min(capacity, tokens + (nowInSeconds - lastTime) * rate)
  lastTime = nowInSeconds
end
local allowed = 0
if tokens >= requested then
  tokens = tokens - requested
  allowed = 1
end
redis.call('HMSET', KEYS[1], 'tokens', tokens, 'last_time', lastTime)
return allowed
`;

const REDIS_SUCCESS_RESERVE_SCRIPT = `
local now = redis.call('TIME')
local nowInSeconds = tonumber(now[1])
local duration = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowInSeconds - duration)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
  return 0
end
redis.call('ZADD', KEYS[1], nowInSeconds, ARGV[1])
redis.call('EXPIRE', KEYS[1], duration + 60)
return 1
`;

@Injectable()
export class ModelRequestRateLimitService implements OnModuleInit, OnModuleDestroy {
  private readonly memory = new InMemoryModelRequestRateLimiter();
  private readonly env: ServerEnv;
  private redis: Redis | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(@Optional() env?: ServerEnv) {
    this.env = env ?? loadEnv();
    if (this.env.cache.redisConnString !== '') {
      this.redis = new Redis(this.env.cache.redisConnString, {
        lazyConnect: true,
        connectTimeout: 5000,
        maxRetriesPerRequest: 1,
      });
      this.redis.on('error', (error: Error) => {
        sysError(`Redis connection error: ${error.message}`);
      });
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.redis !== null) {
      await this.redis.connect();
      await this.redis.ping();
    }
    this.cleanupTimer = setInterval(() => this.memory.deleteExpired(), 60_000);
    this.cleanupTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.cleanupTimer !== null) clearInterval(this.cleanupTimer);
    if (this.redis === null) return;
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }

  async admit(
    access: RelayAccess,
    requestId: string,
    acceptLanguage: string,
  ): Promise<RateLimitReservation | null> {
    const settings = access.rateLimit;
    if (!settings.enabled || settings.durationMinutes <= 0) return null;
    const durationSeconds = rateLimitDurationSeconds(settings.durationMinutes);
    let totalCount = settings.totalCount;
    let successCount = settings.successCount;
    let subject = String(access.user.id);
    if (Object.hasOwn(settings.groups, access.group)) {
      const limits = settings.groups[access.group];
      totalCount = limits[0];
      successCount = limits[1];
      subject += `:${access.group}`;
    }
    const language = this.language(access, acceptLanguage);
    if (this.redis !== null) {
      return this.admitRedis(subject, requestId, durationSeconds, totalCount, successCount, settings.durationMinutes, language);
    }

    if (totalCount > 0 && !this.memory.request(`MRRL${subject}`, totalCount, durationSeconds)) {
      throw rateLimitReached(translate(language, MsgRateLimitTotalReached, {
        Minutes: settings.durationMinutes,
        Max: totalCount,
      }));
    }
    let successReservation: RateLimitReservation | null = null;
    if (successCount > 0) {
      successReservation = this.memory.reserve(`MRRLS${subject}`, successCount, durationSeconds);
      if (successReservation === null) {
        throw rateLimitReached(translate(language, MsgRateLimitReached, {
          Minutes: settings.durationMinutes,
          Max: successCount,
        }));
      }
    }
    return successReservation;
  }

  private async admitRedis(
    subject: string,
    requestId: string,
    durationSeconds: number,
    totalCount: number,
    successCount: number,
    durationMinutes: number,
    language: string,
  ): Promise<RateLimitReservation | null> {
    const redis = this.redis;
    if (redis === null) return null;
    const successKey = `rateLimit:MRRLS:${subject}`;
    const reservationId = requestId === '' ? randomUUID() : requestId;
    let successReserved = false;
    if (successCount > 0) {
      let allowed: number;
      try {
        allowed = Number(await redis.eval(
          REDIS_SUCCESS_RESERVE_SCRIPT,
          1,
          successKey,
          reservationId,
          successCount,
          durationSeconds,
        ));
      } catch {
        throw rateLimitCheckFailed();
      }
      if (allowed !== 1) {
        throw rateLimitReached(translate(language, MsgRateLimitReached, {
          Minutes: durationMinutes,
          Max: successCount,
        }));
      }
      successReserved = true;
    }

    if (totalCount > 0) {
      let allowed: number;
      try {
        allowed = Number(await redis.eval(
          REDIS_TOTAL_SCRIPT,
          1,
          `rateLimit:${subject}`,
          durationSeconds,
          totalCount,
          rateLimitCapacity(totalCount, durationSeconds),
        ));
      } catch {
        await this.releaseRedisSuccess(reservationId, successKey, successReserved);
        throw rateLimitCheckFailed();
      }
      if (allowed !== 1) {
        await this.releaseRedisSuccess(reservationId, successKey, successReserved);
        throw rateLimitReached(translate(language, MsgRateLimitTotalReached, {
          Minutes: durationMinutes,
          Max: totalCount,
        }));
      }
    }

    if (!successReserved) return null;
    let completed = false;
    return {
      complete: async (succeeded: boolean): Promise<void> => {
        if (completed) return;
        completed = true;
        try {
          if (succeeded) {
            const now = Number((await redis.time())[0]);
            await redis.zadd(successKey, now, reservationId);
            await redis.expire(successKey, durationSeconds + 60);
          } else {
            await redis.zrem(successKey, reservationId);
          }
        } catch (error) {
          sysError(`failed to update the successful request rate limit: ${error instanceof Error ? error.name : 'unknown error'}`);
        }
      },
    };
  }

  private async releaseRedisSuccess(requestId: string, key: string, reserved: boolean): Promise<void> {
    if (!reserved || this.redis === null) return;
    try {
      await this.redis.zrem(key, requestId);
    } catch (error) {
      sysError(`failed to release the successful request rate limit: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
  }

  private language(access: RelayAccess, acceptLanguage: string): string {
    try {
      const setting = unmarshal(access.user.setting);
      if (setting !== null && typeof setting === 'object' && !Array.isArray(setting)) {
        const language = (setting as Record<string, unknown>).language;
        if (typeof language === 'string' && language !== '') return normalizeLang(language);
      }
    } catch {}
    return acceptLanguage;
  }
}

function rateLimitDurationSeconds(minutes: number): number {
  const seconds = minutes * 60;
  return Number.isSafeInteger(seconds) ? seconds : Number.MAX_SAFE_INTEGER;
}

function rateLimitCapacity(count: number, durationSeconds: number): number {
  const capacity = count * durationSeconds;
  return Number.isSafeInteger(capacity) ? capacity : Number.MAX_SAFE_INTEGER;
}
