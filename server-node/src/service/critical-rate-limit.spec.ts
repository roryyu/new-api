import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import Redis from 'ioredis';

import { sysError } from '../common/sys-log';
import type { ServerEnv } from '../config/env';
import { createCriticalRateLimit, createEmailVerificationRateLimit } from '../middleware/critical-rate-limit';
import { CriticalRateLimitService } from './critical-rate-limit';

jest.mock('@nestjs/common', () => ({
  Injectable: () => () => undefined,
  Optional: () => () => undefined,
}));
jest.mock('../common/sys-log', () => ({ sysError: jest.fn() }));

function limiterEnv(
  overrides: Partial<ServerEnv['rateLimit']> = {},
  redisConnString = '',
): ServerEnv {
  return {
    cache: { redisConnString },
    rateLimit: {
      criticalEnable: true,
      critical: 2,
      criticalDuration: 60,
      ...overrides,
    },
  } as ServerEnv;
}

const redisConnString = process.env.TEST_REDIS_CONN_STRING ?? '';
const redisIntegration = redisConnString === '' ? describe.skip : describe;

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('CriticalRateLimitService', () => {
  it('uses the original implementation sliding-window memory semantics and isolates client IPs', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    const limiter = new CriticalRateLimitService(limiterEnv());

    await expect(limiter.check('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 60 });
    await expect(limiter.check('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 60 });
    await expect(limiter.check('192.0.2.1')).resolves.toEqual({ allowed: false, retryAfterSeconds: 60 });
    await expect(limiter.check('192.0.2.1')).resolves.toEqual({ allowed: false, retryAfterSeconds: 60 });
    await expect(limiter.check('192.0.2.2')).resolves.toEqual({ allowed: true, retryAfterSeconds: 60 });

    jest.setSystemTime(1_059_999);
    await expect(limiter.check('192.0.2.1')).resolves.toEqual({ allowed: false, retryAfterSeconds: 60 });
    jest.setSystemTime(1_060_000);
    await expect(limiter.check('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 60 });
  });

  it('does not consume a bucket when the limiter is disabled', async () => {
    const limiter = new CriticalRateLimitService(limiterEnv({ criticalEnable: false, critical: 0 }));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(limiter.check('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 0 });
    }
  });

  it('uses the shared Redis v2 IP key and preserves the fixed-window TTL', async () => {
    const evaluate = jest.spyOn(Redis.prototype, 'eval').mockResolvedValue([0, 3, 17]);
    jest.spyOn(Redis.prototype, 'quit').mockRejectedValue(new Error('closed'));
    const disconnect = jest.spyOn(Redis.prototype, 'disconnect').mockImplementation(() => undefined);
    const limiter = new CriticalRateLimitService(limiterEnv({}, 'redis://127.0.0.1:6379'));

    await expect(limiter.check('::FFFF:C000:0201')).resolves.toEqual({ allowed: false, retryAfterSeconds: 17 });
    expect(evaluate).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('INCR', KEYS[1])"),
      1,
      'rateLimit:v2:ip:CT:192.0.2.1',
      2,
      60,
    );
    await limiter.onModuleDestroy();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    { reply: [] },
    { reply: [1] },
    { reply: [2, 3, 17] },
    { reply: [1, 'not-a-count', 17] },
    { reply: [1, 3, -1] },
  ])('fails closed on an invalid Redis reply $reply', async ({ reply }) => {
    jest.spyOn(Redis.prototype, 'eval').mockResolvedValue(reply);
    jest.spyOn(Redis.prototype, 'quit').mockRejectedValue(new Error('closed'));
    jest.spyOn(Redis.prototype, 'disconnect').mockImplementation(() => undefined);
    const limiter = new CriticalRateLimitService(limiterEnv({}, 'redis://127.0.0.1:6379'));

    await expect(limiter.check('192.0.2.1')).rejects.toThrow('unexpected Redis rate limit reply');
    await limiter.onModuleDestroy();
  });

  it('times out a Redis command that never replies', async () => {
    const sockets = new Set<Socket>();
    const info = '# Server\r\nredis_version:7.0.0\r\nloading:0\r\n';
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let pending = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length > 0) {
          const commandEnd = pending.indexOf('\r\n');
          if (commandEnd < 0) return;
          if (pending[0] !== 42) {
            socket.destroy();
            return;
          }
          const argumentCount = Number(pending.subarray(1, commandEnd).toString('latin1'));
          let offset = commandEnd + 2;
          const args: string[] = [];
          for (let index = 0; index < argumentCount; index += 1) {
            const lengthEnd = pending.indexOf('\r\n', offset);
            if (lengthEnd < 0 || pending[offset] !== 36) return;
            const length = Number(pending.subarray(offset + 1, lengthEnd).toString('latin1'));
            offset = lengthEnd + 2;
            if (pending.length < offset + length + 2) return;
            args.push(pending.subarray(offset, offset + length).toString('latin1'));
            offset += length + 2;
          }
          pending = pending.subarray(offset);
          const command = args[0]?.toLowerCase();
          if (command === 'hello') {
            socket.write(
              '%7\r\n$6\r\nserver\r\n$5\r\nredis\r\n$7\r\nversion\r\n$5\r\n7.0.0\r\n' +
                '$5\r\nproto\r\n:3\r\n$2\r\nid\r\n:1\r\n$4\r\nmode\r\n$10\r\nstandalone\r\n' +
                '$4\r\nrole\r\n$6\r\nmaster\r\n$7\r\nmodules\r\n*0\r\n',
            );
          } else if (command === 'client' || command === 'quit') {
            socket.write('+OK\r\n');
          } else if (command === 'ping') {
            socket.write('+PONG\r\n');
          } else if (command === 'info') {
            socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const limiter = new CriticalRateLimitService(limiterEnv({}, `redis://127.0.0.1:${port}`));

    try {
      await limiter.onModuleInit();
      await expect(limiter.check('192.0.2.1')).rejects.toThrow(/timed out/i);
    } finally {
      await limiter.onModuleDestroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});

describe('email verification rate limit', () => {
  it('applies the original implementation\'s own 2-request/30-second window regardless of the RATE_LIMIT settings', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    // criticalEnable=false and a much larger critical budget must not loosen the EV window.
    const limiter = new CriticalRateLimitService(limiterEnv({ criticalEnable: false, critical: 100, criticalDuration: 60 }));

    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 30 });
    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 30 });
    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: false, retryAfterSeconds: 30 });
    await expect(limiter.checkEmailVerification('192.0.2.2')).resolves.toEqual({ allowed: true, retryAfterSeconds: 30 });

    jest.setSystemTime(1_029_999);
    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: false, retryAfterSeconds: 30 });
    jest.setSystemTime(1_030_000);
    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 30 });
  });

  it('uses the EV Redis key and keeps the window TTL as the retry hint', async () => {
    const evaluate = jest.spyOn(Redis.prototype, 'eval').mockResolvedValue([0, 3, 12]);
    jest.spyOn(Redis.prototype, 'quit').mockRejectedValue(new Error('closed'));
    jest.spyOn(Redis.prototype, 'disconnect').mockImplementation(() => undefined);
    const limiter = new CriticalRateLimitService(limiterEnv({}, 'redis://127.0.0.1:6379'));

    await expect(limiter.checkEmailVerification('::FFFF:C000:0201')).resolves.toEqual({ allowed: false, retryAfterSeconds: 12 });
    expect(evaluate).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('INCR', KEYS[1])"),
      1,
      'rateLimit:v2:ip:EV:192.0.2.1',
      2,
      30,
    );
    await limiter.onModuleDestroy();
  });

  it('falls back to the memory window when the Redis check fails', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    const evaluate = jest.spyOn(Redis.prototype, 'eval').mockRejectedValue(new Error('connection timed out'));
    jest.spyOn(Redis.prototype, 'quit').mockRejectedValue(new Error('closed'));
    jest.spyOn(Redis.prototype, 'disconnect').mockImplementation(() => undefined);
    const limiter = new CriticalRateLimitService(limiterEnv({}, 'redis://127.0.0.1:6379'));

    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 30 });
    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: true, retryAfterSeconds: 30 });
    await expect(limiter.checkEmailVerification('192.0.2.1')).resolves.toEqual({ allowed: false, retryAfterSeconds: 30 });
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(sysError).toHaveBeenCalledWith('email verification rate limit redis check failed (mark=EV): Error');
    await limiter.onModuleDestroy();
  });

  it('answers a rejected attempt with the wait the console shows', async () => {
    const checkEmailVerification = jest
      .fn<CriticalRateLimitService['checkEmailVerification']>()
      .mockResolvedValue({ allowed: false, retryAfterSeconds: 12 });
    const middleware = createEmailVerificationRateLimit({ checkEmailVerification } as unknown as CriticalRateLimitService);
    const json = jest.fn();
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json,
    } as unknown as Response;
    const next = jest.fn();

    await middleware({ ip: '::ffff:192.0.2.1' } as Request, response, next);

    expect(checkEmailVerification).toHaveBeenCalledWith('192.0.2.1');
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '12');
    expect(response.status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Please wait 12 seconds before requesting another verification code.',
      message_key: 'Please wait {{seconds}} seconds before requesting another verification code.',
      message_params: { seconds: 12 },
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('lets an allowed attempt continue', async () => {
    const checkEmailVerification = jest
      .fn<CriticalRateLimitService['checkEmailVerification']>()
      .mockResolvedValue({ allowed: true, retryAfterSeconds: 30 });
    const middleware = createEmailVerificationRateLimit({ checkEmailVerification } as unknown as CriticalRateLimitService);
    const response = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), end: jest.fn() } as unknown as Response;
    const next = jest.fn();

    await middleware({ ip: '192.0.2.1' } as Request, response, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(response.status).not.toHaveBeenCalled();
  });
});

