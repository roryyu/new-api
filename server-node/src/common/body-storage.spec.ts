import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';

import {
  cleanupOldDiskCacheFiles,
  getDiskCacheDir,
  getDiskCacheInfo,
  getDiskCacheStats,
  isDiskCacheAvailable,
  readDiskCacheFileString,
  removeDiskCacheFile,
  shouldUseDiskCache,
  writeDiskCacheFileString,
} from './disk-cache';
import {
  RequestBodyTooLargeError,
  createBodyStorage,
  createBodyStorageFromReader,
  isRequestBodyTooLargeError,
  readBodyJsonFields,
} from './body-storage';
import { cleanupBodyStorage, registerRequestCleanup, runRequestCleanup, storeBodyStorage } from './request-cleanup';
import { bodyStorageCleanup } from '../middleware/body-cleanup';
import { getPerformanceSetting } from '../setting/operation-setting/performance-setting';

function withDiskCache(thresholdMb: number, maxSizeMb: number, run: (cacheRoot: string) => void | Promise<void>): Promise<void> {
  const setting = getPerformanceSetting();
  const original = {
    enabled: setting.diskCacheEnabled,
    thresholdMb: setting.diskCacheThresholdMb,
    maxSizeMb: setting.diskCacheMaxSizeMb,
    path: setting.diskCachePath,
  };
  const cacheRoot = mkdtempSync(join(tmpdir(), 'body-cache-test-'));
  setting.diskCacheEnabled = true;
  setting.diskCacheThresholdMb = thresholdMb;
  setting.diskCacheMaxSizeMb = maxSizeMb;
  setting.diskCachePath = cacheRoot;
  return Promise.resolve()
    .then(() => run(cacheRoot))
    .finally(() => {
      setting.diskCacheEnabled = original.enabled;
      setting.diskCacheThresholdMb = original.thresholdMb;
      setting.diskCacheMaxSizeMb = original.maxSizeMb;
      setting.diskCachePath = original.path;
    });
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

describe('disk cache settings and files', () => {
  it('keeps the cache dir under the configured path and round-trips files', () =>
    withDiskCache(1, 64, async (cacheRoot) => {
      expect(getDiskCacheDir()).toBe(join(cacheRoot, 'new-api-body-cache'));
      const path = writeDiskCacheFileString('body', 'hello cache');
      expect(readDiskCacheFileString(path)).toBe('hello cache');
      expect(existsSync(path)).toBe(true);
      removeDiskCacheFile(path);
      expect(existsSync(path)).toBe(false);
    }));

  it('gates disk cache by enabled flag, threshold and remaining size', () =>
    withDiskCache(1, 64, () => {
      const setting = getPerformanceSetting();
      expect(shouldUseDiskCache(512 * 1024)).toBe(false);
      expect(shouldUseDiskCache(2 * 1024 * 1024)).toBe(true);
      setting.diskCacheEnabled = false;
      expect(shouldUseDiskCache(2 * 1024 * 1024)).toBe(false);
      setting.diskCacheEnabled = true;
      expect(isDiskCacheAvailable(65 * 2 ** 20)).toBe(false);
      expect(isDiskCacheAvailable(2 * 2 ** 20)).toBe(true);
    }));

  it('cleans up stale files and syncs the counters', () =>
    withDiskCache(1, 64, async () => {
      const path = writeDiskCacheFileString('file', 'stale');
      const before = getDiskCacheInfo();
      expect(before.fileCount).toBeGreaterThanOrEqual(1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      cleanupOldDiskCacheFiles(0);
      expect(existsSync(path)).toBe(false);
      expect(getDiskCacheInfo().fileCount).toBe(0);
    }));
});

describe('body storage', () => {
  it('stays in memory below the threshold and releases on close', () =>
    withDiskCache(1, 64, async () => {
      const storage = createBodyStorage(Buffer.from('small payload'));
      expect(storage.isDisk).toBe(false);
      expect(storage.size).toBe('small payload'.length);
      expect(storage.bytes().toString('utf8')).toBe('small payload');
      const reader = storage.newReader();
      expect((await collect(reader)).toString('utf8')).toBe('small payload');
      storage.close();
      expect(() => storage.bytes()).toThrow('body storage is closed');
      storage.close();
    }));

  it('spills to disk at or above the threshold and replays from independent readers', () =>
    withDiskCache(0, 64, async () => {
      const data = Buffer.from('disk payload'.repeat(8));
      const storage = createBodyStorage(data);
      expect(storage.isDisk).toBe(true);
      expect(storage.bytes().equals(data)).toBe(true);
      const first = collect(storage.newReader());
      const second = collect(storage.newReader());
      expect((await first).equals(data)).toBe(true);
      expect((await second).equals(data)).toBe(true);
      expect(getDiskCacheInfo().fileCount).toBeGreaterThanOrEqual(1);
      storage.close();
      expect(() => storage.bytes()).toThrow('body storage is closed');
    }));

  it('streams oversized reader input to disk and rejects bodies beyond maxBytes', () =>
    withDiskCache(0, 64, async () => {
      const payload = Buffer.alloc(4 * 1024 * 1024, 7);
      const storage = await createBodyStorageFromReader(Readable.from([payload]), payload.length, 128 * 2 ** 20);
      expect(storage.isDisk).toBe(true);
      expect(storage.bytes().equals(payload)).toBe(true);
      storage.close();

      const stats = getDiskCacheStats();
      await expect(
        createBodyStorageFromReader(Readable.from([Buffer.alloc(2 * 1024 * 1024)]), 2 * 1024 * 1024, 1024 * 1024),
      ).rejects.toThrow('request body too large');
      expect(isRequestBodyTooLargeError(new RequestBodyTooLargeError())).toBe(true);
      expect(getDiskCacheStats().activeDiskFiles).toBe(stats.activeDiskFiles);
    }));

  it('reads JSON fields through a path lookup', () =>
    withDiskCache(1, 64, () => {
      const storage = createBodyStorage(Buffer.from(JSON.stringify({ model: 'gpt-x', stream: false, messages: [{ role: 'user' }] })));
      const [model, stream, role, missing] = readBodyJsonFields(storage, ['model', 'stream', 'messages.0.role', 'nope.deep']);
      expect(model).toBe('gpt-x');
      expect(stream).toBe(false);
      expect(role).toBe('user');
      expect(missing).toBeUndefined();
    }));

  it('counts memory buffers and disk files with the storage lifecycle', () => {
    const setting = getPerformanceSetting();
    const originalEnabled = setting.diskCacheEnabled;
    const originalThresholdMb = setting.diskCacheThresholdMb;
    try {
      const statsBefore = getDiskCacheStats();
      setting.diskCacheEnabled = false;
      const memory = createBodyStorage(Buffer.alloc(64));
      setting.diskCacheEnabled = true;
      setting.diskCacheThresholdMb = 0;
      const disk = createBodyStorage(Buffer.alloc(64));
      expect(memory.isDisk).toBe(false);
      expect(disk.isDisk).toBe(true);
      expect(getDiskCacheStats().activeMemoryBuffers).toBe(statsBefore.activeMemoryBuffers + 1);
      expect(getDiskCacheStats().activeDiskFiles).toBe(statsBefore.activeDiskFiles + 1);
      memory.close();
      disk.close();
      expect(getDiskCacheStats().activeMemoryBuffers).toBe(statsBefore.activeMemoryBuffers);
      expect(getDiskCacheStats().activeDiskFiles).toBe(statsBefore.activeDiskFiles);
    } finally {
      setting.diskCacheEnabled = originalEnabled;
      setting.diskCacheThresholdMb = originalThresholdMb;
    }
  });
});

describe('request cleanup', () => {
  it('closes the stored body storage once and runs hooks once', () => {
    const req = {} as Request;
    const close = jest.fn();
    storeBodyStorage(req, { close });
    const hook = jest.fn();
    registerRequestCleanup(req, hook);
    registerRequestCleanup(req, hook);

    cleanupBodyStorage(req);
    runRequestCleanup(req);
    expect(close).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledTimes(2);

    runRequestCleanup(req);
    cleanupBodyStorage(req);
    expect(close).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it('releases the body storage and hooks when the response closes', () => {
    const req = {} as Request;
    const res = { once: jest.fn() } as unknown as Response;
    const storage = createBodyStorage(Buffer.from('middleware'));
    const hook = jest.fn();
    storeBodyStorage(req, storage);
    registerRequestCleanup(req, hook);

    bodyStorageCleanup(req, res, () => undefined);
    expect(res.once).toHaveBeenCalledWith('close', expect.any(Function));
    const closeHandler = (res.once as jest.Mock).mock.calls[0][1] as () => void;
    closeHandler();

    expect(() => storage.bytes()).toThrow('body storage is closed');
    expect(hook).toHaveBeenCalledTimes(1);
  });
});
