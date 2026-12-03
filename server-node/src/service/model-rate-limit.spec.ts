import { describe, expect, it } from '@jest/globals';

import { InMemoryModelRequestRateLimiter } from '../common/in-memory-rate-limit';
import { parseModelRequestRateLimitSettings } from '../setting/rate-limit';

describe('model request rate limit settings', () => {
  it('keeps the original implementation defaults and replaces them with stored legacy options', () => {
    expect(parseModelRequestRateLimitSettings([])).toEqual({
      enabled: false,
      durationMinutes: 1,
      totalCount: 0,
      successCount: 1000,
      groups: {},
    });
    expect(parseModelRequestRateLimitSettings([
      { key: 'ModelRequestRateLimitEnabled', value: 'true' },
      { key: 'ModelRequestRateLimitDurationMinutes', value: '2' },
      { key: 'ModelRequestRateLimitCount', value: '3' },
      { key: 'ModelRequestRateLimitSuccessCount', value: '4' },
      { key: 'ModelRequestRateLimitGroup', value: '{"vip":[5,6]}' },
    ])).toEqual({
      enabled: true,
      durationMinutes: 2,
      totalCount: 3,
      successCount: 4,
      groups: { vip: [5, 6] },
    });
  });

  it('does not turn malformed stored values into an accidental unlimited policy', () => {
    const settings = parseModelRequestRateLimitSettings([
      { key: 'ModelRequestRateLimitEnabled', value: 'TRUE' },
      { key: 'ModelRequestRateLimitDurationMinutes', value: 'invalid' },
      { key: 'ModelRequestRateLimitCount', value: '9007199254740992' },
      { key: 'ModelRequestRateLimitGroup', value: '{"vip":[1]}' },
    ]);
    expect(settings.enabled).toBe(false);
    expect(settings.durationMinutes).toBe(0);
    expect(settings.totalCount).toBe(0);
    expect(settings.groups).toEqual({});
  });
});

describe('the in-memory model request rate limiter', () => {
  it('expires total requests at the sliding-window boundary', () => {
    let now = 1_000_000;
    const limiter = new InMemoryModelRequestRateLimiter(() => now);
    expect(limiter.request('total', 2, 60)).toBe(true);
    expect(limiter.request('total', 2, 60)).toBe(true);
    expect(limiter.request('total', 2, 60)).toBe(false);
    now += 59_000;
    expect(limiter.request('total', 2, 60)).toBe(false);
    now += 1000;
    expect(limiter.request('total', 2, 60)).toBe(true);
  });

  it('reserves concurrent success slots and releases failed requests', () => {
    let now = 1_000_000;
    const limiter = new InMemoryModelRequestRateLimiter(() => now);
    const first = limiter.reserve('success', 1, 60);
    expect(first).not.toBeNull();
    expect(limiter.reserve('success', 1, 60)).toBeNull();
    first?.complete(false);

    const second = limiter.reserve('success', 1, 60);
    expect(second).not.toBeNull();
    second?.complete(true);
    second?.complete(true);
    expect(limiter.reserve('success', 1, 60)).toBeNull();
    now += 60_000;
    expect(limiter.reserve('success', 1, 60)).not.toBeNull();
  });

  it('keeps a long-running reservation alive after its idle bucket would expire', () => {
    let now = 1_000_000;
    const limiter = new InMemoryModelRequestRateLimiter(() => now);
    const reservation = limiter.reserve('success', 1, 60);
    now += 120_000;
    limiter.deleteExpired();
    expect(limiter.reserve('success', 1, 60)).toBeNull();
    reservation?.complete(true);
    expect(limiter.reserve('success', 1, 60)).toBeNull();
  });
});