redisIntegration('CriticalRateLimitService with real Redis', () => {
  function uniqueIp(): string {
    const bytes = randomBytes(4);
    const high = bytes.readUInt16BE(0);
    const low = bytes.readUInt16BE(2);
    if (high === 0) return `2001:db8::${low || 1}`;
    return `2001:db8::${high.toString(16)}:${low.toString(16)}`;
  }

  it('atomically admits the configured concurrency and counts rejected attempts', async () => {
    const ip = uniqueIp();
    const key = `rateLimit:v2:ip:CT:${ip}`;
    const control = new Redis(redisConnString);
    const limiter = new CriticalRateLimitService(limiterEnv({ critical: 7, criticalDuration: 2 }, redisConnString));
    try {
      await control.del(key);
      await limiter.onModuleInit();
      const decisions = await Promise.all(Array.from({ length: 20 }, () => limiter.check(ip)));
      expect(decisions.filter((decision) => decision.allowed)).toHaveLength(7);
      expect(decisions.filter((decision) => !decision.allowed)).toHaveLength(13);
      expect(await control.get(key)).toBe('20');
      for (const decision of decisions.filter((item) => !item.allowed)) {
        expect(decision.retryAfterSeconds).toBeGreaterThan(0);
        expect(decision.retryAfterSeconds).toBeLessThanOrEqual(2);
      }
      await expect(limiter.check(uniqueIp())).resolves.toMatchObject({ allowed: true });
    } finally {
      await limiter.onModuleDestroy();
      await control.del(key);
      await control.quit();
    }
  });

  it('repairs a missing TTL without extending the fixed window and resets after expiry', async () => {
    const ip = uniqueIp();
    const key = `rateLimit:v2:ip:CT:${ip}`;
    const control = new Redis(redisConnString);
    const limiter = new CriticalRateLimitService(limiterEnv({ critical: 1, criticalDuration: 2 }, redisConnString));
    try {
      await control.del(key);
      await control.set(key, '1');
      await limiter.onModuleInit();

      const repaired = await limiter.check(ip);
      expect(repaired.allowed).toBe(false);
      expect(repaired.retryAfterSeconds).toBeGreaterThan(0);
      expect(repaired.retryAfterSeconds).toBeLessThanOrEqual(2);

      await control.pexpire(key, 5000);
      const rejected = await limiter.check(ip);
      expect(rejected.allowed).toBe(false);
      expect(rejected.retryAfterSeconds).toBeLessThanOrEqual(5);

      await control.expireat(key, 1);
      await expect(limiter.check(ip)).resolves.toEqual({ allowed: true, retryAfterSeconds: 2 });
    } finally {
      await limiter.onModuleDestroy();
      await control.del(key);
      await control.quit();
    }
  });
});

