/**
 * Port of `common/disk_cache.go` + `common/disk_cache_config.go`.
 *
 * The disk cache spills large bodies and downloaded files to disk under the
 * `performance_setting` thresholds instead of holding them in memory. The
 * configuration lives in the registered performance setting (the config manager
 * mutates that object in place, so reads are always live, exactly like Go's
 * `syncToCommon` atomic mirror).
 */

import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getPerformanceSetting } from '../setting/operation-setting/performance-setting';

/** `common.DiskCacheType`. */
export type DiskCacheType = 'body' | 'file';

const DISK_CACHE_DIR_NAME = 'new-api-body-cache';

/** `common.GetDiskCachePath` — the operator-configured cache root, '' = os.TempDir. */
export function getDiskCachePath(): string {
  return getPerformanceSetting().diskCachePath;
}

/** `common.IsDiskCacheEnabled`. */
export function isDiskCacheEnabled(): boolean {
  return getPerformanceSetting().diskCacheEnabled;
}

/** `common.GetDiskCacheThresholdBytes`. */
export function getDiskCacheThresholdBytes(): number {
  return getPerformanceSetting().diskCacheThresholdMb * 2 ** 20;
}

/** `common.GetDiskCacheMaxSizeBytes`. */
export function getDiskCacheMaxSizeBytes(): number {
  return getPerformanceSetting().diskCacheMaxSizeMb * 2 ** 20;
}

/** `common.GetDiskCacheDir` — recomputed on every call to follow setting changes. */
export function getDiskCacheDir(): string {
  const cachePath = getDiskCachePath();
  return join(cachePath === '' ? tmpdir() : cachePath, DISK_CACHE_DIR_NAME);
}

/** `common.EnsureDiskCacheDir`. */
export function ensureDiskCacheDir(): void {
  mkdirSync(getDiskCacheDir(), { recursive: true });
}

/**
 * `common.DiskCacheStats`. Field names match the Go JSON tags because
 * `/api/performance` serves this object verbatim.
 */
export interface DiskCacheStats {
  activeDiskFiles: number;
  currentDiskUsageBytes: number;
  activeMemoryBuffers: number;
  currentMemoryUsageBytes: number;
  diskCacheHits: number;
  memoryCacheHits: number;
  diskCacheMaxBytes: number;
  diskCacheThresholdBytes: number;
}

let activeDiskFiles = 0;
let currentDiskUsageBytes = 0;
let activeMemoryBuffers = 0;
let currentMemoryUsageBytes = 0;
let diskCacheHits = 0;
let memoryCacheHits = 0;

/** `common.GetDiskCacheStats`. */
export function getDiskCacheStats(): DiskCacheStats {
  return {
    activeDiskFiles,
    currentDiskUsageBytes,
    activeMemoryBuffers,
    currentMemoryUsageBytes,
    diskCacheHits,
    memoryCacheHits,
    diskCacheMaxBytes: getDiskCacheMaxSizeBytes(),
    diskCacheThresholdBytes: getDiskCacheThresholdBytes(),
  };
}

/** `common.IncrementDiskFiles`. */
export function incrementDiskFiles(size: number): void {
  activeDiskFiles += 1;
  currentDiskUsageBytes += size;
}

/** `common.DecrementDiskFiles` — clamped at zero, as the atomic pair is. */
export function decrementDiskFiles(size: number): void {
  activeDiskFiles = Math.max(activeDiskFiles - 1, 0);
  currentDiskUsageBytes = Math.max(currentDiskUsageBytes - size, 0);
}

/** `common.IncrementMemoryBuffers`. */
export function incrementMemoryBuffers(size: number): void {
  activeMemoryBuffers += 1;
  currentMemoryUsageBytes += size;
}

/** `common.DecrementMemoryBuffers`. */
export function decrementMemoryBuffers(size: number): void {
  activeMemoryBuffers = Math.max(activeMemoryBuffers - 1, 0);
  currentMemoryUsageBytes = Math.max(currentMemoryUsageBytes - size, 0);
}

/** `common.IncrementDiskCacheHits`. */
export function incrementDiskCacheHits(): void {
  diskCacheHits += 1;
}

/** `common.IncrementMemoryCacheHits`. */
export function incrementMemoryCacheHits(): void {
  memoryCacheHits += 1;
}

/** `common.ResetDiskCacheStats` — clears hit counters, keeps usage counters. */
export function resetDiskCacheStats(): void {
  diskCacheHits = 0;
  memoryCacheHits = 0;
}

