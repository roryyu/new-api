import { describe, expect, it, jest } from '@jest/globals';

import type { DatabaseService } from '../db/database';
import { BatchUpdateService } from './batch-update';

function fakeMainDatabase() {
  const userUpdateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const channelUpdateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const main = {
    user: { updateMany: userUpdateMany },
    channel: { updateMany: channelUpdateMany },
  };
  return {
    database: { main } as unknown as DatabaseService,
    userUpdateMany,
    channelUpdateMany,
  };
}

function enabledService(database: DatabaseService): BatchUpdateService {
  process.env['BATCH_UPDATE_ENABLED'] = 'true';
  const service = new BatchUpdateService(database);
  delete process.env['BATCH_UPDATE_ENABLED'];
  return service;
}

describe('BatchUpdateService', () => {
  it('keeps buffering disabled without BATCH_UPDATE_ENABLED', async () => {
    const fake = fakeMainDatabase();
    const service = new BatchUpdateService(fake.database);
    expect(service.batchEnabled()).toBe(false);
    service.recordUserUsedQuotaAndRequestCount(1, 500, 1);
    service.recordChannelUsedQuota(2, 300);
    await service.flush();
    expect(fake.userUpdateMany).not.toHaveBeenCalled();
    expect(fake.channelUpdateMany).not.toHaveBeenCalled();
  });

  it('aggregates per id and drains sums on flush', async () => {
    const fake = fakeMainDatabase();
    const service = enabledService(fake.database);
    service.recordUserUsedQuotaAndRequestCount(1, 500, 1);
    service.recordUserUsedQuotaAndRequestCount(1, 700, 1);
    service.recordUserUsedQuota(1, 300);
    service.recordUserUsedQuotaAndRequestCount(2, 0, 2);
    service.recordChannelUsedQuota(7, 1_000);
    service.recordChannelUsedQuota(7, 250);
    await service.flush();
    expect(fake.userUpdateMany).toHaveBeenCalledTimes(2);
    expect(fake.userUpdateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 1 },
      data: { used_quota: { increment: 1_500n }, request_count: { increment: 2 } },
    });
    expect(fake.userUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 2 },
      data: { request_count: { increment: 2 } },
    });
    expect(fake.channelUpdateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { used_quota: { increment: 1_250n } },
    });
    await service.flush();
    expect(fake.userUpdateMany).toHaveBeenCalledTimes(2);
    expect(fake.channelUpdateMany).toHaveBeenCalledTimes(1);
  });

  it('saturates at the double-precision boundary instead of losing precision', () => {
    const fake = fakeMainDatabase();
    const service = enabledService(fake.database);
    service.recordUserUsedQuota(1, Number.MAX_SAFE_INTEGER);
    service.recordUserUsedQuota(1, 5);
    service.recordChannelUsedQuota(2, -Number.MAX_SAFE_INTEGER);
    service.recordChannelUsedQuota(2, -5);
    return service.flush().then(() => {
      expect(fake.userUpdateMany).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { used_quota: { increment: BigInt(Number.MAX_SAFE_INTEGER) } },
      });
      expect(fake.channelUpdateMany).toHaveBeenCalledWith({
        where: { id: 2 },
        data: { used_quota: { increment: -BigInt(Number.MAX_SAFE_INTEGER) } },
      });
    });
  });
});