describe('critical rate limit middleware', () => {
  it('normalizes IPv4-mapped addresses and returns an empty 429 with Retry-After', async () => {
    const check = jest.fn<CriticalRateLimitService['check']>().mockResolvedValue({
      allowed: false,
      retryAfterSeconds: 19,
    });
    const middleware = createCriticalRateLimit({ check } as unknown as CriticalRateLimitService);
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      end: jest.fn(),
    } as unknown as Response;
    const next = jest.fn();

    await middleware({ ip: '::ffff:192.0.2.1' } as Request, response, next);

    expect(check).toHaveBeenCalledWith('192.0.2.1');
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '19');
    expect(response.status).toHaveBeenCalledWith(429);
    expect(response.end).toHaveBeenCalledWith();
    expect(next).not.toHaveBeenCalled();
  });

  it('fails closed without logging Redis credentials', async () => {
    const check = jest.fn<CriticalRateLimitService['check']>().mockRejectedValue(
      new Error('redis://user:password@127.0.0.1:6379'),
    );
    const middleware = createCriticalRateLimit({ check } as unknown as CriticalRateLimitService);
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      end: jest.fn(),
    } as unknown as Response;
    const next = jest.fn();

    await middleware({ ip: '192.0.2.1' } as Request, response, next);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.end).toHaveBeenCalledWith();
    expect(next).not.toHaveBeenCalled();
    expect(sysError).toHaveBeenCalledWith('rate limit check failed (mark=CT): Error');
  });
});