/** `common.ResetDiskCacheUsage` — after wiping the cache directory. */
export function resetDiskCacheUsage(): void {
  activeDiskFiles = 0;
  currentDiskUsageBytes = 0;
}

/** `common.SyncDiskCacheStats` — reconcile counters with the real directory. */
export function syncDiskCacheStats(): void {
  try {
    const { fileCount, totalSize } = getDiskCacheInfo();
    activeDiskFiles = fileCount;
    currentDiskUsageBytes = totalSize;
  } catch {
    return;
  }
}

/** `common.IsDiskCacheAvailable` — headroom check against the size cap. */
export function isDiskCacheAvailable(requestSize: number): boolean {
  if (!isDiskCacheEnabled()) return false;
  return currentDiskUsageBytes + requestSize <= getDiskCacheMaxSizeBytes();
}

/** `common.ShouldUseDiskCache`. */
export function shouldUseDiskCache(dataSize: number): boolean {
  if (!isDiskCacheEnabled()) return false;
  if (dataSize < getDiskCacheThresholdBytes()) return false;
  return isDiskCacheAvailable(dataSize);
}

function wrapError(action: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${action}: ${message}`);
}

/** `common.CreateDiskCacheFile` — exclusive `.tmp` file inside the cache dir. */
export function createDiskCacheFile(cacheType: DiskCacheType): { filePath: string; fd: number } {
  let filePath: string;
  let fd: number;
  try {
    ensureDiskCacheDir();
    const filename = `${cacheType}-${randomUUID().slice(0, 8)}-${process.hrtime.bigint()}.tmp`;
    filePath = join(getDiskCacheDir(), filename);
    fd = openSync(filePath, 'wx', 0o600);
  } catch (error) {
    throw wrapError('failed to create cache file', error);
  }
  return { filePath, fd };
}

/** `common.WriteDiskCacheFile`. */
export function writeDiskCacheFile(cacheType: DiskCacheType, data: Buffer): string {
  const { filePath, fd } = createDiskCacheFile(cacheType);
  try {
    writeSync(fd, data);
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(filePath);
    } catch {
      /* the file may not have been created */
    }
    throw wrapError('failed to write cache file', error);
  }
  try {
    closeSync(fd);
  } catch (error) {
    try {
      unlinkSync(filePath);
    } catch {
      /* the file may have been removed already */
    }
    throw wrapError('failed to close cache file', error);
  }
  return filePath;
}

/** `common.WriteDiskCacheFileString`. */
export function writeDiskCacheFileString(cacheType: DiskCacheType, data: string): string {
  return writeDiskCacheFile(cacheType, Buffer.from(data, 'utf8'));
}

/** `common.ReadDiskCacheFile`. */
export function readDiskCacheFile(filePath: string): Buffer {
  return readFileSync(filePath);
}

/** `common.ReadDiskCacheFileString`. */
export function readDiskCacheFileString(filePath: string): string {
  return readDiskCacheFile(filePath).toString('utf8');
}

/** `common.RemoveDiskCacheFile`. */
export function removeDiskCacheFile(filePath: string): void {
  unlinkSync(filePath);
}

/** `common.CleanupOldDiskCacheFiles` — deletes stale files and shrinks the counters. */
export function cleanupOldDiskCacheFiles(maxAgeMs: number): void {
  let entries: string[];
  try {
    entries = readdirSync(getDiskCacheDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const now = Date.now();
  for (const entry of entries) {
    let size: number;
    let age: number;
    try {
      const info = statSync(join(getDiskCacheDir(), entry));
      if (info.isDirectory()) continue;
      size = info.size;
      age = now - info.mtimeMs;
    } catch {
      continue;
    }
    if (age > maxAgeMs) {
      try {
        unlinkSync(join(getDiskCacheDir(), entry));
      } catch {
        continue;
      }
      decrementDiskFiles(size);
    }
  }
}

/** `common.GetDiskCacheInfo` — file count and byte total of the cache dir. */
export function getDiskCacheInfo(): { fileCount: number; totalSize: number } {
  let entries: string[];
  try {
    entries = readdirSync(getDiskCacheDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { fileCount: 0, totalSize: 0 };
    throw error;
  }
  let fileCount = 0;
  let totalSize = 0;
  for (const entry of entries) {
    try {
      const info = statSync(join(getDiskCacheDir(), entry));
      if (info.isDirectory()) continue;
      fileCount += 1;
      totalSize += info.size;
    } catch {
      continue;
    }
  }
  return { fileCount, totalSize };
}
