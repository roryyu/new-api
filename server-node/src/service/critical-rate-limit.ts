import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import Redis from 'ioredis';

import { InMemoryModelRequestRateLimiter } from '../common/in-memory-rate-limit';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { clientIpForLog } from '../http/client-ip';

const REDIS_FIXED_WINDOW_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  ttl = redis.call('TTL', KEYS[1])
end
if count > tonumber(ARGV[1]) then
  return {0, count, ttl}
end
return {1, count, ttl}
`;

/** `middleware/email-verification-rate-limit.go:12` — the `EV` mark and its own window. */
const EMAIL_VERIFICATION_MARK = 'EV';
const EMAIL_VERIFICATION_MAX_REQUESTS = 2;
const EMAIL_VERIFICATION_DURATION_SECONDS = 30;

export interface CriticalRateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

@Injectable()
export class CriticalRateLimitService implements OnModuleInit, OnModuleDestroy {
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
        // A half-open Redis must fail the auth request, never leave it waiting forever.
        commandTimeout: 5000,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
      this.redis.on('error', (error: Error) => {
        sysError(logText('Redis connection error: %s', error.name));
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

  async check(clientIp: string): Promise<CriticalRateLimitDecision> {
    const settings = this.env.rateLimit;
    if (!settings.criticalEnable) return { allowed: true, retryAfterSeconds: 0 };
    const normalizedIp = clientIpForLog(clientIp);
    if (this.redis !== null) return this.checkRedis(`rateLimit:v2:ip:CT:${normalizedIp}`, settings.critical, settings.criticalDuration);

    const allowed = this.memory.request(`CT${normalizedIp}`, settings.critical, settings.criticalDuration);
    return { allowed, retryAfterSeconds: settings.criticalDuration };
  }

  async checkUser(userId: number, scope: string): Promise<CriticalRateLimitDecision> {
    const settings = this.env.rateLimit;
    if (!settings.criticalEnable) return { allowed: true, retryAfterSeconds: 0 };
    if (!Number.isSafeInteger(userId) || userId <= 0 || scope.trim() === '') {
      throw new Error('user rate limit identity is empty');
    }
    if (this.redis !== null) {
      return this.checkRedis(`rateLimit:v2:user:UC:${scope}:${userId}`, settings.critical, settings.criticalDuration);
    }
    const allowed = this.memory.request(`UC:${scope}:user:${userId}`, settings.critical, settings.criticalDuration);
    return { allowed, retryAfterSeconds: settings.criticalDuration };
  }

  /**
   * The shared IP fixed-window limiter behind GA/GW/GS marks
   * (`middleware.rateLimitFactory`): one in-memory limiter and one Redis
   * namespace serve every global mark, exactly like Go's single
   * `inMemoryRateLimiter`.
   */
  async checkGlobal(mark: 'GA' | 'GW' | 'GS', clientIp: string): Promise<CriticalRateLimitDecision> {
    const settings = this.env.rateLimit;
    const configured = mark === 'GA'
      ? { enable: settings.globalApiEnable, maximum: settings.globalApi, duration: settings.globalApiDuration }
      : mark === 'GW'
        ? { enable: settings.globalWebEnable, maximum: settings.globalWeb, duration: settings.globalWebDuration }
        : { enable: settings.globalStaticEnable, maximum: settings.globalStatic, duration: settings.globalStaticDuration };
    if (!configured.enable) return { allowed: true, retryAfterSeconds: 0 };
    const normalizedIp = clientIpForLog(clientIp);
    if (this.redis !== null) return this.checkRedis(`rateLimit:v2:ip:${mark}:${normalizedIp}`, configured.maximum, configured.duration);
    const allowed = this.memory.request(`${mark}${normalizedIp}`, configured.maximum, configured.duration);
    return { allowed, retryAfterSeconds: configured.duration };
  }

  /**
   * `middleware.EmailVerificationRateLimit`: the verification-code window is a
   * fixed 2 requests per 30 seconds per IP, independent of the `RATE_LIMIT_*`
   * settings and not gated by an enable flag. Unlike the generic limiter, a
   * Redis failure falls back to the in-memory window rather than answering 500,
   * because failing closed would disable the protection during an outage.
   */
  async checkEmailVerification(clientIp: string): Promise<CriticalRateLimitDecision> {
    const normalizedIp = clientIpForLog(clientIp);
    if (this.redis !== null) {
      try {
        return await this.checkRedis(
          `rateLimit:v2:ip:${EMAIL_VERIFICATION_MARK}:${normalizedIp}`,
          EMAIL_VERIFICATION_MAX_REQUESTS,
          EMAIL_VERIFICATION_DURATION_SECONDS,
        );
      } catch (error) {
        sysError(logText(
          'email verification rate limit redis check failed (mark=%s): %v',
          EMAIL_VERIFICATION_MARK,
          error instanceof Error ? error.name : 'unknown error',
        ));
      }
    }
    const allowed = this.memory.request(
      `${EMAIL_VERIFICATION_MARK}:${normalizedIp}`,
      EMAIL_VERIFICATION_MAX_REQUESTS,
      EMAIL_VERIFICATION_DURATION_SECONDS,
    );
    return { allowed, retryAfterSeconds: EMAIL_VERIFICATION_DURATION_SECONDS };
  }

  private async checkRedis(
    key: string,
    maximum: number,
    durationSeconds: number,
  ): Promise<CriticalRateLimitDecision> {
    if (key === '') throw new Error('rate limit key is empty');
    if (maximum <= 0) throw new Error('rate limit maximum must be positive');
    if (durationSeconds <= 0) throw new Error('rate limit duration must be positive');

    const redis = this.redis;
    if (redis === null) throw new Error('Redis client is not initialized');
    const reply = await redis.eval(
      REDIS_FIXED_WINDOW_SCRIPT,
      1,
      key,
      maximum,
      durationSeconds,
    );
    if (!Array.isArray(reply) || reply.length !== 3) {
      throw new Error('unexpected Redis rate limit reply');
    }
    const allowed = Number(reply[0]);
    const count = Number(reply[1]);
    const ttl = Number(reply[2]);
    if (
      (allowed !== 0 && allowed !== 1) ||
      !Number.isSafeInteger(count) ||
      !Number.isSafeInteger(ttl) ||
      ttl < 0
    ) {
      throw new Error('unexpected Redis rate limit reply');
    }
    return { allowed: allowed === 1, retryAfterSeconds: ttl };
  }
}
